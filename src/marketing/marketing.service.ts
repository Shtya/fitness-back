import { HttpException, Injectable, Logger } from '@nestjs/common';
import type { z } from 'zod';
import { DEMO_BRIEF, DEMO_CONTENT, DEMO_NAME, DEMO_RESEARCH, DEMO_STRATEGY } from './ai/demo-content';
import { DEMO_BRIEF_EN, DEMO_CONTENT_EN, DEMO_NAME_EN, DEMO_RESEARCH_EN, DEMO_STRATEGY_EN } from './ai/demo-content-en';
import { MarketingAiService } from './ai/marketing-ai.service';
import { briefText, outside, researchText } from './ai/prompts';
import { templateStrategy } from './ai/template';
import { adAnalysisSchema, answerSchema, Brief, briefSchema, CONTENT_KINDS, contentSchema, ContentDraft, researchSchema, Strategy, STRATEGY_PARTS, StrategyPart, strategyProblem, strategySchema } from './ai/schemas';
import { canMove, checkContent } from './logic/content-check';
import { adSetCapacity, unitEconomics } from './logic/economics';
import { addDays, todayIn } from './logic/guard';
import { MarketingSettings, mergeSettings, readSettingsPatch } from './logic/settings';
import { MarketingStore, Row } from './marketing.store';
import { LESSON_IDS } from './lessons';
import { DEMO_ACCOUNT, DEMO_CAMPAIGNS } from './platforms/demo-ads';

import { lang, say } from './lang';

const demo = () => (lang() === 'en' ? { DEMO_BRIEF: DEMO_BRIEF_EN, DEMO_CONTENT: DEMO_CONTENT_EN, DEMO_NAME: DEMO_NAME_EN, DEMO_RESEARCH: DEMO_RESEARCH_EN, DEMO_STRATEGY: DEMO_STRATEGY_EN } : { DEMO_BRIEF, DEMO_CONTENT, DEMO_NAME, DEMO_RESEARCH, DEMO_STRATEGY });

export type Ctx = { userId: string; workspace: Row; project: Row; settings: MarketingSettings; today: string };

/** The one error shape of this module: a code for the screen and a sentence for the person. */
export const fail = (code: string, message: string, status = 400): never => {
	throw new HttpException({ code, message }, status);
};
export function read<T extends z.ZodType>(schema: T, body: any): z.infer<T> {
	const result = schema.safeParse(body ?? {});
	if (!result.success) fail('bad_input', say(`في بيانات مش مظبوطة: ${result.error.issues.map(i => i.path.join('.') || 'الطلب').join('، ')}`, `Some details are not valid: ${result.error.issues.map(i => i.path.join('.') || 'the request').join(', ')}`));
	return result.data as z.infer<T>;
}

/** The demo has its own caps so the whole journey can be tried before setting real ones. */
const DEMO_CAPS = { currency: 'EGP', timezone: 'Africa/Cairo', dailyCapMinor: 60_000, monthlyCapMinor: 1_500_000 };
const STALE_JOB = `interval '15 minutes'`;

@Injectable()
export class MarketingService {
	private readonly logger = new Logger(MarketingService.name);

	constructor(readonly store: MarketingStore, readonly ai: MarketingAiService) {}

	/* ---------- Workspace and projects ---------- */
	async ctx(user: any): Promise<Ctx> {
		const userId = String(user?.id || '');
		if (!userId) fail('no_user', say('سجّل دخول الأول.', 'Sign in first.'), 401);
		let workspace = await this.store.one('mkt_workspaces', { owner_user_id: userId });
		if (!workspace) {
			await this.store.insertOnce('mkt_workspaces', { owner_user_id: userId });
			workspace = await this.store.one('mkt_workspaces', { owner_user_id: userId });
		}
		let project = workspace.active_project_id ? await this.store.one('mkt_projects', { id: workspace.active_project_id, workspace_id: workspace.id }) : null;
		project ||= await this.store.one('mkt_projects', { workspace_id: workspace.id }, 'created_at ASC');
		if (!project) {
			project = await this.createDemo(workspace);
			workspace = (await this.store.update('mkt_workspaces', { id: workspace.id }, { active_project_id: project.id })) || workspace;
		}
		return this.contextFor(userId, workspace, project);
	}

