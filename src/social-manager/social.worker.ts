import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { existsSync } from 'fs';
import { join } from 'path';
import { In, LessThanOrEqual, Not, Repository } from 'typeorm';
import { WebPushService } from '../notification/web-push.service';
import { Account, PlatformError, RemotePost } from './platforms/platform';
import { SocialChannel, SocialComment, SocialPost } from './social.entity';
import { isLostPost, LATE_MS, markAnswered, MAX_ATTEMPTS, OLD_COMMENT_MS, plain, retryAt, STUCK_MS } from './social.rules';
import { MEDIA_DIR, SocialService } from './social.service';

const POSTS_READ = 25;
const SYNC_EVERY_MS = 4 * 60_000;
const MANUAL_EVERY_MS = 15_000;
/** Edits and likes on comments do not change the count, so young posts are always read again. */
const YOUNG_MS = 2 * 24 * 60 * 60_000;

@Injectable()
export class SocialWorker {
	private readonly logger = new Logger(SocialWorker.name);
	private publishing = false;
	private syncing = false;

	constructor(
		@InjectRepository(SocialChannel) private readonly channels: Repository<SocialChannel>,
		@InjectRepository(SocialPost) private readonly posts: Repository<SocialPost>,
		@InjectRepository(SocialComment) private readonly comments: Repository<SocialComment>,
		private readonly social: SocialService,
		private readonly push: WebPushService,
	) {}

	@Cron('0 * * * * *')
	async everyMinute() {
		await this.publishDue().catch(error => this.logger.warn(`Publishing failed: ${error?.message}`));
	}

	@Cron('30 */5 * * * *')
	async everyFiveMinutes() {
		if (this.syncing) return;
		this.syncing = true;
		try {
			const due = await this.channels.createQueryBuilder('c').where("c.active AND c.platform <> 'facebook_profile' AND (c.last_sync_at IS NULL OR c.last_sync_at < :at)", { at: new Date(Date.now() - SYNC_EVERY_MS) }).getMany();
			for (const channel of due) await this.sync(channel, SYNC_EVERY_MS);
		} catch (error: any) {
			this.logger.warn(`Checking for updates failed: ${error?.message}`);
		} finally {
			this.syncing = false;
		}
	}

	// ── Sending ───────────────────────────────────────────────────────────────

	async publishDue() {
		if (this.publishing) return;
		this.publishing = true;
		try {
			const now = Date.now();
			// Stopped halfway (the server restarted): nobody knows if it is out, so it is never sent again alone.
			await this.posts.createQueryBuilder().update().set({ status: 'unknown', problem: 'unsure' }).where("status = 'publishing' AND claimed_at < :at", { at: new Date(now - STUCK_MS) }).execute();
			await this.posts.createQueryBuilder().update().set({ status: 'failed', problem: 'late' }).where("status = 'scheduled' AND scheduled_at < :at AND channel_id NOT IN (SELECT c.id FROM social_channels c WHERE c.platform = 'facebook_profile')", { at: new Date(now - LATE_MS) }).execute();
			const due = await this.posts.createQueryBuilder('p').where("p.status = 'scheduled' AND p.scheduled_at <= :now AND (p.next_try_at IS NULL OR p.next_try_at <= :now)", { now: new Date(now) }).orderBy('p.scheduledAt', 'ASC').take(20).getMany();
			for (const post of due) await this.publishOne(post);
		} finally {
			this.publishing = false;
		}
	}

