import { Injectable, UnauthorizedException, ConflictException, NotFoundException, BadRequestException, ForbiddenException, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, Not, In, IsNull } from 'typeorm';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcryptjs';

import { Notification, NotificationAudience, NotificationType, ExercisePlan, User, UserRole, UserStatus } from 'entities/global.entity';
import { RegisterDto, LoginDto, UpdateProfileDto, ResetPasswordDto, ForgotPasswordDto } from 'dto/auth.dto';
import { ConfigService } from '@nestjs/config';
import { MailService } from 'common/nodemailer';
import { parsePagination } from 'common/pagination';
import * as crypto from 'crypto';
import { isUUID } from 'class-validator';
import { FoodSuggestion, MealPlan } from '../../entities/meal_plans.entity';
import { PageAccessService } from '../page-access/page-access.service';
import { reactivatesOnRenewal } from '../billing/billing-rules';

type ProfileActor = { id: string; role: UserRole; adminId?: string | null; coachId?: string | null };

/** Hash of a random value nobody knows, same cost as real ones. Compared when the account does not exist. */
const ABSENT_USER_HASH = '$2b$12$fQcNEyAfGpUAwcY0admJQOw2L3Yjqn.x028E.HQVWwn42M9wdGq1e';

/** Nullable columns that point at a user without an ON DELETE rule (table, column). */
const DELETED_USER_REFERENCES: ReadonlyArray<[string, string]> = [
	['chat_conversations', 'createdById'],
	['weekly_reports', 'reviewedById'],
	['food_suggestions', 'reviewedById'],
	['form_submission', 'assignedToId'],
];

@Injectable()
export class AuthService {
	constructor(
		@InjectRepository(User) public userRepo: Repository<User>,
		@InjectRepository(ExercisePlan) private readonly planRepo: Repository<ExercisePlan>,
		@InjectRepository(MealPlan) private readonly mealPlanRepo: Repository<MealPlan>,
		@InjectRepository(Notification) private readonly notifRepo: Repository<Notification>,
		@InjectRepository(FoodSuggestion) private readonly suggestionRepo: Repository<FoodSuggestion>,
		private jwt: JwtService,
		private cfg: ConfigService,
		public emailService: MailService,
		private readonly pageAccess: PageAccessService,
	) { }

	private async serializeWithPageAccess(user: User) {
		return { ...this.serialize(user), pageAccess: await this.pageAccess.forUser(user) };
	}

	/* Utility to normalize pagination */
	private normPaged(q?: { page?: string | number; limit?: string | number }) {
		const { page, limit, skip } = parsePagination(q?.page, q?.limit);
		return { page, limit, skip };
	}

	/** ORDER BY is interpolated, so only real User columns may reach it. */
	private userSortColumn(requested: unknown, fallback = 'created_at') {
		const name = String(requested ?? '').trim();
		return name && this.userRepo.metadata.findColumnWithPropertyName(name) ? name : fallback;
	}

	private likeable(search?: string) {
		const s = (search ?? '').trim();
		return s ? `%${s}%` : null;
	}

	/** Return coaches created/owned by an admin (via adminId) */
	async getCoachesByAdmin(adminId: string, opts: { page?: string | number; limit?: string | number; search?: string }, actor: ProfileActor) {
		this.assertIsAdminTree(adminId, actor);
		const { page, limit, skip } = parsePagination(opts?.page, opts?.limit, { maxLimit: 500 });
		const qb = this.userRepo.createQueryBuilder('u').select(['u.id', 'u.name', 'u.email', 'u.phone', 'u.status', 'u.created_at', 'u.lastLogin']).where('u.role = :role', { role: UserRole.COACH }).andWhere('u.adminId = :adminId', { adminId }).orderBy('u.created_at', 'DESC').skip(skip).take(limit);

		const s = this.likeable(opts?.search);
		if (s) qb.andWhere('(u.email ILIKE :s OR u.name ILIKE :s OR u.phone ILIKE :s)', { s });

		const [items, total] = await qb.getManyAndCount();
		return { items, total, page, totalPages: Math.ceil(total / limit) };
	}

	async getUserProfile(userId: string, actor: ProfileActor) {
		const user = await this.userRepo.findOne({
			where: { id: userId },
			relations: ['coach', 'activeExercisePlan', 'activeMealPlan'],
		});

		if (!user) throw new NotFoundException('User not found');
		if (!this.canEditProfile(user, actor)) {
			// The client apps read the assigned coach here to show their name; nothing more is shared.
			if (actor?.coachId && actor.coachId === user.id) return { id: user.id, name: user.name, role: user.role };
			throw new ForbiddenException('Cannot view this profile');
		}

		return {
			id: user.id,
			name: user.name,
			email: user.email,
			phone: user.phone,
			gender: user.gender,
			membership: user.membership,
			role: user.role,
			status: user.status,
			points: user.points,
			defaultRestSeconds: user.defaultRestSeconds,
			caloriesTarget: user.caloriesTarget,
			FiberTarget: user.FiberTarget,
			proteinPerDay: user.proteinPerDay,
			carbsPerDay: user.carbsPerDay,
			fatsPerDay: user.fatsPerDay,
			activityLevel: user.activityLevel,
			notes: user.notes,
			subscriptionStart: user.subscriptionStart,
			subscriptionEnd: user.subscriptionEnd,
			coach: user.coach ? { id: user.coach.id, name: user.coach.name } : null,
			activePlan: user.activeExercisePlan ? { id: user.activeExercisePlan.id, name: user.activeExercisePlan.name } : null,
			activeMealPlan: user.activeMealPlan ? { id: user.activeMealPlan.id, name: user.activeMealPlan.name } : null,
		};
	}
	async adminGenerateTempCredentials(targetUserId: string, actor: { id: string; role: UserRole }) {
		const user = await this.userRepo.findOne({ where: { id: targetUserId } });
		if (!user) throw new NotFoundException('User not found');

		// Admin scoping: admin can only reset users under them (optional but recommended)
		if (actor.role === UserRole.ADMIN) {
			if ((user.adminId ?? null) !== actor.id) throw new ForbiddenException('Not allowed');
		}

		// generate temp password
		const tempPass = crypto.randomBytes(6).toString('base64url'); // ~8 chars, adjust if you want longer
		user.password = await bcrypt.hash(tempPass, 12);

		// optional: mark user active, or keep status same
		// user.status = UserStatus.ACTIVE;

		await this.userRepo.save(user);

		// optional: email it too (if you want)
		try {
			await this.emailService.sendWelcomeWithPassword(user.email, user.name, tempPass);
		} catch { }

		const loginUrl = `${process.env.NEXT_PUBLIC_WEBSITE_URL || ''}/en/auth`;

		return {
			message: 'Temporary credentials generated',
			email: user.email,
			phone: user.phone,
			tempPassword: tempPass,
			loginUrl,
		};
	}

	/**
	 * Super-admin sets any account's password to one they choose (a locked-out admin, a user
	 * who forgot theirs). Any pending reset link is voided so it cannot override this one.
	 */
	async superAdminSetPassword(targetUserId: string, newPasswordValue: string, actor: { id: string; role: UserRole }) {
		if (actor?.role !== UserRole.SUPER_ADMIN) {
			throw new ForbiddenException('Only super admin can set passwords');
		}
		const newPassword = String(newPasswordValue ?? '');
		if (newPassword.length < 6) throw new BadRequestException('Password must be at least 6 characters');
		if (newPassword.length > 128) throw new BadRequestException('Password is too long');
		if (newPassword.trim() !== newPassword) {
			throw new BadRequestException('Password cannot start or end with a space');
		}
		const user = await this.userRepo.findOne({ where: { id: targetUserId } });
		if (!user) throw new NotFoundException('User not found');
		user.password = await bcrypt.hash(newPassword, 12);
		user.resetPasswordToken = null;
		user.resetPasswordExpires = null;
		await this.userRepo.save(user);
		return { message: 'Password updated', userId: user.id, email: user.email };
	}

