export const REPORT_DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'] as const;
export const DEFAULT_REPORT_ZONE = 'Africa/Cairo';

const DAY = 86_400_000;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export type ReportSchedule = {
	enabled: boolean;
	dayOfWeek: (typeof REPORT_DAYS)[number];
	sendTime: string;
	reminderAfterDays: number;
	maxReminders: number;
	initialMessage: string;
	reminderMessage: string;
	timezone: string;
};

export type DueStep = {
	/** Local date (YYYY-MM-DD) of the weekly request this step belongs to. */
	cycle: string;
	/** 0 = the weekly request, 1..n = reminders. */
	step: number;
	/** How long ago the step was due. */
	lateMs: number;
	/** The start of the request day: a report sent since then answers this cycle. */
	since: Date;
};

const isZone = (zone: unknown): zone is string => {
	if (typeof zone !== 'string' || !zone) return false;
	try {
		new Intl.DateTimeFormat('en-US', { timeZone: zone });
		return true;
	} catch {
		return false;
	}
};

const whole = (value: unknown, min: number, max: number, fallback: number) => {
	const n = Math.round(Number(value));
	return Number.isFinite(n) && value !== null && value !== '' ? Math.min(max, Math.max(min, n)) : fallback;
};

const text = (value: unknown) => (typeof value === 'string' ? value.trim().slice(0, 2000) : '');

export function normalizeSchedule(raw: any): ReportSchedule {
	const n = raw && typeof raw === 'object' ? raw : {};
	return {
		enabled: n.enabled === true,
		dayOfWeek: REPORT_DAYS.includes(n.dayOfWeek) ? n.dayOfWeek : 'SU',
		sendTime: TIME_RE.test(n.sendTime) ? n.sendTime : '09:00',
		reminderAfterDays: whole(n.reminderAfterDays, 1, 7, 2),
		maxReminders: whole(n.maxReminders, 1, 10, 3),
		initialMessage: text(n.initialMessage),
		reminderMessage: text(n.reminderMessage),
		timezone: isZone(n.timezone) ? n.timezone : DEFAULT_REPORT_ZONE,
	};
}

/** The wall clock in `zone`, written as if it were UTC, so days and hours can be added plainly. */
function wallClock(now: Date, zone: string) {
	const parts = Object.fromEntries(
		new Intl.DateTimeFormat('en-US', {
			timeZone: zone,
			hourCycle: 'h23',
			year: 'numeric',
			month: '2-digit',
			day: '2-digit',
			hour: '2-digit',
			minute: '2-digit',
			second: '2-digit',
		})
			.formatToParts(now)
			.map(p => [p.type, p.value]),
	);
	return Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
}

/** The latest step whose time has come. Reminders stop when the next weekly request begins. */
export function dueStep(schedule: ReportSchedule, now: Date): DueStep {
	const local = wallClock(now, schedule.timezone);
	const midnight = Math.floor(local / DAY) * DAY;
	const [h, m] = schedule.sendTime.split(':').map(Number);
	const back = (new Date(midnight).getUTCDay() - REPORT_DAYS.indexOf(schedule.dayOfWeek) + 7) % 7;
	let day = midnight - back * DAY;
	const offset = (h * 60 + m) * 60_000;
	if (day + offset > local) day -= 7 * DAY;

	let step = 0;
	for (let k = 1; k <= schedule.maxReminders; k++) {
		const days = k * schedule.reminderAfterDays;
		if (days >= 7 || day + days * DAY + offset > local) break;
		step = k;
	}
	return {
		cycle: new Date(day).toISOString().slice(0, 10),
		step,
		lateMs: local - (day + step * schedule.reminderAfterDays * DAY + offset),
		since: new Date(now.getTime() - (local - day)),
	};
}

export const sameTiming = (a: ReportSchedule, b: ReportSchedule) =>
	a.enabled === b.enabled &&
	a.dayOfWeek === b.dayOfWeek &&
	a.sendTime === b.sendTime &&
	a.reminderAfterDays === b.reminderAfterDays &&
	a.maxReminders === b.maxReminders &&
	a.timezone === b.timezone;