	/** `here`: the owner is on the page right now, so there is nobody to call. */
	async publishOne(post: SocialPost, here = false) {
		const channel = await this.channels.findOneBy({ id: post.channelId });
		if (!channel) return;
		if (this.social.isManual(channel)) return this.callOwner(post, here || !channel.active);
		// Another copy of the server on this database may hold the files and the key. If this one
		// cannot send the post it must leave it alone, not take it and fail it.
		if (post.media.some(m => !existsSync(join(MEDIA_DIR, m.file)))) return;
		let account: Account | null = null;
		let unlinked: unknown;
		try {
			account = await this.social.accountOf(channel);
		} catch (error) {
			if (!(error instanceof PlatformError)) return void this.logger.warn(`Cannot open the key of a ${channel.platform} account here: ${(error as Error)?.message}`);
			unlinked = error;
		}
		// Only one worker gets it.
		const claim = await this.posts
			.createQueryBuilder()
			.update()
			.set({ status: 'publishing', claimedAt: new Date(), attempts: () => 'attempts + 1' })
			.where("id = :id AND status = 'scheduled' AND scheduled_at <= :now", { id: post.id, now: new Date() })
			.execute();
		if (!claim.affected) return;
		const fresh = await this.posts.findOneByOrFail({ id: post.id });
		try {
			if (!account) throw unlinked;
			const sent = await this.social.platformOf(channel).publish(
				account,
				{ text: fresh.text, link: fresh.link, media: fresh.media.map(m => ({ kind: m.kind, path: join(MEDIA_DIR, m.file) })), progress: fresh.progress },
				async progress => void (await this.posts.update({ id: fresh.id }, { progress: progress as any })),
			);
			await this.settle(fresh, { externalId: sent.externalId, permalink: sent.permalink, publishedAt: new Date() });
		} catch (error) {
			const failure = error instanceof PlatformError ? error : new PlatformError('unsure', 'unsure', String((error as Error)?.message ?? error).slice(0, 500));
			await this.social.noteFailure(channel, failure);
			const again = failure.outcome === 'retry' && fresh.attempts < MAX_ATTEMPTS;
			await this.posts.update(
				{ id: fresh.id, status: 'publishing' },
				{
					status: again ? 'scheduled' : failure.outcome === 'unsure' ? 'unknown' : 'failed',
					nextTryAt: again ? retryAt(fresh.attempts) : null,
					problem: failure.problem,
					problemDetail: failure.message,
				},
			);
		}
	}

