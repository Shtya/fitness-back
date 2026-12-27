import { BaileysProvider, rereadUnsupportedRaw } from './baileys.provider';
import { WhatsAppSyncService } from '../services/whatsapp-sync.service';

const key = { remoteJid: '13135550002@s.whatsapp.net', id: 'AI1', fromMe: false };
const provider = () => new BaileysProvider('account-ai') as any;
const normalize = (message: any) => provider().normalizeWaMessage({ key, message, messageTimestamp: 1766230000 });
const bytes = (value: any) => Buffer.from(JSON.stringify(value));
const picture = (n: number, expires = Date.now() + 9e8) => ({
	__typename: 'GenAIImagePrimitive',
	full_image: { url: `https://mmg.whatsapp.net/p${n}.png`, mime_type: 'image/png', expiration_timestamp_ms: String(expires) },
});
const reply = (text: string, images: any[] = [], more: any[] = []) => ({
	richResponseMessage: {
		messageType: 1,
		submessages: [...(text ? [{ messageType: 2, messageText: text }] : []), ...more],
		unifiedResponse: {
			data: bytes({ sections: images.length ? [{ view_model: { __typename: 'GenAIGridLayoutViewModel', primitives: images } }] : [] }),
		},
	},
});
/** What a database row holds: JSON, bytes as base64 text. */
const stored = (message: any) => {
	const copy = { richResponseMessage: { ...message.richResponseMessage } };
	copy.richResponseMessage.unifiedResponse = { data: message.richResponseMessage.unifiedResponse.data.toString('base64') };
	return { key, messageTimestamp: 1766230000, unsupportedContent: JSON.parse(JSON.stringify(copy)) };
};

describe('Meta AI replies (richResponseMessage)', () => {
	it('shows the text', () => {
		expect(normalize(reply('Here are **two ideas**'))).toMatchObject({ type: 'text', text: 'Here are **two ideas**' });
	});

	it('shows its pictures, and only from WhatsApp servers', () => {
		const evil = { ...picture(9), full_image: { ...picture(9).full_image, url: 'https://whatsapp.net.evil.com/a.png' } };
		const out = normalize(reply('Logos', [picture(1), picture(2), evil]));
		expect(out.type).toBe('image');
		expect(out.attachments.map((item: any) => item.providerMediaId)).toEqual(['AI1:rich-0', 'AI1:rich-1']);
		expect(out.richImages).toHaveLength(2);
	});

	it('keeps the text when the pictures have expired', () => {
		expect(normalize(reply('Logos', [picture(1, 1e12)]))).toMatchObject({ type: 'text', text: 'Logos', attachments: [] });
	});

	it('reads code and tables', () => {
		const { text } = normalize(
			reply('Run this:', [], [
				{ codeMetadata: { codeLanguage: 'js', codeBlocks: [{ codeContent: 'a();' }] } },
				{ tableMetadata: { rows: [{ items: ['Plan', 'Price'] }, { items: ['Basic', '100'] }] } },
			]),
		);
		expect(text).toContain('```js\na();\n```');
		expect(text).toContain('| Basic | 100 |');
	});

	it('finds text that only the newer layout holds, however deep', () => {
		const message = reply('');
		message.richResponseMessage.unifiedResponse.data = bytes({
			sections: [{ view_model: { items: [{ card: { body: { text: 'Deep text', __typename: 'Any' } } }] } }],
		});
		expect(normalize(message)).toMatchObject({ type: 'text', text: 'Deep text' });
	});

	it('reads a row an older server saved as not supported', () => {
		expect(rereadUnsupportedRaw(stored(reply('Saved before')))).toMatchObject({ type: 'text', text: 'Saved before' });
		expect(rereadUnsupportedRaw(stored(reply('')))).toBeNull();
	});

	it('marks a growing reply as one, not as an edit by the sender', () => {
		const target = provider();
		target.emit = jest.fn();
		target.emitEdit('AI1', reply('Thinking about it', [picture(1)]), new Date(), false);
		expect(target.emit).toHaveBeenCalledWith(expect.objectContaining({ text: 'Thinking about it', aiReply: { images: [expect.anything()] } }));
		target.emit.mockClear();
		target.emitEdit('AI1', { conversation: 'edited' }, new Date(), false);
		expect(target.emit.mock.calls[0][0]).not.toHaveProperty('aiReply');
	});
});

describe('saving and repairing them', () => {
	function fakeSync(row: any) {
		const self: any = Object.create(WhatsAppSyncService.prototype);
		Object.assign(self, {
			messageRepo: {
				findOne: jest.fn(async () => row),
				update: jest.fn(async (_id: string, patch: any) => void Object.assign(row, patch)),
				find: jest.fn(async () => [row]),
			},
			attachmentRepo: { create: (item: any) => item, save: jest.fn(async (items: any[]) => items) },
			emitScopedConversationEvent: jest.fn(async () => null),
			queuePendingAttachmentDownloads: jest.fn(),
			logger: { log: jest.fn(), warn: jest.fn() },
		});
		return self;
	}
	const row = (patch: any) => ({ id: 'm1', conversationId: 'c1', providerMessageId: 'AI1', attachments: [], ...patch });

	it('"get it again" reads the saved copy without asking the phone', async () => {
		const saved = row({ type: 'unsupported', text: 'richResponseMessage', raw: stored(reply('Saved before')) });
		const self = fakeSync(saved);
		const getMessages = jest.fn();
		self.resolveMessageAction = jest.fn(async () => ({ conversation: { accountId: 'a1' }, message: saved, provider: { getMessages } }));
		expect(await self.refetchUnsupportedMessage({}, 'c1', 'm1')).toMatchObject({ repaired: true, type: 'text', text: 'Saved before' });
		expect(getMessages).not.toHaveBeenCalled();
	});

	it('repairs saved rows at start', async () => {
		const saved = row({ type: 'unsupported', text: 'richResponseMessage', raw: stored(reply('Logos', [picture(1)])) });
		await fakeSync(saved).rereadSavedMessages();
		expect(saved).toMatchObject({ type: 'image', text: 'Logos' });
		expect(saved.attachments).toHaveLength(1);
	});

	it('a reply that began empty becomes readable when its text arrives', async () => {
		const saved = row({ type: 'unsupported', text: 'richResponseMessage', raw: {} });
		const self = fakeSync(saved);
		await self.persistMessageEdit('a1', { providerMessageId: 'AI1', text: 'Done', editedAt: new Date(), fromMe: false, aiReply: { images: [] } });
		expect(saved).toMatchObject({ type: 'text', text: 'Done' });
		expect(saved).not.toHaveProperty('editHistory');
	});
});