	contextFor(userId: string, workspace: Row, project: Row): Ctx {
		const settings = mergeSettings({ ...workspace.settings, ...(project.is_demo ? DEMO_CAPS : {}) });
		return { userId, workspace, project, settings, today: todayIn(settings.timezone) };
	}

	private scope(c: Ctx) {
		return { workspace_id: c.workspace.id, project_id: c.project.id };
	}

	private async createDemo(workspace: Row) {
		// The practice project is written once, in the language the page was open in at that moment.
		const { DEMO_BRIEF, DEMO_CONTENT, DEMO_NAME, DEMO_RESEARCH, DEMO_STRATEGY } = demo();
		const project = await this.store.insert('mkt_projects', { workspace_id: workspace.id, name: DEMO_NAME, is_demo: true, brief: DEMO_BRIEF });
		const scope = { workspace_id: workspace.id, project_id: project.id };
		const today = todayIn(DEMO_CAPS.timezone);
		for (const item of DEMO_RESEARCH) await this.store.insert('mkt_research_items', { ...scope, ...item, source_type: 'demo' });
		await this.store.insert('mkt_strategies', { ...scope, version: 1, content: DEMO_STRATEGY, note: say('نسخة تجريبية', 'Practice version') });
		// The demo joins its plan on day 10, so there is something to look at in every tab.
		for (const t of DEMO_STRATEGY.plan) await this.store.insert('mkt_tasks', { ...scope, due_on: addDays(today, t.day - 10), title: t.title, detail: t.detail, tab: t.tab, done_at: t.day < 9 ? new Date() : null });
		for (const [i, item] of DEMO_CONTENT.entries()) await this.saveDraft(scope, item, i < 2 ? 'approved' : i < 4 ? 'review' : 'draft');
		const texts = DEMO_CONTENT.filter(i => i.kind === 'ad_copy');
		for (const [i, demo] of DEMO_CAMPAIGNS.entries()) {
			const campaign = await this.store.insert('mkt_campaigns', { ...scope, provider: 'demo', account_id: DEMO_ACCOUNT.id, name: say(demo.name, demo.nameEn), objective: 'messages', status: 'active', platform_id: demo.id, daily_budget_minor: demo.daily, currency: 'EGP', timezone: DEMO_ACCOUNT.timezone, launched_at: new Date(Date.now() - 20 * 86_400_000), config: { countries: ['EG'], ageMin: 25, ageMax: 45 } });
			const set = await this.store.insert('mkt_ad_sets', { workspace_id: workspace.id, campaign_id: campaign.id, name: say(demo.name, demo.nameEn), status: 'active', platform_id: `demo_set_${i + 1}` });
			await this.store.insert('mkt_ads', { workspace_id: workspace.id, ad_set_id: set.id, name: texts[i].title, status: 'active', platform_id: `demo_ad_${i + 1}`, config: { text: texts[i].body, headline: texts[i].headline } });
		}
		const stages = ['new', 'new', 'talking', 'interested', 'won', 'lost'];
		for (const [i, stage] of stages.entries())
			await this.store.insert('mkt_leads', { ...scope, name: say(`عميل تجريبي ${i + 1}`, `Practice lead ${i + 1}`), stage, source: i % 2 ? 'whatsapp' : 'instagram', notes: say('بيانات تجريبية', 'Practice data'), follow_up_at: i < 3 ? new Date(Date.now() + (i - 1) * 86_400_000) : null, value_minor: stage === 'won' ? 120_000 : null, currency: 'EGP' });
		return project;
	}

	async projects(c: Ctx) {
		return this.store.find('mkt_projects', { workspace_id: c.workspace.id }, 'created_at ASC');
	}

	async createProject(c: Ctx, name: string) {
		const clean = String(name || '').trim().slice(0, 160);
		if (!clean) fail('name_required', say('اكتب اسم المشروع.', 'Write the project name.'));
		if ((await this.projects(c)).length >= 20) fail('too_many', say('وصلت لأقصى عدد مشاريع (20).', 'You reached the maximum number of projects (20).'));
		const project = await this.store.insert('mkt_projects', { workspace_id: c.workspace.id, name: clean, brief: briefSchema.parse({ product: clean }) });
		await this.store.update('mkt_workspaces', { id: c.workspace.id }, { active_project_id: project.id });
		await this.store.audit(c.workspace.id, c.userId, 'project.create', clean);
		return project;
	}

