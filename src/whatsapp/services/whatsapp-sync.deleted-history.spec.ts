import { WhatsAppSyncService } from './whatsapp-sync.service';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const at = new Date('2026-12-20T10:00:00Z');
const tombstone = (id: string) => ({
	providerMessageId: id,
	chatId: '201011112222@c.us',
	fromMe: false,
	type: 'text',
	text: null as string | null,
	timestamp: at,
	timestampReliable: true,
	deletedMode: 'everyone' as const,
	deletedAt: null as Date | null,
});

function fakeSync(stored: any[], held: any[] = []) {
	const inserted: any[] = [];
	const insert: any = { insert: () => insert, into: () => insert, orIgnore: () => insert, execute: async () => undefined };
	insert.values = (rows: any[]) => (inserted.push(...rows), insert);
	const self: any = Object.create(WhatsAppSyncService.prototype);
	Object.assign(self, {
		messageRepo: { find: jest.fn(async ({ where }: any) => (where.deletedMode ? held : stored)), update: jest.fn(), createQueryBuilder: () => insert },
		conversationRepo: { update: jest.fn() },
		requireAccountSnapshot: jest.fn(async () => ({ providerName: 'baileys' })),
		ensureConversation: jest.fn(async () => ({ id: 'conv-1', lastMessageAt: null })),
		emitScopedConversationEvent: jest.fn(async () => null),
		logger: { log: jest.fn(), debug: jest.fn(), warn: jest.fn() },
	});
	return { self, inserted };
}

describe('messages deleted before the sync', () => {
	it('stores them as deleted, at their own time', async () => {
		const { self, inserted } = fakeSync([]);
		await self.persistHistoryBatch(ACCOUNT, [tombstone('A1'), { ...tombstone('A2'), deletedMode: undefined, text: 'hi' }]);
		expect(inserted).toHaveLength(2);
		expect(inserted[0]).toMatchObject({ providerMessageId: 'A1', text: null, deletedMode: 'everyone', providerTimestamp: at });
		expect(inserted[1]).toMatchObject({ providerMessageId: 'A2', text: 'hi', deletedMode: 'none' });
	});

	it('does not show twice a deleted message we hold under its own id', async () => {
		const { self, inserted } = fakeSync([], [
			{ id: 'm9', conversationId: 'conv-1', direction: 'inbound', providerTimestamp: new Date(+at + 1000) },
		]);
		await self.persistHistoryBatch(ACCOUNT, [tombstone('DELETION-ID')]);
		expect(inserted).toHaveLength(0);
	});

	it('marks a message we already have, without touching its text', async () => {
		const { self, inserted } = fakeSync([
			{ id: 'm1', conversationId: 'conv-1', providerMessageId: 'A1', deletedMode: 'none' },
			{ id: 'm2', conversationId: 'conv-1', providerMessageId: 'A2', deletedMode: 'everyone' },
		]);
		await self.persistHistoryBatch(ACCOUNT, [tombstone('A1'), tombstone('A2')]);
		expect(inserted).toHaveLength(0);
		expect(self.messageRepo.update).toHaveBeenCalledTimes(1);
		const [id, changes] = self.messageRepo.update.mock.calls[0];
		expect(id).toBe('m1');
		expect(Object.keys(changes).sort()).toEqual(['deletedMode', 'providerDeletedAt']);
		expect(self.emitScopedConversationEvent).toHaveBeenCalledTimes(1);
	});
});

