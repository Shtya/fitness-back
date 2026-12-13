// src/plans/plans.service.ts
import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, In, EntityManager } from 'typeorm';
import { Exercise, ExercisePlan, ExercisePlanDay, ExercisePlanDayExercise, User, DayOfWeek, UserRole, PlanBlock } from 'entities/global.entity';
import { CRUD } from 'common/crud.service';
import { parsePagination } from 'common/pagination';
import { RedisService } from '../redis/redis.service';
import { PERSONAL_PLAN_SCHEMA_STATEMENTS } from './personal-plan.schema';

const DAY_ALIASES: Record<string, DayOfWeek> = {
	mon: DayOfWeek.MONDAY,
	monday: DayOfWeek.MONDAY,
	tue: DayOfWeek.TUESDAY,
	tuesday: DayOfWeek.TUESDAY,
	wed: DayOfWeek.WEDNESDAY,
	wednesday: DayOfWeek.WEDNESDAY,
	thu: DayOfWeek.THURSDAY,
	thursday: DayOfWeek.THURSDAY,
	fri: DayOfWeek.FRIDAY,
	friday: DayOfWeek.FRIDAY,
	sat: DayOfWeek.SATURDAY,
	saturday: DayOfWeek.SATURDAY,
	sun: DayOfWeek.SUNDAY,
	sunday: DayOfWeek.SUNDAY,
};
const dayEnum = (v?: string): DayOfWeek => {
	const key = String(v || 'monday').toLowerCase();
	const out = DAY_ALIASES[key];
	if (!out) throw new BadRequestException(`Invalid dayOfWeek: ${v}`);
	return out;
};

const WEEK_ORDER: Array<'saturday' | 'sunday' | 'monday' | 'tuesday' | 'wednesday' | 'thursday' | 'friday'> = ['saturday', 'sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday'];

function toArray<T = any>(v: any): T[] {
	if (!v) return [];
	return Array.isArray(v) ? v : [v];
}

function parseMaybeJson<T = any>(v: any): T {
	if (v == null) return v as T;
	if (typeof v === 'string') {
		const s = v.trim();
		if (!s) return {} as any;
		try {
			return JSON.parse(s) as T;
		} catch {
			return v as T;
		}
	}
	return v as T;
}

@Injectable()
export class PlanService implements OnModuleInit {
	private readonly logger = new Logger(PlanService.name);

	constructor(
		private readonly dataSource: DataSource,
		@InjectRepository(ExercisePlan) private readonly planRepo: Repository<ExercisePlan>,
		@InjectRepository(ExercisePlanDay) private readonly dayRepo: Repository<ExercisePlanDay>,
		@InjectRepository(ExercisePlanDayExercise) private readonly pdeRepo: Repository<ExercisePlanDayExercise>,
		@InjectRepository(Exercise) private readonly exRepo: Repository<Exercise>,
		@InjectRepository(User) private readonly userRepo: Repository<User>,
		private readonly redisService: RedisService, // Inject Redis service
	) { }

	async onModuleInit() {
		try {
			for (const statement of PERSONAL_PLAN_SCHEMA_STATEMENTS) await this.dataSource.query(statement);
		} catch (error) {
			this.logger.error(`Personal plan columns could not be added: ${(error as Error)?.message || error}`);
		}
	}

	private assertCanAccessPlan(plan: ExercisePlan, actor: { id: string; role: UserRole }, action: 'view' | 'edit' | 'delete' | 'assign') {
		if (actor.role === UserRole.SUPER_ADMIN) {
			return;
		}

		if (actor.role === UserRole.ADMIN && plan.adminId === actor.id) {
			return;
		}

		throw new ForbiddenException('You can only take actions on plans you created.');
	}

	private scopedPlanQB(actor: { id: string; role: UserRole }) {
		const qb = this.planRepo.createQueryBuilder('p');

		if (actor.role === UserRole.SUPER_ADMIN) {
			qb.where('p."ownerUserId" IS NULL');
			return qb;
		}

		if (actor.role === UserRole.ADMIN || actor.role === UserRole.COACH) {
			qb.where('(p."adminId" IS NULL OR p."adminId" = :adminId) AND p."ownerUserId" IS NULL', { adminId: actor.id });
			return qb;
		}

		// default: block everything
		qb.where('1=0');
		return qb;
	}

	/* ---------- Helpers ---------- */
	weekIndex(d?: string) {
		const i = WEEK_ORDER.indexOf(String(d ?? '').toLowerCase() as any);
		return i === -1 ? 99 : i;
	}
	coalesce<T>(...vals: T[]): T | undefined {
		for (const v of vals) if (v !== undefined && v !== null) return v;
		return undefined;
	}
	private normDay(input: any): DayOfWeek {
		return dayEnum(String(input ?? '').toLowerCase());
	}

