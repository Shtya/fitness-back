import { createHash } from 'crypto';
import { z } from 'zod';
import { plain, tokens, wordCount, words } from './cs.arabic';
import type { QuranService } from './quran.service';
import type { Row } from './cs.store';

export const PLATFORMS = ['tiktok', 'facebook', 'instagram'] as const;
export type Platform = (typeof PLATFORMS)[number];
export const CATEGORIES = { deen: 'ديني عام', olive_quran: 'الزيتون في القرآن والسنة', olive_oil: 'معرفة بزيت الزيتون' } as const;

/** Scenes are the only copy of the text. An ayah or hadith scene names its source; the words always come from it. */
export const SceneInput = z.object({
	id: z.string().max(40).optional(),
	role: z.enum(['hook', 'body', 'ayah', 'hadith', 'application']),
	say: z.string().trim().max(700).default(''),
	show: z.string().trim().max(240).default(''),
	sourceId: z.string().max(40).nullish(),
	query: z.string().trim().max(80).default(''),
});
export const ContentInput = z.object({
	hooks: z.array(z.string().trim().min(1).max(240)).min(1).max(5),
	hook: z.number().int().min(0).max(4).default(0),
	scenes: z.array(SceneInput).min(1).max(14),
	captions: z.object({ tiktok: z.string().trim().max(2200), facebook: z.string().trim().max(5000), instagram: z.string().trim().max(2200) }),
	hashtags: z.array(z.string().trim().max(60)).max(8).default([]),
});
export type Scene = { id: string; role: string; say: string; show: string; sourceId: string | null; query: string };
export type Content = { hooks: string[]; hook: number; scenes: Scene[]; captions: Record<Platform, string>; hashtags: string[] };
export type Issue = { code: string; level: 'block' | 'warn'; message: string; scene?: string };

/** Keys in a fixed order: Postgres hands jsonb back with its own order, and that is not a change. */
const sorted = (v: any): any => (Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sorted(v[k])])) : v);
const sha = (v: any) => createHash('sha256').update(JSON.stringify(sorted(v))).digest('hex');
export const sourceLabel = (s: Row) => (s.kind === 'ayah' ? s.title : s.kind === 'hadith' ? `${s.reference}، ${s.grade}` : [s.title, s.kind === 'book' ? s.reference : ''].filter(Boolean).join('، '));

export function normalize(input: z.infer<typeof ContentInput>, sources: Row[]): Content {
	const used = new Set<string>();
	const hook = Math.min(input.hook, input.hooks.length - 1);
	const scenes = input.scenes.map((s, i): Scene => {
		let id = s.id && /^s\d+$/.test(s.id) && !used.has(s.id) ? s.id : '';
		for (let n = i + 1; !id; n++) if (!used.has(`s${n}`) && !input.scenes.some(x => x.id === `s${n}`)) id = `s${n}`;
		used.add(id);
		const source = sources.find(x => x.id === s.sourceId);
		const locked = s.role === 'ayah' || s.role === 'hadith';
		return { id, role: s.role, say: s.role === 'ayah' ? '' : s.role === 'hadith' ? source?.body || '' : s.say, show: locked ? '' : s.show, sourceId: locked ? s.sourceId || null : null, query: s.query.replace(/[^\p{L}\p{N}\s-]/gu, ' ').trim() };
	});
	const first = scenes.findIndex(s => s.role === 'hook');
	if (first >= 0) { scenes[first].say = input.hooks[hook]; scenes.unshift(...scenes.splice(first, 1)); }
	else scenes.unshift({ id: `s${100 + scenes.length}`, role: 'hook', say: input.hooks[hook], show: '', sourceId: null, query: scenes[0]?.query || '' });
	return { hooks: input.hooks, hook, scenes, captions: input.captions, hashtags: [...new Set(input.hashtags.map(h => `#${h.replace(/^#+/, '').replace(/\s+/g, '_')}`).filter(h => h.length > 1))] };
}