	/**
	 * Enter a user session without changing their password ("View as").
	 * Super admin: any user except another super admin. Admin: only a coach they own (coach.adminId).
	 */
	async impersonateUser(targetUserId: string, actor: { id: string; role: UserRole }) {
		if (actor.role !== UserRole.SUPER_ADMIN && actor.role !== UserRole.ADMIN) {
			throw new ForbiddenException('Only super admin or admin can impersonate');
		}
		const user = await this.userRepo.findOne({ where: { id: targetUserId } });
		if (!user) throw new NotFoundException('User not found');
		if (user.role === UserRole.SUPER_ADMIN) {
			throw new ForbiddenException('Cannot impersonate another super admin');
		}
		if (actor.role === UserRole.ADMIN && (user.role !== UserRole.COACH || user.adminId !== actor.id)) {
			throw new ForbiddenException('Admins can only view as their own coaches');
		}
		if (user.status !== UserStatus.ACTIVE) {
			throw new BadRequestException('Target user is not active');
		}

		const accessToken = this.signAccess(user.id, user.tenantId);
		const refreshToken = this.signRefresh(user.id, user.tenantId);
		return {
			message: 'Impersonation session created',
			accessToken,
			refreshToken,
			user: await this.serializeWithPageAccess(user),
		};
	}

	/**
	 * Set which sidebar pages a user can see + optional post-login landing page id.
	 * Pass null / [] for allowedPages to restore default (all pages for their role).
	 * Pass null / '' for loginLandingPage to restore role default redirect.
	 */
	async setAllowedPages(
		targetUserId: string,
		allowedPages: string[] | null | undefined,
		actor: { id: string; role: UserRole },
		loginLandingPage?: string | null,
	) {
		if (actor.role !== UserRole.SUPER_ADMIN) {
			throw new ForbiddenException('Only super admin can set page access');
		}
		const user = await this.userRepo.findOne({ where: { id: targetUserId } });
		if (!user) throw new NotFoundException('User not found');
		if (user.role === UserRole.SUPER_ADMIN) {
			throw new ForbiddenException('Cannot restrict super admin pages');
		}

		const cleaned = Array.isArray(allowedPages)
			? [...new Set(allowedPages.map(p => String(p || '').trim()).filter(Boolean))]
			: [];

		user.allowedPages = cleaned.length ? cleaned : null;

		if (loginLandingPage !== undefined) {
			const landing = loginLandingPage ? String(loginLandingPage).trim() : '';
			if (!landing) {
				user.loginLandingPage = null;
			} else if (cleaned.length && !cleaned.includes(landing)) {
				throw new BadRequestException('Login landing page must be one of the allowed pages');
			} else {
				user.loginLandingPage = landing;
			}
		} else if (cleaned.length && user.loginLandingPage && !cleaned.includes(user.loginLandingPage)) {
			// Drop stale landing if it was removed from allowlist
			user.loginLandingPage = null;
		}

		await this.userRepo.save(user);
		return {
			message: cleaned.length ? 'Page access updated' : 'Page access reset to all pages',
			user: this.serialize(user),
		};
	}
	/** An admin controls the accounts in their tree, plus clients they coach that no admin owns. */
	private isOwnedByAdmin(target: User, actor: ProfileActor) {
		if (actor?.role !== UserRole.ADMIN || !actor.id || target.role === UserRole.SUPER_ADMIN) return false;
		if (target.adminId) return target.adminId === actor.id;
		return target.role === UserRole.CLIENT && target.coachId === actor.id;
	}

	/** Account-level control (status, deletion): super admin, or the owning admin. Never oneself. */
	private assertCanManageAccount(target: User, actor: ProfileActor) {
		if (actor?.role === UserRole.SUPER_ADMIN) return;
		if (actor?.id !== target.id && this.isOwnedByAdmin(target, actor)) return;
		throw new ForbiddenException('User is not under your administration');
	}

	/** Admin-tree listings belong to that admin alone (and the super admin). */
	private assertIsAdminTree(adminId: string, actor: ProfileActor) {
		if (actor?.role === UserRole.SUPER_ADMIN) return;
		if (actor?.role === UserRole.ADMIN && actor.id === adminId) return;
		throw new ForbiddenException('Not your organization');
	}

	/** The coaches an actor may pick from: everyone for the super admin, else their own organization. */
	private coachScope(actor: ProfileActor, roles: UserRole[]) {
		if (actor?.role === UserRole.SUPER_ADMIN) return [{ role: In(roles) }];
		if (!actor?.id) throw new ForbiddenException('Unauthorized');
		const orgAdminId = actor.role === UserRole.ADMIN ? actor.id : actor.adminId;
		// Own row first: a coach without an admin still sees themselves.
		const scope: any[] = [{ id: actor.id, role: In(roles) }];
		if (orgAdminId) {
			scope.push({ adminId: orgAdminId, role: UserRole.COACH });
			if (orgAdminId !== actor.id) scope.push({ id: orgAdminId, role: In(roles) });
		}
		return scope;
	}

	private isCoachOf(target: User, actor: ProfileActor) {
		const canCoach = actor?.role === UserRole.COACH || actor?.role === UserRole.ADMIN;
		return canCoach && !!actor.id && target.role === UserRole.CLIENT && target.coachId === actor.id;
	}

	/** Who may see and edit a profile: its owner, a super admin, the owning admin, or the client's coach. */
	private canEditProfile(target: User, actor: ProfileActor) {
		if (!actor?.id) return false;
		return (
			actor.id === target.id ||
			actor.role === UserRole.SUPER_ADMIN ||
			this.isOwnedByAdmin(target, actor) ||
			this.isCoachOf(target, actor)
		);
	}

	/** Profile values within sensible limits; null clears a number. */
	private checkedProfileValue(field: string, value: unknown) {
		const ranges: Record<string, [number, number]> = {
			defaultRestSeconds: [10, 600],
			caloriesTarget: [500, 10000],
			proteinPerDay: [0, 1000],
			carbsPerDay: [0, 2000],
			fatsPerDay: [0, 1000],
			FiberTarget: [0, 200],
		};
		if (ranges[field]) {
			if (value === null || value === '') return null;
			const n = Number(value);
			const [min, max] = ranges[field];
			if (!Number.isFinite(n) || n < min || n > max) throw new BadRequestException(`${field} must be between ${min} and ${max}`);
			return field === 'defaultRestSeconds' ? Math.round(n) : n;
		}
		if ((field === 'gender' || field === 'activityLevel' || field === 'birthDate') && value === '') return null;
		if (field === 'birthDate' && value !== null) {
			const day = String(value).slice(0, 10);
			const date = new Date(`${day}T00:00:00Z`);
			const real = /^\d{4}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(date.getTime()) && date.toISOString().startsWith(day);
			if (!real || day < '1900-01-01' || date.getTime() > Date.now() + 86400000) throw new BadRequestException('Invalid birth date');
			return day;
		}
		if (field === 'name' && !String(value ?? '').trim()) throw new BadRequestException('Name is required');
		if (field === 'gender' && value !== null && !['male', 'female'].includes(String(value))) throw new BadRequestException('Invalid gender');
		if (field === 'activityLevel' && value !== null && !['sedentary', 'light', 'moderate', 'active', 'very_active', 'athlete'].includes(String(value))) throw new BadRequestException('Invalid activity level');
		if (value !== null && typeof value !== 'string') throw new BadRequestException(`${field} must be text`);
		const limit = field === 'notes' ? 2000 : 120;
		return typeof value === 'string' ? value.trim().slice(0, limit) : value;
	}

	private assertCanEditProfile(target: User, actor: ProfileActor) {
		if (!this.canEditProfile(target, actor)) throw new ForbiddenException('Cannot edit this profile');
	}

	/** A client may only be handed to a coach inside the actor's own organization. */
	private assertCanAssignTo(coach: User, actor: ProfileActor) {
		if (![UserRole.COACH, UserRole.ADMIN].includes(coach.role)) throw new BadRequestException('Selected user is not a coach');
		if (actor?.role === UserRole.SUPER_ADMIN) return;
		if (actor?.id) {
			if (coach.id === actor.id) return;
			const orgAdminId = actor.role === UserRole.ADMIN ? actor.id : actor.adminId;
			if (coach.role === UserRole.COACH && orgAdminId && coach.adminId === orgAdminId) return;
		}
		throw new ForbiddenException('Coach is not in your organization');
	}

