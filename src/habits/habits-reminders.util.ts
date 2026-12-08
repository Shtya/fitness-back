/**
 * Habit reminders (kept free of Nest for tests): what the Habits chat should say right now.
 *
 * Each minute the scheduler asks `dueHabitAlerts` for every tracker. In the user's own timezone:
 *  - a morning digest ("you have N habits today") once a day, at 07:00 or the first reminder
 *    of the day if that is earlier;
 *  - for each habit with a reminder time that is planned today and not yet done / skipped,
 *    up to `times` alerts, `gap` minutes apart. Checking the habit stops the rest;
 *  - heads-ups before that time when the habit asks for them (`before.hours` early, then every
 *    `before.every` minutes until the time): "2 hours left until …". Same day only.
 * Input is the Habits chat list (`routines`), not the tracker. Only users with at least one reminder time get anything, so nobody is notified unasked.
 */

import { cleanRemind } from './habits.util';

export const DIGEST_MIN = 7 * 60;
/** An alert this late (server down, laptop asleep) is recorded as sent but not pushed. */
export const STALE_MIN = 180;
export const FEED_MAX = 300;
export const FEED_DAYS = 45;
/** A heads-up this late is dropped from the push (still recorded), it would be misleading. */
export const BEFORE_STALE_MIN = 15;

export type HabitSent = { day: string; digest: boolean; counts: Record<string, number> };
export type HabitFeedItem = {
	id: string;
	kind: 'digest' | 'alert' | 'before';
	day: string;
	at: number;
	habitId?: string;
	title?: string;
	icon?: string;
	time?: string;
	n?: number;
	of?: number;
	/** 'before' only: minutes left until the habit's time. */
	left?: number;
	ids?: string[];
};

const pad = (n: number) => String(n).padStart(2, '0');

/** Local day (YYYY-MM-DD) and minute of the day in a timezone; bad zones fall back to Cairo. */
export function localNow(now: Date, tz: string): { day: string; min: number } {
	const zone = validZone(tz) ? tz : 'Africa/Cairo';
	const parts = Object.fromEntries(
		new Intl.DateTimeFormat('en-CA', {
			timeZone: zone,
			year: 'numeric',
			month: '2-digit',
			day: '2-digit',
			hour: '2-digit',
			minute: '2-digit',
			hourCycle: 'h23',
		})
			.formatToParts(now)
			.map(p => [p.type, p.value]),
	);
	return { day: `${parts.year}-${parts.month}-${parts.day}`, min: Number(parts.hour) * 60 + Number(parts.minute) };
}

export function validZone(tz: unknown): tz is string {
	if (typeof tz !== 'string' || !tz || tz.length > 64) return false;
	try {
		new Intl.DateTimeFormat('en', { timeZone: tz });
		return true;
	} catch {
		return false;
	}
}

const toDate = (key: string) => {
	const [y, m, d] = key.split('-').map(Number);
	return Date.UTC(y, m - 1, d);
};
const daysBetween = (a: string, b: string) => Math.round((toDate(b) - toDate(a)) / 86_400_000);
const weekday = (key: string) => new Date(toDate(key)).getUTCDay();
const toMin = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
export const minToTime = (min: number) => `${pad(Math.floor(min / 60) % 24)}:${pad(min % 60)}`;

/** Same rules as the tracker on the page (habits-model.js): planned, not paused, not checked. */
export function isOpenToday(h: Record<string, any>, day: string): boolean {
	if (!h || h.deletedAt || h.archived) return false;
	const start = typeof h.start === 'string' && h.start ? h.start : day;
	if (day < start || (h.end && day > h.end)) return false;
	const s = h.schedule || {};
	if (s.type === 'weekdays' && Array.isArray(s.days) && s.days.length && !s.days.includes(weekday(day))) return false;
	if (s.type === 'interval' && daysBetween(start, day) % Math.max(2, Number(s.every) || 2) !== 0) return false;
	const paused = (Array.isArray(h.pauses) ? h.pauses : []).some((p: any) => p?.from && day >= p.from && (!p.to || day <= p.to));
	const snoozed = Boolean(h.snoozedUntil && day < h.snoozedUntil && day >= (h.snoozedFrom || h.snoozedUntil));
	if (paused || snoozed) return false;
	const e = h.log?.[day];
	return !(e?.s === 'done' || e?.s === 'skip');
}

