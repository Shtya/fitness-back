import { UserRole } from 'entities/global.entity';
import { PersonAccessGuard } from './person-access.guard';

const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const [adminA, coachA, clientA, client2A, adminB, clientB] = [1, 2, 3, 4, 5, 6].map(id);
const people: any = {
	[clientA]: { id: clientA, adminId: adminA, coachId: coachA },
	[client2A]: { id: client2A, adminId: adminA, coachId: null },
	[clientB]: { id: clientB, adminId: adminB, coachId: null },
};
const guard = new PersonAccessGuard({ getRepository: () => ({ findOne: async ({ where }: any) => people[where.id] ?? null }) } as any);
const ask = (user: any, request: any) => guard.canActivate({ switchToHttp: () => ({ getRequest: () => ({ user, ...request }) }) } as any);

const client = { id: clientA, role: UserRole.CLIENT, adminId: adminA };
const coach = { id: coachA, role: UserRole.COACH, adminId: adminA };
const admin = { id: adminA, role: UserRole.ADMIN, adminId: null };

describe('PersonAccessGuard', () => {
	it('lets people reach their own data, and endpoints without an id', async () => {
		await expect(ask(client, { query: { userId: clientA } })).resolves.toBe(true);
		await expect(ask(client, {})).resolves.toBe(true);
	});

	it('stops a client from reaching another client, in the same gym or another', async () => {
		await expect(ask(client, { query: { userId: client2A } })).rejects.toThrow('Access denied');
		await expect(ask(client, { params: { userId: clientB } })).rejects.toThrow('Access denied');
	});

	it('lets staff reach their own organization only', async () => {
		await expect(ask(coach, { params: { clientId: client2A } })).resolves.toBe(true);
		await expect(ask(admin, { query: { userId: clientA } })).resolves.toBe(true);
		await expect(ask(coach, { query: { userId: clientB } })).rejects.toThrow('Access denied');
		await expect(ask(admin, { query: { userId: clientB } })).rejects.toThrow('Access denied');
	});

	it('checks every id and refuses repeated or malformed ones', async () => {
		await expect(ask(client, { params: { userId: clientA }, query: { userId: clientB } })).rejects.toThrow('Access denied');
		await expect(ask(client, { query: { userId: [clientA, clientB] } })).rejects.toThrow('Invalid user id');
	});
});
