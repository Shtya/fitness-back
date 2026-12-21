import { Injectable, Logger } from '@nestjs/common';
import { MarketingAiService } from './ai/marketing-ai.service';
import { reportSchema } from './ai/schemas';
import { CampaignsService } from './campaigns.service';
import { IntegrationsService } from './integrations.service';
import { Advice, diagnose } from './logic/diagnose';
import { confidence, rates, sumMetrics, Totals } from './logic/economics';
import { addDays, monthEnd } from './logic/guard';
import { LESSON_IDS } from './lessons';
import { Ctx, fail, MarketingService } from './marketing.service';
import { MarketingStore, Row } from './marketing.store';
import { demoMetrics } from './platforms/demo-ads';
import { say } from './lang';

const DAYS = [7, 14, 30];

@Injectable()
export class ResultsService {
	private readonly logger = new Logger(ResultsService.name);
	constructor(
		private readonly store: MarketingStore,
		private readonly marketing: MarketingService,
		private readonly integrations: IntegrationsService,
		private readonly campaigns: CampaignsService,
		private readonly ai: MarketingAiService,
	) {}

	/* ---------- Bringing the numbers in ---------- */
	async sync(c: Ctx, days = 30) {
		if (c.project.is_demo) {
			await this.refreshAdvice(c);
			return { synced: ['demo'], failed: [] as any[] };
		}
		const readers = await this.integrations.readers(c);
		if (!readers.length) fail('not_connected', say('مفيش منصة متوصلة نجيب منها أرقام. وصّل ميتا من تبويب الربط.', 'No connected platform to fetch numbers from. Connect Meta in the Connect tab.'), 409);
		const from = addDays(c.today, -days);
		const synced: string[] = [];
		const failed: { provider: string; message: string }[] = [];
		await Promise.all(
			readers.map(async ({ name, account, reader }) => {
				const own = { workspace_id: c.workspace.id, provider: name };
				try {
					// The account may already be on tomorrow's date in its own time zone.
					const rows = await reader.metrics(from, addDays(c.today, 1));
					for (const { campaign_name, ...row } of rows)
						await this.store.upsert('mkt_metrics_daily', { workspace_id: c.workspace.id, project_id: c.project.id, provider: name, account_id: account, campaign_name, ...row, synced_at: new Date() }, ['project_id', 'provider', 'account_id', 'campaign_ref', 'day']);
					await this.store.update('mkt_integrations', own, { last_sync_at: new Date(), last_error: null, status: 'connected' });
					synced.push(name);
				} catch (error: any) {
					const message = [error?.message, error?.detail].filter(Boolean).join(' ');
					this.logger.warn(`Sync of ${name} failed: ${message}`);
					// The last real numbers stay on screen with their date.
					await this.store.update('mkt_integrations', own, { last_error: message.slice(0, 500), ...(error?.code === 'token' || error?.code === 'permission' ? { status: 'error' } : {}) });
					failed.push({ provider: name, message });
				}
			}),
		);
		if (synced.includes('meta')) await this.campaigns.refresh(c);
		if (synced.length) await this.refreshAdvice(c);
		return { synced, failed };
	}

	private async rows(c: Ctx, from: string, to: string): Promise<Row[]> {
		if (c.project.is_demo) return demoMetrics(from, to, c.today).map(r => ({ ...r, provider: 'demo' }));
		return this.store.sql(`SELECT * FROM mkt_metrics_daily WHERE project_id = $1 AND day BETWEEN $2 AND $3 ORDER BY day`, [c.project.id, from, to]);
	}

	private isChat(c: Ctx) {
		return c.project.brief?.saleHappensOn !== 'site';
	}

