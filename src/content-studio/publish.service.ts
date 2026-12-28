import { Injectable, OnModuleInit } from '@nestjs/common';
import { z } from 'zod';
import { Actor, CsStore, Row, SYSTEM } from './cs.store';
import { fail, httpUrl, parse } from './cs.errors';
import { addDays, cairoDay, cairoLocal, cairoToUtc } from './cs.dates';
import { FilesService } from './files.service';
import { FlowService, madeByAi } from './flow.service';
import { JobsService } from './jobs.service';
import { NotifyService } from './notify.service';
import { MetaProvider } from './providers/meta.provider';
import { BufferProvider } from './providers/publish.provider';
import { ProviderError } from './providers/types';
import { Platform, PLATFORMS } from './script.logic';
import { captionFor } from './scripts.service';
import { SettingsService } from './settings.service';

export const PLATFORM_NAMES: Record<string, string> = { tiktok: 'TikTok', facebook: 'Facebook', instagram: 'Instagram' };
const local = z.string().regex(/^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/);
/** Buffer gets a post shortly before its time, so until then a change needs nothing undone outside. */
const EARLY_MIN = 10, LATE_HOURS = 6;
/** The second video of a day goes out two hours after the first. */
const slot = (time: string, nth: number) => { const [h, m] = time.split(':').map(Number); const at = Math.min(23 * 60 + 50, h * 60 + m + nth * 120); return `${String(Math.floor(at / 60)).padStart(2, '0')}:${String(at % 60).padStart(2, '0')}`; };

@Injectable()
export class PublishService implements OnModuleInit {
	constructor(private readonly store: CsStore, private readonly flow: FlowService, private readonly settings: SettingsService, private readonly files: FilesService, private readonly provider: BufferProvider, private readonly meta: MetaProvider, private readonly jobs: JobsService, private readonly notify: NotifyService) {}
	onModuleInit() {
		this.jobs.register('publish', { label: 'النشر', run: job => this.run(job) });
		this.jobs.register('pullback', { label: 'سحب بوست من Buffer', always: true, run: job => this.pullBack(job) });
	}

	async channels() { return { live: this.provider.health().live, ...(await this.provider.channels()) }; }

	/** Who posts to a platform by itself. Straight to the owner's page when it is connected, otherwise Buffer. */
	private via(platform: string): 'meta' | 'buffer' | null { return this.meta.can(platform) ? 'meta' : this.provider.health().live ? 'buffer' : null; }
	private anyLive() { return PLATFORMS.some(p => this.via(p)); }
	private routes() { return Object.fromEntries(PLATFORMS.map(p => { const via = this.via(p); return [p, { via, account: via === 'meta' ? this.meta.account(p) : null, aiLabel: via === 'meta' || this.provider.aiLabel[p] }]; })); }

	/** Everything the final check needs: links, captions, and what must be done by hand. */
	async prepare(ideaId: string) {
		const f = await this.flow.facts(ideaId);
		const ai = madeByAi(f), routes = this.routes();
		const plan = await this.settings.get('plan');
		const hand = PLATFORMS.filter(p => !routes[p].aiLabel || !routes[p].via).map(p => PLATFORM_NAMES[p]);
		const { times } = plan;
		return {
			posts: f.posts.map(p => ({ ...p, local: cairoLocal(p.scheduled_at) })), live: this.anyLive(), routes, nextFree: await this.nextFree(ideaId), times, today: cairoDay(), refCode: f.idea.ref_code,
			captions: f.content ? Object.fromEntries(PLATFORMS.map(p => [p, captionFor(f.content!, p, f.sources)])) : null,
			ai: { needed: ai, byApi: Object.fromEntries(PLATFORMS.map(p => [p, routes[p].aiLabel])), note: ai ? `فيه صوت معمول بالـAI، فالعلامة مطلوبة.${hand.length ? ` على ${hand.join(' و')} حطها بإيدك من إعدادات البوست.` : ' هتتحط لوحدها.'}` : 'مفيش صوت AI في الفيديو ده.' },
			demo: Boolean(f.video?.demo),
		};
	}

