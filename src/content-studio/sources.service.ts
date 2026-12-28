import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { Actor, CsStore, Row } from './cs.store';
import { fail, httpUrl, maybe, parse, text } from './cs.errors';
import { plain } from './cs.arabic';
import { FlowService } from './flow.service';
import { QuranService } from './quran.service';
import { Content, sourceGaps } from './script.logic';
import { ScriptsService } from './scripts.service';

const Ayah = z.object({ kind: z.literal('ayah'), surah: z.number().int().min(1).max(114), ayahFrom: z.number().int().min(1).max(286), ayahTo: z.number().int().min(1).max(286).nullish(), notes: maybe(4000) });
const link = z.union([httpUrl, z.literal('')]).nullish().transform(v => v || null);
const Other = z.object({ kind: z.enum(['hadith', 'book', 'link']), title: text(200), body: maybe(6000), narrator: maybe(200), reference: maybe(300), grade: maybe(300), url: link, notes: maybe(4000) });

@Injectable()
export class SourcesService {
	constructor(private readonly store: CsStore, private readonly flow: FlowService, private readonly quran: QuranService, private readonly scripts: ScriptsService) {}

	async list(q: any = {}) {
		const rows = await this.store.sql(`SELECT s.*, (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', i.id, 'title', i.title)), '[]') FROM cs_idea_sources l JOIN cs_ideas i ON i.id = l.idea_id WHERE l.source_id = s.id) AS ideas FROM cs_sources s ORDER BY s.status, s.created_at DESC LIMIT 1000`);
		const needle = plain(String(q.q || '').slice(0, 100));
		return rows.filter(r => (!q.kind || r.kind === q.kind) && (!q.status || r.status === q.status) && (!needle || plain([r.title, r.body, r.reference, r.narrator, r.notes].join(' ')).includes(needle))).map(r => ({ ...r, gaps: sourceGaps(r) }));
	}

	/** The words of a verse always come from the stored mushaf text; anything typed for them is ignored. */
	private fields(body: any): Row {
		if (body?.kind === 'ayah') {
			const f = parse(Ayah, body);
			const a = this.quran.ayah(f.surah, f.ayahFrom, f.ayahTo || f.ayahFrom);
			return { kind: 'ayah', title: a.title, body: a.body, surah: a.surah, ayah_from: a.from, ayah_to: a.to, reference: 'مشروع تنزيل، الرسم العثماني', url: a.url, notes: f.notes };
		}
		return parse(Other, body);
	}

	async create(actor: Actor, body: any) {
		const row = this.fields(body);
		if (row.kind === 'ayah') {
			const same = await this.store.one('cs_sources', { kind: 'ayah', surah: row.surah, ayah_from: row.ayah_from, ayah_to: row.ayah_to });
			if (same) { if (body.ideaId) await this.link(actor, body.ideaId, same.id); return { ...same, gaps: sourceGaps(same), existed: true }; }
		}
		const source = await this.store.insert('cs_sources', row);
		await this.store.audit(actor, 'source.create', source.id, { title: source.title });
		if (body.ideaId) await this.link(actor, body.ideaId, source.id);
		return { ...source, gaps: sourceGaps(source) };
	}

	private async ideaIds(sourceId: string) { return (await this.store.sql('SELECT idea_id FROM cs_idea_sources WHERE source_id = $1', [sourceId])).map(r => r.idea_id as string); }
	private async touched(actor: Actor, ids: string[], reason: string) {
		for (const id of ids) {
			if (await this.scripts.locked(id)) continue;
			await this.flow.revoke(actor, id, ['script', 'video'], reason);
			await this.flow.settle(id);
		}
	}

