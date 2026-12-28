import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { Actor, CsStore, Row } from './cs.store';
import { fail, parse } from './cs.errors';
import { SIMILAR, similarity, wordCount } from './cs.arabic';
import { Facts, FlowService } from './flow.service';
import { ClaudeProvider, data } from './providers/ai.provider';
import { QuranService } from './quran.service';
import { audioHash, check, Content, contentHash, ContentInput, Issue, normalize, Platform, seconds, sourceGaps, sourceLabel, sourceOk, spokenText, strayQuran, visualHash } from './script.logic';
import { SettingsService } from './settings.service';

export const ACTIONS: Record<string, string> = {
	write: 'اكتب السكريبت من الأول.', rewrite: 'اكتب السكريبت من جديد بزاوية مختلفة عن النص الحالي.', shorter: 'قصّر النص الحالي لحوالي 60 كلمة من غير ما المعنى يضيع.', simpler: 'بسّط كلمات النص الحالي وجُمله.',
	egyptian: 'خلي النص الحالي أقرب للعامية المصرية الطبيعية المحترمة.', new_hook: 'سيب النص الحالي زي ما هو وغيّر الـ3 جمل الافتتاحية بس.',
};
const Generated = z.object({
	enough: z.boolean().describe('false when the attached sources are not enough'), missing: z.string().describe('what is missing, empty when enough'),
	hooks: z.array(z.string()).describe('exactly 3 different opening sentences'),
	scenes: z.array(z.object({ role: z.enum(['hook', 'body', 'ayah', 'hadith', 'application']), say: z.string(), show: z.string(), sourceId: z.string().describe('S1, S2... for ayah and hadith scenes, otherwise empty'), query: z.string().describe('2 to 4 English words to search stock footage, no people') })).describe('4 to 9 scenes in order: hook first, one application scene last'),
	captions: z.object({ tiktok: z.string(), facebook: z.string(), instagram: z.string() }), hashtags: z.array(z.string()),
});

export function captionFor(content: Content, platform: Platform, sources: Row[]) {
	return [content.captions[platform], sources.length ? `المصدر: ${sources.map(sourceLabel).join(' | ')}` : '', content.hashtags.join(' ')].filter(Boolean).join('\n\n');
}

@Injectable()
export class ScriptsService {
	constructor(private readonly store: CsStore, private readonly flow: FlowService, private readonly settings: SettingsService, private readonly ai: ClaudeProvider, private readonly quran: QuranService) {}

	writer() { return this.ai.health().label; }
	/** Once any platform has the video, the text is history. */
	async locked(ideaId: string) { return (await this.store.sql(`SELECT 1 FROM cs_posts WHERE idea_id = $1 AND status IN ('published','sending','unknown') LIMIT 1`, [ideaId])).length > 0; }
	async assertOpen(ideaId: string) { if (await this.locked(ideaId)) fail('published', 'الفيديو ده اتنشر أو بيتنشر دلوقتي، فماينفعش يتعدل. اعمل نسخة جديدة من صفحة الأداء.'); }

	private async issues(f: Facts, content: Content): Promise<Issue[]> {
		const text = spokenText(content);
		const old = await this.store.sql(`SELECT i.title, v.content FROM cs_ideas i JOIN cs_script_versions v ON v.id = i.version_id WHERE i.id <> $1 AND i.archived_at IS NULL AND ($2::uuid IS NULL OR i.id <> $2) ORDER BY v.created_at DESC LIMIT 400`, [f.idea.id, f.idea.parent_id]);
		const similar = old.map(o => ({ title: o.title as string, score: similarity(text, spokenText(o.content)) })).filter(o => o.score >= SIMILAR).sort((a, b) => b.score - a.score)[0] || null;
		const list = check(content, f.sources, { quran: this.quran, banned: (await this.settings.get('brand')).banned, similar: f.idea.own === 'video' ? null : similar, own: f.idea.own });
		for (const n of (f.version?.content === content && f.version?.review?.notes) || []) list.push({ code: 'unsupported', level: 'warn', message: `فحص الـAI: ${n}` });
		return list;
	}

	async detail(ideaId: string) {
		const f = await this.flow.facts(ideaId);
		const versions = await this.store.sql(`SELECT id, no, origin, action, model, demo, created_by, created_at, content FROM cs_script_versions WHERE idea_id = $1 ORDER BY no DESC LIMIT 100`, [ideaId]);
		const c = f.content;
		return {
			version: f.version, content: c, approved: Boolean(f.scriptApproval), approval: f.scriptApproval, aiLive: this.ai.health().live, reviewed: Boolean(f.version?.review),
			words: c ? wordCount(spokenText(c)) : 0, seconds: c ? seconds(c, f.sources) : 0, issues: c ? await this.issues(f, c) : [],
			captions: c ? { tiktok: captionFor(c, 'tiktok', f.sources), facebook: captionFor(c, 'facebook', f.sources), instagram: captionFor(c, 'instagram', f.sources) } : null,
			versions: versions.map(v => ({ ...v, words: wordCount(spokenText(v.content)), text: v.content.scenes.map((s: any) => s.role === 'ayah' ? '[مشهد آية]' : s.say).join('\n') })),
		};
	}

