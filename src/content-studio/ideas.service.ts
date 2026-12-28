import { Injectable } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { z } from 'zod';
import { Actor, CsStore, Row } from './cs.store';
import { day, fail, maybe, parse, text } from './cs.errors';
import { plain, SIMILAR, similarity } from './cs.arabic';
import { FlowService, STAGES } from './flow.service';
import { ClaudeProvider, data } from './providers/ai.provider';
import { CATEGORIES } from './script.logic';
import { SettingsService } from './settings.service';

const category = z.enum(['deen', 'olive_quran', 'olive_oil']);
const Fields = z.object({ title: text(200), description: maybe(2000), category: category.optional(), seriesId: z.string().uuid().nullish(), episodeNo: z.number().int().min(1).max(365).nullish(), priority: z.number().int().min(1).max(3).optional(), tags: z.array(z.string().trim().min(1).max(40)).max(12).optional(), occasion: maybe(80), notes: maybe(4000), sourceHint: maybe(500), plannedOn: day.nullish() });
const code = () => Array.from(randomBytes(6), b => 'abcdefghjkmnpqrstuvwxyz23456789'[b % 31]).join('');

/** A first guess from the words; the owner can change it any time. */
export function guessCategory(title: string): keyof typeof CATEGORIES {
	const p = plain(title);
	const olive = /زيت|زيتون|معصره|عصر/.test(p);
	if (olive && /قران|ايه|حديث|سنه|سوره|اقسم|طور|يضيء|كلوا/.test(p)) return 'olive_quran';
	if (olive) return 'olive_oil';
	return /اطعمه|طعام|تمر|عسل|لبن|رمان|التين/.test(p) && /قران|سنه|ذكر/.test(p) ? 'olive_quran' : 'deen';
}

@Injectable()
export class IdeasService {
	constructor(private readonly store: CsStore, private readonly flow: FlowService, private readonly settings: SettingsService, private readonly ai: ClaudeProvider) {}

