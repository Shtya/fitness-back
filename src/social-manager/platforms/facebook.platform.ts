import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { openAsBlob } from 'fs';
import { basename } from 'path';
import { Account, OutgoingPost, PlatformError, Reaction, RemoteComment, RemotePost, SocialPlatform } from './platform';
import type { PublishProgress } from '../social.entity';

const READ_MS = 20_000;
const PHOTO_MS = 60_000;
const VIDEO_MS = 5 * 60_000;
const COMMENT_PAGES = 10;
/** These say the request never left this machine. */
const NOT_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);
const LIMITS = new Set([4, 17, 32, 613, 80001]);

type Body = Record<string, string | Blob>;
type Paged<T> = { data?: T[]; paging?: { cursors?: { after?: string }; next?: string } };

/** `creates`: a lost answer to this request may mean that something is already on the Page. */
export function facebookProblem(status: number, error: any, creates: boolean): PlatformError {
	const code = Number(error?.code ?? 0);
	const said = String(error?.error_user_msg || error?.message || `Facebook answered ${status}`).slice(0, 500);
	if (code === 190 || code === 102) return new PlatformError('token', 'final', said);
	if (code === 10 || (code >= 200 && code <= 299)) return new PlatformError('permission', 'final', said);
	if (code === 368) return new PlatformError('blocked', 'final', said);
	if (LIMITS.has(code)) return new PlatformError('busy', 'retry', said);
	if (error?.is_transient || code === 1 || code === 2 || status >= 500 || !error) return new PlatformError(creates ? 'unsure' : 'busy', creates ? 'unsure' : 'retry', said);
	return new PlatformError('rejected', 'final', said);
}

@Injectable()
export class FacebookPlatform implements SocialPlatform {
	readonly id = 'facebook' as const;

	constructor(private readonly config: ConfigService) {}

	private base() {
		return `https://graph.facebook.com/${this.config.get<string>('SOCIAL_GRAPH_VERSION')?.trim() || 'v25.0'}`;
	}

	private async call<T>(method: 'GET' | 'POST' | 'DELETE', path: string, token: string, params: Body = {}, { ms = READ_MS, creates = false } = {}): Promise<T> {
		const url = new URL(`${this.base()}/${path}`);
		let body: FormData | undefined;
		if (method === 'POST') {
			body = new FormData();
			for (const [key, value] of Object.entries(params)) typeof value === 'string' ? body.append(key, value) : body.append(key, value, (value as any).fileName);
		} else for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
		let status = 0;
		let answer: any = null;
		try {
			const response = await fetch(url, { method, body, headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(ms) });
			status = response.status;
			answer = JSON.parse(await response.text());
		} catch (error: any) {
			if (status) throw facebookProblem(status, null, creates);
			const sent = creates && !NOT_SENT.has(error?.cause?.code);
			throw new PlatformError(sent ? 'unsure' : 'busy', sent ? 'unsure' : 'retry', 'No answer from Facebook');
		}
		if (status >= 400 || answer?.error) throw facebookProblem(status, answer?.error, creates);
		return answer as T;
	}

	private async file(path: string) {
		const blob: any = await openAsBlob(path);
		blob.fileName = basename(path);
		return blob as Blob;
	}

	async publish(account: Account, post: OutgoingPost, saveProgress: (progress: PublishProgress) => Promise<void>) {
		const { externalId: page, token } = account;
		const video = post.media.find(item => item.kind === 'video');
		if (video) {
			const made = await this.call<{ id: string }>('POST', `${page}/videos`, token, { description: post.text, source: await this.file(video.path) }, { ms: VIDEO_MS, creates: true });
			// Facebook is still preparing the video; the next check swaps this id for the post's.
			return { externalId: made.id, permalink: `https://www.facebook.com/${page}/videos/${made.id}` };
		}
		// Photos go up unpublished first: one that is lost on the way is never seen by anybody.
		const photoIds = [...(post.progress.photoIds ?? [])];
		for (const image of post.media.slice(photoIds.length)) {
			const photo = await this.call<{ id: string }>('POST', `${page}/photos`, token, { published: 'false', source: await this.file(image.path) }, { ms: PHOTO_MS });
			photoIds.push(photo.id);
			await saveProgress({ photoIds: [...photoIds] });
		}
		const body: Body = { message: post.text };
		photoIds.forEach((id, i) => (body[`attached_media[${i}]`] = JSON.stringify({ media_fbid: id })));
		if (post.link && !photoIds.length) body.link = post.link;
		const made = await this.call<{ id: string }>('POST', `${page}/feed`, token, body, { ms: PHOTO_MS, creates: true });
		return { externalId: made.id, permalink: `https://www.facebook.com/${made.id}` };
	}

	async posts(account: Account, limit: number): Promise<RemotePost[]> {
		const fields = 'id,message,full_picture,permalink_url,created_time,shares,attachments{target{id}},reactions.summary(total_count).limit(0),comments.filter(stream).summary(total_count).limit(0)';
		const { data = [] } = await this.call<Paged<any>>('GET', `${account.externalId}/posts`, account.token, { fields, limit: String(limit) });
		return data.map(row => ({
			externalId: row.id,
			aliases: (row.attachments?.data ?? []).map((a: any) => a?.target?.id).filter(Boolean),
			text: row.message ?? '',
			imageUrl: row.full_picture ?? null,
			permalink: row.permalink_url ?? null,
			publishedAt: new Date(row.created_time),
			reactions: row.reactions?.summary?.total_count ?? 0,
			comments: row.comments?.summary?.total_count ?? 0,
			shares: row.shares?.count ?? 0,
		}));
	}

	async comments(account: Account, postId: string) {
		const fields = 'id,message,created_time,from{id,name},parent{id},like_count,user_likes,is_hidden,attachment{media{image{src}}}';
		const items: RemoteComment[] = [];
		let after = '';
		for (let page = 0; page < COMMENT_PAGES; page += 1) {
			const answer = await this.call<Paged<any>>('GET', `${postId}/comments`, account.token, { fields, filter: 'stream', order: 'reverse_chronological', limit: '100', ...(after ? { after } : {}) });
			for (const row of answer.data ?? []) {
				items.push({
					externalId: row.id,
					parentExternalId: row.parent?.id ?? null,
					authorName: row.from?.name ?? null,
					mine: row.from?.id === account.externalId,
					text: row.message ?? '',
					imageUrl: row.attachment?.media?.image?.src ?? null,
					likes: row.like_count ?? 0,
					liked: Boolean(row.user_likes),
					hidden: Boolean(row.is_hidden),
					writtenAt: new Date(row.created_time),
				});
			}
			after = answer.paging?.next ? answer.paging.cursors?.after ?? '' : '';
			if (!after) return { items, complete: true };
		}
		return { items, complete: false };
	}

	async reactions(account: Account, postId: string): Promise<Reaction[]> {
		const { data = [] } = await this.call<Paged<any>>('GET', `${postId}/reactions`, account.token, { fields: 'id,name,type,pic', limit: '100' });
		return data.map(row => ({ type: row.type ?? 'LIKE', name: row.name ?? null, picture: row.pic ?? null }));
	}

	async reply(account: Account, target: string, text: string) {
		return (await this.call<{ id: string }>('POST', `${target}/comments`, account.token, { message: text }, { creates: true })).id;
	}

	async like(account: Account, commentId: string, on: boolean) {
		await this.call(on ? 'POST' : 'DELETE', `${commentId}/likes`, account.token);
	}

	async hide(account: Account, commentId: string, on: boolean) {
		await this.call('POST', commentId, account.token, { is_hidden: String(on) });
	}
}
