import { Injectable, OnModuleInit } from '@nestjs/common';
import { writeFile } from 'fs/promises';
import { join } from 'path';
import { z } from 'zod';
import { Actor, CsStore, Row, SYSTEM } from './cs.store';
import { fail, parse } from './cs.errors';
import { FilesService } from './files.service';
import { Facts, FlowService } from './flow.service';
import { JobContext, JobsService } from './jobs.service';
import { MediaService } from './media.service';
import { NotifyService } from './notify.service';
import { ffmpeg, withTemp } from './providers/ffmpeg';
import { TEMPLATES } from './providers/frames';
import { imageData, LocalRenderProvider } from './providers/render.provider';
import type { RenderLook, RenderScene } from './providers/types';
import { sourceLabel, sourceOk, visualHash } from './script.logic';
import { SettingsService } from './settings.service';
import { buildTimeline, leadOf, Timeline } from './timeline';

type SceneChoice = { sceneId: string; mediaId?: string | null; recitationId?: string | null };
const template = z.enum(Object.keys(TEMPLATES) as [string, ...string[]]);

@Injectable()
export class VideoService implements OnModuleInit {
	constructor(private readonly store: CsStore, private readonly flow: FlowService, private readonly settings: SettingsService, private readonly files: FilesService, private readonly media: MediaService, private readonly renderer: LocalRenderProvider, private readonly jobs: JobsService, private readonly notify: NotifyService) {}
	onModuleInit() {
		this.jobs.register('render', { label: 'تركيب الفيديو', run: (j, c) => this.render(j, c, false) });
		this.jobs.register('preview', { label: 'المعاينة السريعة', run: (j, c) => this.render(j, c, true) });
		this.jobs.register('automedia', { label: 'اختيار اللقطات', run: (j, c) => this.auto(j, c) });
	}

	/** Starts from the previous video's choices, so changing a word does not lose the clips. */
	async open(actor: Actor, ideaId: string) {
		const f = await this.flow.facts(ideaId);
		if (!f.scriptApproval) fail('script_not_approved', 'الفيديو بيتركّب بعد ما توافق على النص.');
		if (!f.audio || f.audio.status !== 'ready') return fail('no_audio', 'جهّز الصوت الأول، أو اختار "من غير صوت".');
		if (f.video) return f.video;
		const old = await this.store.one('cs_videos', { idea_id: ideaId });
		const series = f.idea.series_id ? await this.store.one('cs_series', { id: f.idea.series_id }) : null;
		const [{ n }] = await this.store.sql(`SELECT COUNT(DISTINCT idea_id)::int AS n FROM cs_videos`);
		const match = (Object.keys(TEMPLATES) as (keyof typeof TEMPLATES)[]).filter(k => TEMPLATES[k].category === f.idea.category);
		const scenes = f.content!.scenes.map((s): SceneChoice => { const was = old?.scenes.find((x: SceneChoice) => x.sceneId === s.id); return { sceneId: s.id, mediaId: was?.mediaId || null, recitationId: s.role === 'ayah' ? was?.recitationId || null : null }; });
		const video = await this.store.insert('cs_videos', { idea_id: ideaId, audio_id: f.audio.id, visual_hash: visualHash(f.content!, f.sources), template: old?.template || series?.template || (f.content!.scenes.some(s => s.role === 'hadith') ? 'sunnah_minute' : match[n % match.length] || 'story'), variant: old?.variant ?? n % 3, scenes, cover_ms: old?.cover_ms ?? 800, created_by: actor.name });
		await this.flow.settle(ideaId);
		return video;
	}

	private async current(ideaId: string, build = false) {
		const f = await this.flow.facts(ideaId);
		if (!f.video) return fail('no_video', 'ابدأ تركيب الفيديو الأول.');
		if (build && f.idea.own === 'video') fail('own_video', 'ده فيديو جاهز من عندك. لو عايز تغيره ارفع ملف جديد.');
		return f as Facts & { video: Row };
	}

