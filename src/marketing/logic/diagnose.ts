import { Confidence, confidence, rates, Totals } from './economics';
import { addDays } from './guard';
import { MarketingSettings } from './settings';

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
	const money = (minor: number | null) => (minor === null ? 'مفيش بيانات' : `${(minor / 100).toLocaleString('en-US', { maximumFractionDigits: Math.abs(minor) < 10_000 ? 2 : 0 })} ${CURRENCY_NAMES[input.currency] || input.currency}`);
	type Part = Pick<Advice, 'code' | 'action' | 'stage' | 'problem' | 'evidence' | 'suggestion'> & { risk?: string; reviewIn?: number };
	const say = ({ reviewIn = 3, risk = 'مفيش.', ...rest }: Part): Advice => ({
		...rest,
		risk,
		confidence: level,
		dataSize: { days: t.days, clicks: t.clicks, impressions: t.impressions, purchases: t.purchases },
		reviewOn: addDays(input.today, reviewIn),
	});

	if (input.overCap)
		return say({ code: 'over_cap', action: 'pause', stage: 'delivery', problem: 'الصرف عدى السقف اللي حددته.', evidence: `اتصرف ${money(t.spendMinor)} في الفترة دي.`, suggestion: 'وقّف الحملة دلوقتي وراجع الميزانية.', risk: 'الإعلانات هتقف، والحملة ممكن تتعلم من جديد لما ترجع.', reviewIn: 0 });

	if (level !== 'none' && input.trackingWorks === false && (t.clicks >= 20 || t.spendMinor > 0))
		return say({ code: 'tracking_broken', action: 'fix', stage: 'measurement', problem: 'القياس مش شغال، فأرقام البيع مش مضمونة.', evidence: `${t.clicks} ضغطة، ومفيش أي حدث وصل من موقعك.`, suggestion: 'صلّح القياس من تبويب الربط قبل أي قرار على الحملة.', risk: 'أي قرار دلوقتي هيبقى على أرقام ناقصة.', reviewIn: 1 });

	if (level === 'none')
		return say({ code: 'no_data', action: 'wait', stage: 'delivery', problem: 'لسه مفيش بيانات كفاية.', evidence: 'ما وصلناش أي ظهور أو صرف في الفترة دي.', suggestion: 'لو الحملة شغالة، استنى يوم وحدّث. لو متوقفة، ده طبيعي.', reviewIn: 1 });

	if (level === 'low')
		return say({ code: 'wait_data', action: 'wait', stage: 'none', problem: 'البيانات لسه قليلة على حكم.', evidence: `عدد الأيام ${t.days} وعدد الضغطات ${t.clicks}. محتاجين على الأقل ${s.minDaysForVerdict} أيام و${s.minClicksForVerdict} ضغطة و${s.minImpressionsForVerdict} ظهور.`, suggestion: 'سيب الحملة زي ما هي.', risk: 'التعديل بدري بيرجع التعلم من الأول.', reviewIn: Math.max(1, s.minDaysForVerdict - t.days) });

	if (r.ctrPct !== null && r.ctrPct < s.lowCtrPct)
		return say({ code: 'low_ctr', action: 'fix', stage: 'clicks', problem: 'ناس كتير بتشوف الإعلان وقليل بيضغط.', evidence: `نسبة الضغط ${r.ctrPct}%، وحدك الأدنى ${s.lowCtrPct}%.`, suggestion: 'جرّب أول جملة وصورة مختلفين. غيّر حاجة واحدة بس عشان تعرف السبب.', risk: 'الإعلان الجديد محتاج أيام لحد ما يتقيّم.', reviewIn: 4 });

	if (input.saleHappensOn === 'site') {
		if (r.landingRatePct !== null && r.landingRatePct < s.lowLandingRatePct)
			return say({ code: 'slow_page', action: 'fix', stage: 'page', problem: 'ناس بتضغط والصفحة ما بتفتحش معاهم.', evidence: `${r.landingRatePct}% بس من اللي ضغطوا وصلوا للصفحة.`, suggestion: 'افتح الصفحة من موبايل على نت الشريحة وشوف سرعتها، وراجع اللينك.' });
		if (r.conversionPct !== null && r.conversionPct < s.lowConversionPct && t.landingViews >= s.minClicksForVerdict)
			return say({ code: 'page_not_selling', action: 'fix', stage: 'page', problem: 'الناس بتدخل الصفحة ومش بتشتري.', evidence: `${t.purchases} بيعة من ${t.landingViews} زيارة (${r.conversionPct}%).`, suggestion: 'خلي أول الصفحة نفس وعد الإعلان، ووضّح السعر وخطوة الشراء.', reviewIn: 5 });
	} else {
		if (t.leads + t.purchases > 0 && input.avgReplyMinutes != null && input.avgReplyMinutes > 60)
			return say({ code: 'slow_reply', action: 'fix', stage: 'reply', problem: 'الرد على العملاء بطيء.', evidence: `متوسط أول رد ${Math.round(input.avgReplyMinutes)} دقيقة.`, suggestion: 'رد في أول ربع ساعة في مواعيد شغلك، وجهّز رد أول ثابت.' });
		if (t.leads >= 20 && t.purchases === 0)
			return say({ code: 'not_closing', action: 'fix', stage: 'closing', problem: 'عملاء كتير بيكلموك ومفيش بيع.', evidence: `${t.leads} عميل محتمل و0 بيعة.`, suggestion: 'اقرا آخر 10 محادثات واكتب سبب الرفض في كل واحدة، وعدّل العرض على أكتر سبب متكرر.', reviewIn: 5 });
	}

	const max = input.maxCpaMinor;
	if (max && t.purchases === 0 && t.spendMinor >= max * 3)
		return say({ code: 'spend_no_sale', action: 'pause', stage: 'closing', problem: 'الحملة صرفت ومفيش ولا بيعة.', evidence: `اتصرف ${money(t.spendMinor)}، يعني 3 أضعاف أقصى تكلفة للبيعة (${money(max)}) أو أكتر.`, suggestion: 'وقّف الحملة وراجع العرض والصفحة.', risk: 'ممكن يكون في مبيعات ما اتسجلتش. راجع الطلبات الأول.', reviewIn: 2 });
	if (max && r.cpaMinor !== null && r.cpaMinor > max)
		return say({ code: 'cpa_high', action: input.inLearning ? 'wait' : 'pause', stage: 'closing', problem: 'البيعة بتتكلف أكتر من المسموح.', evidence: `تكلفة البيعة ${money(r.cpaMinor)}، وأقصى رقم عندك ${money(max)}.`, suggestion: input.inLearning ? 'الحملة لسه بتتعلم. استنى لحد ميعاد المراجعة.' : 'وقّف الحملة لحد ما تحسّن العرض أو الإعلان.', risk: 'الإيقاف بيقلل المبيعات في الأول.' });
	if (max && r.cpaMinor !== null && r.cpaMinor <= max * 0.8 && t.purchases >= 10 && !input.inLearning)
		return say({ code: 'can_raise', action: 'raise', stage: 'none', problem: 'الحملة كسبانة وفي مساحة تكبر.', evidence: `تكلفة البيعة ${money(r.cpaMinor)} وأقصى رقم ${money(max)}، على ${t.purchases} بيعة.`, suggestion: `زوّد الميزانية بحد أقصى ${s.maxBudgetRaisePct}% وراجع بعد 4 أيام.`, risk: 'تكلفة البيعة ممكن تزيد مع الميزانية الأكبر.', reviewIn: 4 });
	return say({ code: 'keep', action: 'keep', stage: 'none', problem: 'مفيش مشكلة واضحة.', evidence: max && r.cpaMinor !== null ? `تكلفة البيعة ${money(r.cpaMinor)} وأقصى رقم ${money(max)}.` : `${t.clicks} ضغطة، ونسبة الضغط ${r.ctrPct ?? 0}%.`, suggestion: 'سيبها زي ما هي.', reviewIn: 4 });
}