export function cleanSent(raw: unknown, day: string): HabitSent {
	const s = raw && typeof raw === 'object' ? (raw as Record<string, any>) : {};
	if (s.day !== day) return { day, digest: false, counts: {} };
	const counts: Record<string, number> = {};
	Object.entries(s.counts && typeof s.counts === 'object' ? s.counts : {}).forEach(([k, v]) => {
		if (Number.isFinite(Number(v))) counts[k] = Number(v);
	});
	return { day, digest: Boolean(s.digest), counts };
}

export type DueResult = {
	sent: HabitSent;
	/** New feed items; `push` is false for stale alerts (recorded so they are not repeated). */
	items: (HabitFeedItem & { push: boolean })[];
};

export function dueHabitAlerts(input: { habits: unknown; sent: unknown; tz: string; now: Date }): DueResult {
	const { day, min } = localNow(input.now, input.tz);
	const sent = cleanSent(input.sent, day);
	const habits = (Array.isArray(input.habits) ? input.habits : []).filter(h => h && typeof h === 'object') as Record<string, any>[];
	const withTime = habits.filter(h => !h.deletedAt && !h.archived && cleanRemind(h.remind).time);
	const items: DueResult['items'] = [];
	if (!withTime.length) return { sent, items };
	const at = input.now.getTime();
	const open = habits.filter(h => isOpenToday(h, day));

	const firstToday = open
		.map(h => cleanRemind(h.remind).time)
		.filter(Boolean)
		.map(toMin)
		.sort((a, b) => a - b)[0];
	const digestAt = Math.min(DIGEST_MIN, firstToday ?? DIGEST_MIN);
	if (!sent.digest && min >= digestAt) {
		sent.digest = true;
		if (open.length) {
			items.push({ id: `d_${day}`, kind: 'digest', day, at, ids: open.map(h => String(h.id)), push: min - digestAt <= STALE_MIN });
		}
	}

	open.forEach(h => {
		const r = cleanRemind(h.remind);
		if (!r.time) return;
		const base = toMin(r.time);
		const id0 = String(h.id);

		// Heads-ups before the time (only until the time itself; then the alerts below take over).
		const points = beforePoints(base, r.before);
		if (points.length && min < base) {
			let k = -1;
			points.forEach((p, i) => {
				if (min >= p) k = i;
			});
			const key = `b:${id0}`;
			if (k >= 0 && k >= (sent.counts[key] || 0)) {
				sent.counts[key] = k + 1;
				items.push({
					id: `b_${day}_${id0}_${k + 1}`,
					kind: 'before',
					day,
					at,
					habitId: id0,
					title: String(h.title || '').slice(0, 120),
					icon: String(h.icon || '').slice(0, 8),
					time: r.time,
					left: base - points[k],
					n: k + 1,
					of: points.length,
					push: min - points[k] <= BEFORE_STALE_MIN,
				});
			}
		}

		let due = -1;
		for (let k = 0; k < r.times; k += 1) if (min >= base + k * r.gap) due = k;
		const id = String(h.id);
		if (due < 0 || due < (sent.counts[id] || 0)) return;
		sent.counts[id] = due + 1;
		items.push({
			id: `a_${day}_${id}_${due + 1}`,
			kind: 'alert',
			day,
			at,
			habitId: id,
			title: String(h.title || '').slice(0, 120),
			icon: String(h.icon || '').slice(0, 8),
			time: minToTime(base + due * r.gap),
			n: due + 1,
			of: r.times,
			push: min - (base + due * r.gap) <= STALE_MIN,
		});
	});
	return { sent, items };
}

