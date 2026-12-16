import { Injectable, NotFoundException, ForbiddenException, BadRequestException, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, LessThanOrEqual, Not, Repository, FindOptionsWhere } from 'typeorm';
import { isUUID } from 'class-validator';
import * as webpush from 'web-push';

import { Reminder, UserReminderSettings, PushSubscription, NotificationLog, ReminderSchedule, ScheduleMode, ReminderType, Priority } from 'entities/alert.entity';
import { User } from '../../entities/global.entity';
import { isTimeZone, ringTimes, zoneClock } from '../../common/occurrences';
import { NotificationGateway } from '../notification/notification.gateway';
import { DEFAULT_ZONE, PushDeliveryService } from '../notification/push-delivery.service';
import { PrayerTimesService } from './prayer-times.service';

@Injectable()
export class RemindersService {
	private readonly logger = new Logger(RemindersService.name);

	constructor(
		@InjectRepository(Reminder)
		private readonly remindersRepo: Repository<Reminder>,
		@InjectRepository(UserReminderSettings)
		private readonly settingsRepo: Repository<UserReminderSettings>,
		@InjectRepository(PushSubscription)
		private readonly subsRepo: Repository<PushSubscription>,
		@InjectRepository(NotificationLog)
		private readonly logsRepo: Repository<NotificationLog>,

		@InjectRepository(User)
		private readonly userRepo: Repository<User>,
		private readonly pushDelivery: PushDeliveryService,
		private readonly notificationGateway: NotificationGateway,
		private readonly prayers: PrayerTimesService,
	) {
		const pub = process.env.VAPID_PUBLIC_KEY;
		const priv = process.env.VAPID_PRIVATE_KEY;
		const sub = process.env.PUSH_SUBJECT || 'mailto:admin@example.com';
		if (pub && priv) {
			try {
				webpush.setVapidDetails(sub, pub, priv);
				this.logger.log(`✅ [RemindersService] VAPID keys configured successfully`);
				this.logger.log(`   📌 Public key length: ${pub.length} chars (should be ~87)`);
				this.logger.log(`   📌 Private key length: ${priv.length} chars (should be ~43)`);
				this.logger.log(`   📌 Subject: ${sub}`);
			} catch (vapidError:any) {
				this.logger.error(`❌ [RemindersService] Failed to set VAPID details:`, vapidError.message);
				this.logger.error(`   📌 Public key: ${pub}`);
				this.logger.error(`   📌 Private key length: ${priv.length}`);
			}
		} else {
			this.logger.warn('❌ VAPID keys missing — push endpoints will fail until provided.');
			this.logger.warn(`   VAPID_PUBLIC_KEY: ${pub ? `present (${pub.length} chars)` : 'MISSING'}`);
			this.logger.warn(`   VAPID_PRIVATE_KEY: ${priv ? 'present' : 'MISSING'}`);
		}
	}



	async sendPushToUser(userId: string, payload: Record<string, any>) {
		const subs = await this.subsRepo.find({
			where: { userId },
		});

		this.logger.log(`📤 [sendPushToUser] Found ${subs.length} subscriptions for user ${userId}`);

		if (!subs.length) {
			this.logger.warn(`⚠️ No push subscriptions found for user ${userId}`);
			return [];
		}

		const results: any[] = [];

		// إرسال مباشر بدون التحقق المسبق (لأن التحقق يبطئ العملية)
		// سنتعامل مع الأخطاء أثناء الإرسال
		for (const sub of subs) {
			try {
				this.logger.log(`📤 [sendPushToUser] Sending to subscription ${sub.endpoint?.substring(0, 50)}...`);
				const result = await this.logAndSend(sub, userId, payload);
				results.push(result);
			} catch (error) {
				this.logger.error(`Error sending to subscription ${sub.endpoint}:`, error);
				results.push({
					endpoint: sub.endpoint,
					ok: false,
					error: String(error),
				});
			}
		}

		const successCount = results.filter(r => r.ok).length;
		this.logger.log(`📤 [sendPushToUser] Complete - Success: ${successCount}/${subs.length}`);
		return results;
	}
	private reminderGateway: any = null;
	setReminderGateway(gateway: any) {
		this.reminderGateway = gateway;
	}
	getReminderRepo() {
		return this.remindersRepo;
	}
	getReminderGateway() {
		return this.reminderGateway;
	}