	async importAndActivate(body: any, actor: { id: string; role: UserRole }) {
		const raw: any = parseMaybeJson<any>(body);
		const payload = parseMaybeJson<any>(raw?.payload ?? raw);
		const payloadAlt = parseMaybeJson<any>(raw?.json);

		let plansInput: any[] = [];
		if (Array.isArray(payload)) plansInput = payload;
		else if (Array.isArray(payloadAlt)) plansInput = payloadAlt;
		else if (Array.isArray(payload?.plans)) plansInput = payload.plans;
		else if (Array.isArray(payloadAlt?.plans)) plansInput = payloadAlt.plans;
		else if (payload && typeof payload === 'object' && Object.keys(payload).length) plansInput = [payload];
		else if (payloadAlt && typeof payloadAlt === 'object' && Object.keys(payloadAlt).length) plansInput = [payloadAlt];
		else throw new BadRequestException('No plan payloads found.');

		for (const [i, p] of plansInput.entries()) {
			const program = parseMaybeJson<any>(p?.program ?? p?.plan?.program ?? p?.programAlt);
			if (!program || !Array.isArray(program.days) || !program.days.length) {
				throw new BadRequestException(`plans[${i}]: program.days[] is required`);
			}
		}

		return this.dataSource.transaction(async manager => {
			const batchResults: any[] = [];
			let batchLinked = 0;

			for (let index = 0; index < plansInput.length; index++) {
				const root = plansInput[index];
				const planName = String(root.name || `Program ${index + 1}`).trim();
				const program = parseMaybeJson<any>(root.program ?? root?.plan?.program ?? root?.programAlt);
				const days = toArray(program?.days);

				// no duplicate days across same plan
				const seen = new Set<string>();
				for (const d of days) {
					const norm = String(this.normDay(d?.dayOfWeek ?? d?.id));
					if (seen.has(norm)) throw new BadRequestException(`plans[${index}]: Duplicate day: ${norm}`);
					seen.add(norm);
				}

				// create plan WITH adminId
				const plan = await manager.save(
					ExercisePlan,
					manager.create(ExercisePlan, {
						name: planName,
						isActive: true,
						adminId: actor.role === UserRole.ADMIN ? actor.id : null,
					}),
				);

				const responseDays: any[] = [];
				let linkedCount = 0;

				for (const dRaw of days) {
					const dayRow = await manager.save(
						ExercisePlanDay,
						manager.create(ExercisePlanDay, {
							plan,
							name: dRaw?.nameOfWeek || dRaw?.name || dRaw?.id || dRaw?.dayOfWeek || 'Workout',
							day: this.normDay(dRaw?.dayOfWeek ?? dRaw?.id),
						}),
					);

					const exArr = toArray(dRaw?.exercises);
					let order = 0;
					const items: ExercisePlanDayExercise[] = [];
					for (const src of exArr) {
						const exId = typeof src === 'string' ? src : src?.exerciseId || src?.id || null;
						if (!exId) continue;
						const exercise = await manager.findOne(Exercise, { where: { id: String(exId) } });
						if (!exercise) throw new BadRequestException(`Exercise not found: ${exId}`);

						const item = manager.create(ExercisePlanDayExercise, {
							day: dayRow,
							exercise,
							orderIndex: (src?.orderIndex ?? src?.order ?? order) as number,
						});
						items.push(item);
						order++;
					}
					if (items.length) {
						await manager.save(ExercisePlanDayExercise, items);
						linkedCount += items.length;
						batchLinked += items.length;
					}

					responseDays.push({
						id: String(dayRow.day).toLowerCase(),
						dayOfWeek: String(dayRow.day).toLowerCase(),
						name: dayRow.name,
						exercises: items
							.sort((a, b) => a.orderIndex - b.orderIndex)
							.map(x => ({
								id: x.exercise.id,
								name: x.exercise.name,
								targetSets: x.exercise.targetSets,
								targetReps: x.exercise.targetReps,
								rest: x.exercise.rest ?? null,
								tempo: x.exercise.tempo ?? null,
								img: x.exercise.img ?? null,
								video: x.exercise.video ?? null,
							})),
					});
				}

				const fePlan = {
					id: plan.id,
					created_at: (plan as any).created_at,
					updated_at: (plan as any).updated_at,
					deleted_at: (plan as any).deleted_at ?? null,
					name: plan.name,
					isActive: !!plan.isActive,
					metadata: {},
					program: { days: responseDays },
				};

				batchResults.push({
					ok: true,
					message: `Imported successfully. ${linkedCount} items created.`,
					stats: { linkedFromLibrary: linkedCount },
					planId: plan.id,
					plan: fePlan,
				});
			}

			// Invalidate plans cache after import
			await this.invalidatePlansCache(actor.id);

			return {
				ok: true,
				totalPlans: batchResults.length,
				totalLinksCreated: batchLinked,
				results: batchResults,
			};
		});
	}

	/* ---------- Active plan ---------- */
	async getActivePlan(userId: string) {
		if (!userId) return { status: 'error', error: 'userId is required' as const };

		const user = await this.userRepo.findOne({ where: { id: userId } });
		if (!user) return { status: 'error', error: 'User not found' as const };

		if (!user.activeExercisePlanId) return { status: 'none', error: 'No active plan set for this user' as const };

		const active = await this.planRepo.findOne({
			where: { id: user.activeExercisePlanId },
			relations: ['days', 'days.items', 'days.items.exercise'],
		});
		if (!active) return { status: 'none', error: 'Active plan not found' as const };
		const result = this.planToFrontendShape(active)

		return result;
	}


