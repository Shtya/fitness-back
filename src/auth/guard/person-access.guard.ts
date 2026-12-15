import { BadRequestException, CanActivate, ExecutionContext, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { User, UserRole } from 'entities/global.entity';
import { DataSource } from 'typeorm';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * For endpoints that take somebody's id (`userId`, `clientId` or `coachId` in the path, `userId` in the query).
 * Allowed: the person themself, their admin, a coach of the same organization, or a super admin.
 * Use after JwtAuthGuard.
 */
@Injectable()
export class PersonAccessGuard implements CanActivate {
	constructor(private readonly dataSource: DataSource) {}

	async canActivate(ctx: ExecutionContext): Promise<boolean> {
		const { user, params = {}, query = {} } = ctx.switchToHttp().getRequest();
		const ids = [params.userId, params.clientId, params.coachId, query.userId].filter((id) => id !== undefined && id !== '');
		for (const id of ids) await this.assertCanAccess(user, id);
		return true;
	}

	private async assertCanAccess(actor: User, id: unknown) {
		if (typeof id !== 'string' || !UUID_RE.test(id)) throw new BadRequestException('Invalid user id');
		if (!actor) throw new ForbiddenException('User not authenticated');
		if (actor.id === id || actor.role === UserRole.SUPER_ADMIN) return;

		const person = await this.dataSource.getRepository(User).findOne({ where: { id }, select: ['id', 'adminId', 'coachId'] });
		if (!person) throw new NotFoundException('User not found');
		if (actor.role === UserRole.ADMIN && person.adminId === actor.id) return;
		if (actor.role === UserRole.COACH && (person.coachId === actor.id || (actor.adminId && person.adminId === actor.adminId))) return;
		throw new ForbiddenException('Access denied');
	}
}
