import { Body, Controller, Get, Injectable, Logger, Module, OnModuleInit, Post, Put, Query, Req, UnauthorizedException, UseGuards } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository, TypeOrmModule } from '@nestjs/typeorm';
import { IsArray, IsIn, IsNumber, IsOptional, IsString, Matches, MaxLength, ArrayMaxSize } from 'class-validator';
import { Repository } from 'typeorm';
import { HabitTracker } from 'entities/habit-tracker.entity';
import { JwtAuthGuard } from '../auth/guard/jwt-auth.guard';
import { NotificationModule } from '../notification/notification.module';
import { WebPushService } from '../notification/web-push.service';
import { CARDS_MAX, HABITS_MAX, cleanCard, cleanDay, cleanHabit, mergeById } from './habits.util';
import { appendFeed, dueHabitAlerts, pushText, unreadCount, validZone } from './habits-reminders.util';

/** Production runs with synchronize off: create the table at boot (idempotent, additive). */
const SCHEMA = [
	`CREATE TABLE IF NOT EXISTS habit_trackers (
		id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
		created_at timestamptz NOT NULL DEFAULT now(),
		updated_at timestamptz NOT NULL DEFAULT now(),
		deleted_at timestamptz NULL,
		"userId" uuid NOT NULL,
		habits jsonb NOT NULL DEFAULT '[]'::jsonb,
		cards jsonb NOT NULL DEFAULT '[]'::jsonb,
		"planStart" varchar(10) NOT NULL DEFAULT '',
		CONSTRAINT uq_habit_tracker_user UNIQUE ("userId")
	)`,
	// Habits chat (reminders): its own list, then the feed and what was sent
	`ALTER TABLE habit_trackers ADD COLUMN IF NOT EXISTS routines jsonb NOT NULL DEFAULT '[]'::jsonb`,
	`ALTER TABLE habit_trackers ADD COLUMN IF NOT EXISTS tz varchar(64) NOT NULL DEFAULT ''`,
	`ALTER TABLE habit_trackers ADD COLUMN IF NOT EXISTS lang varchar(5) NOT NULL DEFAULT ''`,
	`ALTER TABLE habit_trackers ADD COLUMN IF NOT EXISTS feed jsonb NOT NULL DEFAULT '[]'::jsonb`,
	`ALTER TABLE habit_trackers ADD COLUMN IF NOT EXISTS sent jsonb NOT NULL DEFAULT '{}'::jsonb`,
	`ALTER TABLE habit_trackers ADD COLUMN IF NOT EXISTS "readAt" bigint NOT NULL DEFAULT 0`,
];

export class HabitsQuery {
	@IsOptional()
	@IsString()
	lang?: string;
}

/** Only what changed: the server merges habits and cards by id. */
export class PutHabitsDto {
	@IsOptional()
	@IsArray()
	@ArrayMaxSize(HABITS_MAX)
	habits?: Record<string, any>[];

	@IsOptional()
	@IsArray()
	@ArrayMaxSize(CARDS_MAX)
	cards?: Record<string, any>[];

	/** The Habits chat's own list (medicines, every-few-days things…), merged by id like habits. */
	@IsOptional()
	@IsArray()
	@ArrayMaxSize(HABITS_MAX)
	routines?: Record<string, any>[];

	@IsOptional()
	@Matches(/^\d{4}-\d{2}-\d{2}$/)
	planStart?: string;

	/** The device's IANA timezone: reminders fire at the habit's time in this zone. */
	@IsOptional()
	@IsString()
	@MaxLength(64)
	tz?: string;

	@IsOptional()
	@IsIn(['ar', 'en'])
	lang?: 'ar' | 'en';
}

export class ReadHabitsDto {
	/** Read up to this time (ms); defaults to now. */
	@IsOptional()
	@IsNumber()
	at?: number;
}

@Injectable()
export class HabitsService implements OnModuleInit {
	private readonly logger = new Logger(HabitsService.name);
	private ticking = false;
	constructor(
		@InjectRepository(HabitTracker) private readonly repo: Repository<HabitTracker>,
		private readonly webPush: WebPushService,
	) {}

	async onModuleInit() {
		try {
			for (const sql of SCHEMA) await this.repo.query(sql);
		} catch (error: any) {
			this.logger.warn(`habit_trackers table not ensured: ${error?.message || error}`);
		}
	}

	private toClient(row: HabitTracker | null) {
		return {
			habits: Array.isArray(row?.habits) ? row!.habits : [],
			cards: Array.isArray(row?.cards) ? row!.cards : [],
			routines: Array.isArray(row?.routines) ? row!.routines : [],
			planStart: row?.planStart || '',
			...this.inboxOf(row),
		};
	}

	private inboxOf(row: HabitTracker | null) {
		const feed = Array.isArray(row?.feed) ? row!.feed : [];
		const readAt = Number(row?.readAt) || 0;
		return { feed, readAt, unread: unreadCount(feed, readAt), tz: row?.tz || '' };
	}

	async get(userId: string) {
		return this.toClient(await this.repo.findOne({ where: { userId } }));
	}

	async inbox(userId: string) {
		return this.inboxOf(await this.repo.findOne({ where: { userId } }));
	}