describe('content of a message deleted before the sync', () => {
	const row = (extra: any = {}) => ({
		id: 'm1', conversationId: 'conv-1', providerMessageId: 'A1', deletedMode: 'everyone', type: 'text', text: null as string | null,
		direction: 'inbound', senderWaId: null as string | null, providerTimestamp: at, attachments: [] as any[], raw: { timestamp: 1 }, ...extra,
	});
	const conversation = { id: 'conv-1', accountId: ACCOUNT, providerChatId: '201011112222@c.us' };

	function service(sources: any[], replies: any[] = [], byTime: any[] = []) {
		const self: any = Object.create(WhatsAppSyncService.prototype);
		Object.assign(self, {
			messageRepo: {
				query: jest.fn(async (sql: string) =>
					/same_chat/.test(sql) ? byTime : sources.filter((s) => s.providerMessageId === 'A1').map((s) => ({ id: s.id })),
				),
				find: jest.fn(async ({ where }: any) =>
					where.quotedProviderMessageId ? replies : sources.filter((s) => where.id.value.includes(s.id)),
				),
				update: jest.fn(),
			},
			attachmentRepo: { create: (x: any) => x, save: jest.fn(async (x: any) => x) },
			emitScopedConversationEvent: jest.fn(async () => null),
			queuePendingAttachmentDownloads: jest.fn(),
			logger: { log: jest.fn(), debug: jest.fn(), warn: jest.fn() },
		});
		return self;
	}

	it('comes back, with its file, from the other number of the same owner', async () => {
		const file = { type: 'ptt', mimeType: 'audio/ogg', storagePath: 'uploads/a.ogg', downloadStatus: 'downloaded' };
		const self = service([{ ...row({ id: 'other', deletedMode: 'none', type: 'ptt', direction: 'outbound' }), attachments: [file], raw: { protocol: 'baileys', key: { id: 'A1', fromMe: true }, message: { audioMessage: {} } } }]);
		const mine: any = row();
		await self.restoreDeletedContent(conversation, [mine]);
		expect(mine).toMatchObject({ type: 'ptt', deletedMode: 'everyone', attachments: [{ messageId: 'm1', storagePath: 'uploads/a.ogg', downloadStatus: 'downloaded' }] });
		expect(mine.raw.key).toEqual({ remoteJid: '201011112222@c.us', id: 'A1', fromMe: false });
	});

	it('comes back when the phone listed it under the id of its deletion', async () => {
		const copy = { ...row({ id: 'o1', text: 'hey', direction: 'outbound' }), providerMessageId: 'REAL-ID' };
		const mine: any = row();
		await service([copy], [], [{ rowId: 'm1', id: 'o1' }]).restoreDeletedContent(conversation, [mine]);
		expect(mine).toMatchObject({ providerMessageId: 'A1', text: 'hey', deletedMode: 'everyone' });
	});

	it('guesses nothing when two messages fit', async () => {
		const copies = ['o1', 'o2'].map((id) => ({ ...row({ id, text: id }), providerMessageId: `REAL-${id}` }));
		const mine: any = row();
		await service(copies, [], copies.map((c) => ({ rowId: 'm1', id: c.id }))).restoreDeletedContent(conversation, [mine]);
		expect(mine.text).toBeNull();
	});

	it('comes back from a reply that quoted it', async () => {
		const reply = { id: 'r1', quotedProviderMessageId: 'A1', raw: { message: { extendedTextMessage: { text: 'ok', contextInfo: { quotedMessage: { conversation: 'the words' } } } } } };
		const mine: any = row();
		await service([], [reply]).restoreDeletedContent(conversation, [mine]);
		expect(mine.text).toBe('the words');
	});

	it('does not bring back view-once content, another message, or one deleted from our chat', async () => {
		const viewOnce: any = row();
		await service([{ ...row({ id: 'o' }), type: 'view_once', text: 'x' }]).restoreDeletedContent(conversation, [viewOnce]);
		expect(viewOnce.text).toBeNull();
		const later: any = row();
		await service([{ ...row({ id: 'o', text: 'x' }), providerTimestamp: new Date(+at + 3_600_000) }]).restoreDeletedContent(conversation, [later]);
		expect(later.text).toBeNull();
		const self = service([{ ...row({ id: 'o', text: 'x' }) }]);
		await self.restoreDeletedContent(conversation, [row({ raw: { protocol: 'baileys', message: { conversation: 'x' } } })]);
		expect(self.messageRepo.query).not.toHaveBeenCalled();
	});

	it('is kept when the message itself arrives after its deletion', async () => {
		const self = service([]);
		const existing = row();
		Object.assign(self, {
			requireAccountSnapshot: jest.fn(async () => ({ providerName: 'baileys' })),
			resolveChatPhoneDigits: jest.fn(async () => null),
			ensureConversation: jest.fn(async () => conversation),
			rememberGroupSender: jest.fn(async () => undefined),
		});
		self.messageRepo.findOne = jest.fn(async () => existing);
		const saved = await self.persistMessage(ACCOUNT, { ...tombstone('A1'), deletedMode: undefined, text: 'hello' }, null, false, { emitEvents: false });
		expect(saved).toMatchObject({ text: 'hello', deletedMode: 'everyone' });
		expect(self.emitScopedConversationEvent).toHaveBeenCalledTimes(1);
	});
});
