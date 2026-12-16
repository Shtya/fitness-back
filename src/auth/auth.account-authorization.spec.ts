import { BadRequestException, ForbiddenException } from '@nestjs/common';
import * as bcrypt from 'bcryptjs';
import { UserRole, UserStatus } from 'entities/global.entity';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';

const { CLIENT, COACH, ADMIN, SUPER_ADMIN } = UserRole;

/** Org A: admin-a > coach-a, coach-a2. Org B: admin-b > coach-b. Admins are created by the super admin. */
function setup() {
	const users: any[] = [
		{ id: 'sa', role: SUPER_ADMIN },
		{ id: 'admin-a', role: ADMIN, adminId: 'sa' },
		{ id: 'admin-b', role: ADMIN, adminId: 'sa' },
		{ id: 'coach-a', role: COACH, adminId: 'admin-a' },
		{ id: 'coach-a2', role: COACH, adminId: 'admin-a' },
		{ id: 'coach-b', role: COACH, adminId: 'admin-b' },
		{ id: 'client-a', role: CLIENT, adminId: 'admin-a', coachId: 'coach-a' },
		{ id: 'client-a2', role: CLIENT, adminId: 'admin-a', coachId: 'coach-a2' },
		{ id: 'client-free', role: CLIENT, adminId: 'admin-a', coachId: null },
		{ id: 'client-b', role: CLIENT, adminId: 'admin-b', coachId: 'coach-b' },
	].map(u => ({ name: u.id, email: `${u.id}@x.co`, phone: '123', password: 'old', status: UserStatus.ACTIVE, ...u }));
	const find = (id: string) => users.find(u => u.id === id);
	const userRepo = {
		findOne: jest.fn(async ({ where }: any) => find(where.id) || null),
		save: jest.fn(async (u: any) => u),
		remove: jest.fn(async (u: any) => users.splice(users.indexOf(u), 1)),
	};
	// deleteUser clears references and removes the user in one transaction.
	(userRepo as any).manager = {
		transaction: jest.fn(async (work: any) => work({ query: jest.fn(async () => undefined), remove: userRepo.remove })),
	};
	const none = {} as any;
	const service = new AuthService(userRepo as any, none, none, none, none, none, none, none, none);
	const as = (id: string) => ({ user: find(id) });
	return { c: new AuthController(service), userRepo, find, as };
}

const denied = async (p: Promise<any>, repo: any) => {
	await expect(p).rejects.toBeInstanceOf(ForbiddenException);
	expect(repo.save).not.toHaveBeenCalled();
	expect(repo.remove).not.toHaveBeenCalled();
};

describe('PUT /auth/user/:id', () => {
	it.each([
		['coach-a', 'sa'],
		['coach-a', 'admin-a'],
		['coach-a', 'client-a2'],
		['coach-a', 'client-b'],
		['coach-a', 'coach-a'],
		['admin-a', 'sa'],
		['admin-a', 'admin-b'],
		['admin-a', 'client-b'],
		['admin-a', 'admin-a'],
	])('refuses %s editing %s', async (actor, target) => {
		const { c, userRepo, as } = setup();
		await denied(c.updateUser(target, { password: 'hacked-pass' }, as(actor)), userRepo);
	});

	it('refuses an admin granting super admin, and a coach setting a password', async () => {
		const { c, userRepo, as } = setup();
		await denied(c.updateUser('client-a', { role: SUPER_ADMIN }, as('admin-a')), userRepo);
		await denied(c.updateUser('client-a', { role: [SUPER_ADMIN] }, as('admin-a')), userRepo);
		await denied(c.updateUser('client-a', { password: 'new-pass' }, as('coach-a')), userRepo);
	});

	it('lets the owning admin and the super admin edit, including the password', async () => {
		const { c, find, as } = setup();
		await c.updateUser('client-a', { password: 'new-pass', role: CLIENT, coachId: 'coach-a2' }, as('admin-a'));
		expect(await bcrypt.compare('new-pass', find('client-a').password)).toBe(true);
		expect(find('client-a').coachId).toBe('coach-a2');
		await c.updateUser('admin-b', { name: 'renamed' }, as('sa'));
		expect(find('admin-b').name).toBe('renamed');
	});

	it('lets a coach renew and update their own client, without status or role', async () => {
		const { c, find, as } = setup();
		const dto = { phone: '999', subscriptionStart: '2026-01-01', subscriptionEnd: '2026-02-01', role: ADMIN, status: UserStatus.SUSPENDED };
		await c.updateUser('client-a', dto, as('coach-a'));
		expect(find('client-a')).toMatchObject({ phone: '999', subscriptionEnd: '2026-02-01', role: CLIENT, status: UserStatus.ACTIVE });
	});

	it('refuses moving a client to a coach in another organization', async () => {
		const { c, userRepo, as } = setup();
		await denied(c.updateUser('client-a', { coachId: 'coach-b' }, as('admin-a')), userRepo);
	});
});

