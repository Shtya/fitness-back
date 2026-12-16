import { Injectable, NotFoundException, BadRequestException, ForbiddenException, Logger, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In, Between, Like, DataSource, IsNull } from 'typeorm';

import {
  MealPlan,
  MealPlanDay,
  MealPlanFood,
  MealPlanAssignment,
  Meal,
  MealItem,
  Supplement,
  MealLog,
  MealLogItem,
  ExtraFood,
  SupplementLog,
  FoodSuggestion,
  NutritionStats as NutritionStatsEntity,
  DayOfWeek,
} from '../../entities/meal_plans.entity';
import { Recipe } from '../../entities/recipes.entity';

import {
  User,
  UserRole,
  Notification as NotificationEntity,
  NotificationAudience,
  NotificationType,
} from '../../entities/global.entity';

import { CreateMealPlanDto } from './dto/create-meal-plan.dto';
import { LogMealDto } from './dto/log-meal.dto';
import { CreateSuggestionDto } from './dto/suggestion.dto';
import { UpdateMealPlanDto } from './dto/update-meal-plan.dto';
import { MealPlanListResponse, ProgressData } from './interfaces/nutrition.interface';
import { GymSettings } from '../../entities/settings.entity';
import { parsePagination } from 'common/pagination';
import { Food } from '../../entities/foods.entity';
import { FoodsService } from '../foods/foods.service';
import { normalizeItemUnit, nutritionFor } from '../foods/food-nutrition';
import { dayBounds, dayIn, isYmd, validTimezone } from 'common/zoned-day';

type FoodsById = Map<string, Food>;

/** Calories + macro snapshot for a plan item linked to a catalog food. */
function linkedNutrition(foods: FoodsById, type: unknown, sourceId: string | null, quantity: number | null, unit: string) {
  if (type === 'recipe' || !sourceId) return null;
  const food = foods.get(sourceId);
  if (!food) return null;
  const n = nutritionFor(food, quantity, unit);
  if (!n) return null;
  const { kcal, ...nutrition } = n;
  return { kcal, nutrition };
}

/** ---------- i18n helpers ---------- */
type Lang = 'ar' | 'en';
const t = (lang: Lang | undefined, key: string) => {
  const L = lang === 'ar' ? 'ar' : 'en';
  const M: Record<string, { ar: string; en: string }> = {
    plan_not_found: { en: 'Meal plan not found', ar: 'لم يتم العثور على خطة الوجبات' },
    user_not_found: { en: 'User not found', ar: 'المستخدم غير موجود' },
    forbidden_view: { en: 'You are not allowed to view this meal plan', ar: 'غير مسموح لك بعرض هذه الخطة' },
    forbidden_edit_others: { en: 'You can only modify or delete your own plans', ar: 'يمكنك تعديل أو حذف خططك فقط' },
    invalid_date: { en: 'Invalid date. Use ISO date or YYYY-MM-DD.', ar: 'تاريخ غير صالح. الرجاء استخدام صيغة ISO أو YYYY-MM-DD.' },
  };
  return (M[key] || { ar: key, en: key })[L];
};

@Injectable()
export class NutritionService implements OnModuleInit {
  private readonly logger = new Logger('NutritionService');

  constructor(
    @InjectRepository(MealPlan) private mealPlanRepo: Repository<MealPlan>,
    @InjectRepository(MealPlanDay) private mealPlanDayRepo: Repository<MealPlanDay>,
    @InjectRepository(MealPlanFood) private mealPlanFoodRepo: Repository<MealPlanFood>,
    @InjectRepository(MealPlanAssignment) private assignmentRepo: Repository<MealPlanAssignment>,
    @InjectRepository(User) private userRepo: Repository<User>,
    @InjectRepository(Meal) private mealRepo: Repository<Meal>,
    @InjectRepository(MealItem) private mealItemRepo: Repository<MealItem>,
    @InjectRepository(Supplement) private supplementRepo: Repository<Supplement>,
    @InjectRepository(MealLog) private mealLogRepo: Repository<MealLog>,
    @InjectRepository(MealLogItem) private mealLogItemRepo: Repository<MealLogItem>,
    @InjectRepository(ExtraFood) private extraFoodRepo: Repository<ExtraFood>,
    @InjectRepository(SupplementLog) private supplementLogRepo: Repository<SupplementLog>,
    @InjectRepository(FoodSuggestion) private suggestionRepo: Repository<FoodSuggestion>,
    @InjectRepository(NutritionStatsEntity) private statsRepo: Repository<NutritionStatsEntity>,
    @InjectRepository(NotificationEntity) private notificationRepo: Repository<NotificationEntity>,
    @InjectRepository(Recipe) private recipeRepo: Repository<Recipe>,
    private readonly dataSource: DataSource,
    private readonly foodsService: FoodsService,
  ) {}

  /** Production runs with synchronize off: add the per-person columns at boot (additive, nullable). */
  async onModuleInit() {
    try {
      for (const statement of PERSONAL_MEAL_PLAN_SCHEMA_STATEMENTS) await this.dataSource.query(statement);
    } catch (error) {
      this.logger.error(`Per-person meal plan columns could not be added: ${(error as Error)?.message || error}`);
    }
    try {
      for (const statement of MEAL_LOG_DAY_STATEMENTS) await this.dataSource.query(statement);
    } catch (error) {
      this.logger.error(`Meal log days could not be filled: ${(error as Error)?.message || error}`);
    }
  }

  /** Catalog foods referenced anywhere in a create/update payload. */
  private async loadPlanFoods(dto: CreateMealPlanDto | UpdateMealPlanDto, user: any): Promise<FoodsById> {
    const ids: string[] = [];
    const collect = (meals: any[] = []) => {
      for (const m of meals || []) {
        for (const it of m?.items || []) {
          if (it?.type !== 'recipe' && (it?.sourceId || it?.id)) ids.push(String(it.sourceId || it.id));
          for (const a of it?.alternatives || []) {
            if (a?.type !== 'recipe' && (a?.sourceId || a?.id)) ids.push(String(a.sourceId || a.id));
          }
        }
      }
    };
    collect((dto as any)?.baseMeals);
    for (const override of Object.values((dto as any)?.dayOverrides || {})) collect((override as any)?.meals);
    if (!ids.length || !user) return new Map();
    return this.foodsService.findForNutrition(ids, user);
  }