	async edit(actor: Actor, ideaId: string, body: unknown) {
		const p = parse(z.object({ template: template.optional(), variant: z.number().int().min(0).max(2).optional(), coverMs: z.number().int().min(0).max(180_000).optional(), scene: z.object({ sceneId: z.string().max(40), mediaId: z.string().uuid().nullish(), recitationId: z.string().uuid().nullish() }).optional() }), body);
		const f = await this.current(ideaId, true);
		if (await this.store.one('cs_posts', { idea_id: ideaId, status: ['published', 'sending', 'unknown'] })) fail('published', 'الفيديو ده اتنشر، فماينفعش يتعدل.');
		if (['queued', 'rendering'].includes(f.video.status)) fail('rendering', 'الفيديو بيتركّب دلوقتي. استنى يخلص أو وقّفه الأول.');
		const patch: Row = { template: p.template, variant: p.variant, cover_ms: p.coverMs, status: 'draft', preview: null };
		if (p.scene) {
			const scenes = (f.video.scenes as SceneChoice[]).map(s => ({ ...s }));
			const s = scenes.find(x => x.sceneId === p.scene!.sceneId) || fail('not_found', 'المشهد ده مش موجود.', 404);
			for (const [key, kinds] of [['mediaId', ['video', 'image']], ['recitationId', ['audio']]] as const) if (p.scene[key] !== undefined) {
				if (p.scene[key]) { const m = await this.store.get('cs_media', p.scene[key]!); if (!(kinds as readonly string[]).includes(m.kind)) fail('bad_media', 'نوع الملف ده ماينفعش هنا.', 400); }
				s[key] = p.scene[key] || null;
			}
			if (s.recitationId && f.content!.scenes.find(x => x.id === s.sceneId)?.role !== 'ayah') fail('bad_media', 'التلاوة لمشهد الآية بس.', 400);
			patch.scenes = scenes;
		}
		const video = await this.store.update('cs_videos', { id: f.video.id }, patch);
		await this.flow.revoke(actor, ideaId, ['video'], 'الفيديو اتعدل بعد الموافقة');
		await this.flow.settle(ideaId);
		return video;
	}

	private async plan(f: Facts & { video: Row }): Promise<{ timeline: Timeline; look: RenderLook; demo: boolean }> {
		const ids = (f.video.scenes as SceneChoice[]).flatMap(s => [s.mediaId, s.recitationId]).filter(Boolean) as string[];
		const rows = ids.length ? await this.store.find('cs_media', { id: ids }) : [];
		const media: Record<string, RenderScene['media']> = {}, recitation: Record<string, { file: string; seconds: number }> = {};
		for (const s of f.video.scenes as SceneChoice[]) {
			const m = rows.find(r => r.id === s.mediaId), r = rows.find(x => x.id === s.recitationId);
			if (m && this.files.exists(m.file)) media[s.sceneId] = { kind: m.kind, file: this.files.path(m.file), durationMs: m.duration_ms };
			if (r && this.files.exists(r.file)) recitation[s.sceneId] = { file: this.files.path(r.file), seconds: r.duration_ms / 1000 };
		}
		const brand = await this.settings.get('brand');
		const logo = brand.logoMediaId ? await this.store.one('cs_media', { id: brand.logoMediaId }) : null;
		const demo = Boolean(f.version?.demo || f.audio?.demo || rows.some(r => r.demo));
		const segments = (f.audio!.segments as any[]).map(s => ({ ...s, file: s.file && this.files.exists(s.file) ? this.files.path(s.file) : null }));
		return { demo, timeline: buildTimeline(f.content!, f.sources, { mode: f.audio!.mode, segments }, { media, recitation }), look: { template: f.video.template, variant: f.video.variant, colors: brand.colors, font: brand.font, brand: brand.name, logo: logo?.kind === 'image' && this.files.exists(logo.file) ? imageData(this.files.path(logo.file)) : null, watermark: demo ? 'تجريبي' : null } };
	}