	private async save(actor: Actor, f: Facts, content: Content, meta: Row) {
		if (f.version && contentHash(f.content!, f.sources) === contentHash(content, f.sources)) return f.version;
		await this.assertOpen(f.idea.id);
		const version = await this.store.locked(`script:${f.idea.id}`, async sql => {
			const [{ no }] = await sql('SELECT COALESCE(MAX(no), 0)::int + 1 AS no FROM cs_script_versions WHERE idea_id = $1', [f.idea.id]);
			const [row] = await sql(`INSERT INTO cs_script_versions (idea_id, no, content, spoken_hash, content_hash, origin, action, model, demo, created_by) VALUES ($1,$2,$3::jsonb,$4,$5,$6,$7,$8,$9,$10) RETURNING *`, [f.idea.id, no, content, audioHash(content), contentHash(content, f.sources), meta.origin, meta.action || null, meta.model || null, Boolean(meta.demo), actor.name]);
			await sql('UPDATE cs_ideas SET version_id = $2, updated_at = now() WHERE id = $1', [f.idea.id, row.id]);
			return row;
		});
		const picture = !f.content || visualHash(f.content, f.sources) !== visualHash(content, f.sources);
		await this.flow.revoke(actor, f.idea.id, picture ? ['script', 'video'] : ['script'], 'النص اتعدل بعد الموافقة');
		await this.flow.clearFailure(f.idea.id);
		await this.store.audit(actor, 'script.save', f.idea.id, { no: version.no, origin: meta.origin, action: meta.action });
		await this.flow.settle(f.idea.id);
		return version;
	}

