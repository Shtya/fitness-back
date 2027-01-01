import type { SocialComment, SocialPost } from './social.entity';

export const LATE_MS = 6 * 60 * 60_000;
export const STUCK_MS = 15 * 60_000;
export const MAX_ATTEMPTS = 5;
export const OLD_COMMENT_MS = 7 * 24 * 60 * 60_000;

/** 2, 4, 8, 16 minutes. */
export const retryAt = (attempts: number, now = Date.now()) => new Date(now + 2 ** Math.max(1, attempts) * 60_000);

export const plain = (text: string) => String(text ?? '').replace(/\s+/g, ' ').trim();

type Thread = Pick<SocialComment, 'externalId' | 'parentExternalId' | 'mine' | 'writtenAt' | 'answered'>;

/** A comment is answered when the Page wrote after it in the same thread. */
export function markAnswered(comments: Thread[]) {
	const root = (c: Thread) => c.parentExternalId ?? c.externalId;
	const last = new Map<string, number>();
	for (const c of comments) if (c.mine) last.set(root(c), Math.max(last.get(root(c)) ?? 0, +new Date(c.writtenAt)));
	for (const c of comments) c.answered = !c.mine && (last.get(root(c)) ?? 0) >= +new Date(c.writtenAt);
}

/** Is this post on the Page the one we sent and never heard back about? */
export function isLostPost(post: Pick<SocialPost, 'text' | 'claimedAt'>, remote: { text: string; publishedAt: Date }) {
	if (!post.claimedAt) return false;
	const gap = +remote.publishedAt - +post.claimedAt;
	return gap > -2 * 60_000 && gap < STUCK_MS && plain(post.text) === plain(remote.text);
}

/** The posts inside a model's answer: a JSON list, with or without words around it. One that was cut short gives the posts that are whole. */
export function postsIn(answer: string, most: number): string[] {
	const from = answer.indexOf('[');
	if (from < 0) return [];
	let list: unknown[];
	try {
		const whole = JSON.parse(answer.slice(from, answer.lastIndexOf(']') + 1));
		list = Array.isArray(whole) ? whole : [];
	} catch {
		list = [...answer.slice(from).matchAll(/"((?:[^"\\]|\\.)*)"(?!\s*:)/gs)].map(m => { try { return JSON.parse(`"${m[1].replace(/\n/g, '\\n')}"`); } catch { return ''; } });
	}
	const words = list.map(p => (typeof p === 'string' ? p : typeof (p as any)?.text === 'string' ? (p as any).text : '').trim());
	return [...new Set(words.filter(Boolean))].slice(0, most);
}
