import { Injectable, OnModuleInit } from '@nestjs/common';
import { createHash } from 'crypto';
import { z } from 'zod';
import { Actor, CsStore, Row } from './cs.store';
import { fail, maybe, parse, text } from './cs.errors';
import { FilesService } from './files.service';
import { Facts, FlowService } from './flow.service';
import { JobContext, JobsService } from './jobs.service';
import { ffmpeg, probe } from './providers/ffmpeg';
import { ElevenLabsProvider } from './providers/voice.provider';
import { QuranService } from './quran.service';
import { audioHash } from './script.logic';
import { SettingsService } from './settings.service';
import { align, cutRecording, pronounce, Segment, spread } from './timeline';

const Voice = z.object({ voiceId: z.string().trim().min(1).max(60), voiceName: maybe(120), model: z.string().regex(/^[a-z0-9_.-]{3,60}$/), stability: z.number().min(0).max(1), similarity: z.number().min(0).max(1), style: z.number().min(0).max(1), speed: z.number().min(0.7).max(1.2) });

@Injectable()
export class VoiceService implements OnModuleInit {
	constructor(private readonly store: CsStore, private readonly flow: FlowService, private readonly settings: SettingsService, private readonly files: FilesService, private readonly provider: ElevenLabsProvider, private readonly jobs: JobsService, private readonly quran: QuranService) {}
	onModuleInit() { this.jobs.register('voice', { label: 'توليد الصوت', run: (job, ctx) => this.run(job, ctx) }); }

	dictionary() { return this.store.find('cs_pronunciations', {}, 'word'); }
	async saveWord(actor: Actor, body: unknown) {
		const f = parse(z.object({ word: text(80).refine(w => !/\s/.test(w)), spoken: text(160), note: maybe(300) }), body);
		const row = await this.store.upsert('cs_pronunciations', f, ['word']);
		await this.store.audit(actor, 'pronunciation.save', f.word);
		return row;
	}

	private key(spoken: string, v: Row) { return createHash('sha256').update(JSON.stringify([this.provider.health().live ? 'live' : 'demo', spoken, v.voiceId, v.model, v.stability, v.similarity, v.style, v.speed])).digest('hex'); }
	private spoken(f: Facts) { return (f.content?.scenes || []).filter(s => s.role !== 'ayah' && s.say).map(s => ({ sceneId: s.id, text: s.say })); }

	/** Characters and price before anything is generated; saved sentences are free. */
	async estimate(ideaId: string, body?: unknown) {
		const f = await this.flow.facts(ideaId);
		const saved = await this.settings.get('voice');
		const v = { ...saved, ...(f.audio?.voice || {}), ...((body as any) || {}) };
		const dict = (await this.dictionary()) as any[];
		let chars = 0, fresh = 0;
		for (const s of this.spoken(f)) {
			const { spoken } = pronounce(s.text, dict);
			chars += spoken.length;
			const hit = v.voiceId && (await this.store.one('cs_voice_cache', { hash: this.key(spoken, v) }, 'hash'));
			if (!hit || !this.files.exists(hit.file)) fresh += spoken.length;
		}
		return { chars, freshChars: fresh, usd: this.provider.price(fresh, v.model), live: this.provider.health().live };
	}

	/** The saved voice when it can still be used, otherwise the first one available. */
	async choice() {
		const saved = await this.settings.get('voice');
		const list = await this.provider.voices();
		const v = list.find(x => x.id === saved.voiceId) || list[0] || fail('no_voice', 'مفيش صوت متاح على الحساب. اختار صوت من الإعدادات أو ارفع تسجيل.');
		return { voiceId: v.id, voiceName: v.name };
	}

	private async ready(ideaId: string) {
		const f = await this.flow.facts(ideaId);
		if (!f.scriptApproval || !f.content) fail('script_not_approved', 'الصوت بيتعمل بعد ما توافق على النص.');
		return f;
	}
	/** Any new sound replaces the old picture and its approval. */
	private async fresh(actor: Actor, f: Facts, row: Row) {
		await this.flow.revoke(actor, f.idea.id, ['video'], 'الصوت اتغير');
		return this.store.insert('cs_audio', { idea_id: f.idea.id, spoken_hash: audioHash(f.content!), created_by: actor.name, ...row });
	}

	async generate(actor: Actor, ideaId: string, body: unknown) {
		const f = await this.ready(ideaId);
		const saved = await this.settings.get('voice');
		const v = parse(Voice, { ...saved, ...(body as any) });
		v.model = this.provider.modelFor(v.voiceId, v.model);
		const audio = await this.fresh(actor, f, { mode: 'ai', voice: v, segments: this.spoken(f).map(s => ({ ...s, file: null, durationMs: 0, words: [], status: 'pending' })) });
		await this.settings.raw('voice', { ...saved, ...v });
		await this.jobs.add(actor, 'voice', { ideaId, refId: audio.id });
		await this.store.audit(actor, 'voice.generate', ideaId, { voice: v.voiceName || v.voiceId, model: v.model });
		return { audio, stage: await this.flow.settle(ideaId) };
	}

