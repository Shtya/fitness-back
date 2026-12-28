import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { Actor, CsStore, Row, SYSTEM } from './cs.store';
import { addDays, cairoDay, cairoLocal, cairoToUtc, hijri, weekStart } from './cs.dates';
import { day, fail, maybe, parse, text } from './cs.errors';
import { FlowService } from './flow.service';
import { IdeasService } from './ideas.service';
import { ClaudeProvider, data } from './providers/ai.provider';
import { TEMPLATES } from './providers/frames';
import { BufferProvider } from './providers/publish.provider';
import { CATEGORIES, needsScholar, normalize } from './script.logic';
import { ScriptsService } from './scripts.service';
import { SettingsService } from './settings.service';
import { PLATFORM_NAMES } from './publish.service';

const n = z.coerce.number().min(0).max(1e10).nullish();
const Metrics = z.object({ day: day.optional(), views: n, completion: z.coerce.number().min(0).max(100).nullish(), saves: n, shares: n, comments: n, followers: n, likes: n, avgWatchS: z.coerce.number().min(0).max(3600).nullish() });
const COLUMNS = ['views', 'completion', 'saves', 'shares', 'comments', 'followers', 'likes', 'avg_watch_s'] as const;
/** Below these counts a comparison is only noise, and the screens say so. */
export const MIN_POSTS = 8, MIN_GROUP = 3;
const category = z.enum(Object.keys(CATEGORIES) as [string, ...string[]]);
const template = z.enum(Object.keys(TEMPLATES) as [string, ...string[]]);
const median = (v: number[]) => { const s = [...v].sort((a, b) => a - b), m = s.length >> 1; return s.length ? (s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) : 0; };

