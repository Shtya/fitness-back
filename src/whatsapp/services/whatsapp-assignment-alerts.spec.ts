import { WhatsAppConversationType } from '../entities/whatsapp.entity';
import {
	ALERT_DELAY_MS,
	REPLY_QUIET_MS,
	WhatsAppAssignmentAlertsService,
	alertLine,
} from './whatsapp-assignment-alerts.service';

const CHAT = 'chat-nour';
const GROUP = 'group-makhzoun';

function setup(options: { assignedUserId?: string | null; sharing?: number } = {}) {
	// One assignee_unread row, driven by the service's own SQL.
	const row = { unread: 0, alerted: false };
	const conversation: any = {
		id: CHAT,
		accountId: 'acc',
		type: WhatsAppConversationType.DIRECT,
		providerChatId: '201000000001@s.whatsapp.net',
		assignedUserId: options.assignedUserId === undefined ? 'magdy' : options.assignedUserId,
		contact: { name: 'نور', phoneNumber: '201000000001' },
	};
	const rule: any = {
		id: 'rule',
		accountId: 'acc',
		userId: 'magdy',
		user: { name: 'أحمد مجدي' },
		targetConversationId: GROUP,
		createdByUserId: 'admin',
		isActive: true,
	};
	const ruleRepo: any = {
		findOne: jest.fn(async ({ where }: any) => (where.userId === rule.userId && rule.isActive ? rule : null)),
		count: jest.fn(async () => options.sharing || 1),
		update: jest.fn(async () => undefined),
		manager: {
			query: jest.fn(async (sql: string) => {
				if (sql.includes('alerted_at = now()')) {
					if (!row.unread || row.alerted) return [[], 0];
					row.alerted = true;
					return [[{ conversation_id: CHAT }], 1];
				}
				row.alerted = false;
				return [[], 1];
			}),
		},
	};
	let inbound: any;
	let outbound: any;
	const sync: any = {
		onInboundMessagePersisted: (fn: any) => ((inbound = fn), () => undefined),
		onOutboundMessagePersisted: (fn: any) => ((outbound = fn), () => undefined),
		sendText: jest.fn(async () => ({})),
	};
	const service = new WhatsAppAssignmentAlertsService(
		ruleRepo,
		{ findOne: jest.fn(async () => conversation) } as any,
		{ findOne: jest.fn(async () => ({ id: 'admin' })) } as any,
		{} as any,
		sync,
		{} as any,
	);
	service.onModuleInit();
	return {
		service,
		sync,
		conversation,
		rule,
		ruleRepo,
		row,
		clientWrites: async () => {
			row.unread += 1;
			await inbound('acc', { conversationId: conversation.id });
		},
		assigneeReads: () => Object.assign(row, { unread: 0, alerted: false }),
		someoneReplies: () => outbound('acc', { conversationId: conversation.id }),
		texts: () => sync.sendText.mock.calls.map((call: any[]) => call[2]),
	};
}

describe('assigned chat alerts', () => {
	beforeEach(() => jest.useFakeTimers());
	afterEach(() => jest.useRealTimers());

	it('tells the group once per unread, whatever the number of messages', async () => {
		const t = setup();
		await t.clientWrites();
		await t.clientWrites();
		expect(t.sync.sendText).not.toHaveBeenCalled();
		await jest.advanceTimersByTimeAsync(ALERT_DELAY_MS);
		await t.clientWrites();
		await jest.advanceTimersByTimeAsync(60_000);
		expect(t.sync.sendText.mock.calls).toEqual([[{ id: 'admin' }, GROUP, 'نور بعت مسج دلوقتي']]);

		t.assigneeReads();
		await t.clientWrites();
		await jest.advanceTimersByTimeAsync(ALERT_DELAY_MS);
		expect(t.texts()).toHaveLength(2);
	});

	it('says nothing when the assignee has the chat open and reads it at once', async () => {
		const t = setup();
		await t.clientWrites();
		t.assigneeReads();
		await jest.advanceTimersByTimeAsync(60_000);
		expect(t.sync.sendText).not.toHaveBeenCalled();
	});

	it('stays quiet while someone is answering, then tells the group if it is left unread', async () => {
		const t = setup();
		await t.someoneReplies();
		await t.clientWrites();
		await jest.advanceTimersByTimeAsync(60_000);
		await t.someoneReplies();
		await jest.advanceTimersByTimeAsync(REPLY_QUIET_MS);
		expect(t.sync.sendText).not.toHaveBeenCalled();
		await t.clientWrites();
		await jest.advanceTimersByTimeAsync(ALERT_DELAY_MS);
		expect(t.texts()).toHaveLength(1);
	});

	it('ignores chats nobody is assigned to, and people without an alert', async () => {
		for (const assignedUserId of [null, 'someone-else']) {
			const t = setup({ assignedUserId });
			await t.clientWrites();
			await jest.advanceTimersByTimeAsync(60_000);
			expect(t.sync.sendText).not.toHaveBeenCalled();
		}
	});

	it('never reports the alert group to itself', async () => {
		const t = setup();
		t.conversation.id = GROUP;
		await t.clientWrites();
		await jest.advanceTimersByTimeAsync(60_000);
		expect(t.sync.sendText).not.toHaveBeenCalled();
	});

	it('does not send when the alert was switched off while waiting', async () => {
		const t = setup();
		await t.clientWrites();
		t.rule.isActive = false;
		await jest.advanceTimersByTimeAsync(60_000);
		expect(t.sync.sendText).not.toHaveBeenCalled();
	});

	it('keeps the reason when sending fails, and tries again on the next message', async () => {
		const t = setup();
		t.sync.sendText.mockRejectedValueOnce(new Error('offline'));
		await t.clientWrites();
		await jest.advanceTimersByTimeAsync(60_000);
		expect(t.ruleRepo.update).toHaveBeenCalledWith('rule', { lastError: 'offline' });
		await t.clientWrites();
		await jest.advanceTimersByTimeAsync(ALERT_DELAY_MS);
		expect(t.texts()).toHaveLength(2);
	});

	it('names the staff member when several share the group', async () => {
		const t = setup({ sharing: 2 });
		await t.clientWrites();
		await jest.advanceTimersByTimeAsync(ALERT_DELAY_MS);
		expect(t.texts()).toEqual(['أحمد مجدي: نور بعت مسج دلوقتي']);
	});

	it('names groups and unsaved numbers', () => {
		const group = (subject: string) =>
			alertLine({ type: WhatsAppConversationType.GROUP, group: { subject } } as any);
		expect(group('مدار')).toBe('جروب مدار بعت مسج دلوقتي');
		expect(group('جروب مدار')).toBe('جروب مدار بعت مسج دلوقتي');
		expect(
			alertLine({
				type: WhatsAppConversationType.DIRECT,
				providerChatId: '123456789012345@lid',
				contact: { name: '123456789012345', phoneNumber: '201000000001' },
			} as any),
		).toBe('+201000000001 بعت مسج دلوقتي');
	});
});