	/** A personal profile: say that it is time, with the post ready to go. `quiet`: he is looking at it, or he removed the profile. */
	private async callOwner(post: SocialPost, quiet: boolean) {
		// A copy of the server that cannot send notifications gives the one that can a head start.
		const able = Boolean(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
		if (!quiet && !able && Date.now() - +post.scheduledAt! < 2 * 60_000) return;
		const claim = await this.posts.update({ id: post.id, status: 'scheduled', scheduledAt: LessThanOrEqual(new Date()) }, { status: 'ready', claimedAt: new Date() });
		if (!claim.affected || quiet) return;
		await this.push
			.sendToUser(post.userId, { title: 'ميعاد البوست جه', body: plain(post.text).slice(0, 140) || 'البوست جاهز للنشر', url: `/dashboard/social?post=${post.id}`, tag: `social-${post.id}` })
			.catch(error => this.logger.warn(`Reminder not sent: ${error?.message}`));
	}

	/** The post is out. If a check already brought it in as a stranger, that copy goes away. */
	private async settle(post: SocialPost, out: { externalId: string; permalink: string | null; publishedAt: Date }) {
		await this.posts.manager.transaction(async tx => {
			const copy = await tx.findOneBy(SocialPost, { channelId: post.channelId, externalId: out.externalId });
			if (copy && copy.id !== post.id) {
				await tx.update(SocialComment, { postId: copy.id }, { postId: post.id });
				await tx.delete(SocialPost, { id: copy.id });
			}
			await tx.update(SocialPost, { id: post.id }, { ...out, status: 'published', problem: null, problemDetail: null, nextTryAt: null });
		});
	}

	// ── Reading back ──────────────────────────────────────────────────────────

	async refresh(userId: string) {
		for (const channel of await this.channels.findBy({ userId, active: true, platform: Not('facebook_profile') })) await this.sync(channel, MANUAL_EVERY_MS);
	}

	async sync(channel: SocialChannel, every: number) {
		const turn = await this.channels.createQueryBuilder().update().set({ lastSyncAt: new Date() }).where('id = :id AND (last_sync_at IS NULL OR last_sync_at < :at)', { id: channel.id, at: new Date(Date.now() - every) }).execute();
		if (!turn.affected) return;
		// A post on its way out would come back as somebody else's.
		if (await this.posts.existsBy({ channelId: channel.id, status: 'publishing' })) return;
		try {
			const account = await this.social.accountOf(channel);
			const platform = this.social.platformOf(channel);
			for (const remote of await platform.posts(account, POSTS_READ)) {
				const post = await this.takePost(channel, remote);
				const young = Date.now() - +remote.publishedAt < YOUNG_MS;
				if (post.commentsRead === remote.comments && !(young && remote.comments)) continue;
				if (remote.comments || post.commentsRead) {
					const { items, complete } = await platform.comments(account, remote.externalId);
					await this.takeComments(channel, post, items, complete);
				}
				await this.posts.update({ id: post.id }, { commentsRead: remote.comments });
			}
			await this.channels.update({ id: channel.id }, { syncedAt: new Date(), syncProblem: null });
		} catch (error) {
			const known = error instanceof PlatformError;
			if (!known) this.logger.warn(`Checking ${channel.platform} failed: ${(error as Error)?.message}`);
			await this.social.noteFailure(channel, error);
			await this.channels.update({ id: channel.id }, { syncProblem: known ? error.problem : 'busy' });
		}
	}

	private async takePost(channel: SocialChannel, remote: RemotePost): Promise<SocialPost> {
		const known = await this.posts.findBy({ channelId: channel.id, externalId: In([remote.externalId, ...remote.aliases]) });
		let post: SocialPost | undefined = known.find(p => p.externalId === remote.externalId) ?? known[0];
		if (!post) post = (await this.posts.findBy({ channelId: channel.id, status: 'unknown' })).find(p => isLostPost(p, remote));
		const numbers = { reactions: remote.reactions, comments: remote.comments, shares: remote.shares, imageUrl: remote.imageUrl, permalink: remote.permalink };
		if (!post) {
			await this.posts
				.createQueryBuilder()
				.insert()
				.values({ userId: channel.userId, channelId: channel.id, text: remote.text, status: 'published', externalId: remote.externalId, publishedAt: remote.publishedAt, seenReactions: channel.syncedAt ? 0 : remote.reactions, ...numbers })
				.orIgnore()
				.execute();
			return this.posts.findOneByOrFail({ channelId: channel.id, externalId: remote.externalId });
		}
		if (post.externalId !== remote.externalId || post.status !== 'published') await this.settle(post, { externalId: remote.externalId, permalink: remote.permalink, publishedAt: remote.publishedAt });
		await this.posts.update({ id: post.id }, { ...numbers, text: remote.text || post.text, seenReactions: Math.min(post.seenReactions, remote.reactions) });
		return { ...post, ...numbers, externalId: remote.externalId };
	}

	private async takeComments(channel: SocialChannel, post: SocialPost, items: Awaited<ReturnType<SocialPlatformComments>>['items'], complete: boolean) {
		const old = new Map((await this.comments.findBy({ postId: post.id })).map(c => [c.externalId, c]));
		const first = !channel.syncedAt;
		const rows = items.map(item => {
			const before = old.get(item.externalId);
			return this.comments.create({
				...before,
				...item,
				userId: channel.userId,
				channelId: channel.id,
				postId: post.id,
				dismissed: before?.dismissed ?? (first && Date.now() - +item.writtenAt > OLD_COMMENT_MS),
			});
		});
		const seen = new Set(items.map(i => i.externalId));
		const missing = [...old.values()].filter(c => !seen.has(c.externalId));
		markAnswered(complete ? rows : [...rows, ...missing]);
		await this.comments.save(rows, { chunk: 100 });
		// Deleted on the platform. One we wrote a moment ago may not be in the answer yet.
		const gone = complete ? missing.filter(c => Date.now() - +c.writtenAt > 2 * 60_000) : [];
		if (gone.length) await this.comments.delete({ id: In(gone.map(c => c.id)) });
	}
}

type SocialPlatformComments = import('./platforms/platform').SocialPlatform['comments'];