	async schedule(actor: Actor, ideaId: string, body: unknown, queued = false) {
		await this.settings.assertRunning();
		const input = parse(z.object({
			posts: z.array(z.object({ platform: z.enum(PLATFORMS), scheduledAt: local, mode: z.enum(['buffer', 'manual']).default('buffer') })).min(1).max(3),
			checklist: z.object({ source: z.literal(true), pronunciation: z.literal(true), caption: z.literal(true), aiLabel: z.literal(true) }),
		}), body);
		const f = await this.flow.requirePublishable(ideaId);
		if (this.anyLive()) for (const p of input.posts) if (p.mode === 'buffer' && !this.via(p.platform)) fail('no_route', `${PLATFORM_NAMES[p.platform]} مش متوصل، فمش هينزل لوحده. وصّله من المفاتيح أو اختار إنك تنشره بإيدك.`, 422);
		if (this.via('facebook') === 'meta' && f.video!.duration_ms > 90_500 && input.posts.some(p => p.platform === 'facebook' && p.mode === 'buffer')) fail('too_long_reel', 'Facebook بيقبل ريلز لحد 90 ثانية بس من الربط المباشر. قصّر الفيديو أو نزّله على Facebook بإيدك.', 422);
		if (this.anyLive() && f.video!.demo && input.posts.some(p => p.mode === 'buffer')) fail('demo_video', 'الفيديو ده فيه جزء تجريبي، فماينفعش يتنشر بجد. ولّد الصوت واللقطات الحقيقية وركّبه تاني.', 422);
		for (const p of input.posts) if (cairoToUtc(p.scheduledAt).getTime() < Date.now() - 60_000) fail('past', `ميعاد ${PLATFORM_NAMES[p.platform]} فات. اختار ميعاد جاي.`, 400);
		for (const p of input.posts) {
			const old = f.posts.find(x => x.platform === p.platform && x.status !== 'cancelled');
			const row = { video_id: f.video!.id, caption: captionFor(f.content!, p.platform as Platform, f.sources), scheduled_at: cairoToUtc(p.scheduledAt), mode: p.mode, via: this.via(p.platform) || 'buffer', queued, ai_label: madeByAi(f), checklist: input.checklist, status: 'planned', error: null, remote_id: null, remote_asset: null, reminded_at: null };
			if (old && !['planned', 'failed'].includes(old.status)) fail('already', `${PLATFORM_NAMES[p.platform]}: البوست ده ${old.status === 'published' ? 'اتنشر' : 'في طريقه للنشر'}، فماينفعش يتجدول تاني.`);
			if (old) await this.store.update('cs_posts', { id: old.id, status: ['planned', 'failed'] }, row);
			else if (!(await this.store.insertOnce('cs_posts', { idea_id: ideaId, platform: p.platform, created_by: actor.name, ...row }))) fail('already', `${PLATFORM_NAMES[p.platform]} متجدول بالفعل.`);
		}
		await this.flow.clearFailure(ideaId);
		await this.store.audit(actor, 'post.schedule', ideaId, input.posts);
		return { stage: await this.flow.settle(ideaId), ...(await this.prepare(ideaId)) };
	}

	/* ---------- The daily queue ---------- */
	/** The first day with room for one more, following the plan ("one a day" by default). */
	private async nextFree(exceptId?: string) {
		const { perDay, times } = await this.settings.get('plan');
		const room = Math.max(1, Math.round(perDay)), gap = perDay < 1 ? Math.round(1 / perDay) : 1;
		const rows = await this.store.sql(`SELECT DISTINCT idea_id, scheduled_at FROM cs_posts WHERE status <> 'cancelled' AND idea_id IS DISTINCT FROM $1 AND scheduled_at > now() - interval '40 days'`, [exceptId || null]);
		const used = new Map<string, Set<string>>();
		for (const r of rows) { const d = cairoDay(r.scheduled_at); used.set(d, (used.get(d) || new Set()).add(r.idea_id)); }
		// Today counts only while every hour of it is still ahead.
		const soon = cairoLocal(new Date(Date.now() + 10 * 60_000));
		let d = cairoDay();
		if (Object.values(times).some(t => `${d}T${t}` <= soon)) d = addDays(d, 1);
		for (let i = 0; i < 400; i++, d = addDays(d, 1)) {
			let near = false;
			for (let k = 1; k < gap; k++) if (used.has(addDays(d, -k)) || used.has(addDays(d, k))) near = true;
			const n = used.get(d)?.size || 0;
			if (!near && n < room) return { day: d, nth: n, times: Object.fromEntries(PLATFORMS.map(p => [p, slot(times[p], n)])) as Record<Platform, string> };
		}
		return fail('queue_full', 'الدور مليان لأكتر من سنة.');
	}

