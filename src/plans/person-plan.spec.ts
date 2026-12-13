import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { PlanService } from './plans.service';

/** Coach edits a shared workout plan for one person only. */

const day = (dayOfWeek: string, ids: string[]) => ({ dayOfWeek, exercises: ids.map(id => ({ exerciseId: id })) });
const coach = { id: 'coach-a', role: 'coach' };

function setup({ people, plans }: { people: Record<string, any>; plans: Record<string, any> }) {
	const userRepo = {
		findOne: jest.fn(async ({ where }: any) => people[where.id] ?? null),
		update: jest.fn(async ({ id }: any, patch: any) => Object.assign(people[id], patch)),
	};
	const planRepo = {
		findOne: jest.fn(async ({ where }: any) => plans[where.id] ?? null),
		find: jest.fn(async () => []),
	};
	const manager = {
		update: jest.fn(async (_e: any, { id }: any, patch: any) => Object.assign(people[id], patch)),
		find: jest.fn(async () => []),
		delete: jest.fn(async (_e: any, where: any) => {
			if (typeof where?.id === 'string') delete plans[where.id];
		}),
	};
	const dataSource = { transaction: jest.fn(async (fn: any) => fn(manager)), query: jest.fn() };
	const redis = { del: jest.fn(), deletePattern: jest.fn() };
	const svc = new PlanService(dataSource as any, planRepo as any, {} as any, {} as any, {} as any, userRepo as any, redis as any);
	const create = jest.spyOn(svc, 'createPlanWithContent').mockImplementation(async (input: any, _l, _a, personal) => {
		plans['own-1'] = { id: 'own-1', name: input.name, ...personal };
		return plans['own-1'];
	});
	const update = jest.spyOn(svc, 'updatePlanAndContent').mockResolvedValue({} as any);
	jest.spyOn(svc, 'planToFrontendShape').mockImplementation((p: any) => ({ id: p.id }) as any);
	return { svc, create, update, manager };
}

const shared = () => ({ id: 'shared', name: 'PPL', adminId: 'gym', notes: ['n'], warmup: null, cardio: null, ownerUserId: null });