	/** The rule holds here too, whatever was approved: a verse is never sent to an AI voice. */
	private noVerse(said: string) { if (this.quran.quotes(said).length || /[﴿﴾]/.test(said)) fail('quran_in_voice', 'في نص قرآني جوه الكلام المنطوق، والقرآن مايتقريش بصوت AI. حطه كمشهد آية.', 422); }

	/** One request for the whole text, cut at its pauses. */
	private async reading(audio: Row, segments: Segment[], dict: any[], ctx: JobContext) {
		for (const s of segments) this.noVerse(s.text);
		const said = segments.map(s => pronounce(s.text, dict).spoken).join('\n\n');
		// Asking again for the same text means the last reading was not liked, so it is a new one.
		const takes = await this.store.find('cs_audio', { idea_id: audio.idea_id, spoken_hash: audio.spoken_hash, status: 'ready' });
		const hash = this.key(`${said}|${takes.length}`, audio.voice);
		let hit = await this.store.one('cs_voice_cache', { hash }, 'hash');
		if (!hit || !this.files.exists(hit.file)) {
			await ctx.progress(20, 'بيسجل النص كله مرة واحدة');
			const r = await this.provider.speak({ text: said, voiceId: audio.voice.voiceId, model: audio.voice.model, settings: audio.voice, ideaId: audio.idea_id });
			const file = await this.files.save('voice', r.ext, r.audio);
			hit = await this.store.upsert('cs_voice_cache', { hash, file, duration_ms: (await probe(this.files.path(file))).durationMs, chars: said.length, demo: r.demo }, ['hash']);
		}
		if (await ctx.cancelled()) return;
		const cut = await this.split(this.files.path(hit.file), hit.duration_ms, segments);
		await this.finish(audio.id, cut.segments.map(s => ({ ...s, file: hit!.file, demo: hit!.demo, status: 'ready' })));
	}
	private async split(path: string, durationMs: number, says: { sceneId: string; text: string }[]) {
		const log = await ffmpeg(['-i', path, '-af', 'silencedetect=noise=-34dB:d=0.22', '-f', 'null', '-'], { allowFail: true, timeoutMs: 60_000 });
		const starts = [...log.matchAll(/silence_start: ([\d.]+)/g)].map(m => Number(m[1])), ends = [...log.matchAll(/silence_end: ([\d.]+)/g)].map(m => Number(m[1]));
		return cutRecording(says, durationMs / 1000, starts.map((start, i) => ({ start, end: ends[i] ?? start })));
	}

	private async run(job: Row, ctx: JobContext) {
		const audio = await this.store.get('cs_audio', job.ref_id);
		const segments = audio.segments as Segment[];
		const only: string[] | null = job.payload?.only || null;
		const dict = (await this.dictionary()) as any[];
		if (!only && this.provider.whole(audio.voice.voiceId)) return void (await this.reading(audio, segments, dict, ctx));
		for (const [i, s] of segments.entries()) {
			if (await ctx.cancelled()) return;
			if (s.status === 'ready' && !only?.includes(s.sceneId)) continue;
			this.noVerse(s.text);
			const { spoken, parts } = pronounce(s.text, dict);
			// "Say it again" asks for a different take, so it gets its own saved file.
			const take = only?.includes(s.sceneId) ? `|${job.id}` : '';
			const hash = this.key(spoken + take, audio.voice);
			let hit = await this.store.one('cs_voice_cache', { hash }, 'hash');
			if (!hit || !this.files.exists(hit.file)) {
				const r = await this.provider.speak({ text: spoken, voiceId: audio.voice.voiceId, model: audio.voice.model, settings: audio.voice, ideaId: audio.idea_id });
				const file = await this.files.save('voice', r.ext, r.audio);
				hit = await this.store.upsert('cs_voice_cache', { hash, file, duration_ms: (await probe(this.files.path(file))).durationMs, chars: spoken.length, alignment: r.alignment as any, demo: r.demo }, ['hash']);
			}
			segments[i] = { sceneId: s.sceneId, text: s.text, hash, file: hit.file, durationMs: hit.duration_ms, words: align(s.text, parts, hit.alignment, hit.duration_ms / 1000), demo: hit.demo, status: 'ready' };
			await this.store.update('cs_audio', { id: audio.id }, { segments });
			await ctx.progress(Math.round(((i + 1) / segments.length) * 100), `جملة ${i + 1} من ${segments.length}`);
		}
		await this.finish(audio.id, segments);
	}
	private finish(id: string, segments: Segment[]) { return this.store.update('cs_audio', { id }, { segments, status: 'ready', duration_ms: segments.reduce((n, s) => n + s.durationMs, 0), demo: segments.some(s => s.demo) }); }

