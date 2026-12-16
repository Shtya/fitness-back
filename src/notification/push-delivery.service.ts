import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { User } from 'entities/global.entity';
import { LocalTimes, PushDevice } from 'entities/push-device.entity';
import { UserReminderSettings } from 'entities/alert.entity';
import { inQuietHours, isTimeZone, zoneClock } from 'common/occurrences';
import { BadgeService } from './badge.service';
import { ExpoPushService } from './expo-push.service';
import { channelFor, NOTIFICATION_CHANNELS, REMINDER_TONES } from './notification-channels';

export const DEFAULT_ZONE = 'Africa/Cairo';

export type PushKind = 'chat' | 'calendar' | 'reminder' | 'inbox';
type Text = string | ((locale: 'ar' | 'en') => string);

export type Delivery = {
	kind: PushKind;
	title: Text;
	body: Text;
	data?: Record<string, any>;
	/** A push with the tag of a notification that is already on the phone replaces it. */
	tag?: string;
	/** The sound is off for this one, whatever the user's general choice. */
	silent?: boolean;
	/** Rings during quiet hours too. */
	urgent?: boolean;
	/** The alarm this push is for: phones that set it themselves are left out. */
	alarm?: { id: string; at: number };
};

const CHANNEL = {
	chat: NOTIFICATION_CHANNELS.CHAT,
	calendar: NOTIFICATION_CHANNELS.CALENDAR,
	reminder: NOTIFICATION_CHANNELS.REMINDERS,
	inbox: NOTIFICATION_CHANNELS.DEFAULT,
};

const toLocale = (raw: unknown): 'ar' | 'en' => (String(raw ?? '').toLowerCase().startsWith('ar') ? 'ar' : 'en');

function cleanTimes(raw: unknown): LocalTimes {
	const out: LocalTimes = {};
	if (!raw || typeof raw !== 'object') return out;
	for (const [id, times] of Object.entries(raw as Record<string, unknown>).slice(0, 300)) {
		if (Array.isArray(times)) out[id.slice(0, 64)] = times.filter(Number.isInteger).slice(0, 300) as number[];
	}
	return out;
}

/** The one way to a user's phones: it applies their notification settings to every kind of push. */
@Injectable()
export class PushDeliveryService {
	private readonly logger = new Logger(PushDeliveryService.name);

	constructor(
		@InjectRepository(User) private readonly users: Repository<User>,
		@InjectRepository(PushDevice) private readonly devices: Repository<PushDevice>,
		@InjectRepository(UserReminderSettings) private readonly reminderSettings: Repository<UserReminderSettings>,
		private readonly expo: ExpoPushService,
		private readonly badges: BadgeService,
	) {
		this.expo.onDeadTokens = tokens => this.dropTokens(tokens);
	}

	/** The zone the user's alarms are in: the app keeps it equal to the phone's. */
	async zoneOf(userId: string): Promise<string> {
		const row = await this.reminderSettings.findOne({ where: { userId }, select: ['id', 'timezone'] });
		return isTimeZone(row?.timezone) ? row.timezone : DEFAULT_ZONE;
	}

	/** The language of the phone used last, for texts that are written on the server. */
	async localeOf(userId: string): Promise<'ar' | 'en'> {
		const [last] = await this.devices.find({ where: { userId }, order: { updatedAt: 'DESC' }, take: 1 });
		return toLocale(last?.locale);
	}