	/** Sales closed by the owner outside the site come from the customers board, not from the platform. */
	private async wonLeads(c: Ctx, from: string, to: string) {
		return this.store.sql(
			`SELECT l.value_minor, l.currency, l.utm->>'ad_id' AS ad_id, (l.won_at AT TIME ZONE $4)::date AS day, s.campaign_id, k.platform_id AS campaign_ref
			 FROM mkt_leads l LEFT JOIN mkt_ads a ON a.platform_id = l.utm->>'ad_id' AND a.workspace_id = l.workspace_id
			 LEFT JOIN mkt_ad_sets s ON s.id = a.ad_set_id LEFT JOIN mkt_campaigns k ON k.id = s.campaign_id
			 WHERE l.project_id = $1 AND l.stage = 'won' AND (l.won_at AT TIME ZONE $4)::date BETWEEN $2 AND $3`,
			[c.project.id, from, to, c.settings.timezone],
		);
	}

	/** Null when nothing was ever tracked: then it is "not set up", not "broken". */
	private async trackingWorks(c: Ctx): Promise<boolean | null> {
		if (c.project.is_demo) return true;
		if (this.isChat(c)) return null;
		const [row] = await this.store.sql(`SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE created_at > now() - interval '3 days')::int AS recent FROM mkt_tracking_events WHERE project_id = $1 AND is_test = false`, [c.project.id]);
		return row.total ? row.recent > 0 : null;
	}

	private async replyMinutes(c: Ctx): Promise<number | null> {
		if (c.project.is_demo || !this.isChat(c)) return null;
		const [wa] = await this.integrations.whatsapp(c);
		if (!wa) return null;
		const [row] = await this.store
			.sql(
				`SELECT AVG(EXTRACT(EPOCH FROM (o.at - i.at)) / 60)::float AS minutes FROM (
					SELECT m.conversation_id, MIN(m.created_at) AS at FROM meta_whatsapp_messages m JOIN meta_whatsapp_conversations v ON v.id = m.conversation_id
					WHERE v.config_id = $1 AND m.direction::text = 'inbound' AND v.created_at > now() - interval '14 days' GROUP BY 1) i
				 JOIN LATERAL (SELECT MIN(m.created_at) AS at FROM meta_whatsapp_messages m WHERE m.conversation_id = i.conversation_id AND m.direction::text = 'outbound' AND m.created_at > i.at) o ON o.at IS NOT NULL`,
				[wa.id],
			)
			.catch(() => [{ minutes: null }]);
		return row?.minutes ?? null;
	}

