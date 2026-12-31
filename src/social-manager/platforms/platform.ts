import type { PlatformId, PostProblem, PublishProgress } from '../social.entity';

/** An account on a platform with the key to act as it. */
export interface Account {
	externalId: string;
	token: string;
}

export interface OutgoingPost {
	text: string;
	link: string | null;
	media: { kind: 'image' | 'video'; path: string }[];
	progress: PublishProgress;
}

export interface RemotePost {
	externalId: string;
	/** Other ids of the same post: a video has one of its own. */
	aliases: string[];
	text: string;
	imageUrl: string | null;
	permalink: string | null;
	publishedAt: Date;
	reactions: number;
	comments: number;
	shares: number;
}

export interface RemoteComment {
	externalId: string;
	parentExternalId: string | null;
	authorName: string | null;
	mine: boolean;
	text: string;
	imageUrl: string | null;
	likes: number;
	liked: boolean;
	hidden: boolean;
	writtenAt: Date;
}

export interface Reaction {
	type: string;
	name: string | null;
	picture: string | null;
}

/**
 * retry: nothing was posted, try later. unsure: it may have been posted, never try alone. final: a person must act.
 */
export type Outcome = 'retry' | 'unsure' | 'final';

export class PlatformError extends Error {
	constructor(readonly problem: PostProblem, readonly outcome: Outcome, message: string) {
		super(message);
		this.name = 'PlatformError';
	}
}

/** Everything the page needs from a platform. Adding one (Instagram) means writing this once more. */
export interface SocialPlatform {
	readonly id: PlatformId;
	/** `saveProgress` runs after each step that reached the platform. */
	publish(account: Account, post: OutgoingPost, saveProgress: (progress: PublishProgress) => Promise<void>): Promise<{ externalId: string; permalink: string | null }>;
	posts(account: Account, limit: number): Promise<RemotePost[]>;
	/** `complete` is false when there were more comments than we read. */
	comments(account: Account, postId: string): Promise<{ items: RemoteComment[]; complete: boolean }>;
	reactions(account: Account, postId: string): Promise<Reaction[]>;
	/** `target` is a post or a comment. Returns the id of the new comment. */
	reply(account: Account, target: string, text: string): Promise<string>;
	like(account: Account, commentId: string, on: boolean): Promise<void>;
	hide(account: Account, commentId: string, on: boolean): Promise<void>;
}
