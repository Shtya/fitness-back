import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { Actor, CsStore, Row } from './cs.store';
import { fail, maybe, parse, text } from './cs.errors';
import { FilesService } from './files.service';
import { FlowService } from './flow.service';
import { IdeasService } from './ideas.service';
import { ffmpeg } from './providers/ffmpeg';
import { audioHash, normalize, ownScenes, visualHash } from './script.logic';
import { ScriptsService } from './scripts.service';

const caption = z.string().trim().max(2200).nullish().transform(v => v || '');

/** Content the owner brings: a text written by them, or a finished video. No AI is called for either. */
@Injectable()
export class OwnService {
	constructor(private readonly store: CsStore, private readonly ideas: IdeasService, private readonly scripts: ScriptsService, private readonly flow: FlowService, private readonly files: FilesService) {}

	private async idea(actor: Actor, title: string, own: 'text' | 'video') {
		const idea = await this.ideas.insert(actor, { title, own, auto: true, origin: 'own' });
		await this.store.audit(actor, 'idea.own', idea.id, { own });
		return idea;
	}

	/** The words stay exactly as written; they are only cut into scenes. */
	async text(actor: Actor, body: unknown) {
		const f = parse(z.object({ title: maybe(200), text: text(6000), caption, footage: maybe(200) }), body);
		const { hook, scenes } = ownScenes(f.text, (f.footage || '').split(/[,،\n]/).map(x => x.trim()).filter(Boolean));
		const idea = await this.idea(actor, f.title || hook.slice(0, 200), 'text');
		const about = f.caption || hook;
		await this.scripts.own(actor, idea.id, normalize({ hooks: [hook], hook: 0, scenes, captions: { tiktok: about, facebook: about, instagram: about }, hashtags: [] }, []));
		return { id: idea.id, stage: await this.flow.settle(idea.id) };
	}

	/** A finished video goes straight to the last look and the owner's approval. */
	async video(actor: Actor, file: { path: string; originalname: string }, body: any) {
		const f = parse(z.object({ title: text(200), caption, ai: z.enum(['true', 'false']).default('false') }), body);
		const info = await this.files.inspect(file.path, file.originalname, ['video']);
		if (info.ext === 'webm') fail('bad_file', 'المنصات بتقبل mp4 أو mov بس. حوّل الفيديو وارفعه تاني.', 400);
		if (info.durationMs! < 3000) fail('too_short', 'الفيديو أقصر من 3 ثواني، والمنصات بترفضه.', 400);
		if (info.durationMs! > 600_000) fail('too_long', 'الفيديو أطول من 10 دقايق. قصّه وارفعه تاني.', 400);
		const idea = await this.idea(actor, f.title, 'video');
		const content = normalize({ hooks: [f.title.slice(0, 240)], hook: 0, scenes: [{ role: 'hook', say: '', show: '', query: '' }], captions: { tiktok: f.caption, facebook: f.caption, instagram: f.caption }, hashtags: [] }, []);
		await this.scripts.own(actor, idea.id, content);
		await this.keep(actor, idea, content, file.path, info, f.ai === 'true');
		return { id: idea.id, stage: await this.flow.settle(idea.id) };
	}

	private async keep(actor: Actor, idea: Row, content: any, path: string, info: { ext: string; durationMs: number | null; width?: number | null; height?: number | null }, ai: boolean) {
		const name = await this.files.adopt('videos', info.ext, path);
		const cover = this.files.fresh('videos', 'jpg');
		await ffmpeg(['-ss', '0.8', '-i', this.files.path(name), '-frames:v', '1', '-vf', 'scale=720:-2', cover.full], { allowFail: true, timeoutMs: 30_000 });
		const audio = await this.store.insert('cs_audio', { idea_id: idea.id, spoken_hash: audioHash(content), mode: 'upload', voice: { ai }, segments: [], status: 'ready', duration_ms: info.durationMs, created_by: actor.name });
		await this.store.insert('cs_videos', { idea_id: idea.id, audio_id: audio.id, visual_hash: visualHash(content, []), template: 'story', scenes: [], status: 'ready', file: name, file_hash: await this.files.hash(name), cover: this.files.exists(cover.name) ? cover.name : null, cover_ms: 800, duration_ms: info.durationMs, size_bytes: this.files.size(name), created_by: actor.name });
	}

	/** Swaps the file. The old approval belonged to the old video. */
	async replace(actor: Actor, id: string, file: { path: string; originalname: string }, body: any) {
		const f = await this.flow.facts(id);
		if (f.idea.own !== 'video') fail('not_own', 'الفيديو ده متركّب هنا. عدّله من "عدّل الفيديو".');
		await this.scripts.assertOpen(id);
		const info = await this.files.inspect(file.path, file.originalname, ['video']);
		if (info.ext === 'webm') fail('bad_file', 'المنصات بتقبل mp4 أو mov بس. حوّل الفيديو وارفعه تاني.', 400);
		if (info.durationMs! < 3000 || info.durationMs! > 600_000) fail('bad_length', 'مدة الفيديو لازم تبقى من 3 ثواني لـ10 دقايق.', 400);
		await this.flow.revoke(actor, id, ['video'], 'الفيديو اتبدل');
		await this.keep(actor, f.idea, f.content, file.path, info, body?.ai === undefined ? Boolean(f.audio?.voice?.ai) : body.ai === 'true');
		await this.store.audit(actor, 'video.replace', id);
		return { stage: await this.flow.settle(id) };
	}
}