	async updateUserProfile(userId: string, dto: any, actor: ProfileActor) {
		const user = await this.userRepo.findOne({ where: { id: userId } });
		if (!user) throw new NotFoundException('User not found');
		this.assertCanEditProfile(user, actor);

		// Only allow updating specific fields. Membership is set by staff, not by the client.
		const allowedFields = ['name', 'phone', 'gender', 'birthDate', 'defaultRestSeconds', 'FiberTarget', 'caloriesTarget', 'proteinPerDay', 'carbsPerDay', 'fatsPerDay', 'activityLevel', 'notes'];
		if (actor?.role !== UserRole.CLIENT) allowedFields.push('membership');

		allowedFields.forEach(field => {
			if (dto?.[field] !== undefined) {
				(user as any)[field] = this.checkedProfileValue(field, dto[field]);
			}
		});

		await this.userRepo.save(user);
		return this.serialize(user);
	}

	async changePassword(userId: string, dto: { currentPassword: string; newPassword: string }) {
		const user = await this.userRepo.findOne({
			where: { id: userId },
			select: ['id', 'password'],
		});

		if (!user) throw new NotFoundException('User not found');

		const isCurrentValid = await bcrypt.compare(dto.currentPassword, user.password);
		if (!isCurrentValid) {
			throw new BadRequestException('Current password is incorrect');
		}

		user.password = await bcrypt.hash(dto.newPassword, 12);
		await this.userRepo.save(user);

		return { message: 'Password updated successfully' };
	}


	async getClientsByAdmin(adminId: string, opts: { page?: string | number; limit?: string | number; search?: string; coachId?: string }, actor: ProfileActor) {
		this.assertIsAdminTree(adminId, actor);
		const { page, limit, skip } = parsePagination(opts?.page, opts?.limit, { maxLimit: 500 });

		const qb = this.userRepo
			.createQueryBuilder('u')
			.leftJoin('u.coach', 'coach')
			.leftJoin('u.activeExercisePlan', 'workoutPlan')
			.leftJoin('u.activeMealPlan', 'mealPlan')
			.select([
				'u.id',
				'u.name',
				'u.email',
				'u.phone',
				'u.status',
				'u.created_at',
				'u.lastLogin',
				'u.coachId',
				'u.gender',
				'u.birthDate',
				'u.membership',
				'u.subscriptionEnd',
				'u.caloriesTarget',
				'u.proteinPerDay',
				'coach.id',
				'coach.name',
				'workoutPlan.id',
				'workoutPlan.name',
				'mealPlan.id',
				'mealPlan.name',
			])
			.where('u.role = :role', { role: UserRole.CLIENT })
			.andWhere('u.adminId = :adminId', { adminId })
			.orderBy('u.created_at', 'DESC')
			.skip(skip)
			.take(limit);

		// فلترة بالبحث لو موجود
		const s = this.likeable(opts?.search);
		if (s) {
			qb.andWhere('(u.email ILIKE :s OR u.name ILIKE :s OR u.phone ILIKE :s)', { s });
		}

		// ✅ فلترة بالـ coachId لو مبعوت
		if (opts?.coachId) {
			qb.andWhere('u.coachId = :coachId', { coachId: opts.coachId });
		}

		const [items, total] = await qb.getManyAndCount();

		return {
			items: items.map(u => ({
				id: u.id,
				name: u.name,
				email: u.email,
				phone: u.phone,
				status: u.status,
				coach: u.coach ? { id: u.coach.id, name: (u.coach as any).name } : null,
				created_at: u.created_at,
				lastLogin: u.lastLogin,
				gender: u.gender ?? null,
				birthDate: u.birthDate ?? null,
				membership: u.membership ?? null,
				subscriptionEnd: u.subscriptionEnd ?? null,
				caloriesTarget: u.caloriesTarget ?? null,
				proteinPerDay: u.proteinPerDay ?? null,
				workoutPlan: u.activeExercisePlan
					? { id: u.activeExercisePlan.id, name: u.activeExercisePlan.name }
					: null,
				mealPlan: u.activeMealPlan ? { id: u.activeMealPlan.id, name: u.activeMealPlan.name } : null,
			})),
			total,
			page,
			totalPages: Math.ceil(total / limit),
		};
	}

	/** Return clients assigned to a coach (via coachId) */
	async getClientsByCoach(coachId: string, opts: { page?: string | number; limit?: string | number; search?: string }, actor: ProfileActor) {
		if (actor?.role !== UserRole.SUPER_ADMIN && actor?.id !== coachId) {
			const coach = actor?.role === UserRole.ADMIN && isUUID(coachId) ? await this.userRepo.findOne({ where: { id: coachId } }) : null;
			if (coach?.role !== UserRole.COACH || coach.adminId !== actor.id) throw new ForbiddenException('Coach not under your administration');
		}
		const { page, limit, skip } = this.normPaged(opts);
		const qb = this.userRepo.createQueryBuilder('u').select(['u.id', 'u.name', 'u.email', 'u.phone', 'u.status', 'u.created_at', 'u.adminId']).where('u.role = :role', { role: UserRole.CLIENT }).andWhere('u.coachId = :coachId', { coachId }).orderBy('u.created_at', 'DESC').skip(skip).take(limit);

		const s = this.likeable(opts?.search);
		if (s) qb.andWhere('(u.email ILIKE :s OR u.name ILIKE :s OR u.phone ILIKE :s)', { s });

		const [items, total] = await qb.getManyAndCount();
		return { items, total, page, totalPages: Math.ceil(total / limit) };
	}

	/* ===================== Core ===================== */

	async getStats(adminId: string) {
		if (!adminId) {
			throw new BadRequestException('adminId is required');
		}

		// Same universe as listUsersAdvanced for ADMIN: coaches + clients only.
		const managed = In([UserRole.COACH, UserRole.CLIENT]);
		const whereBase = { adminId, role: managed };

		const [totalUsers, activeUsers, pendingUsers, suspendedUsers, coaches, clients] =
			await Promise.all([
				this.userRepo.count({ where: whereBase }),
				this.userRepo.count({
					where: { ...whereBase, status: UserStatus.ACTIVE },
				}),
				this.userRepo.count({
					where: { ...whereBase, status: UserStatus.PENDING },
				}),
				this.userRepo.count({
					where: { ...whereBase, status: UserStatus.SUSPENDED },
				}),
				this.userRepo.count({
					where: { adminId, role: UserRole.COACH },
				}),
				this.userRepo.count({
					where: { adminId, role: UserRole.CLIENT },
				}),
			]);

		return {
			totalUsers,
			activeUsers,
			pendingUsers,
			suspendedUsers,
			coaches,
			clients,
		};
	}

	private signAccess(id: string, tenantId?: string | null) {
		const payload: Record<string, string> = { id };
		if (tenantId) payload.tenantId = tenantId;
		return this.jwt.sign(payload, { secret: this.cfg.get<string>('JWT_SECRET')!, expiresIn: this.cfg.get<string>('JWT_EXPIRE') || '1d' });
	}
	private signRefresh(id: string, tenantId?: string | null) {
		const payload: Record<string, string> = { id };
		if (tenantId) payload.tenantId = tenantId;
		return this.jwt.sign(payload, {
			secret: this.cfg.get<string>('JWT_REFRESH') || this.cfg.get<string>('JWT_SECRET')!,
			expiresIn: this.cfg.get<string>('JWT_REFRESH_EXPIRE') || '7d',
		});
	}

	/** Same tokens as login — used by the browser extension pairing flow. */
	issueSession(user: User) {
		const accessToken = this.signAccess(user.id, user.tenantId);
		const refreshToken = this.signRefresh(user.id, user.tenantId);
		return { accessToken, refreshToken, user: this.serialize(user) };
	}
	// inside AuthService
	private serialize(u: User, tokens?: { accessToken: string; refreshToken: string }) {
		const { password, resetPasswordToken, resetPasswordExpires, ...safe } = u as any;
		return {
			...safe,
			tenantId: u.tenantId || null,
			...(tokens ?? {}),
		};
	}

