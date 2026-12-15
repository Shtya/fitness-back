import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { FindOperator } from 'typeorm';
import { UserRole, UserStatus } from 'entities/global.entity';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { RolesGuard } from './guard/roles.guard';

const { CLIENT, COACH, ADMIN, SUPER_ADMIN } = UserRole;
const COACH_A = '11111111-1111-4111-8111-111111111111';
const COACH_B = '22222222-2222-4222-8222-222222222222';
const COACH_SOLO = '33333333-3333-4333-8333-333333333333';

/** Org A: admin-a > COACH_A > client-a. Org B: admin-b > COACH_B > client-b. COACH_SOLO has no admin. */
function setup() {
	const users: any[] = [
		{ id: 'sa', role: SUPER_ADMIN },
		{ id: 'admin-a', role: ADMIN, adminId: 'sa' },
		{ id: 'admin-b', role: ADMIN, adminId: 'sa' },
		{ id: COACH_A, role: COACH, adminId: 'admin-a' },
		{ id: COACH_B, role: COACH, adminId: 'admin-b' },
		{ id: COACH_SOLO, role: COACH, adminId: null },
		{ id: 'client-a', role: CLIENT, adminId: 'admin-a', coachId: COACH_A },
		{ id: 'client-b', role: CLIENT, adminId: 'admin-b', coachId: COACH_B },
	].map(u => ({ name: u.id, email: `${u.id}@x.co`, status: UserStatus.ACTIVE, ...u }));

	const matches = (u: any, where: any) =>
		Object.entries(where).every(([k, v]) => (v instanceof FindOperator ? (v.value as any[]).includes(u[k]) : u[k] === v));
	const conditions: [string, any][] = [];
	const qb: any = { getManyAndCount: jest.fn(async () => [[], 0]) };
	for (const m of ['select', 'leftJoin', 'leftJoinAndSelect', 'orderBy', 'skip', 'take']) qb[m] = jest.fn(() => qb);
	qb.where = qb.andWhere = jest.fn((sql: string, params: any) => (conditions.push([sql, params]), qb));

	const userRepo = {
		metadata: { findColumnWithPropertyName: () => true },
		findOne: jest.fn(async ({ where }: any) => users.find(u => matches(u, where)) || null),
		find: jest.fn(async ({ where }: any) => users.filter(u => [].concat(where).some(w => matches(u, w)))),
		create: jest.fn((u: any) => u),
		save: jest.fn(async (u: any) => u),
		createQueryBuilder: jest.fn(() => qb),
	};
	const mail = { sendWelcomeWithPassword: jest.fn(async () => undefined) };
	const none = {} as any;
	const service = new AuthService(userRepo as any, none, none, none, none, none, none, mail as any, none);
	const c: any = new AuthController(service);
	const as = (id: string) => ({ user: users.find(u => u.id === id) });
	return { c, service, userRepo, conditions, as };
}

const refused = (run: () => Promise<any>) => expect(Promise.resolve().then(run)).rejects.toBeInstanceOf(ForbiddenException);

/** Whether the real RolesGuard lets this role reach the handler. */
function guardAllows(handler: keyof AuthController, role: UserRole) {
	const ctx: any = {
		getHandler: () => AuthController.prototype[handler],
		getClass: () => AuthController,
		switchToHttp: () => ({ getRequest: () => ({ method: 'GET', user: { role } }) }),
	};
	try {
		return new RolesGuard(new Reflector()).canActivate(ctx);
	} catch {
		return false;
	}
}

describe('role guards', () => {
	it.each([
		['listAdminsForSuper', [SUPER_ADMIN]],
		['getClientsByAdmin', [ADMIN, SUPER_ADMIN]],
		['getCoachesByAdmin', [ADMIN, SUPER_ADMIN]],
	] as [keyof AuthController, UserRole[]][])('%s is open only to %s', (handler, allowed) => {
		expect([CLIENT, COACH, ADMIN, SUPER_ADMIN].filter(r => guardAllows(handler, r))).toEqual(allowed);
	});
});

describe('POST /auth/register', () => {
	const dto = { name: 'n', email: 'new@x.co', password: 'secret1' };

	it.each([COACH, ADMIN, SUPER_ADMIN])('refuses a self-declared %s', async role => {
		const { c, userRepo } = setup();
		await refused(() => c.register({ ...dto, role }));
		expect(userRepo.save).not.toHaveBeenCalled();
	});

	it.each([undefined, CLIENT])('registers a pending client when role is %s', async role => {
		const { c, userRepo } = setup();
		await c.register({ ...dto, role });
		expect(userRepo.save).toHaveBeenCalledWith(expect.objectContaining({ role: CLIENT, status: UserStatus.PENDING }));
	});
});

