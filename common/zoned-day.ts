/** Days as the person lives them: in their own timezone, Cairo when they have none. */

export const DEFAULT_TIMEZONE = 'Africa/Cairo';

export const isYmd = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !isNaN(Date.parse(value + 'T00:00:00Z'));

/** A timezone the runtime knows, or Cairo. */
export function validTimezone(timeZone?: string | null): string {
	if (!timeZone) return DEFAULT_TIMEZONE;
	try {
		new Intl.DateTimeFormat('en-CA', { timeZone });
		return timeZone;
	} catch {
		return DEFAULT_TIMEZONE;
	}
}

/** "YYYY-MM-DD" of a moment in a timezone. */
export function dayIn(moment: Date | string | number, timeZone?: string | null): string {
	const d = new Date(moment);
	if (isNaN(d.getTime())) throw new Error('Invalid date');
	return new Intl.DateTimeFormat('en-CA', { timeZone: validTimezone(timeZone), year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

/** Minutes the timezone is ahead of UTC at that moment. */
function offsetMinutes(at: Date, timeZone: string): number {
	const p = Object.fromEntries(
		new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
			.formatToParts(at)
			.map((x) => [x.type, x.value]),
	);
	const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
	return Math.round((asUtc - Math.floor(at.getTime() / 1000) * 1000) / 60000);
}

/** The local midnight that starts a day, as a moment. */
function startOf(ymd: string, timeZone: string): Date {
	const guess = new Date(ymd + 'T00:00:00Z');
	let start = new Date(guess.getTime() - offsetMinutes(guess, timeZone) * 60000);
	// The offset can differ at the moment itself (a clock change that night).
	start = new Date(guess.getTime() - offsetMinutes(start, timeZone) * 60000);
	return start;
}

/** [start, end) of a local day. */
export function dayBounds(ymd: string, timeZone?: string | null): { start: Date; end: Date } {
	if (!isYmd(ymd)) throw new Error('Invalid date');
	const tz = validTimezone(timeZone);
	const next = new Date(Date.parse(ymd + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10);
	return { start: startOf(ymd, tz), end: startOf(next, tz) };
}
