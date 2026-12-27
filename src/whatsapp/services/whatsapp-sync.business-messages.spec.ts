import { BaileysProvider } from '../providers/baileys.provider';
import { WhatsAppSyncService } from './whatsapp-sync.service';

const JID = '239883352285225@lid';
const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000);
const template = (id: string, words: string) => ({
	key: { remoteJid: JID, id, fromMe: false },
	messageTimestamp: Math.floor(Date.now() / 1000),
	message: {
		templateMessage: {
			hydratedTemplate: { hydratedContentText: words, hydratedButtons: [{ quickReplyButton: { displayText: 'Book', id: '1' } }] },
		},
	},
});
const row = (id: string, at: Date, patch: any = {}) => ({
	id: `row-${id}`, conversationId: 'c1', providerMessageId: id, type: 'unsupported', text: 'templateMessage', deletedMode: 'none',
	direction: 'inbound', providerTimestamp: at, attachments: [] as any[], raw: { key: { remoteJid: JID, id, fromMe: false } }, ...patch,
});
const conversation: any = { id: 'c1', accountId: 'a1', providerChatId: JID };

function fakeSync(rows: any[], provider: any = {}) {
	const byId = (where: any) => rows.find((item) => item.id === where.id || item.providerMessageId === where.providerMessageId) || null;
	const self: any = Object.create(WhatsAppSyncService.prototype);
	Object.assign(self, {
		unreadableAskedAt: new Map(),
		messageRepo: {
			find: jest.fn(async () => rows),
			findOne: jest.fn(async ({ where }: any) => byId(where)),
			update: jest.fn(async (id: string, patch: any) => void Object.assign(byId({ id }), patch)),
		},
		attachmentRepo: { create: (item: any) => item, save: jest.fn(async (items: any[]) => items) },
		conversationRepo: { update: jest.fn() },
		requireAccountSnapshot: jest.fn(async () => ({ providerName: 'baileys' })),
		ensureConversation: jest.fn(async () => conversation),
		rememberGroupSender: jest.fn(async () => undefined),
		conversationMessageAliases: () => [],
		emitScopedConversationEvent: jest.fn(async () => null),
		queuePendingAttachmentDownloads: jest.fn(),
		providers: { getProvider: () => ({ getState: () => 'connected', getMessages: jest.fn(async () => []), ...provider }) },
		logger: { log: jest.fn(), debug: jest.fn(), warn: jest.fn() },
	});
	return self;
}
const read = (raw: any) => (new BaileysProvider('business-messages') as any).normalizeWaMessage(raw);

describe('business messages an older server saved without their words', () => {
	it('are repaired by any history the phone sends, and the open chat is told', async () => {
		const saved = row('T1', hoursAgo(1));
		const self = fakeSync([saved]);
		await self.persistHistoryBatch('a1', [{ ...read(template('T1', 'Your offer')), chatId: '201011112222@c.us' }]);
		expect(saved.type).toBe('text');
		expect(saved.text).toContain('Your offer');
		expect(saved.text).toContain('▸ Book');
		expect(self.emitScopedConversationEvent).toHaveBeenCalledWith(
			'c1', 'message_updated', expect.objectContaining({ messageId: 'row-T1', changes: expect.objectContaining({ type: 'text' }) }), 'a1',
		);
	});

	it('opening the chat asks for the last one by itself and for the older ones as a page, once', async () => {
		const older = row('T1', hoursAgo(5));
		const last = row('T2', hoursAgo(2));
		const getMessages = jest.fn(async () => []);
		const resendMessage = jest.fn(async () => read(template('T2', 'Newest offer')));
		const self = fakeSync([older, last], { getMessages, resendMessage });
		await self.askPhoneForUnreadable(conversation, [older, last]);
		await self.askPhoneForUnreadable(conversation, [older, last]);
		expect(getMessages).toHaveBeenCalledTimes(1);
		expect((getMessages.mock.calls as any)[0][1].anchor.id).toBe('T2');
		expect(resendMessage).toHaveBeenCalledTimes(1);
		expect(resendMessage).toHaveBeenCalledWith(expect.objectContaining({ id: 'T2', remoteJid: JID, fromMe: false }));
		expect(last.text).toContain('Newest offer');
	});

	it('leaves the phone alone when there is nothing it could add', async () => {
		const getMessages = jest.fn(async () => []);
		const resendMessage = jest.fn(async () => null);
		const rows = [
			row('A', hoursAgo(3), { type: 'text', text: 'hello' }),
			row('B', hoursAgo(2), { text: 'placeholderMessage' }),
			row('C', hoursAgo(1), { raw: { key: {}, unsupportedContent: {} } }),
		];
		await fakeSync(rows, { getMessages, resendMessage }).askPhoneForUnreadable(conversation, rows);
		expect(getMessages).not.toHaveBeenCalled();
		expect(resendMessage).not.toHaveBeenCalled();
	});

	it('the provider returns the message the phone re-sends', async () => {
		const provider: any = new BaileysProvider('resend');
		provider.state = 'connected';
		provider.socket = {
			requestPlaceholderResend: jest.fn(async () => {
				const raw = template('T9', 'Sent again');
				provider.rememberMessage(provider.normalizeWaMessage(raw), raw);
			}),
		};
		const got = await provider.resendMessage({ id: 'T9', remoteJid: JID, fromMe: false });
		expect(got.text).toContain('Sent again');
		expect(provider.socket.requestPlaceholderResend.mock.calls[0][0]).toMatchObject({ id: 'T9', remoteJid: JID });
	});
});
