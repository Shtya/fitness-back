import { Confidence, confidence, rates, Totals } from './economics';
import { addDays } from './guard';
import { MarketingSettings } from './settings';
import { lang, say as tr } from '../lang';

const CURRENCY_NAMES: Record<string, string> = { EGP: 'جنيه', SAR: 'ريال', AED: 'درهم', QAR: 'ريال قطري', MAD: 'درهم مغربي', USD: 'دولار', EUR: 'يورو', GBP: 'إسترليني' };

export type Advice = {
	code: string;
	action: 'wait' | 'fix' | 'pause' | 'raise' | 'keep';
	stage: 'measurement' | 'delivery' | 'clicks' | 'page' | 'reply' | 'closing' | 'none';
	problem: string;
	evidence: string;
	suggestion: string;
	risk: string;
	confidence: Confidence;
	dataSize: { days: number; clicks: number; impressions: number; purchases: number };
	reviewOn: string;
};

export type DiagnoseInput = {
	totals: Totals;
	settings: MarketingSettings;
	today: string;
	profitPerSaleMinor: number | null;
	maxCpaMinor: number | null;
	currency: string;
	/** Null when no tracking was set up at all, so it cannot be called broken. */
	trackingWorks: boolean | null;
	saleHappensOn: 'site' | 'chat' | 'other';
	avgReplyMinutes?: number | null;
	inLearning?: boolean;
	overCap?: boolean;
};

/**
 * One recommendation, in the fixed order: measurement → delivery → clicks → page → reply speed → closing.
 * An earlier broken stage makes the later numbers meaningless, so the first problem found wins.
 */