	async createPlanWithContent(
		input: any,
		lang: any,
		actor: { id: string; role: UserRole },
		personal?: { ownerUserId: string; sourcePlanId: string },
	) {
		const toItems = (arr: any[], block: PlanBlock) =>
			(Array.isArray(arr) ? arr : []).map((e, idx) => ({
				e,
				idx,
				block,
			}));

		const { name, isActive = true, program, userId, notes, warmup, cardio } = input ?? {};
		const isArabic = String(lang).toLowerCase().startsWith('ar');

		if (!name) {
			throw new BadRequestException(isArabic ? 'الاسم مطلوب' : 'name is required');
		}

		if (!program?.days?.length) {
			throw new BadRequestException(isArabic ? 'حقل الأيام في البرنامج مطلوب' : 'program.days[] required');
		}

		// validate duplicate days
		const seenDays = new Set<string>();
		for (const d of program.days) {
			const k = String(dayEnum(String(d.dayOfWeek ?? d.id).toLowerCase()));
			if (seenDays.has(k)) {
				throw new BadRequestException(isArabic ? `يوجد تكرار في اليوم: ${k}` : `Duplicate day: ${k}`);
			}
			seenDays.add(k);
		}

		return this.dataSource.transaction(async manager => {
			const plan = await manager.save(
				ExercisePlan,
				manager.create(ExercisePlan, {
					name,
					isActive: !!isActive,
					adminId: userId,
					ownerUserId: personal?.ownerUserId ?? null,
					sourcePlanId: personal?.sourcePlanId ?? null,
					notes: Array.isArray(notes) ? notes.filter(Boolean) : [],
					// keep these if you still have plan-level warmup/cardio fields
					warmup: warmup ?? null,
					cardio: cardio ?? null,
				}),
			);

			for (const d of program.days) {
				const dayRow = await manager.save(
					ExercisePlanDay,
					manager.create(ExercisePlanDay, {
						plan,
						name: d.nameOfWeek || d.name || d.dayOfWeek,
						day: dayEnum(d.dayOfWeek || d.id),
					}),
				);

				// ✅ merge 3 blocks into one save batch
				const merged = [
					...toItems(d.warmupExercises, PlanBlock.WARMUP),
					...toItems(d.exercises, PlanBlock.MAIN),
					...toItems(d.cardioExercises, PlanBlock.CARDIO),
				];

				let order = 0;
				const rows: ExercisePlanDayExercise[] = [];

				for (const { e, idx, block } of merged) {
					const exId = String(e?.exerciseId || e?.id || e);
					if (!exId) continue;

					const ex = await manager.findOne(Exercise, { where: { id: exId } });
					if (!ex) {
						throw new BadRequestException(isArabic ? `التمرين غير موجود: ${exId}` : `Exercise not found: ${exId}`);
					}

					rows.push(
						manager.create(ExercisePlanDayExercise, {
							day: dayRow,
							exercise: ex,
							block, // ✅ NEW
							orderIndex: (e?.orderIndex ?? e?.order ?? idx ?? order) as number,

							// ✅ overrides (optional)
							targetSets: e?.targetSets ?? null,
							targetReps: e?.targetReps ?? null,
							tempo: e?.tempo ?? null,
							restSeconds: e?.restSeconds ?? null,

							durationSeconds: e?.durationSeconds ?? null,
							note: e?.note ?? null,
						}),
					);

					order++;
				}

				if (rows.length) await manager.save(ExercisePlanDayExercise, rows);
			}

			const full = await manager.findOne(ExercisePlan, {
				where: { id: plan.id },
				relations: ['days', 'days.items', 'days.items.exercise'],
				order: { days: { created_at: 'ASC' as any } },
			});

			await this.invalidatePlansCache(actor.id);

			return this.planToFrontendShape(full as any);
		});
	}


	async list(q: any, actor: { id: string; role: UserRole }) {
		const { page, limit, skip } = parsePagination(q.page, q.limit, { defaultLimit: 12 });
		const search = (q.search || '').trim();
		const sortBy = ['created_at', 'name', 'isActive'].includes(q.sortBy) ? q.sortBy : 'created_at';
		const sortOrder: 'ASC' | 'DESC' = String(q.sortOrder).toUpperCase() === 'ASC' ? 'ASC' : 'DESC';

		const cacheKey = ['plans:list', actor.id, actor.role, page, limit, sortBy, sortOrder, search || '_'].join(':');

		// Try cache with Redis service
		const cachedResult = await this.redisService.get<{
			total_records: number;
			current_page: number;
			per_page: number;
			records: any[];
		}>(cacheKey);

		if (cachedResult) {
			return cachedResult;
		}

		const SORTABLE: Record<string, string> = {
			created_at: 'p.created_at',
			name: 'p.name',
			isActive: 'p.isActive',
		};
		const sortExpr = SORTABLE[sortBy] ?? SORTABLE.created_at;

		const qb = this.scopedPlanQB(actor).leftJoinAndSelect('p.days', 'd').leftJoinAndSelect('d.items', 'i').leftJoinAndSelect('i.exercise', 'ex');

		if (search) {
			qb.andWhere('p.name ILIKE :s', { s: `%${search}%` });
		}

		qb.orderBy(sortExpr, sortOrder)
			.addOrderBy('p.id', 'DESC')
			.skip(skip)
			.take(limit);

		const [rows, total] = await qb.getManyAndCount();

		// Count how many clients under this admin are currently using each plan
		const planIds = rows.map(r => (r as any).id).filter(Boolean);
		const countByPlanId = new Map<string, number>();
		if (planIds.length) {
			const raw = await this.userRepo
				.createQueryBuilder('u')
				// People on their own version of a plan still count for the plan it came from.
				.leftJoin('exercise_plans', 'cp', 'cp.id = u."activeExercisePlanId" AND cp."ownerUserId" = u.id')
				.select('COALESCE(cp."sourcePlanId", u."activeExercisePlanId")', 'planId')
				.addSelect('COUNT(*)', 'cnt')
				.where('u."adminId" = :adminId', { adminId: actor.id })
				.andWhere('COALESCE(cp."sourcePlanId", u."activeExercisePlanId") IN (:...planIds)', { planIds })
				.groupBy('COALESCE(cp."sourcePlanId", u."activeExercisePlanId")')
				.getRawMany<{ planId: string; cnt: string }>();

			for (const r of raw) {
				if (!r?.planId) continue;
				countByPlanId.set(String(r.planId), Number(r.cnt || 0));
			}
		}

		const result = {
			total_records: total,
			current_page: page,
			per_page: limit,
			records: rows.map(plan => ({
				...this.planToFrontendShape(plan),
				clientsUsingCount: countByPlanId.get(String((plan as any).id)) ?? 0,
			})),
		};

		// Store in Redis cache for 60 seconds
		await this.redisService.set(cacheKey, result, 60);

		return result;
	}