  /** ===================== helpers ===================== */
  private capitalizeDay(day: string): string {
    return day.charAt(0).toUpperCase() + day.slice(1);
  }

  private dayOrder(d: DayOfWeek): number {
    const order: DayOfWeek[] = [
      DayOfWeek.SATURDAY,
      DayOfWeek.SUNDAY,
      DayOfWeek.MONDAY,
      DayOfWeek.TUESDAY,
      DayOfWeek.WEDNESDAY,
      DayOfWeek.THURSDAY,
      DayOfWeek.FRIDAY,
    ];
    return order.indexOf(d);
  }

  private normalizeMealsPayload(meals: any[] = [], foods: FoodsById = new Map()) {
    // sanitize + ensure stable order by array index
    return (meals || []).map((m, mi) => ({
      title: String(m?.title || `Meal ${mi + 1}`).trim(),
      time: m?.time ? String(m.time) : null,
      items: (m?.items || []).map((it, ii) => {
        const alt = it?.alternative;
        const alternativesArray = Array.isArray(it?.alternatives) ? it.alternatives : [];
        const normalizedAlternatives = alternativesArray
          .filter((a: any) => String(a?.name || '').trim())
          .map((a: any) => {
            const quantity = a?.quantity === '' || a?.quantity == null ? null : Number(a.quantity);
            const unit = normalizeItemUnit(a?.unit);
            const type = a?.type === 'recipe' ? 'recipe' : 'food';
            const id = a?.sourceId ? String(a.sourceId) : a?.id ? String(a.id) : null;
            const linked = linkedNutrition(foods, type, id, quantity, unit);
            return {
              name: String(a.name || '').trim(),
              quantity,
              unit,
              calories: linked ? linked.kcal : a?.calories === '' || a?.calories == null ? null : Number(a.calories),
              type,
              id,
              nutrition: linked?.nutrition ?? null,
            };
          });
        const hasAlt = alt && String(alt?.name || '').trim();
        const legacyAlt = hasAlt
          ? {
              name: String(alt.name).trim(),
              quantity: alt.quantity !== '' && alt.quantity != null ? Number(alt.quantity) : null,
              unit: normalizeItemUnit(alt.unit),
              calories: Number(alt.calories ?? 0),
            }
          : normalizedAlternatives[0] || null;
        const itemType = it?.type === 'recipe' ? 'recipe' : 'food';
        const sourceId = it?.sourceId ? String(it.sourceId) : it?.id ? String(it.id) : null;
        const quantity = it?.quantity === '' || it?.quantity == null ? null : Number(it.quantity);
        const unit = normalizeItemUnit(it?.unit);
        const linked = linkedNutrition(foods, itemType, sourceId, quantity, unit);
        return {
          name: String(it?.name || '').trim(),
          itemType,
          sourceId,
          quantity,
          unit,
          calories: linked ? linked.kcal : Number(it?.calories ?? 0),
          nutrition: linked?.nutrition ?? null,
          orderIndex: ii,
          alternativeName: legacyAlt?.name ?? null,
          alternativeQuantity: legacyAlt?.quantity ?? null,
          alternativeUnit: legacyAlt?.unit ?? null,
          alternativeCalories: legacyAlt?.calories ?? null,
          alternatives: normalizedAlternatives,
        };
      }),
      supplements: (m?.supplements || []).map((s, si) => ({
        name: String(s?.name || '').trim(),
        time: s?.time ? String(s.time) : null,
        timing: s?.timing ? String(s.timing) : null,
        bestWith: s?.bestWith ? String(s.bestWith) : null,
        orderIndex: si,
      })),
      orderIndex: mi,
    }));
  }

  private getDayMealsFromDto(dto: CreateMealPlanDto | UpdateMealPlanDto, day: DayOfWeek) {
    const override = (dto as any)?.dayOverrides?.[day];
    const mealsToUse = override?.meals?.length ? override.meals : (dto as any).baseMeals;
    const daySupps = override?.supplements || [];
    return { mealsToUse, daySupps };
  }

  private async fetchPlanDetailsOrdered(planId: string) {
    // ✅ ORDERED query (fixes: items order messed up)
    return this.mealPlanRepo
      .createQueryBuilder('plan')
      .leftJoinAndSelect('plan.days', 'day')
      .leftJoinAndSelect('day.meals', 'meal')
      .leftJoinAndSelect('meal.items', 'item')
      .leftJoinAndSelect('meal.supplements', 'mealSupp')
      .leftJoinAndSelect('day.supplements', 'daySupp')
      .where('plan.id = :id', { id: planId })
      .andWhere('plan.deleted_at IS NULL')
      // order
      .orderBy(
        `
        CASE day.day
          WHEN 'saturday' THEN 0
          WHEN 'sunday' THEN 1
          WHEN 'monday' THEN 2
          WHEN 'tuesday' THEN 3
          WHEN 'wednesday' THEN 4
          WHEN 'thursday' THEN 5
          WHEN 'friday' THEN 6
          ELSE 99
        END
      `,
        'ASC',
      )
      .addOrderBy('meal.orderIndex', 'ASC')
      .addOrderBy('item.orderIndex', 'ASC')
      .addOrderBy('mealSupp.orderIndex', 'ASC')
      .addOrderBy('daySupp.orderIndex', 'ASC')
      .getOne();
  }

