/**
 * When a reminder or a calendar item rings.
 *
 * The phone runs the same rules (mobile/helpers/occurrences.js), so an alarm it set by itself and
 * the push from here are for the same minute. Change both together.
 */
export type Clock = {
	/** Wall-clock day and time → epoch ms. */
	toMs(dateKey: string, time: string): number;
	/** Epoch ms → wall-clock day and time. */
	parts(ms: number): { dateKey: string; timeKey: string };
};

export type RingSchedule = {
	mode?: string;
	times?: string[] | null;
	daysOfWeek?: string[] | null;
	interval?: { every: number; unit: string } | null;
	prayer?: { name: string; direction: 'before' | 'after'; offsetMin: number } | null;
	startDate?: string | null;
	endDate?: string | null;
	exdates?: string[] | null;
};

type Options = {
	from: number;
	until?: number;
	limit?: number;
	clock: Clock;
	/** The day a schedule without a start date counts from. */
	anchor?: string;
	prayerTime?: (dateKey: string, prayer: string) => string | null | undefined;
};

const DAY = 86_400_000;
const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
const KEY = /^\d{4}-\d{2}-\d{2}/;

export const dayKey = (value: unknown): string | null => {
	const text = value instanceof Date ? value.toISOString() : String(value ?? '');
	return KEY.test(text) ? text.slice(0, 10) : null;
};

const dayNumber = (key: string) => {
	const [y, m, d] = key.split('-').map(Number);
	return Math.round(Date.UTC(y, m - 1, d) / DAY);
};
export const addDays = (key: string, days: number) => new Date((dayNumber(key) + days) * DAY).toISOString().slice(0, 10);
export const weekday = (key: string) => new Date(dayNumber(key) * DAY).getUTCDay();
export const daysBetween = (a: string, b: string) => dayNumber(b) - dayNumber(a);

