import { inspectSeo } from '../logic/seo';
import { demoMetrics } from './demo-ads';
import { MetaAds } from './meta-ads';
import { GoogleAdsReader } from './read-only-ads';
import type { CampaignDraft } from './types';

type Call = { method: string; path: string; params: URLSearchParams; headers: any; url: string };
function fakeMeta(answer: (call: Call) => any) {
	const calls: Call[] = [];
	const fetcher = async (url: string, init: any = {}) => {
		const parsed = new URL(url);
		const call = { method: init.method || 'GET', path: parsed.pathname.replace(/^\/v[\d.]+\//, ''), params: init.body ? new URLSearchParams(init.body) : parsed.searchParams, headers: init.headers, url };
		calls.push(call);
		const body = answer(call);
		return { ok: !body?.error, status: body?.error ? 400 : 200, json: async () => body };
	};
	return { calls, meta: new MetaAds({ accessToken: 'SECRET', accountId: '123', appSecret: 'app' }, fetcher as any) };
}
const draft: CampaignDraft = { tag: 'abc', name: 'Test', objective: 'messages', dailyBudgetMinor: 5000, startsOn: null, endsOn: null, pageId: '9', countries: ['EG'], ageMin: 20, ageMax: 40, ads: [{ tag: 'ad1', name: 'A', text: 'hi', headline: '', link: '', imageUrl: 'https://a.com/a.jpg' }] };

describe('Meta', () => {
	it('creates the campaign, the ad set and the ads paused, and never activates', async () => {
		let id = 0;
		const { calls, meta } = fakeMeta(c => (c.method === 'POST' ? { id: String(++id) } : { data: [] }));
		await meta.createPaused(draft);
		const posts = calls.filter(c => c.method === 'POST');
		expect(posts.map(p => p.path)).toEqual(['act_123/campaigns', 'act_123/adsets', 'act_123/ads']);
		expect(posts.every(p => p.params.get('status') === 'PAUSED')).toBe(true);
		expect(posts[0].params.get('daily_budget')).toBe('5000');
		expect(calls.some(c => String(c.params).includes('ACTIVE'))).toBe(false);
	});
	it('does not make a second campaign when the request is repeated', async () => {
		const { calls, meta } = fakeMeta(c => (c.method === 'POST' ? { id: 'new' } : { data: [{ id: 'old', name: 'Test [abc] [ad1]' }] }));
		expect(await meta.createPaused(draft)).toEqual({ campaignId: 'old', adSetId: 'old', adIds: { ad1: 'old' } });
		expect(calls.filter(c => c.method === 'POST')).toHaveLength(0);
	});
	it('keeps the token out of every address', async () => {
		const { calls, meta } = fakeMeta(() => ({ data: [] }));
		await meta.metrics('2026-12-01', '2026-12-02');
		expect(calls[0].url).not.toContain('SECRET');
		expect(calls[0].headers.Authorization).toBe('Bearer SECRET');
	});
	it('counts a sale once although Meta reports it under several names', async () => {
		const { meta } = fakeMeta(() => ({ data: [{ campaign_id: 1, date_start: '2026-12-01', spend: '12.34', impressions: '100', inline_link_clicks: '5', account_currency: 'EGP', actions: [{ action_type: 'purchase', value: '2' }, { action_type: 'omni_purchase', value: '2' }, { action_type: 'offsite_conversion.fb_pixel_purchase', value: '2' }], action_values: [{ action_type: 'omni_purchase', value: '300.5' }] }] }));
		expect((await meta.metrics('2026-12-01', '2026-12-01'))[0]).toMatchObject({ spend_minor: 1234, purchases: 2, revenue_minor: 30050, clicks: 5 });
	});
	it('treats a lifetime budget as unknown, and adds ad set budgets', async () => {
		const { meta } = fakeMeta(() => ({ data: [
			{ id: 1, name: 'a', daily_budget: '100' },
			{ id: 2, name: 'b', lifetime_budget: '900' },
			{ id: 3, name: 'c', adsets: { data: [{ effective_status: 'ACTIVE', daily_budget: '40' }, { effective_status: 'PAUSED', daily_budget: '99' }, { effective_status: 'ACTIVE', daily_budget: '60' }] } },
		] }));
		expect((await meta.activeCampaigns()).map(c => c.dailyMinor)).toEqual([100, null, 100]);
	});
	it('explains an expired token in plain words', async () => {
		const { meta } = fakeMeta(() => ({ error: { code: 190, message: 'expired' } }));
		await expect(meta.account()).rejects.toMatchObject({ code: 'token' });
		expect((await meta.test())[0]).toMatchObject({ ok: false });
	});
	it('publishes to Instagram only after the photo is ready', async () => {
		let polls = 0;
		const { calls, meta } = fakeMeta(c => (c.path.endsWith('/media') ? { id: 'box' } : c.path === 'box' ? { status_code: ++polls < 3 ? 'IN_PROGRESS' : 'FINISHED' } : { id: 'post' }));
		expect(await meta.instagramPublish('7', { imageUrl: 'https://a.com/a.jpg', caption: 'x' }, async () => {})).toBe('post');
		expect(calls[calls.length - 1].path).toBe('7/media_publish');
		expect(polls).toBe(3);
	});
});

describe('other sources', () => {
	it('reads Google spend from micros', async () => {
		const fetcher = async (url: string) => ({ ok: true, status: 200, json: async () => (url.includes('oauth2') ? { access_token: 't' } : [{ results: [{ campaign: { id: '5', name: 'S' }, segments: { date: '2026-12-01' }, metrics: { costMicros: '12340000', impressions: '9', clicks: '1' }, customer: { currencyCode: 'EGP' } }] }]) });
		const google = new GoogleAdsReader({ clientId: 'a', clientSecret: 'b', refreshToken: 'c', customerId: '1-2' }, fetcher as any);
		expect((await google.metrics('2026-12-01', '2026-12-01'))[0]).toMatchObject({ spend_minor: 1234, campaign_ref: '5' });
	});
	it('gives the same demo numbers every time', () => {
		expect(demoMetrics('2026-12-10', '2026-12-20', '2026-12-21')).toEqual(demoMetrics('2026-12-10', '2026-12-20', '2026-12-21'));
	});
	it('finds what a page is missing for search engines', () => {
		const run = (body: string) => inspectSeo({ url: 'https://a.com/', status: 200, body, headers: {}, bytes: 1 }, 100).checks.filter(c => !c.ok).map(c => c.code);
		expect(run('<title>x</title>')).toEqual(['title', 'description', 'h1', 'viewport', 'share', 'text']);
		expect(run(`<title>وجبات بيتي توصلك كل يوم في القاهرة</title><meta name="robots" content="noindex"><meta name=description content="x">`)).toContain('index');
	});
});