	/** Approved and ready: it takes the next free day by itself. */
	async enqueue(actor: Actor, ideaId: string, body: unknown) {
		const { platforms, checklist } = parse(z.object({ platforms: z.array(z.enum(PLATFORMS)).min(1).max(3), checklist: z.any() }), body);
		return this.store.locked('queue', async () => {
			const free = await this.nextFree(ideaId);
			return this.schedule(actor, ideaId, { posts: [...new Set(platforms)].map(p => ({ platform: p, scheduledAt: `${free.day}T${free.times[p]}`, mode: this.via(p) ? 'buffer' : 'manual' })), checklist }, true);
		});
	}

	/** What is waiting for its day, and what is finished but has no day yet. */
	async queue() {
		const [posts, ready, plan] = await Promise.all([
			this.store.sql(`SELECT p.*, i.title, i.own FROM cs_posts p JOIN cs_ideas i ON i.id = p.idea_id WHERE i.archived_at IS NULL AND (p.status IN ('planned','sending','remote','unknown','failed') OR (p.status = 'published' AND p.published_at > now() - interval '3 days')) ORDER BY p.scheduled_at LIMIT 600`),
			this.store.sql(`SELECT id, title, stage FROM cs_ideas WHERE archived_at IS NULL AND stage IN ('approved','video_review') ORDER BY updated_at DESC LIMIT 100`),
			this.settings.get('plan'),
		]);
		const items = new Map<string, Row>();
		for (const p of posts) {
			const at = cairoLocal(p.scheduled_at);
			const item: Row = items.get(p.idea_id) || { ideaId: p.idea_id, title: p.title, own: p.own, day: at.slice(0, 10), posts: [] };
			item.posts.push({ id: p.id, platform: p.platform, status: p.status, mode: p.mode, via: p.via, local: at, url: p.url, error: p.error, demo: p.demo, due: p.mode === 'manual' && p.status === 'planned' && p.scheduled_at <= new Date() });
			items.set(p.idea_id, item);
		}
		const list = [...items.values()].map((i): Row => ({ ...i, movable: i.posts.every((p: Row) => p.status === 'planned' && !p.due) }));
		return { today: cairoDay(), perDay: plan.perDay, times: plan.times, live: this.anyLive(), items: list, ready, next: await this.nextFree() };
	}

	/** New order, same days: the first idea takes the first day, and so on. Each post keeps its own hour. */
	async reorder(actor: Actor, body: unknown) {
		const { ideaIds } = parse(z.object({ ideaIds: z.array(z.string().uuid()).min(2).max(200) }), body);
		return this.store.locked('queue', async sql => {
			const rows = await sql(`SELECT * FROM cs_posts WHERE status <> 'cancelled' AND idea_id IN (SELECT jsonb_array_elements_text($1::jsonb)::uuid) ORDER BY scheduled_at`, [ideaIds]);
			const of = (id: string) => rows.filter(r => r.idea_id === id);
			if (new Set(ideaIds).size !== ideaIds.length || ideaIds.some(id => !of(id).length || of(id).some(r => r.status !== 'planned'))) fail('stale', 'الدور اتغير. حدّث الصفحة وجرّب تاني.');
			const days = ideaIds.map(id => cairoDay(of(id)[0].scheduled_at)).sort();
			for (const [n, id] of ideaIds.entries()) {
				const move = Math.round((Date.parse(days[n]) - Date.parse(cairoDay(of(id)[0].scheduled_at))) / 86_400_000);
				if (!move) continue;
				for (const r of of(id)) {
					const was = cairoLocal(r.scheduled_at), at = cairoToUtc(`${addDays(was.slice(0, 10), move)}${was.slice(10)}`);
					if (at.getTime() < Date.now()) fail('past', 'الميعاد ده فات. اختار يوم جاي.', 400);
					await sql(`UPDATE cs_posts SET scheduled_at = $2, reminded_at = NULL, updated_at = now() WHERE id = $1 AND status = 'planned'`, [r.id, at]);
				}
			}
			await this.store.audit(actor, 'queue.order', null, { count: ideaIds.length });
			return { ok: true };
		});
	}

	/** Calendar drag: only the time moves, so the approvals stay. */
	async move(actor: Actor, id: string, body: unknown) {
		const { scheduledAt } = parse(z.object({ scheduledAt: local }), body);
		const at = cairoToUtc(scheduledAt);
		if (at.getTime() < Date.now()) fail('past', 'الميعاد ده فات. اختار ميعاد جاي.', 400);
		await this.store.get('cs_posts', id);
		const row = await this.store.update('cs_posts', { id, status: ['planned'] }, { scheduled_at: at, reminded_at: null });
		if (!row) return fail('already', 'البوست ده اتنشر أو في طريقه للنشر، فميعاده مايتغيرش من هنا.');
		await this.store.audit(actor, 'post.move', row.idea_id, { platform: row.platform, scheduledAt });
		return { ...row, local: scheduledAt };
	}

