import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/**
 * facebook: a Page, through the official link. facebook_profile: a personal profile, where Facebook lets
 * no program post, read comments or reply; there a post becomes `ready` and its owner posts it.
 */
export type PlatformId = 'facebook' | 'facebook_profile' | 'instagram';
export type PostStatus = 'draft' | 'scheduled' | 'ready' | 'publishing' | 'published' | 'failed' | 'unknown';
/** Why a post did not go out. The page has the words for each one. */
export type PostProblem = 'unlinked' | 'token' | 'permission' | 'blocked' | 'rejected' | 'media' | 'late' | 'busy' | 'unsure' | 'login' | 'account' | 'draft_open' | 'changed';

export interface PostMedia {
	kind: 'image' | 'video';
	/** File name inside uploads/social. */
	file: string;
	width?: number;
	height?: number;
}

/** What already reached the platform, so that a second try never uploads or posts twice. */
export interface PublishProgress {
	photoIds?: string[];
}

/** One Page (later: one Instagram account) that a user manages here. */
@Entity('social_channels')
@Index('uq_social_channel', ['userId', 'platform', 'refId'], { unique: true })
export class SocialChannel {
	@PrimaryGeneratedColumn('uuid')
	id: string;

	@Column({ name: 'user_id', type: 'uuid' })
	userId: string;

	@Column({ type: 'varchar', length: 24 })
	platform: PlatformId;

	/** The row that holds the link and its token: for a Page, fb_engagement_accounts.id. A profile has none, so the user's own id. */
	@Column({ name: 'ref_id', type: 'uuid' })
	refId: string;

	@Column({ name: 'external_id', type: 'varchar', length: 64 })
	externalId: string;

	@Column({ type: 'varchar', length: 256 })
	name: string;

	@Column({ name: 'picture_url', type: 'text', nullable: true })
	pictureUrl: string | null;

	@Column({ type: 'boolean', default: true })
	active: boolean;

	@Column({ name: 'last_sync_at', type: 'timestamptz', nullable: true })
	lastSyncAt: Date | null;

	/** The address of a personal profile. */
	@Column({ type: 'text', nullable: true })
	url: string | null;

	/** When a check last finished well; the first one treats old comments as handled. */
	@Column({ name: 'synced_at', type: 'timestamptz', nullable: true })
	syncedAt: Date | null;

	@Column({ name: 'sync_problem', type: 'varchar', length: 16, nullable: true })
	syncProblem: string | null;

	@CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
	createdAt: Date;
}

@Entity('social_posts')
@Index('idx_social_posts_due', ['status', 'scheduledAt'])
@Index('uq_social_post_external', ['channelId', 'externalId'], { unique: true })
export class SocialPost {
	@PrimaryGeneratedColumn('uuid')
	id: string;

	@Index()
	@Column({ name: 'user_id', type: 'uuid' })
	userId: string;

	@Column({ name: 'channel_id', type: 'uuid' })
	channelId: string;

	@Column({ type: 'text', default: '' })
	text: string;

	@Column({ type: 'text', nullable: true })
	link: string | null;

	@Column({ type: 'jsonb', default: () => "'[]'" })
	media: PostMedia[];

	/** A picture on the platform, for posts that were not written here. */
	@Column({ name: 'image_url', type: 'text', nullable: true })
	imageUrl: string | null;

	@Column({ type: 'varchar', length: 16, default: 'draft' })
	status: PostStatus;

	@Column({ name: 'scheduled_at', type: 'timestamptz', nullable: true })
	scheduledAt: Date | null;

	@Column({ name: 'claimed_at', type: 'timestamptz', nullable: true })
	claimedAt: Date | null;

	@Column({ name: 'next_try_at', type: 'timestamptz', nullable: true })
	nextTryAt: Date | null;

	@Column({ type: 'int', default: 0 })
	attempts: number;

	@Column({ type: 'jsonb', default: () => "'{}'" })
	progress: PublishProgress;

	@Column({ type: 'varchar', length: 16, nullable: true })
	problem: PostProblem | null;

	/** The platform's own words, shown under ours. */
	@Column({ name: 'problem_detail', type: 'text', nullable: true })
	problemDetail: string | null;

	@Column({ name: 'published_at', type: 'timestamptz', nullable: true })
	publishedAt: Date | null;

	@Column({ name: 'external_id', type: 'varchar', length: 128, nullable: true })
	externalId: string | null;

	@Column({ type: 'text', nullable: true })
	permalink: string | null;

	@Column({ type: 'int', default: 0 })
	reactions: number;

	@Column({ type: 'int', default: 0 })
	comments: number;

	@Column({ type: 'int', default: 0 })
	shares: number;

	/** The numbers the user last looked at: the difference is what is new. */
	@Column({ name: 'seen_reactions', type: 'int', default: 0 })
	seenReactions: number;

	/** The comment count when the comments were last read from the platform. */
	@Column({ name: 'comments_read', type: 'int', nullable: true })
	commentsRead: number | null;

	@CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
	createdAt: Date;

	@UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
	updatedAt: Date;
}

@Entity('social_comments')
@Index('uq_social_comment_external', ['channelId', 'externalId'], { unique: true })
@Index('idx_social_comments_post', ['postId'])
@Index('idx_social_comments_user', ['userId', 'writtenAt'])
export class SocialComment {
	@PrimaryGeneratedColumn('uuid')
	id: string;

	@Column({ name: 'user_id', type: 'uuid' })
	userId: string;

	@Column({ name: 'channel_id', type: 'uuid' })
	channelId: string;

	@Column({ name: 'post_id', type: 'uuid' })
	postId: string;

	@Column({ name: 'external_id', type: 'varchar', length: 128 })
	externalId: string;

	/** The comment this one is under; null for a comment on the post itself. */
	@Column({ name: 'parent_external_id', type: 'varchar', length: 128, nullable: true })
	parentExternalId: string | null;

	/** Facebook hides the name of some people. */
	@Column({ name: 'author_name', type: 'varchar', length: 256, nullable: true })
	authorName: string | null;

	/** Written by the Page itself. */
	@Column({ type: 'boolean', default: false })
	mine: boolean;

	@Column({ type: 'text', default: '' })
	text: string;

	@Column({ name: 'image_url', type: 'text', nullable: true })
	imageUrl: string | null;

	@Column({ type: 'int', default: 0 })
	likes: number;

	@Column({ type: 'boolean', default: false })
	liked: boolean;

	@Column({ type: 'boolean', default: false })
	hidden: boolean;

	@Column({ type: 'boolean', default: false })
	answered: boolean;

	/** "No reply needed". */
	@Column({ type: 'boolean', default: false })
	dismissed: boolean;

	@Column({ name: 'written_at', type: 'timestamptz' })
	writtenAt: Date;
}

/** Sign-in details a user keeps here to remember them. The email and the password are only ever stored locked. */
@Entity('social_logins')
export class SocialLogin {
	@PrimaryGeneratedColumn('uuid')
	id: string;

	@Index()
	@Column({ name: 'user_id', type: 'uuid' })
	userId: string;

	@Column({ type: 'varchar', length: 120, default: '' })
	name: string;

	@Column({ type: 'text' })
	sealed: string;

	@CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
	createdAt: Date;
}

export const SOCIAL_ENTITIES = [SocialChannel, SocialPost, SocialComment, SocialLogin];
