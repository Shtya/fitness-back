import type { ActiveCampaign } from '../logic/guard';
import { say } from '../lang';

export type AdAccount = { id: string; name: string; currency: string; timezone: string; spendCapSet?: boolean | null };

/** One campaign on one day, in minor units of the account currency. */
export type MetricRow = {
	campaign_ref: string;
	campaign_name: string;
	day: string;
	spend_minor: number;
	impressions: number;
	clicks: number;
	landing_views: number;
	leads: number;
	purchases: number;
	revenue_minor: number;
	currency: string;
};

export type TestStep = { name: string; ok: boolean; detail: string; fix?: string };

export type CampaignDraft = {
	/** Our own id. It goes into the platform name, so a repeated request finds the first one instead of making a second. */
	tag: string;
	name: string;
	objective: 'messages' | 'traffic' | 'leads' | 'sales';
	dailyBudgetMinor: number;
	startsOn: string | null;
	endsOn: string | null;
	pageId: string;
	pixelId?: string | null;
	countries: string[];
	ageMin: number;
	ageMax: number;
	ads: { tag: string; name: string; text: string; headline: string; link: string; imageUrl: string | null }[];
};

export type CreatedCampaign = { campaignId: string; adSetId: string; adIds: Record<string, string> };
export type PlatformStatus = { status: string; dailyMinor: number | null };

/** Everything the app may ask of an ad platform. The demo and the real versions behave the same. */
export interface AdsPlatform {
	readonly provider: string;
	test(): Promise<TestStep[]>;
	account(): Promise<AdAccount>;
	metrics(from: string, to: string): Promise<MetricRow[]>;
	activeCampaigns(): Promise<ActiveCampaign[]>;
	spentThisMonthMinor(): Promise<number>;
	/** Creates everything PAUSED and never turns anything on. */
	createPaused(draft: CampaignDraft): Promise<CreatedCampaign>;
	status(campaignId: string): Promise<PlatformStatus>;
	setStatus(ids: string[], status: 'ACTIVE' | 'PAUSED'): Promise<void>;
	setDailyBudget(campaignId: string, minor: number): Promise<void>;
}

/** What happened, why, and what to do about it. */
export class PlatformError extends Error {
	constructor(readonly code: 'token' | 'permission' | 'busy' | 'request' | 'network', message: string, readonly detail = '') {
		super(message);
	}
}

export type Fetcher = (url: string, init?: any) => Promise<{ ok: boolean; status: number; json(): Promise<any> }>;

export async function callJson(fetcher: Fetcher, url: string, init: any = {}): Promise<{ ok: boolean; status: number; body: any }> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 30_000);
	try {
		const response = await fetcher(url, { ...init, signal: controller.signal });
		return { ok: response.ok, status: response.status, body: await response.json().catch(() => ({})) };
	} catch {
		throw new PlatformError('network', say('المنصة ما ردتش. جرّب تاني بعد شوية.', 'The platform did not respond. Try again shortly.'));
	} finally {
		clearTimeout(timer);
	}
}

/** "12.34" → 1234, without floating point drift. */
export const toMinor = (value: any) => Math.round((Number(value) || 0) * 100);