	async cancel(actor: Actor, id: string) {
		const p = await this.store.get('cs_posts', id);
		if (p.status === 'remote') await this.provider.cancel(p.remote_id);
		const row = await this.store.update('cs_posts', { id, status: ['planned', 'failed', 'remote'] }, { status: 'cancelled' });
		if (!row) return fail('already', 'البوست ده اتنشر أو بيتنشر دلوقتي.');
		await this.flow.clearFailure(p.idea_id);
		await this.store.audit(actor, 'post.cancel', p.idea_id, { platform: p.platform });
		return { stage: await this.flow.settle(p.idea_id) };
	}

	/** "I posted it myself". Both approvals are still required. */
	async published(actor: Actor, id: string, body: unknown) {
		const f = parse(z.object({ url: z.union([httpUrl, z.literal('')]).nullish(), confirmUnknown: z.boolean().optional() }), body);
		const p = await this.store.get('cs_posts', id);
		if (p.status !== 'unknown') await this.flow.requirePublishable(p.idea_id, p.video_id);
		const row = await this.store.update('cs_posts', { id, status: ['planned', 'failed', 'unknown'] }, { status: 'published', published_at: new Date(), url: f.url || null, error: null, mode: p.status === 'unknown' ? p.mode : 'manual', demo: false });
		if (!row) return fail('already', 'البوست ده متسجل إنه اتنشر أو في طريقه للنشر.');
		await this.flow.clearFailure(p.idea_id);
		await this.store.audit(actor, 'post.published_by_hand', p.idea_id, { platform: p.platform });
		return { stage: await this.flow.settle(p.idea_id) };
	}

	/** An interrupted send that Buffer could not confirm: the owner looked and it is not there. */
	async notPublished(actor: Actor, id: string) {
		const row = await this.store.update('cs_posts', { id, status: 'unknown' }, { status: 'failed', error: 'أكدت إن البوست مانزلش. تقدر تجدوله تاني.' });
		if (!row) return fail('already', 'الحالة اتغيرت. حدّث الصفحة.');
		await this.store.audit(actor, 'post.confirmed_missing', row.idea_id, { platform: row.platform });
		return row;
	}

	/** Every minute: hands over what is due and reminds about posts to be made by hand. */
	async due() {
		if (await this.settings.emergency()) return;
		const live = this.provider.health().live;
		// Only Buffer keeps a post until its time; the direct way posts the moment it is asked.
		const rows = await this.store.sql(`SELECT * FROM cs_posts WHERE status = 'planned' AND scheduled_at <= now() + (CASE WHEN via = 'buffer' AND mode = 'buffer' THEN $1 ELSE '0' END || ' minutes')::interval ORDER BY scheduled_at LIMIT 20`, [String(live ? EARLY_MIN : 0)]);
		for (const p of rows) {
			if (p.mode === 'buffer') { await this.jobs.system('publish', { ideaId: p.idea_id, refId: p.id, maxAttempts: p.via === 'meta' ? 8 : 3 }); continue; }
			if (p.reminded_at || p.scheduled_at > new Date()) continue;
			const idea = await this.store.get('cs_ideas', p.idea_id);
			await this.store.update('cs_posts', { id: p.id }, { reminded_at: new Date() });
			await this.notify.send('manual', `📌 ميعاد النشر اليدوي على ${PLATFORM_NAMES[p.platform]}: ${idea.title}\nحمّل الفيديو وانسخ الوصف من الاستوديو، وبعدها دوس "تم النشر".`, p.idea_id, `manual:${p.id}:${p.scheduled_at.toISOString()}`);
		}
	}