/** The owner's own words cut into scenes at line ends and full stops. Not one word changes. */
export function ownScenes(raw: string, footage: string[] = []) {
	const parts = raw.split(/\r?\n+/).flatMap(l => (wordCount(l) > 28 || l.length > 240 ? l.split(/(?<=[.!؟?؛])\s+/) : [l])).map(l => l.trim()).filter(l => wordCount(l));
	// A sentence with no stop in it is cut between two words.
	const cut = parts.flatMap(p => { const out: string[] = []; let now = ''; for (const w of p.split(/\s+/)) { if (now && (now.length + w.length > 230)) { out.push(now); now = ''; } now = now ? `${now} ${w}` : w.slice(0, 230); } return now ? [...out, now] : out; });
	if (!cut.length) return { hook: '', scenes: [] as any[] };
	const [hook, ...rest] = cut;
	// At most 14 scenes: the shortest neighbours are joined first.
	while (rest.length > 13) { let at = 0; for (let i = 1; i < rest.length - 1; i++) if (rest[i].length + rest[i + 1].length < rest[at].length + rest[at + 1].length) at = i; rest.splice(at, 2, `${rest[at]} ${rest[at + 1]}`); }
	const query = (i: number) => (footage.length ? footage : ['calm nature', 'morning light', 'trees wind', 'sky clouds'])[i % (footage.length || 4)].slice(0, 80);
	return { hook, scenes: [{ role: 'hook' as const, say: hook, show: '', query: query(0) }, ...rest.map((say, i) => ({ role: 'body' as const, say: say.slice(0, 700), show: '', query: query(i + 1) }))] };
}

export const spokenText = (c: Content) => c.scenes.map(s => s.say).filter(Boolean).join(' ');
/** Same voice file needed. */
export const audioHash = (c: Content) => sha(c.scenes.map(s => (s.role === 'ayah' ? ['ayah', s.sourceId] : s.say)));
/** Same picture needed. */
export const visualHash = (c: Content, sources: Row[]) => sha([c.scenes.map(s => [s.role, s.say, s.show, s.sourceId]), sources.map(sourceLabel), sources.filter(s => c.scenes.some(x => x.sourceId === s.id)).map(s => [s.id, s.body])]);
export const contentHash = (c: Content, sources: Row[]) => sha([c, sources.map(s => [s.id, s.kind, s.body, s.narrator, s.reference, s.grade, s.url]).sort()]);

const WPS = 2.35;
export const ayahSeconds = (body: string) => Math.min(12, Math.max(4, 2 + tokens(body).length * 0.55));
export function seconds(c: Content, sources: Row[]) {
	return Math.round(c.scenes.reduce((sum, s) => sum + (s.role === 'ayah' ? ayahSeconds(sources.find(x => x.id === s.sourceId)?.body || '') : wordCount(s.say) / WPS + 0.35), 0));
}

/** What is still missing before a source may be marked as reviewed. */
export function sourceGaps(s: Row): string[] {
	const need: Record<string, [string, string][]> = {
		ayah: [['body', 'نص الآية'], ['surah', 'السورة'], ['ayah_from', 'رقم الآية']],
		hadith: [['body', 'نص الحديث'], ['narrator', 'الراوي'], ['reference', 'المصدر'], ['grade', 'الدرجة'], ['url', 'الرابط']],
		book: [['title', 'اسم الكتاب'], ['reference', 'الصفحة أو الباب'], ['body', 'النص المنقول']],
		link: [['url', 'الرابط'], ['body', 'المعلومة المنقولة منه']],
	};
	return (need[s.kind] || []).filter(([k]) => !s[k]).map(([, label]) => label);
}
export const sourceOk = (s: Row) => s.status === 'reviewed' && !sourceGaps(s).length;