	/** Starts the practice project over. Real projects are never touched. */
	async resetDemo(c: Ctx) {
		await this.store.sql(`DELETE FROM mkt_projects WHERE workspace_id = $1 AND is_demo = true`, [c.workspace.id]);
		const project = await this.createDemo(c.workspace);
		await this.store.update('mkt_workspaces', { id: c.workspace.id }, { active_project_id: project.id });
		return project;
	}

	async openProject(c: Ctx, id: string) {
		const project = await this.store.get('mkt_projects', c.workspace.id, id);
		await this.store.update('mkt_workspaces', { id: c.workspace.id }, { active_project_id: project.id });
		return project;
	}

	async saveBrief(c: Ctx, body: any) {
		const brief = read(briefSchema, { ...c.project.brief, ...(body?.brief || {}) });
		if (brief.saleLink && !/^https?:\/\/[^\s]+\.[^\s]+/i.test(brief.saleLink)) fail('bad_link', say('اللينك لازم يبدأ بـ https://', 'The link must start with https://'));
		const name = body?.name === undefined ? undefined : String(body.name).trim().slice(0, 160) || undefined;
		await this.store.update('mkt_projects', { id: c.project.id }, { brief, name });
		return this.project({ ...c, project: { ...c.project, brief, name: name || c.project.name } });
	}

	economics(c: Ctx) {
		const b: Brief = c.project.brief;
		if (b.priceMinor == null || b.costMinor == null) return null;
		return unitEconomics(b.priceMinor, b.costMinor, c.settings.cpaSharePct);
	}

	project(c: Ctx) {
		const brief: Brief = briefSchema.parse(c.project.brief);
		const economics = this.economics(c);
		const weekly = brief.monthlyBudgetMinor ? Math.round((brief.monthlyBudgetMinor * 7) / 30) : 0;
		return {
			id: c.project.id,
			name: c.project.name,
			isDemo: c.project.is_demo,
			publicKey: c.project.public_key,
			brief,
			missing: this.missing(brief),
			economics,
			capacity: economics?.maxCpaMinor ? adSetCapacity(weekly, economics.maxCpaMinor, c.settings.eventsPerAdSetWeek) : null,
		};
	}

	private missing(b: Brief) {
		const out: string[] = [];
		for (const key of ['product', 'what', 'buyer', 'country'] as const) if (!String(b[key]).trim()) out.push(key);
		for (const key of ['priceMinor', 'costMinor', 'monthlyBudgetMinor', 'saleHappensOn'] as const) if (b[key] === null) out.push(key);
		return out;
	}

	async saveSettings(c: Ctx, body: any) {
		const { patch, rejected } = readSettingsPatch(body);
		if (rejected.length) fail('bad_settings', say(`القيم دي مش مقبولة: ${rejected.join('، ')}`, `These values are not accepted: ${rejected.join(', ')}`));
		if (c.project.is_demo && ['dailyCapMinor', 'monthlyCapMinor', 'currency'].some(k => k in patch)) fail('demo_caps', say('سقف المشروع التجريبي ثابت. افتح مشروعك الحقيقي وحدد سقفه من هناك.', 'The practice project\'s caps are fixed. Open your real project and set its caps there.'));
		const next = { ...c.workspace.settings, ...patch };
		const merged = mergeSettings(next);
		if (merged.dailyCapMinor && merged.monthlyCapMinor && merged.dailyCapMinor > merged.monthlyCapMinor) fail('caps_order', say('السقف اليومي ما ينفعش يبقى أكبر من الشهري.', 'The daily cap cannot be larger than the monthly cap.'));
		await this.store.update('mkt_workspaces', { id: c.workspace.id }, { settings: next });
		await this.store.audit(c.workspace.id, c.userId, 'settings.update', null, Object.fromEntries(Object.keys(patch).map(k => [k, (c.settings as any)[k]])), patch);
		return merged;
	}

