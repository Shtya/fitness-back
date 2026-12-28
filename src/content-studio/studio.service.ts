import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { Actor, CsStore, Row } from './cs.store';
import { addDays, cairoDay, cairoLocal, cairoToUtc, hijri, occasionsOn } from './cs.dates';
import { day, fail, parse, text } from './cs.errors';
import { FlowService } from './flow.service';
import { IdeasService } from './ideas.service';
import { JobsService } from './jobs.service';
import { NotifyService } from './notify.service';
import { ClaudeProvider } from './providers/ai.provider';
import { KEYS } from './keys';
import { GeminiClient } from './providers/gemini';
import { MetaProvider } from './providers/meta.provider';
import { MediaProviders } from './providers/media.provider';
import { BufferProvider } from './providers/publish.provider';
import { LocalRenderProvider } from './providers/render.provider';
import { ElevenLabsProvider } from './providers/voice.provider';
import { PublishService } from './publish.service';
import { sourceGaps } from './script.logic';
import { SettingsService } from './settings.service';

@Injectable()
export class StudioService {
	constructor(
		private readonly store: CsStore, private readonly settings: SettingsService, private readonly ideas: IdeasService, private readonly flow: FlowService, private readonly jobs: JobsService, private readonly publish: PublishService, private readonly notify: NotifyService,
		private readonly ai: ClaudeProvider, private readonly voice: ElevenLabsProvider, private readonly media: MediaProviders, private readonly buffer: BufferProvider, private readonly renderer: LocalRenderProvider, private readonly gemini: GeminiClient, private readonly meta: MetaProvider,
	) {}

	async home() {
		const today = cairoDay();
		const from = cairoToUtc(`${today}T00:00`), to = cairoToUtc(`${addDays(today, 1)}T00:00`);
		const [waiting, posts, failed, unknown, ready, balance, spending, plan, emergency, jobs, counts] = await Promise.all([
			this.store.sql(`SELECT id, title, stage, category, updated_at FROM cs_ideas WHERE stage IN ('script_review','video_review') AND archived_at IS NULL ORDER BY updated_at LIMIT 50`),
			this.store.sql(`SELECT p.id, p.idea_id, p.platform, p.status, p.mode, p.scheduled_at, p.url, p.demo, i.title FROM cs_posts p JOIN cs_ideas i ON i.id = p.idea_id WHERE p.status <> 'cancelled' AND p.scheduled_at >= $1 AND p.scheduled_at < $2 ORDER BY p.scheduled_at`, [from, to]),
			this.store.sql(`SELECT id, title, failure FROM cs_ideas WHERE failure IS NOT NULL AND archived_at IS NULL ORDER BY updated_at DESC LIMIT 30`),
			this.store.sql(`SELECT p.id, p.idea_id, p.platform, p.error, i.title FROM cs_posts p JOIN cs_ideas i ON i.id = p.idea_id WHERE p.status = 'unknown'`),
			this.store.sql(`SELECT COUNT(*)::int AS n FROM cs_ideas WHERE stage IN ('approved','scheduled') AND archived_at IS NULL`),
			this.ideas.balance(), this.settings.spending(), this.settings.get('plan'), this.settings.emergency(), this.jobs.active(),
			this.store.sql(`SELECT stage, COUNT(*)::int AS n FROM cs_ideas GROUP BY stage`),
		]);
		const stock = ready[0].n, days = Math.floor(stock / plan.perDay);
		return { today, hijri: hijri(today, (await this.settings.get('calendar')).hijriOffset).label, waiting, posts: posts.map((p): Row => ({ ...p, local: cairoLocal(p.scheduled_at) })), failed, unknown, stock: { count: stock, days, low: days < plan.stockDays, min: plan.stockDays }, balance, spending, emergency, jobs, counts: Object.fromEntries(counts.map(c => [c.stage, c.n])) };
	}