	/** Rings what is due. Anything older than this was missed (the server was down) and only moves on. */
	private static readonly LATE_MS = 10 * 60_000;

	async processDueReminders(now: Date = new Date()) {
		const due = await this.remindersRepo.find({
			where: { isActive: true, isCompleted: false, reminderTime: LessThanOrEqual(new Date(now.getTime() + 5_000)) },
		});
		for (const rem of due) {
			try {
				const at = rem.reminderTime.getTime();
				// The next one after this occurrence, and not in the past.
				const next = await this.nextFor(rem, new Date(Math.max(at, now.getTime()) + 1_000));
				// Whoever moves the time rings it, so two server processes never ring the same one.
				const claimed = await this.remindersRepo.update({ id: rem.id, reminderTime: rem.reminderTime }, { reminderTime: next });
				if (!claimed.affected || now.getTime() - at > RemindersService.LATE_MS) continue;
				await this.ring(rem, at);
			} catch (err) {
				this.logger.error(`Failed to process reminder ${rem.id}:`, err);
			}
		}
		// Prayer times that could not be read, and reminders an older version left without a time.
		if (now.getMinutes() % 30 === 7) await this.fillMissingTimes(now);
	}

	private async ring(rem: Reminder, at: number) {
		const minute = Math.floor(at / 60_000);
		try {
			this.reminderGateway?.sendReminderToUser(rem.userId, { ...rem, at: new Date(at).toISOString() });
		} catch (err) {
			this.logger.error(`WebSocket send failed for reminder ${rem.id}:`, err);
		}
		await this.pushDelivery.send(rem.userId, {
			kind: 'reminder',
			title: rem.title || (l => (l === 'ar' ? 'تذكير' : 'Reminder')),
			body: rem.description || (l => (l === 'ar' ? 'حان وقت التذكير' : 'It is time')),
			data: { type: 'reminder', reminderId: rem.id, at: minute * 60_000 },
			tag: `reminder_${rem.id}_${minute}`,
			urgent: rem.priority === Priority.HIGH,
			alarm: { id: rem.id, at },
		});
	}

	private async fillMissingTimes(now: Date) {
		const rows = await this.remindersRepo.find({
			where: { isActive: true, isCompleted: false, reminderTime: IsNull(), schedule: { mode: Not(ScheduleMode.ONCE) } },
		});
		for (const rem of rows) {
			const next = await this.nextFor(rem, now).catch(() => null);
			if (next) await this.remindersRepo.update({ id: rem.id, reminderTime: IsNull() }, { reminderTime: next });
		}
	}

	/** The next ring in the user's own zone (the app keeps it equal to the phone's). */
	private async nextFor(rem: Reminder, from: Date): Promise<Date | null> {
		const settings = await this.settingsRepo.findOne({ where: { userId: rem.userId } });
		const zone = [settings?.timezone, rem.schedule?.timezone].find(isTimeZone) ?? DEFAULT_ZONE;
		const clock = zoneClock(zone);
		const [at] = ringTimes(rem.schedule, {
			from: from.getTime(),
			clock,
			anchor: rem.createdAt ? clock.parts(new Date(rem.createdAt).getTime()).dateKey : undefined,
			prayerTime: rem.schedule?.mode === ScheduleMode.PRAYER ? await this.prayers.around(settings?.city, settings?.country, from) : undefined,
		});
		return at ? new Date(at) : null;
	}

	private changed(userId: string) {
		this.notificationGateway.emitToUser(userId, 'reminders_changed');
	}

	private async getReminderOrThrow(userId: string, id: string) {
		const rem = await this.remindersRepo.findOne({ where: { id, userId } });
		if (!rem) throw new NotFoundException('Reminder not found');
		return rem;
	}

	private ensureOwner(rem: Reminder, userId: string) {
		if (rem.userId !== userId) throw new ForbiddenException('Forbidden');
	}

