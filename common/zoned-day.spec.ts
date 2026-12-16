import { dayBounds, dayIn, isYmd, validTimezone } from './zoned-day';

describe('the day in the person\'s timezone', () => {
	it('half past midnight in Cairo is already the next day there', () => {
		// 22:30 UTC on the 15th is 00:30 on the 16th in Cairo (UTC+2 in December).
		expect(dayIn('2026-12-15T22:30:00Z', 'Africa/Cairo')).toBe('2026-12-16');
		expect(dayIn('2026-12-15T22:30:00Z', 'UTC')).toBe('2026-12-15');
	});

	it('no timezone or an unknown one means Cairo', () => {
		expect(validTimezone(null)).toBe('Africa/Cairo');
		expect(validTimezone('Not/AZone')).toBe('Africa/Cairo');
		expect(dayIn('2026-12-15T22:30:00Z', 'Not/AZone')).toBe('2026-12-16');
	});

	it('a Cairo day runs from local midnight to local midnight', () => {
		const { start, end } = dayBounds('2026-12-16', 'Africa/Cairo');
		expect(start.toISOString()).toBe('2026-12-15T22:00:00.000Z');
		expect(end.toISOString()).toBe('2026-12-16T22:00:00.000Z');
	});

	it('summer time in Cairo (UTC+3) and a day with a clock change keep the right length', () => {
		expect(dayBounds('2026-07-01', 'Africa/Cairo').start.toISOString()).toBe('2026-06-30T21:00:00.000Z');
		const { start, end } = dayBounds('2026-03-29', 'Europe/Berlin');
		expect((end.getTime() - start.getTime()) / 3600000).toBe(23);
	});

	it('only real dates are dates', () => {
		expect(isYmd('2026-12-16')).toBe(true);
		expect(isYmd('2026-13-40')).toBe(false);
		expect(isYmd('16/12/2026')).toBe(false);
		expect(() => dayBounds('nope')).toThrow();
	});
});
