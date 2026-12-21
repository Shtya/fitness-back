import { createHmac } from 'crypto';
import type { ActiveCampaign } from '../logic/guard';
import { AdAccount, AdsPlatform, callJson, CampaignDraft, CreatedCampaign, Fetcher, MetricRow, PlatformError, PlatformStatus, TestStep, toMinor } from './types';
import { say } from '../lang';

export type MetaCredentials = { accessToken: string; appSecret?: string; accountId: string; pageId?: string; pixelId?: string; igUserId?: string; version?: string };
export const META_VERSION = 'v27.0';

/** First matching type wins: Meta reports the same sale under several names, so they are never added up. */
const PURCHASE = ['omni_purchase', 'purchase', 'offsite_conversion.fb_pixel_purchase'];
const LEAD = ['lead', 'onsite_conversion.lead_grouped', 'onsite_conversion.messaging_conversation_started_7d'];
const LANDING = ['omni_landing_page_view', 'landing_page_view'];
const pick = (list: any[], names: string[]) => {
	for (const name of names) {
		const hit = (list || []).find(a => a.action_type === name);
		if (hit) return Number(hit.value) || 0;
	}
	return 0;
};

const GOALS: Record<CampaignDraft['objective'], { objective: string; goal: string }> = {
	messages: { objective: 'OUTCOME_ENGAGEMENT', goal: 'CONVERSATIONS' },
	traffic: { objective: 'OUTCOME_TRAFFIC', goal: 'LANDING_PAGE_VIEWS' },
	leads: { objective: 'OUTCOME_LEADS', goal: 'OFFSITE_CONVERSIONS' },
	sales: { objective: 'OUTCOME_SALES', goal: 'OFFSITE_CONVERSIONS' },
};

export function metaError(status: number, error: any): PlatformError {
	const code = Number(error?.code);
	const detail = String(error?.error_user_msg || error?.message || `HTTP ${status}`).slice(0, 400);
	if (code === 190 || code === 102 || status === 401) return new PlatformError('token', say('ميتا رفضت مفتاح الربط، غالباً لأنه خلص. اعمل مفتاح جديد من تبويب الربط.', 'Meta refused the access token, most likely because it expired. Make a new one in the Connect tab.'), detail);
	if (code === 10 || (code >= 200 && code < 300)) return new PlatformError('permission', say('المفتاح مش معاه الصلاحية دي. راجع خطوة الصلاحيات في تبويب الربط.', 'The token does not have this permission. Check the permissions step in the Connect tab.'), detail);
	if ([4, 17, 32, 613].includes(code) || (code >= 80000 && code < 80015) || status === 429) return new PlatformError('busy', say('ميتا طلبت نهدّي الطلبات. استنى ربع ساعة وجرّب تاني.', 'Meta asked us to slow down. Wait 15 minutes and try again.'), detail);
	return new PlatformError('request', say('ميتا رفضت الطلب.', 'Meta refused the request.'), detail);
}

/** Meta Marketing API. The access token goes in a header, never in a link. */
export class MetaAds implements AdsPlatform {
	readonly provider = 'meta';
	private readonly root: string;
	private readonly act: string;

	constructor(private readonly cred: MetaCredentials, private readonly fetcher: Fetcher = fetch as any) {
		this.root = `https://graph.facebook.com/${/^v\d+\.\d+$/.test(cred.version || '') ? cred.version : META_VERSION}`;
		this.act = `act_${String(cred.accountId || '').replace(/^act_/, '')}`;
	}