	async getOneDeep(id: string) {
		const cacheKey = `plan:${id}`;

		// Try cache first
		const cachedResult = await this.redisService.get<any>(cacheKey);
		if (cachedResult) {
			return cachedResult;
		}

		const plan = await this.planRepo.findOne({
			where: { id },
			relations: ['days', 'days.items', 'days.items.exercise'],
		});
		if (!plan) throw new NotFoundException('Plan not found');

		const result = this.planToFrontendShape(plan);

		// Cache for 5 minutes
		await this.redisService.set(cacheKey, result, 300);

		return result;
	}

	async updatePlanAndContent(id: string, dto: any, lang: any, actor: { id: string; role: UserRole }) {
		const toItems = (arr: any[], block: PlanBlock) =>
			(Array.isArray(arr) ? arr : []).map((e, idx) => ({
				e,
				idx,
				block,
			}));

		return await this.dataSource.transaction(async manager => {
			const plan = await manager.findOne(ExercisePlan, {
				where: { id },
				relations: ['days', 'days.items', 'days.items.exercise'],
			});
			const isArabic = String(lang).toLowerCase().startsWith('ar');

			if (!plan) {
				throw new NotFoundException(isArabic ? 'الخطة غير موجودة' : 'Plan not found');
			}

			// this.assertCanAccessPlan(plan, actor, 'edit');

			if (dto.name !== undefined) plan.name = dto.name;
			if (dto.isActive !== undefined) plan.isActive = !!dto.isActive;

			if (dto.notes !== undefined) {
				plan.notes = Array.isArray(dto.notes) ? dto.notes.filter(Boolean) : [];
			}
			if (dto.warmup !== undefined) plan.warmup = dto.warmup ?? null;
			if (dto.cardio !== undefined) plan.cardio = dto.cardio ?? null;

			await manager.save(ExercisePlan, plan);

			if (dto.program?.days) {
				const incomingDays = toArray(dto.program.days);

				// validate duplicates
				const seen = new Set<string>();
				for (const d of incomingDays) {
					const k = String(this.normDay(d.dayOfWeek ?? d.id));
					if (seen.has(k)) {
						throw new BadRequestException(isArabic ? `يوجد تكرار في اليوم: ${k}` : `Duplicate day: ${k}`);
					}
					seen.add(k);
				}

				// map existing days
				const existingDays = await manager.find(ExercisePlanDay, { where: { plan: { id } }, relations: ['items'] });
				const byDay = new Map(existingDays.map(d => [d.day, d]));

				// upsert days
				for (const d of incomingDays) {
					const dayKey = this.normDay(d.dayOfWeek ?? d.id);
					const cur = byDay.get(dayKey);

					const merged = [
						...toItems(d.warmupExercises, PlanBlock.WARMUP),
						...toItems(d.exercises, PlanBlock.MAIN),
						...toItems(d.cardioExercises, PlanBlock.CARDIO),
					];

					if (cur) {
						cur.name = d.nameOfWeek || d.name || (cur.name ?? String(dayKey));
						await manager.save(ExercisePlanDay, cur);

						// replace items
						await manager.delete(ExercisePlanDayExercise, { day: { id: cur.id } as any });

						let ord = 0;
						const rows: ExercisePlanDayExercise[] = [];

						for (const { e, idx, block } of merged) {
							const exId = String(e?.exerciseId || e?.id || e);
							if (!exId) continue;

							const ex = await manager.findOne(Exercise, { where: { id: exId } });
							if (!ex) {
								throw new BadRequestException(isArabic ? `التمرين غير موجود: ${exId}` : `Exercise not found: ${exId}`);
							}

							rows.push(
								manager.create(ExercisePlanDayExercise, {
									day: cur,
									exercise: ex,
									block, // ✅ NEW
									orderIndex: (e?.orderIndex ?? e?.order ?? idx ?? ord) as number,

									// ✅ overrides
									targetSets: e?.targetSets ?? null,
									targetReps: e?.targetReps ?? null,
									tempo: e?.tempo ?? null,
									restSeconds: e?.restSeconds ?? null,

									durationSeconds: e?.durationSeconds ?? null,
									note: e?.note ?? null,
								}),
							);

							ord++;
						}

						if (rows.length) await manager.save(ExercisePlanDayExercise, rows);
						byDay.delete(dayKey);
					} else {
						const newDay = await manager.save(
							ExercisePlanDay,
							manager.create(ExercisePlanDay, {
								plan,
								name: d.nameOfWeek || d.name || String(dayKey),
								day: dayKey,
							}),
						);

						let ord = 0;
						const rows: ExercisePlanDayExercise[] = [];

						for (const { e, idx, block } of merged) {
							const exId = String(e?.exerciseId || e?.id || e);
							if (!exId) continue;

							const ex = await manager.findOne(Exercise, { where: { id: exId } });
							if (!ex) {
								throw new BadRequestException(isArabic ? `التمرين غير موجود: ${exId}` : `Exercise not found: ${exId}`);
							}

							rows.push(
								manager.create(ExercisePlanDayExercise, {
									day: newDay,
									exercise: ex,
									block, // ✅ NEW
									orderIndex: (e?.orderIndex ?? e?.order ?? idx ?? ord) as number,

									// ✅ overrides
									targetSets: e?.targetSets ?? null,
									targetReps: e?.targetReps ?? null,
									tempo: e?.tempo ?? null,
									restSeconds: e?.restSeconds ?? null,

									durationSeconds: e?.durationSeconds ?? null,
									note: e?.note ?? null,
								}),
							);

							ord++;
						}

						if (rows.length) await manager.save(ExercisePlanDayExercise, rows);
					}
				}

				// removed days
				for (const leftover of byDay.values()) {
					await manager.delete(ExercisePlanDayExercise, { day: { id: leftover.id } as any });
					await manager.remove(ExercisePlanDay, leftover);
				}
			}

			const full = await manager.findOne(ExercisePlan, {
				where: { id: plan.id },
				relations: ['days', 'days.items', 'days.items.exercise'],
			});

			await this.invalidatePlanCaches(id, actor.id);

			return this.planToFrontendShape(full as any);
		});
	}


