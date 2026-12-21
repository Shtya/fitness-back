import { addDays, ActiveCampaign, todayIn } from '../logic/guard';
import type { AdAccount, AdsPlatform, CampaignDraft, CreatedCampaign, MetricRow, PlatformStatus, TestStep } from './types';
import { say } from '../lang';

/** Same number for the same text, so demo results do not jump on refresh. */
function seeded(text: string) {
	let h = 2166136261;
	for (const c of text) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
	return ((h >>> 0) % 10_000) / 10_000;
}

export const DEMO_CAMPAIGNS = [
	{ id: 'demo_1', name: 'تجريبي: محادثات - فكرة الوقت', nameEn: 'Practice: chats - the time idea', daily: 22_000, ctr: 0.021, perSale: 15_000 },
	{ id: 'demo_2', name: 'تجريبي: محادثات - فكرة الفلوس', nameEn: 'Practice: chats - the money idea', daily: 7_000, ctr: 0.008, perSale: 52_000 },
];
export const DEMO_ACCOUNT: AdAccount = { id: 'demo_account', get name() { return say('حساب إعلانات تجريبي', 'Practice ad account'); }, currency: 'EGP', timezone: 'Africa/Cairo', spendCapSet: false };

export function demoMetrics(from: string, to: string, today = todayIn(DEMO_ACCOUNT.timezone)): MetricRow[] {
	const rows: MetricRow[] = [];
	const first = addDays(today, -20);
	for (let day = from < first ? first : from; day <= to && day <= today; day = addDays(day, 1))
		for (const c of DEMO_CAMPAIGNS) {
			const wave = 0.85 + seeded(c.id + day) * 0.3;
			const spend = Math.round(c.daily * wave * (day === today ? 0.4 : 1));
			const impressions = Math.round(spend / 4.2);
			const clicks = Math.round(impressions * c.ctr * wave);
			const purchases = Math.floor(spend / c.perSale + seeded(`${day}${c.id}s`));
			rows.push({ campaign_ref: c.id, campaign_name: c.name, day, spend_minor: spend, impressions, clicks, landing_views: 0, leads: Math.max(purchases, Math.round(clicks * 0.16)), purchases, revenue_minor: purchases * 120_000, currency: 'EGP' });
		}
	return rows;
}

/** The demo platform. Campaigns made in the demo live in our own tables, given here by `local`. */
export class DemoAds implements AdsPlatform {
	readonly provider = 'demo';
	/** Changes made during this request, before our own tables are updated. */
	private readonly changed = new Map<string, string>();
	constructor(private readonly local: () => Promise<{ platformId: string; name: string; status: string; dailyMinor: number; endsOn: string | null }[]>) {}

	async test(): Promise<TestStep[]> {
		return [{ name: say('الوضع التجريبي', 'Practice mode'), ok: true, detail: say('مفيش حساب حقيقي متوصل. كل الأرقام للتدريب.', 'No real account is connected. All numbers are for practice.') }];
	}
	async account() {
		return DEMO_ACCOUNT;
	}
	async metrics(from: string, to: string) {
		return demoMetrics(from, to);
	}
	async activeCampaigns(): Promise<ActiveCampaign[]> {
		return (await this.local()).filter(c => c.status === 'active').map(c => ({ id: c.platformId, name: c.name, dailyMinor: c.dailyMinor, endsOn: c.endsOn }));
	}
	async spentThisMonthMinor() {
		const today = todayIn(DEMO_ACCOUNT.timezone);
		return demoMetrics(`${today.slice(0, 7)}-01`, today).reduce((sum, r) => sum + r.spend_minor, 0);
	}
	async createPaused(d: CampaignDraft): Promise<CreatedCampaign> {
		return { campaignId: `demo_${d.tag}`, adSetId: `demo_set_${d.tag}`, adIds: Object.fromEntries(d.ads.map(a => [a.tag, `demo_ad_${a.tag}`])) };
	}
	async status(id: string): Promise<PlatformStatus> {
		const row = (await this.local()).find(c => c.platformId === id);
		return { status: this.changed.get(id) || (row?.status === 'active' ? 'ACTIVE' : 'PAUSED'), dailyMinor: row?.dailyMinor ?? null };
	}
	async setStatus(ids: string[], status: 'ACTIVE' | 'PAUSED') {
		for (const id of ids) this.changed.set(id, status);
	}
	async setDailyBudget() {}
}