	async call(method: 'GET' | 'POST', path: string, params: Record<string, any> = {}): Promise<any> {
		const form = new URLSearchParams();
		for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== null) form.set(key, typeof value === 'object' ? JSON.stringify(value) : String(value));
		if (this.cred.appSecret) form.set('appsecret_proof', createHmac('sha256', this.cred.appSecret).update(this.cred.accessToken).digest('hex'));
		const query = form.toString();
		const { ok, status, body } = await callJson(this.fetcher, `${this.root}/${path}${method === 'GET' && query ? `?${query}` : ''}`, {
			method,
			headers: { Authorization: `Bearer ${this.cred.accessToken}`, ...(method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
			body: method === 'POST' ? query : undefined,
		});
		if (!ok || body?.error) throw metaError(status, body?.error);
		return body;
	}

	/** Follows the cursor instead of the ready-made next link, which carries the token. */
	private async all(path: string, params: Record<string, any>, maxPages = 40): Promise<any[]> {
		const rows: any[] = [];
		let after: string | undefined;
		for (let page = 0; page < maxPages; page++) {
			const body = await this.call('GET', path, { ...params, limit: 200, after });
			rows.push(...(body.data || []));
			after = body.paging?.next ? body.paging?.cursors?.after : undefined;
			if (!after) return rows;
		}
		throw new PlatformError('request', say('الحساب فيه بيانات أكتر من اللي نقدر نقراها مرة واحدة. قلّل الفترة.', 'The account has more data than we can read at once. Choose a shorter period.'));
	}

	async account(): Promise<AdAccount> {
		const a = await this.call('GET', this.act, { fields: 'id,name,currency,timezone_name,spend_cap' });
		return { id: a.id, name: a.name || a.id, currency: a.currency, timezone: a.timezone_name, spendCapSet: a.spend_cap === undefined ? null : Number(a.spend_cap) > 0 };
	}

	async test(): Promise<TestStep[]> {
		const steps: TestStep[] = [];
		const run = async (name: string, work: () => Promise<string>, fix: string) => {
			try {
				steps.push({ name, ok: true, detail: await work() });
				return true;
			} catch (error: any) {
				steps.push({ name, ok: false, detail: [error?.message, error?.detail].filter(Boolean).join(' '), fix });
				return false;
			}
		};
		if (!(await run(say('المفتاح شغال', 'The token works'), async () => say(`متصل باسم ${(await this.call('GET', 'me', { fields: 'id,name' })).name || 'الحساب'}`, `Connected as ${(await this.call('GET', 'me', { fields: 'id,name' })).name || 'the account'}`), say('اعمل مفتاح جديد والصقه هنا.', 'Make a new token and paste it here.')))) return steps;
		if (!(await run(say('حساب الإعلانات مفتوح لينا', 'The ad account is open to us'), async () => {
			const a = await this.account();
			return say(`${a.name}، العملة ${a.currency}، التوقيت ${a.timezone}`, `${a.name}, currency ${a.currency}, time zone ${a.timezone}`);
		}, say('اتأكد من رقم الحساب، وإن المستخدم متضاف عليه.', 'Check the account ID, and that the user is added to it.')))) return steps;
		await run(say('قراءة الأرقام', 'Reading the numbers'), async () => {
			await this.call('GET', `${this.act}/insights`, { fields: 'spend', date_preset: 'last_7d' });
			return say('الأرقام بتتقري', 'The numbers can be read');
		}, say('ضيف صلاحية ads_read للمفتاح.', 'Add the ads_read permission to the token.'));
		return steps;
	}

	/** Separate from the read test: it changes nothing on the account. */
	async testWrite(): Promise<TestStep> {
		try {
			await this.call('POST', `${this.act}/campaigns`, { name: 'validation only', objective: 'OUTCOME_TRAFFIC', status: 'PAUSED', special_ad_categories: [], is_adset_budget_sharing_enabled: false, execution_options: ['validate_only'] });
			return { name: say('صلاحية الإنشاء', 'Create permission'), ok: true, detail: say('ميتا وافقت على تجربة وهمية، وما اتعملش أي حملة.', 'Meta accepted a dry run, and no campaign was created.') };
		} catch (error: any) {
			return { name: say('صلاحية الإنشاء', 'Create permission'), ok: false, detail: [error?.message, error?.detail].filter(Boolean).join(' '), fix: say('ضيف صلاحية ads_management للمفتاح.', 'Add the ads_management permission to the token.') };
		}
	}

	async metrics(from: string, to: string): Promise<MetricRow[]> {
		const rows = await this.all(`${this.act}/insights`, {
			level: 'campaign',
			time_increment: 1,
			time_range: { since: from, until: to },
			fields: 'campaign_id,campaign_name,spend,impressions,inline_link_clicks,actions,action_values,account_currency',
			use_account_attribution_setting: true,
		});
		return rows.map(r => ({
			campaign_ref: String(r.campaign_id),
			campaign_name: r.campaign_name || '',
			day: r.date_start,
			spend_minor: toMinor(r.spend),
			impressions: Number(r.impressions) || 0,
			clicks: Number(r.inline_link_clicks) || 0,
			landing_views: pick(r.actions, LANDING),
			leads: pick(r.actions, LEAD),
			purchases: pick(r.actions, PURCHASE),
			revenue_minor: toMinor(pick(r.action_values, PURCHASE)),
			currency: r.account_currency,
		}));
	}

	async spentThisMonthMinor() {
		const body = await this.call('GET', `${this.act}/insights`, { fields: 'spend', date_preset: 'this_month' });
		return toMinor(body.data?.[0]?.spend);
	}

	async activeCampaigns(): Promise<ActiveCampaign[]> {
		const rows = await this.all(`${this.act}/campaigns`, { effective_status: ['ACTIVE', 'IN_PROCESS', 'WITH_ISSUES'], fields: 'id,name,daily_budget,lifetime_budget,stop_time,adsets.limit(200){effective_status,daily_budget,lifetime_budget}' });
		return rows.map(c => {
			let dailyMinor: number | null = null;
			if (Number(c.daily_budget) > 0) dailyMinor = Number(c.daily_budget);
			else if (!(Number(c.lifetime_budget) > 0)) {
				const live = (c.adsets?.data || []).filter((s: any) => !['PAUSED', 'DELETED', 'ARCHIVED', 'CAMPAIGN_PAUSED'].includes(s.effective_status));
				// A total budget has no fixed day, and more than one page is not fully read: both count as unknown.
				if (!c.adsets?.paging?.next && live.every((s: any) => Number(s.daily_budget) > 0)) dailyMinor = live.reduce((sum: number, s: any) => sum + Number(s.daily_budget), 0);
			}
			return { id: String(c.id), name: c.name, dailyMinor, endsOn: c.stop_time ? String(c.stop_time).slice(0, 10) : null };
		});
	}

	private async findByTag(path: string, tag: string): Promise<string | null> {
		const rows = await this.all(path, { fields: 'id,name', filtering: [{ field: 'name', operator: 'CONTAIN', value: tag }] });
		return rows.find(r => String(r.name).includes(tag))?.id || null;
	}

	async createPaused(d: CampaignDraft): Promise<CreatedCampaign> {
		const goal = GOALS[d.objective];
		const once = async (path: string, listPath: string, tag: string, params: any) => (await this.findByTag(listPath, tag)) || String((await this.call('POST', path, params)).id);

		const campaignTag = `[${d.tag}]`;
		const campaignId = await once(`${this.act}/campaigns`, `${this.act}/campaigns`, campaignTag, {
			name: `${d.name} ${campaignTag}`,
			objective: goal.objective,
			status: 'PAUSED',
			special_ad_categories: [],
			daily_budget: d.dailyBudgetMinor,
			bid_strategy: 'LOWEST_COST_WITHOUT_CAP',
		});

		const chat = d.objective === 'messages';
		const promoted = chat ? { page_id: d.pageId } : d.objective === 'traffic' ? undefined : { pixel_id: d.pixelId, custom_event_type: d.objective === 'sales' ? 'PURCHASE' : 'LEAD' };
		const adSetId = await once(`${this.act}/adsets`, `${campaignId}/adsets`, campaignTag, {
			name: `${d.name} ${campaignTag}`,
			campaign_id: campaignId,
			status: 'PAUSED',
			billing_event: 'IMPRESSIONS',
			optimization_goal: goal.goal,
			destination_type: chat ? 'WHATSAPP' : 'WEBSITE',
			promoted_object: promoted,
			start_time: d.startsOn ? `${d.startsOn}T00:00:00` : undefined,
			end_time: d.endsOn ? `${d.endsOn}T23:59:59` : undefined,
			targeting: { geo_locations: { countries: d.countries }, age_min: d.ageMin, age_max: d.ageMax, targeting_automation: { advantage_audience: 0 } },
		});

		const adIds: Record<string, string> = {};
		for (const ad of d.ads) {
			const tag = `[${ad.tag}]`;
			adIds[ad.tag] = await once(`${this.act}/ads`, `${adSetId}/ads`, tag, {
				name: `${ad.name} ${tag}`,
				adset_id: adSetId,
				status: 'PAUSED',
				creative: {
					object_story_spec: {
						page_id: d.pageId,
						link_data: {
							link: chat ? 'https://api.whatsapp.com/send' : ad.link,
							message: ad.text,
							name: ad.headline || undefined,
							picture: ad.imageUrl || undefined,
							call_to_action: chat ? { type: 'WHATSAPP_MESSAGE', value: { app_destination: 'WHATSAPP' } } : { type: 'LEARN_MORE', value: { link: ad.link } },
						},
					},
				},
			});
		}
		return { campaignId, adSetId, adIds };
	}

	async status(id: string): Promise<PlatformStatus> {
		const row = await this.call('GET', id, { fields: 'id,status,daily_budget' });
		return { status: row.status, dailyMinor: Number(row.daily_budget) > 0 ? Number(row.daily_budget) : null };
	}

	async setStatus(ids: string[], status: 'ACTIVE' | 'PAUSED') {
		for (const id of ids) await this.call('POST', id, { status });
	}

	async setDailyBudget(campaignId: string, minor: number) {
		await this.call('POST', campaignId, { daily_budget: minor });
	}

	/** Conversions API. `testCode` makes the event show only in Events Manager → Test events. */
	async sendEvents(datasetId: string, events: any[], testCode?: string) {
		return this.call('POST', `${datasetId}/events`, { data: events, test_event_code: testCode });
	}

	/* ---- Instagram publishing ---- */
	async instagramLimit(igUserId: string) {
		const row = (await this.call('GET', `${igUserId}/content_publishing_limit`, { fields: 'config,quota_usage' })).data?.[0];
		const total = Number(row?.config?.quota_total);
		return Number.isFinite(total) && total > 0 ? { total, used: Number(row.quota_usage) || 0, left: Math.max(0, total - (Number(row.quota_usage) || 0)) } : null;
	}

	async instagramPublish(igUserId: string, input: { imageUrl: string; caption: string }, wait = (ms: number) => new Promise(r => setTimeout(r, ms))) {
		const container = await this.call('POST', `${igUserId}/media`, { image_url: input.imageUrl, caption: input.caption });
		for (let i = 0; i < 10; i++) {
			const { status_code: state } = await this.call('GET', container.id, { fields: 'status_code' });
			if (state === 'FINISHED') return String((await this.call('POST', `${igUserId}/media_publish`, { creation_id: container.id })).id);
			if (state === 'ERROR' || state === 'EXPIRED') throw new PlatformError('request', say('إنستجرام ما قدرش يجهز الصورة. اتأكد إن اللينك مفتوح للكل وإن الصورة JPEG.', 'Instagram could not prepare the picture. Make sure the link is public and the picture is a JPEG.'));
			await wait(3000);
		}
		throw new PlatformError('busy', say('إنستجرام لسه بيجهز الصورة. راجع حسابك قبل ما تحاول تاني عشان ما تتنشرش مرتين.', 'Instagram is still preparing the picture. Check your account before trying again so it is not posted twice.'));
	}
}