	async remove(id: string, actor: { id: string; role: UserRole }) {
		const plan = await this.planRepo.findOne({ where: { id } });
		if (!plan) throw new NotFoundException('Plan not found');

		// this.assertCanAccessPlan(plan, actor, 'delete');

		await this.planRepo.remove(plan);

		// Invalidate caches after deletion
		await this.invalidatePlanCaches(id, actor.id);

		return { message: 'Plan deleted' };
	}

	async bulkAssign(
		planId: string,
		dto: {
			athleteIds: string[];
			startDate?: string;
			endDate?: string;
			isActive?: boolean;
			confirm?: 'yes' | 'no';
			removeOthers?: boolean;
		},
		actor: { id: string; role: UserRole },
	) {
		if (!Array.isArray(dto.athleteIds) || dto.athleteIds.length === 0) {
			throw new BadRequestException('athleteIds[] required');
		}

		const plan = await this.planRepo.findOne({ where: { id: planId } });
		if (!plan) throw new NotFoundException('Plan not found');

		const uniqueIds = [...new Set(dto.athleteIds)];

		// (rest of your logic is unchanged)
		const now = new Date();
		const startOk = !dto.startDate || new Date(dto.startDate) <= now;
		const endOk = !dto.endDate || new Date(dto.endDate) >= now;
		const shouldPointUserNow = dto.isActive !== false && startOk && endOk;
		const keepOwnVersion = new Set<string>();

		await this.dataSource.transaction(async manager => {
			const users = await manager.find(User, { where: { id: In(uniqueIds) } });
			if (users.length !== uniqueIds.length) {
				const got = new Set(users.map(u => u.id));
				const missing = uniqueIds.filter(id => !got.has(id));
				throw new NotFoundException(`Athlete(s) not found: ${missing.join(', ')}`);
			}

			// People already on their own version of this plan keep it; "Back to original" resets them.
			const activeIds = users.map(u => u.activeExercisePlanId).filter(Boolean) as string[];
			const ownVersions = activeIds.length
				? await manager.find(ExercisePlan, { where: { id: In(activeIds), sourcePlanId: planId }, select: ['id', 'ownerUserId'] })
				: [];
			for (const v of ownVersions) if (v.ownerUserId) keepOwnVersion.add(v.ownerUserId);

			for (const u of users) {
				if (keepOwnVersion.has(u.id)) continue;
				await manager.update(User, { id: u.id }, { activeExercisePlanId: shouldPointUserNow ? planId : null });

				// Invalidate active plan cache for each user
				await this.redisService.del(`active_plan:${u.id}`);
			}
		});

		// Their own edited copies of the previous plan are replaced by the coach's new plan.
		const replacedIds = uniqueIds.filter(id => !keepOwnVersion.has(id));
		const staleCopies = replacedIds.length ? await this.planRepo.find({ where: { ownerUserId: In(replacedIds) }, select: ['id'] }) : [];
		for (const copy of staleCopies) {
			if (copy.id !== planId) await this.dataSource.transaction(manager => this.deletePlanDeep(manager, copy.id));
		}

		// Invalidate plan caches
		await this.invalidatePlanCaches(planId, actor.id);

		return this.listAssignees(planId);
	}