	async update(actor: Actor, id: string, body: any) {
		const old = await this.store.get('cs_sources', id);
		if (old.kind === 'ayah') {
			// Notes are the only free text on a verse.
			if (['body', 'title', 'surah', 'ayahFrom', 'ayahTo'].some(k => k in (body || {}))) fail('ayah_locked', 'نص الآية ورقمها مقفولين. لو محتاج آية تانية ضيفها كمصدر جديد.', 422);
			return this.store.update('cs_sources', { id }, { notes: parse(z.object({ notes: maybe(4000) }), body).notes });
		}
		const row = parse(Other.partial().omit({ kind: true }), body);
		const changed = (['title', 'body', 'narrator', 'reference', 'grade', 'url'] as const).filter(k => k in (body || {}) && (row[k] ?? null) !== old[k]);
		const patch: Row = Object.fromEntries(Object.entries(row).filter(([k]) => k in (body || {})));
		if (changed.length) Object.assign(patch, { status: 'pending', reviewed_by: null, reviewed_at: null });
		const source = await this.store.update('cs_sources', { id }, patch);
		if (changed.length) {
			const ids = await this.ideaIds(id);
			await this.touched(actor, ids, `المصدر "${old.title}" اتعدل`);
			if (changed.includes('body')) for (const ideaId of ids) await this.scripts.refreshLocked(actor, ideaId, id);
			await this.store.audit(actor, 'source.update', id, { fields: changed });
		}
		return { ...source, gaps: sourceGaps(source!) };
	}

	async review(actor: Actor, id: string, body: unknown) {
		const { reviewed } = parse(z.object({ reviewed: z.boolean() }), body);
		const s = await this.store.get('cs_sources', id);
		if (reviewed) {
			const gaps = sourceGaps(s);
			if (gaps.length) fail('source_incomplete', `ماينفعش يتعلم متراجع وهو ناقص: ${gaps.join('، ')}.`, 422, { gaps });
			if (s.kind === 'ayah' && this.quran.ayah(s.surah, s.ayah_from, s.ayah_to || s.ayah_from).body !== s.body) fail('ayah_changed', 'نص الآية المحفوظ مش مطابق للمصحف. امسح المصدر وضيفه تاني.', 422);
		}
		const row = await this.store.update('cs_sources', { id }, reviewed ? { status: 'reviewed', reviewed_by: actor.name, reviewed_at: new Date() } : { status: 'pending', reviewed_by: null, reviewed_at: null });
		await this.store.audit(actor, reviewed ? 'source.reviewed' : 'source.unreviewed', id, { title: s.title });
		const ids = await this.ideaIds(id);
		if (reviewed) for (const i of ids) await this.flow.settle(i);
		else await this.touched(actor, ids, `المصدر "${s.title}" رجع "لسه"`);
		return { ...row, gaps: sourceGaps(row!) };
	}

	async link(actor: Actor, ideaId: string, sourceId: string) {
		await Promise.all([this.store.get('cs_ideas', ideaId), this.store.get('cs_sources', sourceId)]);
		await this.scripts.assertOpen(ideaId);
		const row = await this.store.insertOnce('cs_idea_sources', { idea_id: ideaId, source_id: sourceId });
		if (row) { await this.store.audit(actor, 'source.link', ideaId, { sourceId }); await this.touched(actor, [ideaId], 'اتضاف مصدر للفكرة'); }
		return { stage: await this.flow.settle(ideaId) };
	}

	async unlink(actor: Actor, ideaId: string, sourceId: string) {
		await this.scripts.assertOpen(ideaId);
		const { content } = await this.flow.facts(ideaId);
		if ((content as Content | null)?.scenes.some(s => s.sourceId === sourceId)) fail('source_used', 'المصدر ده مستخدم في مشهد جوه النص. شيل المشهد الأول.');
		await this.store.sql('DELETE FROM cs_idea_sources WHERE idea_id = $1 AND source_id = $2', [ideaId, sourceId]);
		await this.store.audit(actor, 'source.unlink', ideaId, { sourceId });
		await this.touched(actor, [ideaId], 'اتشال مصدر من الفكرة');
		return { stage: await this.flow.settle(ideaId) };
	}

	async remove(actor: Actor, id: string) {
		const s = await this.store.get('cs_sources', id);
		if ((await this.ideaIds(id)).length) fail('source_linked', 'المصدر ده مربوط بفكرة. فك الربط الأول.');
		await this.store.remove('cs_sources', id);
		await this.store.audit(actor, 'source.delete', id, { title: s.title });
	}
}
