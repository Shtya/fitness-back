import { dueStep, normalizeSchedule } from './report-schedule.util';

const schedule = (patch = {}) =>
	normalizeSchedule({ enabled: true, dayOfWeek: 'SU', sendTime: '09:00', reminderAfterDays: 2, maxReminders: 3, timezone: 'Africa/Cairo', ...patch });

// Sunday 13 December 2026; Cairo is UTC+2 in winter.
describe('dueStep', () => {
	it('sends the request at the chosen local time, not before', () => {
		expect(dueStep(schedule(), new Date('2026-12-13T06:59:00Z'))).toMatchObject({ cycle: '2026-12-06', step: 3 });
		const due = dueStep(schedule(), new Date('2026-12-13T07:00:30Z'));
		expect(due).toMatchObject({ cycle: '2026-12-13', step: 0, lateMs: 30_000 });
		expect(due.since.toISOString()).toBe('2026-12-12T22:00:00.000Z');
	});

	it('moves to each reminder after the chosen number of days', () => {
		expect(dueStep(schedule(), new Date('2026-12-15T06:59:00Z')).step).toBe(0);
		expect(dueStep(schedule(), new Date('2026-12-15T07:00:00Z'))).toMatchObject({ cycle: '2026-12-13', step: 1, lateMs: 0 });
		expect(dueStep(schedule(), new Date('2026-12-17T07:00:00Z')).step).toBe(2);
		expect(dueStep(schedule(), new Date('2026-12-19T07:00:00Z')).step).toBe(3);
	});

	it('respects the maximum and never reminds into the next week', () => {
		expect(dueStep(schedule({ maxReminders: 1 }), new Date('2026-12-18T12:00:00Z')).step).toBe(1);
		expect(dueStep(schedule({ reminderAfterDays: 7 }), new Date('2026-12-19T12:00:00Z')).step).toBe(0);
		expect(dueStep(schedule({ reminderAfterDays: 1, maxReminders: 10 }), new Date('2026-12-19T12:00:00Z')).step).toBe(6);
	});

	it('uses the coach time zone', () => {
		const ny = schedule({ timezone: 'America/New_York', sendTime: '20:00' });
		expect(dueStep(ny, new Date('2026-12-14T00:59:00Z')).cycle).toBe('2026-12-06');
		expect(dueStep(ny, new Date('2026-12-14T01:00:00Z')).cycle).toBe('2026-12-13');
	});
});

describe('normalizeSchedule', () => {
	it('is off unless switched on, and repairs bad values', () => {
		expect(normalizeSchedule(undefined).enabled).toBe(false);
		expect(normalizeSchedule({ enabled: 'yes', dayOfWeek: 'XX', sendTime: '99:99', reminderAfterDays: 50, maxReminders: 0, timezone: 'Nope/Zone' })).toMatchObject({
			enabled: false,
			dayOfWeek: 'SU',
			sendTime: '09:00',
			reminderAfterDays: 7,
			maxReminders: 1,
			timezone: 'Africa/Cairo',
		});
	});
});
