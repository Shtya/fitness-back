import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { Actor, CsStore, Row, SYSTEM } from './cs.store';
import { fail } from './cs.errors';
import { FlowService } from './flow.service';
import { NotifyService } from './notify.service';
import { SettingsService } from './settings.service';

export type JobContext = { progress: (percent: number, message?: string) => Promise<void>; cancelled: () => Promise<boolean> };
type Handler = { label: string; run: (job: Row, ctx: JobContext) => Promise<void>; /** Keeps working during an emergency stop. */ always?: boolean };
type Watcher = { start: (job: Row) => Promise<void>; done: (job: Row) => Promise<void>; failed: (job: Row, reason: string) => Promise<void> };
const STALE = `interval '3 minutes'`;

/** Background queue kept in Postgres: survives restarts, and no request waits for a long task. */
@Injectable()
export class JobsService implements OnApplicationBootstrap, OnApplicationShutdown {
	private readonly logger = new Logger('ContentStudioJobs');
	private readonly handlers = new Map<string, Handler>();
	private watcher: Watcher | null = null;
	private timer: NodeJS.Timeout | null = null;
	private busy = false;
	private closing = false;

	constructor(private readonly store: CsStore, private readonly settings: SettingsService, private readonly flow: FlowService, private readonly notify: NotifyService) {}

	register(kind: string, handler: Handler) { this.handlers.set(kind, handler); }
	watch(watcher: Watcher) { this.watcher = watcher; }
	/** Notes about a job never decide whether the job itself worked. */
	private async tell(work?: Promise<void>) { await work?.catch(error => this.logger.warn(`Note: ${error?.message}`)); }
	enabled() { const own = this.settings.env('CONTENT_STUDIO_WORKER'); return own ? own === 'true' : this.settings.env('BACKGROUND_JOBS_ENABLED').toLowerCase() !== 'false'; }
	onApplicationBootstrap() { if (this.enabled()) { this.timer = setInterval(() => void this.tick(), 2500); this.timer.unref?.(); } }
	onApplicationShutdown() { this.closing = true; if (this.timer) clearInterval(this.timer); }

	/** One live job per kind and subject; a second click returns the job already waiting. */
	async add(actor: Actor, kind: string, input: { ideaId?: string | null; refId?: string | null; payload?: any; maxAttempts?: number }) {
		if (!this.handlers.get(kind)?.always) await this.settings.assertRunning();
		const job = await this.store.insertOnce('cs_jobs', { kind, idea_id: input.ideaId || null, ref_id: input.refId || null, payload: input.payload || {}, max_attempts: input.maxAttempts || 3, created_by: actor.name });
		if (input.ideaId) await this.flow.clearFailure(input.ideaId);
		setTimeout(() => this.enabled() && void this.tick(), 50).unref?.();
		return job || this.store.sql(`SELECT * FROM cs_jobs WHERE kind = $1 AND ref_id = $2 AND status IN ('queued','running') LIMIT 1`, [kind, input.refId]).then(r => r[0]);
	}

	async cancel(actor: Actor, id: string) {
		const row = await this.store.sql(`UPDATE cs_jobs SET status = 'cancelled', message = 'اتوقفت بإيدك', updated_at = now() WHERE id = $1 AND status IN ('queued','running') AND kind <> 'publish' RETURNING *`, [id]);
		if (!row.length) fail('not_running', 'المهمة دي خلصت أو ماينفعش تتوقف دلوقتي.');
		if (row[0].kind === 'render') await this.store.update('cs_videos', { id: row[0].ref_id, status: ['queued', 'rendering'] }, { status: 'draft' });
		if (row[0].idea_id) await this.flow.settle(row[0].idea_id);
		await this.store.audit(actor, 'job.cancel', id, { kind: row[0].kind });
		return row[0];
	}

	async retry(actor: Actor, ideaId: string) {
		const idea = await this.store.get('cs_ideas', ideaId);
		if (!idea.failure) fail('no_failure', 'مفيش حاجة فاشلة هنا.');
		const job = idea.failure.jobId ? await this.store.one('cs_jobs', { id: idea.failure.jobId }) : null;
		await this.flow.clearFailure(ideaId);
		if (job) {
			if (job.kind === 'publish') await this.store.sql(`UPDATE cs_posts SET status = 'planned', error = NULL, updated_at = now() WHERE id = $1 AND status = 'failed'`, [job.ref_id]);
			await this.add(actor, job.kind, { ideaId, refId: job.ref_id, payload: job.payload, maxAttempts: job.max_attempts });
		}
		await this.store.audit(actor, 'job.retry', ideaId, { kind: job?.kind });
		return { stage: await this.flow.settle(ideaId) };
	}