	async detail(ideaId: string) {
		const f = await this.flow.facts(ideaId);
		if (!f.video) return { video: null, templates: TEMPLATES };
		const { file, cover, preview, ...video } = f.video;
		if (f.idea.own === 'video') return { templates: TEMPLATES, own: true, approved: Boolean(f.videoApproval), approval: f.videoApproval, demo: false, video: { ...video, hasFile: this.files.exists(file), hasPreview: false, hasCover: this.files.exists(cover) }, seconds: Math.round(video.duration_ms / 1000), scenes: [] };
		const { timeline, demo } = await this.plan(f as any);
		const media = await this.store.find('cs_media', { id: (f.video.scenes as SceneChoice[]).flatMap(s => [s.mediaId, s.recitationId]).filter(Boolean) });
		const uses = await this.media.uses();
		return {
			templates: TEMPLATES, approved: Boolean(f.videoApproval), approval: f.videoApproval, demo,
			video: { ...video, hasFile: this.files.exists(file), hasPreview: this.files.exists(preview), hasCover: this.files.exists(cover) }, seconds: timeline.seconds,
			scenes: timeline.scenes.map(s => { const c = (f.video!.scenes as SceneChoice[]).find(x => x.sceneId === s.id); const m = media.find(x => x.id === c?.mediaId), r = media.find(x => x.id === c?.recitationId); return { id: s.id, role: s.role, start: s.start, end: s.end, show: s.show, text: s.words.map(w => w.text).join(' '), ayah: s.ayah, query: f.content!.scenes.find(x => x.id === s.id)?.query, media: m ? this.media.view(m, uses) : null, recitation: r ? this.media.view(r, uses) : null }; }),
		};
	}

	async still(ideaId: string, sceneId: string) {
		const { timeline, look } = await this.plan(await this.current(ideaId, true));
		const index = timeline.scenes.findIndex(s => s.id === sceneId);
		if (index < 0) fail('not_found', 'المشهد ده مش موجود.', 404);
		return this.renderer.still({ scene: timeline.scenes[index], look, index, total: timeline.scenes.length });
	}

	async start(actor: Actor, ideaId: string, kind: 'render' | 'preview' | 'automedia') {
		await this.settings.assertRunning();
		const f = await this.current(ideaId, true);
		if (!f.scriptApproval) fail('script_not_approved', 'النص مش معتمد.');
		if (kind === 'render') {
			if (['queued', 'rendering'].includes(f.video.status) && (await this.store.one('cs_jobs', { ref_id: f.video.id, kind, status: ['queued', 'running'] }))) fail('rendering', 'الفيديو بيتركّب دلوقتي.');
			await this.flow.revoke(actor, ideaId, ['video'], 'الفيديو بيتركّب من جديد');
			await this.store.update('cs_videos', { id: f.video.id }, { status: 'queued' });
		}
		const job = await this.jobs.add(actor, kind, { ideaId, refId: f.video.id, maxAttempts: 2 });
		await this.store.audit(actor, `video.${kind}`, ideaId);
		await this.flow.settle(ideaId);
		return job;
	}

	/** One track, exactly as long as the scenes: silence around each sentence, nothing under a verse without a recitation. */
	private async mix(t: Timeline, dir: string) {
		if (!t.sound.some(s => s.file)) return null;
		const parts: string[] = [];
		for (const [i, s] of t.sound.entries()) {
			const out = join(dir, `a${i}.wav`);
			const lead = Math.round(leadOf(i) * 1000);
			await ffmpeg(s.file ? ['-ss', s.from.toFixed(3), '-t', s.length.toFixed(3), '-i', s.file, '-af', `aresample=44100,adelay=${lead}:all=1,apad`, '-t', s.total.toFixed(4), '-ac', '1', '-c:a', 'pcm_s16le', out] : ['-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono', '-t', s.total.toFixed(4), '-c:a', 'pcm_s16le', out]);
			parts.push(`file '${out.replace(/\\/g, '/')}'`);
		}
		await writeFile(join(dir, 'a.txt'), parts.join('\n'));
		await ffmpeg(['-f', 'concat', '-safe', '0', '-i', join(dir, 'a.txt'), '-c', 'copy', join(dir, 'all.wav')]);
		return join(dir, 'all.wav');
	}

