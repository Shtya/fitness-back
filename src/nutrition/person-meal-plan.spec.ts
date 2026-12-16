import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { MEAL_LOG_DAY_STATEMENTS, NutritionService, PERSONAL_MEAL_PLAN_SCHEMA_STATEMENTS } from './nutrition.service';

/** Coach edits a shared meal plan for one person only. */

const coach = { id: 'coach-a', role: 'coach', adminId: 'gym' };

function setup({ people, plans }: { people: Record<string, any>; plans: Record<string, any> }) {
	const userRepo = {
		findOne: jest.fn(async ({ where }: any) => people[where.id] ?? null),
		update: jest.fn(async ({ id }: any, patch: any) => Object.assign(people[id], patch)),
		save: jest.fn(async (u: any) => {
			if (u.activeMealPlan) u.activeMealPlanId = u.activeMealPlan.id;
			return u;
		}),
	};
	const mealPlanRepo = {
		findOne: jest.fn(async ({ where }: any) => plans[where.id] ?? null),
		find: jest.fn(async ({ where }: any) => Object.values(plans).filter((p: any) => p.ownerUserId === where.ownerUserId)),
		softRemove: jest.fn(async (target: any) => {
			for (const p of [].concat(target)) (p as any).deleted = true;
		}),
	};
	const dataSource = { query: jest.fn(), transaction: jest.fn() };
	const repos: any[] = Array.from({ length: 16 }, () => ({}));
	repos[0] = mealPlanRepo;
	repos[4] = userRepo;
	const svc = new (NutritionService as any)(...repos, dataSource, {}) as NutritionService;
	const create = jest.spyOn(svc, 'createMealPlan').mockImplementation(async (dto: any, _u, _l, personal) => {
		plans['own-1'] = { id: 'own-1', name: dto.name, ownerUserId: personal?.ownerUserId, sourcePlanId: personal?.source.id };
		return plans['own-1'];
	});
	const update = jest.spyOn(svc, 'updateMealPlan').mockResolvedValue({} as any);
	jest.spyOn(svc, 'findMealPlanByIdSecure').mockImplementation(async (id: string) => ({ id }) as any);
	return { svc, create, update, mealPlanRepo, dataSource };
}

const shared = () => ({ id: 'shared', name: 'Cut 1800', adminId: 'gym', coachId: 'coach-a', ownerUserId: null });
const body = { name: 'Cut 1800', baseMeals: [{ title: 'Breakfast', items: [] }] } as any;

describe('coach edits a shared meal plan for one person', () => {
	it('adds the two columns at boot', async () => {
		const { svc, dataSource } = setup({ people: {}, plans: {} });
		await svc.onModuleInit();
		expect(dataSource.query.mock.calls.map(c => c[0])).toEqual([...PERSONAL_MEAL_PLAN_SCHEMA_STATEMENTS, ...MEAL_LOG_DAY_STATEMENTS]);
	});

	it('first save makes that person their own version; the others stay on the shared plan', async () => {
		const people = {
			sara: { id: 'sara', coachId: 'coach-a', activeMealPlanId: 'shared' },
			omar: { id: 'omar', coachId: 'coach-a', activeMealPlanId: 'shared' },
		};
		const plans: Record<string, any> = { shared: shared() };
		const { svc, create, update } = setup({ people, plans });

		const out = await svc.savePersonMealPlan('shared', 'sara', body, coach, 'en');

		expect(update).not.toHaveBeenCalled();
		expect(create).toHaveBeenCalledWith(body, coach, 'en', { ownerUserId: 'sara', source: plans.shared });
		expect(people.sara.activeMealPlanId).toBe('own-1');
		expect(people.omar.activeMealPlanId).toBe('shared');
		expect(out).toMatchObject({ hasOwnVersion: true, sourcePlanId: 'shared', plan: { id: 'own-1' } });
	});

	it('later saves update their own version without the gym ownership check', async () => {
		const people = { sara: { id: 'sara', coachId: 'coach-a', activeMealPlanId: 'own-1' } };
		const plans = { shared: shared(), 'own-1': { id: 'own-1', ownerUserId: 'sara', sourcePlanId: 'shared' } };
		const { svc, create, update } = setup({ people, plans });

		await svc.savePersonMealPlan('shared', 'sara', body, coach, 'en');

		expect(create).not.toHaveBeenCalled();
		expect(update).toHaveBeenCalledWith('own-1', body, coach, 'en', { personVersion: true });
	});

	it('back to original points them at the shared plan and drops their version', async () => {
		const people = { sara: { id: 'sara', coachId: 'coach-a', activeMealPlanId: 'own-1' } };
		const plans: Record<string, any> = { shared: shared(), 'own-1': { id: 'own-1', ownerUserId: 'sara', sourcePlanId: 'shared' } };
		const { svc } = setup({ people, plans });

		const out = await svc.resetPersonMealPlan('shared', 'sara', coach as any, 'en');

		expect(people.sara.activeMealPlanId).toBe('shared');
		expect(plans['own-1'].deleted).toBe(true);
		expect(out).toMatchObject({ hasOwnVersion: false, plan: { id: 'shared' } });
	});

	it('assigning the same plan again keeps their version; a different plan replaces it', async () => {
		const people = { sara: { id: 'sara', coachId: 'coach-a', activeMealPlanId: 'own-1' } };
		const plans: Record<string, any> = {
			shared: shared(),
			other: { id: 'other', ownerUserId: null },
			'own-1': { id: 'own-1', ownerUserId: 'sara', sourcePlanId: 'shared' },
		};
		const { svc } = setup({ people, plans });

		await svc.assignMealPlan('shared', 'sara', coach as any, 'en');
		expect(people.sara.activeMealPlanId).toBe('own-1');

		await svc.assignMealPlan('other', 'sara', coach as any, 'en');
		expect(people.sara.activeMealPlanId).toBe('other');
		expect(plans['own-1'].deleted).toBe(true);
	});

	it('refuses another coach’s client and a plan the person is not on', async () => {
		const people = {
			sara: { id: 'sara', coachId: 'coach-b', activeMealPlanId: 'shared' },
			omar: { id: 'omar', coachId: 'coach-a', activeMealPlanId: 'other' },
		};
		const { svc, create } = setup({ people, plans: { shared: shared(), other: { id: 'other' } } });

		await expect(svc.savePersonMealPlan('shared', 'sara', body, coach, 'en')).rejects.toBeInstanceOf(ForbiddenException);
		await expect(svc.savePersonMealPlan('shared', 'omar', body, coach, 'en')).rejects.toBeInstanceOf(BadRequestException);
		expect(create).not.toHaveBeenCalled();
	});
});