	async sendNow(userId: string, dto: any) {
		let title = dto.title ?? 'Reminder';
		let body = dto.body ?? '';
		let icon = dto.icon ?? '/icons/bell.svg';
		let url = dto.url ?? '/';
		let data = dto.data ?? {};
		let requireInteraction = !!dto.requireInteraction;
		let reminderId: string | null = null;

		if (dto.reminderId) {
			const rem = await this.remindersRepo.findOne({
				where: { id: dto.reminderId, userId },
			});
			if (!rem) throw new NotFoundException('Reminder not found');
			reminderId = rem.id;

			title = rem.title ?? title;
			body = rem.description ?? body;
			data = {
				...data,
				reminderId: rem.id,
				type: rem.type ?? ReminderType.CUSTOM,
			};
		}

		const payload = {
			title,
			body,
			icon,
			url,
			data,
			requireInteraction,
			reminderId,
		};

		if (dto.subscriptionId) {
			return this.sendPushToSpecificSubs(userId, [dto.subscriptionId], payload);
		}

		// تحقق من وجود اشتراكات قبل الإرسال
		const subs = await this.subsRepo.find({
			where: { userId },
		});

		if (!subs.length) {
			this.logger.warn(`⚠️ No push subscriptions found for user ${userId} - cannot send push notification`);
			return {
				success: false,
				message: 'No push subscriptions found for this user',
				subscriptionsCount: 0,
			};
		}

		const results = await this.sendPushToUser(userId, payload);

		return {
			success: true,
			subscriptionsCount: subs.length,
			results,
		};
	}

	async list(
		userId: string,
		q: {
			active?: boolean;
			completed?: boolean;
			type?: string;
			fromDate?: string;
			toDate?: string;
		},
	) {
		const where: FindOptionsWhere<Reminder> = { userId };

		if (typeof q.active === 'boolean') (where as any).isActive = q.active;
		if (typeof q.completed === 'boolean') (where as any).isCompleted = q.completed;
		if (q.type) (where as any).type = q.type as any;

		const list = await this.remindersRepo.find({
			where,
			order: { createdAt: 'DESC' },
		});

		if (q.fromDate || q.toDate) {
			const from = q.fromDate ? new Date(q.fromDate) : null;
			const to = q.toDate ? new Date(q.toDate) : null;
			return list.filter(r => {
				const s = r.schedule;
				const start = s.startDate ? new Date(s.startDate + 'T00:00:00') : null;
				const end = s.endDate ? new Date(s.endDate + 'T23:59:59') : null;

				if (from && end && end < from) return false;
				if (to && start && start > to) return false;
				return true;
			});
		}
		return list;
	}

	// داخل class RemindersService
	async getDueRemindersForUser(userId: string, now: Date = new Date()) {
		const pastWindowMs = 30_000;  // نفس النافذة بتاعة processDueReminders
		const futureWindowMs = 60_000;

		// نجيب الـ reminders النشطة وغير المكتملة للمستخدم فقط
		const active = await this.remindersRepo.find({
			where: { userId, isActive: true, isCompleted: false },
		});

		const due: Reminder[] = [];

		for (const rem of active) {
			const diff = rem.reminderTime ? rem.reminderTime.getTime() - now.getTime() : NaN;
			if (diff >= -pastWindowMs && diff <= futureWindowMs) due.push(rem);
		}

		// هنرجع الـ entities نفسها، والـ frontend يقدر يحولها بـ apiToUiReminder لو حب
		return due.map(rem => ({
			id: rem.id,
			title: rem.title,
			description: rem.description,
			type: rem.type,
			priority: rem.priority,
			schedule: rem.schedule,
			soundSettings: rem.soundSettings,
			isActive: rem.isActive,
			isCompleted: rem.isCompleted,
			reminderTime: rem.reminderTime,
			createdAt: rem.createdAt,
			updatedAt: rem.updatedAt,
			metrics: rem.metrics,
		}));
	}

	async get(userId: string, id: string) {
		return this.getReminderOrThrow(userId, id);
	}

