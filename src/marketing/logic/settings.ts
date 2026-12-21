/** Every threshold the decisions use. The settings screen shows and explains each one. */
export type MarketingSettings = {
	currency: string;
	timezone: string;
	dailyCapMinor: number | null;
	monthlyCapMinor: number | null;
	aiMonthlyCapUsd: number;
	cpaSharePct: number;
	eventsPerAdSetWeek: number;
	minClicksForVerdict: number;
	minImpressionsForVerdict: number;
	minDaysForVerdict: number;
	learningDays: number;
	maxBudgetRaisePct: number;
	lowCtrPct: number;
	lowLandingRatePct: number;
	lowConversionPct: number;
	platformOverspendPct: number;
	approvalMinutes: number;
};

export const DEFAULT_SETTINGS: MarketingSettings = {
	currency: 'EGP',
	timezone: 'Africa/Cairo',
	dailyCapMinor: null,
	monthlyCapMinor: null,
	aiMonthlyCapUsd: 20,
	cpaSharePct: 50,
	eventsPerAdSetWeek: 50,
	minClicksForVerdict: 100,
	minImpressionsForVerdict: 2000,
	minDaysForVerdict: 4,
	learningDays: 7,
	maxBudgetRaisePct: 20,
	lowCtrPct: 1,
	lowLandingRatePct: 60,
	lowConversionPct: 1,
	/** Meta may spend up to 25% above a daily budget on a good day (Meta budgets page, read 21 Dec 2026). */
	platformOverspendPct: 25,
	approvalMinutes: 30,
};

/** Currencies whose smallest unit is 1/100. Others are refused instead of guessed. */
export const CURRENCIES = ['EGP', 'SAR', 'AED', 'QAR', 'MAD', 'USD', 'EUR', 'GBP'] as const;
export const isSupportedCurrency = (code: any) => (CURRENCIES as readonly string[]).includes(String(code || '').toUpperCase());

const LIMITS: Partial<Record<keyof MarketingSettings, [number, number]>> = {
	dailyCapMinor: [100, 1e10],
	monthlyCapMinor: [100, 1e11],
	aiMonthlyCapUsd: [0, 1000],
	cpaSharePct: [1, 100],
	eventsPerAdSetWeek: [1, 500],
	minClicksForVerdict: [10, 100000],
	minImpressionsForVerdict: [100, 1e7],
	minDaysForVerdict: [1, 60],
	learningDays: [1, 30],
	maxBudgetRaisePct: [1, 100],
	lowCtrPct: [0.1, 20],
	lowLandingRatePct: [1, 100],
	lowConversionPct: [0.1, 50],
	platformOverspendPct: [0, 200],
	approvalMinutes: [5, 1440],
};

export const mergeSettings = (saved: any): MarketingSettings => ({ ...DEFAULT_SETTINGS, ...(saved || {}) });

/** Keeps known keys with sane values and names the rejected ones, so the screen can point at them. */
export function readSettingsPatch(input: any): { patch: Partial<MarketingSettings>; rejected: string[] } {
	const patch: any = {};
	const rejected: string[] = [];
	for (const [key, value] of Object.entries(input || {})) {
		if (key === 'currency') {
			if (isSupportedCurrency(value)) patch.currency = String(value).toUpperCase();
			else rejected.push(key);
		} else if (key === 'timezone') {
			try {
				new Intl.DateTimeFormat('en', { timeZone: String(value) });
				patch.timezone = String(value);
			} catch {
				rejected.push(key);
			}
		} else if (key in LIMITS) {
			if (value === null && (key === 'dailyCapMinor' || key === 'monthlyCapMinor')) {
				patch[key] = null;
				continue;
			}
			const [min, max] = LIMITS[key as keyof MarketingSettings];
			const number = Number(value);
			if (value === '' || value === null || !Number.isFinite(number) || number < min || number > max) rejected.push(key);
			else patch[key] = key.endsWith('Minor') ? Math.round(number) : number;
		} else rejected.push(key);
	}
	return { patch, rejected };
}