	private async render(job: Row, ctx: JobContext, preview: boolean) {
		const f = await this.current(job.idea_id);
		if (f.video.id !== job.ref_id) return; // The text or sound changed while this waited: this picture is no longer wanted.
		if (!f.scriptApproval) fail('script_not_approved', 'النص اتغير وبقى محتاج موافقة، فالتركيب وقف.');
		const { timeline, look, demo } = await this.plan(f);
		if (timeline.seconds > 180) fail('too_long', 'الفيديو أطول من 3 دقايق. قصّر النص.', 422);
		if (!preview) await this.store.update('cs_videos', { id: f.video.id }, { status: 'rendering' });
		const out = this.files.fresh('videos', 'mp4'), cover = this.files.fresh('videos', 'jpg');
		try {
			const { durationMs } = await withTemp(async dir => this.renderer.render({ width: preview ? 540 : 1080, height: preview ? 960 : 1920, scenes: timeline.scenes, look, audio: await this.mix(timeline, dir), out: out.full, cover: cover.full, coverMs: f.video.cover_ms, onProgress: ctx.progress, cancelled: ctx.cancelled }));
			if (preview) { await this.files.discard(cover.name); await this.files.discard(f.video.preview); await this.store.update('cs_videos', { id: f.video.id }, { preview: out.name }); return; }
			const saved = await this.store.update('cs_videos', { id: f.video.id, status: 'rendering' }, { status: 'ready', file: out.name, cover: cover.name, file_hash: await this.files.hash(out.name), duration_ms: durationMs, size_bytes: this.files.size(out.name), demo });
			if (!saved) return;
			await this.files.discard(f.video.file); await this.files.discard(f.video.cover);
			await this.notify.send('approval', `🎬 فيديو مستني موافقتك: ${f.idea.title}`, f.idea.id, `video:${saved.id}:${saved.file_hash}`);
		} catch (error) {
			await this.files.discard(out.name); await this.files.discard(cover.name);
			if (!preview) await this.store.update('cs_videos', { id: f.video.id, status: 'rendering' }, { status: 'draft' });
			throw error;
		}
	}

	/** Fills empty scenes with a clip that has been used least. */
	private async auto(job: Row, ctx: JobContext) {
		const f = await this.current(job.idea_id);
		if (f.video.id !== job.ref_id) return;
		const scenes = (f.video.scenes as SceneChoice[]).map(s => ({ ...s }));
		const taken = new Set(scenes.map(s => s.mediaId).filter(Boolean));
		for (const [i, s] of scenes.entries()) {
			if (await ctx.cancelled()) return;
			const query = f.content!.scenes.find(x => x.id === s.sceneId)?.query || 'olive tree';
			if (s.mediaId) continue;
			let r = await this.media.search({ query, kind: 'video' });
			if (!r.hits.length) r = await this.media.search({ query: 'olive tree', kind: 'video' });
			const hit = r.hits.map((h, k) => ({ h, k })).filter(({ h }) => !(h.mediaId && taken.has(h.mediaId))).sort((a, b) => a.h.uses - b.h.uses || (r.demo ? ((a.k + i) % 6) - ((b.k + i) % 6) : a.k - b.k))[0]?.h;
			if (!hit) continue;
			const m = await this.media.take(SYSTEM, { provider: hit.provider, externalId: hit.externalId, kind: hit.kind });
			s.mediaId = m.id; taken.add(m.id);
			await ctx.progress(Math.round(((i + 1) / scenes.length) * 100), `لقطة ${i + 1} من ${scenes.length}`);
		}
		await this.store.update('cs_videos', { id: f.video.id }, { scenes, status: 'draft', preview: null });
		await this.flow.revoke(SYSTEM, f.idea.id, ['video'], 'اللقطات اتغيرت');
	}