	async create(userId: string, dto: any) {
		// The app names its reminders itself, so one made offline can be sent again without a copy.
		const id = isUUID(dto?.id) ? String(dto.id) : undefined;
		if (id) {
			const known = await this.remindersRepo.findOne({ where: { id } });
			if (known) return this.update(userId, id, dto);
		}
		const schedule: ReminderSchedule = {
			mode: dto.schedule.mode ?? ScheduleMode.DAILY,
			times: dto.schedule.times ?? [],
			daysOfWeek: dto.schedule.daysOfWeek ?? [],
			interval: dto.schedule.interval ?? null,
			prayer: dto.schedule.prayer ?? null,
			startDate: dto.schedule.startDate ?? null,
			endDate: dto.schedule.endDate ?? null,
			timezone: dto.schedule.timezone ?? 'Africa/Cairo',
			exdates: dto.schedule.exdates ?? [],
			rrule: dto.schedule.rrule ?? '',
		};

		const rem = this.remindersRepo.create({
			...(id ? { id } : {}),
			userId,
			type: dto.type ?? ReminderType.CUSTOM,
			title: dto.title,
			description: dto.notes ?? null,
			priority: dto.priority ?? Priority.NORMAL,
			schedule,
			soundSettings: {
				id: dto.sound?.id ?? 'chime',
				volume: typeof dto.sound?.volume === 'number' ? dto.sound.volume : 0.8,
			},
			reminderTime: dto.reminderTime ? new Date(dto.reminderTime) : null,
			isActive: dto.active ?? true,
			isCompleted: dto.completed ?? false,
			metrics: {
				streak: 0,
				doneCount: 0,
				skipCount: 0,
				lastAckAt: null,
			},
		});

		// لو reminderTime مش مبعوت، نحاول نحسب أول occurrence
		if (!rem.reminderTime) {
			rem.reminderTime = await this.nextFor(rem, new Date());
		}

		const saved = await this.remindersRepo.save(rem);
		this.changed(userId);
		return saved;
	}

	async update(userId: string, id: string, dto: any) {
		const rem = await this.getReminderOrThrow(userId, id);
		this.ensureOwner(rem, userId);

		if (dto.title !== undefined) rem.title = dto.title;
		if (dto.notes !== undefined) rem.description = dto.notes;
		if (dto.type !== undefined) rem.type = dto.type;
		if (dto.priority !== undefined) rem.priority = dto.priority;
		if (dto.active !== undefined) rem.isActive = dto.active;
		if (dto.completed !== undefined) rem.isCompleted = dto.completed;

		if (dto.sound) {
			rem.soundSettings = {
				id: dto.sound.id ?? rem.soundSettings.id,
				volume: typeof dto.sound.volume === 'number' ? dto.sound.volume : rem.soundSettings.volume,
			};
		}

		if (dto.schedule) {
			rem.schedule = {
				...rem.schedule,
				mode: dto.schedule.mode ?? rem.schedule.mode,
				times: dto.schedule.times ?? rem.schedule.times,
				daysOfWeek: dto.schedule.daysOfWeek ?? rem.schedule.daysOfWeek,
				interval: dto.schedule.interval !== undefined ? dto.schedule.interval : rem.schedule.interval,
				prayer: dto.schedule.prayer !== undefined ? dto.schedule.prayer : rem.schedule.prayer,
				startDate: dto.schedule.startDate ?? rem.schedule.startDate ?? null,
				endDate: dto.schedule.endDate !== undefined ? dto.schedule.endDate : rem.schedule.endDate,
				timezone: dto.schedule.timezone ?? rem.schedule.timezone ?? 'Africa/Cairo',
				exdates: dto.schedule.exdates ?? rem.schedule.exdates,
				rrule: dto.schedule.rrule ?? rem.schedule.rrule,
			};
		}

		if (dto.reminderTime !== undefined) {
			rem.reminderTime = dto.reminderTime ? new Date(dto.reminderTime) : null;
		} else {
			// إعادة حساب الـ reminderTime لو الجدول اتغيّر
			rem.reminderTime = await this.nextFor(rem, new Date());
		}

		const saved = await this.remindersRepo.save(rem);
		this.changed(userId);
		return saved;
	}

