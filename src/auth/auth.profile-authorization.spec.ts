import { ForbiddenException, NotFoundException, RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { UserRole } from 'entities/global.entity';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';

const A = { id: 'admin-a', role: UserRole.ADMIN };
const B = { id: 'admin-b', role: UserRole.ADMIN };
const coach = { id: 'coach-a', role: UserRole.COACH };
const client = { id: 'client-a', role: UserRole.CLIENT };
const superAdmin = { id: 'sa', role: UserRole.SUPER_ADMIN };

function setup() {
	const users: any[] = [
		{ ...superAdmin, name: 'old' },
		{ ...A, name: 'old' },
		{ ...B, name: 'old' },
		{ ...coach, name: 'old', adminId: A.id },
		{ id: 'coach-a2', role: UserRole.COACH, name: 'old', adminId: A.id },
		{ ...client, name: 'old', adminId: A.id, coachId: coach.id },
		{ id: 'client-a2', role: UserRole.CLIENT, name: 'old', adminId: A.id, coachId: 'coach-a2' },
		{ id: 'client-of-admin-b', role: UserRole.CLIENT, name: 'old', adminId: null, coachId: B.id },
		{ id: 'orphan', role: UserRole.CLIENT, name: 'old', adminId: null, coachId: null },
	];
	const userRepo = {
		findOne: jest.fn(async ({ where }: any) => users.find(u => u.id === where.id) || null),
		save: jest.fn(async (u: any) => u),
	};
	const none = {} as any;
	const service = new AuthService(userRepo as any, none, none, none, none, none, none, none, none);
	return { controller: new AuthController(service), userRepo, find: (id: string) => users.find(u => u.id === id) };
}

// Both routes that edit a profile must apply the same rule.
const routes: [string, (c: AuthController, actor: any, id: string) => Promise<any>][] = [
	['PUT /auth/profile', (c, actor, id) => c.updateProfileMe({ user: actor }, { id, name: 'new' } as any)],
	['PUT /auth/profile/:id', (c, actor, id) => c.updateProfile(id, { name: 'new' }, { user: actor })],
];

describe.each(routes)('%s authorization', (_route, update) => {
	it.each([
		['a client edits themselves', client, client.id],
		['a coach edits their own client', coach, client.id],
		['an admin edits a client they own', A, client.id],
		['an admin edits a coach they own', A, coach.id],
		['an admin edits a client they coach directly', B, 'client-of-admin-b'],
		['a super admin edits anyone', superAdmin, client.id],
	])('allows when %s', async (_case, actor, id) => {
		const { controller, userRepo, find } = setup();
		await update(controller, actor, id);
		expect(find(id).name).toBe('new');
		expect(userRepo.save).toHaveBeenCalledTimes(1);
	});

	it.each([
		['a client edits another client', client, 'client-a2'],
		['a client edits their coach', client, coach.id],
		["a coach edits another coach's client", coach, 'client-a2'],
		['a coach edits a fellow coach', coach, 'coach-a2'],
		['a coach edits their admin', coach, A.id],
		["an admin edits another admin's client", B, client.id],
		['an admin edits another admin', B, A.id],
		['an admin edits a super admin', A, superAdmin.id],
		['an admin edits a user nobody owns', A, 'orphan'],
		['there is no signed-in user', undefined, client.id],
	])('refuses when %s', async (_case, actor, id) => {
		const { controller, userRepo, find } = setup();
		await expect(update(controller, actor, id)).rejects.toBeInstanceOf(ForbiddenException);
		expect(find(id).name).toBe('old');
		expect(userRepo.save).not.toHaveBeenCalled();
	});

	it('reports a missing user as not found', async () => {
		const { controller } = setup();
		await expect(update(controller, superAdmin, 'missing')).rejects.toBeInstanceOf(NotFoundException);
	});
});

it('PUT /auth/profile without an id edits the signed-in user', async () => {
	const { controller, find } = setup();
	await controller.updateProfileMe({ user: client }, { name: 'new' } as any);
	expect(find(client.id).name).toBe('new');
});

it('registers PUT /auth/profile/:id once, so no unguarded duplicate can shadow it', () => {
	const proto = AuthController.prototype as any;
	const handlers = Object.getOwnPropertyNames(proto).filter(
		name =>
			Reflect.getMetadata(PATH_METADATA, proto[name]) === 'profile/:id' &&
			Reflect.getMetadata(METHOD_METADATA, proto[name]) === RequestMethod.PUT,
	);
	expect(handlers).toEqual(['updateProfile']);
});

describe('birth date', () => {
	const save = async (birthDate: unknown) => {
		const { controller, find } = setup();
		await controller.updateProfile(client.id, { birthDate }, { user: client });
		return find(client.id).birthDate;
	};

	it('is saved, and can be emptied', async () => {
		expect(await save('1995-04-30')).toBe('1995-04-30');
		expect(await save('1995-04-30T00:00:00.000Z')).toBe('1995-04-30');
		expect(await save('')).toBeNull();
	});

	it.each(['1995-02-30', 'soon', '2999-01-01', 42])('refuses %s', async value => {
		await expect(save(value)).rejects.toThrow('Invalid birth date');
	});
});