	/* ---------- Long jobs: they keep running when the page closes ---------- */
	async runJob(c: Ctx, kind: string, stepNames: string[], work: (step: (index: number) => Promise<void>) => Promise<any>) {
		await this.store.sql(`UPDATE mkt_jobs SET status = 'failed', error = $2::jsonb WHERE project_id = $1 AND status = 'running' AND updated_at < now() - ${STALE_JOB}`, [c.project.id, JSON.stringify({ code: 'interrupted', message: say('السيرفر اتعاد تشغيله في النص. ابدأ تاني.', 'The server restarted in the middle. Start again.') })]);
		const running = await this.store.one('mkt_jobs', { project_id: c.project.id, kind, status: 'running' });
		if (running) return running;
		const steps = (at: number) => stepNames.map((name, i) => ({ name, status: i < at ? 'done' : i === at ? 'running' : 'waiting' }));
		const row = await this.store.insertOnce('mkt_jobs', { ...this.scope(c), kind, steps: steps(0) });
		if (!row) return this.store.one('mkt_jobs', { project_id: c.project.id, kind });
		void (async () => {
			try {
				const result = await work(async index => void (await this.store.update('mkt_jobs', { id: row.id }, { steps: steps(index) })));
				await this.store.update('mkt_jobs', { id: row.id }, { status: 'done', steps: steps(stepNames.length), result: result ?? {} });
			} catch (error: any) {
				const body = error instanceof HttpException ? (error.getResponse() as any) : null;
				if (!body) this.logger.error(`Marketing job ${kind} failed: ${error?.stack || error}`);
				await this.store.update('mkt_jobs', { id: row.id }, { status: 'failed', error: { code: body?.code || 'failed', message: body?.message || say('حصلت مشكلة ومكملناش. جرّب تاني.', 'Something went wrong and we stopped. Try again.') } }).catch(() => null);
			}
		})();
		return row;
	}

	jobs(c: Ctx) {
		return this.store.find('mkt_jobs', { project_id: c.project.id }, 'created_at DESC', 10);
	}

	/* ---------- Research ---------- */
	research(c: Ctx) {
		return this.store.find('mkt_research_items', { project_id: c.project.id }, 'created_at ASC');
	}