	async remove(userId: string, id: string) {
		const rem = await this.getReminderOrThrow(userId, id);
		this.ensureOwner(rem, userId);
		await this.remindersRepo.remove(rem);
		this.changed(userId);
		return { ok: true };
	}

	async toggle(userId: string, id: string) {
		const rem = await this.getReminderOrThrow(userId, id);
		this.ensureOwner(rem, userId);
		rem.isActive = !rem.isActive;
		if (rem.isActive) {
			rem.isCompleted = false;
			rem.reminderTime = await this.nextFor(rem, new Date());
		}
		const saved = await this.remindersRepo.save(rem);
		this.changed(userId);
		return saved;
	}

	/**
	 * Done for this time. Only a one-time reminder is finished by it; the others ring again.
	 * `at` is when the user pressed it: the same press sent twice counts once.
	 */
	async complete(userId: string, id: string, at?: string) {
		const rem = await this.getReminderOrThrow(userId, id);
		this.ensureOwner(rem, userId);
		const pressed = at && !Number.isNaN(Date.parse(at)) ? new Date(Math.min(Date.parse(at), Date.now())) : new Date();
		const last = rem.metrics?.lastAckAt ? new Date(rem.metrics.lastAckAt).getTime() : 0;
		if (at && last >= pressed.getTime()) return rem;

		if (rem.schedule?.mode === ScheduleMode.ONCE) rem.isCompleted = true;
		else if (rem.isActive) rem.reminderTime = await this.nextFor(rem, new Date());
		rem.metrics = {
			...rem.metrics,
			doneCount: (rem.metrics?.doneCount ?? 0) + 1,
			lastAckAt: pressed,
			streak: (rem.metrics?.streak ?? 0) + 1,
			skipCount: rem.metrics?.skipCount ?? 0,
		};
		const saved = await this.remindersRepo.save(rem);
		this.changed(userId);
		return saved;
	}

	/** `until` is for a snooze that was pressed offline: the time it asked for may be near or gone. */
	async snooze(userId: string, id: string, minutes: number, until?: string) {
		const wanted = until ? Date.parse(until) : NaN;
		if (Number.isNaN(wanted) && (!Number.isFinite(minutes) || minutes <= 0)) {
			throw new BadRequestException('minutes must be > 0');
		}
		const rem = await this.getReminderOrThrow(userId, id);
		this.ensureOwner(rem, userId);

		const next = Number.isNaN(wanted) ? Date.now() + minutes * 60_000 : wanted;
		if (next <= Date.now()) return rem;
		if (rem.reminderTime?.getTime() === next) return rem;
		rem.isActive = true;
		rem.isCompleted = false;
		rem.reminderTime = new Date(next);
		rem.metrics = {
			...rem.metrics,
			skipCount: (rem.metrics?.skipCount ?? 0) + 1,
		};
		const saved = await this.remindersRepo.save(rem);
		this.changed(userId);
		return saved;
	}

	/** "HH:MM" of each prayer by day, so the phone can ring without network. */
	async prayerTimes(userId: string) {
		const s = await this.getUserSettings(userId);
		const table = await this.prayers.table(s.city, s.country, new Date());
		const names = ['Fajr', 'Sunrise', 'Dhuhr', 'Asr', 'Maghrib', 'Isha'];
		const days = Object.entries(table).map(([day, t]) => [day, Object.fromEntries(names.filter(n => t[n]).map(n => [n, String(t[n]).slice(0, 5)]))]);
		return { city: s.city, country: s.country, days: Object.fromEntries(days) };
	}

	async getUserSettings(userId: string) {
		let s = await this.settingsRepo.findOne({ where: { userId } });
		if (!s) {
			s = this.settingsRepo.create({
				userId,
				timezone: 'Africa/Cairo',
				city: 'Cairo',
				country: 'Egypt',
				defaultSnooze: 10,
				quietHours: { start: '10:00 PM', end: '07:00 AM' },
				priorityDefault: 'normal',
				soundDefault: 'chime',
			});
			s = await this.settingsRepo.save(s);
		}
		return s;
	}