	private async run(job: Row) {
		let p = await this.store.get('cs_posts', job.ref_id);
		if (!['planned', 'sending'].includes(p.status)) return;
		try {
			const f = await this.flow.requirePublishable(p.idea_id, p.video_id);
			if ((await this.files.hash(f.video!.file)) !== f.video!.file_hash) fail('file_changed', 'ملف الفيديو على السيرفر اتغير بعد الموافقة. ركّبه ووافق عليه تاني.');
			if (p.caption !== captionFor(f.content!, p.platform, f.sources)) fail('caption_changed', 'الوصف اتغير بعد الجدولة. جدوله تاني.');
			if (p.scheduled_at.getTime() < Date.now() - LATE_HOURS * 3_600_000) fail('late', `الميعاد فات بأكتر من ${LATE_HOURS} ساعات والسيرفر كان واقف. اختار ميعاد جديد.`);
			await this.settings.assertRunning();
			if (!this.anyLive()) {
				await this.store.update('cs_posts', { id: p.id, status: 'planned' }, { status: 'published', demo: true, published_at: new Date(), url: null });
				await this.store.audit(SYSTEM, 'post.demo', p.idea_id, { platform: p.platform });
				await this.notify.send('published', `🧪 نشر تجريبي (مفيش حاجة نزلت فعلًا) على ${PLATFORM_NAMES[p.platform]}: ${f.idea.title}`, p.idea_id, `published:${p.id}`);
				return;
			}
			if (f.video!.demo) fail('demo_video', 'الفيديو فيه جزء تجريبي، فماتنشرش.', 422);
			const via = this.via(p.platform);
			if (p.status === 'planned' && via && via !== p.via) {
				// Connected or changed after it was scheduled. The direct way posts at once, so it waits for its minute.
				p = (await this.store.update('cs_posts', { id: p.id, status: 'planned' }, { via })) || p;
				if (via === 'meta' && p.scheduled_at.getTime() > Date.now()) return;
			}
			if (p.via === 'meta') return void (await this.direct(p, f, job));
			if (!this.provider.health().live) return void fail('no_route', `${PLATFORM_NAMES[p.platform]} مابقاش متوصل. وصّله من المفاتيح أو انشره بإيدك.`);
			const { organizationId, channels } = await this.provider.channels();
			const chosen = (await this.settings.get('publish')).channels[p.platform as Platform];
			const channel = channels.find(c => c.id === chosen) || channels.find(c => c.service === p.platform);
			if (!channel) return void fail('no_channel', `حساب ${PLATFORM_NAMES[p.platform]} مش مربوط على Buffer.`);
			if (p.status === 'sending') {
				// The last try stopped after the send began. Ask Buffer before doing anything else.
				const same = await this.provider.findSame({ organizationId, channelId: channel.id, caption: p.caption, since: p.updated_at });
				if (same) return void (await this.store.update('cs_posts', { id: p.id }, { status: 'remote', remote_id: same, error: null }));
			} else {
				const asset = p.remote_asset || (await this.provider.upload({ file: this.files.path(f.video!.file), organizationId }));
				const claimed = await this.store.update('cs_posts', { id: p.id, status: 'planned' }, { status: 'sending', remote_asset: asset, attempts: p.attempts + 1 });
				if (!claimed) return;
				p = claimed;
			}
			const dueAt = p.scheduled_at.getTime() > Date.now() + 60_000 ? p.scheduled_at : null;
			let remote: string;
			try {
				remote = await this.provider.publish({ platform: p.platform, channelId: channel.id, caption: p.caption, assetId: p.remote_asset, coverMs: f.video!.cover_ms, dueAt, aiLabel: p.ai_label });
			} catch (error: any) {
				if (!(error instanceof ProviderError) || !error.uncertain) { await this.store.update('cs_posts', { id: p.id, status: 'sending' }, { status: 'planned' }); throw error; }
				const same = await this.provider.findSame({ organizationId, channelId: channel.id, caption: p.caption, since: p.updated_at }).catch(() => undefined);
				if (!same) {
					await this.store.update('cs_posts', { id: p.id }, { status: 'unknown', error: 'Buffer ماأكدش إن البوست وصل. ادخل حسابك وشوف: نزل ولا لأ؟' });
					throw new ProviderError('Buffer', 'مش متأكدين البوست وصل ولا لأ، فماكررناش النشر. شوف حسابك وأكد من صفحة الفكرة.', { uncertain: true });
				}
				remote = same;
			}
			await this.store.update('cs_posts', { id: p.id }, { status: 'remote', remote_id: remote, error: null });
			await this.store.audit(SYSTEM, 'post.sent_to_buffer', p.idea_id, { platform: p.platform, remote });
		} catch (error: any) {
			const paused = error?.getResponse?.()?.code === 'emergency';
			if (!paused && !(error?.retry && !error?.uncertain && job.attempts < job.max_attempts)) await this.store.update('cs_posts', { id: p.id, status: ['planned', 'sending'] }, { status: 'failed', error: error?.getResponse?.()?.message || error?.message });
			throw error;
		}
	}