// \b does not know Arabic letters, so word edges are spelled out.
const re = (body: string) => new RegExp(`(?<!\\p{L})(?:${body})(?!\\p{L})`, 'u');
const HEALTH = re('(?:ب?[يت]عالج|علاج|ب?[يت]شفي|شفاء من|دواء|ب?[يت]قضي علي|ب?[يت]منع (?:السرطان|الجلط[هات]+|المرض|الامراض)|(?:ال)?سرطان|(?:ال)?كوليسترول|مرض السكر|ضغط الدم|ب?[يت]نزل الوزن)');
const FATWA = re('(?:حرام|حلال|يجوز|فتوي|حكم الشرع|شرعا|بدعه|مكروه|باطل|كافر)');
const DIVISIVE = re('(?:الشيعه|السنه والشيعه|السلفيه|الصوفيه|الاخوان|الحزب|الانتخابات|المذهب)');
const PRESSURE = re('(?:انشرها?|شارك(?:ها)?|ابعتها?|اكتب امين).{0,40}(?:والا|لو بتحب|لو بتحبي|ماتبخلش|هتاثم|تؤجر|قبل ما)');
const GUARANTEE = re('(?:زيتنا|منتجنا|براندنا).{0,80}(?:مبارك|سنه|القران|مذكور|النبي)');
const PROPHETIC = re('(?:قال (?:رسول الله|النبي|الرسول)|عن النبي|في الحديث|حديث شريف|النبي (?:صلي الله عليه وسلم )?قال)');

/** Questions that ask for a ruling are for scholars, not for a video. */
export const needsScholar = (t: string) => FATWA.test(plain(t)) || re('(?:ينفع اصلي|صلاتي|صيامي|كفاره|طلاق|ميراث|زكاه|فديه|ربا)').test(plain(t));

export function strayQuran(raw: string, c: { ayahs: Row[]; quran: QuranService }, voiced: boolean) {
	let left = raw;
	if (!voiced) for (const a of c.ayahs) if (a.body) left = left.split(a.body).join(' ');
	if (/[﴿﴾]/.test(left)) return true;
	if (c.quran.quotes(left).length) return true;
	// Three words in a row (or a whole two-word verse) from a verse this idea is about are already a recitation.
	const w = words(left);
	return c.ayahs.some(a => {
		const v = words(c.quran.simple(a.surah, a.ayah_from, a.ayah_to || a.ayah_from));
		const size = Math.min(3, v.length);
		if (size < 2) return false;
		for (let i = 0; i + size <= v.length; i++) { const run = v.slice(i, i + size).join(' '); for (let k = 0; k + size <= w.length; k++) if (w.slice(k, k + size).join(' ') === run) return true; }
		return false;
	});
}

