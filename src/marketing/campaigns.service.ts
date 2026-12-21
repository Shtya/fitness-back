import { HttpException, Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import { safeFetch } from '../site-inspector/url-guard';
import { IntegrationsService, platformCall } from './integrations.service';
import { checkContent } from './logic/content-check';
import { approvalProblem, checkSpend, editProblem, payloadHash, todayIn } from './logic/guard';
import { withUtm } from './logic/tracking';
import { Ctx, fail, read } from './marketing.service';
import { MarketingStore, Row } from './marketing.store';
import type { AdAccount, AdsPlatform } from './platforms/types';
import { say } from './lang';

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().default(null);
const draftSchema = z.object({
	name: z.string().trim().min(1).max(120),
	objective: z.enum(['messages', 'traffic', 'leads', 'sales']),
	countries: z.array(z.string().regex(/^[A-Z]{2}$/)).min(1).max(10),
	ageMin: z.number().int().min(18).max(65),
	ageMax: z.number().int().min(18).max(65),
	dailyBudgetMinor: z.number().int().min(100).max(1e10),
	startsOn: date,
	endsOn: date,
	link: z.string().max(500).default(''),
	contentIds: z.array(z.string().uuid()).min(1).max(5),
	replyReady: z.boolean().default(false),
});

export type Check = { code: string; ok: boolean; blocking: boolean; title: string; detail: string };
/** Local states: draft → paused (on the platform, spends nothing) → launching → active → paused. */
const RUNNING = ['active', 'launching'];

@Injectable()
export class CampaignsService {
	private readonly logger = new Logger(CampaignsService.name);
	constructor(private readonly store: MarketingStore, private readonly integrations: IntegrationsService) {}

	private scope(c: Ctx) {
		return { workspace_id: c.workspace.id, project_id: c.project.id };
	}

	private async get(c: Ctx, id: string) {
		const row = await this.store.get('mkt_campaigns', c.workspace.id, id);
		if (row.project_id !== c.project.id) fail('not_found', say('الحملة دي مش من المشروع المفتوح.', 'This campaign is not from the open project.'), 404);
		return row;
	}

	private ads(campaignId: string) {
		return this.store.sql(`SELECT a.*, s.platform_id AS ad_set_platform_id FROM mkt_ads a JOIN mkt_ad_sets s ON s.id = a.ad_set_id WHERE s.campaign_id = $1 ORDER BY a.created_at, a.id`, [campaignId]);
	}

	async list(c: Ctx) {
		const rows = await this.store.find('mkt_campaigns', { project_id: c.project.id });
		const approvals = await this.pending(c);
		return Promise.all(rows.map(async r => ({ ...r, ads: await this.ads(r.id), approval: approvals.find(a => a.target_id === r.id) || null })));
	}

	pending(c: Ctx) {
		return this.store.sql(`SELECT * FROM mkt_approvals WHERE project_id = $1 AND status = 'pending' AND expires_at > now() ORDER BY created_at DESC`, [c.project.id]);
	}

	/* ---------- Drafts ---------- */
	async save(c: Ctx, body: any, id?: string): Promise<Row> {
		const d = read(draftSchema, body);
		if (d.ageMin > d.ageMax) fail('bad_age', say('أقل سن لازم يبقى أصغر من أكبر سن.', 'The minimum age must be below the maximum age.'));
		if (d.startsOn && d.startsOn < c.today) fail('bad_date', say('تاريخ البداية عدى.', 'The start date has passed.'));
		if (d.endsOn && d.endsOn < (d.startsOn || c.today)) fail('bad_date', say('تاريخ النهاية لازم ييجي بعد البداية.', 'The end date must come after the start.'));
		const link = d.link || c.project.brief?.saleLink || '';
		if (d.objective !== 'messages' && !/^https:\/\//i.test(link)) fail('link_required', say('الهدف ده محتاج لينك صفحة بيبدأ بـ https://', 'This goal needs a page link starting with https://'));
		const old = id ? await this.get(c, id) : null;
		if (old?.platform_id) fail('on_platform', say('الحملة اتعملت على المنصة خلاص. اعمل حملة جديدة لو عايز تغير تفاصيلها.', 'The campaign is already on the platform. Make a new campaign to change its details.'));

		const items: Row[] = [];
		for (const contentId of [...new Set<string>(d.contentIds)]) {
			const item = await this.store.get('mkt_content_items', c.workspace.id, contentId);
			if (item.project_id !== c.project.id || item.kind !== 'ad_copy') fail('bad_ad', say('اختار نصوص إعلانات من المشروع ده بس.', 'Choose ad texts from this project only.'));
			items.push(item);
		}
		const { contentIds, dailyBudgetMinor, startsOn, endsOn, name, objective, ...config } = d;
		const accountId = c.project.is_demo ? 'demo_account' : String((await this.integrations.row(c, 'meta'))?.config?.accountId || '');
		const values = { name, objective, daily_budget_minor: dailyBudgetMinor, starts_on: startsOn, ends_on: endsOn, config: { ...config, link }, account_id: accountId, currency: c.settings.currency, timezone: c.settings.timezone };
		const campaign = old
			? await this.store.update('mkt_campaigns', { id: old.id, platform_id: null }, values)
			: await this.store.insert('mkt_campaigns', { ...this.scope(c), provider: c.project.is_demo ? 'demo' : 'meta', ...values });
		if (!campaign) fail('changed', say('الحملة اتغيرت من مكان تاني. حدّث الصفحة.', 'The campaign was changed elsewhere. Refresh the page.'), 409);
		if (old) await this.store.sql(`DELETE FROM mkt_ad_sets WHERE campaign_id = $1`, [campaign.id]);
		const set = await this.store.insert('mkt_ad_sets', { workspace_id: c.workspace.id, campaign_id: campaign.id, name });
		for (const item of items) await this.store.insert('mkt_ads', { workspace_id: c.workspace.id, ad_set_id: set.id, content_item_id: item.id, name: item.title.slice(0, 200), config: this.snapshot(campaign, item) });
		return { ...campaign, ads: await this.ads(campaign.id) };
	}

	/** The ad keeps its own copy of the text, so a later content edit cannot change what was approved. */
	private snapshot(campaign: Row, item: Row) {
		const link = campaign.objective === 'messages' ? '' : withUtm(campaign.config.link, { source: 'meta', medium: 'paid', campaign: campaign.name, content: item.title });
		return { text: item.body, headline: item.meta?.headline || '', imageUrl: item.meta?.image_url || null, link };
	}

	async remove(c: Ctx, id: string) {
		const row = await this.get(c, id);
		if (row.platform_id) fail('on_platform', say('الحملة موجودة على المنصة. امسحها من مدير الإعلانات عشان أرقامها ما تضيعش من هنا.', 'The campaign exists on the platform. Delete it in Ads Manager so its numbers are not lost here.'));
		await this.store.remove('mkt_campaigns', c.workspace.id, id);
		await this.store.audit(c.workspace.id, c.userId, 'campaign.delete_draft', row.name);
	}

	/* ---------- Checks before anything reaches the platform ---------- */
	async checks(c: Ctx, id: string): Promise<Check[]> {
		const campaign = await this.get(c, id);
		const ads = await this.ads(id);
		const out: Check[] = [];
		const add = (code: string, ok: boolean, blocking: boolean, title: string, detail: string) => out.push({ code, ok, blocking, title, detail });
		const chat = campaign.objective === 'messages';
		const demo = c.project.is_demo;

		if (demo) add('tracking', true, false, say('القياس شغال', 'Tracking works'), say('تجريبي: مفيش قياس حقيقي.', 'Practice: no real tracking.'));
		else if (chat) {
			const [wa] = await this.integrations.whatsapp(c);
			const ok = wa?.connection_status === 'connected';
			add('tracking', ok, false, say('القياس شغال', 'Tracking works'), ok ? say('واتساب الرسمي متوصل، فهنعرف كل عميل جه من أنهي إعلان.', 'Official WhatsApp is connected, so we know which ad each lead came from.') : say('واتساب الرسمي مش متوصل. الإعلان هيشتغل، بس هتسجل العملاء بإيدك.', 'Official WhatsApp is not connected. The ad works, but you record leads by hand.'));
		} else {
			const [seen] = await this.store.sql(`SELECT 1 FROM mkt_tracking_events WHERE project_id = $1 AND created_at > now() - interval '7 days' LIMIT 1`, [c.project.id]);
			const pixel = (await this.integrations.row(c, 'meta'))?.config?.pixelId;
			// Sales and leads campaigns are steered by these events, so without them the money is spent blind.
			add('tracking', Boolean(seen && pixel), campaign.objective !== 'traffic', say('القياس شغال', 'Tracking works'), seen && pixel ? say('وصلت أحداث من موقعك في آخر 7 أيام.', 'Events arrived from your website in the last 7 days.') : say('ما وصلش أي حدث من موقعك. ركّب كود القياس وجرّبه من تبويب الربط.', 'No event arrived from your website. Install the tracking code and test it from the Connect tab.'));
		}

		if (!chat) {
			let ok = demo;
			let detail = say('تجريبي: ما فتحناش اللينك.', 'Practice: we did not open the link.');
			if (!demo)
				try {
					const page = await safeFetch(campaign.config.link, { maxBytes: 3_000_000, timeoutMs: 12_000 });
					ok = page.status >= 200 && page.status < 400;
					detail = ok ? say('الصفحة بتفتح.', 'The page opens.') : say(`الصفحة ردت بخطأ (${page.status}). افتحها بنفسك وصلّحها.`, `The page answered with an error (${page.status}). Open it yourself and fix it.`);
				} catch (error: any) {
					detail = say(`الصفحة ما فتحتش: ${error?.message || 'مفيش رد'}`, `The page did not open: ${error?.message || 'no response'}`);
				}
			add('link', ok, true, say('الرابط بيفتح', 'The link opens'), detail);
		}
		const caps = Boolean(c.settings.dailyCapMinor && c.settings.monthlyCapMinor);
		add('caps', caps, true, say('حد الصرف متحدد', 'Spending cap is set'), caps ? say('يومي وشهري.', 'Daily and monthly.') : say('حدد السقف اليومي والشهري من الإعدادات.', 'Set the daily and monthly caps in settings.'));

		const bad: string[] = [];
		for (const ad of ads) {
			const item = ad.content_item_id ? await this.store.one('mkt_content_items', { id: ad.content_item_id }) : null;
			const approved = item && ['approved', 'scheduled', 'published'].includes(item.status) && item.body === ad.config.text && (item.meta?.headline || '') === ad.config.headline && (item.meta?.image_url || null) === ad.config.imageUrl;
			if (!approved || checkContent({ kind: 'ad_copy', title: ad.name, body: ad.config.text, meta: ad.config }).some(x => x.level === 'block')) bad.push(ad.name);
		}
		add('ads', ads.length > 0 && !bad.length, true, say('الإعلانات متراجعة', 'Ads are reviewed'), !ads.length ? say('مفيش إعلانات في الحملة.', 'The campaign has no ads.') : bad.length ? say(`محتاجة موافقتك في المحتوى، أو اتغيرت بعد ما اخترتها: ${bad.join('، ')}`, `These need your approval in Content, or changed after you chose them: ${bad.join(', ')}`) : say('كل النصوص موافق عليها.', 'All texts are approved.'));
		if (!demo) {
			const noImage = ads.filter(a => !a.config.imageUrl).length;
			add('images', !noImage, true, say('كل إعلان ليه صورة', 'Every ad has a picture'), noImage ? say(`${noImage} إعلان من غير صورة. ضيف لينك الصورة من تبويب المحتوى.`, `${noImage} ad(s) have no picture. Add the picture link in the Content tab.`) : say('الصور موجودة.', 'Pictures are there.'));
			const page = Boolean((await this.integrations.row(c, 'meta'))?.config?.pageId);
			add('page', page, true, say('صفحة فيسبوك متحددة', 'Facebook page is set'), page ? say('الإعلان هينزل باسمها.', 'The ad runs under its name.') : say('اكتب رقم الصفحة في ربط ميتا.', 'Enter the page ID in the Meta connection.'));
		}
		const reply = Boolean(campaign.config.replyReady);
		add('reply', reply, false, say('طريقة الرد جاهزة', 'Reply plan is ready'), reply ? say('أكدت إن في حد هيرد.', 'You confirmed someone will reply.') : say('حدد مين هيرد وفي أنهي ساعات. العميل اللي ما يتردش عليه بيضيع.', 'Decide who replies and when. A lead nobody answers is lost.'));
		return out;
	}

	private async assertChecks(c: Ctx, id: string) {
		const failed = (await this.checks(c, id)).filter(x => x.blocking && !x.ok);
		if (failed.length) fail('checks_failed', say(`لسه في حاجات لازم تخلص: ${failed.map(f => `${f.title} (${f.detail})`).join(' ')}`, `Some things still need finishing: ${failed.map(f => `${f.title} (${f.detail})`).join(' ')}`), 422);
	}

	private async spendCheck(c: Ctx, platform: AdsPlatform, account: AdAccount, next: { id: string; name: string; dailyMinor: number; endsOn?: string | null; startsOn?: string | null }) {
		const [active, spent] = await Promise.all([platform.activeCampaigns(), platform.spentThisMonthMinor().catch((): null => null)]);
		return checkSpend({ settings: c.settings, accountCurrency: account.currency, today: todayIn(account.timezone || c.settings.timezone), active, next, spentThisMonthMinor: spent });
	}

	private async assertWrite(c: Ctx) {
		if (!(await this.integrations.canWrite(c))) fail('write_off', say('الربط للقراءة بس. فعّل صلاحية التعديل من تبويب الربط الأول.', 'The connection is read-only. Turn on edit permission in the Connect tab first.'), 409);
	}

	/** Creates the campaign PAUSED. It spends nothing until a separate approval. */
	async createPaused(c: Ctx, id: string): Promise<Row> {
		const campaign = await this.get(c, id);
		if (campaign.platform_id && campaign.status !== 'creating') fail('on_platform', say('الحملة اتعملت على المنصة قبل كده.', 'The campaign was already created on the platform.'));
		await this.assertWrite(c);
		await this.assertChecks(c, id);
		return platformCall(async () => {
			const platform = await this.integrations.ads(c);
			const account = await platform.account();
			const money = await this.spendCheck(c, platform, account, { id: campaign.platform_id || `new:${id}`, name: campaign.name, dailyMinor: campaign.daily_budget_minor, startsOn: campaign.starts_on, endsOn: campaign.ends_on });
			if (!money.ok) fail('spend_blocked', money.problems.map(p => p.message).join(' '), 422);
			const locked = await this.store.sql(`UPDATE mkt_campaigns SET status = 'creating', updated_at = now() WHERE id = $1 AND (status = 'draft' OR (status = 'creating' AND updated_at < now() - interval '3 minutes')) RETURNING id`, [id]);
			if (!locked.length) fail('busy', say('الحملة بتتعمل دلوقتي. استنى شوية وحدّث.', 'The campaign is being created now. Wait a little and refresh.'), 409);
			const ads = await this.ads(id);
			const meta = c.project.is_demo ? null : await this.integrations.row(c, 'meta');
			try {
				const made = await platform.createPaused({
					// The tag makes a retry find what the first try already created. Edited details get a new tag.
					tag: `${id.slice(0, 8)}-${payloadHash([campaign.name, campaign.objective, campaign.daily_budget_minor, campaign.starts_on, campaign.ends_on, campaign.config]).slice(0, 8)}`,
					name: campaign.name,
					objective: campaign.objective,
					dailyBudgetMinor: campaign.daily_budget_minor,
					startsOn: campaign.starts_on,
					endsOn: campaign.ends_on,
					pageId: meta?.config?.pageId || '',
					pixelId: meta?.config?.pixelId || null,
					countries: campaign.config.countries,
					ageMin: campaign.config.ageMin,
					ageMax: campaign.config.ageMax,
					ads: ads.map(a => ({ tag: a.id.slice(0, 13), name: a.name, text: a.config.text, headline: a.config.headline, link: a.config.link, imageUrl: a.config.imageUrl })),
				});
				await this.store.update('mkt_campaigns', { id }, { platform_id: made.campaignId, account_id: account.id, currency: account.currency, timezone: account.timezone });
				await this.store.sql(`UPDATE mkt_ad_sets SET platform_id = $2, status = 'paused' WHERE campaign_id = $1`, [id, made.adSetId]);
				for (const a of ads) await this.store.update('mkt_ads', { id: a.id }, { platform_id: made.adIds[a.id.slice(0, 13)], status: 'paused' });
				// Trust the platform's answer, not our own request.
				const state = await platform.status(made.campaignId);
				if (state.status !== 'PAUSED') {
					await platform.setStatus([made.campaignId], 'PAUSED');
					fail('not_paused', say('الحملة اتعملت بس ما كانتش متوقفة، فبعتنا أمر إيقاف فوراً. راجعها في مدير الإعلانات.', 'The campaign was created but was not paused, so we sent a pause right away. Check it in Ads Manager.'), 502);
				}
				const row = await this.store.update('mkt_campaigns', { id }, { status: 'paused', last_error: null });
				await this.store.audit(c.workspace.id, c.userId, 'campaign.create_paused', campaign.name, null, { account: account.id, platformId: made.campaignId, dailyMinor: campaign.daily_budget_minor });
				return { ...row, ads: await this.ads(id) };
			} catch (error: any) {
				const now = await this.store.get('mkt_campaigns', c.workspace.id, id);
				await this.store.update('mkt_campaigns', { id }, { status: now.platform_id ? 'paused' : 'draft', last_error: [error?.message, error?.detail].filter(Boolean).join(' ').slice(0, 800) });
				throw error;
			}
		});
	}

	/* ---------- Approvals: the only way to start or to spend more ---------- */
	private async launchPayload(c: Ctx, campaign: Row, account: AdAccount) {
		const ads = await this.ads(campaign.id);
		return {
			action: 'launch',
			campaignId: campaign.id,
			platformId: campaign.platform_id,
			name: campaign.name,
			account: account.id,
			accountName: account.name,
			currency: account.currency,
			objective: campaign.objective,
			dailyMinor: campaign.daily_budget_minor,
			startsOn: campaign.starts_on,
			endsOn: campaign.ends_on,
			countries: campaign.config.countries || [],
			ages: [campaign.config.ageMin, campaign.config.ageMax],
			ads: ads.map(a => ({ id: a.platform_id, name: a.name, text: a.config.text, headline: a.config.headline, link: a.config.link || '', image: a.config.imageUrl || null })),
			dailyCapMinor: c.settings.dailyCapMinor,
			monthlyCapMinor: c.settings.monthlyCapMinor,
		};
	}

	private async budgetPayload(campaign: Row, account: AdAccount, newDailyMinor: number) {
		return { action: 'budget', campaignId: campaign.id, platformId: campaign.platform_id, name: campaign.name, account: account.id, accountName: account.name, currency: account.currency, oldDailyMinor: campaign.daily_budget_minor, dailyMinor: newDailyMinor, endsOn: campaign.ends_on };
	}

	/** Prepares the approval screen. Nothing on the platform changes here. */
	async propose(c: Ctx, id: string, action: 'launch' | 'budget', body: any = {}) {
		const campaign = await this.get(c, id);
		if (!campaign.platform_id) fail('not_created', say('اعمل الحملة متوقفة الأول.', 'Create the campaign paused first.'));
		if (action === 'launch' && RUNNING.includes(campaign.status)) fail('already_running', say('الحملة شغالة بالفعل.', 'The campaign is already running.'));
		await this.assertWrite(c);
		if (action === 'launch') await this.assertChecks(c, id);
		return platformCall(async () => {
			const platform = await this.integrations.ads(c);
			const account = await platform.account();
			const daily = action === 'launch' ? campaign.daily_budget_minor : Number(body?.dailyBudgetMinor);
			if (action === 'budget') {
				const problem = editProblem({ launchedAt: campaign.launched_at, oldDailyMinor: campaign.daily_budget_minor, newDailyMinor: daily, settings: c.settings });
				if (problem) fail('budget_blocked', problem, 422);
			}
			const money = await this.spendCheck(c, platform, account, { id: campaign.platform_id, name: campaign.name, dailyMinor: daily, startsOn: campaign.starts_on, endsOn: campaign.ends_on });
			// Lowering a budget is always safe, even when the account is already over its cap.
			if (!money.ok && !(action === 'budget' && daily < campaign.daily_budget_minor)) fail('spend_blocked', money.problems.map(p => p.message).join(' '), 422);
			const payload = action === 'launch' ? await this.launchPayload(c, campaign, account) : await this.budgetPayload(campaign, account, daily);
			await this.store.sql(`UPDATE mkt_approvals SET status = 'replaced', updated_at = now() WHERE target_id = $1 AND status = 'pending'`, [id]);
			const approval = await this.store.insert('mkt_approvals', { ...this.scope(c), action, target_id: id, payload, payload_hash: payloadHash(payload), expires_at: new Date(Date.now() + c.settings.approvalMinutes * 60_000) });
			return { approval, money, spendCapSet: account.spendCapSet ?? null, checks: action === 'launch' ? await this.checks(c, id) : [] };
		});
	}

	async reject(c: Ctx, id: string) {
		const approval = await this.store.get('mkt_approvals', c.workspace.id, id);
		const row = await this.store.update('mkt_approvals', { id, status: 'pending' }, { status: 'rejected', decided_by: c.userId, decided_at: new Date() });
		if (!row) fail('used', say('الطلب ده اتقفل قبل كده.', 'This request was already closed.'));
		await this.store.audit(c.workspace.id, c.userId, `approval.reject.${approval.action}`, approval.payload.name);
		return row;
	}

	async approve(c: Ctx, id: string) {
		const approval = await this.store.get('mkt_approvals', c.workspace.id, id);
		if (approval.project_id !== c.project.id) fail('other_project', say('الموافقة دي لمشروع تاني. افتح المشروع ده الأول.', 'This approval is for another project. Open that project first.'), 409);
		const campaign = await this.get(c, approval.target_id);
		await this.assertWrite(c);
		return platformCall(async () => {
			const platform = await this.integrations.ads(c);
			// Free a lock left behind by a crashed server, then take it. The database allows one at a time.
			await this.store.sql(`UPDATE mkt_approvals SET status = 'interrupted' WHERE workspace_id = $1 AND status = 'executing' AND updated_at < now() - interval '5 minutes'`, [c.workspace.id]);
			let taken: Row[];
			try {
				taken = await this.store.sql(`UPDATE mkt_approvals SET status = 'executing', decided_by = $2, decided_at = now(), updated_at = now() WHERE id = $1 AND status = 'pending' AND expires_at > now() RETURNING *`, [id, c.userId]);
			} catch (error: any) {
				if ((error?.code || error?.driverError?.code) === '23505') fail('busy', say('في عملية تانية بتتنفذ. استنى ثواني وجرّب تاني.', 'Another action is running. Wait a few seconds and try again.'), 409);
				throw error;
			}
			if (!taken.length) fail('approval_invalid', approvalProblem(approval, approval.payload) || say('الموافقة دي اتستخدمت. اطلب واحدة جديدة.', 'This approval was used. Ask for a new one.'), 409);

			const finish = (status: string, result: any) => this.store.update('mkt_approvals', { id }, { status, result });
			try {
				const account = await platform.account();
				const payload = approval.action === 'launch' ? await this.launchPayload(c, campaign, account) : await this.budgetPayload(campaign, account, approval.payload.dailyMinor);
				const problem = approvalProblem({ ...approval, status: 'pending' }, payload);
				if (problem) fail('approval_invalid', problem, 409);
				const live = await platform.status(campaign.platform_id);
				if (live.dailyMinor !== campaign.daily_budget_minor) fail('budget_changed', say('ميزانية الحملة على المنصة مختلفة عن اللي هنا. حد عدّلها من مدير الإعلانات. حدّث الأرقام وراجع تاني.', 'The campaign budget on the platform differs from the one here. Someone changed it in Ads Manager. Refresh the numbers and review again.'), 409);
				const lowering = approval.action === 'budget' && payload.dailyMinor < campaign.daily_budget_minor;
				const money = await this.spendCheck(c, platform, account, { id: campaign.platform_id, name: campaign.name, dailyMinor: payload.dailyMinor, startsOn: campaign.starts_on, endsOn: campaign.ends_on });
				if (!money.ok && !lowering) fail('spend_blocked', money.problems.map(p => p.message).join(' '), 422);
				const result = approval.action === 'launch' ? await this.launch(c, platform, campaign) : await this.changeBudget(c, platform, campaign, payload.dailyMinor);
				await finish('executed', { maxDayMinor: money.maxDayMinor });
				await this.store.audit(c.workspace.id, c.userId, `campaign.${approval.action}`, campaign.name, { status: campaign.status, dailyMinor: campaign.daily_budget_minor }, { status: result.status, dailyMinor: result.daily_budget_minor, approval: id });
				return result;
			} catch (error: any) {
				const body: any = error instanceof HttpException ? error.getResponse() : null;
				await finish('failed', { message: body?.message || error?.message || 'failed' });
				throw error;
			}
		});
	}

	private async launch(c: Ctx, platform: AdsPlatform, campaign: Row) {
		const ads = await this.ads(campaign.id);
		await this.store.update('mkt_campaigns', { id: campaign.id }, { status: 'launching' });
		try {
			// The campaign itself goes last: until then nothing below it can spend.
			const below = [...ads.map(a => a.platform_id), ads[0]?.ad_set_platform_id].filter(Boolean);
			if (campaign.provider !== 'demo' || below.length) await platform.setStatus(below, 'ACTIVE');
			await platform.setStatus([campaign.platform_id], 'ACTIVE');
			const state = await platform.status(campaign.platform_id);
			if (state.status !== 'ACTIVE') fail('not_active', say('المنصة ما شغلتش الحملة. راجعها في مدير الإعلانات.', 'The platform did not start the campaign. Check it in Ads Manager.'), 502);
		} catch (error: any) {
			// If we cannot tell what happened, the safe answer is "paused".
			const stopped = await platform.setStatus([campaign.platform_id], 'PAUSED').then(() => true, () => false);
			await this.store.update('mkt_campaigns', { id: campaign.id }, { status: stopped ? 'paused' : 'launching', last_error: stopped ? say('التشغيل فشل، فالحملة رجعت متوقفة.', 'Starting failed, so the campaign is back to paused.') : say('التشغيل فشل ومقدرناش نتأكد إنها متوقفة. راجعها في مدير الإعلانات حالاً.', 'Starting failed and we could not confirm it is paused. Check it in Ads Manager now.') });
			throw error;
		}
		await this.store.sql(`UPDATE mkt_ads SET status = 'active' WHERE ad_set_id IN (SELECT id FROM mkt_ad_sets WHERE campaign_id = $1)`, [campaign.id]);
		return this.store.update('mkt_campaigns', { id: campaign.id }, { status: 'active', launched_at: campaign.launched_at || new Date(), last_edit_at: new Date(), last_error: null });
	}

	private async changeBudget(c: Ctx, platform: AdsPlatform, campaign: Row, minor: number) {
		await platform.setDailyBudget(campaign.platform_id, minor);
		if (campaign.provider !== 'demo') {
			const state = await platform.status(campaign.platform_id);
			if (state.dailyMinor !== minor) fail('budget_not_changed', say('المنصة ما أكدتش الميزانية الجديدة. راجعها في مدير الإعلانات.', 'The platform did not confirm the new budget. Check it in Ads Manager.'), 502);
		}
		return this.store.update('mkt_campaigns', { id: campaign.id }, { daily_budget_minor: minor, last_edit_at: new Date() });
	}

	/* ---------- Stopping never needs an approval ---------- */
	async pause(c: Ctx, id: string, actor = c.userId) {
		const campaign = await this.get(c, id);
		if (!campaign.platform_id) fail('not_created', say('الحملة لسه مسودة ومش بتصرف.', 'The campaign is still a draft and is not spending.'));
		return platformCall(async () => {
			const platform = await this.integrations.ads(c);
			await platform.setStatus([campaign.platform_id], 'PAUSED');
			const row = await this.store.update('mkt_campaigns', { id }, { status: 'paused', last_error: null });
			await this.store.sql(`UPDATE mkt_approvals SET status = 'replaced', updated_at = now() WHERE target_id = $1 AND status = 'pending'`, [id]);
			await this.store.audit(c.workspace.id, actor, 'campaign.pause', campaign.name, { status: campaign.status }, { status: 'paused' });
			return row;
		});
	}

	/** Pauses everything this page created, and names what else is still running on the account. */
	async stopAll(c: Ctx, actor = c.userId) {
		await this.store.sql(`UPDATE mkt_approvals SET status = 'replaced', updated_at = now() WHERE project_id IN (SELECT id FROM mkt_projects WHERE workspace_id = $1 AND is_demo = $2) AND status = 'pending'`, [c.workspace.id, c.project.is_demo]);
		const rows = await this.store.sql(`SELECT * FROM mkt_campaigns WHERE workspace_id = $1 AND provider = $2 AND platform_id IS NOT NULL`, [c.workspace.id, c.project.is_demo ? 'demo' : 'meta']);
		const platform = await platformCall(() => this.integrations.ads(c));
		const stopped: string[] = [];
		const failed: { name: string; reason: string }[] = [];
		await Promise.all(
			rows.map(async row => {
				try {
					await platform.setStatus([row.platform_id], 'PAUSED');
					await this.store.update('mkt_campaigns', { id: row.id }, { status: 'paused', last_error: null });
					if (row.status !== 'paused') stopped.push(row.name);
				} catch (error: any) {
					// A campaign already known to be paused is not a failure worth an alarm.
					if (row.status !== 'paused') failed.push({ name: row.name, reason: [error?.message, error?.detail].filter(Boolean).join(' ') });
					this.logger.warn(`Could not pause ${row.platform_id}: ${error?.message}`);
				}
			}),
		);
		const outside = c.project.is_demo ? [] : await platform.activeCampaigns().then(list => list.filter(a => !rows.some(r => r.platform_id === a.id)).map(a => a.name), (): string[] => null);
		await this.store.audit(c.workspace.id, actor, 'campaign.stop_all', null, null, { stopped, failed: failed.map(f => f.name) });
		return { stopped, failed, outside };
	}

	/** Copies the real state from the platform, in case something changed in Ads Manager. */
	async refresh(c: Ctx) {
		if (c.project.is_demo) return;
		const platform = await this.integrations.ads(c);
		for (const row of await this.store.find('mkt_campaigns', { project_id: c.project.id, provider: 'meta' })) {
			if (!row.platform_id) continue;
			const state = await platform.status(row.platform_id).catch((): null => null);
			if (!state) continue;
			const status = state.status === 'ACTIVE' ? 'active' : 'paused';
			const daily = state.dailyMinor ?? row.daily_budget_minor;
			if (status === row.status && daily === row.daily_budget_minor) continue;
			await this.store.update('mkt_campaigns', { id: row.id }, { status, daily_budget_minor: daily, launched_at: status === 'active' && !row.launched_at ? new Date() : undefined });
			await this.store.audit(c.workspace.id, 'platform', 'campaign.changed_outside', row.name, { status: row.status, dailyMinor: row.daily_budget_minor }, { status, dailyMinor: daily });
		}
	}
}