	async list(q: any = {}) {
		const params: any[] = [];
		const where = [q.stage === 'archived' ? 'i.archived_at IS NOT NULL' : q.archived === '1' ? 'true' : 'i.archived_at IS NULL'];
		const add = (sql: string, v: any) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };
		if (q.stage && STAGES[q.stage] && q.stage !== 'archived') add('i.stage = ?', q.stage);
		if (q.category in CATEGORIES) add('i.category = ?', q.category);
		if (/^[123]$/.test(q.priority || '')) add('i.priority = ?', Number(q.priority));
		if (/^[0-9a-f-]{36}$/i.test(q.series || '')) add('i.series_id = ?', q.series);
		if (q.tag) add('i.tags @> ?::jsonb', [String(q.tag).slice(0, 40)]);
		const rows = await this.store.sql(`SELECT i.*, s.title AS series_title, (SELECT COUNT(*)::int FROM cs_idea_sources l WHERE l.idea_id = i.id) AS source_count,
			(SELECT COUNT(*)::int FROM cs_idea_sources l JOIN cs_sources x ON x.id = l.source_id WHERE l.idea_id = i.id AND x.status = 'reviewed') AS reviewed_count,
			(SELECT MIN(p.scheduled_at) FROM cs_posts p WHERE p.idea_id = i.id AND p.status <> 'cancelled') AS next_at
			FROM cs_ideas i LEFT JOIN cs_series s ON s.id = i.series_id WHERE ${where.join(' AND ')} ORDER BY i.priority, i.created_at DESC LIMIT 1000`, params);
		// Search ignores tashkeel and the different shapes of alef, which SQL LIKE cannot do.
		const needle = plain(String(q.q || '').slice(0, 100));
		return needle ? rows.filter(r => plain([r.title, r.description, r.notes, r.occasion, r.series_title, ...(r.tags || [])].join(' ')).includes(needle)) : rows;
	}

	async similar(title: string, exceptId?: string) {
		const rows = await this.store.sql(`SELECT id, title, stage FROM cs_ideas ORDER BY created_at DESC LIMIT 3000`);
		return rows.filter(r => r.id !== exceptId).map(r => ({ id: r.id, title: r.title, stage: r.stage, score: similarity(title, r.title) })).filter(r => r.score >= SIMILAR).sort((a, b) => b.score - a.score).slice(0, 3);
	}

	private row(f: any): Row {
		return { title: f.title, description: f.description, category: f.category, series_id: f.seriesId, episode_no: f.episodeNo, priority: f.priority, tags: f.tags, occasion: f.occasion, notes: f.notes, source_hint: f.sourceHint, planned_on: f.plannedOn };
	}
	insert(actor: Actor, fields: Row) {
		return this.store.insert('cs_ideas', { ...fields, category: fields.category || guessCategory(fields.title), ref_code: code(), created_by: actor.name });
	}

	async create(actor: Actor, body: unknown) {
		const f = parse(Fields, body);
		const similar = await this.similar(f.title);
		const idea = await this.insert(actor, this.row(f));
		await this.store.audit(actor, 'idea.create', idea.id, { title: idea.title });
		return { idea, similar };
	}

	async bulk(actor: Actor, body: unknown) {
		const { text: raw, category: cat } = parse(z.object({ text: z.string().max(30_000), category: category.nullish() }), body);
		const lines = [...new Set(raw.split(/\r?\n/).map(l => l.replace(/^\s*(?:[-*•▪]|[\d٠-٩]+\s*[.)\-:])\s*/, '').trim()).filter(Boolean))].slice(0, 200);
		if (!lines.length) fail('empty', 'ألصق القائمة الأول، كل فكرة في سطر.', 400);
		const added: Row[] = [], similar: any[] = [];
		for (const line of lines) {
			const near = await this.similar(line);
			if (near.length) similar.push({ title: line.slice(0, 200), near: near[0] });
			added.push(await this.insert(actor, { title: line.slice(0, 200), category: cat || undefined, origin: 'bulk' }));
		}
		await this.store.audit(actor, 'idea.bulk', null, { count: added.length });
		return { added: added.length, similar };
	}

	async update(actor: Actor, id: string, body: unknown) {
		const f = parse(Fields.partial(), body);
		const old = await this.store.get('cs_ideas', id);
		const sent = body as any;
		// Only what was sent changes: a missing optional box is not an order to clear it.
		const patch = Object.fromEntries(Object.entries({ title: 'title', description: 'description', category: 'category', seriesId: 'series_id', episodeNo: 'episode_no', priority: 'priority', tags: 'tags', occasion: 'occasion', notes: 'notes', sourceHint: 'source_hint', plannedOn: 'planned_on' }).filter(([k]) => k in (sent || {})).map(([k, col]) => [col, (f as any)[k] ?? null]));
		if (!Object.keys(patch).length) return old;
		const idea = await this.store.update('cs_ideas', { id }, patch).catch((e: any) => /cs_ideas_episode/.test(e?.message) ? fail('episode_taken', 'رقم الحلقة ده متاخد في السلسلة.') : Promise.reject(e));
		await this.store.audit(actor, 'idea.update', id, { fields: Object.keys(patch) });
		return idea;
	}

	/** Dragging a card. Steps that need work or an approval are refused with the reason. */
	async move(actor: Actor, id: string, body: unknown) {
		const { to } = parse(z.object({ to: z.enum(Object.keys(STAGES) as [string, ...string[]]) }), body);
		const { idea, stage, posts, sources } = await this.flow.facts(id);
		if (to === stage) return { stage };
		if (to === 'archived') {
			if (posts.some(p => ['sending', 'remote'].includes(p.status))) fail('posting', 'في بوست في طريقه للنشر. الغي الجدولة الأول.');
			await this.store.update('cs_ideas', { id }, { archived_at: new Date() });
			await this.store.sql(`UPDATE cs_posts SET status = 'cancelled', updated_at = now() WHERE idea_id = $1 AND status IN ('planned','failed')`, [id]);
		} else if (stage === 'archived') await this.store.update('cs_ideas', { id }, { archived_at: null });
		else if (to === 'needs_source' && stage === 'idea') await this.store.update('cs_ideas', { id }, { wants_source: true });
		else if (to === 'idea' && stage === 'needs_source' && !sources.length && !idea.version_id) await this.store.update('cs_ideas', { id }, { wants_source: false });
		else {
			const why: Record<string, string> = {
				idea: 'الفكرة ليها مصادر أو نص، فماترجعش لأول المسار.', needs_source: 'المرحلة دي بتتحدد لوحدها لما مصدر يبقى ناقص.', ready: 'اربط مصدر وعلّم عليه "متراجع"، والفكرة هتبقى جاهزة لوحدها.', script_review: 'اكتب النص الأول من صفحة الفكرة.',
				script_approved: 'افتح النص واقراه ووافق عليه من جوه.', voice: 'اعمل الصوت من صفحة الفكرة.', video: 'ركّب الفيديو من صفحة الفكرة.', video_review: 'لازم الفيديو يتركّب الأول.', approved: 'افتح الفيديو وشوفه ووافق عليه من جوه.', scheduled: 'حدد ميعاد لكل منصة من صفحة الفكرة.', published: 'النشر بيحصل بعد الموافقتين والميعاد.', failed: 'المرحلة دي بتظهر لو حاجة فشلت.',
			};
			fail('bad_move', why[to]);
		}
		await this.store.audit(actor, 'idea.move', id, { from: stage, to });
		return { stage: await this.flow.settle(id) };
	}

	/* ---------- AI suggestions and today's pick ---------- */
	async suggest(actor: Actor) {
		const Schema = z.object({ ideas: z.array(z.object({ title: z.string(), description: z.string(), category, sourceHint: z.string() })) });
		const existing = (await this.store.find('cs_ideas', {}, 'created_at DESC', 150)).map(i => i.title);
		const balance = await this.balance();
		const { value, demo } = await this.ai.json({
			action: 'ideas', schema: Schema, system: await this.settings.prompt('ideas'),
			prompt: `اقترح 10 أفكار جديدة.\n${data('التوزيع المطلوب والحالي بالنسبة المئوية', balance)}\n${data('أفكار موجودة ماتكررهاش', existing)}`,
			demo: () => ({ ideas: DEMO_IDEAS.filter(d => !existing.some(e => similarity(e, d[0]) >= SIMILAR)).slice(0, 10).map(([title, cat, hint]) => ({ title, description: 'اقتراح تجريبي عشان تجرب الزرار.', category: cat as any, sourceHint: hint })) }),
		});
		await this.store.audit(actor, 'idea.suggest', null, { count: value.ideas.length, demo });
		return { demo, ideas: value.ideas.slice(0, 10).map(i => ({ ...i, title: i.title.slice(0, 200), similar: existing.find(e => similarity(e, i.title) >= SIMILAR) || null })) };
	}

	/** Actual share of each type over the last 60 published or ready items, next to the plan. */
	async balance() {
		const { mix } = await this.settings.get('plan');
		const rows = await this.store.sql(`SELECT category, COUNT(*)::int AS n FROM (SELECT category FROM cs_ideas WHERE stage IN ('approved','scheduled','published','video_review','video','voice','script_approved') ORDER BY updated_at DESC LIMIT 60) x GROUP BY category`);
		const total = rows.reduce((s, r) => s + r.n, 0);
		return (Object.keys(CATEGORIES) as (keyof typeof CATEGORIES)[]).map(k => ({ key: k, title: CATEGORIES[k], target: mix[k], count: rows.find(r => r.category === k)?.n || 0, actual: total ? Math.round(((rows.find(r => r.category === k)?.n || 0) / total) * 100) : 0 }));
	}

	async today() {
		const pool = await this.store.sql(`SELECT * FROM cs_ideas WHERE archived_at IS NULL AND stage IN ('idea','needs_source','ready','script_review') ORDER BY priority, created_at LIMIT 500`);
		if (!pool.length) return { idea: null, reason: 'بنك الأفكار فاضي. ضيف فكرة الأول.' };
		const balance = await this.balance();
		const gap = Object.fromEntries(balance.map(b => [b.key, b.target - b.actual]));
		const near: Record<string, number> = { script_review: 14, ready: 12, needs_source: 4, idea: 0 };
		const scored = pool.map(i => ({ i, s: (4 - i.priority) * 20 + (gap[i.category] || 0) + near[i.stage] })).sort((a, b) => b.s - a.s);
		const top = scored[0].i;
		const pr = ['', 'عالية', 'متوسطة', 'عادية'][top.priority];
		return { idea: top, reason: `أولويتها ${pr}${gap[top.category] > 0 ? `، ونوع "${CATEGORIES[top.category as 'deen']}" ناقص ${gap[top.category]}% عن خطتك` : ''}، ومرحلتها "${STAGES[top.stage]}".` };
	}
}