	/* ---------- The results screen ---------- */
	async results(c: Ctx, daysInput: any) {
		const days = DAYS.includes(Number(daysInput)) ? Number(daysInput) : 7;
		const from = addDays(c.today, -(days - 1));
		const beforeTo = addDays(from, -1);
		const beforeFrom = addDays(from, -days);
		const [now, before] = await Promise.all([this.rows(c, from, c.today), this.rows(c, beforeFrom, beforeTo)]);
		const useLeads = !c.project.is_demo && this.isChat(c);
		const [won, wonBefore] = useLeads ? await Promise.all([this.wonLeads(c, from, c.today), this.wonLeads(c, beforeFrom, beforeTo)]) : [[], []];
		const own = (rows: Row[]) => rows.filter(r => r.currency === c.settings.currency);
		const total = (rows: Row[], sales: Row[]): Totals => {
			const t = sumMetrics(own(rows));
			return useLeads ? { ...t, purchases: sales.length, revenueMinor: sales.reduce((sum, s) => sum + (s.currency === c.settings.currency ? s.value_minor || 0 : 0), 0) } : t;
		};
		const economics = this.marketing.economics(c);
		const current = total(now, won);
		const previous = total(before, wonBefore);
		const context = { trackingWorks: await this.trackingWorks(c), avgReplyMinutes: await this.replyMinutes(c) };

		const refs = [...new Set(now.map(r => `${r.provider}|${r.campaign_ref}`))];
		const mine = await this.store.find('mkt_campaigns', { project_id: c.project.id });
		const campaigns = refs.map(ref => {
			const rows = now.filter(r => `${r.provider}|${r.campaign_ref}` === ref);
			const { provider, campaign_ref } = rows[0];
			const local = mine.find(m => m.platform_id === campaign_ref) || null;
			const t = sumMetrics(own(rows));
			const sales = won.filter(w => w.campaign_ref === campaign_ref);
			// Without a known ad, a chat sale cannot be tied to a campaign, so no verdict on sales is given.
			const salesKnown = !useLeads || sales.length > 0 || Boolean(local);
			if (useLeads) Object.assign(t, { purchases: sales.length, revenueMinor: sales.reduce((sum, s) => sum + (s.value_minor || 0), 0) });
			const age = local?.launched_at ? (Date.now() - new Date(local.last_edit_at || local.launched_at).getTime()) / 86_400_000 : null;
			const inLearning = age !== null && age < c.settings.learningDays;
			return {
				ref: campaign_ref,
				provider,
				id: local?.id || null,
				status: local?.status || null,
				name: local?.name || rows[rows.length - 1].campaign_name,
				totals: t,
				rates: rates(t, economics?.profitMinor),
				confidence: confidence(t, c.settings),
				inLearning,
				advice: diagnose({ totals: t, settings: c.settings, today: c.today, profitPerSaleMinor: economics?.profitMinor ?? null, maxCpaMinor: salesKnown ? economics?.maxCpaMinor || null : null, currency: c.settings.currency, saleHappensOn: useLeads || c.project.is_demo ? 'chat' : 'site', inLearning, ...context }),
			};
		});

		const daily = [];
		for (let day = from; day <= c.today; day = addDays(day, 1)) {
			const t = sumMetrics(own(now.filter(r => r.day === day)));
			const sales = useLeads ? won.filter(w => w.day === day || (w.day instanceof Date && w.day.toISOString().slice(0, 10) === day)).length : t.purchases;
			daily.push({ day, spendMinor: t.spendMinor, leads: t.leads, purchases: sales });
		}
		const integrations = c.project.is_demo ? [] : await this.store.find('mkt_integrations', { workspace_id: c.workspace.id });
		const synced = integrations.map(i => i.last_sync_at).filter(Boolean).sort((a, b) => +new Date(b) - +new Date(a))[0] || null;
		return {
			days,
			from,
			to: c.today,
			currency: c.settings.currency,
			timezone: c.settings.timezone,
			hasData: current.impressions > 0 || current.spendMinor > 0,
			salesSource: c.project.is_demo ? 'demo' : useLeads ? 'leads' : 'platform',
			current: { totals: current, rates: rates(current, economics?.profitMinor) },
			previous: previous.impressions || previous.spendMinor ? { totals: previous, rates: rates(previous, economics?.profitMinor) } : null,
			economics,
			confidence: confidence(current, c.settings),
			trackingWorks: context.trackingWorks,
			avgReplyMinutes: context.avgReplyMinutes,
			campaigns,
			daily,
			otherCurrencies: [...new Set(now.map(r => r.currency).filter(x => x !== c.settings.currency))],
			connected: c.project.is_demo || integrations.some(i => i.status === 'connected'),
			lastSyncAt: c.project.is_demo ? new Date() : synced,
			errors: integrations.filter(i => i.last_error).map(i => ({ provider: i.provider, message: i.last_error })),
		};
	}