	async listAssignees(planId: string) {
		// no join-table: just return users pointing to this plan
		// IMPORTANT: never return full user entity (contains sensitive fields like password)
		const rows = await this.userRepo
			.createQueryBuilder('u')
			.select([
				'u.id AS id',
				'u.name AS name',
				'u.email AS email',
				'u.status AS status',
				'u.subscriptionEnd AS "subscriptionEnd"',
				'u.subscriptionStart AS "subscriptionStart"',
			])
			.addSelect('cp.id', 'ownPlanId')
			.leftJoin('exercise_plans', 'cp', 'cp.id = u."activeExercisePlanId" AND cp."ownerUserId" = u.id')
			.where('(u."activeExercisePlanId" = :planId OR cp."sourcePlanId" = :planId)', { planId })
			.orderBy('u.created_at', 'DESC')
			.getRawMany<{
				ownPlanId: string | null;
				id: string;
				name: string;
				email: string;
				status: string;
				subscriptionEnd: string | null;
				subscriptionStart: string | null;
			}>();

		const now = new Date();
		return rows.map(r => {
			const end = r.subscriptionEnd ? new Date(r.subscriptionEnd) : null;
			const subscriptionActive = !end || end >= now;
			return {
				id: r.id,
				name: r.name,
				email: r.email,
				status: r.status,
				subscriptionEnd: r.subscriptionEnd,
				subscriptionStart: r.subscriptionStart,
				subscriptionActive,
				// true when this person has their own version (edited by them or for them)
				hasOwnVersion: Boolean(r.ownPlanId),
			};
		});
	}

	/* ---------- My Workouts: the client's own copy of their plan ---------- */

	/** Staff edit their own workout by default; clients need the coach's "canEditWorkout". */
	private canEditOwnPlan(user: User) {
		return Boolean(user.canEditWorkout) || [UserRole.ADMIN, UserRole.SUPER_ADMIN, UserRole.COACH].includes(user.role);
	}

	private async deletePlanDeep(manager: EntityManager, planId: string) {
		const days = await manager.find(ExercisePlanDay, { where: { plan: { id: planId } }, select: ['id'] });
		const dayIds = days.map(d => d.id);
		if (dayIds.length) {
			await manager.delete(ExercisePlanDayExercise, { day: { id: In(dayIds) } as any });
			await manager.delete(ExercisePlanDay, { id: In(dayIds) });
		}
		await manager.delete(ExercisePlan, { id: planId });
	}

	async getMyPlan(userId: string) {
		const user = await this.userRepo.findOne({ where: { id: userId } });
		if (!user) throw new NotFoundException('User not found');
		const plan = user.activeExercisePlanId
			? await this.planRepo.findOne({
				where: { id: user.activeExercisePlanId },
				relations: ['days', 'days.items', 'days.items.exercise'],
			})
			: null;
		const isPersonal = Boolean(plan && plan.ownerUserId === userId);
		return {
			canEdit: Boolean(this.canEditOwnPlan(user) && plan),
			isPersonal,
			canReset: Boolean(isPersonal && plan?.sourcePlanId),
			plan: plan ? this.planToFrontendShape(plan) : null,
		};
	}

	/**
	 * Saves the client's edits. The coach's plan is never changed: the first save makes a copy
	 * that only this client uses (ownerUserId), later saves update that copy.
	 */
	async saveMyPlan(userId: string, dto: any, lang: any) {
		const isArabic = String(lang).toLowerCase().startsWith('ar');
		const user = await this.userRepo.findOne({ where: { id: userId } });
		if (!user) throw new NotFoundException('User not found');
		if (!this.canEditOwnPlan(user)) {
			throw new ForbiddenException(isArabic ? 'المدرب ما سمحلكش تعدّل خطتك' : 'Your coach has not allowed you to edit your plan');
		}
		const days = toArray(dto?.program?.days);
		// The plan can never be emptied: at least one day, and every day keeps an exercise.
		if (!days.length) {
			throw new BadRequestException(isArabic ? 'لازم يفضل يوم واحد على الأقل في الخطة' : 'Keep at least one day in your plan');
		}
		for (const d of days) {
			const count = toArray(d?.warmupExercises).length + toArray(d?.exercises).length + toArray(d?.cardioExercises).length;
			if (!count) {
				throw new BadRequestException(isArabic ? 'كل يوم لازم يكون فيه تمرين واحد على الأقل' : 'Every day needs at least one exercise');
			}
		}
		if (!user.activeExercisePlanId) {
			throw new BadRequestException(isArabic ? 'مفيش خطة متعيّنة ليك' : 'You have no plan assigned');
		}
		const current = await this.planRepo.findOne({ where: { id: user.activeExercisePlanId } });
		if (!current) throw new NotFoundException(isArabic ? 'الخطة غير موجودة' : 'Plan not found');

		const actor = { id: userId, role: user.role };
		const program = { days };
		if (current.ownerUserId === userId) {
			await this.updatePlanAndContent(current.id, { program }, lang, actor);
		} else {
			const copy = await this.createPlanWithContent(
				{
					name: current.name,
					isActive: true,
					notes: current.notes,
					warmup: current.warmup,
					cardio: current.cardio,
					userId: current.adminId ?? null,
					program,
				},
				lang,
				actor,
				{ ownerUserId: userId, sourcePlanId: current.id },
			);
			await this.userRepo.update({ id: userId }, { activeExercisePlanId: copy.id });
		}
		await this.redisService.del(`active_plan:${userId}`);
		return this.getMyPlan(userId);
	}

