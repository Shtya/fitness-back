import { WhatsAppBoardsService } from './whatsapp-boards.service';

const ACCOUNT = 'acc';
const owner = { id: 'owner' } as any;
const helper = { id: 'helper' } as any;

/** In-memory repos: enough of TypeORM's find/findOne/save/update for this service. */
function repo(rows: any[]) {
	const match = (row: any, where: any = {}) =>
		Object.entries(where).every(([key, want]: [string, any]) =>
			want && typeof want === 'object' && Array.isArray(want._value) ? want._value.includes(row[key]) : row[key] === want,
		);
	const sorted = (list: any[], order: any) => (order?.orderIndex ? [...list].sort((a, b) => a.orderIndex - b.orderIndex) : list);
	return {
		rows,
		find: jest.fn(async ({ where, order }: any) => sorted(rows.filter(r => match(r, where)), order)),
		findOne: jest.fn(async ({ where }: any) => rows.find(r => match(r, where)) || null),
		create: (value: any) => ({ ...value }),
		save: jest.fn(async (value: any) => {
			if (!value.id) value.id = `new-${rows.length}`;
			if (!rows.includes(value)) rows.push(value);
			return value;
		}),
		update: jest.fn(async (where: any, patch: any) => rows.filter(r => match(r, where)).forEach(r => Object.assign(r, patch))),
		softDelete: jest.fn(async (where: any) => {
			for (const r of rows.filter(x => match(x, where))) rows.splice(rows.indexOf(r), 1);
		}),
		createQueryBuilder: () => {
			const qb: any = { select: () => qb, where: () => qb, getRawOne: async () => ({ max: '9' }) };
			return qb;
		},
	};
}

const card = (id: string, orderIndex: number, extra: any = {}) => ({
	id, boardId: 'b', columnId: 'todo', title: id, orderIndex, createdByUserId: 'owner', assignedUserId: null, conversationId: null, comments: [], ...extra,
});

function setup() {
	const cards = repo([
		card('plain', 0),
		card('secret', 1, { conversationId: 'chat-other' }),
		card('shared', 2, { conversationId: 'chat-mine' }),
		// its chat was cleared from the card, but the messages it was made from are still linked
		card('linked', 3),
	]);
	const gateway = { emitAccountEvent: jest.fn() };
	const access = {
		assertAccountPermission: jest.fn(async () => ({})),
		getAccountAccess: jest.fn(async () => ({ canView: true, canUse: true })),
		canSeeAllConversations: jest.fn((user: any) => user.id === 'owner'),
		assertConversationVisible: jest.fn(),
	};
	const service = new WhatsAppBoardsService(
		repo([{ id: 'b', accountId: ACCOUNT, isDefault: true, name: 'Tasks' }]) as any,
		repo([{ id: 'todo', boardId: 'b', name: 'To Do', orderIndex: 0 }]) as any,
		cards as any,
		repo([{ id: 'l1', cardId: 'linked', conversationId: 'chat-other', snippet: 'private words' }]) as any,
		repo([]) as any,
		repo([
			{ id: 'chat-mine', accountId: ACCOUNT, assignedUserId: 'helper' },
			{ id: 'chat-other', accountId: ACCOUNT, assignedUserId: null },
		]) as any,
		access as any,
		gateway as any,
	);
	return { service, cards, gateway };
}

const titles = (board: any) => board.cards.map((c: any) => c.title);

describe('tasks board shared with the people assigned to chats', () => {
	it('shows the owner everything, and the helper everything but tasks from chats they cannot open', async () => {
		const { service } = setup();
		expect(titles(await service.getDefaultBoard(owner, ACCOUNT))).toEqual(['plain', 'secret', 'shared', 'linked']);
		const board = await service.getDefaultBoard(helper, ACCOUNT);
		expect(titles(board)).toEqual(['plain', 'shared']);
		expect(JSON.stringify(board)).not.toContain('private words');
	});

	it('what one writes the other sees, and both are told to reload', async () => {
		const { service, gateway } = setup();
		await service.createCard(helper, ACCOUNT, { title: 'from helper', columnId: 'todo' } as any);
		await service.createCard(owner, ACCOUNT, { title: 'from owner', columnId: 'todo' } as any);
		expect(titles(await service.getDefaultBoard(owner, ACCOUNT))).toEqual(expect.arrayContaining(['from helper', 'from owner']));
		expect(titles(await service.getDefaultBoard(helper, ACCOUNT))).toEqual(expect.arrayContaining(['from helper', 'from owner']));
		expect(gateway.emitAccountEvent.mock.calls).toEqual([
			[ACCOUNT, 'board_changed', { byUserId: 'helper' }],
			[ACCOUNT, 'board_changed', { byUserId: 'owner' }],
		]);
	});

	it('refuses to edit, move or delete a task the helper cannot see', async () => {
		const { service, cards } = setup();
		await expect(service.updateCard(helper, ACCOUNT, 'secret', { title: 'x' } as any)).rejects.toThrow('Card not found');
		await expect(service.moveCard(helper, ACCOUNT, 'linked', { columnId: 'todo' } as any)).rejects.toThrow('Card not found');
		await expect(service.deleteCard(helper, ACCOUNT, 'secret')).rejects.toThrow('Card not found');
		expect(cards.rows).toHaveLength(4);
	});

	it('reordering by the helper leaves hidden tasks in their place', async () => {
		const { service } = setup();
		await service.reorderCards(helper, ACCOUNT, { columnId: 'todo', cardIds: ['shared', 'plain', 'secret'] } as any);
		expect(titles(await service.getDefaultBoard(owner, ACCOUNT))).toEqual(['shared', 'secret', 'plain', 'linked']);
	});

	it('two comments written at the same moment are both kept', async () => {
		const { service, cards } = setup();
		await service.updateCard(owner, ACCOUNT, 'plain', { comments: [{ id: 'c1', authorId: 'owner', text: 'mine' }] } as any);
		await service.updateCard(helper, ACCOUNT, 'plain', { comments: [{ id: 'c2', authorId: 'helper', text: 'theirs' }] } as any);
		expect(cards.rows[0].comments.map((c: any) => c.id)).toEqual(['c1', 'c2']);
		// removing your own comment still works
		await service.updateCard(helper, ACCOUNT, 'plain', { comments: [{ id: 'c1', authorId: 'owner', text: 'mine' }] } as any);
		expect(cards.rows[0].comments.map((c: any) => c.id)).toEqual(['c1']);
	});
});