	/* ---------- Recommendations ---------- */
	private async refreshAdvice(c: Ctx) {
		const { campaigns } = await this.results(c, 14);
		const past = await this.store.find('mkt_recommendations', { project_id: c.project.id }, 'created_at DESC', 300);
		for (const item of campaigns) {
			const { advice } = item;
			// A stopped campaign only needs a recommendation when it is asked to run again.
			const useful = !['wait', 'keep'].includes(advice.action) && item.status !== 'paused';
			const open = past.filter(p => p.campaign_ref === item.ref && p.status === 'open');
			for (const old of open) if (!useful || old.payload.code !== advice.code) await this.store.update('mkt_recommendations', { id: old.id, status: 'open' }, { status: 'expired' });
			if (!useful) continue;
			const payload = { ...advice, campaign: item.name, campaignId: item.id, provider: item.provider };
			const same = open.find(p => p.payload.code === advice.code);
			if (same) await this.store.update('mkt_recommendations', { id: same.id }, { payload, review_on: advice.reviewOn });
			// A decided one stays quiet until its review date.
			else if (!past.some(p => p.campaign_ref === item.ref && p.payload.code === advice.code && ['accepted', 'rejected'].includes(p.status) && p.review_on > c.today))
				await this.store.insertOnce('mkt_recommendations', { workspace_id: c.workspace.id, project_id: c.project.id, campaign_ref: item.ref, fingerprint: `${item.ref}|${advice.code}|${c.today}`, payload, review_on: advice.reviewOn });
		}
	}

	async recommendations(c: Ctx) {
		const rows = await this.store.find('mkt_recommendations', { project_id: c.project.id }, 'created_at DESC', 100);
		if (!rows.length && c.project.is_demo) {
			await this.refreshAdvice(c);
			return this.store.find('mkt_recommendations', { project_id: c.project.id }, 'created_at DESC', 100);
		}
		return rows;
	}

	async decide(c: Ctx, id: string, body: any) {
		const rec = await this.store.get('mkt_recommendations', c.workspace.id, id);
		if (rec.project_id !== c.project.id) fail('not_found', say('التوصية دي مش من المشروع المفتوح.', 'This recommendation is not from the open project.'), 404);
		const accept = body?.accept === true;
		const advice: Advice & { campaignId?: string; campaign: string } = rec.payload;
		let outcome: any = null;
		if (accept && rec.status === 'open') {
			if (advice.action === 'pause' && advice.campaignId) {
				await this.campaigns.pause(c, advice.campaignId);
				outcome = { type: 'paused' };
			} else if (advice.action === 'raise' && advice.campaignId) {
				const campaign = await this.store.get('mkt_campaigns', c.workspace.id, advice.campaignId);
				const next = Math.floor(campaign.daily_budget_minor * (1 + c.settings.maxBudgetRaisePct / 100));
				// Agreeing with the advice only opens the approval screen. The budget changes there.
				outcome = { type: 'approval', ...(await this.campaigns.propose(c, campaign.id, 'budget', { dailyBudgetMinor: next })) };
			} else {
				await this.store.insert('mkt_tasks', { workspace_id: c.workspace.id, project_id: c.project.id, due_on: c.today, title: advice.suggestion.slice(0, 300), detail: `${advice.campaign}: ${advice.problem} ${advice.evidence}`, tab: advice.stage === 'measurement' ? 'connect' : advice.stage === 'clicks' ? 'content' : 'results' });
				outcome = { type: 'task' };
			}
		}
		const row = await this.store.update('mkt_recommendations', { id, status: 'open' }, { status: accept ? 'accepted' : 'rejected', note: String(body?.note || '').slice(0, 1000) || null, decided_at: new Date() });
		if (!row) fail('used', say('القرار ده اتسجل قبل كده.', 'This decision was already recorded.'), 409);
		await this.store.audit(c.workspace.id, c.userId, `recommendation.${accept ? 'accept' : 'reject'}`, advice.campaign, null, { code: advice.code, note: row.note });
		return { recommendation: row, outcome };
	}

	/* ---------- Lessons learned ---------- */
	notes(c: Ctx) {
		return this.store.find('mkt_research_items', { project_id: c.project.id, kind: ['worked', 'failed'] }, 'created_at DESC');
	}
	async addNote(c: Ctx, body: any) {
		const kind = ['worked', 'failed'].includes(body?.kind) ? body.kind : fail('bad_kind', say('اختار: نجح ولا فشل.', 'Choose: worked or failed.'));
		const title = String(body?.title || '').trim().slice(0, 500) || fail('title_required', say('اكتب اتعلمت إيه.', 'Write what you learned.'));
		return this.store.insert('mkt_research_items', { workspace_id: c.workspace.id, project_id: c.project.id, kind, title, body: '', source_type: 'manual' });
	}