	async generate(actor: Actor, ideaId: string, body: unknown) {
		const { action } = parse(z.object({ action: z.enum(Object.keys(ACTIONS) as [string, ...string[]]).default('write') }), body);
		const f = await this.flow.facts(ideaId);
		if (f.idea.archived_at) fail('archived', 'الفكرة مؤرشفة. رجّعها الأول.');
		await this.assertOpen(ideaId);
		// The one-page flow writes a draft from complete sources; approving it still needs every source reviewed.
		const sources = f.sources.filter(s => (f.idea.auto ? !sourceGaps(s).length : sourceOk(s)));
		if (!sources.length || sources.length !== f.sources.length) fail('needs_source', 'الكتابة بتبدأ بعد ما كل المصادر المربوطة تتراجع. راجع المصادر الأول.', 422);
		if (action !== 'write' && !f.content) fail('no_script', 'مفيش نص لسه. اكتب السكريبت الأول.');
		const brand = await this.settings.get('brand');
		const label = (id: string | null) => { const i = sources.findIndex(s => s.id === id); return i < 0 ? '' : `S${i + 1}`; };
		const { value, model, demo } = await this.ai.json({
			action: `script.${action}`, schema: Generated, ideaId,
			system: `${await this.settings.prompt('script')}\n\nاسم البراند: ${brand.name}\nنبرة الكلام: ${brand.tone}\nكلمات ممنوعة: ${brand.banned.join('، ') || 'مفيش'}`,
			prompt: [ACTIONS[action], data('الفكرة', { title: f.idea.title, description: f.idea.description, notes: f.idea.notes }),
				...sources.map((s, i) => data(`S${i + 1}`, { type: s.kind, title: s.title, text: s.body, narrator: s.narrator, reference: s.reference, grade: s.grade, notes: s.notes })),
				f.content && action !== 'write' ? data('النص الحالي', { hooks: f.content.hooks, scenes: f.content.scenes.map(s => ({ role: s.role, say: ['ayah', 'hadith'].includes(s.role) ? '' : s.say, show: s.show, sourceId: label(s.sourceId), query: s.query })), captions: f.content.captions, hashtags: f.content.hashtags }) : ''].filter(Boolean).join('\n\n'),
			demo: () => demoScript(strayQuran(f.idea.title.replace(/["«“][^"»”]*["»”]/g, ' '), { ayahs: sources.filter(s => s.kind === 'ayah'), quran: this.quran }, true) ? '' : f.idea.title, sources, action, f.content),
		});
		if (!value.enough) return { enough: false, message: `المصدر مش كافي. ${value.missing}`.trim() };
		const base = action === 'new_hook' && f.content ? { ...f.content, hooks: value.hooks, hook: 0 } : { hooks: value.hooks, hook: 0, captions: value.captions, hashtags: value.hashtags.slice(0, 5), scenes: value.scenes.map(s => ({ ...s, sourceId: sources[Number(/^S(\d+)$/.exec(s.sourceId)?.[1]) - 1]?.id || null })).filter(s => !['ayah', 'hadith'].includes(s.role) || s.sourceId) };
		const content = normalize(ContentInput.parse({ ...base, hooks: base.hooks.map(h => h.trim()).filter(Boolean).slice(0, 3).map(h => h.slice(0, 240)), scenes: base.scenes.slice(0, 14).map((s: any) => ({ ...s, say: s.say.slice(0, 700), show: s.show.slice(0, 240), query: s.query.slice(0, 80) })) }), sources);
		await this.save(actor, f, content, { origin: 'ai', action, model, demo });
		return { enough: true, ...(await this.detail(ideaId)) };
	}

	/** The first version of a text the owner wrote. */
	async own(actor: Actor, ideaId: string, content: Content) { return this.save(actor, await this.flow.facts(ideaId), content, { origin: 'manual' }); }

	async edit(actor: Actor, ideaId: string, body: unknown) {
		const f = await this.flow.facts(ideaId);
		await this.save(actor, f, normalize(parse(ContentInput, body), f.sources), { origin: 'manual', demo: Boolean(f.version?.demo) });
		return this.detail(ideaId);
	}

	async restore(actor: Actor, ideaId: string, versionId: string) {
		const f = await this.flow.facts(ideaId);
		const old = await this.store.get('cs_script_versions', versionId);
		if (old.idea_id !== ideaId) fail('not_found', 'النسخة دي مش بتاعة الفكرة دي.', 404);
		await this.save(actor, f, normalize(ContentInput.parse(old.content), f.sources), { origin: 'restore', action: `من نسخة ${old.no}`, model: old.model, demo: old.demo });
		return this.detail(ideaId);
	}

	/** A hadith scene shows its source word for word, so a corrected source makes a new version. */
	async refreshLocked(actor: Actor, ideaId: string, sourceId: string) {
		const f = await this.flow.facts(ideaId);
		if (f.content?.scenes.some(s => s.role === 'hadith' && s.sourceId === sourceId) && !(await this.locked(ideaId))) await this.save(actor, f, normalize(ContentInput.parse(f.content), f.sources), { origin: 'source', demo: Boolean(f.version?.demo) });
	}

	async aiReview(actor: Actor, ideaId: string) {
		const f = await this.flow.facts(ideaId);
		if (!f.content || !f.version) return fail('no_script', 'مفيش نص يتفحص.');
		const { value, demo } = await this.ai.json({
			action: 'script.review', ideaId, schema: z.object({ notes: z.array(z.string()).describe('each problem in one short Arabic sentence, empty when all is fine') }), system: await this.settings.prompt('review'),
			prompt: [data('السكريبت', { text: spokenText(f.content), screen: f.content.scenes.map(s => s.show), captions: f.content.captions }), ...f.sources.map((s, i) => data(`S${i + 1}`, { title: s.title, text: s.body, notes: s.notes, grade: s.grade }))].join('\n\n'),
			demo: () => ({ notes: ['فحص تجريبي: مفيش مفتاح AI، فمطابقة الكلام بالمصدر ماتفحصتش. قارنهم بنفسك.'] }),
		});
		await this.store.update('cs_script_versions', { id: f.version.id }, { review: { notes: value.notes.slice(0, 10).map(n => n.slice(0, 300)), demo, at: new Date().toISOString() } });
		await this.store.audit(actor, 'script.review', ideaId, { notes: value.notes.length, demo });
		return this.detail(ideaId);
	}

	async approve(actor: Actor, ideaId: string, body: unknown) {
		const input = parse(z.object({ versionId: z.string().uuid(), acknowledge: z.array(z.string().max(40)).max(40).default([]) }), body);
		const f = await this.flow.facts(ideaId);
		if (f.idea.archived_at) fail('archived', 'الفكرة مؤرشفة. رجّعها الأول.');
		if (!f.version || !f.content) return fail('no_script', 'مفيش نص توافق عليه.');
		if (f.version.id !== input.versionId) fail('stale', 'النص اتغير بعد ما فتحته. حدّث الصفحة واقرا آخر نسخة.');
		const issues = await this.issues(f, f.content);
		const blocks = issues.filter(i => i.level === 'block');
		if (blocks.length) fail(blocks.some(b => /source/.test(b.code)) ? 'needs_source' : 'rule_broken', blocks[0].message, 422, { issues: blocks });
		const open = issues.filter(i => i.level === 'warn' && !input.acknowledge.includes(i.code));
		if (open.length) fail('needs_ack', 'في ملاحظات محتاجة قرارك قبل الموافقة.', 422, { issues: open });
		if (!f.scriptApproval) {
			await this.flow.revoke(actor, ideaId, ['script'], 'موافقة أحدث');
			await this.store.insert('cs_approvals', { idea_id: ideaId, kind: 'script', version_id: f.version.id, content_hash: contentHash(f.content, f.sources), created_by: actor.name });
			await this.store.audit(actor, 'script.approved', ideaId, { no: f.version.no, acknowledged: issues.map(i => i.code) });
		}
		return { stage: await this.flow.settle(ideaId) };
	}

	async unapprove(actor: Actor, ideaId: string, kind: 'script' | 'video') {
		await this.assertOpen(ideaId);
		await this.flow.revoke(actor, ideaId, [kind], 'رجعت في الموافقة');
		return { stage: await this.flow.settle(ideaId) };
	}
}

/** The practice script: follows every rule, uses only the linked sources, and says that it is a practice text. */
function demoScript(title: string, sources: Row[], action: string, now: Content | null): z.infer<typeof Generated> {
	const ref = (kind: string) => { const i = sources.findIndex(s => s.kind === kind); return i < 0 ? '' : `S${i + 1}`; };
	// A quoted part of a title may be a verse, so it is not repeated in the text.
	const words = title.replace(/["«“][^"»”]*["»”]/g, ' ').replace(/["«»“”؟?]/g, '').trim().split(/\s+/).filter(Boolean);
	const clean = words.length > 2 ? words.slice(0, 5).join(' ') : 'معنى يستاهل وقفة';
	const turn = { write: 0, rewrite: 1, simpler: 0, egyptian: 1, shorter: 0, new_hook: 2 }[action] ?? 0;
	const hooks = [['موضوع بنعدي عليه كل يوم، ومش بنقف عنده دقيقة.', 'سؤال صغير، بس إجابته ممكن تغير يومك.', 'تعالى نقف دقيقة واحدة مع معنى جميل.'], ['قبل ما تكمل يومك، اسمع الحكاية الصغيرة دي.', 'في معنى مستخبي هنا، وناس كتير بتعديه.', 'خليك معايا نص دقيقة بس.'], ['لو معاك دقيقة، المعنى ده يستاهلها.', 'إيه أول حاجة بتيجي في بالك لما تسمع ده؟', 'الحكاية دي بسيطة، بس بتفضل في القلب.']][turn];
	const scenes: any[] = [{ role: 'hook', say: hooks[0], show: clean, sourceId: '', query: 'morning light olive tree' }];
	if (ref('ayah')) scenes.push({ role: 'ayah', say: '', show: '', sourceId: ref('ayah'), query: 'golden sky clouds' });
	if (ref('hadith')) scenes.push({ role: 'hadith', say: '', show: '', sourceId: ref('hadith'), query: 'old wooden table' });
	scenes.push({ role: 'body', say: turn ? 'ده نص تجريبي مكتوب من غير ذكاء اصطناعي، عشان تشوف شكل الفيديو وتجرب كل خطوة بنفسك.' : 'النص ده تجريبي، اتكتب عشان تجرب المسار كله من الفكرة للفيديو من غير ما تدفع حاجة.', show: 'نص تجريبي', sourceId: '', query: 'olive branches wind' });
	if (action !== 'shorter') scenes.push({ role: 'body', say: 'لما تحط مفتاح الكتابة، المساعد هيقرا المصدر اللي راجعته بس، ويشرح المعنى منه بكلام مصري بسيط ومحترم.', show: 'المعنى من المصدر بس', sourceId: '', query: 'open book warm light' });
	scenes.push({ role: 'body', say: 'وكل جملة هتلاقيها قدامك تعدلها براحتك، وترجع لأي نسخة قديمة وقت ما تحب.', show: 'عدّل براحتك', sourceId: '', query: 'hand writing paper' });
	scenes.push({ role: 'application', say: 'جرب النهارده حاجة واحدة صغيرة: اقرا المصدر بنفسك مرة، واكتب المعنى اللي وصلك في سطر.', show: 'اكتب المعنى في سطر', sourceId: '', query: 'calm sunrise field' });
	return { enough: true, missing: '', hooks: action === 'new_hook' ? hooks : hooks, scenes, captions: now && !['write', 'rewrite'].includes(action) ? now.captions : { tiktok: `${clean}. فيديو تجريبي.`, instagram: `${clean}. فيديو تجريبي من الاستوديو.`, facebook: `${clean}.\nده وصف تجريبي أطول شوية لفيسبوك. إيه المعنى اللي وصلك؟` }, hashtags: ['زيتون', 'معاني', 'تجريبي'] };
}
