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

function fakeSync(stored: any[]) {
	const inserted: any[] = [];
	const insert: any = { insert: () => insert, into: () => insert, orIgnore: () => insert, execute: async () => undefined };
	insert.values = (rows: any[]) => (inserted.push(...rows), insert);
	const self: any = Object.create(WhatsAppSyncService.prototype);
	Object.assign(self, {
		messageRepo: { find: jest.fn(async () => stored), update: jest.fn(), createQueryBuilder: () => insert },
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