	private async claim(): Promise<Row | null> {
		const stopped = await this.settings.emergency();
		const kinds = [...this.handlers].filter(([, h]) => !stopped || h.always).map(([k]) => k);
		// A worker that died mid-way leaves a stale heartbeat. An interrupted publish is resolved by its own handler, never blindly repeated.
		await this.store.sql(`UPDATE cs_jobs SET status = 'queued', message = 'اتوقفت في النص وهتكمل', updated_at = now() WHERE status = 'running' AND heartbeat_at < now() - ${STALE} AND attempts < max_attempts`);
		// A task that keeps taking the server down with it is not tried forever.
		for (const dead of await this.store.sql(`UPDATE cs_jobs SET status = 'failed', error = 'السيرفر وقف أكتر من مرة وهو بينفذها.', updated_at = now() WHERE status = 'running' AND heartbeat_at < now() - ${STALE} RETURNING *`)) {
			if (dead.kind === 'render') await this.store.update('cs_videos', { id: dead.ref_id, status: ['queued', 'rendering'] }, { status: 'draft' });
			if (dead.kind === 'publish') await this.store.update('cs_posts', { id: dead.ref_id, status: 'sending' }, { status: 'unknown', error: 'السيرفر وقف وقت الإرسال. شوف حسابك: البوست نزل ولا لأ؟' });
			if (dead.idea_id) await this.flow.failIdea(dead.idea_id, { step: this.handlers.get(dead.kind)?.label || dead.kind, reason: dead.error, jobId: dead.id });
		}
		return (await this.store.sql(
			`UPDATE cs_jobs SET status = 'running', attempts = attempts + 1, heartbeat_at = now(), error = NULL, updated_at = now()
			 WHERE id = (SELECT id FROM cs_jobs WHERE status = 'queued' AND run_after <= now() AND kind IN (SELECT jsonb_array_elements_text($1::jsonb)) ORDER BY run_after FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING *`, [kinds],
		))[0] || null;
	}

	async tick() {
		if (this.busy || this.closing) return;
		this.busy = true;
		try {
			for (let job = await this.claim(); job && !this.closing; job = await this.claim()) await this.run(job);
		} catch (error: any) { this.logger.error(`Queue: ${error?.message}`); } finally { this.busy = false; }
	}

	private async run(job: Row) {
		const handler = this.handlers.get(job.kind)!;
		const beat = setInterval(() => void this.store.sql(`UPDATE cs_jobs SET heartbeat_at = now() WHERE id = $1 AND status = 'running'`, [job.id]).catch(() => undefined), 30_000);
		let last = 0, at = 0, stopped = false;
		const ctx: JobContext = {
			progress: async (percent, message) => { if (percent <= last && !message) return; if (Date.now() - at < 700 && percent < 100) return; last = percent; at = Date.now(); await this.store.sql(`UPDATE cs_jobs SET progress = $2, message = COALESCE($3, message), heartbeat_at = now() WHERE id = $1 AND status = 'running'`, [job.id, Math.min(99, percent), message || null]); },
			cancelled: async () => stopped ||= (!handler.always && (await this.settings.emergency())) || (await this.store.one('cs_jobs', { id: job.id }))?.status !== 'running',
		};
		try {
			await this.tell(this.watcher?.start(job));
			await handler.run(job, ctx);
			if (stopped) throw new Error('stopped');
			if (await this.store.update('cs_jobs', { id: job.id, status: 'running' }, { status: 'done', progress: 100, message: 'خلصت' })) await this.tell(this.watcher?.done(job));
		} catch (error: any) {
			const paused = error?.getResponse?.()?.code === 'emergency' || (stopped && (await this.settings.emergency()));
			const reason = error?.getResponse?.()?.message || (error?.service || /[\u0600-\u06FF]/.test(error?.message) ? error.message : '') || 'حصل خطأ غير متوقع.';
			if (!error?.getResponse && !error?.service) this.logger.error(`${job.kind} ${job.id}: ${error?.stack || error?.message}`);
			else this.logger.warn(`${job.kind} ${job.id}: ${reason} ${error?.log ? String(error.log).slice(-300) : ''}`);
			if (paused) await this.store.sql(`UPDATE cs_jobs SET status = 'queued', attempts = attempts - 1, message = 'مستنية بعد إيقاف الطوارئ', updated_at = now() WHERE id = $1 AND status = 'running'`, [job.id]);
			else if (stopped) { /* cancelled by hand: the row already says so */ }
			else if (error?.retry && !error?.uncertain && job.attempts < job.max_attempts) await this.store.sql(`UPDATE cs_jobs SET status = 'queued', run_after = now() + ($2 || ' seconds')::interval, message = $3, error = $4, updated_at = now() WHERE id = $1 AND status = 'running'`, [job.id, String(20 * job.attempts), `هنجرب تاني (${job.attempts} من ${job.max_attempts})`, reason]);
			else {
				await this.store.sql(`UPDATE cs_jobs SET status = 'failed', error = $2, message = 'فشلت', updated_at = now() WHERE id = $1`, [job.id, reason]);
				if (job.idea_id) {
					await this.flow.failIdea(job.idea_id, { step: handler.label, reason, jobId: job.id });
					await this.tell(this.watcher?.failed(job, reason));
					const idea = await this.store.one('cs_ideas', { id: job.idea_id });
					await this.notify.send('failed', `⚠️ ${handler.label} فشل: ${idea?.title}\nالسبب: ${reason}`, job.idea_id, `failed:${job.id}`);
				}
			}
		} finally {
			clearInterval(beat);
			if (job.idea_id) await this.flow.settle(job.idea_id).catch(() => undefined);
		}
	}

	/** Runs everything waiting and returns when the queue is empty. Used by tests and by the demo. */
	async drain() { for (let i = 0; i < 50; i++) { await this.tick(); const [r] = await this.store.sql(`SELECT COUNT(*)::int AS n FROM cs_jobs WHERE status = 'queued' AND run_after <= now()`); if (!r.n) return; } }
	active(ideaId?: string) { return this.store.sql(`SELECT id, kind, idea_id, ref_id, status, progress, message, error, attempts, created_at, updated_at FROM cs_jobs WHERE ${ideaId ? 'idea_id = $1 AND' : ''} (status IN ('queued','running') OR updated_at > now() - interval '10 minutes') ORDER BY created_at DESC LIMIT 30`, ideaId ? [ideaId] : []); }
	async system(kind: string, input: Parameters<JobsService['add']>[2]) { return this.add(SYSTEM, kind, input); }
}
