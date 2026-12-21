import { createHash } from 'crypto';
import { isSupportedCurrency, MarketingSettings } from './settings';
import { say } from '../lang';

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

	if (!isSupportedCurrency(input.accountCurrency)) add('currency_unsupported', say(`عملة الحساب (${input.accountCurrency || 'مش معروفة'}) مش مدعومة هنا، فمش هنقدر نحسب الحد بأمان.`, `The account currency (${input.accountCurrency || 'unknown'}) is not supported here, so the cap cannot be checked safely.`));
	else if (input.accountCurrency.toUpperCase() !== s.currency) add('currency_mismatch', say(`سقف الصرف متسجل بـ${s.currency} وحساب الإعلانات بـ${input.accountCurrency}. وحّد العملة في الإعدادات الأول.`, `The spending cap is in ${s.currency} and the ad account is in ${input.accountCurrency}. Make the currency the same in settings first.`));
	if (!s.dailyCapMinor) add('no_daily_cap', say('حدد سقف الصرف اليومي في الإعدادات الأول.', 'Set the daily spending cap in settings first.'));
	if (!s.monthlyCapMinor) add('no_monthly_cap', say('حدد سقف الصرف الشهري في الإعدادات الأول.', 'Set the monthly spending cap in settings first.'));
	if (!Number.isInteger(next.dailyMinor) || next.dailyMinor <= 0) add('bad_budget', say('الميزانية اليومية لازم تكون رقم أكبر من صفر.', 'The daily budget must be a number above zero.'));
	if (input.spentThisMonthMinor === null) add('spend_unknown', say('مش قادرين نعرف اتصرف كام الشهر ده، فمش هنشغل حاجة لحد ما الأرقام توصل.', 'We cannot tell how much was spent this month, so nothing starts until the numbers arrive.'));
	if (next.endsOn && next.endsOn < today) add('ended', say('تاريخ نهاية الحملة عدى.', 'The campaign end date has passed.'));
	const others = input.active.filter(c => c.id !== next.id);
	for (const c of others) if (c.dailyMinor === null) add('unknown_budget', say(`الحملة "${c.name}" شغالة ومش عارفين ميزانيتها اليومية. راجعها في مدير الإعلانات الأول.`, `The campaign "${c.name}" is running and its daily budget is unknown. Check it in Ads Manager first.`));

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

	if (s.dailyCapMinor && maxDayMinor > s.dailyCapMinor) add('over_daily_cap', say('أقصى صرف ممكن في اليوم أعلى من السقف اليومي اللي حددته.', 'The most that could be spent in a day is above your daily cap.'));
	if (s.monthlyCapMinor && maxMonthMinor > s.monthlyCapMinor) add('over_monthly_cap', say('أقصى صرف متوقع لآخر الشهر أعلى من السقف الشهري اللي حددته.', 'The most expected spend by month end is above your monthly cap.'));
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
	if (!approval) return say('مفيش موافقة على العملية دي.', 'There is no approval for this action.');
	if (approval.status !== 'pending') return say('الموافقة دي اتستخدمت أو اتلغت قبل كده. اطلب واحدة جديدة.', 'This approval was already used or cancelled. Ask for a new one.');
	if (new Date(approval.expires_at).getTime() <= now.getTime()) return say('وقت الموافقة خلص. راجع التفاصيل واطلب واحدة جديدة.', 'The approval expired. Review the details and ask for a new one.');
	if (approval.payload_hash !== payloadHash(currentPayload)) return say('تفاصيل الحملة اتغيرت بعد ما راجعتها. راجعها تاني قبل ما توافق.', 'The campaign details changed after you reviewed them. Review again before approving.');
	return null;
}

/** Raises are small and wait for the learning period. Cuts are always allowed. */
export function editProblem(input: { launchedAt: Date | string | null; oldDailyMinor: number; newDailyMinor: number; settings: MarketingSettings; now?: Date }): string | null {
	const { oldDailyMinor: a, newDailyMinor: b, settings: s } = input;
	if (!Number.isInteger(b) || b <= 0) return say('الميزانية الجديدة لازم تكون رقم أكبر من صفر.', 'The new budget must be a number above zero.');
	if (b === a) return say('الميزانية دي هي نفس الميزانية الحالية.', 'This is the same as the current budget.');
	if (b < a) return null;
	if (((b - a) / a) * 100 > s.maxBudgetRaisePct + 1e-9) return say(`أقصى زيادة في المرة الواحدة ${s.maxBudgetRaisePct}%. زوّد على مراحل.`, `The largest raise at one time is ${s.maxBudgetRaisePct}%. Raise it in steps.`);
	const age = input.launchedAt ? ((input.now || new Date()).getTime() - new Date(input.launchedAt).getTime()) / DAY : 0;
	if (age < s.learningDays) return say(`الحملة لسه في فترة التعلم (${s.learningDays} أيام). استنى قبل ما تزود.`, `The campaign is still learning (${s.learningDays} days). Wait before raising it.`);
	return null;
}