	async put(userId: string, dto: PutHabitsDto) {
		let row = await this.repo.findOne({ where: { userId } });
		if (!row) row = await this.repo.save(this.repo.create({ userId, habits: [], cards: [], routines: [], planStart: '' }));
		// Only the columns this request changes, so a reminder written meanwhile is not lost.
		const patch: Partial<HabitTracker> = {};
		if (dto.habits) patch.habits = mergeById(row.habits, dto.habits, cleanHabit, HABITS_MAX);
		if (dto.cards) patch.cards = mergeById(row.cards, dto.cards, cleanCard, CARDS_MAX);
		if (dto.routines) patch.routines = mergeById(row.routines, dto.routines, cleanHabit, HABITS_MAX);
		if (dto.planStart && cleanDay(dto.planStart)) patch.planStart = dto.planStart;
		if (dto.tz && validZone(dto.tz)) patch.tz = dto.tz;
		if (dto.lang) patch.lang = dto.lang;
		if (Object.keys(patch).length) await this.repo.update({ id: row.id }, patch as any);
		return this.toClient({ ...row, ...patch } as HabitTracker);
	}

	async read(userId: string, at?: number) {
		const row = await this.repo.findOne({ where: { userId } });
		if (!row) return this.inboxOf(null);
		const readAt = Math.max(Number(row.readAt) || 0, Math.min(Number(at) || Date.now(), Date.now()));
		await this.repo.update({ id: row.id }, { readAt } as any);
		return this.inboxOf({ ...row, readAt } as HabitTracker);
	}

	/** One pass over every Habits chat list with a reminder time (see habits-reminders.util.ts). */
	async tick(now = new Date()) {
		if (this.ticking) return;
		this.ticking = true;
		try {
			const rows = await this.repo
				.createQueryBuilder('t')
				.where(`t.routines::text LIKE '%"time": "%' OR t.routines::text LIKE '%"time":"%'`)
				.getMany();
			for (const row of rows) {
				try {
					await this.tickOne(row, now);
				} catch (error: any) {
					this.logger.warn(`habit reminders for ${row.userId}: ${error?.message || error}`);
				}
			}
		} finally {
			this.ticking = false;
		}
	}

	private async tickOne(row: HabitTracker, now: Date) {
		const due = dueHabitAlerts({ habits: row.routines, sent: row.sent, tz: row.tz, now });
		const sentChanged = JSON.stringify(due.sent) !== JSON.stringify(row.sent || {});
		if (!due.items.length && !sentChanged) return;
		const feed = appendFeed(row.feed, due.items.map(({ push, ...item }) => item), now.getTime());
		// Claim this step only if no other server process got here first (same `sent` as read).
		const result = await this.repo
			.createQueryBuilder()
			.update(HabitTracker)
			.set({ sent: due.sent as any, feed: feed as any })
			.where('id = :id AND sent = CAST(:old AS jsonb)', { id: row.id, old: JSON.stringify(row.sent || {}) })
			.execute();
		if (!result.affected) return;
		const ar = row.lang !== 'en';
		const byId = new Map((row.routines || []).map(h => [String(h.id), h]));
		const unread = unreadCount(feed, Number(row.readAt) || 0);
		for (const item of due.items) {
			if (!item.push) continue;
			const text = pushText(item, ar, byId);
			await this.webPush
				.sendToUser(row.userId, {
					...text,
					url: '/dashboard/whatsapp?tab=chats&habits=1',
					tag: item.kind === 'digest' ? 'habits-digest' : `habit-${item.habitId}`,
					data: { kind: 'habit', habitId: item.habitId || null, feedId: item.id, unread },
				})
				.catch(error => this.logger.warn(`habit push failed: ${error?.message || error}`));
		}
	}
}

@Injectable()
export class HabitsScheduler {
	constructor(private readonly service: HabitsService) {}

	@Cron(CronExpression.EVERY_MINUTE)
	async handleTick() {
		await this.service.tick(new Date());
	}
}

@Controller('habits')
@UseGuards(JwtAuthGuard)
export class HabitsController {
	constructor(private readonly service: HabitsService) {}

	private userId(req: any): string {
		const id = req.user?.id;
		if (!id) throw new UnauthorizedException();
		return String(id);
	}

	@Get()
	get(@Req() req: any, @Query() _query: HabitsQuery) {
		return this.service.get(this.userId(req));
	}

	/** The Habits chat only (feed + unread), for the pinned row's polling. */
	@Get('inbox')
	inbox(@Req() req: any, @Query() _query: HabitsQuery) {
		return this.service.inbox(this.userId(req));
	}

	@Post('read')
	read(@Req() req: any, @Body() body: ReadHabitsDto) {
		return this.service.read(this.userId(req), body?.at);
	}

	@Put()
	put(@Req() req: any, @Body() body: PutHabitsDto) {
		return this.service.put(this.userId(req), body);
	}
}

@Module({
	imports: [TypeOrmModule.forFeature([HabitTracker]), NotificationModule],
	controllers: [HabitsController],
	providers: [HabitsService, HabitsScheduler],
})
export class HabitsModule {}