	async addResearch(c: Ctx, body: any) {
		const kind = ['competitor', 'pain', 'objection', 'note'].includes(body?.kind) ? body.kind : fail('bad_kind', say('اختار نوع المعلومة.', 'Choose the type of note.'));
		const title = String(body?.title || '').trim().slice(0, 300) || fail('title_required', say('اكتب عنوان.', 'Write a title.'));
		const url = String(body?.source_url || '').trim();
		if (url && !/^https?:\/\//i.test(url)) fail('bad_link', say('اللينك لازم يبدأ بـ https://', 'The link must start with https://'));
		return this.store.insert('mkt_research_items', { ...this.scope(c), kind, title, body: String(body?.body || '').slice(0, 4000), source_url: url || null, source_type: 'manual' });
	}

	async startResearch(c: Ctx) {
		if (c.project.is_demo) fail('demo_only', say('بحث المشروع التجريبي جاهز. اعمل مشروعك عشان ندور على سوقك إنت.', 'The practice project\'s research is ready-made. Create your own project so we search your market.'));
		const brief: Brief = c.project.brief;
		if (!brief.product || !brief.what || !brief.country) fail('brief_missing', say('كمّل اسم المنتج ووصفه والبلد الأول.', 'Fill in the product name, description and country first.'));
		return this.runJob(c, 'research', [say('بندور على المنافسين والمشاكل', 'Looking for competitors and problems'), say('بنرتب النتايج ومصادرها', 'Sorting the results and their sources'), say('بنحفظ', 'Saving')], async step => {
			const text = briefText(brief, c.settings.currency, this.economics(c));
			const found = await this.ai.search(c.workspace, 'research', `Research the market for this business. Use web search.\n\n${text}\n\nFind 3 to 5 real competitors serving the same place, what customers complain about, and why they hesitate to buy. For each finding give the exact page address it came from. If you cannot find something, say so. Do not fill gaps from memory.`);
			await step(1);
			if (!found.urls.length) fail('no_sources', say('البحث ما رجعش مصادر نعتمد عليها. وضّح المنتج والمدينة أكتر وجرّب تاني.', 'The search returned no sources we can rely on. Describe the product and city more clearly and try again.'), 422);
			const list = found.urls.map(u => u.url).join('\n');
			const parsed = await this.ai.json(c.workspace, {
				purpose: 'research',
				task: 'task',
				schema: researchSchema,
				prompt: `Turn these research notes into a list: 3 to 5 competitors, 3 to 6 customer problems (pain) and 2 to 5 objections. Use only what the notes say. source_url must be copied exactly from the allowed list, or null.\n\nAllowed addresses:\n${list}\n\nNotes:\n${outside(found.notes, 30000)}`,
			});
			await step(2);
			const allowed = new Set(found.urls.map(u => u.url));
			// A finding whose link the search never returned is dropped, not kept without its source.
			const items = parsed.items.filter(i => i.source_url && allowed.has(i.source_url));
			if (!items.length) fail('no_sources', say('النتايج طلعت من غير مصادر، فما حفظناهاش. جرّب تاني.', 'The results came without sources, so we did not save them. Try again.'), 422);
			await this.store.sql(`DELETE FROM mkt_research_items WHERE project_id = $1 AND source_type = 'web'`, [c.project.id]);
			for (const item of items) await this.store.insert('mkt_research_items', { ...this.scope(c), ...item, source_type: 'web' });
			return { saved: items.length, dropped: parsed.items.length - items.length };
		});
	}

	async analyseAd(c: Ctx, text: string) {
		const ad = String(text || '').trim();
		if (ad.length < 20) fail('ad_short', say('الصق نص الإعلان كامل (20 حرف على الأقل).', 'Paste the full ad text (at least 20 characters).'));
		if (c.project.is_demo)
			return { hook: say('تجريبي: بيبدأ بسؤال عن مشكلة يومية.', 'Practice: it opens with a question about a daily problem.'), promise: say('تجريبي: توفير وقت.', 'Practice: saving time.'), proof: say('تجريبي: مفيش دليل في النص.', 'Practice: no proof in the text.'), weakness: say('تجريبي: السعر مش واضح.', 'Practice: the price is unclear.'), idea_for_us: say('تجريبي: نكتب السعر في أول سطرين.', 'Practice: put the price in the first two lines.') };
		const result = await this.ai.json(c.workspace, { purpose: 'ad_analysis', task: 'task', schema: adAnalysisSchema, effort: 'low', maxTokens: 6000, prompt: `Analyse this competitor ad for a beginner, one or two sentences per field. For "idea_for_us" suggest an original idea. Never copy their wording.\n\nOur business:\n${briefText(c.project.brief, c.settings.currency, this.economics(c))}\n\nThe ad:\n${outside(ad)}` });
		await this.store.insert('mkt_research_items', { ...this.scope(c), kind: 'note', title: say(`تحليل إعلان: ${result.hook}`, `Ad analysis: ${result.hook}`).slice(0, 300), body: [result.promise, result.weakness, result.idea_for_us].join('\n'), source_type: 'ai' });
		return result;
	}

	/* ---------- Strategy ---------- */
	async strategies(c: Ctx) {
		const versions = await this.store.find('mkt_strategies', { project_id: c.project.id }, 'version DESC', 50);
		return { current: versions.find(v => v.is_current) || null, versions: versions.map(v => ({ id: v.id, version: v.version, note: v.note, is_current: v.is_current, created_at: v.created_at })) };
	}

	private async saveStrategy(c: Ctx, content: Strategy, note: string) {
		const [{ next }] = await this.store.sql(`SELECT COALESCE(MAX(version), 0)::int + 1 AS next FROM mkt_strategies WHERE project_id = $1`, [c.project.id]);
		await this.store.sql(`UPDATE mkt_strategies SET is_current = false WHERE project_id = $1`, [c.project.id]);
		return this.store.insert('mkt_strategies', { ...this.scope(c), version: next, content, note });
	}

	private async replaceTasks(c: Ctx, plan: Strategy['plan']) {
		await this.store.sql(`DELETE FROM mkt_tasks WHERE project_id = $1 AND done_at IS NULL`, [c.project.id]);
		for (const t of plan) await this.store.insert('mkt_tasks', { ...this.scope(c), due_on: addDays(c.today, t.day - 1), title: t.title.slice(0, 300), detail: t.detail, tab: t.tab });
	}

	async generateStrategy(c: Ctx, part?: StrategyPart) {
		if (part && !STRATEGY_PARTS.includes(part)) fail('bad_part', say('الجزء ده مش موجود.', 'That part does not exist.'));
		const { current } = await this.strategies(c);
		if (part && !current) fail('no_strategy', say('اعمل الخطة كاملة الأول.', 'Make the full plan first.'));
		if (!c.project.is_demo) {
			const missing = this.missing(briefSchema.parse(c.project.brief));
			if (missing.length) fail('brief_missing', say('كمّل بيانات المشروع الأول عشان الخطة تطلع على مقاسك.', 'Complete the project details first so the plan fits you.'));
		}
		return this.runJob(c, 'strategy', [say('بنقرا المشروع والبحث', 'Reading the project and research'), part ? say('بنكتب الجزء من جديد', 'Rewriting the part') : say('بنكتب الخطة', 'Writing the plan'), say('بنراجع ونحفظ', 'Checking and saving')], async step => {
			await step(1);
			let content: Strategy;
			if (c.project.is_demo) content = part ? { ...current.content, [part]: demo().DEMO_STRATEGY[part] } : demo().DEMO_STRATEGY;
			else {
				const text = `Business:\n${briefText(c.project.brief, c.settings.currency, this.economics(c))}\n\nResearch:\n${outside(researchText(await this.research(c)), 12000)}`;
				const rules = `Choose 1 or 2 channels to start and list the postponed ones with reasons. The budget split must add up to 100. The plan has at least one small task for each day from 1 to 30, doable by a beginner in under an hour, and "tab" is the app tab where it is done: project, plan, content, campaigns, results, leads, connect, learn. The target is a forecast that starts with "${say('تقدير:', 'Estimate:')}" and states its assumption.`;
				if (part) {
					const schema = strategySchema.pick({ [part]: true } as any);
					const old = JSON.stringify(current.content);
					const patch: any = await this.ai.json(c.workspace, { purpose: 'strategy', task: 'strategy', schema: schema as any, check: strategyProblem, prompt: `${text}\n\nCurrent strategy:\n${outside(old, 30000)}\n\nWrite a different and better version of only this part: "${part}". Keep it consistent with the rest.\n${rules}`, maxTokens: 24000 });
					content = { ...current.content, ...patch };
				} else content = (await this.ai.json(c.workspace, { purpose: 'strategy', task: 'strategy', schema: strategySchema, check: strategyProblem, effort: 'high', maxTokens: 48000, prompt: `${text}\n\nWrite the full marketing strategy for the next 30 days.\n${rules}` })) as Strategy;
			}
			await step(2);
			const row = await this.saveStrategy(c, content, part ? say(`كتابة جديدة: ${part}`, `Rewritten: ${part}`) : say('خطة كاملة', 'Full plan'));
			if (!part || part === 'plan') await this.replaceTasks(c, content.plan);
			return { version: row.version };
		});
	}

	/** A starter plan from the project details alone, so the Plan tab works without the assistant. */
	async templateStrategy(c: Ctx) {
		const { current } = await this.strategies(c);
		if (current) fail('has_strategy', say('عندك خطة بالفعل. عدّلها من تبويب الخطة.', 'You already have a plan. Edit it in the Plan tab.'), 409);
		const content = read(strategySchema, templateStrategy(briefSchema.parse(c.project.brief || {})));
		const row = await this.saveStrategy(c, content, say('قالب للبداية', 'Starter template'));
		await this.replaceTasks(c, content.plan);
		return { version: row.version };
	}

	async editStrategy(c: Ctx, body: any) {
		const { current } = await this.strategies(c);
		if (!current) fail('no_strategy', say('مفيش خطة نعدلها لسه.', 'There is no plan to edit yet.'));
		const part = STRATEGY_PARTS.includes(body?.part) ? (body.part as StrategyPart) : fail('bad_part', say('الجزء ده مش موجود.', 'That part does not exist.'));
		const content = read(strategySchema, { ...current.content, [part]: body.value });
		const problem = strategyProblem({ [part]: content[part] } as any);
		if (problem) fail('bad_strategy', part === 'budget' ? say('مجموع نسب الميزانية لازم يبقى 100%.', 'The budget shares must add up to 100%.') : part === 'channels' ? say('اختار قناة أو اتنين بس للبداية.', 'Choose only one or two channels to start.') : say('خطة الأيام لازم تغطي 30 يوم.', 'The daily plan must cover 30 days.'));
		const row = await this.saveStrategy(c, content, say('تعديل بإيدك', 'Edited by you'));
		if (part === 'plan') await this.replaceTasks(c, content.plan);
		return row;
	}

	/** An old version comes back as a new one, so nothing is ever lost. */
	async restoreStrategy(c: Ctx, id: string) {
		const old = await this.store.get('mkt_strategies', c.workspace.id, id);
		if (old.project_id !== c.project.id) fail('not_found', say('النسخة دي مش من المشروع ده.', 'This version is not from this project.'), 404);
		const row = await this.saveStrategy(c, old.content, say(`رجوع لنسخة ${old.version}`, `Back to version ${old.version}`));
		await this.replaceTasks(c, old.content.plan);
		return row;
	}

	/* ---------- Tasks ---------- */
	tasks(c: Ctx) {
		return this.store.find('mkt_tasks', { project_id: c.project.id }, 'due_on ASC, created_at ASC');
	}
	async setTask(c: Ctx, id: string, done: boolean) {
		await this.store.get('mkt_tasks', c.workspace.id, id);
		return this.store.update('mkt_tasks', { id, workspace_id: c.workspace.id }, { done_at: done ? new Date() : null });
	}

	/* ---------- Content ---------- */
	content(c: Ctx) {
		return this.store.find('mkt_content_items', { project_id: c.project.id }, 'created_at DESC');
	}

	private saveDraft(scope: Row, item: ContentDraft, status = 'draft') {
		const { kind, angle, title, body, ...meta } = item;
		return this.store.insert('mkt_content_items', { ...scope, kind, angle: angle.slice(0, 160), title: title.slice(0, 300), body, meta: Object.fromEntries(Object.entries(meta).filter(([, v]) => v !== null)), status });
	}

	async generateContent(c: Ctx, body: any) {
		const kinds = (Array.isArray(body?.kinds) ? body.kinds : []).filter((k: any) => (CONTENT_KINDS as readonly string[]).includes(k));
		if (!kinds.length) fail('kinds_required', say('اختار نوع محتوى واحد على الأقل.', 'Choose at least one content type.'));
		const count = Math.min(12, Math.max(1, Math.round(Number(body?.count) || 6)));
		const { current } = await this.strategies(c);
		if (!current) fail('no_strategy', say('اعمل الخطة الأول، عشان المحتوى يطلع منها.', 'Make the plan first, so the content comes from it.'));
		return this.runJob(c, 'content', [say('بنقرا الخطة', 'Reading the plan'), say('بنكتب المحتوى', 'Writing the content'), say('بنراجع ونحفظ', 'Checking and saving')], async step => {
			await step(1);
			let items: ContentDraft[];
			if (c.project.is_demo) items = demo().DEMO_CONTENT.filter(i => kinds.includes(i.kind)).slice(0, count);
			else {
				const { plan, ...strategy } = current.content;
				const note = String(body?.note || '').slice(0, 1000);
				items = (await this.ai.json(c.workspace, {
					purpose: 'content',
					task: 'task',
					schema: contentSchema,
					maxTokens: 32000,
					prompt: `Business:\n${briefText(c.project.brief, c.settings.currency, this.economics(c))}\n\nStrategy:\n${outside(JSON.stringify(strategy), 20000)}\n\nWrite exactly ${count} pieces, spread over these kinds: ${kinds.join(', ')}. Use different angles. Each piece must be ready to use without editing.\nad_copy: hook in the first line, under 500 characters, with a headline under 40 characters. video_script: 15 to 30 seconds with scenes. image_brief: one photo the owner can take with a phone. landing: the full page text in order. Fill "cta" for everything except image_brief.${note ? `\n\nThe owner asked for:\n${outside(note)}` : ''}`,
					check: v => (v.items.length ? null : 'write the pieces'),
				})).items.slice(0, count);
			}
			await step(2);
			for (const item of items) await this.saveDraft(this.scope(c), item);
			return { saved: items.length };
		});
	}

	async createContent(c: Ctx, body: any) {
		const kind = (CONTENT_KINDS as readonly string[]).includes(body?.kind) ? body.kind : fail('bad_kind', say('اختار نوع المحتوى.', 'Choose the content type.'));
		return this.store.insert('mkt_content_items', { ...this.scope(c), kind, title: String(body?.title || '').trim().slice(0, 300) || say('من غير عنوان', 'Untitled'), body: String(body?.body || '').slice(0, 20000), meta: this.meta(body?.meta) });
	}

	private meta(input: any): Row {
		const out: Row = {};
		for (const key of ['headline', 'cta', 'image_url', 'link']) if (typeof input?.[key] === 'string') out[key] = input[key].trim().slice(0, 1000);
		for (const key of ['image_url', 'link']) if (out[key] && !/^https:\/\//i.test(out[key])) fail('bad_link', say('اللينك لازم يبدأ بـ https://', 'The link must start with https://'));
		if (Array.isArray(input?.scenes)) out.scenes = input.scenes.slice(0, 20).map((s: any) => ({ seconds: String(s?.seconds || '').slice(0, 20), visual: String(s?.visual || '').slice(0, 500), voice: String(s?.voice || '').slice(0, 500) }));
		return out;
	}

	async editContent(c: Ctx, id: string, body: any) {
		const item = await this.store.get('mkt_content_items', c.workspace.id, id);
		if (['published', 'publishing'].includes(item.status)) fail('published', say('المحتوى ده اتنشر خلاص. اعمل نسخة جديدة منه.', 'This content is already published. Make a new copy of it.'));
		return this.store.update('mkt_content_items', { id }, {
			title: body?.title === undefined ? undefined : String(body.title).trim().slice(0, 300) || say('من غير عنوان', 'Untitled'),
			body: body?.body === undefined ? undefined : String(body.body).slice(0, 20000),
			meta: body?.meta === undefined ? undefined : { ...item.meta, ...this.meta(body.meta) },
			// An approval covers the exact text, so any change needs a new one.
			status: 'draft',
			scheduled_for: null,
		});
	}

	async moveContent(c: Ctx, id: string, to: string, when?: string) {
		const item = await this.store.get('mkt_content_items', c.workspace.id, id);
		if (!canMove(item.status, to)) fail('bad_move', say('الخطوة دي مش متاحة من الحالة الحالية.', 'This step is not available from the current status.'));
		const checks = checkContent(item as any);
		if (to === 'approved') {
			const block = checks.filter(x => x.level === 'block');
			if (block.length) fail('content_blocked', say(`مينفعش يتوافق عليه: ${block.map(b => b.message).join(' ')}`, `It cannot be approved: ${block.map(b => b.message).join(' ')}`), 422);
		}
		let scheduled: Date | null | undefined;
		if (to === 'scheduled') {
			scheduled = new Date(when);
			if (!when || Number.isNaN(+scheduled) || +scheduled < Date.now()) fail('bad_date', say('اختار ميعاد جاي.', 'Choose a future time.'));
		} else if (to === 'approved' || to === 'draft') scheduled = null;
		const row = await this.store.update('mkt_content_items', { id, status: item.status }, { status: to, scheduled_for: scheduled, published_at: to === 'published' ? new Date() : undefined });
		if (!row) fail('changed', say('المحتوى اتغير من مكان تاني. حدّث الصفحة.', 'The content was changed elsewhere. Refresh the page.'), 409);
		if (to === 'approved' || to === 'published') await this.store.audit(c.workspace.id, c.userId, `content.${to}`, item.title, { status: item.status }, { status: to });
		return row;
	}

	/* ---------- Lessons and the assistant ---------- */
	async lessons(c: Ctx) {
		return this.store.find('mkt_lessons_progress', { workspace_id: c.workspace.id });
	}
	async saveLesson(c: Ctx, id: string, body: any) {
		if (!LESSON_IDS.includes(id)) fail('not_found', say('الدرس ده مش موجود.', 'That lesson does not exist.'), 404);
		return this.store.upsert('mkt_lessons_progress', { workspace_id: c.workspace.id, lesson_id: id, answer: String(body?.answer || '').slice(0, 2000), done_at: body?.done === false ? null : new Date() }, ['workspace_id', 'lesson_id']);
	}

	async ask(c: Ctx, body: any, facts: string) {
		const question = String(body?.question || '').trim();
		if (question.length < 2) fail('question_required', say('اكتب سؤالك.', 'Write your question.'));
		const { current } = await this.strategies(c);
		return this.ai.json(c.workspace, {
			purpose: 'assistant',
			task: 'task',
			schema: answerSchema,
			effort: 'low',
			maxTokens: 6000,
			prompt: `The owner is on the "${String(body?.tab || 'home').slice(0, 20)}" tab. Answer in at most 6 short sentences. "next_step" is one concrete action and "tab" is where to do it.\n\nBusiness:\n${briefText(briefSchema.parse(c.project.brief), c.settings.currency, this.economics(c))}\nThis is ${c.project.is_demo ? 'the made-up practice project' : 'a real project'}.\n\nFacts computed by the app:\n${facts}\n\nStrategy summary: ${current ? outside(current.content.summary, 1500) : 'none yet'}\n\nQuestion:\n${outside(question, 1500)}`,
		});
	}
}
