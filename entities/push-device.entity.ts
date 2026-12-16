import { Column, CreateDateColumn, Entity, Index, PrimaryColumn, UpdateDateColumn } from 'typeorm';

/** Epoch minutes at which the phone itself rings for an item: `{ [itemId]: [29438400, …] }`. */
export type LocalTimes = Record<string, number[]>;

/**
 * What the app told us about one phone. `User.expoPushTokens` stays the list of who gets pushes;
 * a token without a row here is an older version of the app.
 */
@Entity('push_devices')
export class PushDevice {
	@PrimaryColumn({ type: 'varchar', length: 255 })
	token!: string;

	@Index()
	@Column({ type: 'uuid' })
	userId!: string;

	@Column({ type: 'varchar', length: 16, nullable: true })
	platform!: string | null;

	@Column({ type: 'varchar', length: 8, default: 'en' })
	locale!: string;

	/** The app has a separate Android channel for each sound / vibration choice. */
	@Column({ type: 'boolean', default: false })
	channelVariants!: boolean;

	/** Alarms the phone already set, so the server does not push the same one again. */
	@Column({ type: 'jsonb', default: () => `'{}'` })
	localReminders!: LocalTimes;

	@Column({ type: 'jsonb', default: () => `'{}'` })
	localCalendar!: LocalTimes;

	@CreateDateColumn({ type: 'timestamptz' })
	createdAt!: Date;

	@UpdateDateColumn({ type: 'timestamptz' })
	updatedAt!: Date;
}
