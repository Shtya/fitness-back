import { callJson, Fetcher, MetricRow, PlatformError, TestStep, toMinor } from './types';

/** Google Ads and TikTok are read-only here: these classes have no method that can change an account. */
export interface ReadOnlyAds {
	readonly provider: string;
	test(): Promise<TestStep[]>;
	metrics(from: string, to: string): Promise<MetricRow[]>;
}

export type GoogleCredentials = { clientId: string; clientSecret: string; refreshToken: string; customerId: string; loginCustomerId?: string };
const GOOGLE_VERSION = 'v26';
const digits = (v: any) => String(v || '').replace(/\D/g, '');

export class GoogleAdsReader implements ReadOnlyAds {
	readonly provider = 'google';
	constructor(private readonly cred: GoogleCredentials, private readonly fetcher: Fetcher = fetch as any) {}

	private async token() {
		const { ok, body } = await callJson(this.fetcher, 'https://oauth2.googleapis.com/token', {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({ client_id: this.cred.clientId, client_secret: this.cred.clientSecret, refresh_token: this.cred.refreshToken, grant_type: 'refresh_token' }).toString(),
		});
		if (!ok || !body.access_token) throw new PlatformError('token', 'جوجل رفضت بيانات الدخول. اعمل Refresh token جديد.', body?.error_description || body?.error || '');
		return body.access_token as string;
	}

	private async query(gaql: string, token: string): Promise<any[]> {
		const { ok, status, body } = await callJson(this.fetcher, `https://googleads.googleapis.com/${GOOGLE_VERSION}/customers/${digits(this.cred.customerId)}/googleAds:searchStream`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(this.cred.loginCustomerId ? { 'login-customer-id': digits(this.cred.loginCustomerId) } : {}) },
			body: JSON.stringify({ query: gaql }),
		});
		if (!ok) {
			const error = (Array.isArray(body) ? body[0] : body)?.error;
			if (status === 429) throw new PlatformError('busy', 'وصلت لحد الطلبات اليومي في جوجل. جرّب بكرة.', error?.message);
			throw new PlatformError(status === 401 ? 'token' : status === 403 ? 'permission' : 'request', status === 403 ? 'الحساب ده مش مسموح للمشروع يقراه. راجع مستوى الوصول في Google Cloud.' : 'جوجل رفضت الطلب.', error?.message || `HTTP ${status}`);
		}
		return (Array.isArray(body) ? body : [body]).flatMap((chunk: any) => chunk.results || []);
	}

	async test(): Promise<TestStep[]> {
		const steps: TestStep[] = [];
		let token = '';
		try {
			token = await this.token();
			steps.push({ name: 'بيانات الدخول', ok: true, detail: 'جوجل قبلتها' });
			const [row] = await this.query('SELECT customer.descriptive_name, customer.currency_code, customer.time_zone FROM customer LIMIT 1', token);
			steps.push({ name: 'قراءة الحساب', ok: true, detail: `${row?.customer?.descriptiveName || digits(this.cred.customerId)}، العملة ${row?.customer?.currencyCode || 'مش معروفة'}` });
		} catch (error: any) {
			steps.push({ name: token ? 'قراءة الحساب' : 'بيانات الدخول', ok: false, detail: [error?.message, error?.detail].filter(Boolean).join(' '), fix: token ? 'راجع رقم العميل ومستوى الوصول.' : 'راجع Client ID وClient secret وRefresh token.' });
		}
		return steps;
	}

	async metrics(from: string, to: string): Promise<MetricRow[]> {
		const rows = await this.query(
			`SELECT campaign.id, campaign.name, segments.date, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions, metrics.conversions_value, customer.currency_code FROM campaign WHERE segments.date BETWEEN '${from}' AND '${to}'`,
			await this.token(),
		);
		return rows.map(r => ({
			campaign_ref: String(r.campaign.id),
			campaign_name: r.campaign.name,
			day: r.segments.date,
			spend_minor: Math.round((Number(r.metrics?.costMicros) || 0) / 10_000),
			impressions: Number(r.metrics?.impressions) || 0,
			clicks: Number(r.metrics?.clicks) || 0,
			landing_views: 0,
			leads: 0,
			purchases: Math.round(Number(r.metrics?.conversions) || 0),
			revenue_minor: toMinor(r.metrics?.conversionsValue),
			currency: r.customer?.currencyCode,
		}));
	}
}