	/** The facts the assistant may talk about. All computed here. */
	async facts(c: Ctx, days = 7) {
		const r = await this.results(c, days);
		const money = (n: number | null) => (n === null ? 'not enough data' : `${n / 100} ${r.currency}`);
		const line = (name: string, t: Totals, x: any) => `${name}: spend ${money(t.spendMinor)}, impressions ${t.impressions}, clicks ${t.clicks}, click rate ${x.ctrPct ?? 'not enough data'}%, leads ${t.leads}, cost per lead ${money(x.costPerLeadMinor)}, sales ${t.purchases}, cost per sale ${money(x.cpaMinor)}, profit after ads ${money(x.profitMinor)}`;
		if (!r.hasData) return `No ad results in the last ${days} days.`;
		return [
			line(`Last ${days} days`, r.current.totals, r.current.rates),
			r.previous ? line('The period before', r.previous.totals, r.previous.rates) : 'No earlier period to compare with.',
			`Most a sale may cost: ${money(r.economics?.maxCpaMinor ?? null)}. How much the data can be trusted: ${r.confidence}.`,
			...r.campaigns.slice(0, 10).map(x => `${line(`Campaign ${x.name}`, x.totals, x.rates)}. The app's advice: ${x.advice.problem} ${x.advice.suggestion}`),
		].join('\n');
	}

	async weeklyReport(c: Ctx) {
		const r = await this.results(c, 7);
		if (!r.hasData) fail('no_data', say('لسه مفيش بيانات كفاية لتقرير. التقرير محتاج أسبوع فيه إعلانات شغالة.', 'Not enough data for a report yet. The report needs a week with ads running.'));
		return this.marketing.runJob(c, 'report', [say('بنجمع الأرقام', 'Collecting the numbers'), say('بنكتب التقرير', 'Writing the report'), say('بنحفظ', 'Saving')], async step => {
			await step(1);
			const report = c.project.is_demo
				? { headline: say('تجريبي: الأسبوع ده الحملة الأولى شالت المبيعات.', 'Practice: this week the first campaign carried the sales.'), what_happened: [say('تجريبي: فكرة "الوقت" جابت أغلب الاشتراكات.', 'Practice: the "time" idea brought most subscriptions.'), say('تجريبي: فكرة "الفلوس" ناس كتير شافتها وقليل ضغط.', 'Practice: many people saw the "money" idea, but few clicked.')], why: [say('تجريبي: أول جملة في إعلان الفلوس طويلة.', 'Practice: the first line of the money ad is long.')], next_week: [say('سيب الحملة الأولى زي ما هي.', 'Leave the first campaign as it is.'), say('غيّر أول جملة في الإعلان التاني بس.', 'Change only the first line of the second ad.')], lesson: say('تجريبي: المشكلة اليومية شدت الناس أكتر من السعر.', 'Practice: the daily problem drew people more than the price.') }
				: await this.ai.json(c.workspace, { purpose: 'report', task: 'strategy', schema: reportSchema, prompt: `Write the weekly report for a beginner. Use only these facts, and copy numbers exactly. Where you guess a reason, say it is a guess. Two to four short points in each list.\n\n${await this.facts(c, 7)}`, maxTokens: 10000 });
			await step(2);
			return { report, from: r.from, to: r.to, totals: r.current.totals, rates: r.current.rates };
		});
	}