describe('coach edits a shared workout plan for one person', () => {
	it('first save makes that person their own version; the shared plan and the others stay as they are', async () => {
		const people = {
			sara: { id: 'sara', coachId: 'coach-a', activeExercisePlanId: 'shared' },
			omar: { id: 'omar', coachId: 'coach-a', activeExercisePlanId: 'shared' },
		};
		const plans: Record<string, any> = { shared: shared() };
		const { svc, create, update } = setup({ people, plans });

		const out = await svc.savePersonPlan('shared', 'sara', { program: { days: [day('saturday', ['e9'])] } }, coach as any, 'en');

		expect(update).not.toHaveBeenCalled();
		expect(create).toHaveBeenCalledWith(
			expect.objectContaining({ name: 'PPL', userId: 'gym', program: { days: [day('saturday', ['e9'])] } }),
			'en',
			coach,
			{ ownerUserId: 'sara', sourcePlanId: 'shared' },
		);
		expect(people.sara.activeExercisePlanId).toBe('own-1');
		expect(people.omar.activeExercisePlanId).toBe('shared');
		expect(out).toMatchObject({ hasOwnVersion: true, sourcePlanId: 'shared', plan: { id: 'own-1' } });
	});

	it('later saves update their own version, never the shared plan', async () => {
		const people = { sara: { id: 'sara', coachId: 'coach-a', activeExercisePlanId: 'own-1' } };
		const plans = { shared: shared(), 'own-1': { id: 'own-1', name: 'PPL', ownerUserId: 'sara', sourcePlanId: 'shared' } };
		const { svc, create, update } = setup({ people, plans });

		await svc.savePersonPlan('shared', 'sara', { program: { days: [day('monday', ['e2'])] } }, coach as any, 'en');

		expect(create).not.toHaveBeenCalled();
		expect(update).toHaveBeenCalledTimes(1);
		expect(update.mock.calls[0][0]).toBe('own-1');
	});

	it('back to original points them at the shared plan and removes their version', async () => {
		const people = { sara: { id: 'sara', coachId: 'coach-a', activeExercisePlanId: 'own-1' } };
		const plans: Record<string, any> = { shared: shared(), 'own-1': { id: 'own-1', ownerUserId: 'sara', sourcePlanId: 'shared' } };
		const { svc } = setup({ people, plans });

		const out = await svc.resetPersonPlan('shared', 'sara', coach as any, 'en');

		expect(people.sara.activeExercisePlanId).toBe('shared');
		expect(plans['own-1']).toBeUndefined();
		expect(out).toMatchObject({ hasOwnVersion: false, plan: { id: 'shared' } });
	});

	it('refuses another coach’s client, a plan the person is not on, and an empty plan', async () => {
		const people = {
			sara: { id: 'sara', coachId: 'coach-b', activeExercisePlanId: 'shared' },
			omar: { id: 'omar', coachId: 'coach-a', activeExercisePlanId: 'other' },
			nour: { id: 'nour', coachId: 'coach-a', activeExercisePlanId: 'shared' },
		};
		const plans = { shared: shared(), other: { id: 'other', ownerUserId: null } };
		const { svc, create } = setup({ people, plans });
		const body = { program: { days: [day('saturday', ['e1'])] } };

		await expect(svc.savePersonPlan('shared', 'sara', body, coach as any, 'en')).rejects.toBeInstanceOf(ForbiddenException);
		await expect(svc.savePersonPlan('shared', 'omar', body, coach as any, 'en')).rejects.toBeInstanceOf(BadRequestException);
		await expect(svc.savePersonPlan('shared', 'nour', { program: { days: [] } }, coach as any, 'en')).rejects.toBeInstanceOf(BadRequestException);
		expect(create).not.toHaveBeenCalled();
	});

	it('admins edit their gym’s people; super admin edits anyone', async () => {
		const people = {
			sara: { id: 'sara', adminId: 'gym', activeExercisePlanId: 'shared' },
			omar: { id: 'omar', adminId: 'other-gym', activeExercisePlanId: 'shared' },
		};
		const { svc } = setup({ people, plans: { shared: shared() } });

		await expect(svc.getPersonPlan('shared', 'sara', { id: 'gym', role: 'admin' } as any, 'en')).resolves.toMatchObject({ hasOwnVersion: false });
		await expect(svc.getPersonPlan('shared', 'omar', { id: 'gym', role: 'admin' } as any, 'en')).rejects.toBeInstanceOf(ForbiddenException);
		await expect(svc.getPersonPlan('shared', 'omar', { id: 'root', role: 'super_admin' } as any, 'en')).resolves.toBeTruthy();
	});

	it('assigning the shared plan again keeps a person’s own version; the others are assigned', async () => {
		const people: Record<string, any> = {
			sara: { id: 'sara', activeExercisePlanId: 'own-1' },
			omar: { id: 'omar', activeExercisePlanId: null },
		};
		const plans: Record<string, any> = { shared: shared(), 'own-1': { id: 'own-1', ownerUserId: 'sara', sourcePlanId: 'shared' } };
		const { svc, manager } = setup({ people, plans });
		(manager.find as jest.Mock).mockImplementation(async (entity: any) =>
			entity?.name === 'User' ? Object.values(people) : [plans['own-1']],
		);
		jest.spyOn(svc, 'listAssignees').mockResolvedValue([] as any);

		await svc.bulkAssign('shared', { athleteIds: ['sara', 'omar'], isActive: true }, coach as any);

		expect(people.sara.activeExercisePlanId).toBe('own-1');
		expect(people.omar.activeExercisePlanId).toBe('shared');
	});
});