const DEMO_IDEAS: [string, string, string][] = [
	['يعني إيه كلمة "الودود"؟', 'deen', 'دور على الآية في سورة البروج وتفسيرها'], ['سنة الاستئذان قبل الدخول', 'deen', 'كتاب الاستئذان في كتب الحديث'], ['الفرق بين الشكر والحمد', 'deen', 'معجم لغوي أو تفسير معتمد'],
	['موقف في السيرة عن الرفق', 'deen', 'كتاب سيرة معتمد'], ['معنى كلمة "السكينة"', 'deen', 'تفسير معتمد'], ['سنة إلقاء السلام', 'deen', 'أبواب السلام في كتب الحديث'], ['التمر في السنة', 'olive_quran', 'كتاب الأطعمة'], ['ليه الشجرة وصفت بالمباركة؟', 'olive_quran', 'تفسير سورة النور'],
	['إزاي تقرا ملصق زيت الزيتون', 'olive_oil', 'المجلس الدولي للزيتون'], ['يعني إيه حموضة الزيت؟', 'olive_oil', 'المجلس الدولي للزيتون'], ['الفرق بين العصر البارد والساخن', 'olive_oil', 'مرجع في تصنيع الزيوت'], ['لون الزيت هل بيدل على جودته؟', 'olive_oil', 'مرجع في التذوق الحسي للزيت'],
];