	// auth.service.ts
	async listUsersAdvanced(query: any, actor?: { id: string; role: UserRole }) {
		const { page, limit } = parsePagination(query.page, query.limit, { defaultLimit: 10 });
		const sortBy = this.userSortColumn(query.sortBy);
		const sortOrder: 'ASC' | 'DESC' = (String(query.sortOrder || 'DESC').toUpperCase() as any) === 'ASC' ? 'ASC' : 'DESC';
		const search = (query.search || '').trim();
		const role = (query.role || '').toLowerCase();
		const status = (query.status || '').toLowerCase();
		const includePlans = String(query.includePlans || '').toLowerCase() === 'true';
		const includeMeals = String(query.includeMeals || '').toLowerCase() === 'true';
		const myOnly = ['1', 'true', true].includes((query.myOnly ?? '').toString().toLowerCase());

		const qb = this.userRepo
			.createQueryBuilder('user')
			.leftJoinAndSelect('user.coach', 'coach')
			.orderBy(`user.${sortBy}`, sortOrder)
			.skip((page - 1) * limit)
			.take(limit);

		if (actor) {
			if (actor.role === UserRole.ADMIN) {
				qb.andWhere('user.adminId = :adminId', { adminId: actor.id });

				// If no explicit role filter, only return client & coach
				const roleLower = role; // from query
				if (!roleLower) {
					qb.andWhere('user.role IN (:...roles)', { roles: [UserRole.CLIENT, UserRole.COACH] });
				} else {
					// If role is provided, allow only intersection with {client, coach}
					if (roleLower === 'client') {
						qb.andWhere('user.role = :rClient', { rClient: UserRole.CLIENT });
					} else if (roleLower === 'coach') {
						qb.andWhere('user.role = :rCoach', { rCoach: UserRole.COACH });
					} else {
						// Admin asked for something outside {client, coach} -> no results
						qb.andWhere('1=0');
					}
				}
			} else if (actor.role === UserRole.COACH) {
				// Coach sees only their clients, whether or not the caller asked for myOnly
				qb.andWhere('user.role = :clientRole AND user.coachId = :coachId', {
					clientRole: UserRole.CLIENT,
					coachId: actor.id,
				});
			} else if (myOnly) {
				if (actor.role === UserRole.CLIENT) {
					// Client sees only their coach (0..1)
					const me = await this.userRepo.findOne({ where: { id: actor.id } });
					const coachId = me?.coachId ?? '00000000-0000-0000-0000-000000000000';
					qb.andWhere('user.id = :coachId', { coachId });
				}
			}
		}

		// ====== Search ======
		if (search) {
			qb.andWhere('(user.email ILIKE :q OR user.name ILIKE :q OR user.phone ILIKE :q)', { q: `%${search}%` });
		}

		// ====== Role filter (ONLY for non-admins and when not overridden above) ======
		if (!actor || actor.role !== UserRole.ADMIN) {
			const VALID_ROLES = ['admin', 'coach', 'trainer', 'client'] as const;
			if (role) {
				if (role === 'coach') {
					qb.andWhere('user.role IN (:...roles)', { roles: ['coach', 'admin'] });
				} else if (VALID_ROLES.includes(role as any)) {
					qb.andWhere('user.role = :role', { role });
				}
			}
		}

		// ====== Status filter (optional) ======
		if (status) {
			const VALID_STATUSES = ['pending', 'active', 'suspended'] as const;
			if (VALID_STATUSES.includes(status as any)) {
				qb.andWhere('user.status = :status', { status });
			}
		}

		const [users, total] = await qb.getManyAndCount();

		// ===== batch load exercise plans by id
		let plansById: Record<string, ExercisePlan> = {};
		const planIds = users.map(u => u.activeExercisePlanId).filter((x): x is string => !!x);
		if (planIds.length) {
			const plans = await this.planRepo.find({
				where: { id: In(planIds) },
				relations: includePlans ? ['days', 'days.exercises'] : [],
			});
			plansById = Object.fromEntries(plans.map(p => [p.id, p]));
		}

		// ===== batch load meal plans by id
		let mealPlansById: Record<string, MealPlan> = {};
		const mealIds = users.map(u => u.activeMealPlanId).filter((x): x is string => !!x);
		if (mealIds.length) {
			const mps = await this.mealPlanRepo.find({
				where: { id: In(mealIds) },
				relations: includeMeals ? ['days', 'days.foods'] : [],
			});
			mealPlansById = Object.fromEntries(mps.map(p => [p.id, p]));
		}

		return {
			users: users.map(u => {
				const base = this.serialize(u);
				const out: any = {
					...base,
					activePlanId: u.activeExercisePlanId ?? null,
					activeMealPlanId: u.activeMealPlanId ?? null,
				};

				// workout plan attach
				if (u.activeExercisePlanId && plansById[u.activeExercisePlanId]) {
					const p: any = plansById[u.activeExercisePlanId];
					out.activePlan = includePlans
						? {
							id: p.id,
							name: p.name,
							isActive: p.isActive,
							days: (p.days || []).map(d => ({
								id: d.id,
								day: d.day,
								name: d.name,
								exercises: (d.exercises || [])
									.sort((a, b) => a.orderIndex - b.orderIndex)
									.map(e => ({
										id: e.id,
										name: e.name,
										details: e.details,
										category: e.category,
										primaryMusclesWorked: e.primaryMusclesWorked,
										secondaryMusclesWorked: e.secondaryMusclesWorked,
										targetReps: e.targetReps,
										targetSets: e.targetSets,
										rest: e.rest,
										tempo: e.tempo,
										img: e.img,
										video: e.video,
										orderIndex: e.orderIndex,
									})),
							})),
						}
						: { id: p.id, name: p.name, isActive: p.isActive };
				} else {
					out.activePlan = null;
				}

				// meal plan attach
				if (u.activeMealPlanId && mealPlansById[u.activeMealPlanId]) {
					const mp = mealPlansById[u.activeMealPlanId];
					out.activeMealPlan = includeMeals
						? {
							id: mp.id,
							name: mp.name,
							isActive: mp.isActive,
							days: (mp.days || []).map(d => ({
								id: d.id,
								day: d.day,
								name: d.name,
								foods: (d.foods || [])
									.sort((a, b) => a.orderIndex - b.orderIndex)
									.map((f: any) => ({
										id: f.id,
										name: f.name,
										category: f.category,
										calories: Number(f.calories),
										protein: Number(f.protein),
										carbs: Number(f.carbs),
										fat: Number(f.fat),
										unit: f.unit,
										quantity: Number(f.quantity),
										mealType: f.mealType,
										orderIndex: f.orderIndex,
									})),
							})),
						}
						: { id: mp.id, name: mp.name, isActive: mp.isActive };
				} else {
					out.activeMealPlan = null;
				}

				return out;
			}),
			total,
			page,
			totalPages: Math.ceil(total / limit),
		};
	}