describe('POST /auth/coach/assign', () => {
	it.each([
		['coach-a', 'client-b', 'coach-a'],
		['coach-a', 'client-a2', 'coach-a'],
		['coach-a', 'admin-a', 'coach-a'],
		['coach-a', 'client-a', 'coach-b'],
		['admin-a', 'client-b', 'coach-a'],
		['admin-a', 'client-a', 'coach-b'],
	])('refuses %s assigning %s to %s', async (actor, client, coach) => {
		const { c, userRepo, as } = setup();
		await denied(c.assignCoach(client, coach, as(actor)), userRepo);
	});

	it.each([
		['coach-a', 'client-free', 'coach-a', 'admin-a'],
		['coach-a', 'client-a', 'coach-a2', 'admin-a'],
		['admin-a', 'client-a', 'coach-a2', 'admin-a'],
		['admin-a', 'client-a', 'admin-a', 'admin-a'],
		['sa', 'client-a', 'coach-b', 'admin-b'],
	])('lets %s assign %s to %s, owned by %s', async (actor, client, coach, owner) => {
		const { c, find, as } = setup();
		await c.assignCoach(client, coach, as(actor));
		expect(find(client)).toMatchObject({ coachId: coach, adminId: owner });
	});

	it('refuses a target that is not a coach', async () => {
		const { c, as } = setup();
		await expect(c.assignCoach('client-a', 'client-a2', as('sa'))).rejects.toBeInstanceOf(BadRequestException);
	});
});

describe.each([
	['DELETE /auth/user/:id', (c: AuthController, id: string, req: any) => c.deleteUser(id, req)],
	['PUT /auth/status/:id', (c: AuthController, id: string, req: any) => c.setStatus(id, UserStatus.SUSPENDED, req)],
])('%s', (route, act) => {
	it.each([
		['admin-a', 'client-b'],
		['admin-a', 'admin-b'],
		['admin-a', 'sa'],
		['admin-a', 'admin-a'],
	])('refuses %s acting on %s', async (actor, target) => {
		const { c, userRepo, as } = setup();
		await denied(act(c, target, as(actor)), userRepo);
	});

	it.each([
		['admin-a', 'client-a'],
		['admin-a', 'coach-a'],
		['sa', 'admin-b'],
	])('lets %s act on %s', async (actor, target) => {
		const { c, find, as } = setup();
		await act(c, target, as(actor));
		if (route.startsWith('DELETE')) expect(find(target)).toBeUndefined();
		else expect(find(target).status).toBe(UserStatus.SUSPENDED);
	});
});

it('DELETE /auth/me still lets any user delete their own account', async () => {
	const { c, find, as } = setup();
	await c.deleteMyAccount(as('client-a'));
	expect(find('client-a')).toBeUndefined();
});

describe('GET /auth/profile/:id', () => {
	it.each([
		['client-a', 'client-a'],
		['coach-a', 'client-a'],
		['admin-a', 'client-a'],
		['sa', 'client-a'],
	])('gives %s the full profile of %s', async (actor, target) => {
		const { c, as } = setup();
		expect(await c.getProfile(target, as(actor))).toMatchObject({ id: target, email: `${target}@x.co` });
	});

	it('gives a client only the name of their own coach', async () => {
		const { c, as } = setup();
		expect(await c.getProfile('coach-a', as('client-a'))).toEqual({ id: 'coach-a', name: 'coach-a', role: COACH });
	});

	it.each([
		['client-a', 'client-a2'],
		['client-a', 'coach-b'],
		['coach-a', 'client-b'],
		['admin-a', 'client-b'],
	])('refuses %s reading %s', async (actor, target) => {
		const { c, as } = setup();
		await expect(c.getProfile(target, as(actor))).rejects.toBeInstanceOf(ForbiddenException);
	});
});
