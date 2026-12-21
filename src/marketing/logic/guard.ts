import { createHash } from 'crypto';
import { isSupportedCurrency, MarketingSettings } from './settings';

/**
 * The money rules. Nothing else in the module may turn spending on: every activation and
 * every budget raise calls `checkSpend` first, on numbers read from the platform.
 */
export type ActiveCampaign = { id: string; name: string; dailyMinor: number | null; endsOn?: string | null; startsOn?: string | null };
export type SpendProblem = { code: string; message: string };

const DAY = 86_400_000;
const dayNumber = (iso: string) => Math.floor(Date.parse(`${iso}T00:00:00Z`) / DAY);

/** Today in the ad account's own time zone, as YYYY-MM-DD. */
export function todayIn(timezone: string, now = new Date()) {
	return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}
export function addDays(iso: string, days: number) {
	return new Date((dayNumber(iso) + days) * DAY).toISOString().slice(0, 10);
}
export function monthEnd(iso: string) {
	const [y, m] = iso.split('-').map(Number);
	return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}
const daysBetween = (from: string, to: string) => Math.max(0, dayNumber(to) - dayNumber(from) + 1);

export function checkSpend(input: {
	settings: MarketingSettings;
	accountCurrency: string;
	today: string;
	/** Everything running on the account now, including campaigns made outside this app. */
	active: ActiveCampaign[];
	/** The campaign about to run, with its new budget. Replaces the active one with the same id. */
	next: ActiveCampaign;
	/** Null when the platform did not answer: then nothing may start. */
	spentThisMonthMinor: number | null;
}) {
	const { settings: s, today, next } = input;
	const problems: SpendProblem[] = [];
	const add = (code: string, message: string) => problems.push({ code, message });

	if (!isSupportedCurrency(input.accountCurrency)) add('currency_unsupported', `عملة الحساب (${input.accountCurrency || 'مش معروفة'}) مش مدعومة هنا، فمش هنقدر نحسب الحد بأمان.`);
	else if (input.accountCurrency.toUpperCase() !== s.currency) add('currency_mismatch', `سقف الصرف متسجل بـ${s.currency} وحساب الإعلانات بـ${input.accountCurrency}. وحّد العملة في الإعدادات الأول.`);
	if (!s.dailyCapMinor) add('no_daily_cap', 'حدد سقف الصرف اليومي في الإعدادات الأول.');
	if (!s.monthlyCapMinor) add('no_monthly_cap', 'حدد سقف الصرف الشهري في الإعدادات الأول.');
	if (!Number.isInteger(next.dailyMinor) || next.dailyMinor <= 0) add('bad_budget', 'الميزانية اليومية لازم تكون رقم أكبر من صفر.');
	if (input.spentThisMonthMinor === null) add('spend_unknown', 'مش قادرين نعرف اتصرف كام الشهر ده، فمش هنشغل حاجة لحد ما الأرقام توصل.');
	if (next.endsOn && next.endsOn < today) add('ended', 'تاريخ نهاية الحملة عدى.');
	const others = input.active.filter(c => c.id !== next.id);
	for (const c of others) if (c.dailyMinor === null) add('unknown_budget', `الحملة "${c.name}" شغالة ومش عارفين ميزانيتها اليومية. راجعها في مدير الإعلانات الأول.`);

	const running = [...others, next];
	const dailyMinor = running.reduce((sum, c) => sum + (c.dailyMinor || 0), 0);
	const maxDayMinor = Math.ceil(dailyMinor * (1 + s.platformOverspendPct / 100));
	const end = monthEnd(today);
	const restOfMonthMinor = running.reduce((sum, c) => {
		const start = c.startsOn && c.startsOn > today ? c.startsOn : today;
		const stop = c.endsOn && c.endsOn < end ? c.endsOn : end;
		return sum + (c.dailyMinor || 0) * daysBetween(start, stop);
	}, 0);
	// Any single day may overshoot, so one day's overshoot is added on top of the plain total.
	const maxMonthMinor = (input.spentThisMonthMinor || 0) + restOfMonthMinor + (maxDayMinor - dailyMinor);

	if (s.dailyCapMinor && maxDayMinor > s.dailyCapMinor) add('over_daily_cap', 'أقصى صرف ممكن في اليوم أعلى من السقف اليومي اللي حددته.');
	if (s.monthlyCapMinor && maxMonthMinor > s.monthlyCapMinor) add('over_monthly_cap', 'أقصى صرف متوقع لآخر الشهر أعلى من السقف الشهري اللي حددته.');
	return { ok: problems.length === 0, problems, dailyMinor, maxDayMinor, maxMonthMinor, dailyCapMinor: s.dailyCapMinor, monthlyCapMinor: s.monthlyCapMinor };
}

/** Same content, same hash, whatever the key order. */
export function payloadHash(payload: any): string {
	const stable = (v: any): any =>
		Array.isArray(v) ? v.map(stable) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, stable(v[k])])) : v;
	return createHash('sha256').update(JSON.stringify(stable(payload))).digest('hex');
}

/** Why an approval cannot be used, or null when it can. */
export function approvalProblem(approval: any, currentPayload: any, now = new Date()): string | null {
	if (!approval) return 'مفيش موافقة على العملية دي.';
	if (approval.status !== 'pending') return 'الموافقة دي اتستخدمت أو اتلغت قبل كده. اطلب واحدة جديدة.';
	if (new Date(approval.expires_at).getTime() <= now.getTime()) return 'وقت الموافقة خلص. راجع التفاصيل واطلب واحدة جديدة.';
	if (approval.payload_hash !== payloadHash(currentPayload)) return 'تفاصيل الحملة اتغيرت بعد ما راجعتها. راجعها تاني قبل ما توافق.';
	return null;
}

/** Raises are small and wait for the learning period. Cuts are always allowed. */
export function editProblem(input: { launchedAt: Date | string | null; oldDailyMinor: number; newDailyMinor: number; settings: MarketingSettings; now?: Date }): string | null {
	const { oldDailyMinor: a, newDailyMinor: b, settings: s } = input;
	if (!Number.isInteger(b) || b <= 0) return 'الميزانية الجديدة لازم تكون رقم أكبر من صفر.';
	if (b === a) return 'الميزانية دي هي نفس الميزانية الحالية.';
	if (b < a) return null;
	if (((b - a) / a) * 100 > s.maxBudgetRaisePct + 1e-9) return `أقصى زيادة في المرة الواحدة ${s.maxBudgetRaisePct}%. زوّد على مراحل.`;
	const age = input.launchedAt ? ((input.now || new Date()).getTime() - new Date(input.launchedAt).getTime()) / DAY : 0;
	if (age < s.learningDays) return `الحملة لسه في فترة التعلم (${s.learningDays} أيام). استنى قبل ما تزود.`;
	return null;
}