	/** Drops the client's copy and puts them back on the coach's original plan. */
	async resetMyPlan(userId: string, lang: any) {
		const isArabic = String(lang).toLowerCase().startsWith('ar');
		const user = await this.userRepo.findOne({ where: { id: userId } });
		if (!user) throw new NotFoundException('User not found');
		const current = user.activeExercisePlanId ? await this.planRepo.findOne({ where: { id: user.activeExercisePlanId } }) : null;
		if (!current || current.ownerUserId !== userId || !current.sourcePlanId) {
			throw new BadRequestException(isArabic ? 'خطتك زي ما المدرب عملها، مفيش تعديلات ترجع عنها' : 'Your plan has no changes to undo');
		}
		const source = await this.planRepo.findOne({ where: { id: current.sourcePlanId } });
		if (!source) {
			throw new NotFoundException(isArabic ? 'الخطة الأصلية اتمسحت، كلّم المدرب' : 'The original plan no longer exists, ask your coach');
		}
		await this.dataSource.transaction(async manager => {
			await manager.update(User, { id: userId }, { activeExercisePlanId: source.id });
			await this.deletePlanDeep(manager, current.id);
		});
		await this.redisService.del(`active_plan:${userId}`);
		return this.getMyPlan(userId);
	}

	/* ---------- Coach: one person's own version of a shared plan ---------- */

	/** Super admin: anyone. Admin: their gym's people. Coach: their own clients. */
	private assertCanManagePerson(person: User, actor: { id: string; role: UserRole }, isArabic: boolean) {
		if (actor.role === UserRole.SUPER_ADMIN) return;
		if (actor.role === UserRole.ADMIN && (person.adminId === actor.id || person.coachId === actor.id)) return;
		if (actor.role === UserRole.COACH && person.coachId === actor.id) return;
		throw new ForbiddenException(isArabic ? 'مش مسموحلك تعدّل خطة الشخص ده' : 'You cannot edit this person\'s plan');
	}

	/** The person's plan as it stands for planId: their own version if they have one, else the shared plan. */
	private async personPlanFor(planId: string, userId: string, actor: { id: string; role: UserRole }, lang: any) {
		const isArabic = String(lang).toLowerCase().startsWith('ar');
		const person = await this.userRepo.findOne({ where: { id: userId } });
		if (!person) throw new NotFoundException(isArabic ? 'المستخدم غير موجود' : 'User not found');
		this.assertCanManagePerson(person, actor, isArabic);
		const current = person.activeExercisePlanId ? await this.planRepo.findOne({ where: { id: person.activeExercisePlanId } }) : null;
		const isOwnVersion = Boolean(current && current.ownerUserId === person.id && current.sourcePlanId === planId);
		if (!current || (current.id !== planId && !isOwnVersion)) {
			throw new BadRequestException(isArabic ? 'الخطة دي مش متعيّنة للشخص ده' : 'This plan is not assigned to this person');
		}
		return { person, current, isOwnVersion, isArabic };
	}

	private async personPlanResponse(planId: string, personId: string, actor: { id: string; role: UserRole }, lang: any) {
		const { person, current, isOwnVersion } = await this.personPlanFor(planId, personId, actor, lang);
		const full = await this.planRepo.findOne({ where: { id: current.id }, relations: ['days', 'days.items', 'days.items.exercise'] });
		return {
			person: { id: person.id, name: person.name, email: person.email },
			sourcePlanId: planId,
			hasOwnVersion: isOwnVersion,
			plan: this.planToFrontendShape(full as ExercisePlan),
		};
	}

	getPersonPlan(planId: string, personId: string, actor: { id: string; role: UserRole }, lang: any) {
		return this.personPlanResponse(planId, personId, actor, lang);
	}

	/**
	 * Saves the coach's changes for one person only. The shared plan and everyone else on it are
	 * untouched: the first save makes this person's own version, later saves update it.
	 */
	async savePersonPlan(planId: string, personId: string, dto: any, actor: { id: string; role: UserRole }, lang: any) {
		const { person, current, isOwnVersion, isArabic } = await this.personPlanFor(planId, personId, actor, lang);
		const days = toArray(dto?.program?.days);
		if (!days.length) {
			throw new BadRequestException(isArabic ? 'لازم يفضل يوم واحد على الأقل في الخطة' : 'Keep at least one day in the plan');
		}
		const input = {
			name: dto?.name || current.name,
			notes: dto?.notes !== undefined ? dto.notes : current.notes,
			warmup: dto?.warmup !== undefined ? dto.warmup : current.warmup,
			cardio: dto?.cardio !== undefined ? dto.cardio : current.cardio,
			program: { days },
		};
		if (isOwnVersion) {
			await this.updatePlanAndContent(current.id, input, lang, actor);
		} else {
			const copy = await this.createPlanWithContent(
				{ ...input, isActive: true, userId: current.adminId ?? null },
				lang,
				actor,
				{ ownerUserId: person.id, sourcePlanId: planId },
			);
			await this.userRepo.update({ id: person.id }, { activeExercisePlanId: copy.id });
		}
		await this.redisService.del(`active_plan:${person.id}`);
		await this.invalidatePlanCaches(planId, actor.id);
		return this.personPlanResponse(planId, personId, actor, lang);
	}

	/** Puts the person back on the shared plan and drops their own version. */
	async resetPersonPlan(planId: string, personId: string, actor: { id: string; role: UserRole }, lang: any) {
		const { person, current, isOwnVersion } = await this.personPlanFor(planId, personId, actor, lang);
		if (isOwnVersion) {
			await this.dataSource.transaction(async manager => {
				await manager.update(User, { id: person.id }, { activeExercisePlanId: planId });
				await this.deletePlanDeep(manager, current.id);
			});
			await this.redisService.del(`active_plan:${person.id}`);
			await this.invalidatePlanCaches(planId, actor.id);
		}
		return this.personPlanResponse(planId, personId, actor, lang);
	}