/** "9:5", "09:05:00" and "9:05 PM" → "09:05"; null when it is not a time. */
export function timeKey(raw: unknown): string | null {
	const m = String(raw ?? '').trim().match(/^(\d{1,2}):(\d{1,2})(?::\d{2})?\s*([AaPp][Mm])?/);
	if (!m) return null;
	let h = Number(m[1]);
	const min = Number(m[2]);
	if (m[3]) h = (h % 12) + (/p/i.test(m[3]) ? 12 : 0);
	if (h > 23 || min > 59) return null;
	return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

const cleanTimes = (times: RingSchedule['times'], fallback: string) => {
	const list = [...new Set((times ?? []).map(timeKey).filter(Boolean) as string[])].sort();
	return list.length ? list : [fallback];
};

export function ringTimes(s: RingSchedule, { from, until = Infinity, limit = 1, clock, anchor, prayerTime }: Options): number[] {
	const out: number[] = [];
	if (!s || limit < 1) return out;
	const mode = s.mode || 'daily';
	const today = clock.parts(from).dateKey;
	const start = dayKey(s.startDate);
	const base = start ?? dayKey(anchor) ?? today;
	const end = dayKey(s.endDate);
	const skipped = new Set((s.exdates ?? []).map(dayKey));
	const add = (ms: number) => {
		if (ms >= from && ms <= until) out.push(ms);
		return out.length >= limit || ms > until;
	};

	if (mode === 'once') {
		if (!start) return out;
		for (const t of cleanTimes(s.times, '09:00')) if (add(clock.toMs(start, t))) break;
		return out;
	}

	const everyDays = mode === 'interval' && s.interval?.unit === 'day' ? Math.max(1, Math.floor(Number(s.interval.every) || 1)) : 0;
	if (mode === 'interval' && !everyDays) {
		if (!s.interval) return out;
		const step = Math.max(1, Number(s.interval.every) || 1) * (s.interval.unit === 'minute' ? 60_000 : 3_600_000);
		const first = clock.toMs(base, cleanTimes(s.times, '08:00')[0]);
		let at = first >= from ? first : first + Math.ceil((from - first) / step) * step;
		for (let i = 0; i < 20_000; i++, at += step) {
			const key = clock.parts(at).dateKey;
			if (end && key > end) break;
			if (skipped.has(key)) continue;
			if (add(at)) break;
		}
		return out;
	}

	const first = start && start > today ? start : today;
	const monthDay = Number(base.slice(8, 10));
	const horizon = mode === 'monthly' ? 800 : everyDays ? Math.max(400, everyDays * 2) : 400;
	for (let i = 0; i < horizon; i++) {
		const key = addDays(first, i);
		if (end && key > end) break;
		if (clock.toMs(key, '00:00') > until) break;
		if (skipped.has(key)) continue;
		if (everyDays && (daysBetween(base, key) < 0 || daysBetween(base, key) % everyDays)) continue;
		if (mode === 'weekly' && s.daysOfWeek?.length && !s.daysOfWeek.includes(WEEKDAYS[weekday(key)])) continue;
		if (mode === 'monthly') {
			// The 31st rings on the last day of a shorter month.
			const last = new Date(Date.UTC(Number(key.slice(0, 4)), Number(key.slice(5, 7)), 0)).getUTCDate();
			if (Number(key.slice(8, 10)) !== Math.min(monthDay, last)) continue;
		}
		if (mode === 'prayer') {
			const t = timeKey(s.prayer && prayerTime?.(key, s.prayer.name));
			if (!t) continue;
			const offset = (Number(s.prayer.offsetMin) || 0) * 60_000 * (s.prayer.direction === 'before' ? -1 : 1);
			if (add(clock.toMs(key, t) + offset)) break;
			continue;
		}
		let done = false;
		for (const t of everyDays ? cleanTimes(s.times, '08:00').slice(0, 1) : cleanTimes(s.times, '09:00')) {
			done = add(clock.toMs(key, t));
			if (done) break;
		}
		if (done) break;
	}
	return out;
}

/** Whether a calendar item is on that day: the rules of the calendar grid (0 = Sunday in recurrenceDays). */
export function itemIsOn(
	item: { startDate?: unknown; recurrence?: string; recurrenceInterval?: number; recurrenceDays?: number[] },
	key: string,
): boolean {
	const start = dayKey(item.startDate);
	if (!start || !dayKey(key) || key < start) return false;
	const every = Math.max(1, Number(item.recurrenceInterval) || 1);
	const diff = daysBetween(start, key);
	switch (item.recurrence || 'none') {
		case 'none':
			return diff === 0;
		case 'daily':
		case 'every_x_days':
			return diff % every === 0;
		case 'weekly':
			return diff % (7 * every) === 0;
		case 'monthly':
			return key.slice(8, 10) === start.slice(8, 10);
		case 'custom':
			return !!item.recurrenceDays?.includes(weekday(key));
		default:
			return false;
	}
}

const formatters = new Map<string, Intl.DateTimeFormat>();

export function isTimeZone(zone: unknown): zone is string {
	if (!zone || typeof zone !== 'string') return false;
	try {
		new Intl.DateTimeFormat('en', { timeZone: zone });
		return true;
	} catch {
		return false;
	}
}

export function zoneClock(zone: string): Clock {
	let format = formatters.get(zone);
	if (!format) {
		format = new Intl.DateTimeFormat('en-CA', {
			timeZone: zone,
			year: 'numeric',
			month: '2-digit',
			day: '2-digit',
			hour: '2-digit',
			minute: '2-digit',
			hourCycle: 'h23',
		});
		formatters.set(zone, format);
	}
	const parts = (ms: number) => {
		const p: Record<string, string> = {};
		for (const { type, value } of format.formatToParts(ms)) p[type] = value;
		return { dateKey: `${p.year}-${p.month}-${p.day}`, timeKey: `${p.hour}:${p.minute}` };
	};
	const asUtc = (key: string, time: string) => dayNumber(key) * DAY + (Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5))) * 60_000;
	return {
		parts,
		toMs(key, time) {
			const wanted = asUtc(key, time);
			let ms = wanted;
			// Twice: the first guess can be on the other side of a clock change.
			for (let i = 0; i < 2; i++) {
				const seen = parts(ms);
				ms += wanted - asUtc(seen.dateKey, seen.timeKey);
			}
			return ms;
		},
	};
}

/** "10:00 PM" – "07:00 AM", across midnight or not. */
export function inQuietHours(quiet: { start?: string; end?: string } | null | undefined, now: string): boolean {
	const start = timeKey(quiet?.start);
	const end = timeKey(quiet?.end);
	if (!start || !end || start === end) return false;
	return start < end ? now >= start && now < end : now >= start || now < end;
}