	async updateUserSettings(userId: string, patch: any) {
		const s = await this.getUserSettings(userId);
		const before = `${s.timezone}|${s.city}|${s.country}`;
		Object.assign(s, patch || {}, { id: s.id, userId });
		if (!isTimeZone(s.timezone)) s.timezone = before.split('|')[0];
		const saved = await this.settingsRepo.save(s);
		// "9 in the morning" is another moment in another zone.
		if (`${saved.timezone}|${saved.city}|${saved.country}` !== before) {
			const now = new Date();
			for (const rem of await this.remindersRepo.find({ where: { userId, isActive: true, isCompleted: false } })) {
				const next = await this.nextFor(rem, now);
				if (next?.getTime() !== rem.reminderTime?.getTime()) await this.remindersRepo.update(rem.id, { reminderTime: next });
			}
			this.changed(userId);
		}
		return saved;
	}

	getVapidPublicKey() {
		const key = process.env.VAPID_PUBLIC_KEY;
		if (!key) {
			throw new BadRequestException('VAPID_PUBLIC_KEY not set');
		}

		const cleaned = key.trim();
		if (cleaned.length < 80 || cleaned.length > 90) {
			this.logger.warn(`VAPID_PUBLIC_KEY length is ${cleaned.length}, expected ~87 characters`);
		}

		return { publicKey: cleaned };
	}

	async subscribePush(
		userId: string | null,
		body: {
			endpoint: string;
			keys: { p256dh: string; auth: string };
			expirationTime?: string | null;
		},
		ua?: string,
		ip?: string,
	) {
		this.logger.log(`📝 [subscribePush] Received subscription from userId: ${userId}`);
		this.logger.log(`📝 [subscribePush] User-Agent: ${ua?.substring(0, 50) || 'unknown'}...`);

		if (!body?.endpoint || !body?.keys?.p256dh || !body?.keys?.auth) {
			this.logger.error('❌ [subscribePush] Invalid subscription data received', { body });
			throw new BadRequestException('Invalid subscription');
		}

		this.logger.log(`📝 [subscribePush] Endpoint: ${body.endpoint.substring(0, 50)}...`);
		this.logger.log(`📝 [subscribePush] P256DH: ${body.keys.p256dh.substring(0, 20)}... (length: ${body.keys.p256dh.length})`);
		this.logger.log(`📝 [subscribePush] Auth: ${body.keys.auth.substring(0, 20)}... (length: ${body.keys.auth.length})`);

		let found = await this.subsRepo.findOne({
			where: { endpoint: body.endpoint },
		});

		if (!found) {
			this.logger.log(`📝 [subscribePush] Creating NEW subscription for user ${userId}`);
			found = this.subsRepo.create({
				userId: userId || null,
				endpoint: body.endpoint,
				p256dh: body.keys.p256dh,
				auth: body.keys.auth,
				expirationTime: body.expirationTime ? new Date(body.expirationTime) : null,
				userAgent: ua || null,
				ipAddress: ip || null,
				failures: 0,
			});
		} else {
			// دائماً نحدث userId إذا كان موجوداً (حتى لو كان مختلفاً)
			if (userId) {
				if (found.userId !== userId) {
					this.logger.log(`📝 [subscribePush] Updating subscription from user ${found.userId} to ${userId}`);
					found.userId = userId;
				} else {
					this.logger.log(`✅ [subscribePush] Subscription already linked to user ${userId}`);
				}
			}

			this.logger.log(`📝 [subscribePush] Updating EXISTING subscription`);
			found.p256dh = body.keys.p256dh;
			found.auth = body.keys.auth;
			found.userAgent = ua || found.userAgent;
			found.ipAddress = ip || found.ipAddress;
			found.failures = 0; // Reset failures when subscription is updated
		}

		try {
			const saved = await this.subsRepo.save(found);
			this.logger.log(`✅ [subscribePush] Subscription saved successfully, ID: ${saved.id}`);
			return { ok: true, subscriptionId: saved.id };
		} catch (saveError:any) {
			this.logger.error(`❌ [subscribePush] Failed to save subscription:`, saveError.message);
			throw new BadRequestException(`Failed to save subscription: ${saveError.message}`);
		}
	}