	/** A new take for one sentence; the others keep their files. */
	async redo(actor: Actor, ideaId: string, sceneId: string) {
		const f = await this.ready(ideaId);
		if (f.audio?.mode !== 'ai' || f.audio.status !== 'ready') return fail('no_audio', 'اعمل الصوت كله الأول.');
		if (!f.audio.segments.some((s: Segment) => s.sceneId === sceneId)) fail('not_found', 'الجملة دي مش موجودة.', 404);
		await this.settings.assertRunning();
		const audio = await this.fresh(actor, f, { mode: 'ai', voice: f.audio.voice, segments: f.audio.segments, demo: f.audio.demo });
		await this.jobs.add(actor, 'voice', { ideaId, refId: audio.id, payload: { only: [sceneId] } });
		return { audio, stage: await this.flow.settle(ideaId) };
	}

	async silent(actor: Actor, ideaId: string) {
		const f = await this.ready(ideaId);
		// Reading speed on a silent video is slower than speech.
		const segments = this.spoken(f).map((s): Segment => { const sec = Math.max(1.8, s.text.split(/\s+/).length / 2.1); return { ...s, file: null, durationMs: Math.round(sec * 1000), words: spread(s.text, sec), status: 'ready' }; });
		const audio = await this.fresh(actor, f, { mode: 'none', segments, status: 'ready', duration_ms: segments.reduce((n, s) => n + s.durationMs, 0) });
		await this.store.audit(actor, 'voice.none', ideaId);
		return { audio, stage: await this.flow.settle(ideaId) };
	}

	/** A real narrator's recording: the whole text in one file, or one sentence. */
	async upload(actor: Actor, ideaId: string, upload: { path: string; originalname: string }, sceneId?: string, ai = false) {
		const f = await this.ready(ideaId);
		const info = await this.files.inspect(upload.path, upload.originalname, ['audio']);
		if (info.durationMs! > 180_000) fail('too_long', 'التسجيل أطول من 3 دقايق. قصّه وارفعه تاني.', 400);
		const says = this.spoken(f);
		let segments: Segment[], message = '';
		if (sceneId) {
			if (!f.audio?.segments?.length || f.audio.status !== 'ready') fail('no_audio', 'اعمل الصوت كله الأول، وبعدين بدّل جملة منه.');
			if (!says.some(s => s.sceneId === sceneId)) fail('not_found', 'الجملة دي مش موجودة.', 404);
			const file = await this.files.adopt('voice', info.ext, upload.path);
			segments = f.audio!.segments.map((s: Segment) => (s.sceneId === sceneId ? { sceneId, text: s.text, file, durationMs: info.durationMs!, words: spread(s.text, info.durationMs! / 1000), status: 'ready' } : s));
		} else {
			const cut = await this.split(upload.path, info.durationMs!, says);
			const file = await this.files.adopt('voice', info.ext, upload.path);
			segments = cut.segments.map(s => ({ ...s, file, status: 'ready' }));
			message = cut.guessed ? `مالقيناش سكتة واضحة عند ${cut.guessed} جملة، فالتوقيت تقريبي. شوف المعاينة كويس.` : 'اتظبط التوقيت على السكتات اللي في التسجيل.';
		}
		const mixed = sceneId && f.audio!.mode === 'ai';
		const audio = await this.fresh(actor, f, { mode: mixed ? 'ai' : 'upload', voice: mixed ? f.audio!.voice : { ai: ai || Boolean(sceneId && f.audio?.voice?.ai) }, segments, status: 'ready', duration_ms: segments.reduce((n, s) => n + s.durationMs, 0), demo: segments.some(s => s.demo) });
		await this.store.audit(actor, 'voice.upload', ideaId, { sceneId });
		return { audio, message, stage: await this.flow.settle(ideaId) };
	}

	/** A short sample. The provider's own sample is free; without one a short sentence is generated once and kept. */
	async sample(body: unknown) {
		const saved = await this.settings.get('voice');
		const v = parse(Voice, { ...saved, ...(body as any) });
		v.model = this.provider.modelFor(v.voiceId, v.model);
		const line = 'أهلا بيك. دي عينة قصيرة من الصوت عشان تسمعه قبل ما تختاره.';
		const hash = this.key(line, v);
		let hit = await this.store.one('cs_voice_cache', { hash }, 'hash');
		if (!hit || !this.files.exists(hit.file)) {
			const r = await this.provider.speak({ text: line, voiceId: v.voiceId, model: v.model, settings: v });
			const file = await this.files.save('voice', r.ext, r.audio);
			hit = await this.store.upsert('cs_voice_cache', { hash, file, duration_ms: (await probe(this.files.path(file))).durationMs, chars: line.length, demo: r.demo }, ['hash']);
		}
		return this.files.path(hit.file);
	}

	async sound(ideaId: string, sceneId: string) {
		const { audio } = await this.flow.facts(ideaId);
		const s = audio?.segments?.find((x: Segment) => x.sceneId === sceneId);
		if (!s?.file || !this.files.exists(s.file)) return fail('not_found', 'الجملة دي ملهاش صوت محفوظ.', 404);
		return this.files.path(s.file);
	}
}
