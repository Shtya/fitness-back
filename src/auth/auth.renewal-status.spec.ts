import { UserRole, UserStatus } from 'entities/global.entity';
import { AuthService } from './auth.service';

const admin = { id: 'admin-a', role: UserRole.ADMIN };
const coach = { id: 'coach-a', role: UserRole.COACH };

async function update(status: UserStatus, dto: any, actor: any = admin) {
	const user: any = { id: 'c', role: UserRole.CLIENT, adminId: admin.id, coachId: coach.id, status, subscriptionStart: '2020-01-01', subscriptionEnd: '2020-02-01' };
	const repo = { findOne: jest.fn(async () => user), save: jest.fn(async (u: any) => u) };
	const none = {} as any;
	await new AuthService(repo as any, none, none, none, none, none, none, none, none).updateUser('c', dto, actor);
	return user.status;
}

// The renew dialog on the users page sends only the two dates.
describe('renewing a subscription and the account status', () => {
	const renewal = () => ({ subscriptionStart: '2020-01-01', subscriptionEnd: '2999-01-01' });

	it('makes a suspended client active', async () => {
		expect(await update(UserStatus.SUSPENDED, renewal())).toBe(UserStatus.ACTIVE);
		expect(await update(UserStatus.SUSPENDED, renewal(), coach)).toBe(UserStatus.ACTIVE);
	});

	it('leaves them suspended when the new period is already over', async () => {
		expect(await update(UserStatus.SUSPENDED, { subscriptionStart: '2020-01-01', subscriptionEnd: '2020-03-01' })).toBe(UserStatus.SUSPENDED);
	});

	it('does not approve a pending client', async () => {
		expect(await update(UserStatus.PENDING, renewal())).toBe(UserStatus.PENDING);
	});

	it('keeps the status chosen in the edit form', async () => {
		expect(await update(UserStatus.SUSPENDED, { ...renewal(), status: UserStatus.SUSPENDED })).toBe(UserStatus.SUSPENDED);
		expect(await update(UserStatus.SUSPENDED, { ...renewal(), status: UserStatus.SUSPENDED }, coach)).toBe(UserStatus.SUSPENDED);
	});

	it('ignores edits that do not touch the dates', async () => {
		expect(await update(UserStatus.SUSPENDED, { phone: '0100' })).toBe(UserStatus.SUSPENDED);
	});
});
