import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Actor, CsStore, Row, SYSTEM } from './cs.store';
import { fail } from './cs.errors';
import { Facts, FlowService } from './flow.service';
import { JobsService } from './jobs.service';
import { NotifyService } from './notify.service';
import { MediaProviders } from './providers/media.provider';
import { ElevenLabsProvider } from './providers/voice.provider';
import { wordCount } from './cs.arabic';
import { sourceGaps, sourceOk, spokenText } from './script.logic';
import { ScriptsService } from './scripts.service';
import { SettingsService } from './settings.service';
import { SourcesService } from './sources.service';
import { VideoService } from './video.service';
import { VoiceService } from './voice.service';

/** Which agent on the page does each kind of job. */
const AGENT: Record<string, string> = { write: 'script', voice: 'voice', automedia: 'video', render: 'video', publish: 'publish' };

/**
 * Carries one idea from step to step: research, text, voice, video. It stops in two places only,
 * the owner's approval of the text and of the video, and it never gives either one itself.
 */
@Injectable()
export class PipelineService implements OnModuleInit {
	private readonly logger = new Logger('ContentStudioFlow');
	constructor(private readonly store: CsStore, private readonly flow: FlowService, private readonly jobs: JobsService, private readonly settings: SettingsService, private readonly scripts: ScriptsService, private readonly sources: SourcesService, private readonly voice: VoiceService, private readonly voices: ElevenLabsProvider, private readonly video: VideoService, private readonly media: MediaProviders, private readonly notify: NotifyService) {}

	onModuleInit() {
		this.jobs.register('write', { label: 'كتابة النص', run: job => this.write(job) });
		this.jobs.watch({ start: job => this.sent(job), done: async job => { await this.got(job); await this.next(job.idea_id); }, failed: (job, reason) => this.store.agent(job.idea_id, job.kind === 'research' ? 'research' : AGENT[job.kind], 'failed', '', reason) });
	}

	private async write(job: Row) {
		const r = await this.scripts.generate(SYSTEM, job.idea_id, { action: 'write' });
		if (!r.enough) fail('not_enough', (r as any).message, 422);
		await this.scripts.aiReview(SYSTEM, job.idea_id);
		const { idea, version } = await this.flow.facts(job.idea_id);
		await this.notify.send('approval', `📝 نص مستني موافقتك: ${idea.title}`, idea.id, `script:${version!.id}`);
	}

	/* ---------- What each agent was given and what came back ---------- */
	private service(kind: string) {
		if (kind === 'write') return this.scripts.writer();
		if (kind === 'voice') return this.voices.health().label;
		if (kind === 'automedia') return this.media.all().filter(m => m.health().live).map(m => m.health().label.split(' ')[0]).join(' + ') || 'لقطات تجريبية';
		return kind === 'publish' ? 'النشر' : 'السيرفر بتاعك';
	}
	private async sent(job: Row) {
		if (!job.idea_id || !AGENT[job.kind] || job.attempts > 1) return;
		const f = await this.flow.facts(job.idea_id);
		const post = job.kind === 'publish' ? f.posts.find(p => p.id === job.ref_id) : null;
		const body: Record<string, () => string> = {
			write: () => `الفكرة: ${f.idea.title}\nالمصادر: ${f.sources.map(s => s.title).join('، ')}`,
			voice: () => (f.content?.scenes || []).filter(s => s.role !== 'ayah' && s.say).map(s => s.say).join('\n'),
			automedia: () => (f.content?.scenes || []).map(s => s.query).filter(Boolean).join('\n'),
			render: () => `${f.content?.scenes.length || 0} مشاهد مع الصوت والكتابة`,
			publish: () => `${post?.platform || ''}\n${post?.caption || ''}`,
		};
		await this.store.agent(f.idea.id, AGENT[job.kind], 'sent', this.service(job.kind), body[job.kind]());
	}
	private async got(job: Row) {
		if (!job.idea_id || !AGENT[job.kind]) return;
		const f = await this.flow.facts(job.idea_id);
		const post = job.kind === 'publish' ? f.posts.find(p => p.id === job.ref_id) : null;
		const body: Record<string, () => string> = {
			write: () => `نص من ${wordCount(f.content ? spokenText(f.content) : '')} كلمة، ومعاه وصف لكل منصة`,
			voice: () => `ملف صوت ${Math.round((f.audio?.duration_ms || 0) / 1000)} ثانية${f.audio?.demo ? ' (تجريبي)' : ''}`,
			automedia: () => `${(f.video?.scenes || []).filter((s: any) => s.mediaId).length} لقطات من ${f.video?.scenes?.length || 0}`,
			render: () => `فيديو ${Math.round((f.video?.duration_ms || 0) / 1000)} ثانية${f.video?.demo ? ' (تجريبي)' : ''}`,
			publish: () => (post?.demo ? 'نشر تجريبي، مفيش حاجة نزلت فعلًا' : post?.status === 'published' ? 'نزل' : post?.status === 'remote' ? 'Buffer استلمه، وهينزل في ميعاده' : 'مستني تأكيد'),
		};
		await this.store.agent(f.idea.id, AGENT[job.kind], 'got', this.service(job.kind), body[job.kind]());
	}
	async log(ideaId: string) { return (await this.store.find('cs_agent_log', { idea_id: ideaId }, 'created_at DESC', 200)).reverse(); }

