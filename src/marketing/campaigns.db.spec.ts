import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import { CampaignsService } from './campaigns.service';
import { IntegrationsService } from './integrations.service';
import { MarketingService } from './marketing.service';
import { MarketingStore } from './marketing.store';

/**
 * Money safety against a real Postgres and a fake Meta. Runs only when MARKETING_TEST_DB points at a
 * throwaway local database, for example: MARKETING_TEST_DB=postgres://postgres:local@127.0.0.1:55432/so7bafit_local
 */
const url = process.env.MARKETING_TEST_DB || '';
const local = /@(127\.0\.0\.1|localhost)[:/]/.test(url);

(local ? describe : describe.skip)('campaign money safety', () => {
	let db: DataSource;
	let store: MarketingStore;
	let marketing: MarketingService;
	let integrations: IntegrationsService;
	let campaigns: CampaignsService;
	const user = { id: randomUUID() };
	/** The fake ad account. */
	const account = { live: new Map<string, { status: string; daily_budget: string; name: string }>(), currency: 'EGP', spend: '0', failActivate: false, outside: [] as any[] };
	const activations = () => [...account.live.values()].filter(x => x.status === 'ACTIVE' && x.daily_budget !== 'undefined').length;
	const realFetch = global.fetch;

	beforeAll(async () => {
		db = await new DataSource({ type: 'postgres', url }).initialize();
		store = new MarketingStore(db);
		const config: any = { get: (key: string) => ({ JWT_SECRET: 'test' } as any)[key] };
		const ai: any = { configured: () => false, model: () => '' };
		marketing = new MarketingService(store, ai);
		integrations = new IntegrationsService(store, config, ai);
		campaigns = new CampaignsService(store, integrations);
		let n = 0;
		global.fetch = (async (input: string, init: any = {}) => {
			const path = new URL(input).pathname.replace(/^\/v[\d.]+\//, '');
			const query = new URL(input).searchParams;
			const params = new URLSearchParams(init.body || '');
			const reply = (body: any) => ({ ok: !body.error, status: body.error ? 400 : 200, json: async () => body });
			if (init.method === 'POST') {
				if (params.get('execution_options')) return reply({ success: true });
				if (/^act_\d+\/(campaigns|adsets|ads)$/.test(path)) {
					const id = `m${++n}`;
					account.live.set(id, { status: params.get('status'), daily_budget: String(params.get('daily_budget') ?? 'undefined'), name: params.get('name') });
					return reply({ id });
				}
				const item = account.live.get(path);
				if (params.get('status') === 'ACTIVE' && account.failActivate && item.daily_budget !== 'undefined') return reply({ error: { code: 1, message: 'boom' } });
				if (params.get('status')) item.status = params.get('status');
				if (params.get('daily_budget')) item.daily_budget = params.get('daily_budget');
				return reply({ success: true });
			}
			if (path === 'me') return reply({ id: '1', name: 'Tester' });
			if (/^act_\d+$/.test(path)) return reply({ id: path, name: 'Account', currency: account.currency, timezone_name: 'Africa/Cairo' });
			if (path.endsWith('/insights')) return reply({ data: [{ spend: account.spend }] });
			if (path.endsWith('/campaigns') && query.get('effective_status')) return reply({ data: [...account.outside, ...[...account.live].filter(([, v]) => v.status === 'ACTIVE' && v.daily_budget !== 'undefined').map(([id, v]) => ({ id, name: v.name, daily_budget: v.daily_budget }))] });
			if (path.includes('/')) return reply({ data: [] });
			return reply({ id: path, ...account.live.get(path) });
		}) as any;
	});
	afterAll(async () => {
		global.fetch = realFetch;
		await store.sql(`DELETE FROM mkt_workspaces WHERE owner_user_id = $1`, [user.id]);
		await db.destroy();
	});

	const ctx = () => marketing.ctx(user);
	const code = (work: Promise<any>) => work.then(() => 'ok', error => error.getResponse?.().code || String(error));

	async function ready(dailyBudgetMinor = 10_000) {
		const c = await ctx();
		const item = await marketing.createContent(c, { kind: 'ad_copy', title: 'Ad', body: 'وجبات بيتي كل يوم', meta: { cta: 'كلمنا', image_url: 'https://a.com/a.jpg' } });
		await marketing.moveContent(c, item.id, 'review');
		await marketing.moveContent(c, item.id, 'approved');
		const row = await campaigns.save(c, { name: 'Launch', objective: 'messages', countries: ['EG'], ageMin: 20, ageMax: 40, dailyBudgetMinor, contentIds: [item.id], replyReady: true });
		return { c, item, row };
	}

	it('walks the only road to a running campaign', async () => {
		let c = await ctx();
		expect(c.project.is_demo).toBe(true);
		await marketing.createProject(c, 'Real');
		c = await ctx();
		expect(c.project.is_demo).toBe(false);
		const made = await ready();
		expect(await code(campaigns.createPaused(made.c, made.row.id))).toBe('write_off');
		expect((await integrations.save(c, 'meta', { accessToken: 'TOKEN-1', accountId: '123', pageId: '9' })).status).toBe('connected');
		expect(await code(campaigns.createPaused(await ctx(), made.row.id))).toBe('write_off');
		expect((await integrations.setWrite(c, true)).writeEnabled).toBe(true);

		// No caps, then caps.
		expect(await code(campaigns.createPaused(await ctx(), made.row.id))).toBe('checks_failed');
		await marketing.saveSettings(await ctx(), { dailyCapMinor: 30_000, monthlyCapMinor: 2_000_000 });
		c = await ctx();
		expect((await campaigns.createPaused(c, made.row.id)).status).toBe('paused');
		expect(activations()).toBe(0);
		expect(await code(campaigns.createPaused(c, made.row.id))).toBe('on_platform');

		const { approval, money } = await campaigns.propose(c, made.row.id, 'launch');
		expect(money.maxDayMinor).toBe(12_500);
		expect(activations()).toBe(0);
		expect((await campaigns.approve(c, approval.id)).status).toBe('active');
		expect(activations()).toBe(1);
		// The same click twice changes nothing.
		expect(await code(campaigns.approve(c, approval.id))).toBe('approval_invalid');
	});

	it('never shows a saved key again', async () => {
		const c = await ctx();
		const text = JSON.stringify([await integrations.list(c), await store.auditLog(c.workspace.id), await integrations.row(c, 'meta')]);
		expect(text).not.toContain('TOKEN-1');
	});

	it('refuses anything over the cap, counting what already runs', async () => {
		const { c, row } = await ready(15_000);
		// 10,000 already runs. 25,000 with the platform overshoot is 31,250, over the 30,000 cap.
		expect(await code(campaigns.createPaused(c, row.id))).toBe('spend_blocked');
		account.outside = [{ id: 'x', name: 'Outside', lifetime_budget: '5' }];
		const small = await ready(1_000);
		expect(await code(campaigns.createPaused(small.c, small.row.id))).toBe('spend_blocked');
		account.outside = [];
	});

	it('checks the cap again at approval time and blocks a changed campaign', async () => {
		const { c, row } = await ready(5_000);
		await campaigns.createPaused(c, row.id);
		const first = await campaigns.propose(c, row.id, 'launch');
		account.spend = '99999999';
		expect(await code(campaigns.approve(c, first.approval.id))).toBe('spend_blocked');
		account.spend = '0';
		const second = await campaigns.propose(c, row.id, 'launch');
		await store.update('mkt_campaigns', { id: row.id }, { daily_budget_minor: 6_000 });
		expect(await code(campaigns.approve(c, second.approval.id))).toBe('approval_invalid');
		await store.update('mkt_campaigns', { id: row.id }, { daily_budget_minor: 5_000 });
		const third = await campaigns.propose(c, row.id, 'launch');
		await store.update('mkt_approvals', { id: third.approval.id }, { expires_at: new Date(0) });
		expect(await code(campaigns.approve(c, third.approval.id))).toBe('approval_invalid');
		expect(activations()).toBe(1);
	});

	it('lets only one of two approvals through when both are clicked at once', async () => {
		const c = await ctx();
		await campaigns.stopAll(c);
		expect(activations()).toBe(0);
		// Each fits alone under 30,000. Together they do not.
		const a = await ready(20_000);
		await campaigns.createPaused(a.c, a.row.id);
		const b = await ready(20_000);
		await campaigns.createPaused(b.c, b.row.id);
		const pa = await campaigns.propose(c, a.row.id, 'launch');
		const pb = await campaigns.propose(c, b.row.id, 'launch');
		const answers = await Promise.all([code(campaigns.approve(c, pa.approval.id)), code(campaigns.approve(c, pb.approval.id))]);
		expect(answers.filter(x => x === 'ok')).toHaveLength(1);
		expect(activations()).toBe(1);
	});

	it('goes back to paused when starting fails, and stops everything on one click', async () => {
		const c = await ctx();
		await campaigns.stopAll(c);
		const { row } = await ready(5_000);
		await campaigns.createPaused(c, row.id);
		const { approval } = await campaigns.propose(c, row.id, 'launch');
		account.failActivate = true;
		expect(await code(campaigns.approve(c, approval.id))).toBe('platform_request');
		account.failActivate = false;
		expect((await store.get('mkt_campaigns', c.workspace.id, row.id)).status).toBe('paused');
		const again = await campaigns.propose(c, row.id, 'launch');
		await campaigns.approve(c, again.approval.id);
		expect(await code(campaigns.propose(c, row.id, 'budget', { dailyBudgetMinor: 5_500 }))).toBe('budget_blocked');
		const cut = await campaigns.propose(c, row.id, 'budget', { dailyBudgetMinor: 4_000 });
		expect((await campaigns.approve(c, cut.approval.id)).daily_budget_minor).toBe(4_000);
		expect(await code(integrations.disconnect(c, 'meta'))).toBe('campaigns_running');
		expect((await campaigns.stopAll(c)).stopped).toEqual(['Launch']);
		expect(activations()).toBe(0);
	});

	it('returns edited content to draft and keeps workspaces apart', async () => {
		const { c, item, row } = await ready(1_000);
		await marketing.editContent(c, item.id, { body: 'نص جديد' });
		expect(await code(campaigns.createPaused(c, row.id))).toBe('checks_failed');
		const other = { id: randomUUID() };
		const oc = await marketing.ctx(other);
		await expect(campaigns.pause(oc, row.id)).rejects.toThrow();
		await expect(store.get('mkt_campaigns', oc.workspace.id, row.id)).rejects.toThrow();
		await store.sql(`DELETE FROM mkt_workspaces WHERE owner_user_id = $1`, [other.id]);
	});
});