	/** Straight to the owner's page. The upload's own number is kept first, so a second try carries on instead of posting twice. */
	private async direct(p: Row, f: { idea: Row; video: Row | null }, job: Row) {
		if (!this.meta.can(p.platform)) fail('no_route', `${PLATFORM_NAMES[p.platform]} مابقاش متوصل. وصّله من المفاتيح أو انشره بإيدك.`);
		if (p.status === 'planned' && !(await this.store.update('cs_posts', { id: p.id, status: 'planned' }, { status: 'sending', attempts: p.attempts + 1 }))) return;
		try {
			const r = await this.meta.send({ platform: p.platform, file: this.files.path(f.video!.file), caption: p.caption, aiLabel: p.ai_label, asset: p.remote_asset, keep: asset => this.store.update('cs_posts', { id: p.id }, { remote_asset: asset }) });
			await this.store.update('cs_posts', { id: p.id }, { remote_id: r.id, error: null });
			await this.store.audit(SYSTEM, 'post.direct', p.idea_id, { platform: p.platform });
			await this.done(p, r.url);
		} catch (error: any) {
			if (!(error instanceof ProviderError) || !(error.uncertain || error.retry)) throw error;
			if (job.attempts < job.max_attempts) throw new ProviderError(error.service, error.message, { retry: true }); // The next try asks Meta about the same upload.
			if (!(await this.store.get('cs_posts', p.id)).remote_asset) throw error;
			await this.store.update('cs_posts', { id: p.id }, { status: 'unknown', error: `${PLATFORM_NAMES[p.platform]} استلم الفيديو وماأكدش إنه نزل. شوف حسابك: نزل ولا لأ؟` });
			throw new ProviderError(error.service, 'مش متأكدين البوست نزل ولا لأ، فماكررناش النشر. شوف حسابك وأكد من صفحة الفكرة.', { uncertain: true });
		}
	}

	private async pullBack(job: Row) {
		const p = await this.store.one('cs_posts', { id: job.ref_id });
		if (p?.status !== 'remote' || p.via === 'meta') return;
		const now = await this.provider.status(p.remote_id);
		if (now.status === 'sent') return void (await this.done(p, now.url));
		await this.provider.cancel(p.remote_id);
		await this.store.update('cs_posts', { id: p.id, status: 'remote' }, { status: 'planned', remote_id: null, remote_asset: null });
		await this.store.audit(SYSTEM, 'post.pulled_back', p.idea_id, { platform: p.platform });
	}
	/** The stop button also takes back what Buffer has not posted yet. */
	async pullBackAll() { for (const p of await this.store.find('cs_posts', { status: 'remote' })) await this.jobs.system('pullback', { ideaId: null, refId: p.id, maxAttempts: 5 }); }

	private async done(p: Row, url: string | null) {
		await this.store.update('cs_posts', { id: p.id, status: ['remote', 'sending'] }, { status: 'published', published_at: new Date(), url });
		const idea = await this.store.get('cs_ideas', p.idea_id);
		const label = p.ai_label && p.via !== 'meta' && !this.provider.aiLabel[p.platform] ? '\n⚠️ حط علامة محتوى الـAI بإيدك من إعدادات البوست.' : '';
		await this.notify.send('published', `✅ نزل على ${PLATFORM_NAMES[p.platform]}: ${idea.title}${url ? `\n${url}` : ''}${label}`, p.idea_id, `published:${p.id}`);
		await this.flow.settle(p.idea_id);
	}

	/** Asks Buffer what happened to the posts it holds. */
	async sync() {
		if (!this.provider.health().live) return;
		for (const p of await this.store.find('cs_posts', { status: 'remote', via: 'buffer' }, 'scheduled_at', 50)) {
			const now = await this.provider.status(p.remote_id).catch(() => null);
			if (now?.status === 'sent') await this.done(p, now.url);
			else if (now?.status === 'error') {
				await this.store.update('cs_posts', { id: p.id }, { status: 'failed', error: now.error || 'المنصة رفضت البوست.' });
				await this.flow.failIdea(p.idea_id, { step: `النشر على ${PLATFORM_NAMES[p.platform]}`, reason: now.error || 'المنصة رفضت البوست.' });
				await this.notify.send('failed', `⚠️ النشر على ${PLATFORM_NAMES[p.platform]} فشل: ${now.error || ''}`, p.idea_id, `failed:${p.id}:${p.remote_id}`);
			}
		}
	}
}