  private async hydratePlanRecipeItems(plan: MealPlan | null) {
    if (!plan?.days?.length) return plan;

    const recipeIds = new Set<string>();
    for (const d of plan.days || []) {
      for (const m of d.meals || []) {
        for (const i of m.items || []) {
          if ((i as any)?.itemType === 'recipe' && (i as any)?.sourceId) recipeIds.add(String((i as any).sourceId));
        }
      }
    }

    if (!recipeIds.size) return plan;

    const recipes = await this.recipeRepo.find({
      where: { id: In(Array.from(recipeIds)) },
      relations: { ingredients: true, steps: true, tips: true },
    });
    const map = new Map(recipes.map(r => [r.id, r]));

    for (const d of plan.days || []) {
      for (const m of d.meals || []) {
        for (const i of m.items || []) {
          if ((i as any)?.itemType !== 'recipe' || !(i as any)?.sourceId) continue;
          const recipe = map.get(String((i as any).sourceId));
          if (!recipe) continue;
          (i as any).recipe = {
            id: recipe.id,
            title: recipe.title,
            imageUrl: recipe.imageUrl ?? null,
            videoUrl: recipe.videoUrl ?? null,
            calories: recipe.calories,
            proteinG: Number(recipe.proteinG),
            carbsG: Number(recipe.carbsG),
            fatG: Number(recipe.fatG),
            mealType: recipe.mealType ?? null,
            satiety: recipe.satietyIndex
              ? String(recipe.satietyIndex).replace(/\s+/g, '_').toUpperCase()
              : 'MEDIUM',
            ingredients: (recipe.ingredients || []).map(x => x.text),
            directions: (recipe.steps || []).map(x => x.instruction),
            tips: (recipe.tips || []).map(x => x.text),
          };
        }
      }
    }

    return plan;
  }

  /** ===================== MEAL PLANS ===================== */

  async createMealPlan(
    createDto: CreateMealPlanDto,
    user: any,
    lang?: Lang,
    personal?: { ownerUserId: string; source: MealPlan },
  ): Promise<MealPlan> {
    const adminId = user.role === UserRole.COACH ? user?.adminId : user.id;

    const plan = this.mealPlanRepo.create({
      name: createDto.name,
      desc: createDto.description || null,
      notes: createDto.notes || null,
      customizeDays: !!createDto.customizeDays,
      // a person's own version stays in the same gym as the plan it came from
      adminId: personal ? personal.source.adminId ?? null : adminId,
      coachId: personal ? personal.source.coachId ?? null : user.role === UserRole.COACH ? user.id : null,
      ownerUserId: personal?.ownerUserId ?? null,
      sourcePlanId: personal?.source.id ?? null,
    });
    const foods = await this.loadPlanFoods(createDto, user);

    const planId = await this.dataSource.transaction(async (manager) => {
      const planRepo = manager.getRepository(MealPlan);
      const dayRepo = manager.getRepository(MealPlanDay);
      const mealRepo = manager.getRepository(Meal);
      const itemRepo = manager.getRepository(MealItem);
      const suppRepo = manager.getRepository(Supplement);

      const savedPlan = await planRepo.save(plan);

      // create days
      const dayEntities = Object.values(DayOfWeek).map((day) =>
        dayRepo.create({ mealPlan: savedPlan, day, name: this.capitalizeDay(day) }),
      );
      const savedDays = await dayRepo.save(dayEntities);

      // build meals/supps
      for (const d of savedDays) {
        const { mealsToUse, daySupps } = this.getDayMealsFromDto(createDto, d.day);
        const normalizedMeals = this.normalizeMealsPayload(mealsToUse || [], foods);

        for (const m of normalizedMeals) {
          const meal = await mealRepo.save(
            mealRepo.create({
              day: d,
              title: m.title,
              time: m.time,
              orderIndex: m.orderIndex,
            }),
          );

          if (m.items?.length) {
            const items = m.items.map((it: any) =>
              itemRepo.create({
                meal,
                name: it.name,
                itemType: it.itemType === 'recipe' ? 'recipe' : 'food',
                sourceId: it.sourceId ?? null,
                quantity: it.quantity ?? null,
                unit: normalizeItemUnit(it.unit),
                calories: it.calories,
                nutrition: it.nutrition ?? null,
                orderIndex: it.orderIndex,
                alternativeName: it.alternativeName ?? null,
                alternativeQuantity: it.alternativeQuantity ?? null,
                alternativeUnit: it.alternativeUnit ?? null,
                alternativeCalories: it.alternativeCalories ?? null,
                alternatives: it.alternatives ?? [],
              }),
            );
            await itemRepo.save(items);
          }

          if (m.supplements?.length) {
            const supps = m.supplements.map((s) =>
              suppRepo.create({
                meal,
                day: null,
                name: s.name,
                time: s.time,
                timing: s.timing,
                bestWith: s.bestWith,
                orderIndex: s.orderIndex,
              }),
            );
            await suppRepo.save(supps);
          }
        }

        if (daySupps?.length) {
          const normalizedDaySupps = (daySupps || []).map((s: any, si: number) => ({
            name: String(s?.name || '').trim(),
            time: s?.time ? String(s.time) : null,
            timing: s?.timing ? String(s.timing) : null,
            bestWith: s?.bestWith ? String(s.bestWith) : null,
            orderIndex: si,
          }));

          await suppRepo.save(
            normalizedDaySupps.map((s) =>
              suppRepo.create({
                day: d,
                meal: null,
                name: s.name,
                time: s.time,
                timing: s.timing,
                bestWith: s.bestWith,
                orderIndex: s.orderIndex,
              }),
            ),
          );
        }
      }

      return savedPlan.id;
    });
    return this.loadSavedPlan(planId, lang);
  }

  /** A plan read back once its transaction is committed: read inside it, another connection sees nothing yet. */
  private async loadSavedPlan(id: string, lang?: Lang): Promise<MealPlan> {
    const hydrated = await this.fetchPlanDetailsOrdered(id);
    if (!hydrated) throw new NotFoundException(t(lang, 'plan_not_found'));
    return this.hydratePlanRecipeItems(hydrated as any);
  }

