import { GUARDS_METADATA } from '@nestjs/common/constants';
import { UserRole } from 'entities/global.entity';
import { JwtAuthGuard } from './guard/jwt-auth.guard';
import { RolesGuard } from './guard/roles.guard';
import { UserDirectoryController, UserDirectoryService } from './user-directory.service';

/** A query builder that records its calls and answers from `result`. */
function builder(result: any) {
	const calls: any[] = [];
	const qb: any = new Proxy(
		{ calls },
		{
			get: (target: any, name: string) => {
				if (name === 'calls') return calls;
				if (name === 'then') return undefined;
				if (['getMany', 'getRawMany', 'getManyAndCount', 'getCount'].includes(name)) return async () => result;
				return (...args: any[]) => {
					calls.push([name, ...args]);
					return qb;
				};
			},
		},
	);
	return qb;
}

function setup(builders: any[], found: any[] = []) {
	const queue = [...builders];
	const users: any = { createQueryBuilder: () => queue.shift(), find: jest.fn().mockResolvedValue(found) };
	const pageAccess: any = { overrideSummaries: jest.fn().mockResolvedValue({ a1: { extra: 1, locked: 2 } }) };
	return new UserDirectoryService(users, pageAccess);
}

describe('super admin user directory', () => {
	it('is only for super admins', () => {
		expect(Reflect.getMetadata('roles', UserDirectoryController)).toEqual([UserRole.SUPER_ADMIN]);
		expect(Reflect.getMetadata(GUARDS_METADATA, UserDirectoryController)).toEqual([JwtAuthGuard, RolesGuard]);
	});

	it('gives each admin their own counts, and zeros to an admin with no team', async () => {
		const service = setup([
			builder([{ id: 'a1', name: 'One', role: 'admin', allowedPages: ['x'], password: 'hash' }, { id: 'a2', name: 'Two', role: 'admin' }]),
			builder([{ adminId: 'a1', coaches: '2', clients: '9', active: '7' }]),
			builder([{ role: 'admin', count: '2' }, { role: 'client', count: '10' }]),
			builder(3),
		]);
		const result = await service.directory();
		expect(result.totals).toEqual({ admins: 2, coaches: 0, clients: 10, other: 3 });
		expect(result.admins.map(admin => admin.counts)).toEqual([
			{ coaches: 2, clients: 9, activeClients: 7 },
			{ coaches: 0, clients: 0, activeClients: 0 },
		]);
		expect(result.admins[0].customPages).toBe(4);
		expect(result.admins[0]).not.toHaveProperty('password');
	});

	it('says who a person belongs to, and nobody when their admin is gone', async () => {
		const service = setup(
			[
				builder([
					[
						{ id: 'c1', role: 'coach', adminId: 'a1' },
						{ id: 'u1', role: 'client', adminId: 'deleted', coachId: 'c1' },
					],
					2,
				]),
				builder([{ coachId: 'c1', count: '5' }]),
			],
			[{ id: 'a1', name: 'Gym', role: 'admin' }, { id: 'c1', name: 'Coach', role: 'coach' }],
		);
		const { items, total } = await service.people({});
		expect(total).toBe(2);
		expect(items[0]).toMatchObject({ admin: { id: 'a1', name: 'Gym' }, counts: { clients: 5 } });
		expect(items[1]).toMatchObject({ admin: null, coach: { id: 'c1', name: 'Coach' } });
	});

	it('treats % and _ in a search as plain letters and ignores unknown filters', async () => {
		const qb = builder([[], 0]);
		await setup([qb]).people({ search: '50%_', role: 'boss', status: 'x', sort: 'password' });
		const filters = qb.calls.filter(([name]: any[]) => name === 'andWhere');
		expect(filters).toHaveLength(1);
		expect(filters[0][2]).toEqual({ s: '%50\\%\\_%' });
		expect(qb.calls.find(([name]: any[]) => name === 'orderBy')[1]).toBe('u.created_at');
	});
});