export type TikTokCredentials = { accessToken: string; advertiserId: string };

export class TikTokAdsReader implements ReadOnlyAds {
	readonly provider = 'tiktok';
	constructor(private readonly cred: TikTokCredentials, private readonly fetcher: Fetcher = fetch as any) {}

	private async get(path: string, params: Record<string, any>) {
		const query = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, typeof v === 'object' ? JSON.stringify(v) : String(v)]));
		const { ok, status, body } = await callJson(this.fetcher, `https://business-api.tiktok.com/open_api/v1.3/${path}?${query}`, { headers: { 'Access-Token': this.cred.accessToken } });
		if (!ok || Number(body?.code) !== 0) {
			const code = Number(body?.code);
			const kind = [40100, 40102, 40104, 40105].includes(code) || status === 401 ? 'token' : code === 40001 ? 'permission' : 'request';
			throw new PlatformError(kind, kind === 'token' ? 'تيك توك رفض المفتاح. اعمل مفتاح جديد.' : 'تيك توك رفض الطلب.', body?.message || `HTTP ${status}`);
		}
		return body.data || {};
	}

	private async info() {
		const data = await this.get('advertiser/info/', { advertiser_ids: [this.cred.advertiserId], fields: ['name', 'currency', 'timezone'] });
		if (!data.list?.[0]) throw new PlatformError('permission', 'حساب الإعلانات ده مش مفتوح للمفتاح.');
		return data.list[0];
	}

	async test(): Promise<TestStep[]> {
		try {
			const a = await this.info();
			return [{ name: 'قراءة الحساب', ok: true, detail: `${a.name}، العملة ${a.currency}` }];
		} catch (error: any) {
			return [{ name: 'قراءة الحساب', ok: false, detail: [error?.message, error?.detail].filter(Boolean).join(' '), fix: 'راجع المفتاح ورقم المعلن.' }];
		}
	}

	async metrics(from: string, to: string): Promise<MetricRow[]> {
		const { currency } = await this.info();
		const out: MetricRow[] = [];
		// The daily report covers at most 30 days per request.
		for (let start = from; start <= to; ) {
			const limit = new Date(Date.parse(`${start}T00:00:00Z`) + 29 * 86_400_000).toISOString().slice(0, 10);
			const end = limit < to ? limit : to;
			for (let page = 1, pages = 1; page <= pages; page++) {
				const data = await this.get('report/integrated/get/', { advertiser_id: this.cred.advertiserId, report_type: 'BASIC', data_level: 'AUCTION_CAMPAIGN', dimensions: ['campaign_id', 'stat_time_day'], metrics: ['campaign_name', 'spend', 'impressions', 'clicks', 'conversion'], start_date: start, end_date: end, page, page_size: 1000 });
				pages = Number(data.page_info?.total_page) || 1;
				for (const r of data.list || [])
					out.push({ campaign_ref: String(r.dimensions.campaign_id), campaign_name: r.metrics.campaign_name || '', day: String(r.dimensions.stat_time_day).slice(0, 10), spend_minor: toMinor(r.metrics.spend), impressions: Number(r.metrics.impressions) || 0, clicks: Number(r.metrics.clicks) || 0, landing_views: 0, leads: 0, purchases: Number(r.metrics.conversion) || 0, revenue_minor: 0, currency });
			}
			start = new Date(Date.parse(`${end}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
		}
		return out;
	}
}
