import { appendFeed, beforePoints, clock12, dueHabitAlerts, isOpenToday, leftText, localNow, pushText, unreadCount } from './habits-reminders.util';
import { cleanHabit } from './habits.util';

// 2026-12-08 is a Tuesday. Cairo is UTC+2 in December.
const at = (hhmm: string) => new Date(`2026-12-08T${hhmm}:00+02:00`);
const TZ = 'Africa/Cairo';
const habit = (over: Record<string, any> = {}) => ({
	id: 'h1',
	title: 'Reading',
	icon: '📖',
	start: '2026-12-01',
	schedule: { type: 'daily', days: [], every: 2 },
	remind: { time: '14:00', times: 3, gap: 30 },
	log: {},
	...over,
});

describe('habit reminders', () => {
	it('reads the local day and minute in the user timezone', () => {
		expect(localNow(at('14:05'), TZ)).toEqual({ day: '2026-12-08', min: 14 * 60 + 5 });
		expect(localNow(new Date('2026-12-08T23:30:00Z'), 'Africa/Cairo').day).toBe('2026-12-09');
		expect(localNow(at('10:00'), 'Not/AZone').day).toBe('2026-12-08');
	});

	it('sends nothing to someone with no reminder times', () => {
		const r = dueHabitAlerts({ habits: [habit({ remind: undefined })], sent: {}, tz: TZ, now: at('15:00') });
		expect(r.items).toEqual([]);
	});

	it('sends the morning digest once, then the reminders, then stops', () => {
		let sent: any = {};
		const step = (hhmm: string, habits = [habit()]) => {
			const r = dueHabitAlerts({ habits, sent, tz: TZ, now: at(hhmm) });
			sent = r.sent;
			return r.items.map(i => `${i.kind}${i.n ? `#${i.n}` : ''}${i.push ? '' : '(quiet)'}`);
		};
		expect(step('06:59')).toEqual([]);
		expect(step('07:00')).toEqual(['digest']);
		expect(step('07:01')).toEqual([]);
		expect(step('13:59')).toEqual([]);
		expect(step('14:00')).toEqual(['alert#1']);
		expect(step('14:10')).toEqual([]);
		expect(step('14:30')).toEqual(['alert#2']);
		// checked off: no third reminder
		expect(step('15:00', [habit({ log: { '2026-12-08': { s: 'done' } } })])).toEqual([]);
	});

	it('brings the digest forward to an earlier first reminder', () => {
		const r = dueHabitAlerts({ habits: [habit({ remind: { time: '06:00', times: 1, gap: 30 } })], sent: {}, tz: TZ, now: at('06:00') });
		expect(r.items.map(i => i.kind)).toEqual(['digest', 'alert']);
	});

	it('catches up quietly after downtime instead of firing every missed reminder', () => {
		const r = dueHabitAlerts({ habits: [habit()], sent: { day: '2026-12-08', digest: true, counts: {} }, tz: TZ, now: at('20:00') });
		expect(r.items.map(i => [i.n, i.push])).toEqual([[3, false]]);
		expect(r.sent.counts.h1).toBe(3);
	});

	it('follows the schedule: weekdays, every N days, pauses, archived', () => {
		expect(isOpenToday(habit({ schedule: { type: 'weekdays', days: [2] } }), '2026-12-08')).toBe(true);
		expect(isOpenToday(habit({ schedule: { type: 'weekdays', days: [3] } }), '2026-12-08')).toBe(false);
		expect(isOpenToday(habit({ schedule: { type: 'interval', every: 2 }, start: '2026-12-06' }), '2026-12-08')).toBe(true);
		expect(isOpenToday(habit({ schedule: { type: 'interval', every: 2 }, start: '2026-12-07' }), '2026-12-08')).toBe(false);
		expect(isOpenToday(habit({ pauses: [{ from: '2026-12-05', to: '' }] }), '2026-12-08')).toBe(false);
		expect(isOpenToday(habit({ archived: true }), '2026-12-08')).toBe(false);
		expect(isOpenToday(habit({ log: { '2026-12-08': { s: 'skip' } } }), '2026-12-08')).toBe(false);
	});

	it('starts a new day fresh', () => {
		const r = dueHabitAlerts({ habits: [habit()], sent: { day: '2026-12-07', digest: true, counts: { h1: 3 } }, tz: TZ, now: at('14:00') });
		expect(r.items.map(i => i.kind)).toEqual(['digest', 'alert']);
	});

	it('keeps the reminder through cleaning and counts unread', () => {
		expect(cleanHabit(habit({ remind: { time: '25:00', times: 9, gap: 7 } }))!.remind).toEqual({ time: '', times: 5, gap: 30, before: { hours: 0, every: 0 } });
		expect(cleanHabit(habit())!.remind).toEqual({ time: '14:00', times: 3, gap: 30, before: { hours: 0, every: 0 } });
		const now = at('15:00').getTime();
		const feed = appendFeed([], [
			{ id: 'a', kind: 'alert', day: '2026-12-08', at: now - 1000 },
			{ id: 'a', kind: 'alert', day: '2026-12-08', at: now - 1000 },
			{ id: 'b', kind: 'digest', day: '2026-12-08', at: now },
		], now);
		expect(feed.map(x => x.id)).toEqual(['a', 'b']);
		expect(unreadCount(feed, now - 500)).toBe(1);
	});

	it('writes the push in the user language', () => {
		const byId = new Map([['h1', habit()]]);
		expect(pushText({ id: 'x', kind: 'alert', day: '', at: 0, title: 'Reading', icon: '📖', time: '14:00', n: 1, of: 3 }, false, byId).title).toBe('Time for 📖 Reading');
		expect(pushText({ id: 'd', kind: 'digest', day: '', at: 0, ids: ['h1'] }, true, byId).title).toBe('عندك 1 عادة النهارده');
	});

	it('sends heads-ups before the time, every N minutes, then the alerts', () => {
		const h = habit({ remind: { time: '14:00', times: 1, gap: 30, before: { hours: 3, every: 60 } } });
		let sent: any = { day: '2026-12-08', digest: true, counts: {} };
		const step = (hhmm: string) => {
			const r = dueHabitAlerts({ habits: [h], sent, tz: TZ, now: at(hhmm) });
			sent = r.sent;
			return r.items.map(i => (i.kind === 'before' ? `before-${i.left}` : i.kind));
		};
		expect(step('10:59')).toEqual([]);
		expect(step('11:00')).toEqual(['before-180']);
		expect(step('11:30')).toEqual([]);
		expect(step('12:00')).toEqual(['before-120']);
		expect(step('13:00')).toEqual(['before-60']);
		expect(step('13:30')).toEqual([]);
		expect(step('14:00')).toEqual(['alert']);
	});

	it('stops the heads-ups once the habit is checked, and keeps them on the same day', () => {
		const h = habit({ remind: { time: '14:00', times: 1, gap: 30, before: { hours: 2, every: 0 } } });
		const fresh = () => ({ day: '2026-12-08', digest: true, counts: {} });
		expect(dueHabitAlerts({ habits: [{ ...h, log: { '2026-12-08': { s: 'done' } } }], sent: fresh(), tz: TZ, now: at('12:00') }).items).toEqual([]);
		expect(beforePoints(14 * 60, { hours: 2, every: 0 })).toEqual([720]);
		expect(beforePoints(60, { hours: 3, every: 60 })).toEqual([0]);
		expect(beforePoints(600, { hours: 0, every: 60 })).toEqual([]);
		// a late heads-up is recorded but not pushed
		const late = dueHabitAlerts({ habits: [h], sent: fresh(), tz: TZ, now: at('13:30') });
		expect(late.items.map(i => [i.kind, i.push])).toEqual([['before', false]]);
	});

	it('cleans the before settings', () => {
		const before = (b: any) => cleanHabit(habit({ remind: { time: '09:00', times: 1, gap: 30, before: b } }))!.remind.before;
		expect(before({ hours: 2, every: 180 })).toEqual({ hours: 2, every: 0 });
		expect(before({ hours: 5, every: 60 })).toEqual({ hours: 0, every: 0 });
		expect(before({ hours: 6, every: 120 })).toEqual({ hours: 6, every: 120 });
	});

	it('words the heads-up and the time', () => {
		const byId = new Map([['h1', habit()]]);
		const item = { id: 'b', kind: 'before' as const, day: '', at: 0, title: 'Reading', icon: '📖', time: '21:30', left: 150 };
		expect(pushText(item, false, byId)).toEqual({ title: '📖 Reading in 2 hours 30 min', body: "It's at 9:30 PM — a heads-up so you don't forget." });
		expect(pushText(item, true, byId).title).toBe('فاضل ساعتين ونص على 📖 Reading');
		expect(leftText(60, true)).toBe('ساعة');
		expect(leftText(30, true)).toBe('نص ساعة');
		expect(leftText(180, true)).toBe('3 ساعات');
		expect(clock12('00:05', false)).toBe('12:05 AM');
		expect(clock12('14:00', true)).toBe('2:00 م');
	});
});
