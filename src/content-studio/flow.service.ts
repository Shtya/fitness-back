import { Injectable } from '@nestjs/common';
import { Actor, CsStore, Row } from './cs.store';
import { fail } from './cs.errors';
import { audioHash, Content, contentHash, sourceGaps, sourceOk, visualHash } from './script.logic';

export const STAGES: Record<string, string> = {
	idea: 'فكرة', needs_source: 'محتاج مصدر', ready: 'جاهز للكتابة', script_review: 'مراجعة النص', script_approved: 'نص معتمد', voice: 'صوت', video: 'فيديو',
	video_review: 'مراجعة الفيديو', approved: 'معتمد', scheduled: 'مجدول', published: 'منشور', failed: 'فشل', archived: 'مؤرشف',
};
/** The label "made with AI" follows the voice, and what the owner said about a file they brought. */
export const madeByAi = (f: { audio: Row | null }) => f.audio?.mode === 'ai' || Boolean(f.audio?.voice?.ai);
export type Facts = { idea: Row; sources: Row[]; version: Row | null; content: Content | null; scriptApproval: Row | null; videoApproval: Row | null; audio: Row | null; video: Row | null; posts: Row[]; stage: string };

/** The stage is worked out from facts in the database, so no request can jump over an approval. */
@Injectable()
export class FlowService {
	constructor(private readonly store: CsStore) {}

	sources(ideaId: string) {
		return this.store.sql(`SELECT s.* FROM cs_sources s JOIN cs_idea_sources l ON l.source_id = s.id WHERE l.idea_id = $1 ORDER BY l.created_at`, [ideaId]);
	}

	async facts(ideaId: string): Promise<Facts> {
		const idea = await this.store.get('cs_ideas', ideaId);
		const [sources, version, approvals, posts] = await Promise.all([
			this.sources(ideaId),
			idea.version_id ? this.store.one('cs_script_versions', { id: idea.version_id }) : null,
			this.store.find('cs_approvals', { idea_id: ideaId, status: 'active' }),
			this.store.find('cs_posts', { idea_id: ideaId }, 'scheduled_at'),
		]);
		const content = (version?.content as Content) || null;
		const hash = content ? contentHash(content, sources) : '';
		const scriptApproval = approvals.find(a => a.kind === 'script' && a.version_id === version?.id && a.content_hash === hash) || null;
		// A finished video from outside belongs to the idea itself, whatever its caption or sources become.
		let audio: Row | null = null, video: Row | null = null;
		if (idea.own === 'video') {
			video = await this.store.one('cs_videos', { idea_id: ideaId });
			if (video) audio = await this.store.one('cs_audio', { id: video.audio_id });
		} else if (content) {
			audio = await this.store.one('cs_audio', { idea_id: ideaId, spoken_hash: audioHash(content) });
			if (audio) video = await this.store.one('cs_videos', { idea_id: ideaId, audio_id: audio.id, visual_hash: visualHash(content, sources) });
		}
		const videoApproval = video?.status === 'ready' ? approvals.find(a => a.kind === 'video' && a.video_id === video.id && a.content_hash === video.file_hash) || null : null;
		const facts: Facts = { idea, sources, version, content, scriptApproval, videoApproval, audio, video, posts, stage: '' };
		facts.stage = this.stage(facts);
		return facts;
	}

	private stage({ idea, sources, version, scriptApproval, videoApproval, audio, video, posts }: Facts) {
		if (idea.archived_at) return 'archived';
		const live = posts.filter(p => p.status !== 'cancelled');
		if (live.length && live.every(p => p.status === 'published')) return 'published';
		if (idea.failure) return 'failed';
		const sourced = (sources.length > 0 || Boolean(idea.own)) && sources.every(sourceOk);
		if (idea.own === 'video' && version && (!sourced || !scriptApproval || !videoApproval)) return 'video_review';
		if (!version) return sourced ? 'ready' : sources.length || idea.wants_source ? 'needs_source' : 'idea';
		// In the one-page flow the sources are reviewed together with the text.
		if (!sourced) return idea.auto && sources.length && sources.every(s => !sourceGaps(s).length) ? 'script_review' : 'needs_source';
		if (!scriptApproval) return 'script_review';
		if (!audio) return 'script_approved';
		if (audio.status !== 'ready') return 'voice';
		if (!video) return 'voice';
		if (video.status !== 'ready') return 'video';
		if (!videoApproval) return 'video_review';
		return live.length ? 'scheduled' : 'approved';
	}

	async settle(ideaId: string): Promise<string> {
		const { idea, stage } = await this.facts(ideaId);
		if (idea.stage !== stage) await this.store.update('cs_ideas', { id: ideaId }, { stage });
		return stage;
	}

	/** Cancels approvals and pulls back anything not yet published. */
	async revoke(actor: Actor, ideaId: string, kinds: ('script' | 'video')[], reason: string) {
		const gone = await this.store.sql(`UPDATE cs_approvals SET status = 'revoked', revoke_reason = $2, revoked_at = now(), updated_at = now() WHERE idea_id = $1 AND status = 'active' AND kind IN (SELECT jsonb_array_elements_text($3::jsonb)) RETURNING kind`, [ideaId, reason, kinds]);
		// Posts Buffer already holds are taken back there too; the queue does it even during an emergency stop.
		await this.store.sql(`INSERT INTO cs_jobs (kind, idea_id, ref_id, max_attempts, created_by) SELECT 'pullback', idea_id, id, 5, 'النظام' FROM cs_posts WHERE idea_id = $1 AND status = 'remote' ON CONFLICT DO NOTHING`, [ideaId]);
		if (gone.length) await this.store.audit(actor, 'approval.revoked', ideaId, { kinds: gone.map(g => g.kind), reason });
		return gone.length;
	}

	/** The gate in front of every publish, automatic or by hand. */
	async requirePublishable(ideaId: string, videoId?: string): Promise<Facts> {
		const f = await this.facts(ideaId);
		if (f.idea.archived_at) fail('archived', 'الفكرة مؤرشفة. رجّعها الأول.');
		const bad = f.sources.find(s => !sourceOk(s));
		if ((!f.sources.length && !f.idea.own) || bad) fail('needs_source', bad ? `المصدر "${bad.title}" لسه ماتراجعش${sourceGaps(bad).length ? ` (ناقص ${sourceGaps(bad).join('، ')})` : ''}.` : 'مفيش مصدر متراجع مربوط بالفكرة.');
		if (!f.scriptApproval) fail('script_not_approved', 'النص مش معتمد. لازم موافقتك على النص الأول.');
		if (!f.videoApproval) fail('video_not_approved', 'الفيديو النهائي مش معتمد. لازم موافقتك على الفيديو الأول.');
		if (videoId && f.video?.id !== videoId) fail('video_changed', 'الفيديو اتغير بعد الجدولة. راجعه ووافق عليه تاني.');
		return f;
	}

	async failIdea(ideaId: string, failure: { step: string; reason: string; jobId?: string }) {
		await this.store.update('cs_ideas', { id: ideaId }, { failure: { ...failure, at: new Date().toISOString() } });
		return this.settle(ideaId);
	}
	async clearFailure(ideaId: string) {
		await this.store.sql(`UPDATE cs_ideas SET failure = NULL, updated_at = now() WHERE id = $1 AND failure IS NOT NULL`, [ideaId]);
	}
}