export function diagnose(input: DiagnoseInput): Advice {
	const { totals: t, settings: s } = input;
	const r = rates(t, input.profitPerSaleMinor);
	const level = confidence(t, s);
	const money = (minor: number | null) => (minor === null ? tr('مفيش بيانات', 'No data') : `${(minor / 100).toLocaleString('en-US', { maximumFractionDigits: Math.abs(minor) < 10_000 ? 2 : 0 })} ${(lang() === 'ar' && CURRENCY_NAMES[input.currency]) || input.currency}`);
	type Part = Pick<Advice, 'code' | 'action' | 'stage' | 'problem' | 'evidence' | 'suggestion'> & { risk?: string; reviewIn?: number };
	const say = ({ reviewIn = 3, risk = tr('مفيش.', 'None.'), ...rest }: Part): Advice => ({
		...rest,
		risk,
		confidence: level,
		dataSize: { days: t.days, clicks: t.clicks, impressions: t.impressions, purchases: t.purchases },
		reviewOn: addDays(input.today, reviewIn),
	});

	if (input.overCap)
		return say({ code: 'over_cap', action: 'pause', stage: 'delivery', problem: tr('الصرف عدى السقف اللي حددته.', 'Spending went over the cap you set.'), evidence: tr(`اتصرف ${money(t.spendMinor)} في الفترة دي.`, `${money(t.spendMinor)} was spent in this period.`), suggestion: tr('وقّف الحملة دلوقتي وراجع الميزانية.', 'Pause the campaign now and review the budget.'), risk: tr('الإعلانات هتقف، والحملة ممكن تتعلم من جديد لما ترجع.', 'The ads stop, and the campaign may start learning again when it comes back.'), reviewIn: 0 });

	if (level !== 'none' && input.trackingWorks === false && (t.clicks >= 20 || t.spendMinor > 0))
		return say({ code: 'tracking_broken', action: 'fix', stage: 'measurement', problem: tr('القياس مش شغال، فأرقام البيع مش مضمونة.', 'Tracking is not working, so the sales numbers cannot be trusted.'), evidence: tr(`${t.clicks} ضغطة، ومفيش أي حدث وصل من موقعك.`, `${t.clicks} clicks, and no event arrived from your website.`), suggestion: tr('صلّح القياس من تبويب الربط قبل أي قرار على الحملة.', 'Fix tracking in the Connect tab before any decision on the campaign.'), risk: tr('أي قرار دلوقتي هيبقى على أرقام ناقصة.', 'Any decision now would rest on missing numbers.'), reviewIn: 1 });

	if (level === 'none')
		return say({ code: 'no_data', action: 'wait', stage: 'delivery', problem: tr('لسه مفيش بيانات كفاية.', 'Not enough data yet.'), evidence: tr('ما وصلناش أي ظهور أو صرف في الفترة دي.', 'No impressions or spend arrived in this period.'), suggestion: tr('لو الحملة شغالة، استنى يوم وحدّث. لو متوقفة، ده طبيعي.', 'If the campaign is running, wait a day and refresh. If it is paused, this is normal.'), reviewIn: 1 });

	if (level === 'low')
		return say({ code: 'wait_data', action: 'wait', stage: 'none', problem: tr('البيانات لسه قليلة على حكم.', 'Too little data to judge yet.'), evidence: tr(`عدد الأيام ${t.days} وعدد الضغطات ${t.clicks}. محتاجين على الأقل ${s.minDaysForVerdict} أيام و${s.minClicksForVerdict} ضغطة و${s.minImpressionsForVerdict} ظهور.`, `${t.days} days and ${t.clicks} clicks. We need at least ${s.minDaysForVerdict} days, ${s.minClicksForVerdict} clicks and ${s.minImpressionsForVerdict} impressions.`), suggestion: tr('سيب الحملة زي ما هي.', 'Leave the campaign as it is.'), risk: tr('التعديل بدري بيرجع التعلم من الأول.', 'Changing it early restarts the learning.'), reviewIn: Math.max(1, s.minDaysForVerdict - t.days) });

	if (r.ctrPct !== null && r.ctrPct < s.lowCtrPct)
		return say({ code: 'low_ctr', action: 'fix', stage: 'clicks', problem: tr('ناس كتير بتشوف الإعلان وقليل بيضغط.', 'Many people see the ad, but few click.'), evidence: tr(`نسبة الضغط ${r.ctrPct}%، وحدك الأدنى ${s.lowCtrPct}%.`, `Click rate is ${r.ctrPct}%, and your minimum is ${s.lowCtrPct}%.`), suggestion: tr('جرّب أول جملة وصورة مختلفين. غيّر حاجة واحدة بس عشان تعرف السبب.', 'Try a different first line and picture. Change one thing at a time so you know the cause.'), risk: tr('الإعلان الجديد محتاج أيام لحد ما يتقيّم.', 'A new ad needs a few days before it can be judged.'), reviewIn: 4 });

	if (input.saleHappensOn === 'site') {
		if (r.landingRatePct !== null && r.landingRatePct < s.lowLandingRatePct)
			return say({ code: 'slow_page', action: 'fix', stage: 'page', problem: tr('ناس بتضغط والصفحة ما بتفتحش معاهم.', 'People click, but the page does not open for them.'), evidence: tr(`${r.landingRatePct}% بس من اللي ضغطوا وصلوا للصفحة.`, `Only ${r.landingRatePct}% of those who clicked reached the page.`), suggestion: tr('افتح الصفحة من موبايل على نت الشريحة وشوف سرعتها، وراجع اللينك.', 'Open the page on a phone using mobile data, check its speed, and check the link.') });
		if (r.conversionPct !== null && r.conversionPct < s.lowConversionPct && t.landingViews >= s.minClicksForVerdict)
			return say({ code: 'page_not_selling', action: 'fix', stage: 'page', problem: tr('الناس بتدخل الصفحة ومش بتشتري.', 'People visit the page but do not buy.'), evidence: tr(`${t.purchases} بيعة من ${t.landingViews} زيارة (${r.conversionPct}%).`, `${t.purchases} sales from ${t.landingViews} visits (${r.conversionPct}%).`), suggestion: tr('خلي أول الصفحة نفس وعد الإعلان، ووضّح السعر وخطوة الشراء.', 'Make the top of the page match the ad\'s promise, and make the price and buying step clear.'), reviewIn: 5 });
	} else {
		if (t.leads + t.purchases > 0 && input.avgReplyMinutes != null && input.avgReplyMinutes > 60)
			return say({ code: 'slow_reply', action: 'fix', stage: 'reply', problem: tr('الرد على العملاء بطيء.', 'Replies to customers are slow.'), evidence: tr(`متوسط أول رد ${Math.round(input.avgReplyMinutes)} دقيقة.`, `The first reply takes ${Math.round(input.avgReplyMinutes)} minutes on average.`), suggestion: tr('رد في أول ربع ساعة في مواعيد شغلك، وجهّز رد أول ثابت.', 'Reply within 15 minutes during your working hours, and prepare a standard first reply.') });
		if (t.leads >= 20 && t.purchases === 0)
			return say({ code: 'not_closing', action: 'fix', stage: 'closing', problem: tr('عملاء كتير بيكلموك ومفيش بيع.', 'Many leads contact you, but there are no sales.'), evidence: tr(`${t.leads} عميل محتمل و0 بيعة.`, `${t.leads} leads and 0 sales.`), suggestion: tr('اقرا آخر 10 محادثات واكتب سبب الرفض في كل واحدة، وعدّل العرض على أكتر سبب متكرر.', 'Read the last 10 chats, write down why each said no, and adjust the offer for the most common reason.'), reviewIn: 5 });
	}

	const max = input.maxCpaMinor;
	if (max && t.purchases === 0 && t.spendMinor >= max * 3)
		return say({ code: 'spend_no_sale', action: 'pause', stage: 'closing', problem: tr('الحملة صرفت ومفيش ولا بيعة.', 'The campaign spent money with no sales.'), evidence: tr(`اتصرف ${money(t.spendMinor)}، يعني 3 أضعاف أقصى تكلفة للبيعة (${money(max)}) أو أكتر.`, `${money(t.spendMinor)} was spent, 3 times your maximum cost per sale (${money(max)}) or more.`), suggestion: tr('وقّف الحملة وراجع العرض والصفحة.', 'Pause the campaign and review the offer and the page.'), risk: tr('ممكن يكون في مبيعات ما اتسجلتش. راجع الطلبات الأول.', 'Some sales may not have been recorded. Check your orders first.'), reviewIn: 2 });
	if (max && r.cpaMinor !== null && r.cpaMinor > max)
		return say({ code: 'cpa_high', action: input.inLearning ? 'wait' : 'pause', stage: 'closing', problem: tr('البيعة بتتكلف أكتر من المسموح.', 'Each sale costs more than allowed.'), evidence: tr(`تكلفة البيعة ${money(r.cpaMinor)}، وأقصى رقم عندك ${money(max)}.`, `Cost per sale is ${money(r.cpaMinor)}, and your maximum is ${money(max)}.`), suggestion: input.inLearning ? tr('الحملة لسه بتتعلم. استنى لحد ميعاد المراجعة.', 'The campaign is still learning. Wait until the review date.') : tr('وقّف الحملة لحد ما تحسّن العرض أو الإعلان.', 'Pause the campaign until you improve the offer or the ad.'), risk: tr('الإيقاف بيقلل المبيعات في الأول.', 'Pausing lowers sales at first.') });
	if (max && r.cpaMinor !== null && r.cpaMinor <= max * 0.8 && t.purchases >= 10 && !input.inLearning)
		return say({ code: 'can_raise', action: 'raise', stage: 'none', problem: tr('الحملة كسبانة وفي مساحة تكبر.', 'The campaign is profitable and has room to grow.'), evidence: tr(`تكلفة البيعة ${money(r.cpaMinor)} وأقصى رقم ${money(max)}، على ${t.purchases} بيعة.`, `Cost per sale ${money(r.cpaMinor)}, maximum ${money(max)}, over ${t.purchases} sales.`), suggestion: tr(`زوّد الميزانية بحد أقصى ${s.maxBudgetRaisePct}% وراجع بعد 4 أيام.`, `Raise the budget by at most ${s.maxBudgetRaisePct}% and review after 4 days.`), risk: tr('تكلفة البيعة ممكن تزيد مع الميزانية الأكبر.', 'Cost per sale may rise with a bigger budget.'), reviewIn: 4 });
	return say({ code: 'keep', action: 'keep', stage: 'none', problem: tr('مفيش مشكلة واضحة.', 'No clear problem.'), evidence: max && r.cpaMinor !== null ? tr(`تكلفة البيعة ${money(r.cpaMinor)} وأقصى رقم ${money(max)}.`, `Cost per sale ${money(r.cpaMinor)}, maximum ${money(max)}.`) : tr(`${t.clicks} ضغطة، ونسبة الضغط ${r.ctrPct ?? 0}%.`, `${t.clicks} clicks, click rate ${r.ctrPct ?? 0}%.`), suggestion: tr('سيبها زي ما هي.', 'Leave it as it is.'), reviewIn: 4 });
}