	/* ---------- Calendar ---------- */
	async calendar(q: any) {
		const { from, to } = parse(z.object({ from: day, to: day }), q);
		if (to < from || addDays(from, 62) < to) fail('bad_range', 'المدة دي أكبر من شهرين.', 400);
		const { hijriOffset, season } = await this.settings.get('calendar');
		const [custom, posts, planned, tray] = await Promise.all([
			this.store.sql('SELECT * FROM cs_occasions WHERE starts_on <= $2 AND ends_on >= $1 ORDER BY starts_on', [from, to]),
			this.store.sql(`SELECT p.*, i.title, i.category, i.stage FROM cs_posts p JOIN cs_ideas i ON i.id = p.idea_id WHERE p.status <> 'cancelled' AND p.scheduled_at >= $1 AND p.scheduled_at < $2 ORDER BY p.scheduled_at`, [cairoToUtc(`${from}T00:00`), cairoToUtc(`${addDays(to, 1)}T00:00`)]),
			this.store.sql(`SELECT id, title, category, stage, planned_on FROM cs_ideas i WHERE archived_at IS NULL AND planned_on BETWEEN $1 AND $2 AND NOT EXISTS (SELECT 1 FROM cs_posts p WHERE p.idea_id = i.id AND p.status <> 'cancelled') ORDER BY created_at`, [from, to]),
			this.store.sql(`SELECT id, title, category, stage FROM cs_ideas WHERE archived_at IS NULL AND planned_on IS NULL AND stage IN ('script_approved','voice','video','video_review','approved') ORDER BY updated_at DESC LIMIT 60`),
		]);
		const days: Row[] = [];
		for (let d = from; d <= to; d = addDays(d, 1)) days.push({ day: d, hijri: hijri(d, hijriOffset), occasions: [...occasionsOn(d, hijriOffset, season), ...custom.filter(o => o.starts_on <= d && o.ends_on >= d).map(o => ({ key: 'custom', id: o.id, title: o.title }))] });
		return { today: cairoDay(), hijriOffset, days, posts: posts.map(p => ({ id: p.id, ideaId: p.idea_id, title: p.title, category: p.category, platform: p.platform, status: p.status, mode: p.mode, demo: p.demo, local: cairoLocal(p.scheduled_at) })), planned, tray };
	}
	async addOccasion(actor: Actor, body: unknown) {
		const f = parse(z.object({ title: text(80), startsOn: day, endsOn: day.nullish() }), body);
		const end = f.endsOn || f.startsOn;
		if (end < f.startsOn) fail('bad_range', 'نهاية المناسبة قبل بدايتها.', 400);
		const row = await this.store.insert('cs_occasions', { title: f.title, starts_on: f.startsOn, ends_on: end });
		await this.store.audit(actor, 'occasion.add', row.id, { title: f.title });
		return row;
	}

	/* ---------- Services and the stop button ---------- */
	health() { return [this.ai.health(), this.voice.health(), ...this.media.all().map(p => p.health()), this.meta.health(), this.buffer.health(), this.renderer.health(), this.notify.health()]; }
	async test(actor: Actor, name: string) {
		const result = await this.check(name);
		await this.store.audit(actor, 'service.test', name, { ok: result.ok });
		return result;
	}
	private async check(name: string): Promise<{ ok: boolean; message: string }> {
		const all: Record<string, { test: () => Promise<{ ok: boolean; message: string }> }> = { [this.ai.health().name]: this.ai, [this.voice.health().name]: this.voice, [this.buffer.health().name]: this.buffer, [this.renderer.health().name]: this.renderer, gemini: this.gemini, meta: this.meta, [this.notify.health().name]: this.notify, ...Object.fromEntries(this.media.all().map(p => [p.health().name, p])) };
		if (!Object.prototype.hasOwnProperty.call(all, name)) return fail('bad_service', 'الخدمة دي مش موجودة.', 404);
		return all[name].test().catch((e: any) => ({ ok: false, message: e?.getResponse?.()?.message || (e?.service ? e.message : 'الاختبار فشل.') }));
	}