	/* ---------- Moving on ---------- */
	/** Starts, or carries on after a stop. */
	async run(actor: Actor, ideaId: string) {
		await this.settings.assertRunning();
		const { idea } = await this.flow.facts(ideaId);
		if (idea.archived_at) fail('archived', 'الفكرة مؤرشفة. رجّعها الأول.');
		await this.scripts.assertOpen(ideaId);
		await this.store.update('cs_ideas', { id: ideaId }, { auto: true });
		await this.flow.clearFailure(ideaId);
		await this.store.audit(actor, 'flow.run', ideaId);
		await this.advance(ideaId);
		return { stage: await this.flow.settle(ideaId) };
	}

	/** One tap for the first stop: the sources that were on the screen, and the text written from them. */
	async approve(actor: Actor, ideaId: string, body: any) {
		await this.settings.assertRunning();
		const f = await this.flow.facts(ideaId);
		if (!f.version || f.version.id !== body?.versionId) fail('stale', 'النص اتغير بعد ما فتحته. حدّث الصفحة واقرا آخر نسخة.');
		const seen: unknown[] = Array.isArray(body?.sourceIds) ? body.sourceIds : [];
		if (f.sources.some(s => !sourceOk(s) && !seen.includes(s.id))) fail('stale', 'في مصدر اتضاف بعد ما فتحت الصفحة. حدّثها وراجعه.');
		for (const s of f.sources) if (!sourceOk(s)) await this.sources.review(actor, s.id, { reviewed: true });
		await this.scripts.approve(actor, ideaId, { versionId: body.versionId, acknowledge: body.acknowledge });
		return this.run(actor, ideaId);
	}

	/** After a job or an upload. A problem here is shown on the idea, never lost. */
	async next(ideaId: string | null) {
		if (!ideaId) return;
		try { await this.advance(ideaId); } catch (error: any) {
			const answer = error?.getResponse?.();
			if (answer?.code === 'emergency') return;
			if (!answer) this.logger.error(`${ideaId}: ${error?.stack || error?.message}`);
			await this.flow.failIdea(ideaId, { step: 'الخطوة اللي بعدها', reason: answer?.message || 'حصل خطأ غير متوقع. دوس "كمّل".' });
		}
	}

	private advance(ideaId: string) {
		// Two finishing at once must not start the same step twice.
		return this.store.locked(`flow:${ideaId}`, async () => {
			const f = await this.flow.facts(ideaId);
			if (!f.idea.auto || f.idea.archived_at || f.idea.failure || f.posts.some(p => !['cancelled', 'failed'].includes(p.status))) return;
			if (await this.store.one('cs_jobs', { idea_id: ideaId, status: ['queued', 'running'], kind: ['research', 'write', 'voice', 'automedia', 'render'] })) return;
			await this.step(f);
		});
	}

	private async step(f: Facts): Promise<void> {
		const id = f.idea.id;
		if (!f.version) {
			const gap = f.sources.find(s => sourceGaps(s).length);
			if (gap) fail('source_incomplete', `المصدر "${gap.title}" ناقصه: ${sourceGaps(gap).join('، ')}.`);
			// A verse alone does not explain itself, so its idea is looked up once too.
			const known = f.sources.some(s => s.kind !== 'ayah') || (f.sources.length > 0 && (await this.store.one('cs_jobs', { idea_id: id, kind: 'research', status: 'done' })));
			return void (await this.jobs.system(known ? 'write' : 'research', { ideaId: id, refId: id }));
		}
		if (!f.scriptApproval || f.videoApproval) return;
		if (!f.audio) {
			const from = (await this.settings.get('flow')).voice;
			if (from === 'mine') return;
			if (from === 'none') { await this.voice.silent(SYSTEM, id); return this.step(await this.flow.facts(id)); }
			return void (await this.voice.generate(SYSTEM, id, await this.voice.choice()));
		}
		if (f.audio.status !== 'ready') return void (await this.jobs.system('voice', { ideaId: id, refId: f.audio.id }));
		const video = f.video || (await this.video.open(SYSTEM, id));
		if (video.status === 'ready') return;
		const searched = await this.store.one('cs_jobs', { ref_id: video.id, kind: 'automedia', status: 'done' });
		await this.video.start(SYSTEM, id, !searched && video.scenes.some((s: any) => !s.mediaId) ? 'automedia' : 'render');
	}
}
