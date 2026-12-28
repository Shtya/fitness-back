import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { Actor, CsStore, Row } from './cs.store';
import { fail, httpUrl, maybe, parse } from './cs.errors';
import { FilesService } from './files.service';
import { ffmpeg, withTemp } from './providers/ffmpeg';
import { MediaProviders } from './providers/media.provider';
import { SettingsService } from './settings.service';
import { join } from 'path';

export const OVERUSED = 3;
const tags = z.array(z.string().trim().min(1).max(40)).max(12);

@Injectable()
export class MediaService {
	constructor(private readonly store: CsStore, private readonly files: FilesService, private readonly providers: MediaProviders, private readonly settings: SettingsService) {}

	/** Counts the ideas whose latest video uses a clip. */
	async uses(): Promise<Map<string, number>> {
		const rows = await this.store.sql(`SELECT s->>'mediaId' AS id, COUNT(DISTINCT v.idea_id)::int AS n FROM (SELECT DISTINCT ON (idea_id) idea_id, scenes FROM cs_videos ORDER BY idea_id, created_at DESC) v, jsonb_array_elements(v.scenes) s WHERE s->>'mediaId' IS NOT NULL GROUP BY 1`);
		return new Map(rows.map(r => [r.id, r.n]));
	}
	view(m: Row, uses: Map<string, number>): Row { const { file, thumb, ...rest } = m; const n = uses.get(m.id) || 0; return { ...rest, hasFile: Boolean(file), hasThumb: Boolean(thumb), uses: n, overused: n >= OVERUSED }; }

	async list(q: any = {}) {
		const uses = await this.uses();
		const rows = await this.store.find('cs_media', { archived_at: null }, 'created_at DESC', 500);
		const needle = String(q.q || '').trim().toLowerCase();
		return rows.filter(m => (!q.kind || m.kind === q.kind) && (!q.tag || m.tags.includes(q.tag)) && (!q.mine || m.provider === 'upload') && (!needle || [m.title, m.author, ...m.tags].join(' ').toLowerCase().includes(needle))).map(m => this.view(m, uses));
	}

	async search(q: any) {
		await this.settings.assertRunning();
		const f = parse(z.object({ query: z.string().trim().min(1).max(100), kind: z.enum(['video', 'image']).default('video'), page: z.coerce.number().int().min(1).max(20).default(1) }), q);
		const [r, uses] = [await this.providers.search(f), await this.uses()];
		const saved = await this.store.sql('SELECT id, provider, external_id FROM cs_media WHERE external_id IS NOT NULL');
		return { ...r, hits: r.hits.map(({ downloadUrl, ...h }) => { const id = saved.find(s => s.provider === h.provider && s.external_id === h.externalId)?.id; return { ...h, mediaId: id || null, uses: (id && uses.get(id)) || 0 }; }) };
	}

	private async thumb(file: string, kind: string) {
		if (kind === 'audio') return null;
		return withTemp(async dir => { const out = join(dir, 't.jpg'); await ffmpeg([...(kind === 'video' ? ['-ss', '0.5'] : []), '-i', this.files.path(file), '-frames:v', '1', '-vf', 'scale=360:-2', '-q:v', '5', out], { timeoutMs: 60_000 }); return this.files.adopt('thumbs', 'jpg', out); }).catch(() => null);
	}

	/** Copies a stock clip to our storage with where it came from and its licence. */
	async take(actor: Actor, body: unknown) {
		await this.settings.assertRunning();
		const f = parse(z.object({ provider: z.enum(['pexels', 'pixabay', 'demo']), externalId: z.string().trim().min(1).max(60), kind: z.enum(['video', 'image']) }), body);
		const old = await this.store.one('cs_media', { provider: f.provider, external_id: f.externalId });
		if (old && this.files.exists(old.file)) { if (old.archived_at) await this.store.update('cs_media', { id: old.id }, { archived_at: null }); return this.view(old, await this.uses()); }
		const provider = this.providers.get(f.provider);
		const hit = await provider.find(f.externalId, f.kind);
		const file = await this.files.save('media', f.kind === 'video' ? 'mp4' : hit.demo ? 'png' : 'jpg', await provider.download(hit));
		const info = await this.files.inspect(this.files.path(file), file, [f.kind]).catch(async e => { await this.files.discard(file); throw e; });
		const row = await this.store.upsert('cs_media', { ...(old ? { id: old.id } : {}), provider: f.provider, external_id: f.externalId, kind: f.kind, title: hit.title.slice(0, 200), file, thumb: await this.thumb(file, f.kind), width: info.width, height: info.height, duration_ms: info.durationMs, size_bytes: this.files.size(file), author: hit.author, page_url: hit.pageUrl, license: hit.license, demo: hit.demo, tags: [] }, old ? ['id'] : ['id']);
		await this.store.audit(actor, 'media.take', row.id, { provider: f.provider, page: hit.pageUrl });
		return this.view(row, await this.uses());
	}

	async upload(actor: Actor, upload: { path: string; originalname: string }, body: any) {
		const info = await this.files.inspect(upload.path, upload.originalname, ['video', 'image', 'audio']);
		const f = parse(z.object({ title: maybe(200), tags: tags.default([]), license: maybe(500), author: maybe(200), pageUrl: z.union([httpUrl, z.literal('')]).nullish() }), { ...body, tags: typeof body?.tags === 'string' ? body.tags.split(/[,،]/).map((t: string) => t.trim()).filter(Boolean) : body?.tags });
		if (info.kind === 'audio' && (!f.license || !f.author)) fail('license_needed', 'التلاوة أو الصوت محتاج اسم القارئ وإذن الاستخدام أو رابط الترخيص.', 400);
		const file = await this.files.adopt('media', info.ext, upload.path);
		const row = await this.store.insert('cs_media', { provider: 'upload', kind: info.kind, title: f.title || upload.originalname.slice(0, 200), file, thumb: await this.thumb(file, info.kind), width: info.width, height: info.height, duration_ms: info.durationMs, size_bytes: this.files.size(file), author: f.author, page_url: f.pageUrl || null, license: f.license || 'ملكي', tags: f.tags });
		await this.store.audit(actor, 'media.upload', row.id, { title: row.title });
		return this.view(row, new Map());
	}

	async update(id: string, body: unknown) {
		const f = parse(z.object({ title: z.string().trim().min(1).max(200).optional(), tags: tags.optional() }), body);
		await this.store.get('cs_media', id);
		return this.view((await this.store.update('cs_media', { id }, f))!, await this.uses());
	}
	/** Kept on disk while an old video may still point to it. */
	async archive(actor: Actor, id: string) { await this.store.get('cs_media', id); await this.store.update('cs_media', { id }, { archived_at: new Date() }); await this.store.audit(actor, 'media.archive', id); }
	async file(id: string, thumb: boolean) {
		const m = await this.store.get('cs_media', id);
		const name = thumb ? m.thumb || (m.kind === 'image' ? m.file : null) : m.file;
		return this.files.exists(name) ? this.files.path(name) : fail('not_found', 'الملف ده مش موجود على السيرفر.', 404);
	}
}