describe('GET /auth/user/:id', () => {
	it.each([
		['admin-a', 'client-b'],
		['admin-a', 'admin-b'],
		['admin-a', 'sa'],
		[COACH_A, 'client-b'],
		[COACH_A, 'admin-a'],
	])('refuses %s reading %s', async (actor, target) => {
		const { c, as } = setup();
		await refused(() => c.getUserById(target, as(actor)));
	});

	it.each([
		['admin-a', 'client-a'],
		['admin-a', COACH_A],
		[COACH_A, 'client-a'],
		[COACH_A, COACH_A],
		['sa', 'client-b'],
	])('lets %s read %s', async (actor, target) => {
		const { c, as } = setup();
		await expect(c.getUserById(target, as(actor))).resolves.toMatchObject({ id: target });
	});
});

describe.each([
	['GET /auth/admin/:adminId/coaches', (c: any, id: string, req: any) => c.getCoachesByAdmin(id, req)],
	['GET /auth/admin/:adminId/clients', (c: any, id: string, req: any) => c.getClientsByAdmin(id, req)],
])('%s', (_route, act) => {
	it.each([
		['admin-a', 'admin-b'],
		['admin-a', 'sa'],
		[COACH_A, 'admin-a'],
	])('refuses %s listing under %s', async (actor, adminId) => {
		const { c, userRepo, as } = setup();
		await refused(() => act(c, adminId, as(actor)));
		expect(userRepo.createQueryBuilder).not.toHaveBeenCalled();
	});

	it.each([
		['admin-a', 'admin-a'],
		['sa', 'admin-b'],
	])('lets %s list under %s', async (actor, adminId) => {
		const { c, conditions, as } = setup();
		await act(c, adminId, as(actor));
		expect(conditions).toContainEqual(['u.adminId = :adminId', { adminId }]);
	});
});

describe('GET /auth/coach/:coachId/clients', () => {
	it.each([
		['admin-a', COACH_B],
		['admin-a', COACH_SOLO],
		['admin-a', 'not-a-uuid'],
		[COACH_A, COACH_B],
	])('refuses %s listing clients of %s', async (actor, coachId) => {
		const { c, userRepo, as } = setup();
		await refused(() => c.getClientsByCoach(coachId, as(actor)));
		expect(userRepo.createQueryBuilder).not.toHaveBeenCalled();
	});

	it.each([
		['admin-a', COACH_A],
		['admin-a', 'admin-a'],
		[COACH_A, COACH_A],
		['sa', COACH_B],
	])('lets %s list clients of %s', async (actor, coachId) => {
		const { c, conditions, as } = setup();
		await c.getClientsByCoach(coachId, as(actor));
		expect(conditions).toContainEqual(['u.coachId = :coachId', { coachId }]);
	});
});

describe('GET /auth/users', () => {
	it.each([{}, { role: 'admin' }, { myOnly: 'true' }])('limits a coach to their own clients with query %j', async query => {
		const { c, conditions, as } = setup();
		await c.listUsers(query, as(COACH_A));
		expect(conditions).toContainEqual(['user.role = :clientRole AND user.coachId = :coachId', { clientRole: CLIENT, coachId: COACH_A }]);
	});

	it('leaves the super admin unrestricted', async () => {
		const { c, conditions, as } = setup();
		await c.listUsers({}, as('sa'));
		expect(conditions).toEqual([]);
	});
});

describe('coach pickers', () => {
	const ids = (list: any[]) => list.map(u => u.id).sort();

	it.each([
		['admin-a', [COACH_A]],
		[COACH_A, [COACH_A]],
		[COACH_SOLO, [COACH_SOLO]],
		['sa', [COACH_A, COACH_B, COACH_SOLO]],
	])('GET /auth/coaches shows %s only %j', async (actor, expected) => {
		const { c, as } = setup();
		expect(ids(await c.listCoaches(as(actor)))).toEqual([...expected].sort());
	});

	it.each([
		['admin-a', [COACH_A, 'admin-a']],
		[COACH_A, [COACH_A, 'admin-a']],
		['client-a', [COACH_A, 'admin-a']],
		['sa', [COACH_A, COACH_B, COACH_SOLO, 'admin-a', 'admin-b']],
	])('GET /auth/coaches/select shows %s only %j', async (actor, expected) => {
		const { c, as } = setup();
		expect(ids(await c.getCoachesForSelect(as(actor)))).toEqual([...expected].sort());
	});
});

describe('POST /auth/admin/users', () => {
	const body = { name: 'n', email: 'new@x.co', role: 'client', password: 'secret1' };

	it('refuses attaching a new client to another organization\'s coach', async () => {
		const { c, userRepo, as } = setup();
		await refused(() => c.createUserByAdmin({ ...body, coachId: COACH_B }, as('admin-a')));
		expect(userRepo.save).not.toHaveBeenCalled();
	});

	it.each([
		['admin-a', COACH_A, 'admin-a'],
		['sa', COACH_B, 'admin-b'],
	])('lets %s create a client for %s, owned by %s', async (actor, coachId, adminId) => {
		const { c, userRepo, as } = setup();
		await c.createUserByAdmin({ ...body, coachId }, as(actor));
		expect(userRepo.save).toHaveBeenCalledWith(expect.objectContaining({ coachId, adminId }));
	});
});