	/* ---------- Home ---------- */
	async overview(c: Ctx) {
		const store = this.store;
		const scope = { project_id: c.project.id };
		const [project, research, strategies, content, campaigns, approvals, recs, leads, lessons, tasks, week, month] = await Promise.all([
			Promise.resolve(this.marketing.project(c)),
			this.marketing.research(c),
			this.marketing.strategies(c),
			this.marketing.content(c),
			store.find('mkt_campaigns', scope),
			this.campaigns.pending(c),
			this.recommendations(c),
			store.find('mkt_leads', scope),
			this.marketing.lessons(c),
			this.marketing.tasks(c),
			this.results(c, 7),
			this.rows(c, `${c.today.slice(0, 7)}-01`, monthEnd(c.today)),
		]);
		const { platforms, whatsapp } = await this.integrations.list(c);
		const meta = platforms.find(p => p.provider === 'meta');
		const demo = c.project.is_demo;
		const chat = this.isChat(c);
		const running = campaigns.filter(x => ['active', 'launching'].includes(x.status));
		const openRecs = recs.filter(r => r.status === 'open');
		const approved = content.filter(x => ['approved', 'scheduled', 'published'].includes(x.status));
		const review = content.filter(x => x.status === 'review');
		const lessonsDone = lessons.filter(l => l.done_at && LESSON_IDS.includes(l.lesson_id)).length;
		const late = leads.filter(l => l.follow_up_at && new Date(l.follow_up_at) <= new Date() && !['won', 'lost'].includes(l.stage));
		const measured = demo || (chat ? whatsapp.connected || leads.length > 0 : week.trackingWorks === true);
		const strategy = Boolean(strategies.current);
		type State = 'todo' | 'active' | 'approval' | 'done' | 'problem';
		const step = (id: string, title: string, tab: string, status: State, action: string) => ({ id, title, tab, status, action });
		const journey = [
			step('idea', say('الفكرة', 'Idea'), 'project', project.missing.length ? (project.brief.product ? 'active' : 'todo') : 'done', say('كمّل بيانات مشروعك', 'Complete your project details')),
			step('research', say('البحث', 'Research'), 'project', research.filter(r => ['competitor', 'pain', 'objection'].includes(r.kind)).length >= 3 ? 'done' : research.length ? 'active' : 'todo', say('اعرف منافسينك ومشاكل عملاءك', 'Learn your competitors and customer problems')),
			step('strategy', say('الاستراتيجية', 'Strategy'), 'plan', strategy ? 'done' : 'todo', say('اعمل خطة التسويق', 'Make the marketing plan')),
			step('content', say('المحتوى', 'Content'), 'content', approved.length ? 'done' : review.length ? 'approval' : content.length ? 'active' : 'todo', review.length ? say('راجع المحتوى ووافق عليه', 'Review and approve the content') : say('جهّز أول محتوى', 'Prepare your first content')),
			step('measure', say('القياس', 'Tracking'), 'connect', week.trackingWorks === false ? 'problem' : measured ? 'done' : meta?.status === 'connected' ? 'active' : 'todo', week.trackingWorks === false ? say('القياس وقف. صلّحه', 'Tracking stopped. Fix it') : say('جهّز القياس', 'Set up tracking')),
			step('launch', say('الإطلاق', 'Launch'), 'campaigns', campaigns.some(x => x.last_error && x.status === 'launching') ? 'problem' : running.length ? 'done' : approvals.length || campaigns.some(x => x.status === 'paused') ? 'approval' : campaigns.length ? 'active' : 'todo', campaigns.some(x => x.status === 'paused') ? say('راجع الحملة المتوقفة', 'Review the paused campaign') : say('جهّز أول حملة', 'Prepare your first campaign')),
			step('optimize', say('التحسين', 'Improve'), 'results', openRecs.length ? 'approval' : week.hasData ? 'done' : 'todo', openRecs.length ? say('قرر في التوصية الجديدة', 'Decide on the new recommendation') : say('راجع النتايج', 'Review the results')),
			step('leads', say('متابعة العملاء', 'Lead follow-up'), 'leads', late.length ? 'problem' : leads.length ? 'done' : 'todo', late.length ? say('في عملاء ميعاد متابعتهم جه', 'Some leads are due for follow-up') : say('سجّل أول عميل', 'Record your first lead')),
			step('learn', say('التعلم', 'Learning'), 'learn', lessonsDone >= LESSON_IDS.length ? 'done' : lessonsDone ? 'active' : 'todo', say('خد درس في 3 دقايق', 'Take a 3-minute lesson')),
		];
		const today = sumMetrics(week.hasData ? (await this.rows(c, c.today, c.today)).filter(r => r.currency === c.settings.currency) : []);
		const monthTotals = sumMetrics(month.filter(r => r.currency === c.settings.currency));
		const spendKnown = demo || Boolean(meta?.lastSyncAt);
		const urgent = journey.find(s => s.status === 'problem') || journey.slice(0, 6).find(s => s.status !== 'done') || journey.find(s => s.status === 'approval') || journey.find(s => s.status !== 'done');
		const alerts: { level: 'danger' | 'warn'; text: string; tab: string }[] = [];
		const cap = c.settings;
		if (cap.dailyCapMinor && today.spendMinor > cap.dailyCapMinor) alerts.push({ level: 'danger', text: say('صرف النهارده عدى السقف اليومي.', 'Today\'s spend went over the daily cap.'), tab: 'campaigns' });
		if (cap.monthlyCapMinor && monthTotals.spendMinor > cap.monthlyCapMinor) alerts.push({ level: 'danger', text: say('صرف الشهر عدى السقف الشهري.', 'This month\'s spend went over the monthly cap.'), tab: 'campaigns' });
		for (const x of campaigns.filter(x => x.last_error)) alerts.push({ level: 'danger', text: `${x.name}: ${x.last_error}`, tab: 'campaigns' });
		for (const e of week.errors) alerts.push({ level: 'warn', text: say(`آخر تحديث من ${e.provider} فشل: ${e.message}`, `The last refresh from ${e.provider} failed: ${e.message}`), tab: 'connect' });
		if (week.trackingWorks === false) alerts.push({ level: 'warn', text: say('ما وصلش أي حدث من موقعك من 3 أيام.', 'No event has arrived from your website for 3 days.'), tab: 'connect' });
		if (late.length) alerts.push({ level: 'warn', text: say(`${late.length} عميل ميعاد متابعتهم جه.`, `${late.length} lead(s) are due for follow-up.`), tab: 'leads' });
		if (!demo && running.length && !(cap.dailyCapMinor && cap.monthlyCapMinor)) alerts.push({ level: 'danger', text: say('في حملات شغالة من غير سقف صرف.', 'Campaigns are running without a spending cap.'), tab: 'connect' });

		return {
			project,
			projects: (await this.marketing.projects(c)).map(p => ({ id: p.id, name: p.name, isDemo: p.is_demo })),
			settings: cap,
			today: c.today,
			journey,
			progress: Math.round((journey.filter(s => s.status === 'done').length / journey.length) * 100),
			next: urgent ? { title: urgent.action, tab: urgent.tab, step: urgent.id } : null,
			spend: { known: spendKnown, todayMinor: spendKnown ? today.spendMinor : null, monthMinor: spendKnown ? monthTotals.spendMinor : null, dailyCapMinor: cap.dailyCapMinor, monthlyCapMinor: cap.monthlyCapMinor, asOf: week.lastSyncAt },
			week: week.hasData ? { totals: week.current.totals, rates: week.current.rates, maxCpaMinor: week.economics?.maxCpaMinor ?? null, salesSource: week.salesSource } : null,
			tasks: tasks.filter(t => !t.done_at && t.due_on <= c.today).slice(0, 3),
			tasksToday: tasks.filter(t => t.due_on === c.today).length,
			alerts,
			waiting: { approvals, content: review.length, recommendations: openRecs.length },
			running: running.map(x => ({ id: x.id, name: x.name })),
			writeEnabled: demo || Boolean(meta?.writeEnabled),
			aiConfigured: this.ai.configured(),
			jobs: await this.marketing.jobs(c),
		};
	}
}