	async listCoachClientsAdvanced(query: any, actor?: { id: string; role: UserRole; adminId?: string }) {
		const { page, limit } = parsePagination(query.page, query.limit, { defaultLimit: 10 });
		const sortBy = this.userSortColumn(query.sortBy);
		const sortOrder: 'ASC' | 'DESC' = String(query.sortOrder || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';
		const search = (query.search || '').trim();
		const includePlans = String(query.includePlans || '').toLowerCase() === 'true';
		const includeMeals = String(query.includeMeals || '').toLowerCase() === 'true';

		// ---- Resolve target coachId
		let targetCoachId = (query.coachId || '').toString().trim();
		if (!targetCoachId || targetCoachId === 'me') {
			if (!actor) throw new ForbiddenException('Unauthorized');
			targetCoachId = actor.id;
		} else if (!isUUID(targetCoachId)) {
			throw new BadRequestException('Invalid coachId');
		}

		// ---- Authorization rules
		if (actor) {
			if (actor.role === UserRole.COACH && targetCoachId !== actor.id) {
				throw new ForbiddenException('Coaches can only view their own clients');
			}
			// If ADMIN, enforce admin scoping; SUPER_ADMIN bypasses
			// (Assumes your coaches carry adminId and your admins can only see their own tree)
			if (actor.role === UserRole.ADMIN) {
				// verify that the requested coach belongs to this admin
				const coach = await this.userRepo.findOne({
					where: { id: targetCoachId },
					select: ['id', 'role', 'adminId'],
				});
				if (!coach || (coach.adminId ?? null) !== (actor.id ?? null)) {
					throw new ForbiddenException('Coach not under your administration');
				}
			}
		}

		// ---- Base query: clients for coachId
		const qb = this.userRepo
			.createQueryBuilder('user')
			.leftJoinAndSelect('user.coach', 'coach')
			.where('user.role = :rClient', { rClient: UserRole.CLIENT })
			.andWhere('user.coachId = :coachId', { coachId: targetCoachId })
			.orderBy(`user.${sortBy}`, sortOrder)
			.skip((page - 1) * limit)
			.take(limit);

		// Optional admin scoping for admins (keeps parity with your listUsersAdvanced behavior)
		if (actor?.role === UserRole.ADMIN) {
			qb.andWhere('user.adminId = :adminId', { adminId: actor.id });
		}

		// ---- Search (email | name | phone)
		if (search) {
			qb.andWhere('(user.email ILIKE :q OR user.name ILIKE :q OR user.phone ILIKE :q)', {
				q: `%${search}%`,
			});
		}

		const [users, total] = await qb.getManyAndCount();

		// ---- Batch load active plans (same pattern you use)
		let plansById: Record<string, ExercisePlan> = {};
		const planIds = users.map(u => u.activeExercisePlanId).filter((x): x is string => !!x);
		if (planIds.length) {
			const plans = await this.planRepo.find({
				where: { id: In(planIds) },
				relations: includePlans ? ['days', 'days.exercises'] : [],
			});
			plansById = Object.fromEntries(plans.map(p => [p.id, p]));
		}

		let mealPlansById: Record<string, MealPlan> = {};
		const mealIds = users.map(u => u.activeMealPlanId).filter((x): x is string => !!x);
		if (mealIds.length) {
			const mps = await this.mealPlanRepo.find({
				where: { id: In(mealIds) },
				relations: includeMeals ? ['days', 'days.foods'] : [],
			});
			mealPlansById = Object.fromEntries(mps.map(p => [p.id, p]));
		}

		// ---- Shape response identically to listUsersAdvanced
		return {
			users: users.map(u => {
				const base = this.serialize(u);
				const out: any = {
					...base,
					activePlanId: u.activeExercisePlanId ?? null,
					activeMealPlanId: u.activeMealPlanId ?? null,
				};

				// workout plan attach
				if (u.activeExercisePlanId && plansById[u.activeExercisePlanId]) {
					const p: any = plansById[u.activeExercisePlanId];
					out.activePlan = includePlans
						? {
							id: p.id,
							name: p.name,
							isActive: p.isActive,
							days: (p.days || []).map(d => ({
								id: d.id,
								day: d.day,
								name: d.name,
								exercises: (d.exercises || [])
									.sort((a, b) => a.orderIndex - b.orderIndex)
									.map(e => ({
										id: e.id,
										name: e.name,
										details: e.details,
										category: e.category,
										primaryMusclesWorked: e.primaryMusclesWorked,
										secondaryMusclesWorked: e.secondaryMusclesWorked,
										targetReps: e.targetReps,
										targetSets: e.targetSets,
										rest: e.rest,
										tempo: e.tempo,
										img: e.img,
										video: e.video,
										orderIndex: e.orderIndex,
									})),
							})),
						}
						: { id: p.id, name: p.name, isActive: p.isActive };
				} else {
					out.activePlan = null;
				}

				// meal plan attach
				if (u.activeMealPlanId && mealPlansById[u.activeMealPlanId]) {
					const mp: any = mealPlansById[u.activeMealPlanId];
					out.activeMealPlan = includeMeals
						? {
							id: mp.id,
							name: mp.name,
							isActive: mp.isActive,
							days: (mp.days || []).map(d => ({
								id: d.id,
								day: d.day,
								name: d.name,
								foods: (d.foods || [])
									.sort((a, b) => a.orderIndex - b.orderIndex)
									.map(f => ({
										id: f.id,
										name: f.name,
										category: f.category,
										calories: Number(f.calories),
										protein: Number(f.protein),
										carbs: Number(f.carbs),
										fat: Number(f.fat),
										unit: f.unit,
										quantity: Number(f.quantity),
										mealType: f.mealType,
										orderIndex: f.orderIndex,
									})),
							})),
						}
						: { id: mp.id, name: mp.name, isActive: mp.isActive };
				} else {
					out.activeMealPlan = null;
				}

				return out;
			}),
			total,
			page,
			totalPages: Math.ceil(total / limit),
		};
	}

	async listAdminsForSuper(query: any) {
		const { page, limit, skip } = parsePagination(query.page, query.limit);
		const search = (query.search || '').trim();
		const status = (query.status || '').trim(); // optional: pending/active/suspended

		const qb = this.userRepo.createQueryBuilder('u').select(['u.id', 'u.name', 'u.email', 'u.phone', 'u.status', 'u.created_at']).where('u.role = :role', { role: UserRole.ADMIN }).orderBy('u.created_at', 'DESC').skip(skip).take(limit);

		if (search) {
			qb.andWhere('(u.email ILIKE :s OR u.name ILIKE :s OR u.phone ILIKE :s)', { s: `%${search}%` });
		}
		if (status) {
			qb.andWhere('u.status = :status', { status });
		}

		const [items, total] = await qb.getManyAndCount();
		return { items, total, page, totalPages: Math.ceil(total / limit) };
	}

	async adminCreateUser(body: any, userId) {
		const { name, email, role, phone, gender, membership, coachId, subscriptionStart, subscriptionEnd, birthDate } = body || {};
		if (!name || !email) throw new BadRequestException('name and email are required');

		const exists = await this.userRepo.findOne({ where: { email } });
		if (exists) throw new ConflictException('Email already registered');

		const r = (role || 'client').toLowerCase();
		if (!['client', 'coach', 'trainer', 'admin'].includes(r)) {
			throw new BadRequestException('Invalid role');
		}

		// generate strong temp password
		const tempPass = body?.password || crypto.randomBytes(6).toString('base64url'); // ~8 chars, tweak length as you like
		const actor = await this.userRepo.findOne({ where: { id: userId } });
		let ownerAdminId = userId;
		if (actor?.role === UserRole.SUPER_ADMIN && body.adminId && r !== 'admin') {
			const parent = await this.userRepo.findOne({ where: { id: body.adminId, role: UserRole.ADMIN } });
			if (!parent) throw new BadRequestException('Admin not found');
			ownerAdminId = parent.id;
		}

		const user = this.userRepo.create({
			name,
			email,
			phone: phone || null,
			membership: membership || null,
			gender: gender || null,
			password: await bcrypt.hash(tempPass, 12),
			role: r as any,
			status: UserStatus.ACTIVE, // Admin-created accounts start active
			subscriptionStart: subscriptionStart ?? new Date().toISOString().slice(0, 10),
			subscriptionEnd: subscriptionEnd ?? null,
			birthDate: birthDate ?? null,
			activeExercisePlanId: null,
			defaultRestSeconds: 90,
			lastLogin: null,
			resetPasswordToken: null,
			resetPasswordExpires: null,
			adminId: ownerAdminId,
		});

		if (coachId) {
			const coach = await this.userRepo.findOne({ where: { id: coachId } });
			if (!coach) throw new NotFoundException('Coach not found');
			this.assertCanAssignTo(coach, actor);
			user.coach = coach;
			user.coachId = coach.id;
			if (actor?.role === UserRole.SUPER_ADMIN && coach.adminId) user.adminId = coach.adminId;
		}

		await this.userRepo.save(user);

		// (Optional) email temp password to user
		try {
			await this.emailService.sendWelcomeWithPassword(email, name, tempPass);
		} catch (e) {
			// ignore mail errors
		}

		return {
			message: 'User created by admin',
			tempPassword: tempPass,
			user: this.serialize(user),
		};
	}

	/**
	 * Coach creates a CLIENT user.
	 * - New client is always created with role=CLIENT
	 * - Status starts as PENDING so admin must approve it
	 * - Client is attached to the coach (coachId) and to the coach's admin (adminId)
	 */
	async coachCreateClient(body: any, actor: { id: string; role: UserRole }) {
		const { name, email, phone, gender, membership, subscriptionStart, subscriptionEnd, birthDate, password } = body || {};

		if (!actor || actor.role !== UserRole.COACH) {
			throw new ForbiddenException('Only coaches can create clients via this endpoint');
		}

		if (!name || !email) throw new BadRequestException('name and email are required');

		const exists = await this.userRepo.findOne({ where: { email } });
		if (exists) throw new ConflictException('Email already registered');

		// Load coach from DB to get its adminId
		const coach = await this.userRepo.findOne({ where: { id: actor.id } });
		if (!coach || coach.role !== UserRole.COACH) {
			throw new ForbiddenException('Coach not found or invalid');
		}

		// generate strong temp password (or use provided)
		const tempPass = password || crypto.randomBytes(6).toString('base64url');

		const today = new Date().toISOString().slice(0, 10);

		const user = this.userRepo.create({
			name,
			email,
			phone: phone || null,
			membership: membership || null,
			gender: gender || null,
			password: await bcrypt.hash(tempPass, 12),
			role: UserRole.CLIENT,
			status: UserStatus.PENDING, // Coach-created accounts start pending and require admin approval
			subscriptionStart: subscriptionStart ?? today,
			subscriptionEnd: subscriptionEnd ?? null,
			birthDate: birthDate ?? null,
			activeExercisePlanId: null,
			defaultRestSeconds: 90,
			lastLogin: null,
			resetPasswordToken: null,
			resetPasswordExpires: null,
			adminId: coach.adminId ?? coach.id,
			coachId: coach.id,
			coach,
		});

		await this.userRepo.save(user);

		// Optional: email temp password to user
		try {
			await this.emailService.sendWelcomeWithPassword(email, name, tempPass);
		} catch {
			// ignore mail errors
		}

		return {
			message: 'Client created by coach; pending admin approval',
			tempPassword: tempPass,
			user: this.serialize(user),
		};
	}

	async assignCoach(userId: string, coachId: string, actor: ProfileActor) {
		const user = await this.userRepo.findOne({ where: { id: userId }, relations: ['coach'] });
		if (!user) throw new NotFoundException('User not found');

		const coach = await this.userRepo.findOne({ where: { id: coachId } });
		if (!coach) throw new NotFoundException('Coach not found');

		if (actor?.role === UserRole.COACH) {
			// A coach may hand over their own client, or pick up an unassigned one in their organization.
			const orgAdminId = actor.adminId ?? actor.id;
			const isUnassigned = user.role === UserRole.CLIENT && !user.coachId && user.adminId === orgAdminId;
			if (!this.isCoachOf(user, actor) && !isUnassigned) throw new ForbiddenException('Client is not yours to assign');
		} else {
			this.assertCanManageAccount(user, actor);
		}
		this.assertCanAssignTo(coach, actor);

		user.coach = coach;
		user.coachId = coach.id;
		// An admin who coaches owns the client; their own adminId points at whoever created the admin.
		const ownerAdminId = coach.role === UserRole.ADMIN ? coach.id : coach.adminId;
		if (ownerAdminId) user.adminId = ownerAdminId;
		await this.userRepo.save(user);

		return { message: 'Coach assigned', user: this.serialize(user) };
	}

	// ADD in AuthService
	async listCoaches(actor: ProfileActor) {
		const list = await this.userRepo.find({
			where: this.coachScope(actor, [UserRole.COACH]),
			order: { name: 'ASC' as any },
		});
		return list.map(u => ({ id: u.id, name: u.name, email: u.email, role: u.role }));
	}

	async register(dto: RegisterDto) {
		// Public endpoint: staff accounts are created by an admin, never self-declared.
		if (dto.role && dto.role !== UserRole.CLIENT) throw new ForbiddenException('Only client accounts can be registered');
		const exists = await this.userRepo.findOne({ where: { email: dto.email } });
		if (exists) throw new ConflictException('Email already registered');

		const user = this.userRepo.create({
			name: dto.name,
			email: dto.email,
			password: await bcrypt.hash(dto.password, 12),
			role: UserRole.CLIENT,
			defaultRestSeconds: dto.defaultRestSeconds ?? 90,
			activeExercisePlanId: null,
			status: UserStatus.PENDING, // NEW: account starts pending
			points: 0,
			lastLogin: null,
			resetPasswordToken: null,
			resetPasswordExpires: null,
		});

		await this.userRepo.save(user);

		return { message: 'Registration successful. Awaiting approval.', user: this.serialize(user) };
	}

	private async notifyAdminsSubscriptionAttempt(email: string) {
		const notif = this.notifRepo.create({
			type: NotificationType.SUBSCRIPTION_EXPIRED_LOGIN,
			title: 'Expired subscription login attempt',
			message: `User with email ${email} tried to log in but their subscription is expired.`,
			audience: NotificationAudience.ADMIN,
			isRead: false,
			data: { email, event: 'subscription_expired_login' },
		});
		await this.notifRepo.save(notif);
	}

	async login(dto: LoginDto) {
		// Exact match first; then case and surrounding spaces ignored, so "Admin@gmail.com" or a
		// trailing space from autofill still finds the account.
		const email = String(dto.email || '').trim();
		let user = await this.userRepo
			.createQueryBuilder('user')
			.addSelect('user.password')
			.where('user.email = :email', { email })
			.getOne();
		if (!user && email) {
			const matches = await this.userRepo
				.createQueryBuilder('user')
				.addSelect('user.password')
				.where('LOWER(TRIM(user.email)) = LOWER(:email)', { email })
				.take(2)
				.getMany();
			// Two accounts differing only by case: never guess between them.
			if (matches.length === 1) user = matches[0];
		}

		// Compare even when there is no such account: an instant answer would reveal which emails exist.
		const passwordOk = await bcrypt.compare(dto.password, user?.password || ABSENT_USER_HASH);
		if (!user || !passwordOk) throw new UnauthorizedException('Incorrect email or password');

		if (user.status !== UserStatus.ACTIVE) {
			throw new UnauthorizedException(user.status === UserStatus.PENDING ? 'Your account is pending approval.' : 'Your account is suspended.');
		}

		// Tenant binding: discovery token or explicit tenantId must match user's tenant
		if (dto.discoveryToken) {
			try {
				const payload: any = this.jwt.verify(dto.discoveryToken, { secret: this.cfg.get<string>('JWT_SECRET')! });
				if (payload?.typ !== 'tenant_discovery' || !payload?.tenantId) {
					throw new UnauthorizedException('Invalid organization session');
				}
				if (user.role !== UserRole.SUPER_ADMIN && user.tenantId && user.tenantId !== payload.tenantId) {
					throw new ForbiddenException('User does not belong to this organization');
				}
			} catch (e) {
				if (e instanceof ForbiddenException || e instanceof UnauthorizedException) throw e;
				throw new UnauthorizedException('Organization session expired. Please select your organization again.');
			}
		}
		if (dto.tenantId && user.role !== UserRole.SUPER_ADMIN && user.tenantId && user.tenantId !== dto.tenantId) {
			throw new ForbiddenException('User does not belong to this organization');
		}

		const today = new Date().toISOString().slice(0, 10);
		if (user.subscriptionStart && today < user.subscriptionStart) {
			throw new UnauthorizedException('Your subscription has not started yet.');
		}

		if (user.subscriptionEnd && today > user.subscriptionEnd) {
			user.status = UserStatus.SUSPENDED;
			this.userRepo.save(user);
			await this.notifyAdminsSubscriptionAttempt(user.email);
			throw new UnauthorizedException('Your subscription has expired.');
		}

		const reward = Number(this.cfg.get('LOGIN_REWARD_POINTS') ?? 1);
		user.points = (user.points || 0) + reward;
		user.lastLogin = new Date();
		await this.userRepo.save(user);

		const accessToken = this.signAccess(user.id, user.tenantId);
		const refreshToken = this.signRefresh(user.id, user.tenantId);
		return { accessToken, refreshToken, user: await this.serializeWithPageAccess(user) };
	}

	async refreshTokens(refreshToken: string) {
		let decoded: any;
		try {
			decoded = this.jwt.verify(refreshToken, {
				secret: this.cfg.get<string>('JWT_REFRESH') || this.cfg.get<string>('JWT_SECRET')!,
			});
		} catch {
			throw new UnauthorizedException('Invalid or expired refresh token');
		}
		const user = await this.userRepo.findOne({ where: { id: decoded.id } });
		if (!user) throw new UnauthorizedException('User not found');
		if (user.status !== UserStatus.ACTIVE) throw new UnauthorizedException('Account is not active');

		const newAccess = this.signAccess(user.id, user.tenantId);
		const newRefresh = this.signRefresh(user.id, user.tenantId);
		return { message: 'Tokens refreshed', accessToken: newAccess, refreshToken: newRefresh };
	}

	async getCurrentUser(userId: string) {
		const user = await this.userRepo.findOne({ where: { id: userId }, relations: ['activeExercisePlan', 'activeMealPlan'] });
		if (!user) throw new UnauthorizedException('User not found');
		return this.serializeWithPageAccess(user);
	}

	async updateProfile(userId: string, dto: UpdateProfileDto, actor: ProfileActor) {
		const user: any = await this.userRepo.findOne({ where: { id: userId } });
		if (!user) throw new NotFoundException('User not found');
		this.assertCanEditProfile(user, actor);

		const set = (key: keyof typeof user, v: any) => {
			if (typeof v !== 'undefined') user[key] = (v === '' ? null : v) as any;
		};

		set('name', dto.name);
		set('defaultRestSeconds', dto.defaultRestSeconds);
		set('activeExercisePlanId', dto.activePlanId);
		set('gender' as any, (dto as any).gender);

		// nutrition (kcal / g per day)
		set('caloriesTarget' as any, dto.caloriesTarget ?? null);
		set('FiberTarget' as any, dto.FiberTarget ?? null);
		set('proteinPerDay' as any, dto.proteinPerDay ?? null);
		set('carbsPerDay' as any, dto.carbsPerDay ?? null);
		set('fatsPerDay' as any, dto.fatsPerDay ?? null);

		// activity level (normalize to enum or null)
		if (typeof dto.activityLevel !== 'undefined') {
			const v = dto.activityLevel;
			user.activityLevel = v;
		}

		set('notes' as any, dto.notes ?? null);

		await this.userRepo.save(user);
		return this.serialize(user);
	}

	async getAllUsers(rawPage: unknown = 1, rawLimit: unknown = 10) {
		const { page, limit, skip } = parsePagination(rawPage, rawLimit, { defaultLimit: 10 });
		const [users, total] = await this.userRepo.findAndCount({
			skip,
			take: limit,
			order: { created_at: 'DESC' as any },
		});
		return { users, total, page, totalPages: Math.ceil(total / limit) };
	}

	async deleteManagedUser(userId: string, actor: ProfileActor) {
		const user = await this.userRepo.findOne({ where: { id: userId } });
		if (!user) throw new NotFoundException('User not found');
		this.assertCanManageAccount(user, actor);
		return this.deleteUser(userId);
	}

	/** No ownership check: for self-deletion, or after deleteManagedUser has authorized the actor. */
	async deleteUser(userId: string) {
		const user = await this.userRepo.findOne({ where: { id: userId } });
		if (!user) throw new NotFoundException('User not found');
		await this.userRepo.manager.transaction(async manager => {
			// These rows only record who created or reviewed something and belong to other people too.
			// Their foreign keys have no ON DELETE rule, so they would block the deletion: clear the reference instead.
			for (const [table, column] of DELETED_USER_REFERENCES) {
				await manager.query(`UPDATE "${table}" SET "${column}" = NULL WHERE "${column}" = $1`, [userId]);
			}
			await manager.remove(user);
		});
		return { message: 'User deleted' };
	}

	async setStatus(userId: string, status: UserStatus, actor: ProfileActor) {
		const user = await this.userRepo.findOne({ where: { id: userId } });
		if (!user) throw new NotFoundException('User not found');
		this.assertCanManageAccount(user, actor);
		user.status = status;
		await this.userRepo.save(user);
		return this.serialize(user);
	}

	async toggleWorkoutEdit(userId: string, canEditWorkout: boolean, actor: { id: string; role: UserRole }) {
		const user = await this.userRepo.findOne({ where: { id: userId } });
		if (!user) throw new NotFoundException('User not found');
		if (actor.role === UserRole.ADMIN && user.adminId !== actor.id) {
			throw new ForbiddenException('Not allowed');
		}
		user.canEditWorkout = !!canEditWorkout;
		await this.userRepo.save(user);
		return this.serialize(user);
	}

	async forgotPassword(dto: ForgotPasswordDto) {
		const user = await this.userRepo.findOne({ where: { email: dto.email } });
		// One answer for every address, so this form cannot be used to find out who has an account.
		const answer = { message: 'If the account exists, an OTP has been sent. Please check your email.' };
		if (!user) return answer;

		const otp = Math.floor(100000 + Math.random() * 900000).toString();
		user.resetPasswordToken = otp;
		user.resetPasswordExpires = new Date(Date.now() + 10 * 60 * 1000);
		await this.userRepo.save(user);

		// Not awaited: waiting for the mail server would make real accounts answer slower.
		void Promise.resolve(this.emailService.sendPasswordResetOtp(user.email, user.name, otp)).catch(error =>
			new Logger(AuthService.name).error(`Password reset email failed: ${error?.message || error}`),
		);

		return answer;
	}

	async resetPassword(dto: ResetPasswordDto) {
		const user = await this.userRepo.findOne({
			where: { email: dto.email },
			select: ['id', 'email', 'password', 'resetPasswordToken', 'resetPasswordExpires'],
		});
		if (!user || !user.resetPasswordToken || !user.resetPasswordExpires) throw new BadRequestException('Invalid email or OTP');

		if (user.resetPasswordToken !== dto.otp || user.resetPasswordExpires < new Date()) throw new BadRequestException('Invalid or expired OTP');

		user.password = await bcrypt.hash(dto.newPassword, 12);
		user.resetPasswordToken = null;
		user.resetPasswordExpires = null;
		await this.userRepo.save(user);

		return { message: 'Password reset successfully' };
	}

	async getUserById(userId: string, actor: ProfileActor) {
		const user = await this.userRepo.findOne({
			where: { id: userId },
			relations: ['coach'],
		});

		if (!user) throw new NotFoundException('User not found');
		if (!this.canEditProfile(user, actor)) throw new ForbiddenException('Cannot view this user');

		return this.serialize(user);
	}

	async updateUser(userId: string, dto: any, actor: ProfileActor) {
		const user = await this.userRepo.findOne({ where: { id: userId } });
		if (!user) throw new NotFoundException('User not found');

		// Coaches reach only their own clients; admins only accounts they own.
		if (actor?.role !== UserRole.COACH || !this.isCoachOf(user, actor)) this.assertCanManageAccount(user, actor);
		if (dto.password && actor.role === UserRole.COACH) throw new ForbiddenException('Coaches cannot change passwords');
		const grantable = [UserRole.CLIENT, UserRole.COACH, UserRole.ADMIN];
		if (actor.role === UserRole.ADMIN && dto.role !== undefined && !grantable.includes(dto.role)) {
			throw new ForbiddenException('Only super admin can grant super admin');
		}

		// ----- ADMIN / SUPER_ADMIN fields -----
		const isAdmin = actor?.role === UserRole.ADMIN || actor?.role === UserRole.SUPER_ADMIN;
		// The edit form always sends a status, the renew dialog only the dates.
		const isRenewal = dto.status === undefined && !!dto.subscriptionEnd;
		if (!isAdmin) {
			// Strip admin-only props if a coach sent them
			delete (dto as any).role;
			delete (dto as any).status;
			delete (dto as any).email; // optional: prevent coaches from changing email; remove if you want to allow it
		}

		// ----- Email (unique, case-insensitive) -----
		if (dto.email !== undefined) {
			const email = dto.email.trim().toLowerCase();
			const existing = await this.userRepo.createQueryBuilder('u').where('LOWER(u.email) = :email', { email }).andWhere('u.id <> :id', { id: userId }).getOne();
			if (existing) throw new ConflictException('Email already taken');
			user.email = email;
		}

		// ----- Simple fields -----
		if (dto.name !== undefined) user.name = dto.name.trim();
		if (dto.phone !== undefined) user.phone = dto.phone?.trim() || null;
		if (dto.gender !== undefined) user.gender = dto.gender ?? null;
		if (dto.membership !== undefined) user.membership = dto.membership ?? null;
		if (dto.birthDate !== undefined) user.birthDate = dto.birthDate ?? null;
		if (dto.defaultRestSeconds !== undefined) user.defaultRestSeconds = dto.defaultRestSeconds;

		// ----- Password (optional) -----
		if (dto.password) {
			const salt = await bcrypt.genSalt(12);
			user.password = await bcrypt.hash(dto.password, salt);
		}

		// ----- Role/Status (admin only) -----
		if (dto.role !== undefined) {
			if (!isAdmin) throw new ForbiddenException('Only admins can change role');
			user.role = dto.role;
		}
		if (dto.status !== undefined) {
			if (!isAdmin) throw new ForbiddenException('Only admins can change status');
			user.status = dto.status;
		}

		// ----- Coach assignment -----
		if (dto.coachId !== undefined) {
			if (dto.coachId === null) {
				user.coach = null;
				user.coachId = null;
			} else {
				if (dto.coachId === user.id) throw new BadRequestException('User cannot be their own coach');
				const coach = await this.userRepo.findOne({
					where: { id: dto.coachId, role: In([UserRole.COACH, UserRole.ADMIN]) },
				});
				if (!coach) throw new NotFoundException('Coach not found');
				// Edit forms resend the current coach; only a change needs authorizing.
				if (coach.id !== user.coachId) this.assertCanAssignTo(coach, actor);
				user.coach = coach;
				user.coachId = coach.id;
			}
		}

		// ----- Dates (sanity) -----
		if (dto.subscriptionStart !== undefined) user.subscriptionStart = dto.subscriptionStart ?? null;
		if (dto.subscriptionEnd !== undefined) user.subscriptionEnd = dto.subscriptionEnd ?? null;

		if (user.subscriptionStart && user.subscriptionEnd) {
			const start = new Date(user.subscriptionStart);
			const end = new Date(user.subscriptionEnd);
			if (isNaN(start.getTime()) || isNaN(end.getTime())) {
				throw new BadRequestException('Invalid subscription dates');
			}
			if (end < start) throw new BadRequestException('subscriptionEnd must be on/after subscriptionStart');
		}
		if (isRenewal && reactivatesOnRenewal(user.status, user.subscriptionEnd)) user.status = UserStatus.ACTIVE;

		await this.userRepo.save(user);
		return this.serialize(user);
	}

	async getCoachesForSelect(actor: ProfileActor) {
		const coaches = await this.userRepo.find({
			where: this.coachScope(actor, [UserRole.COACH, UserRole.ADMIN]).map(scope => ({ ...scope, status: UserStatus.ACTIVE })),
			select: ['id', 'name', 'email', 'role'],
			order: { name: 'ASC' },
		});

		return coaches.map(coach => ({
			id: coach.id,
			label: coach.name,
			email: coach.email,
			role: coach.role,
		}));
	}


	// auth.service.ts
	async superAdminOverview(q: any) {
		const { page, limit, skip } = parsePagination(q.page, q.limit);

		const search = (q.search || '').trim();
		const role = (q.role || '').toLowerCase();
		const status = (q.status || '').toLowerCase();
		const sortBy = ['created_at', 'name', 'role', 'status'].includes(q.sortBy) ? q.sortBy : 'created_at';
		const sortOrder: 'ASC' | 'DESC' = String(q.sortOrder || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';
		const includeTree = ['1', 'true', true].includes(String(q.includeTree).toLowerCase());

		const qb = this.userRepo.createQueryBuilder('u').select(['u.id', 'u.name', 'u.email', 'u.role', 'u.status', 'u.created_at', 'u.lastLogin', 'u.adminId', 'u.coachId', 'u.subscriptionEnd', 'u.allowedPages', 'u.loginLandingPage']).orderBy(`u.${sortBy}`, sortOrder).skip(skip).take(limit);

		if (search) qb.andWhere('(u.email ILIKE :s OR u.name ILIKE :s OR u.phone ILIKE :s)', { s: `%${search}%` });
		if (role) qb.andWhere('u.role = :role', { role });
		if (status) qb.andWhere('u.status = :status', { status });

		const [users, total] = await qb.getManyAndCount();

		// counts for admins
		const adminIds = users.filter(u => u.role === UserRole.ADMIN).map(u => u.id);
		let countsByAdmin: Record<string, any> = {};
		if (adminIds.length) {
			const rows = await this.userRepo.createQueryBuilder('x').select('x.adminId', 'adminId').addSelect('SUM(CASE WHEN x.role = :coach THEN 1 ELSE 0 END)', 'coaches').addSelect('SUM(CASE WHEN x.role = :client THEN 1 ELSE 0 END)', 'clients').addSelect('SUM(CASE WHEN x.role = :client AND x.status = :active THEN 1 ELSE 0 END)', 'activeClients').addSelect('SUM(CASE WHEN x.role = :client AND x.status = :suspended THEN 1 ELSE 0 END)', 'suspendedClients').where('x.adminId IN (:...ids)', { ids: adminIds }).setParameters({ coach: UserRole.COACH, client: UserRole.CLIENT, active: UserStatus.ACTIVE, suspended: UserStatus.SUSPENDED }).groupBy('x.adminId').getRawMany();
			countsByAdmin = Object.fromEntries(
				rows.map(r => [
					r.adminId,
					{
						coaches: Number(r.coaches || 0),
						clients: Number(r.clients || 0),
						activeClients: Number(r.activeclients || 0),
						suspendedClients: Number(r.suspendedclients || 0),
					},
				]),
			);
		}

		// optional small tree under admins (1 query each; cap sizes)
		const treeByAdmin: Record<string, any> = {};
		if (includeTree && adminIds.length) {
			const coaches = await this.userRepo.find({
				where: adminIds.map(id => ({ adminId: id, role: UserRole.COACH }) as any),
				select: ['id', 'name', 'email', 'status', 'adminId'],
				order: { name: 'ASC' as any },
			});

			// clients sample (first N by created_at)
			const clients = await this.userRepo
				.createQueryBuilder('c')
				.select(['c.id', 'c.name', 'c.email', 'c.status', 'c.adminId'])
				.where('c.role = :client', { client: UserRole.CLIENT })
				.andWhere('c.adminId IN (:...ids)', { ids: adminIds })
				.orderBy('c.created_at', 'DESC')
				.take(100) // global cap to avoid payload explosion
				.getMany();

			for (const aId of adminIds) {
				const cs = coaches.filter(c => c.adminId === aId).map(c => ({ id: c.id, name: c.name, email: c.email, status: c.status }));
				const clientSample = clients
					.filter(c => c.adminId === aId)
					.slice(0, 6)
					.map(c => ({ id: c.id, name: c.name, email: c.email, status: c.status }));
				treeByAdmin[aId] = { coaches: cs, clientsSample: clientSample };
			}
		}

		const overridesByUser = await this.pageAccess.overrideSummaries(users.map(u => u.id));

		const now = new Date();
		const items = users.map(u => {
			let daysLeft: number | null = null;
			if (u.subscriptionEnd) {
				const end = new Date(u.subscriptionEnd);
				if (!Number.isNaN(end.valueOf())) {
					daysLeft = Math.ceil((end.getTime() - now.getTime()) / 86400000);
				}
			}
			const base: any = { ...this.serialize(u), daysLeft, pageOverrides: overridesByUser[u.id] ?? null };
			if (u.role === UserRole.ADMIN) {
				base.counts = countsByAdmin[u.id] || { coaches: 0, clients: 0, activeClients: 0, suspendedClients: 0 };
				if (includeTree) base.tree = treeByAdmin[u.id] || { coaches: [], clientsSample: [] };
			}
			return base;
		});

		return { items, total, page, totalPages: Math.ceil(total / limit) };
	}





	async savePushToken(userId: string, token: string) {
		const user = await this.userRepo.findOne({ where: { id: userId } });
		if (!user) throw new NotFoundException('User not found');

		const tokens: string[] = user.expoPushTokens || [];
		if (!tokens.includes(token)) {
			tokens.push(token);
			user.expoPushTokens = tokens;
			await this.userRepo.save(user);
		}
		return { message: 'Push token saved' };
	}

	async removePushToken(userId: string, token: string) {
		const user = await this.userRepo.findOne({ where: { id: userId } });
		if (!user) throw new NotFoundException('User not found');

		user.expoPushTokens = (user.expoPushTokens || []).filter(t => t !== token);
		await this.userRepo.save(user);
		return { message: 'Push token removed' };
	}
}
