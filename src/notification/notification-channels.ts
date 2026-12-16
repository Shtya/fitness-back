/**
 * Android notification channel ids.
 * Must stay in sync with `mobile/helpers/NotificationService.js` — a payload that
 * references an unknown channel falls back to the OS default channel, which has
 * DEFAULT importance and therefore never produces a heads-up / lockscreen popup.
 */
export const NOTIFICATION_CHANNELS = {
  DEFAULT: 'so7bafit_default',
  CHAT: 'so7bafit_chat',
  CALENDAR: 'so7bafit_calendar',
  REMINDERS: 'so7bafit_reminders',
} as const;

export type NotificationChannelId = (typeof NOTIFICATION_CHANNELS)[keyof typeof NOTIFICATION_CHANNELS];

/** The sound of reminders the user chose, for phones that have it (files in the app). "chime" is the phone's own. */
export const REMINDER_TONES: Record<string, string> = { soft: 'reminder_soft.wav', drop: 'reminder_drop.wav' };

/** "", "_silent", "_still" or "_silent_still": Android fixes the sound and vibration of a channel for good. */
export type ChannelVariant = `${NotificationChannelId}${'' | '_soft' | '_drop' | '_silent'}${'' | '_still'}`;

export const channelFor = (id: NotificationChannelId, { sound, vibration, tone }: { sound: boolean; vibration: boolean; tone?: string | null }) =>
  `${id}${sound && tone ? `_${tone}` : ''}${sound ? '' : '_silent'}${vibration ? '' : '_still'}` as ChannelVariant;