	async send(userId: string, push: Delivery): Promise<number> {
		const user = await this.users.findOne({ where: { id: userId }, select: ['id', 'expoPushTokens', 'chatSettings'] });
		const tokens = user?.expoPushTokens ?? [];
		const prefs: any = user?.chatSettings ?? {};
		if (!tokens.length || prefs.notificationsEnabled === false) return 0;

		const devices = new Map((await this.devices.find({ where: { token: In(tokens), userId } })).map(d => [d.token, d]));
		const minute = push.alarm ? Math.floor(push.alarm.at / 60_000) : 0;
		const targets = tokens.filter(token => {
			if (!push.alarm) return true;
			const own = push.kind === 'reminder' ? devices.get(token)?.localReminders : devices.get(token)?.localCalendar;
			return !own?.[push.alarm.id]?.includes(minute);
		});
		if (!targets.length) return 0;

		const settings = await this.reminderSettings.findOne({ where: { userId } });
		const quiet = !push.urgent && this.isQuiet(settings);
		const tone = push.kind === 'reminder' && REMINDER_TONES[settings?.soundDefault ?? ''] ? settings!.soundDefault : null;
		const sound = prefs.sound !== false && !push.silent && !quiet;
		const vibration = prefs.vibration !== false && !quiet;
		const badge = prefs.badge === false ? 0 : await this.badges.getTotalBadge(userId);

		// One request for each wording: phones of the same user can be in different languages.
		const groups = new Map<string, { tokens: string[]; locale: 'ar' | 'en'; variants: boolean }>();
		for (const token of targets) {
			const device = devices.get(token);
			const locale = toLocale(device?.locale);
			const variants = !!device?.channelVariants;
			const key = `${locale}${variants}`;
			const group = groups.get(key) ?? { tokens: [], locale, variants };
			group.tokens.push(token);
			groups.set(key, group);
		}

		let sent = 0;
		for (const group of groups.values()) {
			const say = (text: Text) => (typeof text === 'function' ? text(group.locale) : text);
			const result = await this.expo.sendToTokens(group.tokens, {
				title: say(push.title),
				body: say(push.body),
				data: { ...(push.data ?? {}), kind: push.kind, userId },
				sound: !sound ? null : tone && group.variants ? REMINDER_TONES[tone] : 'default',
				badge,
				tag: push.tag,
				channelId: group.variants ? channelFor(CHANNEL[push.kind], { sound, vibration, tone }) : CHANNEL[push.kind],
			});
			sent += result.sent;
			if (result.deadTokens.length) await this.dropTokens(result.deadTokens);
		}
		return sent;
	}

	private isQuiet(settings: UserReminderSettings | null) {
		if (!settings?.quietHoursEnabled) return false;
		const zone = isTimeZone(settings.timezone) ? settings.timezone : DEFAULT_ZONE;
		return inQuietHours(settings.quietHours, zoneClock(zone).parts(Date.now()).timeKey);
	}

	// ── Phones ────────────────────────────────────────────────────────────────

	/** A phone belongs to whoever signed in on it last. */
	async register(userId: string, token: string, info: { platform?: string; locale?: string; channelVariants?: boolean } = {}) {
		await this.users.query(`UPDATE users SET "expoPushTokens" = array_remove("expoPushTokens", $1) WHERE id <> $2 AND $1 = ANY("expoPushTokens")`, [token, userId]);
		await this.users.query(`UPDATE users SET "expoPushTokens" = array_append("expoPushTokens", $1) WHERE id = $2 AND NOT ($1 = ANY("expoPushTokens"))`, [token, userId]);
		if (info.platform === undefined && info.locale === undefined) return;
		const known = await this.devices.findOne({ where: { token } });
		const sameUser = known?.userId === userId;
		await this.devices.save({
			token,
			userId,
			platform: String(info.platform ?? '').slice(0, 16) || null,
			locale: toLocale(info.locale),
			channelVariants: info.channelVariants === true,
			localReminders: sameUser ? known.localReminders : {},
			localCalendar: sameUser ? known.localCalendar : {},
		});
	}

	async setLocalAlarms(userId: string, token: string, reminders: unknown, calendar: unknown) {
		const res = await this.devices.update({ token, userId }, { localReminders: cleanTimes(reminders), localCalendar: cleanTimes(calendar) });
		return { ok: !!res.affected };
	}

	async dropTokens(tokens: string[], userId?: string) {
		for (const token of tokens) {
			const mine = userId ? [token, userId] : [token];
			await this.users.query(`UPDATE users SET "expoPushTokens" = array_remove("expoPushTokens", $1) WHERE $1 = ANY("expoPushTokens")${userId ? ' AND id = $2' : ''}`, mine);
			await this.devices.delete(userId ? { token, userId } : { token });
		}
		if (tokens.length && !userId) this.logger.warn(`Removed ${tokens.length} push token(s)`);
	}
}