	async approve(actor: Actor, ideaId: string, body: unknown) {
		const { videoId } = parse(z.object({ videoId: z.string().uuid() }), body);
		const f = await this.current(ideaId);
		if ((!f.sources.length && !f.idea.own) || !f.sources.every(sourceOk)) fail('needs_source', 'في مصدر لسه ماتراجعش.', 422);
		if (!f.scriptApproval) fail('script_not_approved', 'لازم توافق على النص قبل الفيديو.');
		if (f.video.id !== videoId) fail('stale', 'الفيديو اتغير بعد ما فتحته. حدّث الصفحة وشوف آخر نسخة.');
		if (f.video.status !== 'ready' || !this.files.exists(f.video.file)) fail('not_ready', 'الفيديو النهائي لسه ماخلصش تركيب. المعاينة السريعة ماينفعش تتوافق عليها.');
		if ((await this.files.hash(f.video.file)) !== f.video.file_hash) fail('file_changed', 'ملف الفيديو على السيرفر اتغير. ركّبه تاني.');
		if (!f.videoApproval) {
			await this.flow.revoke(actor, ideaId, ['video'], 'موافقة أحدث');
			await this.store.insert('cs_approvals', { idea_id: ideaId, kind: 'video', video_id: f.video.id, version_id: f.version!.id, content_hash: f.video.file_hash, created_by: actor.name });
			await this.store.audit(actor, 'video.approved', ideaId, { demo: f.video.demo });
		}
		return { stage: await this.flow.settle(ideaId) };
	}

	async file(ideaId: string, kind: 'file' | 'preview' | 'cover') {
		const { video } = await this.current(ideaId);
		return this.files.exists(video[kind]) ? this.files.path(video[kind]) : fail('not_found', 'الملف ده لسه ماتعملش.', 404);
	}

	/** The same approved text as one picture, carousel slides, or a Facebook post. */
	async slides(ideaId: string, single = false) {
		const f = await this.flow.facts(ideaId);
		if (!f.content) return fail('no_script', 'اكتب النص الأول.');
		const c = f.content;
		const label = f.sources.map(sourceLabel).join(' | ');
		const body = c.scenes.filter(s => s.role !== 'hook');
		const all = [{ title: c.hooks[c.hook], foot: single ? label : 'اسحب للي بعدها' } as any, ...body.map(s => { const src = f.sources.find(x => x.id === s.sourceId); return s.role === 'ayah' ? { ayah: { body: src?.body || '', label: src?.title || '' } } : { title: s.role === 'hadith' ? '' : s.show, body: s.say, foot: s.role === 'hadith' && src ? sourceLabel(src) : '' }; }), { title: 'المصدر', body: label }];
		const first = body.find(s => s.role === 'ayah') || body.find(s => s.role === 'body');
		const src = f.sources.find(x => x.id === first?.sourceId);
		const list = single ? [{ title: c.hooks[c.hook], ...(first?.role === 'ayah' ? { ayah: { body: src?.body, label: src?.title } } : { body: first?.say }), foot: label }] : all.slice(0, 10);
		const text = [c.hooks[c.hook], ...body.map(s => { const x = f.sources.find(y => y.id === s.sourceId); return s.role === 'ayah' ? `﴿${x?.body}﴾\n[${x?.title}]` : s.say; }), `المصدر: ${label}`, c.hashtags.join(' ')].filter(Boolean).join('\n\n');
		return { list, text, approved: Boolean(f.scriptApproval), demo: Boolean(f.version?.demo) };
	}
	async slide(ideaId: string, index: number, single: boolean) {
		const s = await this.slides(ideaId, single);
		if (!s.list[index]) fail('not_found', 'الشريحة دي مش موجودة.', 404);
		const brand = await this.settings.get('brand');
		return this.renderer.slide({ ...s.list[index], index, total: s.list.length } as any, { template: 'story', variant: 0, colors: brand.colors, font: brand.font, brand: brand.name, logo: null, watermark: s.demo ? 'تجريبي' : s.approved ? null : 'مسودة' });
	}
}