/** Minutes of the day for the heads-ups before `base`: from `hours` early, every `every` minutes, same day only. */
export function beforePoints(base: number, before: { hours: number; every: number }): number[] {
	if (!before?.hours) return [];
	const out: number[] = [];
	const first = base - before.hours * 60;
	for (let p = first; p < base; p += before.every || Infinity) if (p >= 0) out.push(p);
	return out;
}

/** Newest last; drops items older than FEED_DAYS and keeps the last FEED_MAX. */
export function appendFeed(current: unknown, items: HabitFeedItem[], now = Date.now()): HabitFeedItem[] {
	const seen = new Set<string>();
	return [...(Array.isArray(current) ? current : []), ...items]
		.filter((x: any) => x && typeof x.id === 'string' && Number(x.at) > now - FEED_DAYS * 86_400_000)
		.filter((x: any) => (seen.has(x.id) ? false : (seen.add(x.id), true)))
		.slice(-FEED_MAX) as HabitFeedItem[];
}

export function unreadCount(feed: unknown, readAt: number): number {
	return (Array.isArray(feed) ? feed : []).filter((x: any) => Number(x?.at) > (Number(readAt) || 0)).length;
}

/** Push text, in the user's language. */
export function pushText(item: HabitFeedItem, ar: boolean, habitsById: Map<string, Record<string, any>>) {
	if (item.kind === 'digest') {
		const n = item.ids?.length || 0;
		const names = (item.ids || [])
			.map(id => habitsById.get(id))
			.filter(Boolean)
			.slice(0, 4)
			.map(h => `${h!.icon ? `${h!.icon} ` : ''}${h!.title}`)
			.join(' · ');
		return {
			title: ar ? `عندك ${n} ${n === 1 ? 'عادة' : 'عادات'} النهارده` : `You have ${n} habit${n === 1 ? '' : 's'} today`,
			body: names,
		};
	}
	const name = `${item.icon ? `${item.icon} ` : ''}${item.title || ''}`.trim();
	const clock = clock12(item.time || '', ar);
	if (item.kind === 'before') {
		const left = leftText(item.left || 0, ar);
		return {
			title: ar ? `فاضل ${left} على ${name}` : `${name} in ${left}`,
			body: ar ? `ميعادها الساعة ${clock} — خلّي بالك.` : `It's at ${clock} — a heads-up so you don't forget.`,
		};
	}
	const repeat = (item.of || 1) > 1 ? (ar ? ` (تذكير ${item.n} من ${item.of})` : ` (reminder ${item.n} of ${item.of})`) : '';
	return {
		title: ar ? `حان وقت ${name}` : `Time for ${name}`,
		body: (ar ? `الساعة ${clock} — علّم عليها لما تخلّصها.` : `It's ${clock} — check it off when you're done.`) + repeat,
	};
}

/** 21:30 -> "9:30 PM" / "9:30 م". */
export function clock12(time: string, ar: boolean): string {
	if (!/^\d{2}:\d{2}$/.test(time)) return time;
	const h = Number(time.slice(0, 2));
	const m = time.slice(3, 5);
	const suffix = ar ? (h < 12 ? 'ص' : 'م') : h < 12 ? 'AM' : 'PM';
	return `${h % 12 || 12}:${m} ${suffix}`;
}

/** 150 -> "2 hours 30 min" / "ساعتين ونص". */
export function leftText(min: number, ar: boolean): string {
	const h = Math.floor(min / 60);
	const m = Math.round(min % 60);
	if (!ar) {
		const hs = h ? `${h} hour${h === 1 ? '' : 's'}` : '';
		const ms = m ? `${m} min` : '';
		return [hs, ms].filter(Boolean).join(' ') || '0 min';
	}
	const hs = h === 1 ? 'ساعة' : h === 2 ? 'ساعتين' : h >= 3 && h <= 10 ? `${h} ساعات` : h ? `${h} ساعة` : '';
	if (!m) return hs || 'دقايق';
	if (m === 30) return hs ? `${hs} ونص` : 'نص ساعة';
	return hs ? `${hs} و${m} دقيقة` : `${m} دقيقة`;
}