/** "block" is one of the rules that cannot be broken. "warn" needs the owner's explicit yes. */
export function check(c: Content, sources: Row[], ctx: { quran: QuranService; banned?: string[]; similar?: { title: string } | null; own?: string | null }): Issue[] {
	const out: Issue[] = [];
	const add = (level: Issue['level'], code: string, message: string, scene?: string) => { if (!out.some(i => i.code === code && i.scene === scene)) out.push({ code, level, message, scene }); };
	// The owner's own words need no linked source, only a clear yes. Verses, hadith and quotes still do, further down.
	if (!sources.length) ctx.own ? add('warn', 'no_source', 'مفيش مصدر مكتوب. لو فيه معلومة منقولة، ضيف مصدرها.') : add('block', 'no_source', 'مفيش مصدر مربوط بالفكرة. اربط مصدر متراجع الأول.');
	for (const s of sources) if (!sourceOk(s)) add('block', 'source_pending', `المصدر "${s.title}" لسه ماتراجعش${sourceGaps(s).length ? ` وناقصه: ${sourceGaps(s).join('، ')}` : ''}.`);
	for (const s of sources) if (s.kind === 'hadith' && re('(?:ضعيف|موضوع|منكر|لا يصح)').test(plain(s.grade || ''))) add('warn', 'weak_hadith', `درجة الحديث "${s.grade}". راجع أهل العلم قبل ما تنشره.`);
	const ayahs = sources.filter(s => s.kind === 'ayah');
	const hadiths = sources.filter(s => s.kind === 'hadith');
	const bodies = sources.map(s => plain(s.body || ''));

	const fields: { raw: string; voiced: boolean; scene?: string; at?: string }[] = [
		...c.scenes.filter(s => s.role !== 'hadith').flatMap(s => [{ raw: s.say, voiced: true, scene: s.id }, { raw: s.show, voiced: false, scene: s.id }]),
		...c.hooks.map((raw, n) => ({ raw, voiced: true, at: `البداية ${n + 1}` })),
		...Object.entries(c.captions).map(([k, raw]) => ({ raw, voiced: false, at: `وصف ${{ tiktok: 'تيك توك', facebook: 'فيسبوك', instagram: 'إنستجرام' }[k] || k}` })),
	];
	for (const s of c.scenes) {
		if (s.role === 'ayah' && !ayahs.some(a => a.id === s.sourceId)) add('block', 'ayah_unlinked', 'مشهد الآية لازم يبقى مربوط بآية من مصادر الفكرة.', s.id);
		if (s.role === 'hadith' && !hadiths.some(a => a.id === s.sourceId)) add('block', 'hadith_unlinked', 'مشهد الحديث لازم يبقى مربوط بحديث من مصادر الفكرة.', s.id);
		if (ctx.own !== 'video' && !['ayah', 'hadith'].includes(s.role) && !s.say && !s.show) add('block', 'empty_scene', 'في مشهد فاضي. اكتب فيه أو امسحه.', s.id);
		if (/\b(prophet|muhammad|mohammed|jesus|moses|companions?|sahaba|angel)\b/i.test(s.query)) add('block', 'depiction', 'كلمات البحث فيها تجسيد لنبي أو صحابي. غيّرها للقطة طبيعة أو مكان.', s.id);
	}
	for (const f of fields) {
		if (!f.raw) continue;
		const note = (level: Issue['level'], code: string, message: string, scene?: string) => add(level, code, f.at ? `${message} (في ${f.at})` : message, scene);
		const p = plain(f.raw);
		if (strayQuran(f.raw, { ayahs, quran: ctx.quran }, f.voiced)) note('block', f.voiced ? 'quran_in_voice' : 'quran_retyped', f.voiced ? 'في نص قرآني جوه الكلام المنطوق. شيله من الكلام وحطه كمشهد آية، عشان القرآن مايتقريش بصوت AI.' : 'في نص قرآني مكتوب بالإيد. استخدم مشهد آية عشان النص ييجي من المصدر زي ما هو.', f.scene);
		for (const m of f.raw.matchAll(/[«"“]([^»"”]{8,})[»"”]/g)) if (wordCount(m[1]) >= 4 && !bodies.some(b => b.includes(plain(m[1])))) note('block', 'quote_unsourced', `الاقتباس "${m[1].slice(0, 60)}" مش موجود بنصه في المصادر المربوطة.`, f.scene);
		if (PROPHETIC.test(p) && !hadiths.length) note('block', 'hadith_unsourced', 'الكلام منسوب للنبي ﷺ ومفيش حديث مربوط بالفكرة.', f.scene);
		if (HEALTH.test(p)) note('warn', 'health', 'ممكن يتفهم كادعاء صحي أو علاج. راجعه أو شيله.', f.scene);
		if (FATWA.test(p)) note('warn', 'fatwa', 'فيه كلمة حكم شرعي. اتأكد إنها مش فتوى.', f.scene);
		if (DIVISIVE.test(p)) note('warn', 'divisive', 'ممكن يفتح خلاف مذهبي أو سياسي.', f.scene);
		if (PRESSURE.test(p)) note('warn', 'pressure', 'أسلوب ضغط على المشاهد عشان ينشر. غيّره لدعوة هادية.', f.scene);
		if (GUARANTEE.test(p)) note('warn', 'guarantee', 'ربط الدين بجودة المنتج. افصل بينهم.', f.scene);
		for (const b of ctx.banned || []) if (plain(b) && re(plain(b)).test(p)) note('warn', 'banned', `فيه كلمة من الممنوعات: ${b}`, f.scene);
	}
	const count = wordCount(spokenText(c));
	if (ctx.own) { if (ctx.similar) add('warn', 'similar', `شبه فيديو قبل كده: ${ctx.similar.title}`); return out; }
	if (count < 60 || count > 90) add('warn', 'length', `النص ${count} كلمة. الأنسب من 60 لـ90.`);
	const s = seconds(c, sources);
	if (s < 25 || s > 50) add('warn', 'duration', `المدة المتوقعة ${s} ثانية. الأنسب من 30 لـ45.`);
	if (!c.scenes.some(x => x.role === 'application')) add('warn', 'no_application', 'مفيش تطبيق عملي في النص.');
	if (ctx.similar) add('warn', 'similar', `شبه فيديو قبل كده: ${ctx.similar.title}`);
	return out;
}
