// src/notifications/expo-push.service.ts
import { Injectable, Logger } from '@nestjs/common';
import type { ExpoPushMessage, ExpoPushTicket } from 'expo-server-sdk';
import { NOTIFICATION_CHANNELS, ChannelVariant } from './notification-channels';

export type ExpoPushPayload = {
  title: string;
  body: string;
  data?: Record<string, any>;
  sound?: string | null;
  /** App icon badge. Send the *total* unread count, not a delta. */
  badge?: number;
  /** Android only — decides importance, sound and heads-up behaviour. */
  channelId?: ChannelVariant;
  /** Replaces the notification with the same tag instead of adding another one. */
  tag?: string;
};

export type ExpoPushSendResult = {
  sent: number;
  invalid: number;
  /** Tokens of phones that no longer have the app — prune from DB. */
  deadTokens: string[];
};

// InvalidCredentials is about our own FCM / APNs keys, so the token itself is still good.
const DEAD_TOKEN_ERRORS = new Set(['DeviceNotRegistered']);
/** Expo asks to wait this long before reading receipts. */
const RECEIPT_DELAY_MS = 15 * 60_000;

@Injectable()
export class ExpoPushService {
  private readonly logger = new Logger(ExpoPushService.name);

  /** Set by PushDeliveryService: a receipt can report a dead phone long after the send. */
  onDeadTokens?: (tokens: string[]) => Promise<void>;

  async sendToTokens(tokens: string[], payload: ExpoPushPayload): Promise<ExpoPushSendResult> {
    const { Expo } = await import('expo-server-sdk');

    const expo = new Expo();

    const validTokens = (tokens ?? []).filter((t) => Expo.isExpoPushToken(t));
    if (!validTokens.length) {
      return { sent: 0, invalid: tokens?.length ?? 0, deadTokens: [] };
    }

    const collapseId =
      payload.tag ??
      (typeof payload.data?.conversationId === 'string'
        ? `chat_${payload.data.conversationId}`
        : typeof payload.data?.itemId === 'string'
          ? `calendar_${payload.data.itemId}`
          : typeof payload.data?.reminderId === 'string'
            ? `reminder_${payload.data.reminderId}`
            : undefined);

    const messages: ExpoPushMessage[] = validTokens.map((to) => ({
      to,
      title: payload.title,
      body: payload.body,
      data: payload.data ?? {},
      // null is the user's choice of no sound, so only a missing value means the default.
      sound: payload.sound === undefined ? 'default' : payload.sound,
      badge: payload.badge,
      priority: 'high',
      channelId: payload.channelId ?? NOTIFICATION_CHANNELS.DEFAULT,
      // Lets the notification break through iOS Focus / Do Not Disturb.
      interruptionLevel: 'time-sensitive',
      ...(collapseId ? { collapseId } : {}),
      ...(payload.tag ? { tag: payload.tag } : {}),
    }));

    let sent = 0;
    const deadTokens: string[] = [];

    const chunks = expo.chunkPushNotifications(messages);
    for (const chunk of chunks) {
      try {
        const tickets = await expo.sendPushNotificationsAsync(chunk);
        this.checkReceiptsLater(tickets, chunk.map((m) => String(m.to)));
        const { accepted, dead } = this.inspectTickets(tickets, chunk.map((m) => String(m.to)));
        sent += accepted;
        deadTokens.push(...dead);
      } catch (err) {
        this.logger.error('[ExpoPush] Failed to send chunk', err);
      }
    }

    return {
      sent,
      invalid: (tokens ?? []).length - validTokens.length,
      deadTokens: [...new Set(deadTokens)],
    };
  }

  /** A ticket only says that Expo took the push; the receipt says whether Apple / Google did. */
  private checkReceiptsLater(tickets: ExpoPushTicket[], chunkTokens: string[]) {
    const tokenOf = new Map<string, string>();
    tickets.forEach((ticket, i) => {
      if (ticket.status === 'ok' && ticket.id) tokenOf.set(ticket.id, chunkTokens[i]);
    });
    if (!tokenOf.size) return;
    setTimeout(() => void this.checkReceipts(tokenOf), RECEIPT_DELAY_MS).unref?.();
  }

  private async checkReceipts(tokenOf: Map<string, string>) {
    try {
      const { Expo } = await import('expo-server-sdk');
      const receipts = await new Expo().getPushNotificationReceiptsAsync([...tokenOf.keys()]);
      const dead: string[] = [];
      for (const [id, receipt] of Object.entries(receipts)) {
        if (receipt.status !== 'error') continue;
        const code = receipt.details?.error ?? 'unknown';
        this.logger.error(`[ExpoPush] Not delivered (${code}): ${receipt.message}`);
        if (DEAD_TOKEN_ERRORS.has(String(code))) dead.push(tokenOf.get(id));
      }
      if (dead.length) await this.onDeadTokens?.(dead);
    } catch (err) {
      this.logger.error('[ExpoPush] Failed to read receipts', err);
    }
  }

  /**
   * Expo answers every message with a ticket. A rejected ticket is the only place
   * where "the push silently never arrived" becomes visible, so log it explicitly
   * and surface dead tokens for DB cleanup.
   */
  private inspectTickets(tickets: ExpoPushTicket[], chunkTokens: string[]) {
    let accepted = 0;
    const dead: string[] = [];

    for (let i = 0; i < tickets.length; i++) {
      const ticket = tickets[i];
      if (ticket.status === 'ok') {
        accepted += 1;
        continue;
      }

      const errCode = ticket.details?.error ?? 'unknown';
      this.logger.error(`[ExpoPush] Ticket rejected (${errCode}): ${ticket.message}`);

      if (DEAD_TOKEN_ERRORS.has(String(errCode))) {
        const tok = chunkTokens[i];
        if (tok) dead.push(tok);
      }
    }

    return { accepted, dead };
  }
}