  async findAllMealPlans(
    params: { q?: string; sortBy?: string; sortOrder?: 'ASC' | 'DESC'; limit?: number; page?: number },
    user: { id: string; role: UserRole },
    _lang?: Lang,
  ): Promise<MealPlanListResponse> {
    const { q } = params;
    const { page, limit, skip } = parsePagination(params.page, params.limit, { defaultLimit: 12, maxLimit: 1000 });
    const sortBy = params.sortBy && this.mealPlanRepo.metadata.findColumnWithPropertyName(params.sortBy) ? params.sortBy : 'created_at';
    const sortOrder = String(params.sortOrder || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';

    // ✅ FAST LIST: no relations
    // people's own versions never show as plans of their own
    const where = [
      { adminId: IsNull(), ownerUserId: IsNull(), ...(q ? { name: Like(`%${q}%`) } : {}) },
      { adminId: user.id, ownerUserId: IsNull(), ...(q ? { name: Like(`%${q}%`) } : {}) },
    ];

    const [records, total] = await this.mealPlanRepo.findAndCount({
      where,
      select: ['id', 'name', 'desc', 'notes', 'adminId', 'created_at', 'updated_at', 'customizeDays', 'isActive'],
      order: { [sortBy]: sortOrder as any },
      skip,
      take: limit,
    });

    const ids = records.map(r => r.id);
    const usageRaw = ids.length
      ? await this.userRepo
          .createQueryBuilder('u')
          // people on their own version still count for the plan it came from
          .leftJoin('meal_plans', 'cp', 'cp.id = u."activeMealPlanId" AND cp."ownerUserId" = u.id')
          .select('COALESCE(cp."sourcePlanId", u."activeMealPlanId")', 'planId')
          .addSelect('COUNT(*)', 'cnt')
          .where('u."adminId" = :adminId', { adminId: user.id })
          .andWhere('COALESCE(cp."sourcePlanId", u."activeMealPlanId") IN (:...ids)', { ids })
          .groupBy('COALESCE(cp."sourcePlanId", u."activeMealPlanId")')
          .getRawMany<{ planId: string; cnt: string }>()
      : [];
    const usageMap = new Map(usageRaw.map(r => [String(r.planId), Number(r.cnt || 0)]));
    const mapped = records.map(r => ({ ...r, clientsUsingCount: usageMap.get(String(r.id)) ?? 0 }));

    return { records: mapped, total, page, limit };
  }

  async findMealPlanByIdSecure(id: string, user: { id: string; role: UserRole }, lang?: Lang): Promise<MealPlan> {
    const plan = await this.fetchPlanDetailsOrdered(id);
    if (!plan) throw new NotFoundException(t(lang, 'plan_not_found'));

    // ✅ (اختياري) رجّع الـ auth check
    // const canView = plan.adminId === null || plan.adminId === user.id || user.role === UserRole.SUPER_ADMIN;
    // if (!canView) throw new ForbiddenException(t(lang, 'forbidden_view'));

    return this.hydratePlanRecipeItems(plan as any);
  }

  async updateMealPlan(
    id: string,
    updateDto: UpdateMealPlanDto,
    user: any,
    lang?: Lang,
    opts?: { personVersion?: boolean },
  ): Promise<MealPlan> {
    // A person's own version was already checked against the person; it keeps its gym.
    const existing = await this.mealPlanRepo.findOne({ where: { id } });
    if (!existing) throw new NotFoundException(t(lang, 'plan_not_found'));
    const adminId = opts?.personVersion ? existing.adminId ?? null : user.role === UserRole.COACH ? user?.adminId : user.id;

    // ✅ basic ownership rule (غير super admin)
    if (!opts?.personVersion && existing.adminId && existing.adminId !== adminId && user.role !== UserRole.SUPER_ADMIN) {
      throw new ForbiddenException(t(lang, 'forbidden_edit_others'));
    }
    const foods = await this.loadPlanFoods(updateDto, user);

    await this.dataSource.transaction(async (manager) => {
      const planRepo = manager.getRepository(MealPlan);
      const dayRepo = manager.getRepository(MealPlanDay);
      const mealRepo = manager.getRepository(Meal);
      const itemRepo = manager.getRepository(MealItem);
      const suppRepo = manager.getRepository(Supplement);

      const plan = await planRepo.findOne({ where: { id }, relations: ['days'] });
      if (!plan) throw new NotFoundException(t(lang, 'plan_not_found'));

      // update plan core fields
      if (updateDto.name !== undefined) plan.name = updateDto.name;
      if (updateDto.description !== undefined) plan.desc = updateDto.description || null;
      if (updateDto.notes !== undefined) plan.notes = updateDto.notes || null;
      if (updateDto.customizeDays !== undefined) plan.customizeDays = !!updateDto.customizeDays;

      plan.adminId = adminId;
      await planRepo.save(plan);

      // ✅ if no baseMeals in updateDto => keep structure (only metadata updated)
      if (!updateDto.baseMeals || !Array.isArray(updateDto.baseMeals) || updateDto.baseMeals.length === 0) return;

      // ensure days exist (in case old data missing)
      if (!plan.days || plan.days.length === 0) {
        const newDays = Object.values(DayOfWeek).map((d) => dayRepo.create({ mealPlan: plan, day: d, name: this.capitalizeDay(d) }));
        plan.days = await dayRepo.save(newDays);
      }

      // ✅ rebuild all day structures (delete old then recreate)
      for (const d of plan.days) {
        // delete meals/items/supplements for this day
        const meals = await mealRepo.find({ where: { day: { id: d.id } }, select: ['id'] });
        const mealIds = meals.map((m) => m.id);

        if (mealIds.length) {
          await itemRepo.delete({ meal: { id: In(mealIds) } as any });
          await suppRepo.delete({ meal: { id: In(mealIds) } as any });
          await mealRepo.delete({ id: In(mealIds) } as any);
        }

        // delete day-level supplements
        await suppRepo.delete({ day: { id: d.id } as any });

        const { mealsToUse, daySupps } = this.getDayMealsFromDto(updateDto, d.day);
        const normalizedMeals = this.normalizeMealsPayload(mealsToUse || [], foods);

        for (const m of normalizedMeals) {
          const meal = await mealRepo.save(
            mealRepo.create({
              day: d,
              title: m.title,
              time: m.time,
              orderIndex: m.orderIndex,
            }),
          );

          if (m.items?.length) {
            const items = m.items.map((it: any) =>
              itemRepo.create({
                meal,
                name: it.name,
                itemType: it.itemType === 'recipe' ? 'recipe' : 'food',
                sourceId: it.sourceId ?? null,
                quantity: it.quantity ?? null,
                unit: normalizeItemUnit(it.unit),
                calories: it.calories,
                nutrition: it.nutrition ?? null,
                orderIndex: it.orderIndex,
                alternativeName: it.alternativeName ?? null,
                alternativeQuantity: it.alternativeQuantity ?? null,
                alternativeUnit: it.alternativeUnit ?? null,
                alternativeCalories: it.alternativeCalories ?? null,
                alternatives: it.alternatives ?? [],
              }),
            );
            await itemRepo.save(items);
          }

          if (m.supplements?.length) {
            await suppRepo.save(
              m.supplements.map((s) =>
                suppRepo.create({
                  meal,
                  day: null,
                  name: s.name,
                  time: s.time,
                  timing: s.timing,
                  bestWith: s.bestWith,
                  orderIndex: s.orderIndex,
                }),
              ),
            );
          }
        }

        if (daySupps?.length) {
          await suppRepo.save(
            (daySupps || []).map((s: any, si: number) =>
              suppRepo.create({
                day: d,
                meal: null,
                name: String(s?.name || '').trim(),
                time: s?.time ? String(s.time) : null,
                timing: s?.timing ? String(s.timing) : null,
                bestWith: s?.bestWith ? String(s.bestWith) : null,
                orderIndex: si,
              }),
            ),
          );
        }
      }
    });
    return this.loadSavedPlan(id, lang);
  }

  async deleteMealPlan(id: string, user: { id: string; role: UserRole }, lang?: Lang): Promise<{ success: true }> {
    const plan = await this.mealPlanRepo.findOne({ where: { id } });
    if (!plan) throw new NotFoundException(t(lang, 'plan_not_found'));
    await this.mealPlanRepo.softRemove(plan);
    return { success: true };
  }

  async assignMealPlan(planId: string, userId: string, requester: { id: string; role: UserRole }, lang?: Lang) {
    const plan = await this.findMealPlanByIdSecure(planId, requester, lang);
    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException(t(lang, 'user_not_found'));
    // Already on their own version of this plan: keep it ("Back to original" resets it).
    const current = user.activeMealPlanId ? await this.mealPlanRepo.findOne({ where: { id: user.activeMealPlanId } }) : null;
    if (current && current.ownerUserId === user.id && current.sourcePlanId === planId) return;
    user.activeMealPlan = plan as any;
    await this.userRepo.save(user);
    // Their own version of the previous plan is replaced by the new one.
    const stale = await this.mealPlanRepo.find({ where: { ownerUserId: user.id } });
    const replaced = stale.filter(p => p.id !== planId);
    if (replaced.length) await this.mealPlanRepo.softRemove(replaced);
  }

  async getMealPlanAssignees(planId: string) {
    const rows = await this.userRepo
      .createQueryBuilder('u')
      .select([
        'u.id AS id',
        'u.name AS name',
        'u.email AS email',
        'u.status AS status',
        'u.subscriptionStart AS "subscriptionStart"',
        'u.subscriptionEnd AS "subscriptionEnd"',
      ])
      .addSelect('cp.id', 'ownPlanId')
      .leftJoin('meal_plans', 'cp', 'cp.id = u."activeMealPlanId" AND cp."ownerUserId" = u.id AND cp.deleted_at IS NULL')
      .where('(u."activeMealPlanId" = :planId OR cp."sourcePlanId" = :planId)', { planId })
      .orderBy('u.created_at', 'DESC')
      .getRawMany<{
        ownPlanId: string | null;
        id: string;
        name: string;
        email: string;
        status: string;
        subscriptionStart: string | null;
        subscriptionEnd: string | null;
      }>();

    const now = new Date();
    return rows.map(({ ownPlanId, ...r }) => ({
      ...r,
      subscriptionActive: !r.subscriptionEnd || new Date(r.subscriptionEnd) >= now,
      // true when this person has their own version, edited for them
      hasOwnVersion: Boolean(ownPlanId),
    }));
  }

  /* ===================== One person's version of a shared plan ===================== */

  /** Super admin: anyone. Admin: their gym's people. Coach: their own clients. */
  private assertCanManagePerson(person: User, actor: { id: string; role: UserRole }, lang?: Lang) {
    if (actor?.role === UserRole.SUPER_ADMIN) return;
    if (actor?.role === UserRole.ADMIN && (person.adminId === actor.id || person.coachId === actor.id)) return;
    if (actor?.role === UserRole.COACH && person.coachId === actor.id) return;
    throw new ForbiddenException(isArabicLang(lang) ? 'مش مسموحلك تعدّل خطة الشخص ده' : "You cannot edit this person's plan");
  }

  private async personMealPlanFor(planId: string, personId: string, actor: { id: string; role: UserRole }, lang?: Lang) {
    const person = await this.userRepo.findOne({ where: { id: personId } });
    if (!person) throw new NotFoundException(t(lang, 'user_not_found'));
    this.assertCanManagePerson(person, actor, lang);
    const current = person.activeMealPlanId ? await this.mealPlanRepo.findOne({ where: { id: person.activeMealPlanId } }) : null;
    const isOwnVersion = Boolean(current && current.ownerUserId === person.id && current.sourcePlanId === planId);
    if (!current || (current.id !== planId && !isOwnVersion)) {
      throw new BadRequestException(isArabicLang(lang) ? 'الخطة دي مش متعيّنة للشخص ده' : 'This plan is not assigned to this person');
    }
    return { person, current, isOwnVersion };
  }

  async getPersonMealPlan(planId: string, personId: string, actor: { id: string; role: UserRole }, lang?: Lang) {
    const { person, current, isOwnVersion } = await this.personMealPlanFor(planId, personId, actor, lang);
    const plan = await this.findMealPlanByIdSecure(current.id, actor, lang);
    return {
      person: { id: person.id, name: person.name, email: person.email },
      sourcePlanId: planId,
      hasOwnVersion: isOwnVersion,
      plan,
    };
  }

  /**
   * Saves changes for one person only. The shared plan and everyone else on it are untouched:
   * the first save makes this person's own version, later saves update it.
   */
  async savePersonMealPlan(planId: string, personId: string, dto: CreateMealPlanDto, actor: any, lang?: Lang) {
    const { person, current, isOwnVersion } = await this.personMealPlanFor(planId, personId, actor, lang);
    if (isOwnVersion) {
      await this.updateMealPlan(current.id, dto as any, actor, lang, { personVersion: true });
    } else {
      const source = await this.mealPlanRepo.findOne({ where: { id: planId } });
      if (!source) throw new NotFoundException(t(lang, 'plan_not_found'));
      const copy = await this.createMealPlan({ ...dto, name: dto?.name || source.name }, actor, lang, { ownerUserId: person.id, source });
      await this.userRepo.update({ id: person.id }, { activeMealPlanId: copy.id } as any);
    }
    return this.getPersonMealPlan(planId, personId, actor, lang);
  }

  /** Puts the person back on the shared plan and drops their own version. */
  async resetPersonMealPlan(planId: string, personId: string, actor: { id: string; role: UserRole }, lang?: Lang) {
    const { person, current, isOwnVersion } = await this.personMealPlanFor(planId, personId, actor, lang);
    if (isOwnVersion) {
      await this.userRepo.update({ id: person.id }, { activeMealPlanId: planId } as any);
      // soft: meal logs may point at this version's meals
      await this.mealPlanRepo.softRemove(current);
    }
    return this.getPersonMealPlan(planId, personId, actor, lang);
  }

  async getClientMealPlan(userId: string): Promise<MealPlan> {
    const user = await this.userRepo.findOne({ where: { id: userId }, relations: ['activeMealPlan'] });
    if (!user?.activeMealPlan) throw new NotFoundException('No active meal plan found');
    const plan = await this.fetchPlanDetailsOrdered(user.activeMealPlan.id);
    if (!plan) throw new NotFoundException('No active meal plan found');
    const hydrated = await this.hydratePlanRecipeItems(plan as any);
    // The day a tick belongs to is counted in this timezone, on every app.
    return { ...(hydrated as any), timezone: await this.timezoneOf(userId) };
  }

  /** The person's timezone (their reminder settings), Cairo when unset. */
  async timezoneOf(userId: string): Promise<string> {
    try {
      const rows = await this.dataSource.query('SELECT timezone FROM reminder_user_settings WHERE "userId" = $1 LIMIT 1', [userId]);
      return validTimezone(rows?.[0]?.timezone);
    } catch {
      return validTimezone(null);
    }
  }

  /**
   * A person changes the foods of one meal of their plan. A plan shared with others is never changed:
   * the first edit gives the person their own version (as when the coach edits it for them).
   */
  async updateMyMeal(userId: string, body: { day: string; mealIndex: number; items: any[] }, lang?: Lang) {
    const day = String(body?.day || '').toLowerCase();
    const mealIndex = Number(body?.mealIndex);
    const items = Array.isArray(body?.items) ? body.items.filter((x: any) => String(x?.name || '').trim()) : null;
    if (!Object.values(DayOfWeek).includes(day as DayOfWeek) || !Number.isInteger(mealIndex) || mealIndex < 0 || !items?.length) {
      throw new BadRequestException(isArabicLang(lang) ? 'بيانات الوجبة غير صحيحة' : 'Invalid meal');
    }
    const person = await this.userRepo.findOne({ where: { id: userId } });
    if (!person?.activeMealPlanId) throw new NotFoundException('No active meal plan found');
    const current: any = await this.fetchPlanDetailsOrdered(person.activeMealPlanId);
    if (!current) throw new NotFoundException('No active meal plan found');
    if (!(current.days || []).find((d: any) => d.day === day)?.meals?.[mealIndex]) {
      throw new NotFoundException(isArabicLang(lang) ? 'الوجبة غير موجودة' : 'Meal not found');
    }

    const dto = mealPlanAsDto(current, day, mealIndex, items);
    const actor = { id: person.id, role: person.role, adminId: (person as any).adminId };
    if (current.ownerUserId === person.id) {
      await this.updateMealPlan(current.id, dto, actor, lang, { personVersion: true });
    } else {
      // keeps pointing at the shared plan, so the coach's "back to original" still works
      const source = current.sourcePlanId ? (await this.mealPlanRepo.findOne({ where: { id: current.sourcePlanId } })) || current : current;
      const copy = await this.createMealPlan(dto, actor, lang, { ownerUserId: person.id, source });
      await this.userRepo.update({ id: person.id }, { activeMealPlanId: copy.id } as any);
    }
    return this.getClientMealPlan(userId);
  }

  /** ===================== MEAL LOGGING (kept, with date validation fix) ===================== */
  async getMealLogs(userId: string, days: any = 30, date?: string): Promise<MealLog[]> {
    if (date) {
      const timezone = await this.timezoneOf(userId);
      let ymd: string;
      let bounds: { start: Date; end: Date };
      try {
        // A full time from an older app is the day it falls on for this person.
        ymd = isYmd(date) ? date : dayIn(date, timezone);
        bounds = dayBounds(ymd, timezone);
      } catch {
        throw new BadRequestException(t(undefined, 'invalid_date'));
      }
      return this.mealLogRepo.find({
        where: [
          { user: { id: userId } as any, date: ymd },
          // written before logs had a day of their own and not filled in yet
          { user: { id: userId } as any, date: IsNull(), eatenAt: Between(bounds.start, bounds.end) },
        ] as any,
        order: { eatenAt: 'DESC' },
        relations: ['items', 'extraFoods', 'supplementsTaken'],
      });
    }

    const daysNumber = Number(days);
    const validDays = isNaN(daysNumber) || daysNumber <= 0 ? 30 : daysNumber;
    const now = new Date();
    const cutoff = new Date(now);
    cutoff.setUTCDate(cutoff.getUTCDate() - validDays);

    return this.mealLogRepo.find({
      where: { user: { id: userId } as any, eatenAt: Between(cutoff, now) },
      order: { eatenAt: 'DESC' },
      relations: ['items', 'extraFoods', 'supplementsTaken'],
    });
  }

  async logMeal(userId: string, logDto: LogMealDto): Promise<MealLog> {
    const eatenAt = new Date(logDto.eatenAt || new Date());
    // The day the person marked; older apps send only a time, read in the person's timezone.
    const date = isYmd(logDto.date) ? logDto.date : dayIn(eatenAt, await this.timezoneOf(userId));

    return this.dataSource.transaction(async (manager) => {
      const userRepo = manager.getRepository(User);
      const mealLogRepo = manager.getRepository(MealLog);
      const mealLogItemRepo = manager.getRepository(MealLogItem);
      const extraFoodRepo = manager.getRepository(ExtraFood);
      const supplementLogRepo = manager.getRepository(SupplementLog);

      const user = await userRepo.findOne({ where: { id: userId } });
      if (!user) throw new NotFoundException('User not found');

      // Two quick taps must not each create a log for the same meal.
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`meal-log:${userId}`]);

      let existing = await mealLogRepo.findOne({
        where: {
          user: { id: userId } as any,
          planId: logDto.planId,
          day: logDto.day,
          mealIndex: logDto.mealIndex ?? IsNull(),
          date,
        } as any,
        relations: ['items', 'extraFoods', 'supplementsTaken'],
      });

      if (existing) {
        existing.adherence = logDto.adherence ?? existing.adherence;
        existing.eatenAt = eatenAt;
        existing.notes = logDto.notes ?? existing.notes;
        existing.notifyCoach = logDto.notifyCoach ?? existing.notifyCoach;
        existing.mealTitle = logDto.mealTitle ?? existing.mealTitle;
        await mealLogRepo.save(existing);

        // Older app versions send only the item that was tapped: replace what was sent, keep the rest.
        // Items are matched by their plan id when the app sends it (two can share a name), else by name.
        const sent = logDto.items ?? [];
        if (sent.length) {
          const ids = [...new Set(sent.map((i) => i.itemId).filter(Boolean))] as string[];
          const names = [...new Set(sent.filter((i) => !i.itemId).map((i) => i.name))];
          if (ids.length) {
            await mealLogItemRepo.delete({ mealLog: { id: existing.id } as any, itemId: In(ids) });
            // rows from before ids, for the same foods
            await mealLogItemRepo.delete({ mealLog: { id: existing.id } as any, itemId: IsNull(), name: In([...new Set(sent.map((i) => i.name))]) });
          }
          if (names.length) await mealLogItemRepo.delete({ mealLog: { id: existing.id } as any, name: In(names) });
          await mealLogItemRepo.save(sent.map((i) => mealLogItemRepo.create(logItemOf(existing, i))));
        }

        if (logDto.extraFoods?.length) {
          await extraFoodRepo.delete({ mealLog: { id: existing.id } as any });
          await extraFoodRepo.save(
            logDto.extraFoods.map((e) =>
              extraFoodRepo.create({
                mealLog: existing,
                name: e.name,
                quantity: e.quantity ?? null,
                calories: e.calories ?? null,
                protein: e.protein ?? null,
                carbs: e.carbs ?? null,
                fat: e.fat ?? null,
              }),
            ),
          );
        }

        const sentSupplements = [...new Set((logDto.supplementsTaken ?? []).map((s) => s.name))];
        if (sentSupplements.length) {
          await supplementLogRepo.delete({ mealLog: { id: existing.id } as any, name: In(sentSupplements) });
          await supplementLogRepo.save(
            logDto.supplementsTaken.map((s) =>
              supplementLogRepo.create({
                mealLog: existing,
                name: s.name,
                taken: s.taken,
              }),
            ),
          );
        }

        return mealLogRepo.findOne({
          where: { id: existing.id } as any,
          relations: ['items', 'extraFoods', 'supplementsTaken'],
        }) as any;
      }

      const mealLog = mealLogRepo.create({
        user,
        planId: logDto.planId,
        day: logDto.day,
        dayName: this.capitalizeDay(logDto.day),
        mealIndex: logDto.mealIndex,
        mealTitle: logDto.mealTitle,
        eatenAt,
        date,
        adherence: logDto.adherence,
        notes: logDto.notes,
        notifyCoach: logDto.notifyCoach,
      } as any);

      const savedLog:any = await mealLogRepo.save(mealLog);

      if (logDto.items?.length) {
        await mealLogItemRepo.save(
          logDto.items.map((i) => mealLogItemRepo.create(logItemOf(savedLog, i))),
        );
      }

      if (logDto.extraFoods?.length) {
        await extraFoodRepo.save(
          logDto.extraFoods.map((e) =>
            extraFoodRepo.create({
              mealLog: savedLog,
              name: e.name,
              quantity: e.quantity ?? null,
              calories: e.calories ?? null,
              protein: e.protein ?? null,
              carbs: e.carbs ?? null,
              fat: e.fat ?? null,
            }),
          ),
        );
      }

      if (logDto.supplementsTaken?.length) {
        await supplementLogRepo.save(
          logDto.supplementsTaken.map((s) =>
            supplementLogRepo.create({
              mealLog: savedLog  as any,
              name: s.name,
              taken: s.taken,
            }),
          ),
        );
      }

      return mealLogRepo.findOne({
        where: { id: savedLog.id  } as any,
        relations: ['items', 'extraFoods', 'supplementsTaken'],
      }) as any;
    });
  }

  /** ===================== SUGGESTIONS / AI (kept) ===================== */
  async createSuggestion(userId: string, suggestionDto: CreateSuggestionDto): Promise<FoodSuggestion> {
    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found');

    const suggestion = this.suggestionRepo.create({
      user,
      day: suggestionDto.day,
      mealIndex: suggestionDto.mealIndex,
      message: suggestionDto.message,
      wantsAlternative: suggestionDto.wantsAlternative,
    } as any);

    const saved = await this.suggestionRepo.save(suggestion as any);
    await this.createAdminNotificationForSuggestion(user, saved);
    return saved;
  }

  private async getAiKeyForAdmin(adminId: string): Promise<string> {
    const repo = this.dataSource.getRepository(GymSettings);
    const settings = await repo.findOne({ where: { adminId } });
    const aiKey = settings?.aiSecretKey || process.env.aiSecretKey;
    if (!aiKey) throw new BadRequestException('AI key is not configured for this account.');
    return aiKey;
  }

  async generateMealPlanWithAI(prompt: string, adminId: any): Promise<any> {
    const aiKey = await this.getAiKeyForAdmin(adminId);
    try {
      const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aiKey}` },
        body: JSON.stringify({
          model: 'openai/gpt-3.5-turbo',
          messages: [{ role: 'user', content: prompt }],
        }),
      });
      const data = await response.json();
      return data.choices?.[0]?.message?.content ?? null;
    } catch {
      throw new BadRequestException('AI generation failed');
    }
  }

  private async createAdminNotificationForSuggestion(user: User, suggestion: FoodSuggestion) {
    const dayLabel = this.capitalizeDay(suggestion.day);
    const mealLabel = `Meal ${Number(suggestion.mealIndex) + 1}`;
    const notif = this.notificationRepo.create({
      type: NotificationType.FORM_SUBMISSION,
      title: `New meal suggestion from ${user.name}`,
      message: `${user.name} submitted a suggestion for ${dayLabel} • ${mealLabel}:\n${suggestion.message}`,
      data: {
        userId: user.id,
        suggestionId: suggestion.id,
        day: suggestion.day,
        mealIndex: suggestion.mealIndex,
        wantsAlternative: suggestion.wantsAlternative,
        createdAt: suggestion.created_at,
      },
      user: null,
      audience: NotificationAudience.ADMIN,
      isRead: false,
    });
    await this.notificationRepo.save(notif);
  }

  async getNutritionStats(user?: { id: string; role: UserRole; adminId?: string | null }) {
    const ownerId = user?.role === UserRole.COACH ? user?.adminId : user?.id;
    const globalPlansCount = await this.mealPlanRepo.count({ where: { isActive: true, adminId: IsNull() } });
    const myPlansCount = ownerId ? await this.mealPlanRepo.count({ where: { isActive: true, adminId: ownerId, ownerUserId: IsNull() } }) : 0;
    return { totals: { globalPlansCount, myPlansCount } };
  }

  async getClientProgress(_userId: string, _rangeDays: number = 30): Promise<ProgressData> {
    return {
      weightSeries: [],
      adherence: [],
      macros: [],
      mealCompliance: [],
      extras: [],
      supplements: [],
      target: { calories: 2300, protein: 180, carbs: 220, fat: 70 },
    };
  }
}

/** Mirrors the MealPlan columns ownerUserId/sourcePlanId; additive, existing rows untouched. */
/** One tick of a log: the item's plan id is kept so items with the same name stay apart. */
function logItemOf(mealLog: any, i: { name: string; taken: boolean; qty?: number; itemId?: string }) {
  return { mealLog, name: i.name, taken: i.taken, quantity: i.qty ?? null, itemId: i.itemId ? String(i.itemId) : null };
}

/**
 * A saved plan as the payload create/update take, with one meal's foods replaced. Foods kept from
 * the plan keep their catalog link and alternatives; a plan item's own id is never sent as a food id.
 */
export function mealPlanAsDto(plan: any, day: string, mealIndex: number, items: any[]) {
  const itemOf = (it: any) => ({
    name: it.name,
    type: it.itemType === 'recipe' ? 'recipe' : 'food',
    sourceId: it.sourceId ?? null,
    quantity: it.quantity == null ? null : Number(it.quantity),
    unit: normalizeItemUnit(it.unit),
    calories: it.calories == null ? null : Number(it.calories),
    alternatives: Array.isArray(it.alternatives) ? it.alternatives : [],
  });
  const supps = (list: any[]) => (list || []).map((s: any) => ({ name: s.name, time: s.time, timing: s.timing, bestWith: s.bestWith }));
  const mealsOf = (d: any) =>
    (d.meals || []).map((m: any, mi: number) => {
      const old = m.items || [];
      const edited =
        d.day === day && mi === mealIndex
          ? items.map((x: any, xi: number) => {
              // the same food as before (its id, else its name): keep what the editor does not show
              const was = (x.id && old.find((o: any) => o.id === x.id)) || (old[xi]?.name === x.name ? old[xi] : old.find((o: any) => o.name === x.name));
              const base = was ? itemOf(was) : { type: 'food', sourceId: null, alternatives: [] as any[], calories: null as number | null };
              const unit = normalizeItemUnit(x.unit ?? was?.unit);
              const quantity = x.quantity === '' || x.quantity == null ? null : Number(x.quantity);
              const sameAmount = !!was && Number(was.quantity) === quantity && normalizeItemUnit(was.unit) === unit;
              const calories = x.calories === '' || x.calories == null ? (sameAmount ? base.calories : null) : Number(x.calories);
              return { ...base, name: String(x.name).trim(), quantity, unit, calories };
            })
          : old.map(itemOf);
      return { title: m.title, time: m.time, items: edited, supplements: supps(m.supplements) };
    });
  const dayOverrides: Record<string, any> = Object.fromEntries((plan.days || []).map((d: any) => [d.day, { meals: mealsOf(d), supplements: supps(d.supplements) }]));
  const first = (plan.days || []).find((d: any) => (d.meals || []).length);
  return { name: plan.name, description: plan.desc ?? null, notes: plan.notes ?? null, customizeDays: true, baseMeals: first ? dayOverrides[first.day].meals : [], dayOverrides } as any;
}

/** Logs carry the person's own day; older logs get it from their time, read in the person's timezone. */
export const MEAL_LOG_DAY_STATEMENTS = [
  `ALTER TABLE meal_logs ADD COLUMN IF NOT EXISTS "date" date NULL`,
  `ALTER TABLE meal_log_items ADD COLUMN IF NOT EXISTS "itemId" varchar(64) NULL`,
  `CREATE INDEX IF NOT EXISTS "IDX_meal_logs_user_date" ON meal_logs ("userId", "date")`,
  `UPDATE meal_logs l SET "date" = (l."eatenAt" AT TIME ZONE COALESCE(z.name, 'Africa/Cairo'))::date
     FROM meal_logs x
     LEFT JOIN reminder_user_settings s ON s."userId" = x."userId"
     LEFT JOIN pg_timezone_names z ON z.name = s.timezone
    WHERE x.id = l.id AND l."date" IS NULL`,
];

export const PERSONAL_MEAL_PLAN_SCHEMA_STATEMENTS = [
  `ALTER TABLE meal_plans ADD COLUMN IF NOT EXISTS "ownerUserId" uuid NULL`,
  `ALTER TABLE meal_plans ADD COLUMN IF NOT EXISTS "sourcePlanId" uuid NULL`,
  `CREATE INDEX IF NOT EXISTS "IDX_meal_plans_owner_user" ON meal_plans ("ownerUserId")`,
];

function isArabicLang(lang?: string) {
  return String(lang || '').toLowerCase().startsWith('ar');
}
