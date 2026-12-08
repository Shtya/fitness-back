import { HabitsService } from './habits.module';

/**
 * The whole reminder path on the server, with the database and Web Push mocked: a tick at the
 * habit's time pushes "Time for …" to the user's devices with the Habits chat link; a heads-up
 * goes out before it; a second server process that read the same row sends nothing.
 */

// 2026-12-08, Cairo (UTC+2)
const at = (hhmm: string) => new Date(`2026-12-08T${hhmm}:00+02:00`);

function setup(row: Record<string, any>) {
	let stored = { ...row };
	const sendToUser = jest.fn().mockResolvedValue([{ ok: true }]);
	const qb: any = {
		where: jest.fn().mockReturnThis(),
		getMany: jest.fn(async () => [{ ...stored }]),
		update: jest.fn().mockReturnThis(),
		set: jest.fn(function (this: any, patch: any) {
			this.patch = patch;
			return this;
		}),
		execute: jest.fn(async function (this: any) {
			const old = this.whereArgs?.old;
			if (old !== JSON.stringify(stored.sent || {})) return { affected: 0 };
			stored = { ...stored, ...this.patch };
			return { affected: 1 };
		}),
	};
	qb.where.mockImplementation(function (this: any, _sql: string, args: any) {
		this.whereArgs = args;
		return this;
	});
	const repo: any = { createQueryBuilder: jest.fn(() => qb) };
	const service = new HabitsService(repo, { sendToUser } as any);
	return { service, sendToUser, repo, get: () => stored };
}

const routine = (remind: Record<string, any>) => ({
	id: 'r1',
	title: 'Vitamin D',
	icon: '💊',
	start: '2026-12-01',
	schedule: { type: 'daily', days: [], every: 2 },
	remind,
	log: {},
});

describe('habit reminder scheduler', () => {
	it('pushes the reminder at its time, with the chat link, in the user language', async () => {
		const { service, sendToUser, get } = setup({ id: 't1', userId: 'u1', tz: 'Africa/Cairo', lang: 'ar', sent: { day: '2026-12-08', digest: true, counts: {} }, feed: [], routines: [routine({ time: '21:30', times: 2, gap: 30 })] });
		await service.tick(at('21:29'));
		expect(sendToUser).not.toHaveBeenCalled();
		await service.tick(at('21:30'));
		expect(sendToUser).toHaveBeenCalledTimes(1);
		const [userId, payload] = sendToUser.mock.calls[0];
		expect(userId).toBe('u1');
		expect(payload).toMatchObject({
			title: 'حان وقت 💊 Vitamin D',
			url: '/dashboard/whatsapp?tab=chats&habits=1',
			tag: 'habit-r1',
			data: { kind: 'habit', habitId: 'r1', unread: 1 },
		});
		expect(payload.body).toContain('9:30 م');
		expect(get().feed.map((x: any) => x.kind)).toEqual(['alert']);
		// the same minute again: nothing new
		await service.tick(at('21:30'));
		expect(sendToUser).toHaveBeenCalledTimes(1);
		await service.tick(at('22:00'));
		expect(sendToUser).toHaveBeenCalledTimes(2);
	});

	it('sends the heads-ups before the time', async () => {
		const { service, sendToUser } = setup({ id: 't1', userId: 'u1', tz: 'Africa/Cairo', lang: 'en', sent: { day: '2026-12-08', digest: true, counts: {} }, feed: [], routines: [routine({ time: '21:00', times: 1, gap: 30, before: { hours: 2, every: 60 } })] });
		await service.tick(at('19:00'));
		await service.tick(at('20:00'));
		await service.tick(at('21:00'));
		expect(sendToUser.mock.calls.map(c => c[1].title)).toEqual(['💊 Vitamin D in 2 hours', '💊 Vitamin D in 1 hour', 'Time for 💊 Vitamin D']);
	});

	it('does not push twice when another server process already sent it', async () => {
		const row = { id: 't1', userId: 'u1', tz: 'Africa/Cairo', lang: 'en', sent: { day: '2026-12-08', digest: true, counts: {} }, feed: [], routines: [routine({ time: '21:30', times: 1, gap: 30 })] };
		const stale = JSON.parse(JSON.stringify(row));
		const a = setup(row);
		await a.service.tick(at('21:30'));
		expect(a.sendToUser).toHaveBeenCalledTimes(1);
		// a second process, same database, that read the row before the first one wrote it
		const send2 = jest.fn().mockResolvedValue([]);
		const other = new HabitsService(a.repo, { sendToUser: send2 } as any);
		await (other as any).tickOne(stale, at('21:30'));
		expect(send2).not.toHaveBeenCalled();
		expect(a.get().feed).toHaveLength(1);
	});
});
