import { inQuietHours, itemIsOn, ringTimes, timeKey, zoneClock } from './occurrences';

const cairo = zoneClock('Africa/Cairo');
const riyadh = zoneClock('Asia/Riyadh');
const at = (iso: string) => Date.parse(iso);
const local = (list: number[], clock = cairo) => list.map(ms => Object.values(clock.parts(ms)).join(' '));

describe('ringTimes', () => {
	it('rings at the wall-clock time of the zone', () => {
		const s = { mode: 'daily', times: ['09:00'] };
		const from = at('2026-12-16T03:00:00Z');
		expect(new Date(ringTimes(s, { from, clock: cairo })[0]).toISOString()).toBe('2026-12-16T07:00:00.000Z');
		expect(new Date(ringTimes(s, { from, clock: riyadh })[0]).toISOString()).toBe('2026-12-16T06:00:00.000Z');
	});
	it('keeps the wall-clock time across a clock change', () => {
		// Cairo moves one hour forward on the last Friday of April.
		const list = ringTimes({ mode: 'daily', times: ['09:00'] }, { from: at('2026-04-22T00:00:00Z'), limit: 5, clock: cairo });
		expect(local(list)).toEqual(['2026-04-22 09:00', '2026-04-23 09:00', '2026-04-24 09:00', '2026-04-25 09:00', '2026-04-26 09:00']);
	});
	it('monthly rings later the same day, and on the last day of a short month', () => {
		const s = { mode: 'monthly', times: ['21:00'], startDate: '2026-01-31' };
		expect(local(ringTimes(s, { from: at('2026-01-31T08:00:00Z'), limit: 3, clock: cairo }))).toEqual(['2026-01-31 21:00', '2026-02-28 21:00', '2026-03-31 21:00']);
	});
	it('weekly, end date and excluded days', () => {
		const s = { mode: 'weekly', times: ['08:00', '20:00'], daysOfWeek: ['MO', 'WE'], endDate: '2026-12-23', exdates: ['2026-12-21'] };
		expect(local(ringTimes(s, { from: at('2026-12-16T10:00:00Z'), limit: 9, clock: cairo }))).toEqual(['2026-12-16 20:00', '2026-12-23 08:00', '2026-12-23 20:00']);
	});
	it('once does not come back', () => {
		const s = { mode: 'once', times: ['08:00'], startDate: '2026-12-16' };
		expect(ringTimes(s, { from: at('2026-12-16T10:00:00Z'), clock: cairo })).toEqual([]);
	});
	it('intervals, also from a start long ago', () => {
		const s = { mode: 'interval', times: ['08:00'], startDate: '2020-01-01', interval: { every: 90, unit: 'minute' } };
		expect(ringTimes(s, { from: at('2026-12-16T10:00:00Z'), limit: 2, clock: cairo }).length).toBe(2);
		const days = { mode: 'interval', times: ['08:00'], startDate: '2026-12-15', interval: { every: 3, unit: 'day' } };
		expect(local(ringTimes(days, { from: at('2026-12-16T10:00:00Z'), limit: 2, clock: cairo }))).toEqual(['2026-12-18 08:00', '2026-12-21 08:00']);
	});
	it('prayer times with an offset', () => {
		const s = { mode: 'prayer', prayer: { name: 'Fajr', direction: 'before' as const, offsetMin: 10 } };
		expect(local(ringTimes(s, { from: at('2026-12-16T00:00:00Z'), clock: cairo, prayerTime: () => '05:10 (EET)' }))).toEqual(['2026-12-16 05:00']);
		expect(ringTimes(s, { from: at('2026-12-16T00:00:00Z'), clock: cairo })).toEqual([]);
	});
});

describe('itemIsOn', () => {
	it('counts weekdays from Sunday, like the calendar grid', () => {
		const item = { startDate: '2026-12-01', recurrence: 'custom', recurrenceDays: [0] };
		expect(itemIsOn(item, '2026-12-20')).toBe(true); // a Sunday
		expect(itemIsOn(item, '2026-12-21')).toBe(false);
	});
});

it('quiet hours cross midnight', () => {
	const q = { start: '10:00 PM', end: '07:00 AM' };
	expect([timeKey('10:00 PM'), timeKey('12:15 AM')]).toEqual(['22:00', '00:15']);
	expect(['21:59', '22:00', '03:00', '07:00'].map(t => inQuietHours(q, t))).toEqual([false, true, true, false]);
});