/** Reads quoted CSV with commas or semicolons (Excel in Arabic uses semicolons). */
export function readCsv(raw: string): Row[] {
	const body = raw.replace(/^\ufeff/, '');
	const first = body.split(/\r?\n/, 1)[0];
	const sep = (first.match(/;/g) || []).length > (first.match(/,/g) || []).length ? ';' : ',';
	const rows: string[][] = [[]];
	let cell = '', quoted = false;
	for (let i = 0; i < body.length; i++) {
		const c = body[i];
		if (quoted) { if (c === '"' && body[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') quoted = false; else cell += c; }
		else if (c === '"') quoted = true;
		else if (c === sep) { rows[rows.length - 1].push(cell); cell = ''; }
		else if (c === '\n') { rows[rows.length - 1].push(cell); cell = ''; rows.push([]); }
		else if (c !== '\r') cell += c;
	}
	rows[rows.length - 1].push(cell);
	const [head, ...rest] = rows.filter(r => r.some(x => x.trim()));
	return (rest || []).map(r => Object.fromEntries((head || []).map((h, i) => [h.trim().toLowerCase(), (r[i] || '').trim()])));
}
/** A cell starting with = + - @ would run as a formula in Excel. */
export const csvCell = (v: any) => { const s = v === null || v === undefined ? '' : String(v); return `"${(/^[=+\-@\t]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`; };

@Injectable()
export class GrowthService {
	constructor(private readonly store: CsStore, private readonly settings: SettingsService, private readonly ideas: IdeasService, private readonly flow: FlowService, private readonly scripts: ScriptsService, private readonly ai: ClaudeProvider, private readonly buffer: BufferProvider) {}

	/* ---------- Results ---------- */
	private async results(): Promise<Row[]> {
		const rows = await this.store.sql(`SELECT p.id, p.idea_id, p.platform, p.published_at, p.url, p.demo, i.title, i.category, i.ref_code, s.title AS series, v.duration_ms, sv.content, m.day, m.origin, ${COLUMNS.map(c => `m.${c}`).join(', ')}
			FROM cs_posts p JOIN cs_ideas i ON i.id = p.idea_id LEFT JOIN cs_series s ON s.id = i.series_id LEFT JOIN cs_videos v ON v.id = p.video_id LEFT JOIN cs_script_versions sv ON sv.id = i.version_id
			LEFT JOIN LATERAL (SELECT * FROM cs_post_metrics x WHERE x.post_id = p.id ORDER BY x.day DESC LIMIT 1) m ON true WHERE p.status = 'published' ORDER BY p.published_at DESC LIMIT 1000`);
		return rows.map(({ content, ...r }) => ({ ...r, hook: content?.hooks?.[content.hook] || null, seconds: r.duration_ms ? Math.round(r.duration_ms / 1000) : null, completion: r.completion ?? (r.avg_watch_s && r.duration_ms ? Math.min(100, Math.round((r.avg_watch_s / (r.duration_ms / 1000)) * 100)) : null), hour: Number(cairoLocal(r.published_at).slice(11, 13)) }));
	}

	private compare(rows: Row[]) {
		const seen = rows.filter(r => r.views !== null && r.views !== undefined);
		const group = (name: (r: Row) => string | null) => {
			const map = new Map<string, Row[]>();
			for (const r of seen) { const k = name(r); if (k) map.set(k, [...(map.get(k) || []), r]); }
			return [...map].map(([title, list]) => { const done = list.filter(r => r.completion !== null).map(r => r.completion); return { title, posts: list.length, views: Math.round(median(list.map(r => r.views))), completion: done.length ? Math.round(median(done)) : null, enough: list.length >= MIN_GROUP }; }).sort((a, b) => b.views - a.views);
		};
		return {
			enough: seen.length >= MIN_POSTS, measured: seen.length, needed: MIN_POSTS,
			category: group(r => CATEGORIES[r.category as 'deen']), series: group(r => r.series), hook: group(r => r.hook),
			length: group(r => (r.seconds === null ? null : r.seconds < 30 ? 'أقل من 30 ثانية' : r.seconds <= 45 ? 'من 30 لـ45 ثانية' : 'أكتر من 45 ثانية')),
			time: group(r => (r.hour < 6 ? 'بعد نص الليل' : r.hour < 12 ? 'الصبح' : r.hour < 17 ? 'الضهر والعصر' : r.hour < 21 ? 'المغرب والعشا' : 'بالليل')), platform: group(r => PLATFORM_NAMES[r.platform]),
		};
	}
	async performance() {
		const all = await this.results();
		// Practice posts never mix with real numbers.
		const real = all.filter(r => !r.demo);
		return { live: this.buffer.health().live, demo: !real.length && all.length > 0, posts: all, compare: this.compare(real.length ? real : all), platforms: PLATFORM_NAMES };
	}

	private saveMetrics(postId: string, m: z.infer<typeof Metrics>, origin: string) {
		const row = { views: m.views, completion: m.completion, saves: m.saves, shares: m.shares, comments: m.comments, followers: m.followers, likes: m.likes, avg_watch_s: m.avgWatchS };
		if (Object.values(row).every(v => v === null || v === undefined)) fail('empty', 'اكتب رقم واحد على الأقل.', 400);
		return this.store.upsert('cs_post_metrics', { post_id: postId, day: m.day || cairoDay(), origin, ...row }, ['post_id', 'day']);
	}
	async addMetrics(actor: Actor, postId: string, body: unknown) {
		const p = await this.store.get('cs_posts', postId);
		if (p.status !== 'published') fail('not_published', 'الأرقام بتتسجل بعد النشر.');
		const row = await this.saveMetrics(postId, parse(Metrics, body), 'manual');
		await this.store.audit(actor, 'metrics.manual', p.idea_id, { platform: p.platform });
		return row;
	}
	async csvTemplate() {
		const rows = await this.results();
		return `\ufeffpost_id,title,platform,day,${COLUMNS.join(',')}\n${rows.map(r => [r.id, r.title, r.platform, cairoDay(), ...COLUMNS.map(c => r[c])].map(csvCell).join(',')).join('\n')}\n`;
	}
	async importCsv(actor: Actor, body: unknown) {
		const { csv } = parse(z.object({ csv: z.string().min(5).max(2_000_000) }), body);
		const known = new Set((await this.store.find('cs_posts', { status: 'published' }, 'created_at DESC', 5000)).map(p => p.id));
		let saved = 0;
		const errors: string[] = [];
		for (const [i, r] of readCsv(csv).slice(0, 2000).entries()) {
			if (!known.has(r.post_id)) { errors.push(`سطر ${i + 2}: رقم البوست مش معروف. استخدم الملف اللي نزّلته من هنا.`); continue; }
			const value = Object.fromEntries(['views', 'completion', 'saves', 'shares', 'comments', 'followers', 'likes'].map(k => [k, r[k] ? r[k].replace(/[,%\s']/g, '') : undefined]));
			const m = Metrics.safeParse({ ...value, avgWatchS: r.avg_watch_s || undefined, day: r.day || undefined });
			if (!m.success) { errors.push(`سطر ${i + 2}: في رقم أو تاريخ مش مظبوط.`); continue; }
			if (Object.entries(m.data).every(([k, v]) => k === 'day' || v === undefined || v === null)) continue;
			await this.saveMetrics(r.post_id, m.data, 'csv'); saved++;
		}
		await this.store.audit(actor, 'metrics.csv', null, { saved, errors: errors.length });
		return { saved, errors: errors.slice(0, 20) };
	}
	/** Daily numbers from Buffer for the last 60 days. */
	async sync() {
		if (!this.buffer.health().live) return 0;
		let saved = 0;
		for (const p of await this.store.sql(`SELECT * FROM cs_posts WHERE status = 'published' AND via = 'buffer' AND remote_id IS NOT NULL AND published_at > now() - interval '60 days'`)) {
			const m = (await this.buffer.status(p.remote_id).catch(() => null))?.metrics;
			if (!m || !Object.keys(m).length) continue;
			await this.saveMetrics(p.id, { views: m.views, saves: m.saves, shares: m.shares, comments: m.comments, followers: m.follows, likes: m.reactions ?? m.likes, avgWatchS: m.averageTimeWatched } as any, 'buffer').then(() => saved++).catch(() => undefined);
		}
		return saved;
	}

	/* ---------- Weekly report ---------- */
	async report(actor: Actor = SYSTEM, forDay = cairoDay()) {
		const start = addDays(weekStart(forDay), -7), end = weekStart(forDay);
		const all = (await this.results()).filter(r => !r.demo);
		const since = cairoToUtc(`${start}T00:00`), until = cairoToUtc(`${end}T00:00`);
		const week = all.filter(r => r.published_at >= since && r.published_at < until);
		const c = this.compare(all);
		const body: Row = { from: start, to: addDays(end, -1), published: week.length, views: week.reduce((s, r) => s + (r.views || 0), 0), enough: c.enough, measured: c.measured, good: [], bad: [], ideas: [], note: '' };
		if (!c.enough) body.note = `البيانات قليلة: عندنا أرقام ${c.measured} بوست، ومحتاجين ${MIN_POSTS} على الأقل عشان نقول إيه نجح. مش هنستنتج حاجة دلوقتي.`;
		else {
			for (const [key, label] of [['category', 'نوع'], ['series', 'سلسلة'], ['length', 'مدة'], ['time', 'ميعاد'], ['platform', 'منصة']] as const) {
				const g = c[key].filter(x => x.enough);
				if (g.length < 2) continue;
				const best = g[0], worst = g[g.length - 1];
				if (best.views < worst.views * 1.25) continue;
				body.good.push(`${label} "${best.title}": في النص ${best.views} مشاهدة من ${best.posts} بوستات.`);
				body.bad.push(`${label} "${worst.title}": في النص ${worst.views} مشاهدة من ${worst.posts} بوستات.`);
			}
			if (!body.good.length) body.note = 'الأرقام قريبة من بعض، فمفيش فرق واضح بين الأنواع أو المواعيد لسه.';
			const top = [...all].filter(r => r.views !== null).sort((a, b) => b.views - a.views).slice(0, 5);
			const Schema = z.object({ ideas: z.array(z.object({ title: z.string(), why: z.string(), category })) });
			const made = await this.ai.json({
				action: 'report.ideas', schema: Schema, system: await this.settings.prompt('ideas'),
				prompt: `اقترح 5 أفكار مبنية على النتائج دي، وقول السبب من الأرقام المرفقة بس.\n${data('أحسن الفيديوهات', top.map(r => ({ title: r.title, category: r.category, hook: r.hook, views: r.views, completion: r.completion })))}\n${data('ملاحظات', { good: body.good, bad: body.bad })}`,
				demo: () => ({ ideas: top.map(r => ({ title: `جزء تاني: ${r.title}`, why: `جاب ${r.views} مشاهدة.`, category: r.category })) }),
			}).catch((e: any) => { body.note = `الأفكار ماتعملتش: ${e?.getResponse?.()?.message || e?.message}`; return null; });
			body.ideas = (made?.value.ideas || []).slice(0, 5).map(i => ({ ...i, title: i.title.slice(0, 200) }));
			body.demo = Boolean(made?.demo);
		}
		await this.store.audit(actor, 'report.week', start);
		return this.store.upsert('cs_reports', { week_start: start, body }, ['week_start']);
	}
	reports() { return this.store.find('cs_reports', {}, 'week_start DESC', 26); }

	/** "Part two" keeps the sources; "another opening" also keeps the text and moves to a different first sentence. */
	async derive(actor: Actor, ideaId: string, body: unknown) {
		const { kind } = parse(z.object({ kind: z.enum(['part2', 'new_hook']) }), body);
		const f = await this.flow.facts(ideaId);
		if (kind === 'new_hook' && f.idea.own === 'video') fail('own_video', 'ده فيديو جاهز من عندك. عدّل بدايته عندك وارفعه كمحتوى جديد.');
		if (kind === 'new_hook' && !f.content) fail('no_script', 'الفيديو ده ملوش نص محفوظ.');
		const idea = await this.ideas.insert(actor, { title: `${kind === 'part2' ? 'جزء تاني' : 'بداية مختلفة'}: ${f.idea.title}`.slice(0, 200), category: f.idea.category, tags: f.idea.tags, priority: 1, parent_id: ideaId, relation: kind, own: kind === 'new_hook' ? f.idea.own : null, origin: 'winner', notes: f.idea.notes });
		for (const s of f.sources) await this.store.insertOnce('cs_idea_sources', { idea_id: idea.id, source_id: s.id });
		if (kind === 'new_hook') await this.scripts.edit(actor, idea.id, normalize({ ...f.content!, hook: (f.content!.hook + 1) % f.content!.hooks.length } as any, f.sources));
		await this.store.audit(actor, `idea.${kind}`, idea.id, { from: ideaId });
		return { idea, stage: await this.flow.settle(idea.id) };
	}

	/* ---------- Series ---------- */
	private missing(i: Row) {
		const order = ['idea', 'needs_source', 'ready', 'script_review', 'script_approved', 'voice', 'video', 'video_review', 'approved', 'scheduled', 'published'];
		const at = order.indexOf(i.stage);
		if (at < 0) return i.stage === 'failed' ? ['فشل محتاج حل'] : ['مؤرشف'];
		return [at < 2 && 'مصدر متراجع', at < 4 && 'نص معتمد', at < 6 && 'صوت', at < 8 && 'فيديو معتمد', at < 9 && 'ميعاد نشر'].filter(Boolean) as string[];
	}
	private async episodes(s: Row) {
		const ideas = await this.store.find('cs_ideas', { series_id: s.id, archived_at: null }, 'created_at');
		const list = Array.from({ length: s.planned_count }, (_, k) => { const i = ideas.find(x => x.episode_no === k + 1); return { no: k + 1, day: s.start_on ? addDays(s.start_on, k) : null, idea: i ? { id: i.id, title: i.title, stage: i.stage } : null, missing: i ? this.missing(i) : ['فكرة'] }; });
		return { episodes: list, loose: ideas.filter(i => !i.episode_no || i.episode_no > s.planned_count).map(i => ({ id: i.id, title: i.title, stage: i.stage })) };
	}
	async series() {
		const rows = await this.store.find('cs_series', { archived_at: null });
		return Promise.all(rows.map(async s => { const { episodes } = await this.episodes(s); return { ...s, filled: episodes.filter(e => e.idea).length, ready: episodes.filter(e => !e.missing.length || ['approved', 'scheduled', 'published'].includes(e.idea?.stage)).length }; }));
	}
	async oneSeries(id: string) { const s = await this.store.get('cs_series', id); return { ...s, ...(await this.episodes(s)) }; }
	async saveSeries(actor: Actor, body: unknown, id?: string) {
		const f = parse(z.object({ title: text(120), description: maybe(1000), category, template: template.nullish(), plannedCount: z.number().int().min(1).max(365), startOn: day.nullish() }), body);
		const row = { title: f.title, description: f.description, category: f.category, template: f.template || null, planned_count: f.plannedCount, start_on: f.startOn || null };
		if (id) await this.store.get('cs_series', id);
		const s = id ? await this.store.update('cs_series', { id }, row) : await this.store.insert('cs_series', row);
		await this.store.audit(actor, id ? 'series.update' : 'series.create', s!.id, { title: f.title });
		return s;
	}
	async archiveSeries(actor: Actor, id: string) {
		await this.store.get('cs_series', id);
		await this.store.update('cs_series', { id }, { archived_at: new Date() });
		await this.store.sql('UPDATE cs_ideas SET series_id = NULL, episode_no = NULL WHERE series_id = $1', [id]);
		await this.store.audit(actor, 'series.archive', id);
	}
	/** The next first day of Ramadan by the same estimate the calendar uses. */
	async nextRamadan(from = cairoDay()) {
		const { hijriOffset } = await this.settings.get('calendar');
		for (let k = 0, d = from; k < 390; k++, d = addDays(d, 1)) { const h = hijri(d, hijriOffset); if (h.month === 9 && h.day === 1) return { day: d, year: h.year }; }
		return fail('no_ramadan', 'مش قادرين نحسب بداية رمضان.');
	}
	async ramadan(actor: Actor) {
		const next = await this.nextRamadan();
		const old = await this.store.one('cs_series', { kind: 'ramadan', start_on: next.day, archived_at: null });
		if (old) return this.oneSeries(old.id);
		const s = await this.store.insert('cs_series', { title: `رمضان ${next.year}`, description: 'حلقة كل يوم. بداية الشهر تقديرية وبتتأكد بالرؤية.', category: 'deen', template: 'story', planned_count: 30, kind: 'ramadan', start_on: next.day });
		await this.store.audit(actor, 'series.ramadan', s.id, { start: next.day });
		return this.oneSeries(s.id);
	}
	async setEpisode(actor: Actor, id: string, body: unknown) {
		const f = parse(z.object({ no: z.number().int().min(1).max(365), ideaId: z.string().uuid().nullish(), title: maybe(200) }), body);
		const s = await this.store.get('cs_series', id);
		if (f.no > s.planned_count) fail('bad_episode', `السلسلة ${s.planned_count} حلقة بس.`, 400);
		const day = s.start_on ? addDays(s.start_on, f.no - 1) : undefined;
		const now = await this.store.one('cs_ideas', { series_id: id, episode_no: f.no, archived_at: null });
		if (now && (f.ideaId || f.title)) fail('episode_taken', 'رقم الحلقة ده متاخد. شيل الفكرة الأول.');
		if (f.ideaId) await this.ideas.update(actor, f.ideaId, { seriesId: id, episodeNo: f.no, ...(day ? { plannedOn: day } : {}) });
		else if (f.title) await this.ideas.insert(actor, { title: f.title, category: s.category, series_id: id, episode_no: f.no, planned_on: day, origin: 'series' });
		else if (now) await this.store.update('cs_ideas', { id: now.id }, { series_id: null, episode_no: null });
		return this.oneSeries(id);
	}
	/** Puts free ideas from the bank into empty episodes, best priority first. */
	async fillSeries(actor: Actor, id: string) {
		const s = await this.store.get('cs_series', id);
		const { episodes } = await this.episodes(s);
		const pool = await this.store.sql(`SELECT id FROM cs_ideas WHERE series_id IS NULL AND archived_at IS NULL AND stage NOT IN ('scheduled','published','failed') ${s.kind === 'ramadan' ? '' : 'AND category = $1'} ORDER BY priority, created_at LIMIT 365`, s.kind === 'ramadan' ? [] : [s.category]);
		let used = 0;
		for (const e of episodes.filter(x => !x.idea)) { const i = pool.shift(); if (!i) break; await this.ideas.update(actor, i.id, { seriesId: id, episodeNo: e.no, ...(e.day ? { plannedOn: e.day } : {}) }); used++; }
		return { used, ...(await this.oneSeries(id)) };
	}

	/* ---------- Openings and questions ---------- */
	async hooks() {
		const [mine, used] = [await this.store.find('cs_hooks', { archived_at: null }), await this.results()];
		const map = new Map<string, Row>();
		for (const r of used) if (r.hook) { const o = map.get(r.hook) || { body: r.hook, category: r.category, origin: 'video', title: r.title, ideaId: r.idea_id, demo: r.demo, views: null, completion: null }; if (r.views !== null) o.views = (o.views || 0) + r.views; if (r.completion !== null) o.completion = Math.max(o.completion || 0, r.completion); map.set(r.hook, o); }
		for (const m of mine) { const o = map.get(m.body); map.set(m.body, { ...m, views: o?.views ?? null, completion: o?.completion ?? null, title: o?.title }); }
		return [...map.values()].sort((a, b) => (b.views ?? -1) - (a.views ?? -1));
	}
	async addHook(body: unknown) { const f = parse(z.object({ body: text(240), category: category.nullish() }), body); return this.store.insert('cs_hooks', { ...f, origin: 'manual' }); }
	async removeHook(id: string) { await this.store.update('cs_hooks', { id: (await this.store.get('cs_hooks', id)).id }, { archived_at: new Date() }); }

	questions() { return this.store.sql(`SELECT q.*, i.title AS idea_title, i.stage AS idea_stage FROM cs_questions q LEFT JOIN cs_ideas i ON i.id = q.idea_id ORDER BY (q.status = 'done'), q.created_at DESC LIMIT 500`); }
	async addQuestion(actor: Actor, body: unknown) {
		const f = parse(z.object({ body: text(1000), platform: maybe(30), askedBy: maybe(80) }), body);
		const row = await this.store.insert('cs_questions', { body: f.body, platform: f.platform, asked_by: f.askedBy, status: needsScholar(f.body) ? 'scholars' : 'new' });
		await this.store.audit(actor, 'question.add', row.id, { status: row.status });
		return row;
	}
	async setQuestion(actor: Actor, id: string, body: unknown) {
		const { status } = parse(z.object({ status: z.enum(['new', 'scholars', 'done']) }), body);
		await this.store.get('cs_questions', id);
		await this.store.audit(actor, 'question.status', id, { status });
		return this.store.update('cs_questions', { id }, { status });
	}
	async questionToIdea(actor: Actor, id: string) {
		const q = await this.store.get('cs_questions', id);
		if (q.status === 'scholars') fail('for_scholars', 'السؤال ده متعلّم "يتحول لأهل العلم"، فمايتحولش لفيديو. لو العلامة غلط شيلها الأول.', 422);
		if (q.idea_id) fail('already', 'السؤال ده اتحول لفكرة قبل كده.');
		const idea = await this.ideas.insert(actor, { title: q.body.slice(0, 200), description: q.body.length > 200 ? q.body : null, tags: ['سؤال متابع'], origin: 'question' });
		await this.store.update('cs_questions', { id }, { idea_id: idea.id, status: 'done' });
		await this.store.audit(actor, 'question.to_idea', idea.id);
		return idea;
	}
}