	/* ---------- Cache Invalidation Methods ---------- */
	private async invalidatePlansCache(actorId: string) {
		const pattern = `plans:list:${actorId}:*`;
		await this.redisService.deletePattern(pattern);
	}

	private async invalidatePlanCaches(planId: string, actorId: string) {
		// Invalidate specific plan cache
		await this.redisService.del(`plan:${planId}`);

		// Invalidate plans list cache for this actor
		await this.invalidatePlansCache(actorId);

		// Invalidate any active plan caches that might reference this plan
		const pattern = `active_plan:*`;
		await this.redisService.deletePattern(pattern);
	}

	/* ---------- FE shape ---------- */
	planToFrontendShape(plan: ExercisePlan) {
		const daysRaw = Array.isArray((plan as any)?.days) ? (plan as any).days : [];

		const days = daysRaw
			.map((d: any & { items?: ExercisePlanDayExercise[] }) => {
				const dayOfWeek = String(d.day).toLowerCase();
				const items = Array.isArray(d.items)
					? d.items.slice().sort((a, b) => (a.orderIndex ?? 0) - (b.orderIndex ?? 0))
					: [];

				const mapItem = (e: any) => {
					const x = e.exercise;
					return {
						id: x.id,
						name: x.name,

						// override first, fallback to exercise defaults
						targetSets: e.targetSets ?? x.targetSets,
						targetReps: e.targetReps ?? x.targetReps,
						tempo: e.tempo ?? x.tempo,
						restSeconds: e.restSeconds ?? x.rest ?? null,
						rest: e.restSeconds ?? x.rest ?? null,

						img: x.img ?? null,
						video: x.video ?? null,

						orderIndex: e.orderIndex ?? 0,
						durationSeconds: e.durationSeconds ?? null,
						note: e.note ?? null,
					};
				};

				const warmupExercises = items
					.filter(i => i.block === PlanBlock.WARMUP)
					.map(mapItem)
					.sort((a, b) => (a.orderIndex ?? 0) - (b.orderIndex ?? 0));

				const exercises = items
					.filter(i => (i.block ?? PlanBlock.MAIN) === PlanBlock.MAIN)
					.map(mapItem)
					.sort((a, b) => (a.orderIndex ?? 0) - (b.orderIndex ?? 0));

				const cardioExercises = items
					.filter(i => i.block === PlanBlock.CARDIO)
					.map(mapItem)
					.sort((a, b) => (a.orderIndex ?? 0) - (b.orderIndex ?? 0));

				return {
					id: dayOfWeek,
					dayOfWeek,
					name: d.name ?? dayOfWeek,
					warmupExercises,
					exercises,
					cardioExercises,
				};
			})
			.sort((a: any, b: any) => this.weekIndex(a.dayOfWeek) - this.weekIndex(b.dayOfWeek));

		return {
			id: (plan as any).id,
			created_at: (plan as any).created_at ?? null,
			updated_at: (plan as any).updated_at ?? null,
			deleted_at: (plan as any).deleted_at ?? null,
			name: plan.name,
			isActive: !!plan.isActive,
			adminId: plan?.adminId,
			isPersonal: Boolean((plan as any)?.ownerUserId),
			sourcePlanId: (plan as any)?.sourcePlanId ?? null,

			notes: Array.isArray((plan as any).notes) ? (plan as any).notes : [],
			warmup: (plan as any).warmup ?? null,
			cardio: (plan as any).cardio ?? null,

			program: { days },
		};
	}


	async listPlansWithStats(q: ListPlansWithStatsQuery, actor: { id: string; role: UserRole }) {
		const search = (q.search || '').trim();

		const cacheKey = ['plans:stats', actor.id, actor.role, search || '_'].join(':');

		// Try cache first
		const cachedResult = await this.redisService.get<{
			plans: {
				total: number;
				totalPlansPersonal: number;
			};
		}>(cacheKey);

		if (cachedResult) {
			return cachedResult;
		}

		// قاعدة الاستعلام الأساسية
		const qb = this.scopedPlanQB(actor);

		if (search) {
			qb.andWhere('p.name ILIKE :search', { search: `%${search}%` });
		}

		// احسب إجمالي الخطط العامة (adminId = null)
		const publicPlansQb = qb.clone().andWhere('p.adminId IS NULL').select('COUNT(DISTINCT p.id)', 'publicPlansTotal');

		// احسب إجمالي الخطط الشخصية (adminId = actor.id)
		const personalPlansQb = qb.clone().andWhere('p.adminId = :adminId', { adminId: actor.id }).select('COUNT(DISTINCT p.id)', 'personalPlansTotal');

		const [publicAgg, personalAgg] = await Promise.all([publicPlansQb.getRawOne<{ publicPlansTotal: string }>(), personalPlansQb.getRawOne<{ personalPlansTotal: string }>()]);

		const result = {
			plans: {
				total: Number(publicAgg?.publicPlansTotal || 0),
				totalPlansPersonal: Number(personalAgg?.personalPlansTotal || 0),
			},
		};

		// Cache for 2 minutes
		await this.redisService.set(cacheKey, result, 120);

		return result;
	}
}

type ListPlansWithStatsQuery = {
	page: number;
	limit: number;
	search?: string;
	sortBy?: 'name' | 'isActive' | 'created_at';
	sortOrder?: 'ASC' | 'DESC';
};

