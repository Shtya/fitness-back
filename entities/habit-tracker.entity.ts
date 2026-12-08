import { Column, Entity, Index, Unique } from 'typeorm';
import { CoreEntity } from './global.entity';

/**
 * The "Habits" tab of Today's tickets (WhatsApp page): one row per user with every habit
 * (schedule, daily log, subtasks…), the motivation cards and the start of the 14-day plan.
 * Edits are merged by id (newest `updatedAt` wins), so a phone and a laptop never overwrite
 * each other's other habits.
 */
@Entity('habit_trackers')
@Unique('uq_habit_tracker_user', ['userId'])
@Index(['userId'])
export class HabitTracker extends CoreEntity {
	@Column({ type: 'uuid' })
	userId!: string;

	@Column({ type: 'jsonb', default: () => "'[]'::jsonb" })
	habits!: Record<string, any>[];

	@Column({ type: 'jsonb', default: () => "'[]'::jsonb" })
	cards!: Record<string, any>[];

	/** First day of the plan (YYYY-MM-DD); the grid shows 14-day blocks from here. */
	@Column({ type: 'varchar', length: 10, default: '' })
	planStart!: string;

	/** IANA timezone of the user's device (reminders fire in local time). */
	@Column({ type: 'varchar', length: 64, default: '' })
	tz!: string;

	/** 'ar' | 'en': language of the reminder notifications. */
	@Column({ type: 'varchar', length: 5, default: '' })
	lang!: string;

	/**
	 * The Habits chat's own list (medicines, things done every few days…), separate from the
	 * tracker's habits: same shape as a habit, plus remind { time, times, gap }.
	 */
	@Column({ type: 'jsonb', default: () => "'[]'::jsonb" })
	routines!: Record<string, any>[];

	/** The Habits chat: morning digests and reminder alerts, newest last. */
	@Column({ type: 'jsonb', default: () => "'[]'::jsonb" })
	feed!: Record<string, any>[];

	/** What was already sent today: { day, digest, counts: { habitId: n } }. */
	@Column({ type: 'jsonb', default: () => "'{}'::jsonb" })
	sent!: Record<string, any>;

	/** The Habits chat was read up to this time (ms). */
	@Column({ type: 'bigint', default: 0, transformer: { to: (v: number) => v, from: (v: string | null) => Number(v) || 0 } })
	readAt!: number;
}