	/* ---------- Keys typed on the page ---------- */
	/** Which ones are there and where they came from. A saved value is never sent back. */
	async keys() {
		const rows = await this.settings.keyRows();
		return Object.entries(KEYS).map(([name, k]) => {
			const row = rows.find(r => r.name === k.env), open = Boolean(this.settings.savedKey(k.env));
			const from = open ? 'page' : this.settings.env(k.env) || (k.also && this.settings.env(k.also)) ? 'server' : null;
			return { name, from, savedAt: open ? row?.updated_at : null, broken: Boolean(row) && !open, account: name === 'meta' && from ? { page: this.meta.account('facebook'), instagram: this.meta.can('instagram') ? this.meta.account('instagram') : null } : null };
		});
	}
	async saveKey(actor: Actor, name: string, body: unknown) {
		const k = Object.prototype.hasOwnProperty.call(KEYS, name) ? KEYS[name] : fail('bad_key', 'الخدمة دي مش موجودة.', 404);
		const f = parse(z.object({ value: z.string().trim().min(3).max(1000).regex(/^[\x21-\x7e]+$/), pageId: z.string().regex(/^\d{3,30}$/).nullish() }), body);
		let result: { ok: boolean; message: string; pages?: { id: string; name: string }[] };
		if (name === 'meta') {
			const pages = await this.meta.pages(f.value);
			if (!pages.length) fail('no_pages', 'التوكن ده مالوش صفحة بصلاحية النشر. اختار الصفحة وانت بتعمل التوكن، ومعاها pages_show_list وpages_read_engagement وpages_manage_posts.', 422);
			const page = f.pageId ? pages.find(p => p.id === f.pageId) : pages.length === 1 ? pages[0] : null;
			if (!page) return { ok: false, message: 'التوكن سليم وعليه أكتر من صفحة. اختار صفحة النشر.', pages: pages.map(p => ({ id: p.id, name: p.name })) };
			await this.settings.setKeys(actor, { CONTENT_STUDIO_META_TOKEN: page.token, CONTENT_STUDIO_META_PAGE_ID: page.id, CONTENT_STUDIO_META_PAGE_NAME: page.name, CONTENT_STUDIO_META_IG_ID: page.ig?.id || null, CONTENT_STUDIO_META_IG_NAME: page.ig?.username || null });
			result = { ok: true, message: this.meta.health().note };
		} else {
			await this.settings.setKeys(actor, { [k.env]: f.value });
			result = k.test ? await this.check(k.test) : { ok: true, message: 'اتحفظ.' };
		}
		await this.store.audit(actor, 'key.save', name, { ok: result.ok });
		return result;
	}
	async removeKey(actor: Actor, name: string) {
		const k = Object.prototype.hasOwnProperty.call(KEYS, name) ? KEYS[name] : fail('bad_key', 'الخدمة دي مش موجودة.', 404);
		await this.settings.setKeys(actor, { [k.env]: null, ...(name === 'meta' ? { CONTENT_STUDIO_META_PAGE_ID: null, CONTENT_STUDIO_META_PAGE_NAME: null, CONTENT_STUDIO_META_IG_ID: null, CONTENT_STUDIO_META_IG_NAME: null } : {}) });
		await this.store.audit(actor, 'key.remove', name);
		return this.keys();
	}

	async setEmergency(actor: Actor, body: unknown) {
		const { on } = parse(z.object({ on: z.boolean() }), body);
		if (on === (await this.settings.emergency())) return { on };
		await this.settings.raw('emergency', { on, by: actor.name, at: new Date().toISOString() });
		await this.store.audit(actor, on ? 'emergency.on' : 'emergency.off');
		if (on) await this.publish.pullBackAll();
		await this.notify.send('emergency', on ? '🛑 إيقاف الطوارئ اشتغل: كل التوليد والنشر الآلي واقف.' : '▶️ إيقاف الطوارئ اتقفل: الشغل رجع.');
		return { on };
	}

	audit(q: any) {
		const before = /^\d{1,15}$/.test(q?.before || '') ? q.before : null;
		return this.store.sql(`SELECT a.*, i.title FROM cs_audit_log a LEFT JOIN cs_ideas i ON i.id::text = a.target WHERE ($1::bigint IS NULL OR a.id < $1) AND ($2 = '' OR a.target = $2) ORDER BY a.id DESC LIMIT 100`, [before, String(q?.target || '').slice(0, 60)]);
	}
	costs() {
		return this.store.sql(`SELECT service, demo, COUNT(*)::int AS n, SUM(usd)::float AS usd FROM cs_costs WHERE created_at >= date_trunc('month', now() AT TIME ZONE 'Africa/Cairo') AT TIME ZONE 'Africa/Cairo' GROUP BY service, demo ORDER BY demo, usd DESC`);
	}
	notifications() { return this.store.find('cs_notifications', {}, 'created_at DESC', 40); }

	async idea(id: string) {
		const f = await this.flow.facts(id);
		if (f.stage !== f.idea.stage) await this.flow.settle(id);
		const series = f.idea.series_id ? await this.store.one('cs_series', { id: f.idea.series_id }) : null;
		return { idea: { ...f.idea, stage: f.stage }, series, sources: f.sources.map((s): Row => ({ ...s, gaps: sourceGaps(s) })), audio: f.audio, scriptApproved: Boolean(f.scriptApproval), videoApproved: Boolean(f.videoApproval), jobs: await this.jobs.active(id) };
	}
}