	private async logAndSend(sub: PushSubscription, userId: string | null, payload: Record<string, any>) {
		let log: any = this.logsRepo.create({
			userId,
			reminderId: payload?.reminderId || null,
			status: 'queued',
			payload,
			error: null,
			sentAt: null,
		});
		log = await this.logsRepo.save(log);

		try {
			this.logger.log(`🔔 [logAndSend] Starting push send for subscription: ${sub.endpoint?.substring(0, 50)}...`);
			this.logger.log(`🔔 [logAndSend] P256DH exists: ${!!sub.p256dh}, Auth exists: ${!!sub.auth}`);

			// حسب dev.to article: يجب أن يكون payload في تنسيق { notification: { ... } }
			// لكن web-push library يقبل أيضاً التنسيق المباشر
			// سنستخدم التنسيق المباشر لأنه أبسط وأكثر توافقاً
			const notificationPayload = {
				title: payload.title || 'Reminder',
				body: payload.body || payload.description || '',
				icon: payload.icon || '/icons/bell.svg',
				badge: '/icons/badge.svg',
				data: {
					...(payload.data || {}),
					reminderId: payload.reminderId || null,
					url: payload.url || '/dashboard/reminders',
				},
				requireInteraction: payload.requireInteraction !== false,
				vibrate: [200, 100, 200],
				tag: `reminder-${payload.reminderId || Date.now()}`,
			};

			this.logger.log(`🔔 [logAndSend] Notification payload stringified: ${JSON.stringify(notificationPayload).substring(0, 100)}...`);
			this.logger.log(`🔔 [logAndSend] Calling webpush.sendNotification...`);

			const res = await webpush.sendNotification(
				{
					endpoint: sub.endpoint,
					keys: {
						p256dh: sub.p256dh,
						auth: sub.auth,
					},
				} as any,
				JSON.stringify(notificationPayload),
				{
					TTL: 86400, // 24 hours - ensures notification is delivered even if device is offline
					urgency: 'high',
				},
			);

			this.logger.log(`✅ [logAndSend] Push sent successfully! Status code: ${res.statusCode}`);

			sub.lastSentAt = new Date();
			sub.failures = 0; // Reset failures on success
			await this.subsRepo.save(sub);

			log.status = 'sent';
			log.sentAt = new Date();
			await this.logsRepo.save(log);

			return { endpoint: sub.endpoint, ok: true, status: res.statusCode };
		} catch (err: any) {
			this.logger.error(`❌ [logAndSend] Push FAILED for ${sub.endpoint?.substring(0, 50)}...`, {
				statusCode: err?.statusCode,
				message: err?.message,
				endpoint: err?.endpoint,
				fullError: String(err),
			});

			sub.failures = (sub.failures ?? 0) + 1;
			await this.subsRepo.save(sub);

			log.status = 'failed';
			log.error = {
				code: err?.statusCode,
				message: String(err?.message || err),
				endpoint: err?.endpoint as any,
			};
			await this.logsRepo.save(log);

			// حذف الاشتراكات المنتهية أو غير الصالحة
			if (err?.statusCode === 404 || err?.statusCode === 410 || err?.statusCode === 403) {
				this.logger.warn(`Removing invalid subscription: ${sub.endpoint} (status: ${err?.statusCode})`);
				await this.subsRepo.remove(sub);
			}

			return {
				endpoint: sub.endpoint,
				ok: false,
				status: err?.statusCode,
				error: err?.message,
			};
		}
	}

	async sendPushToSpecificSubs(userId: string, subscriptionIds: string[], payload: Record<string, any>) {
		const subs = await this.subsRepo.findByIds(subscriptionIds);
		if (!subs.length) return [];

		const results: any[] = [];
		for (const s of subs) {
			results.push(await this.logAndSend(s, userId, payload));
		}
		return results;
	}
}
