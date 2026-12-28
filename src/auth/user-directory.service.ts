import { Controller, Get, Injectable, Query, UseGuards } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository, SelectQueryBuilder } from 'typeorm';
import { User, UserRole, UserStatus } from 'entities/global.entity';
import { parsePagination } from 'common/pagination';
import { PageAccessService } from '../page-access/page-access.service';
import { Roles } from './decorators/roles.decorator';
import { JwtAuthGuard } from './guard/jwt-auth.guard';
import { RolesGuard } from './guard/roles.guard';

const ROW = ['u.id', 'u.name', 'u.email', 'u.phone', 'u.role', 'u.status', 'u.created_at', 'u.lastLogin', 'u.adminId', 'u.coachId', 'u.subscriptionEnd', 'u.allowedPages', 'u.loginLandingPage'];

const SORTS: Record<string, [string, 'ASC' | 'DESC', 'NULLS LAST'?]> = {
	newest: ['u.created_at', 'DESC'],
	name: ['u.name', 'ASC'],
	login: ['u.lastLogin', 'DESC', 'NULLS LAST'],
};

/** What the super admin sees on the users page: every admin with their team counted, and everyone else by page. */
@Injectable()
export class UserDirectoryService {
	constructor(
		@InjectRepository(User) private readonly users: Repository<User>,
		private readonly pageAccess: PageAccessService,
	) {}

	async directory() {
		const [admins, teams, roles, other] = await Promise.all([
			this.users.createQueryBuilder('u').select(ROW).where('u.role = :admin', { admin: UserRole.ADMIN }).orderBy('u.created_at', 'DESC').getMany(),
			this.users
				.createQueryBuilder('u')
				.select('u.adminId', 'adminId')
				.addSelect('COUNT(*) FILTER (WHERE u.role = :coach)', 'coaches')
				.addSelect('COUNT(*) FILTER (WHERE u.role = :client)', 'clients')
				.addSelect('COUNT(*) FILTER (WHERE u.role = :client AND u.status = :active)', 'active')
				.where('u.adminId IS NOT NULL')
				.setParameters({ coach: UserRole.COACH, client: UserRole.CLIENT, active: UserStatus.ACTIVE })
				.groupBy('u.adminId')
				.getRawMany(),
			this.users.createQueryBuilder('u').select('u.role', 'role').addSelect('COUNT(*)', 'count').groupBy('u.role').getRawMany(),
			this.withoutAdmin(this.users.createQueryBuilder('u')).getCount(),
		]);
		const team = new Map(teams.map(row => [row.adminId, row]));
		const count = (role: UserRole) => Number(roles.find(row => row.role === role)?.count || 0);
		const overrides = await this.pageAccess.overrideSummaries(admins.map(admin => admin.id));
		return {
			totals: { admins: count(UserRole.ADMIN), coaches: count(UserRole.COACH), clients: count(UserRole.CLIENT), other },
			admins: admins.map(admin => ({
				...this.row(admin, overrides),
				counts: {
					coaches: Number(team.get(admin.id)?.coaches || 0),
					clients: Number(team.get(admin.id)?.clients || 0),
					activeClients: Number(team.get(admin.id)?.active || 0),
				},
			})),
		};
	}

	async people(q: any) {
		const { page, limit, skip } = parsePagination(q.page, q.limit);
		const [column, order, nulls] = SORTS[q.sort] || SORTS.newest;
		const qb = this.users.createQueryBuilder('u').select(ROW).orderBy(column, order, nulls).addOrderBy('u.id').skip(skip).take(limit);
		const search = String(q.search || '').trim();
		if (search) qb.andWhere('(u.email ILIKE :s OR u.name ILIKE :s OR u.phone ILIKE :s)', { s: `%${search.replace(/[\\%_]/g, '\\$&')}%` });
		if (Object.values(UserRole).includes(q.role)) qb.andWhere('u.role = :role', { role: q.role });
		if (Object.values(UserStatus).includes(q.status)) qb.andWhere('u.status = :status', { status: q.status });
		if (q.other === '1') this.withoutAdmin(qb);

		const [rows, total] = await qb.getManyAndCount();
		const coachIds = rows.filter(row => row.role === UserRole.COACH).map(row => row.id);
		const above = [...new Set(rows.flatMap(row => [row.adminId, row.coachId]).filter(Boolean))] as string[];
		const [names, clients, overrides] = await Promise.all([
			above.length ? this.users.find({ where: { id: In(above) }, select: ['id', 'name', 'role'] }) : [],
			coachIds.length
				? this.users
						.createQueryBuilder('u')
						.select('u.coachId', 'coachId')
						.addSelect('COUNT(*)', 'count')
						.where('u.coachId IN (:...coachIds) AND u.role = :client', { coachIds, client: UserRole.CLIENT })
						.groupBy('u.coachId')
						.getRawMany()
				: [],
			this.pageAccess.overrideSummaries(rows.map(row => row.id)),
		]);
		const person = new Map<string, User>((names as User[]).map(user => [user.id, user]));
		const clientsOf = new Map<string, number>((clients as any[]).map(row => [row.coachId, Number(row.count)]));
		return {
			items: rows.map(row => {
				const admin = row.role === UserRole.COACH || row.role === UserRole.CLIENT ? person.get(row.adminId) : null;
				const coach = person.get(row.coachId);
				return {
					...this.row(row, overrides),
					admin: admin?.role === UserRole.ADMIN ? { id: admin.id, name: admin.name } : null,
					coach: coach ? { id: coach.id, name: coach.name } : null,
					...(row.role === UserRole.COACH ? { counts: { clients: clientsOf.get(row.id) || 0 } } : {}),
				};
			}),
			total,
			page,
			limit,
		};
	}

	/** Super admins, and coaches or clients whose admin was deleted or never set: they appear under nobody. */
	private withoutAdmin(qb: SelectQueryBuilder<User>) {
		return qb
			.andWhere('u.role <> :adminRole', { adminRole: UserRole.ADMIN })
			.andWhere(
				`(u.role = :superRole OR NOT EXISTS (SELECT 1 FROM users a WHERE a.id = u."adminId" AND a.role = :adminRole AND a.deleted_at IS NULL))`,
				{ superRole: UserRole.SUPER_ADMIN },
			);
	}

	private row(user: User, overrides: Record<string, { extra: number; locked: number }>) {
		return {
			id: user.id,
			name: user.name,
			email: user.email,
			phone: user.phone ?? null,
			role: user.role,
			status: user.status,
			created_at: user.created_at,
			lastLogin: user.lastLogin ?? null,
			adminId: user.adminId ?? null,
			coachId: user.coachId ?? null,
			subscriptionEnd: user.subscriptionEnd ?? null,
			loginLandingPage: user.loginLandingPage ?? null,
			customPages: (user.allowedPages?.length || 0) + (overrides[user.id]?.extra || 0) + (overrides[user.id]?.locked || 0),
		};
	}
}

@Controller('auth/super-admin')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.SUPER_ADMIN)
export class UserDirectoryController {
	constructor(private readonly service: UserDirectoryService) {}

	@Get('directory')
	directory() {
		return this.service.directory();
	}

	@Get('people')
	people(@Query() query: any) {
		return this.service.people(query);
	}
}
