import { MarketingSettings } from './settings';

const round = (n: number, digits = 2) => Math.round(n * 10 ** digits) / 10 ** digits;

/** Price − cost = profit, and the most one sale may cost in ads. */
export function unitEconomics(priceMinor: number, costMinor: number, sharePct: number) {
	if (![priceMinor, costMinor, sharePct].every(Number.isFinite) || priceMinor <= 0 || costMinor < 0) return null;
	const profitMinor = Math.round(priceMinor - costMinor);
	return {
		profitMinor,
		marginPct: round((profitMinor / priceMinor) * 100, 1),
		maxCpaMinor: profitMinor > 0 ? Math.floor((profitMinor * sharePct) / 100) : 0,
		breakEvenRoas: profitMinor > 0 ? round(priceMinor / profitMinor, 2) : null,
	};
}

/** How many ad sets the budget can feed: weekly budget ÷ (expected cost per result × 50). */
export function adSetCapacity(weeklyBudgetMinor: number, costPerResultMinor: number, eventsPerWeek = 50) {
	if (!(weeklyBudgetMinor > 0) || !(costPerResultMinor > 0) || !(eventsPerWeek > 0)) return null;
	const raw = weeklyBudgetMinor / (costPerResultMinor * eventsPerWeek);
	return {
		raw: round(raw, 2),
		maxAdSets: Math.max(1, Math.floor(raw)),
		tooSmall: raw < 1,
		weeklyNeededMinor: Math.ceil(costPerResultMinor * eventsPerWeek),
		expectedResultsPerWeek: round(weeklyBudgetMinor / costPerResultMinor, 1),
	};
}

export type Totals = {
	spendMinor: number;
	impressions: number;
	clicks: number;
	landingViews: number;
	leads: number;
	purchases: number;
	revenueMinor: number;
	days: number;
};

export function sumMetrics(rows: any[]): Totals {
	const total = { spendMinor: 0, impressions: 0, clicks: 0, landingViews: 0, leads: 0, purchases: 0, revenueMinor: 0 };
	const days = new Set<string>();
	for (const r of rows) {
		total.spendMinor += Number(r.spend_minor) || 0;
		total.impressions += Number(r.impressions) || 0;
		total.clicks += Number(r.clicks) || 0;
		total.landingViews += Number(r.landing_views) || 0;
		total.leads += Number(r.leads) || 0;
		total.purchases += Number(r.purchases) || 0;
		total.revenueMinor += Number(r.revenue_minor) || 0;
		if (Number(r.impressions) > 0 || Number(r.spend_minor) > 0) days.add(String(r.day));
	}
	return { ...total, days: days.size };
}

/** All rates come from here, never from the AI. Null means "not enough data", never a made-up zero. */
export function rates(t: Totals, profitPerSaleMinor?: number | null) {
	const cost = (n: number) => (n > 0 ? Math.round(t.spendMinor / n) : null);
	return {
		ctrPct: t.impressions > 0 ? round((t.clicks / t.impressions) * 100, 2) : null,
		cpcMinor: cost(t.clicks),
		cpmMinor: t.impressions > 0 ? Math.round((t.spendMinor / t.impressions) * 1000) : null,
		landingRatePct: t.clicks > 0 ? round((t.landingViews / t.clicks) * 100, 1) : null,
		conversionPct: t.landingViews > 0 ? round((t.purchases / t.landingViews) * 100, 2) : null,
		costPerLeadMinor: cost(t.leads),
		cpaMinor: cost(t.purchases),
		roas: t.spendMinor > 0 ? round(t.revenueMinor / t.spendMinor, 2) : null,
		profitMinor: profitPerSaleMinor == null || (t.spendMinor === 0 && t.purchases === 0) ? null : Math.round(t.purchases * profitPerSaleMinor - t.spendMinor),
	};
}

export type Confidence = 'none' | 'low' | 'medium' | 'high';
export function confidence(t: Totals, s: MarketingSettings): Confidence {
	if (!t.impressions && !t.spendMinor) return 'none';
	if (t.days < s.minDaysForVerdict || t.clicks < s.minClicksForVerdict || t.impressions < s.minImpressionsForVerdict) return 'low';
	return t.purchases >= 20 || t.clicks >= s.minClicksForVerdict * 5 ? 'high' : 'medium';
}
