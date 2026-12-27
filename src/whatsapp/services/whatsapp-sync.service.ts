import {
	BadGatewayException,
	BadRequestException,
	ForbiddenException,
	HttpException,
	Injectable,
	Logger,
	NotFoundException,
	OnModuleDestroy,
	OnModuleInit,
	Optional,
	ServiceUnavailableException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { WhatsAppInboxCacheService } from './whatsapp-inbox-cache.service';
import { normalizePhoneKey } from '../utils/whatsapp-phone-key';
import { randomUUID } from 'crypto';
import { isUUID } from 'class-validator';
import { promises as fs } from 'fs';
import * as path from 'path';
import { In, IsNull, MoreThan, Repository, SelectQueryBuilder } from 'typeorm';
import { NotificationAudience, NotificationType, User } from '../../../entities/global.entity';
import { NotificationService } from '../../notification/notification.service';
import {
	WhatsAppAccount,
	WhatsAppContact,
	WhatsAppConversation,
	WhatsAppConversationNote,
	WhatsAppConversationPreference,
	WhatsAppConversationType,
	WhatsAppGroup,
	WhatsAppGroupParticipant,
	WhatsAppMessage,
	WhatsAppMessageAttachment,
	WhatsAppMessageDirection,
	WhatsAppMessageReaction,
	WhatsAppMessageReceipt,
	WhatsAppMessageStatus,
} from '../entities/whatsapp.entity';
import {
	ConversationEventScope,
	WhatsAppGateway,
} from '../gateways/whatsapp.gateway';
import {
	NormalizedWhatsAppMessage,
	NormalizedWhatsAppParticipantReceipt,
	WhatsAppEmbeddedQuote,
	WhatsAppProvider,
	WhatsAppProviderEvent,
	WhatsAppSendQuoteOptions,
} from '../providers/whatsapp-provider';
import { REPAIR_INBOX_ORDER_SQL, shouldAdvanceLastMessageAt } from '../utils/whatsapp-inbox-order';
import { matchConversationSearch, onlyConversationsWithMessages, escapeLike } from '../utils/whatsapp-inbox-visibility';
import { sanitizeBaileysWaMessage } from '../utils/baileys-media-raw';
import { rereadUnsupportedRaw, unreadableContentForStorage } from '../providers/baileys.provider';
import { type WhatsAppRichImage, richImageAttachments } from '../utils/whatsapp-message-kinds';
import {
	buildWhatsAppGroupReceiptView,
	whatsAppReceiptBaseKey,
} from '../utils/whatsapp-group-receipts';
import { sanitizeWhatsAppOutboundMentions } from '../utils/whatsapp-outbound-mentions';
import {
	isStatusReactionText,
	STATUS_LIKE_EMOJI,
	statusActorKey,
	statusQuoteFromContextInfo,
} from '../utils/whatsapp-status-interactions';
import { TtlCacheStore } from '../utils/ttl-cache-store';
import { extractWhatsAppLocation, mergeLocationIntoRaw } from '../utils/whatsapp-location';
import {
	decodeProviderMedia,
	isIncompleteChatImageDownload,
	readFileHeader,
} from '../utils/whatsapp-media-decode';
import {
	mediaDownloadOutcome,
	mediaDownloadRetryDelayMs,
	redactMediaLog,
} from '../utils/whatsapp-media-download-policy';
import {
	commitConvertedVoiceOgg,
	ensureWhatsAppVoiceOgg,
	isValidWhatsAppVoiceOggFile,
	probeAudioSeconds,
	WHATSAPP_VOICE_MIME,
} from '../utils/whatsapp-voice-ogg';
import { WhatsAppAccessService } from './whatsapp-access.service';
import { WhatsAppAuditService } from './whatsapp-audit.service';
import { WhatsAppContactPresenceService, expandPresenceSubscribeIds } from './whatsapp-contact-presence.service';
import { WhatsAppTypingAttemptsService } from './whatsapp-typing-attempts.service';
import { WhatsAppPersistDeadLetterService } from './whatsapp-persist-dead-letter.service';
import { WhatsAppProviderManagerService } from './whatsapp-provider-manager.service';
import { WhatsAppStatusService } from './whatsapp-status.service';
import {
	providerChatActivityMs as providerChatActivityMsFromChat,
	providerChatMessageActivityMs,
	whatsAppTimestampToDate,
} from '../utils/whatsapp-time';
import { getWhatsAppPrivacySettings } from '../utils/whatsapp-privacy';
import { prepareMessagesForClient, toWhatsAppClientUser } from '../utils/whatsapp-client-payload';
import { resolveOutgoingDisplayFileName } from '../utils/whatsapp-display-file-name';
import { isWhatsAppViewOnceQuoted, isWhatsAppViewOnceRaw } from '../utils/whatsapp-view-once';
import { shouldSkipFreshProviderSync } from '../utils/whatsapp-sync-policy';
import {
	WHATSAPP_EDIT_WINDOW_MINUTES,
	appendWhatsAppEditHistory,
	isWithinWhatsAppEditWindow,
	whatsAppEditSource,
} from '../utils/whatsapp-message-edits';
import { whatsAppParticipantAliases } from '../utils/whatsapp-presence-normalize';
import {
	isWeakWhatsAppContactName,
	preferWhatsAppContactName,
	resolveWhatsAppContactLabel,
} from '../utils/whatsapp-contact-name';
import {
	contactSliceFromProviderRaw,
	enrichContactMessageNormalized,
	extractSharedContactFromRaw,
	isContactMessageType,
	looksLikeWhatsAppJid,
	mergeContactIntoPersistableRaw,
	needsContactHydration,
} from '../utils/whatsapp-contact';
import {
	buildInboundSenderReceiptView,
	buildWhatsAppMessageAckInfo,
} from '../utils/whatsapp-message-info';
import {
	assigneeUnreadByConversation,
	assigneeUnreadSql,
	bumpAssigneeUnread,
	getAssigneeUnread,
	setAssigneeUnread,
} from '../utils/whatsapp-assignee-unread';

function hasChatVisibleContent(normalized: Partial<NormalizedWhatsAppMessage> | null | undefined) {
	// Deleted before we got it: no content, shown as "This message was deleted".
	if (normalized?.deletedMode) return true;
	const text = String(normalized?.text || '')
		.replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\u00AD]/g, '')
		.trim();
	if (text) return true;
	if (normalized?.attachments?.length) return true;
	const type = String(normalized?.type || '').toLowerCase();
	return [
		'image',
		'video',
		'audio',
		'ptt',
		'voice',
		'document',
		'sticker',
		'location',
		'live_location',
		'contact',
		'poll',
		'view_once',
		// a message kind we cannot show yet: kept so the chat shows it as an error card
		'unsupported',
		// WhatsApp's own notice (history shared…), shown as a centred note
		'notice',
	].includes(type);
}

function sniffAudioMime(buffer: Buffer): string | null {
	if (!buffer || buffer.length < 4) return null;
	if (buffer.subarray(0, 4).toString('ascii') === 'OggS') return 'audio/ogg';
	if (buffer.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) {
		return 'audio/webm';
	}
	if (
		buffer.subarray(0, 3).toString('ascii') === 'ID3' ||
		(buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0)
	) {
		return 'audio/mpeg';
	}
	if (buffer.length >= 8 && buffer.subarray(4, 8).toString('ascii') === 'ftyp') {
		return 'audio/mp4';
	}
	return null;
}

/** Covers every magic-byte sniffer and the 64/256-byte floors in isValidAudioBuffer. */
const MEDIA_HEADER_BYTES = 256;

function isValidAudioBuffer(buffer: Buffer, mimeType?: string | null) {
	if (buffer.length < 64) return false;
	// Prefer magic-byte sniffing — WhatsApp often stores ogg/opus under a mismatched mime.
	if (sniffAudioMime(buffer)) return true;
	const mime = String(mimeType || '').toLowerCase();
	if (!mime || mime.includes('octet-stream') || mime === 'application/ogg') {
		return buffer.length >= 64;
	}
	if (mime.includes('ogg')) return buffer.subarray(0, 4).toString('ascii') === 'OggS';
	if (mime.includes('webm')) {
		return buffer.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
	}
	if (mime.includes('mpeg') || mime.includes('mp3')) {
		return (
			buffer.subarray(0, 3).toString('ascii') === 'ID3' ||
			(buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0)
		);
	}
	if (mime.includes('mp4') || mime.includes('m4a')) {
		return buffer.subarray(4, 8).toString('ascii') === 'ftyp';
	}
	return buffer.length >= 256;
}

/** Guess MIME from filename/extension so CRM outbound media is not sent as generic documents. */
function guessMimeFromPath(filePath: string, fallbackType?: string | null): string | null {
	const lower = String(filePath || '').toLowerCase();
	if (lower.endsWith('.ogg') || lower.endsWith('.opus')) return 'audio/ogg; codecs=opus';
	if (lower.endsWith('.webm')) return 'audio/webm; codecs=opus';
	if (lower.endsWith('.mp3')) return 'audio/mpeg';
	if (lower.endsWith('.m4a')) return 'audio/mp4';
	if (lower.endsWith('.wav')) return 'audio/wav';
	if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
	if (lower.endsWith('.png')) return 'image/png';
	if (lower.endsWith('.webp')) return 'image/webp';
	if (lower.endsWith('.gif')) return 'image/gif';
	if (lower.endsWith('.mp4')) return 'video/mp4';
	if (lower.endsWith('.mov')) return 'video/quicktime';
	if (lower.endsWith('.pdf')) return 'application/pdf';
	// The real type, so the receiver's phone opens it in the browser. We only serve it as a download.
	if (/\.html?$/.test(lower)) return 'text/html';
	const kind = String(fallbackType || '').toLowerCase();
	if (kind === 'image') return 'image/jpeg';
	if (kind === 'sticker') return 'image/webp';
	if (kind === 'video') return 'video/mp4';
	if (kind === 'voice' || kind === 'audio' || kind === 'ptt') return 'audio/ogg; codecs=opus';
	return null;
}

const MAX_MEDIA_FILE_STEM = 80;

/**
 * ASCII-only on-disk name. Capped because non-Latin names (Arabic captions,
 * emoji) otherwise expand to hundreds of `_` and exceed the 255-byte filename
 * limit (ENAMETOOLONG), which makes the media permanently undownloadable.
 */
export function toSafeMediaFileName(
	fileName: string | null | undefined,
	fallback = 'attachment',
): string {
	const base = path.basename(String(fileName || ''));
	const rawExt = path.extname(base);
	const ext = /^\.[a-zA-Z0-9]{1,10}$/.test(rawExt) ? rawExt : '';
	const stem = (ext ? base.slice(0, -ext.length) : base)
		.replace(/[^a-zA-Z0-9._-]/g, '_')
		.replace(/_{2,}/g, '_')
		.replace(/^[._]+|[._]+$/g, '')
		.slice(0, MAX_MEDIA_FILE_STEM);
	return `${stem || fallback}${ext}`;
}

function sniffImageMime(buffer: Buffer): string | null {
	if (!buffer || buffer.length < 12) return null;
	if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
	if (
		buffer[0] === 0x89 &&
		buffer[1] === 0x50 &&
		buffer[2] === 0x4e &&
		buffer[3] === 0x47
	) {
		return 'image/png';
	}
	if (
		buffer[0] === 0x47 &&
		buffer[1] === 0x49 &&
		buffer[2] === 0x46 &&
		buffer[3] === 0x38
	) {
		return 'image/gif';
	}
	if (
		buffer.toString('ascii', 0, 4) === 'RIFF' &&
		buffer.toString('ascii', 8, 12) === 'WEBP'
	) {
		return 'image/webp';
	}
	return null;
}

function sniffVideoMime(buffer: Buffer): string | null {
	if (!buffer || buffer.length < 12) return null;
	if (buffer.toString('ascii', 4, 8) === 'ftyp') return 'video/mp4';
	if (
		buffer[0] === 0x1a &&
		buffer[1] === 0x45 &&
		buffer[2] === 0xdf &&
		buffer[3] === 0xa3
	) {
		return 'video/webm';
	}
	return null;
}

function baileysRawMediaContent(raw: any): any {
	const message = raw?.message || null;
	if (!message) return null;
	return (
		message.ephemeralMessage?.message ||
		message.viewOnceMessage?.message ||
		message.viewOnceMessageV2?.message ||
		message.viewOnceMessageV2Extension?.message ||
		message
	);
}

function baileysRawMediaNode(raw: any): any {
	const content = baileysRawMediaContent(raw);
	if (!content) return null;
	return (
		content.imageMessage ||
		content.videoMessage ||
		content.audioMessage ||
		content.documentMessage ||
		content.stickerMessage ||
		null
	);
}

function baileysRawMediaScore(raw: any): number {
	if (!raw || typeof raw !== 'object') return 0;
	if (!raw.message) return 0;
	const node = baileysRawMediaNode(raw);
	let score = node ? 2 : 1;
	if (node) {
		if (node.mediaKey) score += 3;
		if (node.directPath || node.url) score += 2;
		if (node.fileSha256 || node.fileEncSha256) score += 1;
	}
	const content = baileysRawMediaContent(raw);
	const location = content?.locationMessage || content?.liveLocationMessage;
	if (
		location &&
		(location.degreesLatitude != null ||
			location.degreesLongitude != null ||
			location.latitude != null)
	) {
		score += 4;
	}
	return score;
}

/** Prefer light media first so chat open feels like WhatsApp Web. */
function mediaPrefetchPriority(type: string | null | undefined): number {
	const kind = String(type || '').toLowerCase();
	// Images + voice notes first (same urgency as WhatsApp Web auto-download).
	if (
		kind === 'image' ||
		kind === 'sticker' ||
		kind === 'audio' ||
		kind === 'ptt' ||
		kind === 'voice'
	) {
		return 0;
	}
	if (kind === 'video') return 1;
	return 2;
}

function jpegThumbnailToDataUrl(thumb: any): string | null {
	if (thumb == null) return null;
	if (typeof thumb === 'string' && thumb.length) {
		if (thumb.startsWith('data:')) return thumb;
		return `data:image/jpeg;base64,${thumb}`;
	}
	if (Buffer.isBuffer(thumb) && thumb.length) {
		return `data:image/jpeg;base64,${thumb.toString('base64')}`;
	}
	if (thumb?.type === 'Buffer' && Array.isArray(thumb.data) && thumb.data.length) {
		return `data:image/jpeg;base64,${Buffer.from(thumb.data).toString('base64')}`;
	}
	return null;
}

function mediaPreviewDataUrlFromRaw(raw: any): string | null {
	const mediaThumb = jpegThumbnailToDataUrl(baileysRawMediaNode(raw)?.jpegThumbnail);
	if (mediaThumb) return mediaThumb;
	const content = baileysRawMediaContent(raw);
	return jpegThumbnailToDataUrl(
		(content?.locationMessage || content?.liveLocationMessage)?.jpegThumbnail,
	);
}

function baileysContextInfo(raw: any): any {
	const content = baileysRawMediaContent(raw);
	if (!content || typeof content !== 'object') return null;
	return (
		content.extendedTextMessage?.contextInfo ||
		content.imageMessage?.contextInfo ||
		content.videoMessage?.contextInfo ||
		content.audioMessage?.contextInfo ||
		content.documentMessage?.contextInfo ||
		content.stickerMessage?.contextInfo ||
		content.locationMessage?.contextInfo ||
		content.liveLocationMessage?.contextInfo ||
		null
	);
}

function quotedIsViewOnce(raw: any): boolean {
	return isWhatsAppViewOnceQuoted(baileysContextInfo(raw)?.quotedMessage);
}

function quotedPreviewFromRaw(raw: any): string | null {
	const quoted = baileysContextInfo(raw)?.quotedMessage;
	if (!quoted || isWhatsAppViewOnceQuoted(quoted)) return null;
	return mediaPreviewDataUrlFromRaw({ message: quoted, protocol: 'baileys' });
}

function quotedTypeFromRaw(raw: any): string | null {
	const context = baileysContextInfo(raw)?.quotedMessage;
	if (!context || typeof context !== 'object') return null;
	const quoted =
		context.viewOnceMessage?.message ||
		context.viewOnceMessageV2?.message ||
		context.viewOnceMessageV2Extension?.message ||
		context;
	if (quoted.imageMessage) return 'image';
	if (quoted.videoMessage) return 'video';
	if (quoted.stickerMessage) return 'sticker';
	if (quoted.documentMessage) return 'document';
	if (quoted.audioMessage) return quoted.audioMessage.ptt ? 'ptt' : 'audio';
	if (quoted.liveLocationMessage) return 'live_location';
	if (quoted.locationMessage) return 'location';
	return 'text';
}

function quotedTextFromRaw(raw: any): string | null {
	const quoted = baileysContextInfo(raw)?.quotedMessage;
	if (!quoted || typeof quoted !== 'object' || isWhatsAppViewOnceQuoted(quoted)) return null;
	const text =
		quoted.conversation ||
		quoted.extendedTextMessage?.text ||
		quoted.imageMessage?.caption ||
		quoted.videoMessage?.caption ||
		quoted.documentMessage?.caption ||
		quoted.locationMessage?.name ||
		quoted.locationMessage?.address ||
		quoted.liveLocationMessage?.caption ||
		'';
	return String(text || '').trim() || null;
}

function quotedDurationFromRaw(raw: any): number | null {
	const quoted = baileysContextInfo(raw)?.quotedMessage;
	const seconds = Number(quoted?.audioMessage?.seconds ?? quoted?.audioMessage?.duration);
	if (!Number.isFinite(seconds) || seconds <= 0) return null;
	if (seconds > 600 && seconds < 3_600_000) return Math.round(seconds / 1000);
	return Math.round(seconds);
}

function needsLocationHydration(message: WhatsAppMessage | null | undefined) {
	const type = String(message?.type || '').toLowerCase();
	if (type !== 'location' && type !== 'live_location' && type !== 'livelocation') {
		return false;
	}
	return !extractWhatsAppLocation(message);
}

/**
 * Deleted on WhatsApp before we got it, so we hold no content. A message deleted from our own chat
 * is not one: its row keeps the original envelope, and its content must stay gone.
 */
function isEmptyDeletedMessage(message: Partial<WhatsAppMessage> | null | undefined) {
	const raw = (message as any)?.raw;
	return Boolean(
		message?.deletedMode === 'everyone' &&
			!String(message.text || '').trim() &&
			!message.attachments?.length &&
			!raw?.message &&
			raw?.protocol !== 'baileys',
	);
}

function persistableMessageRaw(normalized: NormalizedWhatsAppMessage, currentRaw?: any) {
	const enriched = enrichContactMessageNormalized(normalized);
	const location = enriched.location || extractWhatsAppLocation(enriched);
	const base = safeProviderMetadata(enriched.raw) || currentRaw || null;
	const merged = mergeContactIntoPersistableRaw(mergeLocationIntoRaw(base, location), enriched);
	// A message we cannot read keeps its whole content, so a newer server reads it on the next open.
	const unreadable = unreadableContentForStorage(enriched);
	const richImages = enriched.richImages || currentRaw?.richImages;
	const kept = richImages ? { ...(merged || {}), richImages } : merged;
	return unreadable ? { ...(kept || {}), ...unreadable } : kept;
}

function defaultPhoneCountryCode(): string {
	const raw = String(process.env.WHATSAPP_DEFAULT_COUNTRY_CODE || '20').replace(/\D/g, '');
	return raw || '20';
}

function phonesMatch(a: string | null | undefined, b: string | null | undefined): boolean {
	const da = String(a || '').replace(/\D/g, '');
	const db = String(b || '').replace(/\D/g, '');
	if (!da || !db) return false;
	if (da === db) return true;
	const cc = defaultPhoneCountryCode();
	if (da.startsWith('0') && db === `${cc}${da.slice(1)}`) return true;
	if (db.startsWith('0') && da === `${cc}${db.slice(1)}`) return true;
	if (da.length >= 9 && db.length >= 9) {
		const aTail = da.slice(-9);
		const bTail = db.slice(-9);
		if (aTail === bTail) return true;
	}
	return false;
}

function phoneAliasChatIds(digits: string): string[] {
	const clean = String(digits || '').replace(/\D/g, '');
	if (!clean) return [];
	return [`${clean}@c.us`, `${clean}@s.whatsapp.net`];
}

/** Batch size that keeps `IN (...)` lists and bulk upserts inside Postgres limits. */
const CONTACT_SYNC_CHUNK = 400;

/** Mirrors `EMAIL_MEMO_AI_CHAT_ID`; duplicated to avoid a module cycle with email-memo. */
const EMAIL_MEMO_AI_CHAT_ID = 'email-memo-ai@so7ba.internal';

const LIVE_CONTACT_FETCH_TTL_MS = 30 * 60_000;
const LIVE_CONTACT_FETCH_MAX = 5000;
const CONVERSATION_HOT_CACHE_TTL_MS = 60_000;
const CONVERSATION_HOT_CACHE_MAX = 5000;
const MESSAGE_PERSIST_LANE_MAX = 10_000;

function trimMapToMax<K, V>(map: Map<K, V>, max: number) {
	while (map.size > max) {
		const oldest = map.keys().next().value;
		if (oldest === undefined) break;
		map.delete(oldest);
	}
}

const CONVERSATION_DELTA_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

/**
 * `updatedSince` for reconnect catch-up. Invalid, future, or older-than-7-days
 * values are ignored so the caller gets the normal first page instead.
 */
export function parseConversationDeltaSince(value?: string | null, now = Date.now()) {
	const raw = String(value || '').trim();
	if (!raw) return null;
	const at = new Date(raw);
	const ms = at.getTime();
	if (!Number.isFinite(ms) || ms > now || now - ms > CONVERSATION_DELTA_MAX_AGE_MS) return null;
	return at;
}

/**
 * Live-persist lane for a chat. Group and channel ids never alias, so each gets
 * its own lane. Direct chats can arrive as LID and phone-number twins that alias
 * merging folds into one conversation, so they stay serialized per account.
 */
export function persistLaneForChat(accountId: string, chatId?: string | null) {
	const id = String(chatId || '');
	if (id.endsWith('@g.us') || id.endsWith('@newsletter')) return `${accountId}:chat:${id}`;
	return `${accountId}:direct`;
}

/** Message types that still produce an inbox preview when they have no text. */
const CONVERSATION_PREVIEW_MEDIA_TYPES = [
	'image',
	'photo',
	'video',
	'audio',
	'ptt',
	'voice',
	'document',
	'sticker',
	'location',
	'live_location',
	'contact',
	'contacts',
	'poll',
	'view_once',
	'unsupported',
	'notice',
];
const VIEW_ONCE_CAPABLE_TYPES = new Set(['image', 'photo', 'video', 'audio', 'ptt', 'voice']);

/** Effective preference column for rows joined by `joinConversationPreferences`. */
const PREFERENCE_COALESCE = (column: string) =>
	`COALESCE("conversationPreference"."${column}", "chatPreference"."${column}")`;

type ConversationPreviewMessage = Pick<
	WhatsAppMessage,
	'id' | 'providerMessageId' | 'text' | 'type' | 'direction' | 'status' | 'providerTimestamp'
> & {
	deletedMode?: WhatsAppMessage['deletedMode'];
	isViewOnce?: boolean;
	reactions?: Array<{
		id?: string;
		actorKey: string;
		emoji: string;
		reactedAt?: Date | string | null;
	}>;
};

type ConversationWithPreferences = WhatsAppConversation & {
	preferenceByConversation?: WhatsAppConversationPreference | null;
	preferenceByChat?: WhatsAppConversationPreference | null;
};

function chunkList<T>(items: T[], size: number): T[][] {
	const chunks: T[][] = [];
	for (let index = 0; index < items.length; index += size) {
		chunks.push(items.slice(index, index + size));
	}
	return chunks;
}

function waId(value: any): string {
	if (value == null || value === '') return '';
	if (typeof value === 'string') return value;
	const serialized =
		value?._serialized ||
		value?.id?._serialized ||
		(typeof value?.id === 'string' ? value.id : null) ||
		value?.chatId?._serialized ||
		(typeof value?.chatId === 'string' ? value.chatId : null) ||
		value?.contact?.id?._serialized ||
		(typeof value?.contact?.id === 'string' ? value.contact.id : null);
	return serialized ? String(serialized) : '';
}

export function isSupportedInboxChatId(id: string): boolean {
	const normalized = String(id || '')
		.trim()
		.toLowerCase();
	if (!normalized) return false;
	// Allow @newsletter channels. Exclude status + classic broadcast lists.
	return !normalized.includes('status@') && !normalized.includes('@broadcast');
}

const GROUP_SUBJECT_PLACEHOLDER = 'Group';

export function isGroupChatId(id: string | null | undefined): boolean {
	return String(id || '')
		.trim()
		.toLowerCase()
		.endsWith('@g.us');
}

/** Group title from a provider chat row. Member pushName / notify never qualify. */
export function providerGroupSubject(chat: any): string | null {
	const candidates = [
		chat?.name,
		chat?.subject,
		chat?.groupMetadata?.subject,
		chat?.formattedTitle,
		chat?.contact?.name,
		chat?.contact?.formattedName,
	];
	for (const value of candidates) {
		const text = typeof value === 'string' ? value.trim() : '';
		if (text) return text;
	}
	return null;
}

/** Provider subject wins over any stored value, so a member name saved earlier gets repaired. */
export function nextGroupSubject(
	current: string | null | undefined,
	incoming: string | null | undefined,
	chatId: string,
): string | null {
	const next = String(incoming || '').trim();
	if (!next || next === GROUP_SUBJECT_PLACEHOLDER || isWeakContactDisplayName(next, chatId)) {
		return null;
	}
	return next === String(current || '').trim() ? null : next;
}

function phoneFromWaId(id: string): string | null {
	if (!id) return null;
	const lower = id.toLowerCase();
	if (
		lower.includes('@lid') ||
		lower.includes('@broadcast') ||
		lower.includes('status@') ||
		lower.includes('@newsletter')
	) {
		return null;
	}
	const user = id.split('@')[0] || '';
	return /^\d{8,15}$/.test(user) ? user : null;
}

/** LID user ids are often stored into phone_number by mistake — never treat those as PN. */
function isLidDigitsStoredAsPhone(waId: string, phone: string | null | undefined): boolean {
	const digits = String(phone || '').replace(/\D/g, '');
	if (!digits) return false;
	const id = String(waId || '');
	if (!id.endsWith('@lid') && !id.endsWith('@hosted.lid')) return false;
	const lidUser = id.split('@')[0].replace(/\D/g, '');
	return Boolean(lidUser) && lidUser === digits;
}

function isExpiringWhatsAppCdnUrl(url: string | null | undefined): boolean {
	const value = String(url || '').toLowerCase();
	return (
		value.includes('pps.whatsapp.net') ||
		value.includes('mmg.whatsapp.net') ||
		value.includes('media.fna.whatsapp.net')
	);
}

/** Contact/group labels that are just raw WhatsApp ids (LID / phone digits). */
function isWeakContactDisplayName(
	name: string | null | undefined,
	chatId?: string | null,
	phone?: string | null,
): boolean {
	return isWeakWhatsAppContactName(name, chatId, phone);
}

export function providerUnreadCount(chat: any): number | null {
	const candidates = [chat?.unreadCount, chat?.unreadMessages, chat?.countUnreadMessages];
	for (const candidate of candidates) {
		if (candidate === null || candidate === undefined || candidate === '') continue;
		const value = Number(candidate);
		if (Number.isFinite(value)) return Math.max(0, Math.floor(value));
	}
	return null;
}

/** Provider unread can seed a brand-new CRM thread. It must never wipe a
 *  live CRM badge: Baileys/linked-device ChatStore almost always reports 0
 *  after a companion receives the message, even if the operator never opened it. */
export function shouldCopyProviderUnread(
	currentUnread: number,
	lastMessageAt: Date | string | null | undefined,
	providerUnread: number | null,
): boolean {
	if (providerUnread == null) return false;
	const current = Math.max(0, Number(currentUnread) || 0);
	if (providerUnread <= 0) return false;
	if (current > 0) return false;
	return !lastMessageAt;
}

const WHATSAPP_ACK_RANK: Record<string, number> = {
	pending: 0,
	sent: 1,
	delivered: 2,
	read: 3,
	played: 4,
};

export function preferWhatsAppAckStatus(
	current?: string | null,
	incoming?: string | null,
): string {
	const next = String(incoming || '').toLowerCase();
	const prev = String(current || '').toLowerCase();
	if (next === 'failed') return 'failed';
	if (!next) return prev || 'sent';
	if (prev === 'failed') return next;
	const prevRank = WHATSAPP_ACK_RANK[prev] ?? -1;
	const nextRank = WHATSAPP_ACK_RANK[next] ?? -1;
	if (nextRank < 0) return prev || next;
	return nextRank >= prevRank ? next : prev;
}

export function providerChatActivityMs(chat: any): number {
	return providerChatActivityMsFromChat(chat);
}

function providerMessageId(value: any): string {
	return (
		waId(value?.id) ||
		waId(value?.message?.id) ||
		waId(value?.key) ||
		String(
			value?.id?._serialized ||
				value?.messageId ||
				value?.key?.id ||
				value?.sendMsgResult?.messageId ||
				'',
		)
	);
}

function safeProviderMetadata(raw: any) {
	if (!raw || typeof raw !== 'object') return null;
	if (!raw.message && (raw.isViewOnce === true || raw.key?.isViewOnce === true)) {
		return { protocol: 'baileys', id: providerMessageId(raw) || undefined, isViewOnce: true };
	}
	// Baileys WAMessage (live) or already sanitized envelope.
	if (raw.protocol === 'baileys') {
		return (
			sanitizeBaileysWaMessage(raw) || {
				protocol: 'baileys',
				id: providerMessageId(raw) || undefined,
			}
		);
	}
	if (raw.key && raw.message) {
		return (
			sanitizeBaileysWaMessage(raw) || {
				protocol: 'baileys',
				id: providerMessageId(raw) || undefined,
			}
		);
	}
	return {
		id: providerMessageId(raw) || undefined,
		from: waId(raw.from) || undefined,
		to: waId(raw.to) || undefined,
		author: waId(raw.author) || undefined,
		type: raw.type || undefined,
		timestamp: raw.timestamp || raw.t || undefined,
		ack: raw.ack ?? undefined,
		mimetype: raw.mimetype || undefined,
		filename: raw.filename || undefined,
		size: raw.size || undefined,
		pushName: raw.pushName || raw.notifyName || raw.contactName || undefined,
		duration: Number.isFinite(Number(raw.duration ?? raw.mediaData?.duration))
			? Number(raw.duration ?? raw.mediaData?.duration)
			: undefined,
		lat: raw.lat ?? raw.latitude ?? undefined,
		lng: raw.lng ?? raw.longitude ?? undefined,
		loc: raw.loc || undefined,
		comment: raw.comment || undefined,
		...contactSliceFromProviderRaw(raw),
	};
}

function readVoiceDurationFromRaw(raw: unknown): number {
	if (!raw || typeof raw !== 'object') return 0;
	const record = raw as Record<string, any>;
	const candidates = [
		record.duration,
		record.mediaData?.duration,
		record.message?.audioMessage?.seconds,
		record.message?.audioMessage?.duration,
		record.message?.pttMessage?.seconds,
		record.audioMessage?.seconds,
		record.audioMessage?.duration,
	];
	for (const value of candidates) {
		const num = Number(value);
		if (!Number.isFinite(num) || num <= 0) continue;
		if (num > 600 && num < 3_600_000) return Math.round(num / 1000);
		return num;
	}
	return 0;
}

/**
 * Keep in touch groups: friends (اصحابي), family (قرايبي), football (لعب كورة),
 * acquaintances (معارف), unknown (غير معروفين). A person can be in a group with no reminder.
 */
const KEEP_IN_TOUCH_GROUPS = ['friends', 'family', 'football', 'acquaintances', 'unknown'] as const;

/** The message that made a chat show up in a search. */
export interface WhatsAppMessageSearchMatch {
	messageId: string;
	text: string;
	providerTimestamp: string;
	direction: string;
}

/** States a session passes through while it reconnects by itself. */
const SEND_RECONNECT_STATES = new Set(['connecting', 'reconnecting', 'disconnected']);
/** How long a send waits for that reconnect (the browser gives a text 30 s). */
const SEND_RECONNECT_WAIT_MS = 15_000;

@Injectable()
export class WhatsAppSyncService implements OnModuleInit, OnModuleDestroy {
	private readonly logger = new Logger(WhatsAppSyncService.name);
	private unsubscribe?: () => void;
	private bootstrapping = new Set<string>();
	private bootstrapUnlockTimers = new Map<string, NodeJS.Timeout>();
	/** Serial lane per key (see `persistLaneForChat`); lanes run in parallel up to the cap. */
	private readonly persistLanes = new Map<string, Promise<void>>();
	/** `${accountId}:${providerMessageId}` → lane, so acks for a queued message wait behind it. */
	private readonly messagePersistLane = new Map<string, string>();
	private readonly persistSlotWaiters: Array<() => void> = [];
	private activePersists = 0;
	private readonly maxConcurrentPersists = 3;
	private conversationUpdateTimers = new Map<string, NodeJS.Timeout>();
	private conversationUpdatePayloads = new Map<string, Record<string, unknown>>();
	private conversationUpdateScopes = new Map<string, ConversationEventScope>();
	private attachmentDownloads = new Map<string, Promise<any>>();
	private readonly mediaDownloadAttempts = new Map<string, number>();
	private readonly mediaDownloadGaveUp = new Set<string>();
	private readonly mediaRetryTimers = new Map<string, NodeJS.Timeout>();
	private activeMediaDownloads = 0;
	private readonly resolvedAttachmentFiles = new TtlCacheStore(60_000, 2_000);
	private readonly maxConcurrentMediaDownloads = Number(
		process.env.WHATSAPP_MEDIA_DOWNLOAD_CONCURRENCY || 4,
	);
	private sendOperations = new Map<string, Promise<unknown>>();
	private inboxReconcileTimers = new Map<string, NodeJS.Timeout>();
	private inboxReconcileInFlight = new Set<string>();
	private avatarHydrateTimers = new Map<string, NodeJS.Timeout>();
	private avatarHydrateInFlight = new Set<string>();
	private inboxSyncTail = new Map<string, Promise<unknown>>();
	private conversationHotCache = new Map<string, { conversation: WhatsAppConversation; at: number }>();
	private eventScopeCache = new Map<string, { scope: ConversationEventScope; at: number }>();
	private readonly liveContactFetchAt = new Map<string, number>();
	private lastInboxSyncAt = new Map<string, number>();
	private historyPersistQueue: Promise<void> = Promise.resolve();
	private historyPersistPending = 0;
	private historyInboxDebounceTimers = new Map<string, NodeJS.Timeout>();
	private historyInboxTotals = new Map<string, { chats: number; messages: number }>();
	private readonly historyInboxDebounceMs = 8_000;
	private inboundMessageListeners = new Set<
		(accountId: string, message: WhatsAppMessage) => void | Promise<void>
	>();
	private outboundMessageListeners = new Set<
		(accountId: string, message: WhatsAppMessage) => void | Promise<void>
	>();

	constructor(
		@InjectRepository(WhatsAppAccount)
		private readonly accountRepo: Repository<WhatsAppAccount>,
		@InjectRepository(WhatsAppContact)
		private readonly contactRepo: Repository<WhatsAppContact>,
		@InjectRepository(WhatsAppConversation)
		private readonly conversationRepo: Repository<WhatsAppConversation>,
		@InjectRepository(WhatsAppConversationNote)
		private readonly noteRepo: Repository<WhatsAppConversationNote>,
		@InjectRepository(WhatsAppGroup)
		private readonly groupRepo: Repository<WhatsAppGroup>,
		@InjectRepository(WhatsAppGroupParticipant)
		private readonly participantRepo: Repository<WhatsAppGroupParticipant>,
		@InjectRepository(WhatsAppMessage)
		private readonly messageRepo: Repository<WhatsAppMessage>,
		@InjectRepository(WhatsAppMessageAttachment)
		private readonly attachmentRepo: Repository<WhatsAppMessageAttachment>,
		@InjectRepository(WhatsAppMessageReaction)
		private readonly reactionRepo: Repository<WhatsAppMessageReaction>,
		private readonly access: WhatsAppAccessService,
		private readonly providers: WhatsAppProviderManagerService,
		private readonly gateway: WhatsAppGateway,
		private readonly audit: WhatsAppAuditService,
		private readonly notifications: NotificationService,
		private readonly statusService: WhatsAppStatusService,
		private readonly contactPresence: WhatsAppContactPresenceService,
		@InjectRepository(WhatsAppConversationPreference)
		private readonly preferenceRepo: Repository<WhatsAppConversationPreference>,
		@Optional()
		private readonly deadLetters?: WhatsAppPersistDeadLetterService,
		@Optional()
		private readonly typingAttempts?: WhatsAppTypingAttemptsService,
		@Optional()
		private readonly inboxCache?: WhatsAppInboxCacheService,
	) {}

	onModuleInit() {
		this.unsubscribe = this.providers.onProviderEvent((accountId, event) =>
			this.handleProviderEvent(accountId, event),
		);
		this.deadLetters?.start((entry) =>
			this.persistMessage(entry.accountId, entry.message, null, true, { emitEvents: true }),
		);
		void this.rereadSavedMessages().catch((error) =>
			this.logger.warn(`[WA] reading saved messages again failed: ${error?.message || error}`),
		);
	}

	/**
	 * Messages saved as "not supported" whose content was kept: read them again once at start, so the
	 * chat list shows their words too (opening a chat repairs only the messages on its page).
	 */
	private async rereadSavedMessages() {
		const ids = (
			await this.messageRepo.find({
				where: { type: 'unsupported' } as any,
				select: ['id'],
				order: { providerTimestamp: 'DESC' } as any,
				take: 2000,
			})
		).map((row) => row.id);
		let repaired = 0;
		for (let at = 0; at < ids.length; at += 100) {
			const rows = await this.messageRepo.find({ where: { id: In(ids.slice(at, at + 100)) }, relations: ['attachments'] });
			for (const row of rows) {
				const message = rereadUnsupportedRaw(row.raw);
				if (message && (await this.repairUnsupportedRow(row, message).catch(() => false))) repaired += 1;
			}
		}
		if (repaired) this.logger.log(`[WA] ${repaired} saved message(s) can be shown now`);
	}

	/** Live, newly persisted inbound messages only (no history, no fromMe, no duplicates). */
	onInboundMessagePersisted(
		listener: (accountId: string, message: WhatsAppMessage) => void | Promise<void>,
	) {
		this.inboundMessageListeners.add(listener);
		return () => this.inboundMessageListeners.delete(listener);
	}

	/** Live, newly persisted fromMe messages (phone, web app, or API sends). No history. */
	onOutboundMessagePersisted(
		listener: (accountId: string, message: WhatsAppMessage) => void | Promise<void>,
	) {
		this.outboundMessageListeners.add(listener);
		return () => this.outboundMessageListeners.delete(listener);
	}

	private notifyOutboundMessagePersisted(accountId: string, message: WhatsAppMessage) {
		for (const listener of this.outboundMessageListeners) {
			void Promise.resolve()
				.then(() => listener(accountId, message))
				.catch(error =>
					this.logger.warn(
						`Outbound message listener failed for ${message.id}: ${error?.message || error}`,
					),
				);
		}
	}

	private notifyInboundMessagePersisted(accountId: string, message: WhatsAppMessage) {
		for (const listener of this.inboundMessageListeners) {
			void Promise.resolve()
				.then(() => listener(accountId, message))
				.catch(error =>
					this.logger.warn(
						`Inbound message listener failed for ${message.id}: ${error?.message || error}`,
					),
				);
		}
	}

	onModuleDestroy() {
		this.unsubscribe?.();
		for (const timer of this.inboxReconcileTimers.values()) clearInterval(timer);
		this.inboxReconcileTimers.clear();
		for (const timer of this.historyInboxDebounceTimers.values()) clearTimeout(timer);
		this.historyInboxDebounceTimers.clear();
		for (const timer of this.mediaRetryTimers.values()) clearTimeout(timer);
		this.mediaRetryTimers.clear();
		for (const timer of this.avatarHydrateTimers.values()) clearTimeout(timer);
		this.avatarHydrateTimers.clear();
		this.historyInboxTotals.clear();
		this.conversationHotCache.clear();
		this.lastInboxSyncAt.clear();
	}

	private stopInboxReconciliation(accountId: string) {
		const timer = this.inboxReconcileTimers.get(accountId);
		if (timer) clearInterval(timer);
		this.inboxReconcileTimers.delete(accountId);
		this.inboxReconcileInFlight.delete(accountId);
	}

	private startInboxReconciliation(accountId: string) {
		if (this.inboxReconcileTimers.has(accountId)) return;
		const timer = setInterval(() => {
			if (
				this.inboxReconcileInFlight.has(accountId) ||
				this.bootstrapping.has(accountId) ||
				this.inboxSyncTail.has(accountId)
			) {
				this.logger.debug(
					`Inbox reconcile skipped for ${accountId}: skipped-because-locked`,
				);
				return;
			}
			const lastSync = this.lastInboxSyncAt.get(accountId) || 0;
			if (lastSync && Date.now() - lastSync < 90_000) {
				this.logger.debug(
					`Inbox reconcile skipped for ${accountId}: recent sync ${Date.now() - lastSync}ms ago`,
				);
				return;
			}
			const provider = this.providers.getProvider(accountId);
			if (!provider || provider.getState() !== 'connected') {
				this.stopInboxReconciliation(accountId);
				return;
			}
			const cooldown = provider.getChatStoreCooldownMs?.() || 0;
			if (cooldown > 0) return;
			this.inboxReconcileInFlight.add(accountId);
			void (async () => {
				if (typeof provider.isChatStoreHydrated === 'function') {
					const ready = await provider.isChatStoreHydrated().catch(() => false);
					if (!ready) {
						this.logger.debug(
							`Inbox reconcile skipped for ${accountId}: ChatStore not hydrated`,
						);
						return;
					}
				}
				await this.syncChatsInternal(accountId, provider, 500, {
					syncGroupParticipants: false,
					emitProgress: false,
				});
				// Presence subscriptions go stale; refresh while the session stays up.
				void this.contactPresence
					.subscribeRecentDirectChats(accountId, 200, false)
					.catch(() => undefined);
			})()
				.catch((error) =>
					this.logger.warn(
						`Automatic WhatsApp inbox reconciliation failed for ${accountId}: ${
							error instanceof Error ? error.message : String(error)
						}`,
					),
				)
				.finally(() => this.inboxReconcileInFlight.delete(accountId));
		}, 120_000);
		timer.unref?.();
		this.inboxReconcileTimers.set(accountId, timer);
	}

	/** The live provider for an account (null when it is not connected in this process). */
	connectedProvider(accountId: string): any {
		const provider = this.providers.getProvider(accountId);
		return provider && provider.getState() === 'connected' ? provider : null;
	}

	/**
	 * A send that lands while the account reconnects (a network blip, WhatsApp's 515 restart)
	 * waits a few seconds for it instead of failing at once with "not connected".
	 */
	private async providerForSend(accountId: string) {
		const current = this.providers.getProvider(accountId);
		const state = String(current?.getState?.() || '');
		if (current && SEND_RECONNECT_STATES.has(state)) {
			await this.providers.waitUntilConnected(accountId, SEND_RECONNECT_WAIT_MS);
		}
		return this.requireProvider(accountId);
	}

	private requireProvider(accountId: string) {
		const provider = this.providers.getProvider(accountId);
		if (!provider || provider.getState() !== 'connected') {
			throw new BadRequestException('WhatsApp account is not connected');
		}
		return provider;
	}

	/** Manual sync: start the saved session if this process is not holding it. */
	private async providerForManualSync(accountId: string) {
		const current = this.providers.getProvider(accountId);
		if (current?.getState() === 'connected') return current;
		try {
			await this.providers.connect(accountId, undefined, { userInitiated: true });
		} catch (error) {
			if (error instanceof HttpException) throw error;
			throw new BadRequestException(
				error instanceof Error ? error.message : 'WhatsApp account is not connected',
			);
		}
		const ready = await this.providers.waitUntilConnected(accountId, 45_000);
		const provider = this.providers.getProvider(accountId);
		if (!ready || provider?.getState() !== 'connected') {
			throw new BadRequestException('WhatsApp account is not connected');
		}
		return provider;
	}

	/** Reconnect and wait briefly before pulling media from the linked device.
	 *  Prefetch must fail fast when offline — a 30s wait per attachment flooded
	 *  workers and made chat open feel stuck with "Failed" images/voice. */
	private async ensureProviderConnectedForMedia(
		accountId: string,
		options: { waitMs?: number; tryConnect?: boolean } = {},
	) {
		const accountIdStr = String(accountId || '').trim();
		if (!accountIdStr) return null;

		const waitMs = Number.isFinite(options.waitMs) ? Math.max(0, Number(options.waitMs)) : 8_000;
		const tryConnect = options.tryConnect !== false;

		const current = this.providers.getProvider(accountIdStr);
		if (current?.getState?.() === 'connected') return current;
		if (waitMs <= 0) return null;

		const state = String(current?.getState?.() || '').toLowerCase();
		// QR / logged-out sessions will not become connected without user action —
		// waiting here only stalls image/voice loads for tens of seconds.
		if (state === 'qr' || state === 'logged_out' || state === 'disconnected') {
			return null;
		}

		if (tryConnect) {
			try {
				await this.providers.connect(accountIdStr);
			} catch (error) {
				this.logger.warn(
					`WhatsApp connect before media download failed for ${accountIdStr}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			}
		}

		await this.providers.waitUntilConnected(accountIdStr, waitMs);
		const provider = this.providers.getProvider(accountIdStr);
		return provider?.getState?.() === 'connected' ? provider : null;
	}

	private runIdempotentSend<T>(
		userId: string,
		conversationId: string,
		clientMessageId: string | undefined,
		operation: () => Promise<T>,
	): Promise<T> {
		const id = String(clientMessageId || '').trim();
		if (!id) return operation();
		const key = `${userId}:${conversationId}:${id}`;
		const existing = this.sendOperations.get(key);
		if (existing) return existing as Promise<T>;
		const pending = operation().catch((error) => {
			this.sendOperations.delete(key);
			throw error;
		});
		this.sendOperations.set(key, pending);
		const cleanup = setTimeout(
			() => {
				if (this.sendOperations.get(key) === pending) this.sendOperations.delete(key);
			},
			15 * 60 * 1000,
		);
		cleanup.unref?.();
		return pending;
	}

	private async handleProviderEvent(accountId: string, event: WhatsAppProviderEvent) {
		if (event.type === 'message') {
			if (!isSupportedInboxChatId(event.message?.chatId)) return;
			const fromHistory = Boolean(
				(event.message as any)?.__fromHistory || (event.message as any)?.raw?.__fromHistory,
			);
			if (fromHistory) {
				this.enqueueHistoryPersist(
					() =>
						this.persistMessage(accountId, event.message, null, false, {
							emitEvents: false,
						}),
					`history-message:${accountId}:${event.message?.providerMessageId || 'unknown'}`,
				);
				return;
			}
			const context = `message:${accountId}:${event.message?.providerMessageId || 'unknown'}`;
			const lane = persistLaneForChat(accountId, event.message.chatId);
			if (event.message.providerMessageId) {
				this.rememberMessagePersistLane(accountId, event.message.providerMessageId, lane);
			}
			this.enqueuePersist(
				async () => {
					const saved = await this.persistMessage(accountId, event.message, null, true, {
						emitEvents: true,
					});
					await this.recordStatusReactionFromMessage(accountId, event.message, saved?.id);
				},
				context,
				(error) => this.deadLetters?.add(accountId, event.message, context, error),
				lane,
			);
			return;
		}
		if (event.type === 'status_receipts') {
			this.enqueuePersist(
				() =>
					this.statusService.recordStatusViewers(
						accountId,
						event.statusMessageId,
						event.receipts,
					),
				`status_receipts:${accountId}:${event.statusMessageId}`,
			);
			return;
		}
		if (event.type === 'status_like') {
			this.enqueuePersist(
				() =>
					this.statusService.recordStatusLike(
						accountId,
						event.statusMessageId,
						event.fromMe ? null : event.actorJid,
						event.emoji,
						event.at,
					),
				`status_like:${accountId}:${event.statusMessageId}`,
			);
			return;
		}
		if (event.type === 'chat_unread') {
			// ChatStore dumps often report 0. Trust only a live phone-read (explicit 0)
			// after bootstrap — opening/replying in the WhatsApp app.
			if (event.unreadCount !== 0 || this.bootstrapping.has(accountId)) return;
			if (!isSupportedInboxChatId(event.chatId)) return;
			this.enqueuePersist(async () => {
				const conversation = await this.findInboxConversation(accountId, event.chatId);
				if (!conversation) return;
				await this.clearUnreadFromPhone(accountId, conversation.id);
			}, `chat_read:${accountId}:${event.chatId}`, undefined, persistLaneForChat(accountId, event.chatId));
			return;
		}
		if (event.type === 'history_sync') {
			this.logger.log(
				`Baileys history sync for ${accountId}: ${event.chats} chats, ${event.messages} messages`,
			);
			const historyMessages = Array.isArray(event.payload) ? event.payload : [];
			if (historyMessages.length) {
				this.enqueueHistoryPersist(
					() => this.persistHistoryBatch(accountId, historyMessages),
					`history-batch:${accountId}:${historyMessages.length}`,
				);
			}
			this.scheduleHistoryInboxReconcile(accountId, {
				chats: Number(event.chats) || 0,
				messages: Number(event.messages) || historyMessages.length,
			});
			return;
		}
		if (event.type === 'status_changed') {
			void this.statusService.syncFromProvider(accountId).finally(() => {
				this.gateway.emitAccountEvent(accountId, 'statuses_updated', {
					reason: 'provider_status_changed',
				});
			});
			return;
		}
		if (event.type === 'presence') {
			this.contactPresence.noteReceived(accountId);
			const chatId = String(event.payload?.chatId || '');
			const chatIdRaw = String(event.payload?.chatIdRaw || '').trim();
			const phoneDigits = String(event.payload?.phoneDigits || '').replace(/\D/g, '') || null;
			const aliasList = [
				chatId,
				chatIdRaw,
				...(Array.isArray(event.payload?.chatIdAliases)
					? event.payload.chatIdAliases.map((id: unknown) => String(id || '').trim())
					: []),
			].filter((id) => id && isSupportedInboxChatId(id));
			if (!aliasList.length) {
				this.contactPresence.noteDrop(accountId, 'unsupportedChatId');
				this.logger.debug(
					`[WHATSAPP PRESENCE] Sync DROP unsupported chatId=${chatId || '(empty)'} session=${accountId}`,
				);
				return;
			}
			let conversation: WhatsAppConversation | null = null;
			// Same person, different id form (phone vs LID): reuse the row their last presence hit,
			// so "offline" reaches the conversation that was marked "online".
			const knownConversationId = this.contactPresence.lookupAlias(accountId, aliasList, phoneDigits);
			if (knownConversationId) {
				conversation = await this.conversationRepo.findOne({
					where: { id: knownConversationId, accountId },
					relations: ['contact'],
				});
			}
			for (const candidate of conversation ? [] : [...new Set(aliasList)]) {
				conversation =
					(await this.conversationRepo.findOne({
						where: { accountId, providerChatId: candidate },
						relations: ['contact'],
					})) ||
					(await this.findDirectConversationAlias(accountId, candidate, phoneDigits));
				if (conversation) break;
			}
			if (!conversation) {
				const pendingState = String(event.payload?.state || 'unavailable').toLowerCase();
				const pendingOnline =
					Boolean(event.payload?.isOnline) ||
					pendingState === 'available' ||
					pendingState === 'composing' ||
					pendingState === 'recording';
				// Only create a stub chat for live presence — avoid flooding the inbox
				// with offline address-book JIDs we subscribed to.
				if (!pendingOnline) {
					this.contactPresence.noteDrop(accountId, 'noChatOffline');
					this.logger.debug(
						`[WHATSAPP PRESENCE] Sync SKIP unmatched offline jid=${chatId} session=${accountId}`,
					);
					return;
				}
				try {
					const title = isGroupChatId(chatId)
						? null
						: String(event.payload?.senderName || '').trim() || null;
					conversation = await this.ensureConversation(accountId, chatId, {
						title,
						phone: phoneDigits,
					});
					// Someone typing / online is not activity: a chat the user deleted stays deleted.
					if (conversation?.deleted_at) return;
					this.logger.log(
						`[WHATSAPP PRESENCE] Sync CREATE conversation for presence session=${accountId} jid=${chatId} conv=${conversation?.id}`,
					);
				} catch (error) {
					this.contactPresence.noteDrop(accountId, 'noChatCreateFailed');
					this.logger.warn(
						`[WHATSAPP PRESENCE] Sync DROP unmatched JID (ensure failed) session=${accountId} jid=${chatId} state=${event.payload?.state}: ${
							error instanceof Error ? error.message : String(error)
						}`,
					);
					return;
				}
			}
			if (!conversation.contact) {
				conversation =
					(await this.conversationRepo.findOne({
						where: { id: conversation.id },
						relations: ['contact'],
					})) || conversation;
			}
			const state = String(event.payload?.state || 'unavailable');
			const typing = state === 'composing' || Boolean(event.payload?.typing);
			const recording = state === 'recording' || Boolean(event.payload?.recording);
			const participantJid = String(event.payload?.participantJid || '').trim() || null;
			const isGroupPresence =
				conversation.type === WhatsAppConversationType.GROUP || isGroupChatId(chatId);
			let senderName = String(event.payload?.senderName || '');
			if (isGroupPresence) {
				senderName =
					participantJid && (typing || recording)
						? await this.resolveGroupTyperName(conversation, event.payload, senderName)
						: '';
			}
			const presencePayload = {
				conversationId: conversation.id,
				chatId: conversation.providerChatId || chatId,
				state,
				isOnline: Boolean(event.payload?.isOnline),
				typing,
				recording,
				t: event.payload?.t || Date.now(),
				senderName,
				...(isGroupPresence
					? {
							isGroup: true,
							participantJid,
							participantPhone: event.payload?.participantPhoneDigits || null,
						}
					: {}),
				lastSeen: Number(event.payload?.lastSeen || 0),
				lastSeenRestricted: Boolean(event.payload?.lastSeenRestricted),
				confirmed: state === 'available' || state === 'unavailable',
			};
			this.logger.debug(
				`[WHATSAPP PRESENCE] Sync APPLY session=${accountId} conv=${conversation.id} jid=${presencePayload.chatId} state=${state} isOnline=${presencePayload.isOnline}`,
			);
			if (!isGroupPresence) {
				this.contactPresence.rememberAliases(accountId, conversation.id, [
					...aliasList,
					conversation.providerChatId,
				]);
			}
			this.contactPresence.applyPresenceEvent(accountId, conversation, presencePayload);
			this.typingAttempts?.recordPresence(
				conversation,
				recording ? 'recording' : typing ? 'composing' : state,
			);
			// One emit reaches the open-chat room and the permitted inbox members exactly once.
			this.gateway.emitConversationEvent(
				conversation.id,
				'presence',
				presencePayload,
				accountId,
				this.conversationEventScope(conversation),
			);
			return;
		}
		if (event.type === 'connection' && event.status === 'connected') {
			this.startInboxReconciliation(accountId);
			void this.scheduleBootstrap(accountId);
			void this.retryFailedMediaAfterReconnect();
			// Let the socket settle, then force presenceSubscribe for chats + contacts.
			setTimeout(() => {
				void this.contactPresence
					.subscribeRecentDirectChats(accountId, 200, true)
					.catch(() => undefined);
				this.scheduleAvatarHydration(accountId, 5_000);
			}, 2500);
		} else if (event.type === 'connection') {
			this.contactPresence.clearAccount(accountId);
			this.stopInboxReconciliation(accountId);
			if (!this.bootstrapping.has(accountId)) {
				/* ignore */
			} else if (event.reason === 'session_replaced') {
				this.gateway.emitAccountEvent(accountId, 'sync_progress', {
					accountId,
					progress: 15,
					stage: 'phone_wait',
					message: 'WhatsApp session was replaced — reconnecting…',
				});
			} else if (
				event.reason === 'phone_closed' ||
				event.status === 'error' ||
				String(event.error || '').toLowerCase().includes('phone')
			) {
				this.abortBootstrap(accountId, 'phone_closed');
			} else if (
				['disconnected', 'qr_pending', 'connecting'].includes(String(event.status || ''))
			) {
				this.gateway.emitAccountEvent(accountId, 'sync_progress', {
					accountId,
					progress: 15,
					stage: 'phone_wait',
					message: 'Linked device reconnecting. Inbox sync resumes when the socket is back.',
				});
			}
		}
		if (event.type === 'message_status') {
			this.enqueuePersist(async () => {
				const message = await this.messageRepo.findOne({
					where: { accountId, providerMessageId: event.providerMessageId },
				});
				if (!message) return;
				const nextStatus = preferWhatsAppAckStatus(message.status, event.status);
				if (nextStatus && nextStatus !== message.status) {
					const errorCode = nextStatus === 'failed' ? event.errorCode || null : null;
					await this.messageRepo.update(message.id, {
						status: nextStatus as WhatsAppMessageStatus,
						statusUpdatedAt: new Date(),
						// Why WhatsApp refused it, for the message's failure card.
						...(errorCode
							? {
									raw: {
										...((message as any).raw && typeof (message as any).raw === 'object'
											? (message as any).raw
											: {}),
										__sendErrorCode: String(errorCode),
									},
								}
							: {}),
					} as any);
					message.status = nextStatus as WhatsAppMessageStatus;
				}
				const scope = await this.emitScopedConversationEvent(
					message.conversationId,
					'message_status',
					{
						messageId: message.id,
						providerMessageId: event.providerMessageId,
						status: message.status,
						...(message.status === 'failed' && event.errorCode
							? { errorCode: String(event.errorCode) }
							: {}),
					},
					accountId,
				);
				const inboundReadOnDevice =
					message.direction === WhatsAppMessageDirection.INBOUND &&
					['read', 'played'].includes(String(nextStatus || event.status || ''));
				if (inboundReadOnDevice && !this.bootstrapping.has(accountId)) {
					await this.clearUnreadFromPhone(accountId, message.conversationId);
				}
				this.scheduleConversationUpdated(accountId, {
					conversationId: message.conversationId,
					...(inboundReadOnDevice ? { unreadCount: 0 } : {}),
					preview: {
						id: message.id,
						status: message.status,
						providerMessageId: message.providerMessageId,
						providerTimestamp: message.providerTimestamp,
						type: message.type,
						text: message.text,
						direction: message.direction,
					},
				}, scope);
			}, `message_status:${accountId}:${event.providerMessageId}`, undefined, this.persistLaneForMessage(accountId, event.providerMessageId));
			return;
		}
		if (event.type === 'message_reactions') {
			this.enqueuePersist(
				() => this.persistMessageReactions(accountId, event.providerMessageId, event.reactions),
				`message_reactions:${accountId}:${event.providerMessageId}`,
				undefined,
				this.persistLaneForMessage(accountId, event.providerMessageId),
			);
			return;
		}
		if (event.type === 'message_receipts') {
			this.enqueuePersist(
				() => this.persistMessageReceipts(accountId, event.providerMessageId, event.receipts),
				`message_receipts:${accountId}:${event.providerMessageId}`,
				undefined,
				this.persistLaneForMessage(accountId, event.providerMessageId),
			);
			return;
		}
		if (event.type === 'status_deleted') {
			this.enqueuePersist(
				async () => {
					const removed = await this.statusService.markStatusDeletedByPoster(
						accountId,
						event.statusMessageId,
						event.at,
					);
					this.gateway.emitAccountEvent(accountId, 'statuses_updated', {
						reason: 'status_deleted',
						statusMessageId: event.statusMessageId,
						removed,
					});
				},
				`status_deleted:${accountId}:${event.statusMessageId}`,
			);
			return;
		}
		if (event.type === 'message_deleted') {
			this.enqueuePersist(async () => {
				const message = await this.messageRepo.findOne({
					where: { accountId, providerMessageId: event.providerMessageId },
				});
				if (!message || message.deletedMode === event.mode) return;
				const providerDeletedAt = new Date();
				// Keep text/attachments so the inbox can still show what the sender removed.
				await this.messageRepo.update(message.id, {
					deletedMode: event.mode,
					providerDeletedAt,
				});
				await this.emitScopedConversationEvent(
					message.conversationId,
					'message_updated',
					{
						messageId: message.id,
						changes: { deletedMode: event.mode, providerDeletedAt },
					},
					accountId,
				);
			}, `message_deleted:${accountId}:${event.providerMessageId}`, undefined, this.persistLaneForMessage(accountId, event.providerMessageId));
			return;
		}
		if (event.type === 'message_edited') {
			this.enqueuePersist(
				() => this.persistMessageEdit(accountId, event),
				`message_edited:${accountId}:${event.providerMessageId}`,
				undefined,
				this.persistLaneForMessage(accountId, event.providerMessageId),
			);
		}
	}

	/** Edits can land before the original row is persisted — retry briefly, like receipts. */
	private async persistMessageEdit(
		accountId: string,
		event: {
			providerMessageId: string;
			text: string;
			editedAt: Date;
			fromMe: boolean;
			aiReply?: { images: WhatsAppRichImage[] } | null;
		},
		attempt = 0,
	): Promise<void> {
		const message = await this.messageRepo.findOne({
			where: { accountId, providerMessageId: event.providerMessageId },
			select: ['id', 'conversationId', 'direction', 'text', 'editHistory'],
		});
		if (!message) {
			if (attempt < 3) {
				const timer = setTimeout(() => {
					this.enqueuePersist(
						() => this.persistMessageEdit(accountId, event, attempt + 1),
						`message_edited:${accountId}:${event.providerMessageId}`,
						undefined,
						this.persistLaneForMessage(accountId, event.providerMessageId),
					);
				}, 2000 * (attempt + 1));
				timer.unref?.();
			} else {
				this.logger.warn(
					`[WA EDIT] edited message ${event.providerMessageId} not found for account ${accountId}`,
				);
			}
			return;
		}
		if (event.aiReply) {
			await this.persistAiReplyEdit(accountId, message, event.text, event.aiReply.images);
			return;
		}
		const editHistory = appendWhatsAppEditHistory(message.editHistory, {
			previousText: message.text,
			text: event.text,
			editedAt: event.editedAt,
			by: whatsAppEditSource(message.direction, event.fromMe),
		});
		if (!editHistory) return;
		const editedAt = new Date(editHistory[editHistory.length - 1].editedAt);
		await this.messageRepo.update(message.id, {
			text: event.text,
			editedAt,
			editHistory,
		} as any);
		await this.emitScopedConversationEvent(
			message.conversationId,
			'message_updated',
			{
				messageId: message.id,
				changes: { text: event.text, editedAt, editHistory },
			},
			accountId,
		);
	}

	/** A growing Meta AI reply replaces its text, without an "edited" mark, and may bring pictures. */
	private async persistAiReplyEdit(
		accountId: string,
		{ id, conversationId }: { id: string; conversationId: string },
		text: string,
		images: WhatsAppRichImage[],
	): Promise<void> {
		const message = await this.messageRepo.findOne({ where: { id }, relations: ['attachments'] });
		if (!message) return;
		const changes: any = text ? { text } : {};
		// Its first piece can be empty, and is then saved as "not supported".
		if (String(message.type || '').toLowerCase() === 'unsupported') Object.assign(changes, { type: 'text', text });
		if (images.length && !message.attachments?.length) {
			changes.type = 'image';
			const raw = { ...((message.raw as any) || {}), richImages: images };
			await this.messageRepo.update(id, { ...changes, raw } as any);
			const saved = await this.attachmentRepo.save(
				richImageAttachments(message.providerMessageId, images).map((item) =>
					this.attachmentRepo.create({ ...item, messageId: id, storagePath: null, downloadStatus: 'pending' } as any),
				) as any,
			);
			changes.attachments = saved;
			this.queuePendingAttachmentDownloads([{ ...message, accountId, raw, attachments: saved } as any], accountId);
		} else if (Object.keys(changes).length) {
			await this.messageRepo.update(id, changes);
		} else {
			return;
		}
		await this.emitScopedConversationEvent(conversationId, 'message_updated', { messageId: id, changes }, accountId);
	}

	/** Group member receipts can land before the sent row is persisted — retry briefly. */
	private async persistMessageReceipts(
		accountId: string,
		providerMessageIdValue: string,
		receipts: NormalizedWhatsAppParticipantReceipt[],
		attempt = 0,
	): Promise<void> {
		const message = await this.messageRepo.findOne({
			where: { accountId, providerMessageId: providerMessageIdValue },
			select: ['id', 'conversationId', 'direction'],
		});
		if (!message) {
			if (attempt < 3) {
				const timer = setTimeout(() => {
					this.enqueuePersist(
						() => this.persistMessageReceipts(accountId, providerMessageIdValue, receipts, attempt + 1),
						`message_receipts:${accountId}:${providerMessageIdValue}`,
						undefined,
						this.persistLaneForMessage(accountId, providerMessageIdValue),
					);
				}, 2000 * (attempt + 1));
				timer.unref?.();
			}
			return;
		}
		if (message.direction !== WhatsAppMessageDirection.OUTBOUND) return;

		const byParticipant = new Map<
			string,
			{ deliveredAt: Date | null; readAt: Date | null; playedAt: Date | null }
		>();
		const earliest = (a: Date | null, b?: Date | null) =>
			!a ? b || null : !b ? a : a.getTime() <= b.getTime() ? a : b;
		for (const receipt of receipts || []) {
			const key = whatsAppReceiptBaseKey(receipt?.participantJid || '').slice(0, 200);
			if (!key || !key.includes('@')) continue;
			const row = byParticipant.get(key) || { deliveredAt: null, readAt: null, playedAt: null };
			row.deliveredAt = earliest(row.deliveredAt, receipt.deliveredAt);
			row.readAt = earliest(row.readAt, receipt.readAt);
			row.playedAt = earliest(row.playedAt, receipt.playedAt);
			byParticipant.set(key, row);
		}
		if (!byParticipant.size) return;

		const params: unknown[] = [];
		const values = [...byParticipant.entries()].map(([key, row], index) => {
			params.push(message.id, key, row.deliveredAt, row.readAt, row.playedAt);
			const base = index * 5;
			return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5})`;
		});
		await this.messageRepo.manager.query(
			`INSERT INTO whatsapp_message_receipts (message_id, participant_key, delivered_at, read_at, played_at)
			VALUES ${values.join(', ')}
			ON CONFLICT (message_id, participant_key) DO UPDATE SET
				delivered_at = COALESCE(LEAST(whatsapp_message_receipts.delivered_at, EXCLUDED.delivered_at), whatsapp_message_receipts.delivered_at, EXCLUDED.delivered_at),
				read_at = COALESCE(LEAST(whatsapp_message_receipts.read_at, EXCLUDED.read_at), whatsapp_message_receipts.read_at, EXCLUDED.read_at),
				played_at = COALESCE(LEAST(whatsapp_message_receipts.played_at, EXCLUDED.played_at), whatsapp_message_receipts.played_at, EXCLUDED.played_at),
				deleted_at = NULL,
				updated_at = now()`,
			params,
		);
		await this.emitScopedConversationEvent(
			message.conversationId,
			'message_receipts',
			{ messageId: message.id, providerMessageId: providerMessageIdValue },
			accountId,
		);
		await this.promoteGroupMessageStatus(accountId, message.id, providerMessageIdValue).catch(
			(error) =>
				this.logger.warn(
					`Group tick update failed for ${providerMessageIdValue}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				),
		);
	}

	private readonly groupMemberSyncAt = new Map<string, number>();

	/** WhatsApp group ticks: ✓✓ grey once every member has it, blue once every member read it. */
	private async promoteGroupMessageStatus(
		accountId: string,
		messageId: string,
		providerMessageIdValue: string,
	) {
		const message = await this.messageRepo.findOne({ where: { id: messageId } });
		if (!message) return;
		const conversation = await this.conversationRepo.findOne({
			where: { id: message.conversationId },
		});
		if (!conversation?.groupId || conversation.type !== WhatsAppConversationType.GROUP) return;
		const provider = this.providers.getProvider(accountId);
		let view = await this.buildGroupReceipts(conversation, message, provider);
		if (view && !view.participantsKnown && provider?.capabilities.groupParticipants) {
			const lastSync = this.groupMemberSyncAt.get(conversation.groupId) || 0;
			if (Date.now() - lastSync > 10 * 60_000) {
				this.groupMemberSyncAt.set(conversation.groupId, Date.now());
				await this.syncGroupMetadata(provider, accountId, conversation.providerChatId).catch(
					() => undefined,
				);
				view = await this.buildGroupReceipts(conversation, message, provider);
			}
		}
		if (!view?.participantsKnown || !view.total) return;
		if (view.remaining.length) return;
		const next = view.delivered.length ? 'delivered' : 'read';
		if (preferWhatsAppAckStatus(message.status, next) === message.status) return;
		void this.handleProviderEvent(accountId, {
			type: 'message_status',
			providerMessageId: providerMessageIdValue,
			status: next,
		});
	}

	private async buildGroupReceipts(
		conversation: WhatsAppConversation,
		message: WhatsAppMessage,
		provider: WhatsAppProvider | null | undefined,
	) {
		if (!conversation.groupId) return null;
		const [participants, receipts, account] = await Promise.all([
			this.participantRepo.find({ where: { groupId: conversation.groupId } }),
			this.messageRepo.manager
				.getRepository(WhatsAppMessageReceipt)
				.find({ where: { messageId: message.id } }),
			this.accountRepo.findOne({
				where: { id: conversation.accountId },
				select: ['id', 'phoneNumber'],
			}),
		]);
		const ownJids = (typeof provider?.getOwnJids === 'function' ? provider.getOwnJids() : []) || [];
		const identities = await this.reactionActorIdentities(conversation.accountId, conversation.groupId, [
			...participants.map((participant) => participant.waId),
			...receipts.map((receipt) => receipt.participantKey),
			...ownJids,
		]).catch(() => new Map());
		const identityOf = (key: string) => {
			const phone = String(identities.get(key)?.actorPhone || '').replace(/\D/g, '');
			return phone ? `p:${phone}` : `k:${whatsAppReceiptBaseKey(key)}`;
		};
		const selfIdentities = new Set(ownJids.map(identityOf));
		const accountPhone = String(account?.phoneNumber || '').replace(/\D/g, '');
		if (accountPhone) selfIdentities.add(`p:${accountPhone}`);
		const describe = (key: string) => {
			const identity = identities.get(key);
			return identity
				? { name: identity.actorName, phone: identity.actorPhone, avatarUrl: identity.actorAvatarUrl }
				: undefined;
		};
		const view = buildWhatsAppGroupReceiptView({
			members: participants.map((participant) => ({
				key: participant.waId,
				...(describe(participant.waId) || {}),
			})),
			receipts,
			selfIdentities,
			identityOf,
			describe,
		});
		return { ...view, participantsKnown: participants.length > 0 };
	}

	/** Serialize reaction writes per message — sendReaction emits an event that
	 *  also persists, so a concurrent API persist can hit uq_whatsapp_message_reaction_actor. */
	private reactionPersistChains = new Map<string, Promise<unknown>>();

	private async persistMessageReactions(
		accountId: string,
		providerMessageIdValue: string,
		reactions: Array<{
			actorKey: string;
			emoji: string;
			timestamp?: Date | null;
		}>,
	) {
		const lockKey = `${accountId}:${providerMessageIdValue}`;
		const previous = this.reactionPersistChains.get(lockKey) ?? Promise.resolve();
		const run = previous.catch(() => undefined).then(() =>
			this.writeMessageReactions(accountId, providerMessageIdValue, reactions),
		);
		this.reactionPersistChains.set(lockKey, run);
		try {
			return await run;
		} finally {
			if (this.reactionPersistChains.get(lockKey) === run) {
				this.reactionPersistChains.delete(lockKey);
			}
		}
	}

	private async writeMessageReactions(
		accountId: string,
		providerMessageIdValue: string,
		reactions: Array<{
			actorKey: string;
			emoji: string;
			timestamp?: Date | null;
		}>,
	) {
		const message = await this.messageRepo.findOne({
			where: { accountId, providerMessageId: providerMessageIdValue },
		});
		if (!message) return [];

		const previous = await this.reactionRepo
			.find({ where: { messageId: message.id }, select: ['actorKey', 'emoji', 'reactedAt'] })
			.catch(() => [] as WhatsAppMessageReaction[]);
		const previousByActor = new Map(previous.map((row) => [row.actorKey, row]));
		const byActor = new Map<
			string,
			{ actorKey: string; emoji: string; reactedAt: Date | null }
		>();
		for (const reaction of reactions || []) {
			const actorKey = String(reaction?.actorKey || '')
				.trim()
				.slice(0, 200);
			const emoji = String(reaction?.emoji || '')
				.trim()
				.slice(0, 32);
			if (!actorKey || !emoji) continue;
			const given = reaction.timestamp ? new Date(reaction.timestamp) : null;
			const prior = previousByActor.get(actorKey);
			// Snapshots often omit timestamps; keep the stored time while the emoji is unchanged.
			const reactedAt =
				given && !Number.isNaN(given.getTime())
					? given
					: prior?.emoji === emoji
						? prior.reactedAt || null
						: null;
			byActor.set(actorKey, { actorKey, emoji, reactedAt });
		}
		const uniqueReactions = [...byActor.values()];

		await this.reactionRepo.manager.transaction(async (manager) => {
			// Hard delete (soft-deleted rows would still violate the unique pair).
			await manager
				.createQueryBuilder()
				.delete()
				.from(WhatsAppMessageReaction)
				.where('message_id = :messageId', { messageId: message.id })
				.execute();
			if (uniqueReactions.length) {
				await manager.save(
					WhatsAppMessageReaction,
					uniqueReactions.map((reaction) =>
						manager.create(WhatsAppMessageReaction, {
							messageId: message.id,
							actorKey: reaction.actorKey,
							emoji: reaction.emoji,
							reactedAt: reaction.reactedAt,
						}),
					),
				);
			}
		});
		const saved = await this.reactionRepo.find({
			where: { messageId: message.id },
			order: { created_at: 'ASC' },
		});
		const reactionConversation = await this.conversationRepo
			.findOne({ where: { id: message.conversationId }, select: ['id', 'groupId'] })
			.catch(() => null);
		const identities = await this.reactionActorIdentities(
			accountId,
			reactionConversation?.groupId,
			saved.map((reaction) => reaction.actorKey),
		).catch(() => new Map());
		const serialized = saved.map((reaction) => ({
			id: reaction.id,
			actorKey: reaction.actorKey,
			emoji: reaction.emoji,
			reactedAt: reaction.reactedAt,
			...(identities.get(reaction.actorKey) || {}),
		}));
		const scope = await this.emitScopedConversationEvent(
			message.conversationId,
			'message_reactions',
			{
				messageId: message.id,
				providerMessageId: providerMessageIdValue,
				reactions: serialized,
			},
			accountId,
		);
		// WhatsApp inbox: only rewrite the chat-list row when the reacted message is
		// still the latest previewable message (do not clobber a newer reply).
		const lastPreviewById = await this.findLastPreviewMessages([message.conversationId]);
		const lastPreview = lastPreviewById.get(message.conversationId);
		if (lastPreview?.id === message.id) {
			const peerReactions = serialized.filter(
				(reaction) => String(reaction.actorKey || '') !== 'me',
			);
			let newestPeerAt: Date | null = null;
			for (const reaction of peerReactions) {
				const at = reaction.reactedAt ? new Date(reaction.reactedAt) : null;
				if (!at || Number.isNaN(at.getTime())) continue;
				if (!newestPeerAt || at.getTime() > newestPeerAt.getTime()) {
					newestPeerAt = at;
				}
			}
			if (newestPeerAt) {
				const conversation = await this.conversationRepo.findOne({
					where: { id: message.conversationId },
				});
				if (conversation) {
					const previous = conversation.lastMessageAt
						? new Date(conversation.lastMessageAt).getTime()
						: 0;
					if (newestPeerAt.getTime() >= previous) {
						await this.conversationRepo.update(conversation.id, {
							lastMessageAt: newestPeerAt,
						});
					}
				}
			}
			this.scheduleConversationUpdated(
				accountId,
				{
					conversationId: message.conversationId,
					...(newestPeerAt ? { lastMessageAt: newestPeerAt } : {}),
					preview: {
						id: message.id,
						providerMessageId: message.providerMessageId,
						providerTimestamp: message.providerTimestamp,
						type: message.type,
						text: message.text,
						direction: message.direction,
						status: message.status,
						reactions: serialized,
					},
				},
				scope,
			);
		}
		return serialized;
	}

	/** WhatsApp Web media downloads all run through one Puppeteer page. Letting a
	 *  chat full of photos and voice notes hit it at once made every request time
	 *  out, so only a couple are in flight at a time. */
	private async withMediaDownloadSlot<T>(task: () => Promise<T>): Promise<T> {
		while (this.activeMediaDownloads >= this.maxConcurrentMediaDownloads) {
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		this.activeMediaDownloads += 1;
		try {
			return await task();
		} finally {
			this.activeMediaDownloads -= 1;
		}
	}

	/** Cached (10 s) account row for hot write paths; throws like `findOneByOrFail`. */
	private async requireAccountSnapshot(accountId: string) {
		const account = await this.access.getAccountSnapshot(accountId);
		if (!account) throw new NotFoundException('WhatsApp account not found');
		return account;
	}

	private enqueuePersist(
		task: () => Promise<unknown>,
		context = 'unknown',
		onDropped?: (error: unknown) => Promise<unknown> | undefined,
		lane = 'global',
	) {
		const previous = this.persistLanes.get(lane) || Promise.resolve();
		const next = previous
			.then(() => this.runPersistTask(task, context, onDropped))
			.catch((error) =>
				this.logger.error(
					`WhatsApp persistence queue failed (${context})`,
					error instanceof Error ? error.stack : String(error),
				),
			);
		this.persistLanes.set(lane, next);
		void next.finally(() => {
			if (this.persistLanes.get(lane) === next) this.persistLanes.delete(lane);
		});
	}

	private async runPersistTask(
		task: () => Promise<unknown>,
		context: string,
		onDropped?: (error: unknown) => Promise<unknown> | undefined,
	) {
		await this.acquirePersistSlot();
		try {
			let lastError: unknown;
			for (let attempt = 1; attempt <= 3; attempt += 1) {
				try {
					await task();
					lastError = undefined;
					break;
				} catch (error) {
					lastError = error;
					this.logger.warn(
						`WhatsApp persistence failed (${context}), attempt ${attempt}/3: ${
							error instanceof Error ? error.message : String(error)
						}`,
					);
					if (attempt < 3) {
						await new Promise((resolve) => setTimeout(resolve, attempt * 250));
					}
				}
			}
			if (lastError) {
				this.logger.error(
					`WhatsApp persistence failed after retries (${context})`,
					lastError instanceof Error ? lastError.stack : String(lastError),
				);
				await onDropped?.(lastError);
			}
		} finally {
			this.releasePersistSlot();
		}
	}

	private async acquirePersistSlot() {
		if (this.activePersists < this.maxConcurrentPersists) {
			this.activePersists += 1;
			return;
		}
		await new Promise<void>((resolve) => this.persistSlotWaiters.push(resolve));
	}

	private releasePersistSlot() {
		const waiter = this.persistSlotWaiters.shift();
		if (waiter) waiter();
		else this.activePersists -= 1;
	}

	private rememberMessagePersistLane(accountId: string, providerMessageId: string, lane: string) {
		const key = `${accountId}:${providerMessageId}`;
		this.messagePersistLane.delete(key);
		this.messagePersistLane.set(key, lane);
		trimMapToMax(this.messagePersistLane, MESSAGE_PERSIST_LANE_MAX);
	}

	private persistLaneForMessage(accountId: string, providerMessageId?: string | null) {
		return (
			this.messagePersistLane.get(`${accountId}:${providerMessageId || ''}`) ||
			`${accountId}:acks`
		);
	}

	/** Resolves once every persist lane has drained (tests / shutdown). */
	async whenPersistIdle() {
		while (this.persistLanes.size) {
			await Promise.all([...this.persistLanes.values()]);
		}
	}

	private enqueueInboxSync<T>(accountId: string, task: () => Promise<T>): Promise<T> {
		if (this.inboxSyncTail.has(accountId)) {
			this.logger.debug(
				`Inbox sync joined existing job for ${accountId} (skipped-because-locked)`,
			);
		}
		const previous = this.inboxSyncTail.get(accountId) || Promise.resolve();
		const next = previous.catch(() => undefined).then(task);
		this.inboxSyncTail.set(accountId, next);
		void next.finally(() => {
			if (this.inboxSyncTail.get(accountId) === next) {
				this.inboxSyncTail.delete(accountId);
			}
		});
		return next;
	}

	private enqueueHistoryPersist(task: () => Promise<unknown>, context = 'history') {
		this.historyPersistPending += 1;
		this.logger.debug(
			`History persist queued (${context}) depth=${this.historyPersistPending}`,
		);
		this.historyPersistQueue = this.historyPersistQueue
			.then(async () => {
				try {
					await task();
				} catch (error) {
					this.logger.warn(
						`WhatsApp history persist failed (${context}): ${
							error instanceof Error ? error.message : String(error)
						}`,
					);
				} finally {
					this.historyPersistPending = Math.max(0, this.historyPersistPending - 1);
				}
			})
			.catch((error) => {
				this.historyPersistPending = Math.max(0, this.historyPersistPending - 1);
				this.logger.error(
					`WhatsApp history persist queue failed (${context})`,
					error instanceof Error ? error.stack : String(error),
				);
			});
	}

	private scheduleHistoryInboxReconcile(
		accountId: string,
		totals: { chats: number; messages: number },
	) {
		const previous = this.historyInboxTotals.get(accountId) || { chats: 0, messages: 0 };
		this.historyInboxTotals.set(accountId, {
			chats: previous.chats + (Number(totals.chats) || 0),
			messages: previous.messages + (Number(totals.messages) || 0),
		});
		const existing = this.historyInboxDebounceTimers.get(accountId);
		if (existing) clearTimeout(existing);
		this.gateway.emitAccountEvent(accountId, 'sync_progress', {
			accountId,
			progress: 55,
			stage: 'hydrating',
			source: 'history_sync',
			background: true,
			chats: this.historyInboxTotals.get(accountId)?.chats || 0,
			messages: this.historyInboxTotals.get(accountId)?.messages || 0,
		});
		const timer = setTimeout(() => {
			this.historyInboxDebounceTimers.delete(accountId);
			const aggregated = this.historyInboxTotals.get(accountId);
			this.historyInboxTotals.delete(accountId);
			void this.finishHistoryInboxReconcile(accountId, aggregated);
		}, this.historyInboxDebounceMs);
		timer.unref?.();
		this.historyInboxDebounceTimers.set(accountId, timer);
	}

	private async finishHistoryInboxReconcile(
		accountId: string,
		totals?: { chats: number; messages: number },
	) {
		const provider = this.providers.getProvider(accountId);
		if (!provider || provider.getState() !== 'connected') return;
		try {
			const result = await this.syncChatsInternal(accountId, provider, 500, {
				syncGroupParticipants: false,
				emitProgress: false,
			});
			await this.markAccountHydrated(accountId, { history: true });
			this.logger.log(
				`History hydrate complete for ${accountId}: chats=${totals?.chats || result?.count || 0} messages=${totals?.messages || 0}`,
			);
			this.gateway.emitAccountEvent(accountId, 'sync_completed', {
				...result,
				progress: 100,
				source: 'history_sync',
				background: true,
				chats: totals?.chats || result?.count || 0,
				messages: totals?.messages || 0,
			});
		} catch (error) {
			this.logger.warn(
				`Post-history inbox sync failed for ${accountId}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
	}

	private async persistHistoryBatch(
		accountId: string,
		messages: NormalizedWhatsAppMessage[],
	) {
		const incoming = (Array.isArray(messages) ? messages : []).filter(
			(item) =>
				item?.providerMessageId &&
				isSupportedInboxChatId(item.chatId) &&
				hasChatVisibleContent(item),
		);
		if (!incoming.length) return { inserted: 0 };
		const started = Date.now();
		const account = await this.requireAccountSnapshot(accountId);
		const byChat = new Map<string, NormalizedWhatsAppMessage[]>();
		for (const message of incoming) {
			const list = byChat.get(message.chatId) || [];
			list.push(message);
			byChat.set(message.chatId, list);
		}
		const conversationByChatId = new Map<string, WhatsAppConversation>();
		for (const chatId of byChat.keys()) {
			const sample = byChat.get(chatId)?.[0];
			const conversation = await this.ensureConversation(accountId, chatId, {
				title: sample?.fromMe || isGroupChatId(chatId) ? null : sample?.contactName || null,
				// History from before a delete does not bring the chat back; newer history does.
				activityAt: (byChat.get(chatId) || []).reduce((latest: number, item: any) => {
					const at = new Date(item?.timestamp || 0).getTime();
					return Number.isFinite(at) && at > latest ? at : latest;
				}, 0) || null,
			});
			conversationByChatId.set(chatId, conversation);
		}

		const providerIds = incoming.map((item) => item.providerMessageId);
		const existingIds = new Set<string>();
		const incomingById = new Map(incoming.map((item) => [item.providerMessageId, item]));
		for (let index = 0; index < providerIds.length; index += 200) {
			const slice = providerIds.slice(index, index + 200);
			const rows = await this.messageRepo.find({
				where: { accountId, providerMessageId: In(slice) },
				select: ['id', 'conversationId', 'providerMessageId', 'deletedMode', 'type'],
			});
			for (const row of rows) {
				existingIds.add(row.providerMessageId);
				const item = incomingById.get(row.providerMessageId);
				if (item?.deletedMode) await this.markDeletedFromHistory(accountId, row, item);
				if (
					item &&
					(row.type === 'unsupported' || (row.deletedMode === 'everyone' && (item.text || item.attachments?.length)))
				) {
					// Its content came after the deletion did, or an older server could not read it.
					await this.persistMessage(accountId, item, null, false, { emitEvents: false }).catch(() => null);
				}
			}
		}

		let fresh = incoming.filter((item) => !existingIds.has(item.providerMessageId));
		// A deleted message comes under the id of its deletion: one we already hold as deleted, at the
		// same moment, is the same message and must not appear twice.
		if (fresh.some((item) => item.deletedMode)) {
			const held = await this.messageRepo.find({
				where: {
					conversationId: In([...conversationByChatId.values()].map((item) => item.id)),
					deletedMode: 'everyone',
				},
				select: ['id', 'conversationId', 'direction', 'providerTimestamp'],
			});
			fresh = fresh.filter(
				(item) =>
					!item.deletedMode ||
					item.text ||
					item.attachments?.length ||
					!held.some(
						(row) =>
							row.conversationId === conversationByChatId.get(item.chatId)?.id &&
							(row.direction === WhatsAppMessageDirection.OUTBOUND) === Boolean(item.fromMe) &&
							Math.abs(+new Date(row.providerTimestamp) - +new Date(item.timestamp)) <= 2_000,
					),
			);
		}
		if (!fresh.length) return { inserted: 0 };

		const now = new Date();
		const rows = fresh.map((item) => {
			const conversation = conversationByChatId.get(item.chatId);
			const timestamp =
				item.timestampReliable !== false && item.timestamp?.getTime?.() > 0
					? item.timestamp
					: conversation?.lastMessageAt || item.timestamp || now;
			return {
				id: randomUUID(),
				accountId,
				conversationId: conversation!.id,
				providerMessageId: item.providerMessageId,
				providerName: account.providerName,
				direction: item.fromMe
					? WhatsAppMessageDirection.OUTBOUND
					: WhatsAppMessageDirection.INBOUND,
				senderWaId: item.senderWaId || null,
				senderUserId: null,
				type: item.type || 'text',
				text: item.text || null,
				status: item.fromMe ? WhatsAppMessageStatus.SENT : WhatsAppMessageStatus.DELIVERED,
				statusUpdatedAt: now,
				quotedProviderMessageId: item.quotedProviderMessageId || null,
				isStarred: Boolean(item.isStarred),
				isForwarded: Boolean(item.isForwarded),
				deletedMode: item.deletedMode || 'none',
				providerDeletedAt: item.deletedAt || null,
				providerTimestamp: timestamp,
				raw: safeProviderMetadata(item.raw),
				created_at: now,
				updated_at: now,
			};
		});

		try {
			await this.messageRepo
				.createQueryBuilder()
				.insert()
				.into(WhatsAppMessage)
				.values(rows as any)
				.orIgnore()
				.execute();
		} catch (error) {
			this.logger.warn(
				`Bulk history insert failed for ${accountId}, falling back per message: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
			for (const item of fresh) {
				await this.persistMessage(accountId, item, null, false, {
					emitEvents: false,
				}).catch(() => null);
			}
			return { inserted: fresh.length };
		}

		const inserted = await this.messageRepo.find({
			where: {
				accountId,
				providerMessageId: In(fresh.map((item) => item.providerMessageId)),
			},
			select: ['id', 'providerMessageId'],
		});
		const idByProviderId = new Map(
			inserted.map((row) => [row.providerMessageId, row.id]),
		);
		const attachments = [];
		for (const item of fresh) {
			if (!item.attachments?.length) continue;
			const messageId = idByProviderId.get(item.providerMessageId);
			if (!messageId) continue;
			for (const attachment of item.attachments) {
				attachments.push({
					id: randomUUID(),
					messageId,
					type: attachment.type,
					mimeType: attachment.mimeType || null,
					fileName: attachment.fileName || null,
					fileSizeBytes: attachment.fileSizeBytes
						? String(attachment.fileSizeBytes)
						: null,
					providerMediaId: attachment.providerMediaId || item.providerMessageId,
					storagePath: null,
					downloadStatus: 'pending',
					created_at: now,
					updated_at: now,
				});
			}
		}
		if (attachments.length) {
			await this.attachmentRepo
				.createQueryBuilder()
				.insert()
				.into(WhatsAppMessageAttachment)
				.values(attachments as any)
				.orIgnore()
				.execute()
				.catch(() => undefined);
		}

		for (const [chatId, chatMessages] of byChat) {
			const conversation = conversationByChatId.get(chatId);
			if (!conversation) continue;
			let latest = conversation.lastMessageAt
				? new Date(conversation.lastMessageAt).getTime()
				: 0;
			for (const item of chatMessages) {
				if (item.timestampReliable === false) continue;
				const at = item.timestamp?.getTime?.() || 0;
				if (at > latest) latest = at;
			}
			if (latest && latest !== (conversation.lastMessageAt?.getTime?.() || 0)) {
				await this.conversationRepo.update(conversation.id, {
					lastMessageAt: new Date(latest),
				} as any);
			}
		}
		this.logger.log(
			`History persist account=${accountId} chats=${byChat.size} incoming=${incoming.length} inserted=${fresh.length} durationMs=${Date.now() - started} queueDepth=${this.historyPersistPending}`,
		);
		return { inserted: fresh.length };
	}

	/** Deleted on WhatsApp while we were not connected: say so, and keep our copy of its content. */
	private async markDeletedFromHistory(
		accountId: string,
		row: Pick<WhatsAppMessage, 'id' | 'conversationId' | 'deletedMode'>,
		deleted: NormalizedWhatsAppMessage,
	) {
		if (!deleted.deletedMode || (row.deletedMode && row.deletedMode !== 'none')) return;
		const changes = { deletedMode: deleted.deletedMode, providerDeletedAt: deleted.deletedAt || new Date() };
		await this.messageRepo.update(row.id, changes);
		Object.assign(row, changes);
		await this.emitScopedConversationEvent(
			row.conversationId,
			'message_updated',
			{ messageId: row.id, changes },
			accountId,
		);
	}

	/**
	 * The phone erases what a deleted message said, but a copy may be here: the same message in
	 * another number of the same owner (the other side of the chat, or a shared group), or the
	 * text inside a reply that quoted it. View-once content is never brought back.
	 */
	private async restoreDeletedContent(conversation: WhatsAppConversation, rows: WhatsAppMessage[]) {
		const wanted = new Map(
			rows.filter((row) => isEmptyDeletedMessage(row)).map((row) => [row.providerMessageId, row]),
		);
		if (!wanted.size) return;
		const copies: Array<{ id: string }> = await this.messageRepo.query(
			`SELECT m.id
			   FROM whatsapp_accounts mine
			   JOIN whatsapp_accounts other ON other.owner_admin_id = mine.owner_admin_id AND other.id <> mine.id
			   JOIN whatsapp_messages m ON m.account_id = other.id
			  WHERE mine.id = $1 AND m.deleted_at IS NULL AND m.provider_message_id = ANY($2)`,
			[conversation.accountId, [...wanted.keys()]],
		);
		const sources = copies.length
			? await this.messageRepo.find({
					where: { id: In(copies.map((copy) => copy.id)) },
					relations: ['attachments'],
				})
			: [];
		// Same id and same moment: the same message.
		const pairs = sources
			.map((source) => ({ source, row: wanted.get(source.providerMessageId) }))
			.filter(({ source, row }) => row && Math.abs(+new Date(source.providerTimestamp) - +new Date(row.providerTimestamp)) < 10 * 60_000);
		const left = [...wanted.values()].filter((row) => !pairs.some((pair) => pair.row === row));
		if (left.length) pairs.push(...(await this.findDeletedCopiesByTime(conversation, rows, left)));
		for (const { source, row } of pairs) {
			if (!row || (!source.text && !source.attachments?.length)) continue;
			if (String(source.type) === 'view_once' || isWhatsAppViewOnceRaw(source.raw)) continue;
			const sourceRaw: any = source.raw;
			const raw = sourceRaw?.message
				? {
						...sourceRaw,
						key: {
							remoteJid: conversation.providerChatId,
							id: source.providerMessageId,
							fromMe: row.direction === WhatsAppMessageDirection.OUTBOUND,
							...(isGroupChatId(conversation.providerChatId) && row.senderWaId
								? { participant: row.senderWaId }
								: {}),
						},
					}
				: row.raw;
			const changes = { type: source.type, text: source.text, raw };
			// Two people opening the chat at once must not add the file twice.
			const claimed = await this.messageRepo.update({ id: row.id, type: row.type, text: IsNull() }, changes as any);
			if (claimed?.affected === 0) continue;
			Object.assign(row, changes);
			if (source.attachments?.length) {
				row.attachments = (await this.attachmentRepo.save(
					source.attachments.map((item) =>
						this.attachmentRepo.create({
							messageId: row.id,
							type: item.type,
							mimeType: item.mimeType,
							fileName: item.fileName,
							fileSizeBytes: item.fileSizeBytes,
							providerMediaId: item.providerMediaId,
							storagePath: item.storagePath,
							downloadStatus: item.storagePath ? item.downloadStatus : 'pending',
						} as any),
					) as any,
				)) as any;
			}
			wanted.delete(row.providerMessageId);
		}
		if (!wanted.size) return;
		const replies = await this.messageRepo.find({
			where: { conversationId: conversation.id, quotedProviderMessageId: In([...wanted.keys()]) },
			select: ['id', 'quotedProviderMessageId', 'raw'],
		});
		for (const reply of replies) {
			const row = wanted.get(String(reply.quotedProviderMessageId));
			const text = quotedTextFromRaw(reply.raw);
			if (!row || !text) continue;
			await this.messageRepo.update(row.id, { text });
			row.text = text;
			wanted.delete(row.providerMessageId);
		}
	}

	/**
	 * A phone's history lists a deleted message under the id of the deletion, not its own, so the
	 * copy has another id. It is found by its place: the same chat seen from another number of the
	 * same owner (the two share messages, or are each other's phone), sent within two seconds, and
	 * not a message this chat already has. Anything but one clear match is left alone.
	 */
	private async findDeletedCopiesByTime(
		conversation: WhatsAppConversation,
		page: WhatsAppMessage[],
		deleted: WhatsAppMessage[],
	) {
		const found: Array<{ rowId: string; id: string }> = await this.messageRepo.query(
			`WITH same_chat AS (
				SELECT m.conversation_id AS id
				  FROM whatsapp_accounts mine
				  JOIN whatsapp_accounts other ON other.owner_admin_id = mine.owner_admin_id AND other.id <> mine.id
				  JOIN whatsapp_messages m ON m.account_id = other.id AND m.provider_message_id = ANY($3)
				 WHERE mine.id = $1
				UNION
				SELECT oc.id
				  FROM whatsapp_accounts mine
				  JOIN whatsapp_conversations c ON c.id = $2 AND c.type = 'direct'
				  JOIN whatsapp_contacts ct ON ct.id = c.contact_id
				  JOIN whatsapp_accounts other ON other.owner_admin_id = mine.owner_admin_id AND other.id <> mine.id
				   AND regexp_replace(other.phone_number, '\\D', '', 'g') = regexp_replace(ct.phone_number, '\\D', '', 'g')
				  JOIN whatsapp_conversations oc ON oc.account_id = other.id AND oc.type = 'direct'
				  JOIN whatsapp_contacts oct ON oct.id = oc.contact_id
				   AND regexp_replace(oct.phone_number, '\\D', '', 'g') = regexp_replace(mine.phone_number, '\\D', '', 'g')
				 WHERE mine.id = $1 AND length(ct.phone_number) > 7 AND length(mine.phone_number) > 7
			)
			SELECT w.id AS "rowId", m.id
			  FROM whatsapp_messages w
			  JOIN whatsapp_conversations c ON c.id = w.conversation_id
			  JOIN whatsapp_messages m ON m.conversation_id IN (SELECT id FROM same_chat)
			   AND m.provider_timestamp BETWEEN w.provider_timestamp - interval '2 seconds' AND w.provider_timestamp + interval '2 seconds'
			 WHERE w.id = ANY($4::uuid[])
			   AND m.deleted_at IS NULL
			   AND (m.direction <> w.direction OR (c.type <> 'direct' AND w.direction = 'inbound'))
			   AND NOT EXISTS (
				SELECT 1 FROM whatsapp_messages own
				 WHERE own.account_id = $1 AND own.provider_message_id = m.provider_message_id
			   )`,
			[
				conversation.accountId,
				conversation.id,
				page.filter((row) => !deleted.includes(row)).map((row) => row.providerMessageId),
				deleted.map((row) => row.id),
			],
		);
		if (!found.length) return [];
		const sources = await this.messageRepo.find({
			where: { id: In(found.map((item) => item.id)) },
			relations: ['attachments'],
		});
		// The same message can be held by several of the owner's numbers: one id is one message.
		const idsOf = new Map<string, Set<string>>();
		const rowsOf = new Map<string, Set<string>>();
		const matches: Array<{ source: WhatsAppMessage; row: WhatsAppMessage | undefined }> = [];
		for (const { rowId, id } of found) {
			const source = sources.find((item) => item.id === id);
			if (!source) continue;
			idsOf.set(rowId, (idsOf.get(rowId) || new Set()).add(source.providerMessageId));
			rowsOf.set(source.providerMessageId, (rowsOf.get(source.providerMessageId) || new Set()).add(rowId));
			matches.push({ source, row: deleted.find((item) => item.id === rowId) });
		}
		return matches.filter(
			({ source, row }) => row && idsOf.get(row.id)?.size === 1 && rowsOf.get(source.providerMessageId)?.size === 1,
		);
	}

	private clearBootstrapUnlock(accountId: string) {
		const timer = this.bootstrapUnlockTimers.get(accountId);
		if (timer) clearTimeout(timer);
		this.bootstrapUnlockTimers.delete(accountId);
	}

	private abortBootstrap(
		accountId: string,
		reason: 'phone_closed' | 'connection_lost' | 'timeout' = 'connection_lost',
	) {
		if (!this.bootstrapping.has(accountId)) return;
		this.clearBootstrapUnlock(accountId);
		this.bootstrapping.delete(accountId);
		const message =
			reason === 'phone_closed'
				? 'Inbox sync paused because the linked device socket closed. It will reconnect on its own.'
				: reason === 'timeout'
					? 'Inbox sync is taking longer than expected. Tap Sync to continue.'
					: 'WhatsApp connection dropped during sync. The linked device will reconnect.';
		this.gateway.emitAccountEvent(accountId, 'sync_failed', {
			message,
			reason,
			progress: 0,
		});
	}

	private async markAccountHydrated(
		accountId: string,
		options: { history?: boolean } = {},
	) {
		const account = await this.accountRepo.findOne({
			where: { id: accountId },
			select: ['id', 'initialHydratedAt'],
		});
		if (!account) return;
		const now = new Date();
		const updates: Partial<WhatsAppAccount> = {};
		if (!account.initialHydratedAt) updates.initialHydratedAt = now;
		if (options.history !== false) updates.lastHistorySyncAt = now;
		if (!Object.keys(updates).length) return;
		await this.accountRepo.update(accountId, updates);
	}

	/**
	 * Raises every chat to its newest stored message. Fixes chats an earlier sync moved backwards
	 * and tells open dashboards to refresh the list quietly when anything changed.
	 */
	async repairInboxOrder(accountId: string) {
		const result = await this.conversationRepo.query(REPAIR_INBOX_ORDER_SQL, [accountId]);
		const rows = Array.isArray(result?.[0]) ? result[0] : Array.isArray(result) ? result : [];
		const repaired = rows.length;
		if (repaired) {
			this.logger.warn(`[WA] inbox order repaired account=${accountId} chats=${repaired}`);
			this.gateway.emitAccountEvent(accountId, 'sync_completed', {
				progress: 100,
				background: true,
				source: 'order_repair',
				repaired,
			});
		}
		return repaired;
	}

	/** Accounts whose phone address book was pulled since this process started. */
	private readonly addressBookPulled = new Set<string>();

	private async runIncrementalReconnect(accountId: string) {
		const provider = this.providers.getProvider(accountId);
		if (!provider || provider.getState() !== 'connected') return;
		// After a relink the new session has no saved-contact names until the address book is
		// pulled; without it chats showed WhatsApp's masked numbers. Once per account per process.
		const pullAddressBook = !this.addressBookPulled.has(accountId);
		try {
			await this.syncChatsInternal(accountId, provider, 500, {
				syncGroupParticipants: false,
				emitProgress: false,
				pullAddressBook,
			});
			if (pullAddressBook) this.addressBookPulled.add(accountId);
			await this.markAccountHydrated(accountId, { history: true });
			await this.repairInboxOrder(accountId);
		} catch (error) {
			this.logger.debug(
				`Incremental WhatsApp reconnect sync skipped for ${accountId}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
	}

	private scheduleBootstrap(accountId: string) {
		if (this.bootstrapping.has(accountId)) return;
		void this.startBootstrap(accountId);
	}

	private async startBootstrap(accountId: string) {
		if (this.bootstrapping.has(accountId)) return;
		const account = await this.accountRepo.findOne({
			where: { id: accountId },
			select: ['id', 'initialHydratedAt'],
		});
		const existingCount = account?.initialHydratedAt
			? 1
			: await this.conversationRepo.count({ where: { accountId } });
		if (account?.initialHydratedAt || existingCount > 0) {
			if (!account?.initialHydratedAt && existingCount > 0) {
				await this.markAccountHydrated(accountId, { history: true });
			}
			void this.runIncrementalReconnect(accountId);
			return;
		}

		this.bootstrapping.add(accountId);
		this.clearBootstrapUnlock(accountId);
		// Baileys history can take several minutes on first link; unlock soft.
		const unlockTimer = setTimeout(() => {
			void (async () => {
				if (!this.bootstrapping.has(accountId)) return;
				const count = await this.conversationRepo.count({ where: { accountId } });
				this.clearBootstrapUnlock(accountId);
				this.bootstrapping.delete(accountId);
				if (count > 0) {
					await this.markAccountHydrated(accountId, { history: true });
					this.gateway.emitAccountEvent(accountId, 'sync_completed', {
						progress: 100,
						count,
						softTimeout: true,
					});
					return;
				}
				this.gateway.emitAccountEvent(accountId, 'sync_failed', {
					message: 'Inbox sync did not finish. Tap Sync to try again.',
					reason: 'timeout',
				});
			})();
		}, 300_000);
		this.bootstrapUnlockTimers.set(accountId, unlockTimer);
		unlockTimer.unref?.();

		const run = (attempt: number) => {
			if (!this.bootstrapping.has(accountId)) return;
			void this.waitForInboxReady(accountId, 120_000)
				.then(ready => {
					if (!this.bootstrapping.has(accountId)) return null;
					if (!ready) {
						throw new Error(
							'WhatsApp is not ready yet. The linked device is still connecting.',
						);
					}
					return this.bootstrapAccount(accountId);
				})
				.then(async (result) => {
					if (!result || !this.bootstrapping.has(accountId)) return;
					this.clearBootstrapUnlock(accountId);
					this.bootstrapping.delete(accountId);
					await this.markAccountHydrated(accountId, { history: true });
					await this.repairInboxOrder(accountId).catch(() => 0);
					this.gateway.emitAccountEvent(accountId, 'sync_completed', {
						...result,
						progress: 100,
					});
				})
				.catch((error) => {
					if (!this.bootstrapping.has(accountId)) return;
					const message = error instanceof Error ? error.message : String(error);
					const retryable =
						/not ready|not connected|listChats|syncing|keep WhatsApp open/i.test(
							message,
						) || message.includes('timed out');
					if (retryable && attempt < 4) {
						this.gateway.emitAccountEvent(accountId, 'sync_progress', {
							accountId,
							progress: 20,
							stage: 'retry',
							attempt,
						});
						setTimeout(() => run(attempt + 1), 4000 * attempt);
						return;
					}
					this.clearBootstrapUnlock(accountId);
					this.bootstrapping.delete(accountId);
					this.gateway.emitAccountEvent(accountId, 'sync_failed', {
						message,
						reason: 'failed',
					});
				});
		};
		setTimeout(() => run(1), 2000);
	}

	private async waitForInboxReady(accountId: string, timeoutMs = 90000) {
		const started = Date.now();
		while (Date.now() - started < timeoutMs) {
			const provider = this.providers.getProvider(accountId);
			if (!provider || provider.getState() !== 'connected') return false;
			try {
				// Light probe — never run the full getChats retry/getAllChats storm here.
				if (typeof provider.isHistoryReady === 'function') {
					if (await provider.isHistoryReady()) return true;
				} else {
					const chats = await provider.getChats(1);
					if (Array.isArray(chats)) return true;
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (!/not ready|not connected|listChats|null|cooling down/i.test(message)) {
					throw error;
				}
			}
			await new Promise(resolve => setTimeout(resolve, 2000));
		}
		return false;
	}

	async bootstrapAccount(accountId: string, limit = 500) {
		const provider = this.requireProvider(accountId);
		this.gateway.emitAccountEvent(accountId, 'sync_started', {
			accountId,
			progress: 10,
			stage: 'starting',
		});
		this.gateway.emitAccountEvent(accountId, 'sync_progress', {
			accountId,
			progress: 25,
			stage: 'chats',
		});
		// Inbox order repair only — skip heavy contact sync during bootstrap.
		const chats = provider.capabilities.history
			? await this.syncChatsInternal(accountId, provider, limit, {
					syncGroupParticipants: false,
				})
			: { supported: false, count: 0 };
		this.gateway.emitAccountEvent(accountId, 'sync_progress', {
			accountId,
			progress: 90,
			stage: 'chats_done',
			chats,
		});
		// Do NOT prefetch message history for top N chats here.
		// That stampeded getMessages while ChatStore was still empty, blocked the
		// open-chat path, and felt like "endless sync" — WhatsApp Web loads
		// history on demand when a chat is opened (plus live onMessage).
		void this.statusService.syncFromProvider(accountId).catch(() => undefined);
		return {
			contacts: { supported: false, skipped: true },
			chats,
			progress: 100,
		};
	}

	/**
	 * Optional deep warm — kept for manual/ops use. Not called from bootstrap.
	 * Prefer on-demand sync/latest when the user opens a conversation.
	 */
	private async prefetchTopChatHistories(
		accountId: string,
		chatLimit = 5,
		messageLimit = 30,
	) {
		const provider = this.requireProvider(accountId);
		if (!provider.capabilities?.history) return { warmed: 0 };
		if (typeof provider.isChatStoreHydrated === 'function') {
			const ready = await provider.isChatStoreHydrated().catch(() => false);
			if (!ready) {
				this.logger.warn(
					`prefetchTopChatHistories skipped for ${accountId}: ChatStore not hydrated`,
				);
				return { warmed: 0 };
			}
		}
		const unreadFirst = await this.conversationRepo
			.createQueryBuilder('conversation')
			.leftJoinAndSelect('conversation.contact', 'contact')
			.where('conversation.accountId = :accountId', { accountId })
			.andWhere('conversation.unreadCount > 0')
			.orderBy('conversation.lastMessageAt', 'DESC', 'NULLS LAST')
			.take(Math.min(chatLimit, 5))
			.getMany();
		const seen = new Set<string>();
		const queue = unreadFirst
			.filter(item => {
				if (seen.has(item.id)) return false;
				seen.add(item.id);
				return true;
			})
			.slice(0, chatLimit);

		let warmed = 0;
		for (const conversation of queue) {
			try {
				const localCount = await this.messageRepo.count({
					where: { conversationId: conversation.id },
				});
				if (localCount >= Math.min(20, messageLimit)) continue;
				const aliases = this.conversationMessageAliases(conversation);
				const messages = await provider.getMessages(conversation.providerChatId, {
					limit: messageLimit,
					aliases,
				});
				if (!messages?.length) continue;
				for (const message of messages) {
					await this.persistMessage(accountId, message, null, false, {
						emitEvents: false,
					}).catch(() => null);
				}
				warmed += 1;
				await new Promise(resolve => setTimeout(resolve, 500));
			} catch (error) {
				this.logger.debug(
					`prefetch history skipped for ${conversation.id}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			}
		}
		return { warmed };
	}

	private rememberConversation(
		accountId: string,
		chatId: string,
		conversation: WhatsAppConversation,
	) {
		if (!conversation) return conversation;
		const entry = { conversation, at: Date.now() };
		// Insertion order tracks `at` (hits never refresh it), so expired entries sit at the front.
		for (const [key, cached] of this.conversationHotCache) {
			if (entry.at - cached.at < CONVERSATION_HOT_CACHE_TTL_MS) break;
			this.conversationHotCache.delete(key);
		}
		const keys = [`${accountId}:${chatId}`];
		if (conversation.providerChatId && conversation.providerChatId !== chatId) {
			keys.push(`${accountId}:${conversation.providerChatId}`);
		}
		for (const key of keys) {
			// Re-insert so Map order tracks recency for eviction.
			this.conversationHotCache.delete(key);
			this.conversationHotCache.set(key, entry);
		}
		while (this.conversationHotCache.size > CONVERSATION_HOT_CACHE_MAX) {
			const oldest = this.conversationHotCache.keys().next().value;
			if (oldest === undefined) break;
			this.conversationHotCache.delete(oldest);
		}
		return conversation;
	}

	private forgetConversation(accountId: string, chatId?: string | null) {
		if (!chatId) return;
		const key = `${accountId}:${chatId}`;
		const entry = this.conversationHotCache.get(key);
		this.conversationHotCache.delete(key);
		const alias = entry?.conversation.providerChatId;
		if (alias && alias !== chatId) {
			const aliasKey = `${accountId}:${alias}`;
			if (this.conversationHotCache.get(aliasKey) === entry) {
				this.conversationHotCache.delete(aliasKey);
			}
		}
	}

	private conversationRelations() {
		return ['contact', 'group', 'assignedUser'] as const;
	}

	private async hydrateConversation(id: string) {
		const conversation = await this.conversationRepo.findOneOrFail({
			where: { id },
			relations: [...this.conversationRelations()],
		});
		await this.rebindConversationPreferences(conversation);
		return conversation;
	}

	/** Resolve phone digits for a chat id (LID → PN via provider when needed). */
	private async resolveChatPhoneDigits(
		accountId: string,
		chatId: string,
		phoneHint?: string | null,
	): Promise<string | null> {
		const hint = String(phoneHint || '').replace(/\D/g, '');
		if (hint) return hint;
		const fromId = phoneFromWaId(chatId);
		if (fromId) return fromId;
		if (!chatId.endsWith('@lid') && !chatId.endsWith('@hosted.lid')) return null;
		const provider = this.providers.getProvider(accountId);
		if (!provider?.resolveContactIdentity) return null;
		const identity = await provider.resolveContactIdentity(chatId).catch(() => null);
		const digits = String(identity?.phoneNumber || '').replace(/\D/g, '');
		return digits || null;
	}

	private async findInboxConversation(accountId: string, chatId: string) {
		const existing = await this.conversationRepo.findOne({
			where: { accountId, providerChatId: chatId },
			withDeleted: true,
		});
		// Read-state from the phone is not activity: a deleted chat stays deleted.
		if (existing) return existing.deleted_at ? null : existing;
		const aliased = await this.findDirectConversationAlias(accountId, chatId, null);
		return aliased?.deleted_at ? null : aliased;
	}

	/**
	 * Find an existing DIRECT conversation for the same person under an alias
	 * (@lid ↔ @c.us / same phone), including the account owner's self-chat.
	 */
	private async findDirectConversationAlias(
		accountId: string,
		chatId: string,
		phoneHint?: string | null,
	): Promise<WhatsAppConversation | null> {
		if (!chatId || chatId.endsWith('@g.us') || chatId.endsWith('@newsletter')) return null;
		const digits = await this.resolveChatPhoneDigits(accountId, chatId, phoneHint);
		const aliasIds = new Set<string>([chatId, ...phoneAliasChatIds(digits || '')]);
		for (const id of [...aliasIds]) {
			if (id.endsWith('@c.us')) {
				aliasIds.add(id.replace(/@c\.us$/i, '@s.whatsapp.net'));
			}
		}

		const byProviderId = await this.conversationRepo.findOne({
			where: {
				accountId,
				providerChatId: In([...aliasIds]),
				type: WhatsAppConversationType.DIRECT,
			},
			relations: [...this.conversationRelations()],
			withDeleted: true,
		});
		if (byProviderId && byProviderId.providerChatId !== chatId) {
			return byProviderId;
		}
		if (byProviderId) return byProviderId;

		if (!digits) return null;

		const contacts = await this.contactRepo
			.createQueryBuilder('c')
			.where('c.account_id = :accountId', { accountId })
			.andWhere(
				`(c.wa_id IN (:...ids) OR regexp_replace(coalesce(c.phone_number, ''), '\\D', '', 'g') = :digits)`,
				{ ids: [...aliasIds], digits },
			)
			.getMany();

		for (const contact of contacts) {
			const conversation = await this.conversationRepo.findOne({
				where: {
					accountId,
					contactId: contact.id,
					type: WhatsAppConversationType.DIRECT,
				},
				relations: [...this.conversationRelations()],
				withDeleted: true,
			});
			if (conversation) return conversation;
		}

		// Self-chat: match account phone even when contact phone formatting differs.
		const account = await this.access.getAccountSnapshot(accountId);
		const own = String(account?.phoneNumber || '').replace(/\D/g, '');
		if (own && phonesMatch(own, digits)) {
			const selfContacts = await this.contactRepo
				.createQueryBuilder('c')
				.where('c.account_id = :accountId', { accountId })
				.andWhere(
					`(c.wa_id IN (:...ids) OR regexp_replace(coalesce(c.phone_number, ''), '\\D', '', 'g') IN (:...ownVariants))`,
					{
						ids: phoneAliasChatIds(own),
						ownVariants: [own, own.startsWith('20') ? `0${own.slice(2)}` : `20${own.replace(/^0/, '')}`],
					},
				)
				.getMany();
			for (const contact of selfContacts) {
				const conversation = await this.conversationRepo.findOne({
					where: {
						accountId,
						contactId: contact.id,
						type: WhatsAppConversationType.DIRECT,
					},
					relations: [...this.conversationRelations()],
					withDeleted: true,
				});
				if (conversation) return conversation;
			}
		}

		return null;
	}

	private async applyConversationIdentityPatch(
		conversation: WhatsAppConversation,
		chatId: string,
		options: { title?: string | null; phone?: string | null },
	) {
		if (conversation.contact && options.title) {
			const nextName = preferWhatsAppContactName(
				conversation.contact.name,
				options.title,
				conversation.providerChatId || chatId,
				conversation.contact.phoneNumber || options.phone,
			);
			if (nextName && nextName !== conversation.contact.name) {
				conversation.contact.name = nextName;
				await this.contactRepo.save(conversation.contact);
			}
		}
		if (conversation.group && options.title) {
			const subject = nextGroupSubject(conversation.group.subject, options.title, chatId);
			if (subject) {
				conversation.group.subject = subject;
				await this.groupRepo.save(conversation.group);
			}
		}
		if (conversation.contact && options.phone && !conversation.contact.phoneNumber) {
			conversation.contact.phoneNumber = options.phone;
			await this.contactRepo.save(conversation.contact);
		}
		return conversation;
	}

	/**
	 * Merge twin direct chats that share the same phone (e.g. @c.us + @lid self-chat).
	 * Keeps the chat with more recent activity / stronger identity.
	 */
	private async mergeDuplicateDirectConversations(accountId: string) {
		const directs = await this.conversationRepo.find({
			where: { accountId, type: WhatsAppConversationType.DIRECT },
			relations: ['contact'],
			order: { lastMessageAt: 'DESC' } as any,
		});
		const live = this.providers.getProvider(accountId);
		const provider = live?.getState() === 'connected' ? live : null;
		const account = await this.accountRepo.findOne({ where: { id: accountId }, select: ['id', 'phoneNumber'] });
		const ownDigits = String(account?.phoneNumber || '').replace(/\D/g, '');
		const groups = new Map<string, WhatsAppConversation[]>();
		let lidLookups = 0;
		for (const conversation of directs) {
			const chatId = String(conversation.providerChatId || '');
			const isLid = /@(hosted\.)?lid$/i.test(chatId);
			const lidUser = isLid ? chatId.split('@')[0] : '';
			let digits = String(conversation.contact?.phoneNumber || '').replace(/\D/g, '');
			// A LID contact's "phone" is sometimes just the LID number; that is not a phone.
			if (isLid && digits === lidUser) digits = '';
			if (!digits) digits = phoneFromWaId(chatId) || '';
			// The same person often has a LID chat and a phone chat. Ask the session which phone
			// the LID belongs to (memory lookup in Baileys; capped so a huge inbox stays cheap).
			if (!digits && isLid && lidLookups < 500 && typeof provider?.resolveContactIdentity === 'function') {
				lidLookups += 1;
				const identity = await provider.resolveContactIdentity(chatId).catch(() => null);
				const resolved = String(identity?.phoneNumber || '').replace(/\D/g, '');
				if (resolved && resolved !== lidUser && resolved.length >= 8 && resolved.length <= 15) {
					digits = resolved;
				}
			}
			if (!digits) continue;
			const key = normalizePhoneKey(digits, ownDigits);
			if (!key) continue;
			const list = groups.get(key) || [];
			list.push(conversation);
			groups.set(key, list);
		}
		let merged = 0;
		for (const [, list] of groups) {
			if (list.length < 2) continue;
			const ranked = [...list].sort((a, b) => {
				// Keep the phone-number chat (@c.us / @s.whatsapp.net) over a LID twin.
				const aPhone = /@(c\.us|s\.whatsapp\.net)$/i.test(a.providerChatId) ? 1 : 0;
				const bPhone = /@(c\.us|s\.whatsapp\.net)$/i.test(b.providerChatId) ? 1 : 0;
				if (aPhone !== bPhone) return bPhone - aPhone;
				const aTime = a.lastMessageAt ? new Date(a.lastMessageAt).getTime() : 0;
				const bTime = b.lastMessageAt ? new Date(b.lastMessageAt).getTime() : 0;
				return bTime - aTime;
			});
			const keeper = ranked[0];
			for (const duplicate of ranked.slice(1)) {
				await this.mergeConversationInto(keeper, duplicate);
				merged += 1;
			}
		}
		if (merged) {
			this.logger.log(`Merged ${merged} duplicate direct conversation(s) for ${accountId}`);
			this.gateway.emitAccountEvent(accountId, 'conversation_updated', {
				reason: 'duplicate_conversations_merged',
			});
		}
		return merged;
	}

	private async mergeConversationInto(
		keeper: WhatsAppConversation,
		duplicate: WhatsAppConversation,
	) {
		if (!keeper?.id || !duplicate?.id || keeper.id === duplicate.id) return;
		// Move messages (skip duplicates by providerMessageId).
		const dupMessages = await this.messageRepo.find({
			where: { conversationId: duplicate.id },
			select: ['id', 'providerMessageId'],
		});
		for (const message of dupMessages) {
			const clash = await this.messageRepo.findOne({
				where: {
					accountId: keeper.accountId,
					providerMessageId: message.providerMessageId,
				},
				select: ['id'],
			});
			if (clash) {
				await this.messageRepo.delete(message.id);
				continue;
			}
			await this.messageRepo.update(message.id, { conversationId: keeper.id });
		}
		// Prefer stronger contact identity on keeper.
		if (keeper.contact && duplicate.contact) {
			const patch: Partial<WhatsAppContact> = {};
			if (
				isWeakContactDisplayName(
					keeper.contact.name,
					keeper.providerChatId,
					keeper.contact.phoneNumber,
				) &&
				!isWeakContactDisplayName(
					duplicate.contact.name,
					duplicate.providerChatId,
					duplicate.contact.phoneNumber,
				)
			) {
				patch.name = duplicate.contact.name;
			}
			if (!keeper.contact.phoneNumber && duplicate.contact.phoneNumber) {
				patch.phoneNumber = duplicate.contact.phoneNumber;
			}
			if (!keeper.contact.avatarUrl && duplicate.contact.avatarUrl) {
				patch.avatarUrl = duplicate.contact.avatarUrl;
			}
			if (Object.keys(patch).length) {
				await this.contactRepo.update(keeper.contact.id, patch);
			}
		}
		const keeperLast = keeper.lastMessageAt ? new Date(keeper.lastMessageAt).getTime() : 0;
		const dupLast = duplicate.lastMessageAt ? new Date(duplicate.lastMessageAt).getTime() : 0;
		const updates: Partial<WhatsAppConversation> = {
			unreadCount:
				Math.max(0, Number(keeper.unreadCount) || 0) +
				Math.max(0, Number(duplicate.unreadCount) || 0),
		};
		if (dupLast > keeperLast) {
			updates.lastMessageAt = duplicate.lastMessageAt;
		}
		await this.conversationRepo.update(keeper.id, updates);
		await this.mergeConversationPreferences(keeper, duplicate);
		await this.conversationRepo.delete(duplicate.id);
		this.forgetConversation(keeper.accountId, duplicate.providerChatId);
		this.forgetConversation(keeper.accountId, keeper.providerChatId);
		if (duplicate.contactId && duplicate.contactId !== keeper.contactId) {
			const stillUsed = await this.conversationRepo.count({
				where: { contactId: duplicate.contactId },
			});
			if (!stillUsed) {
				await this.contactRepo.delete(duplicate.contactId).catch(() => undefined);
			}
		}
	}

	private async ensureConversation(
		accountId: string,
		chatId: string,
		options: {
			title?: string | null;
			phone?: string | null;
			/** When the activity that needs this chat happened (a message's time). */
			activityAt?: Date | number | null;
			/** The user opened this chat on purpose: bring it back even if deleted. */
			restore?: boolean;
		} = {},
	) {
		const restoreOptions = { activityAt: options.activityAt, force: options.restore };
		const cacheKey = `${accountId}:${chatId}`;
		const cached = this.conversationHotCache.get(cacheKey);
		if (cached?.conversation?.deleted_at) {
			await this.restoreConversationIfDeleted(cached.conversation, restoreOptions);
		}
		if (cached && Date.now() - cached.at >= CONVERSATION_HOT_CACHE_TTL_MS) {
			this.conversationHotCache.delete(cacheKey);
		} else if (cached) {
			if (!options.title && !options.phone) {
				return cached.conversation;
			}
			// Identity patch never changes id/providerChatId, and preferences were
			// rebound when this row was first cached, so no rebind UPDATE here.
			return this.applyConversationIdentityPatch(cached.conversation, chatId, options);
		}
		const existing = await this.conversationRepo.findOne({
			where: { accountId, providerChatId: chatId },
			relations: [...this.conversationRelations()],
			withDeleted: true,
		});
		if (existing) {
			await this.restoreConversationIfDeleted(existing, restoreOptions);
			const patched = await this.applyConversationIdentityPatch(existing, chatId, options);
			await this.rebindConversationPreferences(patched);
			return this.rememberConversation(accountId, chatId, patched);
		}

		// Reuse twin row for same phone / LID↔PN / self-chat instead of creating a duplicate.
		const aliased = await this.findDirectConversationAlias(
			accountId,
			chatId,
			options.phone,
		);
		if (aliased) {
			await this.restoreConversationIfDeleted(aliased, restoreOptions);
			const phone =
				options.phone ||
				(await this.resolveChatPhoneDigits(accountId, chatId, options.phone));
			const patched = await this.applyConversationIdentityPatch(aliased, chatId, {
				...options,
				phone: phone || options.phone,
			});
			await this.rebindConversationPreferences(patched);
			return this.rememberConversation(accountId, chatId, patched);
		}

		try {
			if (chatId.endsWith('@g.us')) {
				let group = await this.groupRepo.findOne({
					where: { accountId, waId: chatId },
				});
				if (!group) {
					try {
						group = await this.groupRepo.save(
							this.groupRepo.create({
								accountId,
								waId: chatId,
								subject: options.title || GROUP_SUBJECT_PLACEHOLDER,
								description: null,
								ownerWaId: null,
								participantCount: 0,
								metadataSyncedAt: null,
							}),
						);
					} catch (error: any) {
						if (error?.code !== '23505') throw error;
						group = await this.groupRepo.findOneByOrFail({
							accountId,
							waId: chatId,
						});
					}
				}
				const conversation = await this.conversationRepo.save(
					this.conversationRepo.create({
						accountId,
						providerChatId: chatId,
						type: WhatsAppConversationType.GROUP,
						groupId: group.id,
						assignedUserId: null,
					}),
				);
				return this.rememberConversation(
					accountId,
					chatId,
					await this.hydrateConversation(conversation.id),
				);
			}

			const phone =
				options.phone ||
				(await this.resolveChatPhoneDigits(accountId, chatId, options.phone));
			let contact = await this.contactRepo.findOne({
				where: { accountId, waId: chatId },
			});
			if (!contact && phone) {
				contact = await this.contactRepo
					.createQueryBuilder('c')
					.where('c.account_id = :accountId', { accountId })
					.andWhere(
						`(c.wa_id IN (:...ids) OR regexp_replace(coalesce(c.phone_number, ''), '\\D', '', 'g') = :digits)`,
						{ ids: phoneAliasChatIds(phone), digits: phone },
					)
					.getOne();
			}
			if (!contact) {
				try {
					contact = await this.contactRepo.save(
						this.contactRepo.create({
							accountId,
							waId: chatId,
							phoneNumber: phone || phoneFromWaId(chatId) || null,
							name: options.title || null,
							avatarUrl: null,
							isBusiness: false,
						}),
					);
				} catch (error: any) {
					if (error?.code !== '23505') throw error;
					contact = await this.contactRepo.findOneByOrFail({
						accountId,
						waId: chatId,
					});
				}
			} else if (phone && !contact.phoneNumber) {
				contact.phoneNumber = phone;
				await this.contactRepo.save(contact);
			}
			const conversation = await this.conversationRepo.save(
				this.conversationRepo.create({
					accountId,
					providerChatId: chatId,
					type: WhatsAppConversationType.DIRECT,
					contactId: contact.id,
					assignedUserId: null,
				}),
			);
			return this.rememberConversation(
				accountId,
				chatId,
				await this.hydrateConversation(conversation.id),
			);
		} catch (error: any) {
			if (error?.code === '23505') {
				const conversation = await this.conversationRepo.findOne({
					where: { accountId, providerChatId: chatId },
				});
				if (conversation) {
					return this.rememberConversation(
						accountId,
						chatId,
						await this.hydrateConversation(conversation.id),
					);
				}
				const aliasedRetry = await this.findDirectConversationAlias(
					accountId,
					chatId,
					options.phone,
				);
				if (aliasedRetry) {
					await this.rebindConversationPreferences(aliasedRetry);
					return this.rememberConversation(accountId, chatId, aliasedRetry);
				}
			}
			throw error;
		}
	}

	/**
	 * What the side panel shows about one person (a group member you clicked): name, picture,
	 * real phone number, and their 1:1 chat when you have one you are allowed to see.
	 * Group senders are often `@lid` ids, which are not phone numbers; the live session maps
	 * them to the number (saved on the contact so the next look-up is instant).
	 */
	async getPersonCard(user: User, accountId: string, rawWaId: string) {
		const accountAccess = await this.access.getAccountAccess(user, accountId);
		if (!accountAccess.canView) throw new ForbiddenException('WhatsApp account access denied');
		const waId = String(rawWaId || '').trim();
		if (!waId || waId.length > 160) throw new BadRequestException('A WhatsApp id is required');
		const isLid = /@(hosted\.)?lid$/i.test(waId);
		const lidDigits = waId.replace(/@.*$/, '').split(':')[0].replace(/\D/g, '');
		const realPhone = (value: unknown) => {
			const digits = String(value || '').replace(/\D/g, '');
			return /^\d{8,15}$/.test(digits) && !(isLid && digits === lidDigits) ? digits : null;
		};

		const contact = await this.contactRepo.findOne({ where: { accountId, waId } });
		let phone = isLid ? realPhone(contact?.phoneNumber) : realPhone(phoneFromWaId(waId) || contact?.phoneNumber);
		if (!phone && isLid) {
			const provider = this.providers.getProvider(accountId);
			if (typeof provider?.resolveContactIdentity === 'function' && provider.getState() === 'connected') {
				const identity = await Promise.race([
					provider.resolveContactIdentity(waId).catch(() => null),
					new Promise<null>((resolve) => setTimeout(() => resolve(null), 2500)),
				]);
				phone = realPhone(identity?.phoneNumber);
				if (phone && contact) {
					void this.contactRepo.update({ accountId, waId }, { phoneNumber: phone }).catch(() => undefined);
				}
			}
		}
		// The same person may also be saved under their phone id (from a 1:1 chat).
		const phoneIds = phone ? [`${phone}@s.whatsapp.net`, `${phone}@c.us`] : [];
		const phoneContact = phoneIds.length
			? await this.contactRepo.findOne({ where: { accountId, waId: In(phoneIds) } })
			: null;
		const strongName = (value: unknown, id: string) => {
			const name = String(value || '').trim();
			return name && !isWeakContactDisplayName(name, id) ? name : null;
		};
		const name =
			strongName(phoneContact?.name, phoneContact?.waId || waId) ||
			strongName(contact?.name, waId) ||
			strongName(contact?.localName, waId) ||
			null;

		const chatIds = [waId, ...phoneIds];
		const conversation = await this.conversationRepo.findOne({
			where: { accountId, providerChatId: In(chatIds) },
			select: ['id', 'assignedUserId', 'providerChatId', 'lastMessageAt'],
			order: { lastMessageAt: 'DESC' },
		});
		const canSeeAll = this.access.canSeeAllConversations(user, accountAccess);
		const visibleConversation =
			conversation && (canSeeAll || conversation.assignedUserId === user.id) ? conversation : null;

		return {
			waId,
			name,
			phone,
			avatarUrl: phoneContact?.avatarUrl || contact?.avatarUrl || null,
			isBusiness: Boolean(phoneContact?.isBusiness || contact?.isBusiness),
			isSaved: Boolean(phoneContact?.isSaved || contact?.isSaved),
			conversationId: visibleConversation?.id || null,
			// Open the chat by this exact id: the phone number alone would open a second chat
			// next to one kept under their @lid id.
			conversationChatId: visibleConversation?.providerChatId || null,
			// Staff may only start chats when they can use the account.
			canMessage: Boolean(accountAccess.canUse),
		};
	}

	/**
	 * "Check connection" in a chat's menu: is it worth messaging this person right now?
	 * Three live signals, none of which sends them anything:
	 * - presence: subscribe and wait a few seconds for "online" / last seen (hidden by many);
	 * - their number is on WhatsApp at all;
	 * - your last message: still one tick (sent, not delivered) for a while means their phone is
	 *   not receiving; two ticks (delivered / read) means it is.
	 */
	async checkConversationReachability(user: User, conversationId: string) {
		const { conversation } = await this.access.assertConversationVisible(user, conversationId);
		const chatId = String(conversation?.providerChatId || '');
		if (!chatId || chatId.endsWith('@g.us') || chatId.endsWith('@newsletter') || chatId.includes('@broadcast')) {
			throw new BadRequestException('Connection check works in one-to-one chats only');
		}
		const accountId = conversation.accountId;
		const checkedAt = Date.now();
		const contact = conversation.contactId
			? await this.contactRepo.findOne({ where: { id: conversation.contactId } })
			: null;
		const phone =
			phoneFromWaId(chatId) ||
			(/^\d{8,15}$/.test(String(contact?.phoneNumber || '').replace(/\D/g, ''))
				? String(contact?.phoneNumber).replace(/\D/g, '')
				: null);

		const [lastOutbound, lastDelivered] = await Promise.all([
			this.messageRepo.findOne({
				where: { conversationId, direction: WhatsAppMessageDirection.OUTBOUND },
				order: { providerTimestamp: 'DESC' },
				select: ['id', 'status', 'providerTimestamp', 'statusUpdatedAt'],
			}),
			this.messageRepo.findOne({
				where: {
					conversationId,
					direction: WhatsAppMessageDirection.OUTBOUND,
					status: In([WhatsAppMessageStatus.DELIVERED, WhatsAppMessageStatus.READ, WhatsAppMessageStatus.PLAYED]),
				},
				order: { providerTimestamp: 'DESC' },
				select: ['id', 'status', 'providerTimestamp', 'statusUpdatedAt'],
			}),
		]);

		const provider = this.providers.getProvider(accountId);
		const sessionConnected = provider?.getState() === 'connected';
		let presence: { online: boolean; lastSeen: number | null; fresh: boolean } | null = null;
		let onWhatsApp: boolean | null = null;
		if (sessionConnected) {
			const presenceOf = () =>
				this.contactPresence
					.getMemorySnapshot(accountId)
					.find((entry) => entry.conversationId === conversationId) || null;
			if (typeof provider.subscribePresence === 'function') {
				await provider.subscribePresence(expandPresenceSubscribeIds(chatId, phone)).catch(() => undefined);
				// WhatsApp answers a subscribe with the current presence within a second or two.
				for (let waited = 0; waited < 4000; waited += 250) {
					const entry = presenceOf();
					if (entry && entry.updatedAt >= checkedAt) break;
					await new Promise((resolve) => setTimeout(resolve, 250));
				}
			}
			const entry = presenceOf();
			if (entry) {
				presence = {
					online: Boolean(entry.online || entry.typing || entry.recording),
					lastSeen: entry.lastSeen || null,
					fresh: entry.updatedAt >= checkedAt,
				};
			}
			if (phone && typeof provider.checkWhatsAppNumbers === 'function') {
				const [result] = await provider.checkWhatsAppNumbers([phone]).catch(() => [] as any[]);
				if (result) onWhatsApp = Boolean(result.exists);
			}
		}

		const ms = (value: unknown) => (value ? new Date(value as any).getTime() : 0);
		const lastStatus = String(lastOutbound?.status || '');
		const lastSentAt = ms(lastOutbound?.providerTimestamp);
		const delivered = ['delivered', 'read', 'played'].includes(lastStatus);
		// One tick for more than two minutes: WhatsApp could not hand it to their phone yet.
		const stuckOnOneTick = lastStatus === 'sent' && lastSentAt > 0 && checkedAt - lastSentAt > 2 * 60_000;

		let verdict: 'online' | 'reachable' | 'one_tick' | 'not_on_whatsapp' | 'session_offline' | 'unknown';
		if (!sessionConnected) verdict = 'session_offline';
		else if (onWhatsApp === false) verdict = 'not_on_whatsapp';
		else if (presence?.online) verdict = 'online';
		else if (stuckOnOneTick) verdict = 'one_tick';
		else if (delivered) verdict = 'reachable';
		else verdict = 'unknown';

		return {
			conversationId,
			checkedAt: new Date(checkedAt).toISOString(),
			verdict,
			sessionConnected,
			onWhatsApp,
			presence,
			lastMessage: lastOutbound
				? { status: lastStatus, sentAt: lastSentAt ? new Date(lastSentAt).toISOString() : null }
				: null,
			lastDeliveredAt: lastDelivered?.providerTimestamp
				? new Date(lastDelivered.providerTimestamp).toISOString()
				: null,
		};
	}

	/** Open or create a direct chat by WhatsApp id (used for story replies). */
	async openConversationByChatId(
		user: User,
		accountId: string,
		chatId: string,
		options: { title?: string | null } = {},
	) {
		const accountAccess = await this.access.getAccountAccess(user, accountId);
		if (!accountAccess.canUse) {
			throw new ForbiddenException('WhatsApp send access denied');
		}
		const raw = String(chatId || '').trim();
		if (!raw) throw new BadRequestException('Chat id is required');
		const normalized =
			raw.includes('@')
				? raw
				: /^\d+$/.test(raw.replace(/\D/g, ''))
					? `${raw.replace(/\D/g, '')}@c.us`
					: raw;
		if (normalized.endsWith('@g.us') || normalized.includes('status@broadcast')) {
			throw new BadRequestException('Cannot open this chat id for messaging');
		}
		const conversation = await this.ensureConversation(accountId, normalized, {
			title: options.title || null,
			phone: phoneFromWaId(normalized),
			restore: true,
		});
		const canSeeAll = this.access.canSeeAllConversations(user, accountAccess);
		if (
			!canSeeAll &&
			conversation.assignedUserId &&
			conversation.assignedUserId !== user.id
		) {
			throw new ForbiddenException('WhatsApp conversation access denied');
		}
		return conversation;
	}

	/** Phone opened or replied in this thread — drop the CRM unread badge. */
	private async clearUnreadFromPhone(accountId: string, conversationId: string) {
		if (!conversationId) return;
		const result = await this.conversationRepo
			.createQueryBuilder()
			.update(WhatsAppConversation)
			.set({ unreadCount: 0 })
			.where('id = :id', { id: conversationId })
			.andWhere('unread_count > 0')
			.execute();
		if (!Number(result.affected)) return;
		await this.emitScopedConversationEvent(
			conversationId,
			'conversation_read',
			{ conversationId, reason: 'phone_read' },
			accountId,
		);
	}

	async persistMessage(
		accountId: string,
		normalized: NormalizedWhatsAppMessage,
		senderUserId?: string | null,
		notifyAssignedUser = false,
		options: { emitEvents?: boolean; clientMessageId?: string } = {},
	) {
		let emitEvents = options.emitEvents !== false;
		const clientMessageId = String(
			options.clientMessageId || (normalized as any)?.clientMessageId || '',
		).trim();
		const fromHistory = Boolean(
			(normalized as any)?.__fromHistory || (normalized as any)?.raw?.__fromHistory,
		);
		if (!normalized.providerMessageId || !normalized.chatId) {
			throw new BadRequestException('Provider message does not have stable identifiers');
		}
		normalized = enrichContactMessageNormalized(normalized);
		const account = await this.requireAccountSnapshot(accountId);
		const phoneHint = await this.resolveChatPhoneDigits(
			accountId,
			normalized.chatId,
			null,
		);
		const ownDigits = String(account.phoneNumber || '').replace(/\D/g, '');
		const isSelfChat = Boolean(ownDigits && phoneHint && phonesMatch(ownDigits, phoneHint));
		const isChannel = String(normalized.chatId || '').endsWith('@newsletter');
		// fromMe pushName is usually YOUR WhatsApp name — never use it to rename the peer chat.
		// In groups contactName is the sender, not the group subject.
		let title = isGroupChatId(normalized.chatId)
			? null
			: normalized.fromMe
				? isSelfChat
					? 'You'
					: null
				: isSelfChat
					? 'You'
					: normalized.contactName || null;
		if (
			isChannel &&
			isWeakContactDisplayName(title, normalized.chatId, phoneHint)
		) {
			const provider = this.providers.getProvider(accountId);
			const identity =
				typeof provider?.resolveContactIdentity === 'function'
					? await provider.resolveContactIdentity(normalized.chatId).catch(() => null)
					: null;
			if (identity?.name && !isWeakContactDisplayName(identity.name, normalized.chatId)) {
				title = identity.name;
			}
		}
		const conversation = await this.ensureConversation(accountId, normalized.chatId, {
			title,
			phone: phoneHint,
			activityAt: normalized.timestamp || null,
		});
		// An older message of a chat the user deleted is kept, but must not put the chat back on
		// screen through live events.
		if (conversation.deleted_at) emitEvents = false;
		void this.rememberGroupSender(accountId, conversation, normalized).catch(() => undefined);
		const existing = await this.messageRepo.findOne({
			where: { accountId, providerMessageId: normalized.providerMessageId },
			relations: ['attachments', 'senderUser'],
		});
		if (!existing && !hasChatVisibleContent(normalized)) {
			this.logger.debug(
				`Skipping empty WhatsApp envelope ${normalized.providerMessageId} in ${conversation.id}`,
			);
			return this.messageRepo.create({
				accountId,
				conversationId: conversation.id,
				providerMessageId: normalized.providerMessageId,
				providerName: account.providerName,
				direction: normalized.fromMe
					? WhatsAppMessageDirection.OUTBOUND
					: WhatsAppMessageDirection.INBOUND,
				type: normalized.type || 'text',
				text: null,
				status: normalized.fromMe ? WhatsAppMessageStatus.SENT : WhatsAppMessageStatus.DELIVERED,
			});
		}
		if (existing && isEmptyDeletedMessage(existing) && (normalized.text || normalized.attachments?.length)) {
			// The deletion was stored first and the message itself arrived now: keep what it said.
			if (await this.repairUnsupportedRow(existing, normalized)) {
				await this.emitScopedConversationEvent(
					existing.conversationId,
					'message_updated',
					{ messageId: existing.id, changes: { type: existing.type, text: existing.text, attachments: existing.attachments } },
					accountId,
				);
				this.queuePendingAttachmentDownloads([existing], accountId);
			}
			return existing;
		}
		if (existing && normalized.deletedMode) {
			await this.markDeletedFromHistory(accountId, existing, normalized);
			return existing;
		}
		if (existing) {
			// Saved as "not supported" by an older server (e.g. a business template before templates
			// were read): a copy we can read now replaces the error card with the real message.
			if (
				String(existing.type || '').toLowerCase() === 'unsupported' &&
				String(normalized.type || '').toLowerCase() === 'unsupported' &&
				!(existing as any).raw?.unsupportedContent
			) {
				// saved before the content was kept: keep it now
				const keep = unreadableContentForStorage(normalized);
				if (keep) {
					(existing as any).raw = { ...((existing as any).raw || {}), ...keep };
					await this.messageRepo.update(existing.id, { raw: (existing as any).raw } as any);
				}
			}
			if (await this.repairUnsupportedRow(existing, normalized)) {
				await this.emitScopedConversationEvent(
					existing.conversationId,
					'message_updated',
					{ messageId: existing.id, changes: { type: existing.type, text: existing.text, attachments: existing.attachments } },
					accountId,
				);
				this.queuePendingAttachmentDownloads([existing], accountId);
			}
			// Upgrade stripped/partial Baileys media envelope when a richer live copy arrives.
			const nextRaw = persistableMessageRaw(normalized, (existing as any).raw);
			const existingScore = baileysRawMediaScore((existing as any).raw);
			const nextScore = baileysRawMediaScore(nextRaw);
			const shouldWriteLocation =
				Boolean(normalized.location || extractWhatsAppLocation(normalized)) &&
				needsLocationHydration(existing);
			const existingShared = extractSharedContactFromRaw((existing as any).raw, existing.text);
			const nextShared = extractSharedContactFromRaw(nextRaw, normalized.text);
			const shouldWriteContact =
				Boolean(nextShared?.phones?.length) &&
				!existingShared?.phones?.length;
			if (nextRaw && (nextScore > existingScore || shouldWriteLocation || shouldWriteContact)) {
				const updates: Record<string, unknown> = { raw: nextRaw };
				if (shouldWriteContact || isContactMessageType(normalized.type)) {
					updates.type = 'contact';
					const text = String(existing.text || '').trim();
					if (nextShared?.displayName && (!text || looksLikeWhatsAppJid(text))) {
						updates.text = nextShared.displayName;
					}
				}
				await this.messageRepo.update(existing.id, updates as any);
				(existing as any).raw = nextRaw;
				if (updates.type) existing.type = 'contact';
				if (typeof updates.text === 'string') existing.text = updates.text;
				if (nextScore > existingScore) {
					await this.attachmentRepo
					.createQueryBuilder()
					.update()
					.set({ downloadStatus: 'pending', storagePath: null })
					.where('message_id = :messageId', { messageId: existing.id })
					.andWhere(
						'(storage_path IS NULL OR download_status IN (:...statuses))',
						{ statuses: ['failed', 'pending'] },
					)
					.execute()
					.catch(() => undefined);
				}
			}
			// Prefer CRM-declared media type (image/voice) over a generic document upsert.
			if (normalized.attachments?.length && existing.attachments?.length) {
				const next = normalized.attachments[0];
				const current = existing.attachments[0];
				const nextType = String(next?.type || '').toLowerCase();
				const currentType = String(current?.type || '').toLowerCase();
				const shouldUpgradeType =
					nextType &&
					nextType !== 'document' &&
					(currentType === 'document' || currentType !== nextType);
				const shouldUpgradeMime =
					next?.mimeType &&
					(!current?.mimeType ||
						String(current.mimeType).includes('octet-stream'));
				if (shouldUpgradeType || shouldUpgradeMime) {
					await this.attachmentRepo.update(current.id, {
						...(shouldUpgradeType ? { type: next.type } : {}),
						...(shouldUpgradeMime ? { mimeType: next.mimeType } : {}),
					} as any);
					if (shouldUpgradeType) current.type = next.type;
					if (shouldUpgradeMime) current.mimeType = next.mimeType || current.mimeType;
				}
			}
			if (emitEvents && !fromHistory && normalized.fromMe && !this.bootstrapping.has(accountId)) {
				await this.clearUnreadFromPhone(accountId, conversation.id);
			}
			if (clientMessageId) (existing as any).clientMessageId = clientMessageId;
			if (
				(existing.attachments || []).some(
					(item) => item.downloadStatus !== 'downloaded' || !item.storagePath,
				)
			) {
				this.queuePendingAttachmentDownloads([existing], accountId);
			}
			return existing;
		}

		let saved: WhatsAppMessage;
		try {
			saved = await this.messageRepo.save(
				this.messageRepo.create({
					accountId,
					conversationId: conversation.id,
					providerMessageId: normalized.providerMessageId,
					providerName: account.providerName,
					direction: normalized.fromMe
						? WhatsAppMessageDirection.OUTBOUND
						: WhatsAppMessageDirection.INBOUND,
					senderWaId: normalized.senderWaId || null,
					senderUserId: senderUserId || null,
					type: normalized.type || 'text',
					text: normalized.text || null,
					status: normalized.fromMe ? WhatsAppMessageStatus.SENT : WhatsAppMessageStatus.DELIVERED,
					statusUpdatedAt: new Date(),
					quotedProviderMessageId: normalized.quotedProviderMessageId || null,
					isStarred: Boolean(normalized.isStarred),
					isForwarded: Boolean(normalized.isForwarded),
					deletedMode: normalized.deletedMode || 'none',
					providerDeletedAt: normalized.deletedAt || null,
					providerTimestamp:
						normalized.timestampReliable !== false && normalized.timestamp?.getTime?.() > 0
							? normalized.timestamp
							: conversation.lastMessageAt || normalized.timestamp,
					raw: persistableMessageRaw(normalized),
				}),
			);
		} catch (error: any) {
			if (error?.code === '23505') {
				const existing = await this.messageRepo.findOneOrFail({
					where: { accountId, providerMessageId: normalized.providerMessageId },
					relations: ['attachments', 'senderUser'],
				});
				const nextRaw = persistableMessageRaw(normalized, (existing as any).raw);
				const existingScore = baileysRawMediaScore((existing as any).raw);
				const nextScore = baileysRawMediaScore(nextRaw);
				const shouldWriteLocation =
					Boolean(normalized.location || extractWhatsAppLocation(normalized)) &&
					needsLocationHydration(existing);
				if (nextRaw && (nextScore > existingScore || shouldWriteLocation)) {
					await this.messageRepo.update(existing.id, { raw: nextRaw } as any);
					(existing as any).raw = nextRaw;
					await this.attachmentRepo
						.createQueryBuilder()
						.update()
						.set({ downloadStatus: 'pending', storagePath: null })
						.where('message_id = :messageId', { messageId: existing.id })
						.andWhere(
							'(storage_path IS NULL OR download_status IN (:...statuses))',
							{ statuses: ['failed', 'pending'] },
						)
						.execute()
						.catch(() => undefined);
				}
				const changes: Partial<WhatsAppMessage> = {};
				if (normalized.isStarred !== undefined) {
					changes.isStarred = Boolean(normalized.isStarred);
				}
				if (normalized.isForwarded) changes.isForwarded = true;
				if (Object.keys(changes).length) {
					await this.messageRepo.update(existing.id, changes);
					Object.assign(existing, changes);
				}
				if (emitEvents && !fromHistory && normalized.fromMe && !this.bootstrapping.has(accountId)) {
					await this.clearUnreadFromPhone(accountId, conversation.id);
				}
				if (
					(existing.attachments || []).some(
						(item) => item.downloadStatus !== 'downloaded' || !item.storagePath,
					)
				) {
					this.queuePendingAttachmentDownloads([existing], accountId);
				}
				return existing;
			}
			throw error;
		}

		if (normalized.attachments?.length) {
			await this.attachmentRepo.save(
				normalized.attachments.map((item) =>
					this.attachmentRepo.create({
						messageId: saved.id,
						type: item.type,
						mimeType: item.mimeType || null,
						fileName: item.fileName || null,
						fileSizeBytes: item.fileSizeBytes ? String(item.fileSizeBytes) : null,
						providerMediaId: item.providerMediaId || normalized.providerMessageId,
						storagePath: null,
						downloadStatus: 'pending',
					}),
				),
			);
		}
		// History hydration does not need unread reconciliation, realtime events,
		// or a second fully-hydrated read for every individual message.
		if (!emitEvents) {
			// Still advance inbox order from Baileys history dumps without WS spam.
			if (fromHistory && normalized.timestampReliable !== false) {
				const historyAt = whatsAppTimestampToDate(normalized.timestamp);
				const previous = conversation.lastMessageAt
					? new Date(conversation.lastMessageAt).getTime()
					: 0;
				if (historyAt && historyAt.getTime() >= previous) {
					await this.conversationRepo.update(conversation.id, {
						lastMessageAt: historyAt,
					} as any);
				}
			}
			return saved;
		}

		const nextLastMessageAt =
			normalized.timestampReliable === false ? null : whatsAppTimestampToDate(normalized.timestamp);
		const previousLastMessageAt = conversation.lastMessageAt
			? new Date(conversation.lastMessageAt).getTime()
			: 0;
		const shouldBumpLastMessage =
			nextLastMessageAt != null && nextLastMessageAt.getTime() >= previousLastMessageAt;
		// Only live inbound messages raise unread. Outbound + history sync must not.
		const shouldCountUnread =
			emitEvents &&
			!fromHistory &&
			!normalized.fromMe &&
			!this.bootstrapping.has(accountId);
		// The assignee keeps an unread of their own (see whatsapp-assignee-unread.ts).
		let assigneeUnreadCount: number | null = null;
		if (shouldCountUnread) {
			await this.conversationRepo.increment({ id: conversation.id }, 'unreadCount', 1);
			if (conversation.assignedUserId) {
				assigneeUnreadCount = await bumpAssigneeUnread(
					this.runSql,
					conversation.id,
					conversation.assignedUserId,
				).catch(() => null);
			}
			this.notifyInboundMessagePersisted(accountId, saved);
			this.typingAttempts?.linkInboundMessage(conversation, saved.id);
		} else if (
			emitEvents &&
			!fromHistory &&
			normalized.fromMe &&
			!this.bootstrapping.has(accountId)
		) {
			await this.clearUnreadFromPhone(accountId, conversation.id);
			this.notifyOutboundMessagePersisted(accountId, saved);
		}
		if (shouldBumpLastMessage) {
			await this.conversationRepo.update(conversation.id, {
				lastMessageAt: nextLastMessageAt,
			} as any);
		}
		const unreadRow = await this.conversationRepo.findOne({
			where: { id: conversation.id },
			select: ['id', 'unreadCount'],
		});
		const nextUnreadCount = unreadRow?.unreadCount ?? conversation.unreadCount;
		const hydrated = await this.messageRepo.findOneOrFail({
			where: { id: saved.id },
			relations: ['attachments', 'senderUser', 'reactions'],
		});
		if (hydrated.quotedProviderMessageId) {
			const quoted = await this.messageRepo.findOne({
				where: {
					conversationId: conversation.id,
					providerMessageId: hydrated.quotedProviderMessageId,
				},
			});
			if (quoted) {
				(hydrated as any).replyTo = this.buildReplyToPayload(quoted, (hydrated as any).raw);
			}
		}
		this.attachMessageLocations([hydrated]);
		this.attachSharedContacts([hydrated]);
		if (emitEvents) {
			if (clientMessageId) (hydrated as any).clientMessageId = clientMessageId;
			await this.decorateGroupMessages(conversation, [hydrated]);
			// Names for "@<number>" mentions, for the live message and the chat-list preview.
			await this.decorateMessageMentions(conversation, [hydrated]).catch(() => undefined);
			this.attachMediaPreviews([hydrated]);
			const forClient = { ...hydrated } as typeof hydrated;
			prepareMessagesForClient([forClient]);
			this.gateway.emitConversationEvent(
				conversation.id,
				'message',
				forClient,
				accountId,
				this.conversationEventScope(conversation),
			);
			// Their message arrived, so they stopped typing; WhatsApp does not always send `paused`.
			if (!fromHistory && hydrated.direction === WhatsAppMessageDirection.INBOUND) {
				this.contactPresence.clearTypingAfterMessage(accountId, conversation.id);
			}
			this.scheduleConversationUpdated(accountId, {
				conversationId: conversation.id,
				assignedUserId: conversation.assignedUserId,
				lastMessageAt: hydrated.providerTimestamp,
				unreadCount: nextUnreadCount,
				...(assigneeUnreadCount != null ? { assigneeUnreadCount } : {}),
				preview: {
					id: hydrated.id,
					providerMessageId: hydrated.providerMessageId,
					text: hydrated.text,
					type: hydrated.type,
					direction: hydrated.direction,
					status: hydrated.status,
					providerTimestamp: hydrated.providerTimestamp,
					hasAttachments: Boolean(hydrated.attachments?.length),
					...((hydrated as any).mentionLabels ? { mentionLabels: (hydrated as any).mentionLabels } : {}),
					...((hydrated as any).mentionsMe ? { mentionsMe: true } : {}),
					...(clientMessageId ? { clientMessageId } : {}),
				},
			}, this.conversationEventScope(conversation));
		}
		if (
			emitEvents &&
			notifyAssignedUser &&
			!fromHistory &&
			!normalized.fromMe &&
			!this.bootstrapping.has(accountId)
		) {
			const recipientIds = await this.access.notificationRecipientIds(
				accountId,
				conversation.assignedUserId,
			);
			const unmutedRecipientIds = await this.filterUnmutedNotificationRecipients(
				recipientIds,
				conversation,
			);
			const enabledRecipientIds = await this.access.filterNotificationEnabledRecipients(
				accountId,
				unmutedRecipientIds,
			);
			if (enabledRecipientIds.length) {
				const title =
					conversation.group?.subject ||
					conversation.contact?.name ||
					normalized.contactName ||
					conversation.contact?.phoneNumber ||
					'New WhatsApp message';
				const viewOnce =
					normalized.type === 'view_once' || isWhatsAppViewOnceRaw(normalized.raw);
				const message =
					(viewOnce ? '' : normalized.text?.trim().slice(0, 240)) ||
					(viewOnce
						? 'View once message'
						: normalized.type === 'image'
						? 'Photo'
						: normalized.type === 'ptt' ||
							  normalized.type === 'audio' ||
							  normalized.type === 'voice'
							? 'Voice message'
							: `New ${normalized.type || 'message'}`);
				const badgeCounts = await this.unreadBadgeCounts(enabledRecipientIds);
				await Promise.all(
					enabledRecipientIds.map((userId) =>
						this.notifications.create({
							type: NotificationType.WHATSAPP_MESSAGE,
							title,
							message,
							data: {
								accountId,
								conversationId: conversation.id,
								messageId: hydrated.id,
								type: 'whatsapp_message',
								...(badgeCounts.has(userId) ? { badgeCount: badgeCounts.get(userId) } : {}),
							},
							audience: NotificationAudience.USER,
							userId,
						}),
					),
				);
			}
		}
		if (hydrated.attachments?.length) {
			this.queuePendingAttachmentDownloads([hydrated], accountId);
		}
		return hydrated;
	}

	/**
	 * Same visible-unread total as GET /whatsapp/unread, so the installed PWA icon badge
	 * set from a push matches the in-app badge. Best effort — push still goes out on failure.
	 */
	private async unreadBadgeCounts(userIds: string[]) {
		const counts = new Map<string, number>();
		if (!userIds.length) return counts;
		try {
			const users = await this.conversationRepo.manager
				.getRepository(User)
				.find({ where: { id: In(userIds) } });
			await Promise.all(
				(users || []).map(async user => {
					try {
						const total = await this.access.getUnreadTotal(user);
						counts.set(user.id, Number(total?.totalUnread) || 0);
					} catch {
						/* leave this user's badge unchanged */
					}
				}),
			);
		} catch {
			/* badge is optional */
		}
		return counts;
	}

	/** Skip push for users who muted this conversation (all channels). */
	private preferenceIsActivelyMuted(row: {
		isMuted?: boolean;
		mutedUntil?: Date | string | null;
	}): boolean {
		if (!row?.isMuted) return false;
		if (!row.mutedUntil) return true;
		const until = new Date(row.mutedUntil).getTime();
		if (!Number.isFinite(until)) return true;
		return until > Date.now();
	}

	private async filterUnmutedNotificationRecipients(
		recipientIds: string[],
		conversation: WhatsAppConversation,
	): Promise<string[]> {
		const ids = Array.from(
			new Set((recipientIds || []).map((id) => String(id || '').trim()).filter(Boolean)),
		);
		if (!ids.length || !conversation?.id) return ids;
		const prefs = await this.preferenceRepo.find({
			where: {
				userId: In(ids),
				conversationId: conversation.id,
			},
			withDeleted: true,
		});
		const mutedByConversation = new Set(
			prefs
				.filter((row) => this.preferenceIsActivelyMuted(row))
				.map((row) => String(row.userId)),
		);
		const missing = ids.filter((userId) => !prefs.some((row) => String(row.userId) === userId));
		if (missing.length && conversation.accountId && conversation.providerChatId) {
			const byChat = await this.preferenceRepo.find({
				where: {
					userId: In(missing),
					accountId: conversation.accountId,
					providerChatId: conversation.providerChatId,
				},
				withDeleted: true,
			});
			for (const row of byChat) {
				if (this.preferenceIsActivelyMuted(row)) mutedByConversation.add(String(row.userId));
			}
		}
		return ids.filter((userId) => !mutedByConversation.has(userId));
	}

	/**
	 * Who may receive inbox-room events about this conversation. Mirrors
	 * `WhatsAppAccessService.assertConversationVisible` so socket delivery and the
	 * REST inbox agree on visibility.
	 */
	private conversationEventScope(
		conversation: WhatsAppConversation,
	): ConversationEventScope {
		return {
			assignedUserId: conversation.assignedUserId ?? null,
			shared: String(conversation.providerChatId || '') === EMAIL_MEMO_AI_CHAT_ID,
		};
	}

	/** Scope by id for provider events that only carry a message. Short cache absorbs ack bursts. */
	private async conversationEventScopeById(
		conversationId: string,
	): Promise<ConversationEventScope> {
		const cached = this.eventScopeCache.get(conversationId);
		if (cached && Date.now() - cached.at < 5_000) return cached.scope;
		const conversation = await this.conversationRepo.findOne({
			where: { id: conversationId },
			select: ['id', 'assignedUserId', 'providerChatId'],
		});
		const scope: ConversationEventScope = conversation
			? this.conversationEventScope(conversation)
			: { assignedUserId: null, shared: false };
		this.eventScopeCache.set(conversationId, { scope, at: Date.now() });
		if (this.eventScopeCache.size > 2_000) {
			const oldest = this.eventScopeCache.keys().next().value;
			if (oldest) this.eventScopeCache.delete(oldest);
		}
		return scope;
	}

	private async emitScopedConversationEvent(
		conversationId: string,
		event: string,
		payload: any,
		accountId: string,
	) {
		const scope = await this.conversationEventScopeById(conversationId);
		this.gateway.emitConversationEvent(conversationId, event, payload, accountId, scope);
		return scope;
	}

	/** Coalesces bursts without postponing them: the pending timer is never reset,
	 *  so the inbox row always updates within one window of the first message
	 *  instead of drifting while a contact keeps typing. */
	private scheduleConversationUpdated(
		accountId: string,
		payload: Record<string, unknown>,
		scope?: ConversationEventScope,
	) {
		const timerKey = `${accountId}:${String(payload.conversationId || 'unknown')}`;
		const previous = this.conversationUpdatePayloads.get(timerKey) || {};
		// Kept out of the payload so the scope is never serialised to clients.
		if (scope) this.conversationUpdateScopes.set(timerKey, scope);
		this.conversationUpdatePayloads.set(timerKey, {
			...previous,
			...payload,
			unreadCount:
				payload.unreadCount != null ? payload.unreadCount : previous.unreadCount,
			preview: payload.preview
				? { ...(previous.preview as object | undefined), ...(payload.preview as object) }
				: previous.preview,
		});
		if (this.conversationUpdateTimers.has(timerKey)) return;
		this.conversationUpdateTimers.set(
			timerKey,
			setTimeout(() => {
				this.conversationUpdateTimers.delete(timerKey);
				const latest = this.conversationUpdatePayloads.get(timerKey);
				const latestScope = this.conversationUpdateScopes.get(timerKey);
				this.conversationUpdatePayloads.delete(timerKey);
				this.conversationUpdateScopes.delete(timerKey);
				if (latest && latestScope) {
					this.gateway.emitAccountEvent(
						accountId,
						'conversation_updated',
						latest,
						latestScope,
					);
				} else if (latest) {
					this.gateway.emitAccountEvent(accountId, 'conversation_updated', latest);
				}
			}, 250),
		);
	}

	async syncContacts(user: User, accountId: string) {
		await this.access.assertAccountPermission(user, accountId, 'canUse');
		const provider = await this.providerForManualSync(accountId);
		return this.syncContactsInternal(accountId, provider);
	}

	private async syncContactsInternal(accountId: string, provider: WhatsAppProvider) {
		if (!provider.capabilities.contacts) return { supported: false, count: 0 };
		let contacts: any[] = [];
		try {
			contacts = (await provider.getContacts()) || [];
		} catch {
			return { supported: true, count: 0, failed: true };
		}
		// A full address book is thousands of rows; one findOne + one upsert per
		// contact used to mean tens of thousands of sequential round-trips.
		const incoming = new Map<
			string,
			{
				phoneNumber: string | null;
				savedName: string | null;
				pushName: string | null;
				avatarUrl: string | null;
				isBusiness: boolean;
			}
		>();
		for (const item of contacts) {
			const id = waId(item);
			if (!isSupportedInboxChatId(id) || id.endsWith('@g.us')) continue;
			incoming.set(id, {
				phoneNumber: item?.id?.user || phoneFromWaId(id) || null,
				savedName: String(item?.name || item?.formattedName || '').trim() || null,
				pushName:
					String(item?.pushname || item?.notify || item?.pushName || '').trim() || null,
				avatarUrl: item?.profilePicThumbObj?.eurl || null,
				isBusiness: Boolean(item?.isBusiness),
			});
		}
		if (!incoming.size) return { supported: true, count: 0, renamed: 0 };

		const waIds = [...incoming.keys()];
		const existingByWaId = new Map<string, WhatsAppContact>();
		for (const chunk of chunkList(waIds, CONTACT_SYNC_CHUNK)) {
			const rows = await this.contactRepo.find({
				where: { accountId, waId: In(chunk) },
			});
			for (const row of rows) existingByWaId.set(row.waId, row);
		}

		const rows = waIds.map((id) => {
			const item = incoming.get(id)!;
			const existing = existingByWaId.get(id);
			const savedName =
				item.savedName && !isWeakWhatsAppContactName(item.savedName, id, item.phoneNumber)
					? item.savedName
					: null;
			// Provider address-book `name` always wins when present (recovers pushName stomps).
			const nextName = savedName
				? savedName
				: preferWhatsAppContactName(
							existing?.name,
							resolveWhatsAppContactLabel({
								savedName: null,
								pushName: item.pushName,
								chatId: id,
								phone: item.phoneNumber,
							}),
							id,
							item.phoneNumber || existing?.phoneNumber,
						);
			return {
				accountId,
				waId: id,
				phoneNumber: item.phoneNumber || existing?.phoneNumber || null,
				name: nextName,
				// Kept apart from `name` so the story audience can tell phonebook from profile names.
				phonebookName: savedName || existing?.phonebookName || null,
				avatarUrl: item.avatarUrl || existing?.avatarUrl || null,
				isBusiness: item.isBusiness,
			};
		});

		const dirty = rows.filter((row) => {
			const existing = existingByWaId.get(row.waId);
			if (!existing) return true;
			return (
				(existing.name || null) !== (row.name || null) ||
				(existing.phonebookName || null) !== (row.phonebookName || null) ||
				(existing.phoneNumber || null) !== (row.phoneNumber || null) ||
				(existing.avatarUrl || null) !== (row.avatarUrl || null) ||
				Boolean(existing.isBusiness) !== Boolean(row.isBusiness)
			);
		});
		const renamed = dirty.filter((row) => {
			const existing = existingByWaId.get(row.waId);
			return Boolean(existing) && (existing?.name || null) !== (row.name || null);
		}).length;
		let count = 0;
		for (const chunk of chunkList(dirty, CONTACT_SYNC_CHUNK)) {
			await this.contactRepo.upsert(chunk, ['accountId', 'waId']);
			count += chunk.length;
		}
		// Re-subscribe so address-book contacts (not only messaged chats) get presence.
		if (count > 0) {
			void this.contactPresence
				.subscribeRecentDirectChats(accountId, 200, true)
				.catch(() => undefined);
		}
		return { supported: true, count, renamed };
	}

	async syncChats(user: User, accountId: string, limit = 500) {
		await this.access.assertAccountPermission(user, accountId, 'canUse');
		const provider = await this.providerForManualSync(accountId);
		this.gateway.emitAccountEvent(accountId, 'sync_started', {
			accountId,
			progress: 10,
			stage: 'manual',
		});
		try {
			const result = await this.syncChatsInternal(accountId, provider, limit, {
				syncGroupParticipants: false,
				pullAddressBook: true,
			});
			await this.markAccountHydrated(accountId, { history: true });
			this.gateway.emitAccountEvent(accountId, 'sync_completed', {
				...result,
				progress: 100,
				stage: 'manual',
			});
			return result;
		} catch (error) {
			this.gateway.emitAccountEvent(accountId, 'sync_failed', {
				message: error instanceof Error ? error.message : String(error),
			});
			throw error;
		}
	}

	private async syncChatsInternal(
		accountId: string,
		provider: WhatsAppProvider,
		limit = 500,
		options: { syncGroupParticipants?: boolean; emitProgress?: boolean; pullAddressBook?: boolean } = {},
	) {
		return this.enqueueInboxSync(accountId, () =>
			this.syncChatsUnlocked(accountId, provider, limit, options),
		);
	}

	private async syncChatsUnlocked(
		accountId: string,
		provider: WhatsAppProvider,
		limit = 500,
		options: { syncGroupParticipants?: boolean; emitProgress?: boolean; pullAddressBook?: boolean } = {},
	) {
		if (!provider.capabilities.history) return { supported: false, count: 0 };
		const started = Date.now();
		const emitProgress = options.emitProgress !== false;
		if (emitProgress) {
			this.gateway.emitAccountEvent(accountId, 'sync_progress', {
				accountId,
				progress: 30,
				stage: 'fetching_chats',
			});
		}
		let chats: any[];
		let fetchPulse = 0;
		const fetchHeartbeat =
			emitProgress &&
			setInterval(() => {
				fetchPulse += 1;
				this.gateway.emitAccountEvent(accountId, 'sync_progress', {
					accountId,
					progress: Math.min(45, 30 + fetchPulse * 3),
					stage: 'fetching_chats',
				});
			}, 8000);
		if (fetchHeartbeat) fetchHeartbeat.unref?.();
		try {
			chats = await provider.getChats(Math.min(limit, 1000));
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const stillWarming =
				/not ready|cooling down|still syncing|empty after retries|timed out/i.test(message);
			throw new BadRequestException(
				stillWarming
					? 'WhatsApp chat store is not ready yet — keep the phone online; sync will retry automatically.'
					: message || 'Could not load chats from WhatsApp',
			);
		} finally {
			if (fetchHeartbeat) clearInterval(fetchHeartbeat);
		}
		if (emitProgress) {
			this.gateway.emitAccountEvent(accountId, 'sync_progress', {
				accountId,
				progress: 40,
				stage: 'saving_chats',
				fetched: Array.isArray(chats) ? chats.length : 0,
			});
		}
		const list = (Array.isArray(chats) ? chats : [])
			.map((chat) => {
				const id = waId(chat) || waId(chat?.id) || waId(chat?.chatId);
				const activityMs = providerChatActivityMs(chat);
				return { chat, id, activityMs };
			})
			.filter((item) => isSupportedInboxChatId(item.id))
			.sort((a, b) => b.activityMs - a.activityMs);
		let count = 0;
		let changed = false;
		let avatarFetches = 0;
		const total = list.length || 1;
		for (const { chat, id, activityMs } of list) {
			const isGroup = id.endsWith('@g.us');
			const isChannel = id.endsWith('@newsletter');
			const isLidChat = id.endsWith('@lid') || id.endsWith('@hosted.lid');
			const provisionalTitle = isGroup
				? providerGroupSubject(chat)
				: chat?.name ||
					chat?.contact?.name ||
					chat?.contact?.pushname ||
					chat?.contact?.notify ||
					chat?.contact?.formattedName ||
					chat?.formattedTitle ||
					chat?.formattedName ||
					null;
			const needsIdentity =
				!isGroup &&
				typeof provider.resolveContactIdentity === 'function' &&
				(isLidChat ||
					isChannel ||
					isWeakContactDisplayName(provisionalTitle, id, phoneFromWaId(id)));
			const identity = needsIdentity
				? await provider.resolveContactIdentity(id).catch(() => null)
				: null;
			const rawTitle =
				identity?.name ||
				provisionalTitle ||
				null;
			const title = isWeakContactDisplayName(rawTitle, id, identity?.phoneNumber || phoneFromWaId(id))
				? null
				: rawTitle;
			const phone =
				identity?.phoneNumber || phoneFromWaId(id) || phoneFromWaId(waId(chat?.contact)) || null;
			const conversation = await this.ensureConversation(accountId, id, {
				title,
				phone,
				// The phone still lists a chat we deleted here; only newer activity brings it back.
				activityAt: activityMs ? new Date(activityMs) : null,
			});
			let avatarUrl =
				chat?.imgUrl ||
				chat?.contact?.profilePicThumbObj?.eurl ||
				chat?.profilePicThumbObj?.eurl ||
				null;
			const existingAvatar = conversation.contact?.avatarUrl || conversation.group?.avatarUrl;
			if (
				!avatarUrl &&
				!existingAvatar &&
				typeof provider.getProfilePictureUrl === 'function' &&
				(id.endsWith('@newsletter') || avatarFetches < 80)
			) {
				avatarUrl = await provider.getProfilePictureUrl(id).catch(() => null);
				if (!id.endsWith('@newsletter')) avatarFetches += 1;
				if (avatarFetches > 0 && avatarFetches % 8 === 0) {
					await new Promise((resolve) => setTimeout(resolve, 200));
				}
			}
			avatarUrl = avatarUrl || existingAvatar || null;
			if (conversation.contact) {
				const nextName = preferWhatsAppContactName(
					conversation.contact.name,
					title,
					id,
					conversation.contact.phoneNumber || phone,
				);
				const nextPhone = phone || conversation.contact.phoneNumber;
				const nextAvatarUrl = avatarUrl || conversation.contact.avatarUrl;
				if (
					nextName !== conversation.contact.name ||
					nextPhone !== conversation.contact.phoneNumber ||
					nextAvatarUrl !== conversation.contact.avatarUrl
				) {
					await this.contactRepo.update(conversation.contact.id, {
						name: nextName || null,
						phoneNumber: nextPhone || null,
						avatarUrl: nextAvatarUrl || null,
					});
					changed = true;
				}
			}
			if (conversation.group) {
				const subject = nextGroupSubject(conversation.group.subject, title, id);
				if (subject) {
					await this.groupRepo.update(conversation.group.id, { subject });
					conversation.group.subject = subject;
					changed = true;
				}
			}
			if (conversation.group && avatarUrl && avatarUrl !== conversation.group.avatarUrl) {
				await this.groupRepo.update(conversation.group.id, { avatarUrl });
				changed = true;
			}
			const messageActivityMs = providerChatMessageActivityMs(chat);
			// Only promote inbox order from real message activity. Metadata-only
			// ChatModel.t (common on groups before MsgCollection hydrates) used to
			// park silent groups at the top of the CRM inbox.
			const trustedActivityMs = messageActivityMs ?? (conversation.lastMessageAt ? null : activityMs);
			const lastMessageAt = trustedActivityMs ? new Date(trustedActivityMs) : null;
			const unreadCount = providerUnreadCount(chat);
			const updates: Partial<WhatsAppConversation> = {};
			// Forward only: a freshly relinked phone reports stale chat times.
			if (shouldAdvanceLastMessageAt(conversation.lastMessageAt, lastMessageAt)) {
				updates.lastMessageAt = lastMessageAt;
			}
			if (
				shouldCopyProviderUnread(
					conversation.unreadCount,
					conversation.lastMessageAt,
					unreadCount,
				)
			) {
				updates.unreadCount = unreadCount as number;
			}
			if (Object.keys(updates).length) {
				await this.conversationRepo.update(conversation.id, updates);
				changed = true;
			}
			if (
				options.syncGroupParticipants &&
				id.endsWith('@g.us') &&
				provider.capabilities.groupParticipants
			) {
				await this.syncGroupMetadata(provider, accountId, id);
			}
			count += 1;
			if (emitProgress && (count % 3 === 0 || count === list.length)) {
				this.gateway.emitAccountEvent(accountId, 'sync_progress', {
					accountId,
					progress: 40 + Math.round((count / total) * 45),
					stage: 'chats',
					synced: count,
					total: list.length,
				});
			}
		}
		if (options.pullAddressBook && typeof provider.pullAddressBook === 'function') {
			await provider.pullAddressBook().catch((error) => {
				this.logger.warn(
					`Address-book download failed for ${accountId}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			});
		}
		if (provider.capabilities.contacts) {
			const names = await this.syncContactsInternal(accountId, provider).catch((error) => {
				this.logger.warn(
					`Address-book name sync failed for ${accountId}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
				return null;
			});
			if (names && names.renamed > 0) changed = true;
		}
		if (changed) {
			this.gateway.emitAccountEvent(accountId, 'conversation_updated', {
				reason: 'provider_inbox_reconciled',
			});
		}
		const merged = await this.mergeDuplicateDirectConversations(accountId).catch((error) => {
			this.logger.warn(
				`Duplicate conversation merge failed for ${accountId}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
			return 0;
		});
		this.lastInboxSyncAt.set(accountId, Date.now());
		this.logger.log(
			`Inbox sync finished for ${accountId}: chats=${count} changed=${changed || Boolean(merged)} durationMs=${Date.now() - started}`,
		);
		this.scheduleAvatarHydration(accountId, 2_000);
		return { supported: true, count, changed: changed || Boolean(merged) };
	}

	private async syncGroupMetadata(
		provider: WhatsAppProvider,
		accountId: string,
		groupWaId: string,
	) {
		const group = await this.groupRepo.findOne({
			where: { accountId, waId: groupWaId },
		});
		if (!group) return;
		const participants = await provider.getGroupParticipants(groupWaId);
		const participantIds = (participants || [])
			.map((item: any) => waId(item) || String(item?.id || '').trim())
			.filter(Boolean);
		const contactNameByWaId = new Map<string, string>();
		if (participantIds.length) {
			const contacts = await this.contactRepo.find({
				where: { accountId, waId: In(participantIds) },
			});
			for (const contact of contacts) {
				const label =
					preferWhatsAppContactName(
						contact.name,
						null,
						contact.waId,
						contact.phoneNumber,
					) || null;
				if (label && !isWeakWhatsAppContactName(label, contact.waId, contact.phoneNumber)) {
					contactNameByWaId.set(contact.waId, label);
				}
			}
			const missingPhones = participantIds
				.map((id) => phoneFromWaId(id))
				.filter((digits): digits is string => Boolean(digits));
			if (missingPhones.length) {
				const byPhone = await this.contactRepo
					.createQueryBuilder('c')
					.where('c.account_id = :accountId', { accountId })
					.andWhere(
						`regexp_replace(coalesce(c.phone_number, ''), '\\D', '', 'g') IN (:...digits)`,
						{ digits: [...new Set(missingPhones)] },
					)
					.getMany();
				for (const contact of byPhone) {
					const digits = String(contact.phoneNumber || '').replace(/\D/g, '');
					const label =
						preferWhatsAppContactName(
							contact.name,
							null,
							contact.waId,
							contact.phoneNumber,
						) || null;
					if (
						!label ||
						isWeakWhatsAppContactName(label, contact.waId, contact.phoneNumber)
					) {
						continue;
					}
					if (digits) {
						contactNameByWaId.set(`${digits}@c.us`, label);
						contactNameByWaId.set(`${digits}@s.whatsapp.net`, label);
					}
					contactNameByWaId.set(contact.waId, label);
				}
			}
		}
		await this.participantRepo.manager.transaction(async (manager) => {
			await manager.delete(WhatsAppGroupParticipant, { groupId: group.id });
			if (participants?.length) {
				await manager.save(
					WhatsAppGroupParticipant,
					participants.map((item: any) => {
						const id = waId(item) || String(item?.id || '').trim();
						const phone =
							String(item?.phoneNumber || '').replace(/\D/g, '') ||
							phoneFromWaId(id);
						const fromProvider =
							String(item?.name || item?.pushname || item?.notify || '').trim() ||
							null;
						const fromContacts =
							contactNameByWaId.get(id) ||
							(phone
								? contactNameByWaId.get(`${phone}@c.us`) ||
									contactNameByWaId.get(`${phone}@s.whatsapp.net`)
								: null) ||
							null;
						const displayName =
							(fromProvider &&
							!isWeakWhatsAppContactName(fromProvider, id, phone)
								? fromProvider
								: null) ||
							fromContacts ||
							null;
						return manager.create(WhatsAppGroupParticipant, {
							groupId: group.id,
							waId: id,
							displayName,
							isAdmin: Boolean(item?.isAdmin || item?.isSuperAdmin),
							isSuperAdmin: Boolean(item?.isSuperAdmin),
						});
					}),
				);
			}
			await manager.update(WhatsAppGroup, group.id, {
				participantCount: participants?.length || 0,
				metadataSyncedAt: new Date(),
			});
		});
	}

	async listConversations(
		user: User,
		accountId: string,
		page = 1,
		limit = 50,
		search = '',
		filter = 'all',
		assignedUserId = '',
		kind = '',
		updatedSince = '',
	) {
		// The first page without search is what every open tab reloads after each event; serve it
		// from the inbox cache (invalidated by any inbox write or event, see WhatsAppInboxCacheService).
		const cacheable =
			this.inboxCache &&
			Math.max(Number(page) || 1, 1) === 1 &&
			!String(search || '').trim() &&
			!String(updatedSince || '').trim();
		if (!cacheable) {
			return this.listConversationsUncached(user, accountId, page, limit, search, filter, assignedUserId, kind, updatedSince);
		}
		// Access is checked before touching the cache; the cached page itself is per user.
		const accountAccess = await this.access.getAccountAccess(user, accountId);
		if (!accountAccess.canView) throw new ForbiddenException('WhatsApp account access denied');
		const key = this.inboxCache!.keyFor(accountId, String(user.id), {
			limit: Number(limit) || 50,
			filter: filter || 'all',
			assignedUserId: assignedUserId || '',
			kind: kind || '',
			role: String((user as any)?.role || ''),
		});
		return this.inboxCache!.getOrLoad(accountId, key, 15, () =>
			this.listConversationsUncached(user, accountId, page, limit, search, filter, assignedUserId, kind, updatedSince),
		);
	}

	/** Compact list of every chat the user may see, for on-device search (see the controller). */
	async conversationDirectory(user: User, accountId: string, updatedSince = '') {
		const accountAccess = await this.access.getAccountAccess(user, accountId);
		if (!accountAccess.canView) throw new ForbiddenException('WhatsApp account access denied');
		const canSeeAll = this.access.canSeeAllConversations(user, accountAccess);
		const since = parseConversationDeltaSince(updatedSince);
		// Taken before the query, so a change made while it runs is picked up by the next delta.
		const serverTime = new Date().toISOString();
		const params: unknown[] = [accountId];
		let visibility = '';
		if (!canSeeAll) {
			params.push(user.id);
			visibility = `AND c.assigned_user_id = $${params.length}`;
		}
		let changed = 'AND c.deleted_at IS NULL';
		if (since) {
			params.push(since);
			const at = `$${params.length}`;
			changed = `AND (c.updated_at > ${at} OR c.last_message_at > ${at} OR c.deleted_at > ${at}
				OR ct.updated_at > ${at} OR g.updated_at > ${at})`;
		}
		const rows: Array<{
			id: string;
			provider_chat_id: string;
			type: string;
			last_message_at: Date | null;
			deleted_at: Date | null;
			contact_name: string | null;
			local_name: string | null;
			phonebook_name: string | null;
			phone_number: string | null;
			contact_avatar: string | null;
			subject: string | null;
			group_avatar: string | null;
		}> = await this.conversationRepo.query(
			`SELECT c.id, c.provider_chat_id, c.type, c.last_message_at, c.deleted_at,
				ct.name AS contact_name, ct.local_name, ct.phonebook_name, ct.phone_number,
				ct.avatar_url AS contact_avatar, g.subject, g.avatar_url AS group_avatar
			FROM whatsapp_conversations c
			LEFT JOIN whatsapp_contacts ct ON ct.id = c.contact_id
			LEFT JOIN whatsapp_groups g ON g.id = c.group_id
			WHERE c.account_id = $1
				AND LOWER(c.provider_chat_id) NOT LIKE '%@broadcast%'
				AND LOWER(c.provider_chat_id) NOT LIKE '%status@%'
				${visibility}
				${changed}
			ORDER BY c.last_message_at DESC NULLS LAST
			LIMIT 20000`,
			params,
		);
		return {
			serverTime,
			full: !since,
			items: rows.map((row) =>
				row.deleted_at
					? { id: row.id, deleted: true }
					: {
							id: row.id,
							providerChatId: row.provider_chat_id,
							type: row.type,
							lastMessageAt: row.last_message_at,
							contact:
								row.contact_name || row.local_name || row.phonebook_name || row.phone_number || row.contact_avatar
									? {
											name: row.local_name || row.contact_name || row.phonebook_name || null,
											phoneNumber: row.phone_number,
											avatarUrl: row.contact_avatar,
										}
									: null,
							group: row.subject || row.group_avatar ? { subject: row.subject, avatarUrl: row.group_avatar } : null,
						},
			),
		};
	}

	private async listConversationsUncached(
		user: User,
		accountId: string,
		page = 1,
		limit = 50,
		search = '',
		filter = 'all',
		assignedUserId = '',
		kind = '',
		updatedSince = '',
	) {
		const accountAccess = await this.access.getAccountAccess(user, accountId);
		if (!accountAccess.canView) throw new ForbiddenException('WhatsApp account access denied');
		const take = Math.min(Math.max(Number(limit) || 50, 1), 100);
		const since = parseConversationDeltaSince(updatedSince);
		const canSeeAll = this.access.canSeeAllConversations(user, accountAccess);
		const pageNumber = Math.max(Number(page) || 1, 1);
		// Always serve inbox rows from DB — even while the live session is offline —
		// so the CRM stays usable after Chromium/session drops. Live sync remains
		// gated separately behind a connected provider.
		const query = this.conversationRepo
			.createQueryBuilder('conversation')
			.leftJoinAndSelect('conversation.contact', 'contact')
			.leftJoinAndSelect('conversation.group', 'group')
			.leftJoinAndSelect('conversation.assignedUser', 'assignedUser');
		this.joinConversationPreferences(query, user.id);
		query
			.where('conversation.accountId = :accountId', { accountId })
			.andWhere('conversation.deleted_at IS NULL')
			.andWhere('LOWER(conversation.providerChatId) NOT LIKE :broadcast', {
				broadcast: '%@broadcast%',
			})
			.andWhere('LOWER(conversation.providerChatId) NOT LIKE :status', {
				status: '%status@%',
			});
		const inboxKind = String(kind || '').trim().toLowerCase();
		if (inboxKind === 'channel') {
			query.andWhere('LOWER(conversation.providerChatId) LIKE :newsletter', {
				newsletter: '%@newsletter',
			});
		} else if (inboxKind === 'chat') {
			query.andWhere('LOWER(conversation.providerChatId) NOT LIKE :newsletter', {
				newsletter: '%@newsletter',
			});
		}
		if (!canSeeAll) {
			// Staff limited to assigned chats see those and nothing else. The AI Memo chat used to
			// be listed for them too; it carries the owner's own email summaries.
			query.andWhere('conversation.assignedUserId = :userId', { userId: user.id });
		}
		// Like WhatsApp, a person you have never exchanged a message with is not a chat. Linking
		// brings the phone's contacts and chat list, which left rows with no message at all in the
		// inbox. A row shows once it has a message; groups, channels, the AI Memo chat and pinned
		// chats always do. Search still finds everyone, to start a chat with them.
		const keepInTouchTab = filter === 'keep_in_touch';
		// You may track someone you have not written to yet: that row must still show.
		if (!String(search || '').trim() && !keepInTouchTab) {
			onlyConversationsWithMessages(query, PREFERENCE_COALESCE('is_pinned'));
		}
		const keepInTouch = await this.keepInTouchStatus(user, accountId, canSeeAll).catch((error) => {
			this.logger.warn(`Keep-in-touch status failed for ${accountId}: ${error instanceof Error ? error.message : error}`);
			return [] as Awaited<ReturnType<WhatsAppSyncService['keepInTouchStatus']>>;
		});
		const keepInTouchById = new Map(keepInTouch.map((item) => [item.conversationId, item]));
		// The tab lists tracked chats most overdue first; that order comes from keepInTouchStatus,
		// so the page of ids is cut here and the query only loads those rows.
		const keepInTouchPageIds = keepInTouchTab
			? keepInTouch.slice((pageNumber - 1) * take, pageNumber * take).map((item) => item.conversationId)
			: [];
		if (keepInTouchTab) {
			if (keepInTouchPageIds.length) query.andWhere('conversation.id IN (:...keepInTouchPageIds)', { keepInTouchPageIds });
			else query.andWhere('1 = 0');
		}
		if (filter === 'unread') {
			// Assigned-only staff go by their own unread, not the owner's.
			if (canSeeAll) query.andWhere('conversation.unreadCount > 0');
			else query.andWhere(`${assigneeUnreadSql()} > 0`, { assigneeUnreadUserId: user.id });
		}
		if (filter === 'favorites') {
			query.andWhere(`${PREFERENCE_COALESCE('is_favorite')} = true`);
		}
		if (filter === 'important' || filter === 'starred') {
			query.andWhere((qb) => {
				const subQuery = qb
					.subQuery()
					.select('1')
					.from(WhatsAppMessage, 'starredMessage')
					.where('starredMessage.conversationId = conversation.id')
					.andWhere('starredMessage.isStarred = true')
					.getQuery();
				return `EXISTS ${subQuery}`;
			});
		}
		// Like WhatsApp, searching the whole inbox also finds archived chats.
		const searchingAll = Boolean(String(search || '').trim()) && (!filter || filter === 'all');
		// Archiving a chat does not stop you owing that person a message: the tab shows both.
		if (!searchingAll && !keepInTouchTab) {
			query.andWhere(
				`COALESCE(${PREFERENCE_COALESCE('is_archived')}, false) = ${filter === 'archived'}`,
			);
		}
		if (assignedUserId === 'unassigned') {
			query.andWhere('conversation.assignedUserId IS NULL');
		} else if (/^[0-9a-f-]{36}$/i.test(assignedUserId)) {
			query.andWhere('conversation.assignedUserId = :assignedUserId', {
				assignedUserId,
			});
		}
		const normalizedSearch = String(search || '').trim();
		// Like WhatsApp, a search also finds chats by the words in their messages.
		const messageMatches = normalizedSearch
			? await this.findMessageSearchMatches(accountId, normalizedSearch).catch((error) => {
					this.logger.warn(`Message search failed for ${accountId}: ${error instanceof Error ? error.message : error}`);
					return new Map<string, WhatsAppMessageSearchMatch>();
				})
			: new Map<string, WhatsAppMessageSearchMatch>();
		if (normalizedSearch) {
			matchConversationSearch(query, normalizedSearch, 'conversation', {
				messageConversationIds: [...messageMatches.keys()],
			});
		}
		if (since) {
			query.andWhere(
				'(conversation.updated_at > :since OR conversation.lastMessageAt > :since)',
				{ since },
			);
		}
		const countQuery = query.clone();
		const [rows, total, archivedStats, inboxStats] = await Promise.all([
			query
				.addSelect(PREFERENCE_COALESCE('is_pinned'), 'preference_is_pinned')
				.addSelect(PREFERENCE_COALESCE('pinned_at'), 'preference_pinned_at')
				.orderBy('preference_is_pinned', 'DESC', 'NULLS LAST')
				// Pinned chats keep the order the user chose — not last-message activity.
				.addOrderBy('preference_pinned_at', 'DESC', 'NULLS LAST')
				.addOrderBy('conversation.lastMessageAt', 'DESC', 'NULLS LAST')
				.addOrderBy('conversation.created_at', 'DESC')
				.limit(take)
				// The keep-in-touch tab already restricted the query to this page's ids.
				.offset(keepInTouchTab ? 0 : (pageNumber - 1) * take)
				.getMany(),
			keepInTouchTab ? Promise.resolve(keepInTouch.length) : countQuery.getCount(),
			this.countArchivedConversations(user.id, accountId, inboxKind, canSeeAll),
			// Unread across the whole inbox (not archived, not channels), so the page's
			// "N unread messages" and tab badge do not add up only the rows loaded so far.
			pageNumber === 1 && !since && inboxKind !== 'channel'
				? this.countArchivedConversations(user.id, accountId, 'chat', canSeeAll, false)
				: Promise.resolve(null),
		]);
		if (keepInTouchTab) {
			const order = new Map(keepInTouchPageIds.map((id, index) => [id, index]));
			rows.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
		}
		const lastMessageByConversationId = await this.findLastPreviewMessages(
			rows.map((item) => item.id),
		);
		// "@188880363991152" in a group's last message: name it like the thread does.
		await this.labelPreviewMentions(rows, lastMessageByConversationId);
		// Staff see their own unread for each chat; the owner's count stays the owner's.
		const ownUnread = canSeeAll
			? null
			: await assigneeUnreadByConversation(this.runSql, user.id, rows.map((item) => item.id)).catch(
					() => new Map<string, number>(),
				);
		const result = {
			items: rows.map((row) => {
				const { preferenceByConversation, preferenceByChat, ...item } =
					row as ConversationWithPreferences;
				const preference = preferenceByConversation || preferenceByChat;
				return {
					...item,
					...(ownUnread ? { unreadCount: ownUnread.get(item.id) || 0 } : {}),
					assignedUser: toWhatsAppClientUser(item.assignedUser),
					lastProviderSyncAt: item.lastProviderSyncAt
						? new Date(item.lastProviderSyncAt).toISOString()
						: null,
					hasMoreProviderHistory: Boolean(item.hasMoreProviderHistory),
					isFavorite: Boolean(preference?.isFavorite),
					isPinned: Boolean(preference?.isPinned),
					pinnedAt: preference?.pinnedAt
						? new Date(preference.pinnedAt).toISOString()
						: null,
					isArchived: Boolean(preference?.isArchived),
					isMuted: this.preferenceIsActivelyMuted(preference || {}),
					mutedUntil: preference?.mutedUntil
						? new Date(preference.mutedUntil).toISOString()
						: null,
					isEmailMemoAi:
						String(item.providerChatId || '') === 'email-memo-ai@so7ba.internal',
					lastMessage: lastMessageByConversationId.get(item.id) || null,
					...(messageMatches.has(item.id) ? { searchMatch: messageMatches.get(item.id) } : {}),
					keepInTouch: keepInTouchById.has(item.id)
						? {
								days: keepInTouchById.get(item.id)!.days,
								group: keepInTouchById.get(item.id)!.group,
								lastContactAt: keepInTouchById.get(item.id)!.lastContactAt?.toISOString() || null,
								dueAt: keepInTouchById.get(item.id)!.dueAt?.toISOString() || null,
								overdue: keepInTouchById.get(item.id)!.overdue,
							}
						: null,
				};
			}),
			total,
			page: pageNumber,
			limit: take,
			scope: canSeeAll ? 'all' : 'assigned',
			archivedCount: archivedStats.count,
			archivedUnreadCount: archivedStats.unreadCount,
			...(inboxStats ? { inboxUnreadCount: inboxStats.unreadCount } : {}),
			// Badge on the keep-in-touch tab: people you are due to message.
			keepInTouchCount: keepInTouch.length,
			keepInTouchDueCount: keepInTouch.filter((item) => item.overdue).length,
			...(since ? { updatedSince: since.toISOString() } : {}),
		};
		if (pageNumber === 1 && (!inboxKind || inboxKind === 'chat')) {
			void this.contactPresence.subscribeRecentDirectChats(accountId).catch(() => undefined);
			const needsAvatar = result.items.some((item) => {
				const url = String(item?.contact?.avatarUrl || item?.group?.avatarUrl || '').trim();
				return !url || isExpiringWhatsAppCdnUrl(url);
			});
			if (needsAvatar) {
				this.scheduleAvatarHydration(accountId, 1_200);
			}
		}
		return result;
	}

	async setConversationFavorite(user: User, conversationId: string, isFavorite: boolean) {
		await this.assertConversationVisible(user, conversationId);
		await this.saveConversationPreference(user.id, conversationId, {
			isFavorite: Boolean(isFavorite),
		});
		return { ok: true, conversationId, isFavorite: Boolean(isFavorite) };
	}

	async setConversationPinned(user: User, conversationId: string, isPinned: boolean) {
		await this.assertConversationVisible(user, conversationId);
		const pinned = Boolean(isPinned);
		const pinnedAt = pinned ? new Date() : null;
		await this.saveConversationPreference(user.id, conversationId, {
			isPinned: pinned,
			pinnedAt,
		});
		return {
			ok: true,
			conversationId,
			isPinned: pinned,
			pinnedAt: pinnedAt ? pinnedAt.toISOString() : null,
		};
	}

	async setConversationMuted(
		user: User,
		conversationId: string,
		isMuted: boolean,
		mutedUntil?: Date | string | null,
	) {
		const { conversation, accountAccess } = await this.assertConversationVisible(user, conversationId);
		const parsed = isMuted && mutedUntil ? new Date(mutedUntil) : null;
		const until = parsed && Number.isFinite(parsed.getTime()) ? parsed : null;
		await this.saveConversationPreference(user.id, conversationId, {
			isMuted: Boolean(isMuted),
			mutedUntil: Boolean(isMuted) ? until : null,
		});
		// The app's mute only silences this app. Mirror it on WhatsApp so the phone stops ringing too.
		const syncedToWhatsApp = accountAccess?.canUse
			? await this.syncChatMuteToWhatsApp(conversation, Boolean(isMuted), until)
			: false;
		return {
			ok: true,
			conversationId,
			isMuted: Boolean(isMuted),
			mutedUntil: Boolean(isMuted) ? until : null,
			syncedToWhatsApp,
		};
	}

	/** Best effort: the in-app mute is already saved even if WhatsApp is offline. */
	private async syncChatMuteToWhatsApp(
		conversation: WhatsAppConversation | null | undefined,
		muted: boolean,
		until: Date | null,
	): Promise<boolean> {
		const chatId = String(conversation?.providerChatId || '').trim();
		if (!conversation?.accountId || !chatId) return false;
		const provider = this.providers.getProvider(conversation.accountId);
		if (typeof provider?.setChatMuted !== 'function' || provider.getState?.() !== 'connected') return false;
		try {
			await provider.setChatMuted(chatId, muted, until);
			return true;
		} catch (error) {
			this.logger.warn(
				`WhatsApp mute sync failed for conversation ${conversation.id}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
			return false;
		}
	}

	/** Whether this user gets notifications for the chat: same rules as the push filter. */
	async getConversationNotifyState(user: User, conversationId: string) {
		const { conversation } = await this.assertConversationVisible(user, conversationId);
		const unmuted = await this.filterUnmutedNotificationRecipients([user.id], conversation);
		const enabled = await this.access.filterNotificationEnabledRecipients(conversation.accountId, [user.id]);
		return {
			conversationId,
			isMuted: unmuted.length === 0,
			notificationsEnabled: enabled.length > 0,
		};
	}

	/**
	 * Post an Email Memo summary into the CRM WhatsApp inbox as a pinned "AI" chat.
	 * Does not touch the linked phone / Baileys send path.
	 */
	async postEmailMemoSiteMessage(input: {
		accountId: string;
		userId: string;
		text: string;
		providerMessageId: string;
		title?: string;
	}) {
		const chatId = 'email-memo-ai@so7ba.internal';
		const title = String(input.title || 'AI Memo Emails').trim() || 'AI Memo Emails';
		const text = String(input.text || '').trim();
		if (!text) throw new BadRequestException('Email memo text is required');
		const saved = await this.persistMessage(
			input.accountId,
			{
				providerMessageId: String(input.providerMessageId),
				chatId,
				fromMe: false,
				type: 'text',
				text,
				timestamp: new Date(),
				timestampReliable: true,
				contactName: title,
				senderWaId: chatId,
				raw: { __emailMemoAi: true, source: 'email-memo' },
			},
			null,
			false,
			{ emitEvents: true },
		);
		const conversationId = saved.conversationId;
		await this.conversationRepo.update(conversationId, {
			lastMessageAt: saved.providerTimestamp || new Date(),
		});
		await this.saveConversationPreference(input.userId, conversationId, {
			isPinned: true,
			isArchived: false,
		});
		return {
			conversationId,
			messageId: saved.id,
			providerMessageId: saved.providerMessageId,
			accountId: input.accountId,
		};
	}

	async setConversationArchived(user: User, conversationId: string, isArchived: boolean) {
		await this.assertConversationVisible(user, conversationId);
		await this.saveConversationPreference(user.id, conversationId, {
			isArchived: Boolean(isArchived),
			...(isArchived ? { isPinned: false } : {}),
		});
		return { ok: true, conversationId, isArchived: Boolean(isArchived) };
	}

	/**
	 * Soft-delete a chat from the CRM inbox. The row stays so a later inbound
	 * message (or open-by-chatId) can restore it without breaking the unique
	 * (account_id, provider_chat_id) constraint.
	 */
	async deleteConversation(user: User, conversationId: string) {
		const { conversation, accountAccess } = await this.assertConversationVisible(
			user,
			conversationId,
		);
		if (!accountAccess.canUse && !accountAccess.canManage) {
			throw new ForbiddenException('WhatsApp delete access denied');
		}
		const chatId = String(conversation.providerChatId || '').toLowerCase();
		if (chatId === 'email-memo-ai@so7ba.internal') {
			throw new BadRequestException('This system chat cannot be deleted');
		}
		this.forgetConversation(conversation.accountId, conversation.providerChatId);
		await this.conversationRepo.softDelete(conversation.id);
		try {
			const provider = this.providers.getProvider(conversation.accountId);
			if (typeof (provider as any)?.deleteChat === 'function') {
				await (provider as any).deleteChat(conversation.providerChatId);
			}
		} catch (error) {
			this.logger.warn(
				`Provider deleteChat failed for ${conversationId}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
		const payload = { conversationId, deleted: true };
		this.gateway.emitAccountEvent(conversation.accountId, 'conversation_deleted', payload);
		this.gateway.emitConversationEvent(
			conversationId,
			'conversation_deleted',
			payload,
			conversation.accountId,
			this.conversationEventScope(conversation),
		);
		return { ok: true, conversationId };
	}

	/**
	 * A deleted chat stays deleted until something newer than the deletion happens in it (a new
	 * message, like WhatsApp) or the user opens it on purpose. It used to come back on anything:
	 * the phone's chat list (we do not delete it on the phone), old history, read receipts, so a
	 * deleted chat reappeared at the next sync.
	 */
	private async restoreConversationIfDeleted(
		conversation: WhatsAppConversation,
		options: { activityAt?: Date | number | null; force?: boolean } = {},
	) {
		if (!conversation?.id || !conversation.deleted_at) return conversation;
		const deletedAtMs = new Date(conversation.deleted_at).getTime();
		const activityMs = options.activityAt ? new Date(options.activityAt).getTime() : 0;
		if (!options.force && !(Number.isFinite(activityMs) && activityMs > deletedAtMs)) return conversation;
		await this.conversationRepo.restore(conversation.id);
		conversation.deleted_at = null;
		return conversation;
	}

	/**
	 * A preference row is keyed by `conversation_id`, but survives a conversation being
	 * recreated through `(account_id, provider_chat_id)` until it is rebound. Two joins
	 * (each backed by a unique index) replace an `OR` join the planner cannot index;
	 * the conversation-keyed row wins, the chat-keyed row is only a fallback.
	 */
	private joinConversationPreferences(
		query: SelectQueryBuilder<WhatsAppConversation>,
		userId: string,
	) {
		return query
			.leftJoinAndMapOne(
				'conversation.preferenceByConversation',
				WhatsAppConversationPreference,
				'conversationPreference',
				`"conversationPreference"."conversation_id" = "conversation"."id"
				AND "conversationPreference"."user_id" = :preferenceUserId
				AND "conversationPreference"."deleted_at" IS NULL`,
				{ preferenceUserId: userId },
			)
			.leftJoinAndMapOne(
				'conversation.preferenceByChat',
				WhatsAppConversationPreference,
				'chatPreference',
				`"conversationPreference"."id" IS NULL
				AND "chatPreference"."account_id" = "conversation"."account_id"
				AND "chatPreference"."provider_chat_id" = "conversation"."provider_chat_id"
				AND "chatPreference"."user_id" = :preferenceUserId
				AND "chatPreference"."deleted_at" IS NULL`,
				{ preferenceUserId: userId },
			);
	}

	/** One index-backed `LIMIT 1` per conversation instead of sorting every message of the page. */
	/** Mention names for chat-list previews whose last message mentions someone by number. */
	private async labelPreviewMentions(
		conversations: WhatsAppConversation[],
		lastMessages: Map<string, ConversationPreviewMessage>,
	) {
		const withMentions = conversations
			.filter((conversation) => /@\d{8,32}\b/.test(String(lastMessages.get(conversation.id)?.text || '')))
			.slice(0, 60);
		await Promise.all(
			withMentions.map((conversation) =>
				this.decorateMessageMentions(conversation, [lastMessages.get(conversation.id) as any]).catch(
					() => undefined,
				),
			),
		);
	}

	private async findLastPreviewMessages(conversationIds: string[]) {
		const byConversationId = new Map<string, ConversationPreviewMessage>();
		if (!conversationIds.length) return byConversationId;
		const rows: Array<ConversationPreviewMessage & { conversationId: string }> =
			await this.messageRepo.query(
				`SELECT lm.* FROM unnest($1::uuid[]) AS c(id)
				CROSS JOIN LATERAL (
					SELECT
						m.conversation_id AS "conversationId",
						m.id,
						m.provider_message_id AS "providerMessageId",
						m.text,
						m.type,
						m.direction,
						m.status,
						m.deleted_mode AS "deletedMode",
						m.provider_timestamp AS "providerTimestamp"
					FROM whatsapp_messages m
					WHERE m.conversation_id = c.id
						AND m.deleted_at IS NULL
						AND (NULLIF(BTRIM(m.text), '') IS NOT NULL OR LOWER(m.type) = ANY($2) OR m.deleted_mode = 'everyone')
					ORDER BY m.provider_timestamp DESC, m.created_at DESC
					LIMIT 1
				) lm`,
				[conversationIds, CONVERSATION_PREVIEW_MEDIA_TYPES],
			);
		const messageIds = rows.map((row) => row.id).filter(Boolean);
		const reactionsByMessageId = new Map<
			string,
			NonNullable<ConversationPreviewMessage['reactions']>
		>();
		if (messageIds.length) {
			const reactionRows: Array<{
				id: string;
				messageId: string;
				actorKey: string;
				emoji: string;
				reactedAt: Date | null;
			}> = await this.reactionRepo.query(
				`SELECT
					r.id,
					r.message_id AS "messageId",
					r.actor_key AS "actorKey",
					r.emoji,
					r.reacted_at AS "reactedAt"
				FROM whatsapp_message_reactions r
				WHERE r.message_id = ANY($1::uuid[])
					AND r.deleted_at IS NULL
				ORDER BY r.created_at ASC`,
				[messageIds],
			);
			for (const reaction of reactionRows) {
				const list = reactionsByMessageId.get(reaction.messageId) || [];
				list.push({
					id: reaction.id,
					actorKey: reaction.actorKey,
					emoji: reaction.emoji,
					reactedAt: reaction.reactedAt,
				});
				reactionsByMessageId.set(reaction.messageId, list);
			}
		}
		const viewOnceIds = await this.findViewOncePreviewIds(rows);
		for (const { conversationId, ...message } of rows) {
			const viewOnce = viewOnceIds.has(message.id);
			byConversationId.set(conversationId, {
				...message,
				...(viewOnce ? { text: null, isViewOnce: true } : null),
				reactions: reactionsByMessageId.get(message.id) || [],
			});
		}
		return byConversationId;
	}

	/** The jsonb is read only for media previews, by primary key, so the list query stays light. */
	private async findViewOncePreviewIds(rows: Array<Pick<ConversationPreviewMessage, 'id' | 'type'>>) {
		const ids = new Set<string>();
		const mediaIds: string[] = [];
		for (const row of rows) {
			const type = String(row.type || '').toLowerCase();
			if (type === 'view_once') ids.add(row.id);
			else if (row.id && VIEW_ONCE_CAPABLE_TYPES.has(type)) mediaIds.push(row.id);
		}
		if (!mediaIds.length) return ids;
		const flagged: Array<{ id: string }> = await this.messageRepo.query(
			`SELECT m.id FROM whatsapp_messages m
			WHERE m.id = ANY($1::uuid[])
				AND (
					m.raw->>'isViewOnce' = 'true'
					OR m.raw->'message'->'imageMessage'->>'viewOnce' = 'true'
					OR m.raw->'message'->'videoMessage'->>'viewOnce' = 'true'
					OR m.raw->'message'->'audioMessage'->>'viewOnce' = 'true'
					OR m.raw->'message' ?| ARRAY['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension']
				)`,
			[mediaIds],
		);
		for (const row of flagged) ids.add(row.id);
		return ids;
	}

	/**
	 * Newest message per chat whose text contains the search, for chat-list search. Served by the
	 * trigram index on whatsapp_messages.text (3+ characters); shorter searches skip it. Only the
	 * 2000 newest hits are grouped, so a very common word cannot make the search slow.
	 */
	private async findMessageSearchMatches(accountId: string, rawSearch: string) {
		const matches = new Map<string, WhatsAppMessageSearchMatch>();
		const search = String(rawSearch || '').trim();
		if (search.length < 3) return matches;
		const rows: Array<{ conversationId: string; id: string; text: string; providerTimestamp: Date; direction: string }> =
			await this.messageRepo.query(
				`SELECT DISTINCT ON (hit."conversationId") hit.*
				   FROM (
					SELECT m.conversation_id AS "conversationId", m.id, m.text,
					       m.provider_timestamp AS "providerTimestamp", m.direction
					  FROM whatsapp_messages m
					 WHERE m.account_id = $1
					   AND m.deleted_at IS NULL
					   AND COALESCE(m.deleted_mode, 'none') = 'none'
					   AND m.text ILIKE $2
					 ORDER BY m.provider_timestamp DESC
					 LIMIT 2000
				   ) hit
				  ORDER BY hit."conversationId", hit."providerTimestamp" DESC
				  LIMIT 300`,
				[accountId, `%${escapeLike(search)}%`],
			);
		for (const row of rows) {
			matches.set(row.conversationId, {
				messageId: row.id,
				text: String(row.text || '').slice(0, 240),
				providerTimestamp: new Date(row.providerTimestamp).toISOString(),
				direction: row.direction,
			});
		}
		return matches;
	}

	/** Count and unread sum of the archived chats, or with `archived = false` of the inbox. */
	private async countArchivedConversations(
		userId: string,
		accountId: string,
		inboxKind: string,
		canSeeAll = true,
		archived = true,
	) {
		const query = this.conversationRepo
			.createQueryBuilder('conversation')
			.where('conversation.accountId = :accountId', { accountId })
			.andWhere('conversation.deleted_at IS NULL')
			.andWhere('LOWER(conversation.providerChatId) NOT LIKE :broadcast', {
				broadcast: '%@broadcast%',
			})
			.andWhere('LOWER(conversation.providerChatId) NOT LIKE :status', {
				status: '%status@%',
			});
		this.joinConversationPreferences(query, userId);
		query.andWhere(`COALESCE(${PREFERENCE_COALESCE('is_archived')}, false) = ${archived ? 'true' : 'false'}`);
		if (inboxKind === 'channel') {
			query.andWhere('LOWER(conversation.providerChatId) LIKE :newsletter', {
				newsletter: '%@newsletter',
			});
		} else if (inboxKind === 'chat') {
			query.andWhere('LOWER(conversation.providerChatId) NOT LIKE :newsletter', {
				newsletter: '%@newsletter',
			});
		}
		if (!canSeeAll) {
			query.andWhere('conversation.assignedUserId = :archivedAssignee', { archivedAssignee: userId });
		}
		const unreadExpr = canSeeAll ? 'GREATEST(conversation.unreadCount, 0)' : assigneeUnreadSql();
		const raw = await query
			.select('COUNT(DISTINCT conversation.id)', 'count')
			.addSelect(`COALESCE(SUM(${unreadExpr}), 0)`, 'unread')
			.setParameter('assigneeUnreadUserId', userId)
			.getRawOne<{ count?: string | number; unread?: string | number }>();
		return {
			count: Math.max(0, Number(raw?.count) || 0),
			unreadCount: Math.max(0, Number(raw?.unread) || 0),
		};
	}

	private async saveConversationPreference(
		userId: string,
		conversationId: string,
		patch: {
			isPinned?: boolean;
			pinnedAt?: Date | null;
			isFavorite?: boolean;
			isArchived?: boolean;
			isMuted?: boolean;
			mutedUntil?: Date | null;
			keepInTouchDays?: number | null;
			keepInTouchGroup?: string | null;
		},
	) {
		const conversation = await this.conversationRepo.findOneByOrFail({ id: conversationId });
		const row = (await this.findConversationPreference(userId, conversation)) ||
			this.preferenceRepo.create({
				userId,
				isPinned: false,
				pinnedAt: null,
				isFavorite: false,
				isArchived: false,
				isMuted: false,
				mutedUntil: null,
			});
		row.deleted_at = null;
		row.userId = userId;
		row.conversationId = conversation.id;
		row.accountId = conversation.accountId;
		row.providerChatId = conversation.providerChatId;
		if (patch.isPinned != null) {
			row.isPinned = patch.isPinned;
			if (patch.pinnedAt !== undefined) {
				row.pinnedAt = patch.pinnedAt;
			} else if (patch.isPinned) {
				row.pinnedAt = row.pinnedAt || new Date();
			} else {
				row.pinnedAt = null;
			}
		} else if (patch.pinnedAt !== undefined) {
			row.pinnedAt = patch.pinnedAt;
		}
		if (patch.isFavorite != null) row.isFavorite = patch.isFavorite;
		if (patch.isArchived != null) row.isArchived = patch.isArchived;
		if (patch.isMuted != null) row.isMuted = patch.isMuted;
		if (patch.mutedUntil !== undefined) row.mutedUntil = patch.mutedUntil;
		if (patch.keepInTouchDays !== undefined) row.keepInTouchDays = patch.keepInTouchDays;
		if (patch.keepInTouchGroup !== undefined) row.keepInTouchGroup = patch.keepInTouchGroup;
		await this.preferenceRepo.save(row);
	}

	/**
	 * "Keep in touch" status of every chat this user tracks on the account, most overdue first.
	 * Last contact = the last message this account sent in the chat (a reply counts; their
	 * messages alone do not). A chat never written to is due at once.
	 */
	private async keepInTouchStatus(user: User, accountId: string, canSeeAll: boolean) {
		const rows: Array<{ conversation_id: string; days: number; grp: string | null; last_contact_at: Date | null }> =
			await this.conversationRepo.query(
				`SELECT DISTINCT ON (c.id) c.id AS conversation_id, p.keep_in_touch_days AS days,
					p.keep_in_touch_group AS grp,
					(SELECT m.provider_timestamp FROM whatsapp_messages m
						WHERE m.conversation_id = c.id AND m.direction = 'outbound'
						ORDER BY m.provider_timestamp DESC LIMIT 1) AS last_contact_at
				FROM whatsapp_conversation_preferences p
				JOIN whatsapp_conversations c
					ON c.deleted_at IS NULL
					AND (c.id = p.conversation_id
						OR (p.conversation_id IS NULL AND c.account_id = p.account_id AND c.provider_chat_id = p.provider_chat_id))
				WHERE p.user_id = $1 AND p.account_id = $2 AND p.deleted_at IS NULL
					AND ((p.keep_in_touch_days IS NOT NULL AND p.keep_in_touch_days > 0) OR p.keep_in_touch_group IS NOT NULL)
					${canSeeAll ? '' : 'AND c.assigned_user_id = $1'}
				ORDER BY c.id, p.updated_at DESC`,
				[user.id, accountId],
			);
		const now = Date.now();
		const items = rows.map((row) => {
			const days = Number(row.days) || 0;
			const lastContactAt = row.last_contact_at ? new Date(row.last_contact_at) : null;
			// In a group with no reminder (days 0): listed, never due.
			const dueAt = days > 0 && lastContactAt ? lastContactAt.getTime() + days * 86_400_000 : 0;
			return {
				conversationId: row.conversation_id,
				days,
				group: KEEP_IN_TOUCH_GROUPS.includes(String(row.grp) as any) ? String(row.grp) : null,
				lastContactAt,
				dueAt: dueAt ? new Date(dueAt) : null,
				overdue: days > 0 && (!dueAt || dueAt <= now),
			};
		});
		// Due first (most overdue on top), then upcoming, then people with no reminder.
		const order = (item: (typeof items)[number]) =>
			item.days > 0 ? item.dueAt?.getTime() || 0 : Number.MAX_SAFE_INTEGER;
		items.sort((a, b) => order(a) - order(b));
		return items;
	}

	async setConversationKeepInTouch(
		user: User,
		conversationId: string,
		rawDays: number | null,
		rawGroup?: string | null,
	) {
		await this.assertConversationVisible(user, conversationId);
		const days = Number(rawDays) > 0 ? Math.min(Math.round(Number(rawDays)), 365) : null;
		// Group: left out = unchanged; anything not one of the four clears it.
		const group =
			rawGroup === undefined
				? undefined
				: KEEP_IN_TOUCH_GROUPS.includes(String(rawGroup) as any)
					? String(rawGroup)
					: null;
		await this.saveConversationPreference(user.id, conversationId, {
			keepInTouchDays: days,
			...(group !== undefined ? { keepInTouchGroup: group } : {}),
		});
		return { ok: true, conversationId, keepInTouchDays: days, keepInTouchGroup: group ?? null };
	}

	private async findConversationPreference(
		userId: string,
		conversation: WhatsAppConversation,
	) {
		const byConversation = await this.preferenceRepo.findOne({
			where: { userId, conversationId: conversation.id },
			withDeleted: true,
		});
		if (byConversation) return byConversation;
		if (!conversation.accountId || !conversation.providerChatId) return null;
		return this.preferenceRepo.findOne({
			where: {
				userId,
				accountId: conversation.accountId,
				providerChatId: conversation.providerChatId,
			},
			withDeleted: true,
		});
	}

	private async rebindConversationPreferences(conversation: WhatsAppConversation) {
		if (!conversation?.id || !conversation.accountId || !conversation.providerChatId) return;
		await this.preferenceRepo
			.createQueryBuilder()
			.update()
			.set({ conversationId: conversation.id })
			.where('account_id = :accountId', { accountId: conversation.accountId })
			.andWhere('provider_chat_id = :providerChatId', {
				providerChatId: conversation.providerChatId,
			})
			.andWhere('(conversation_id IS NULL OR conversation_id != :conversationId)', {
				conversationId: conversation.id,
			})
			.execute()
			.catch(() => undefined);
	}

	private async mergeConversationPreferences(
		keeper: WhatsAppConversation,
		duplicate: WhatsAppConversation,
	) {
		const rows = await this.preferenceRepo.find({
			where: { conversationId: duplicate.id },
			withDeleted: true,
		});
		for (const row of rows) {
			const existing = await this.findConversationPreference(row.userId, keeper);
			if (existing && existing.id !== row.id) {
				existing.deleted_at = null;
				existing.conversationId = keeper.id;
				existing.accountId = keeper.accountId;
				existing.providerChatId = keeper.providerChatId;
				existing.isPinned = Boolean(existing.isPinned || row.isPinned);
				existing.isFavorite = Boolean(existing.isFavorite || row.isFavorite);
				existing.isArchived = Boolean(existing.isArchived || row.isArchived);
				existing.isMuted = Boolean(existing.isMuted || row.isMuted);
				await this.preferenceRepo.save(existing);
				await this.preferenceRepo.delete(row.id);
				continue;
			}
			row.deleted_at = null;
			row.conversationId = keeper.id;
			row.accountId = keeper.accountId;
			row.providerChatId = keeper.providerChatId;
			await this.preferenceRepo.save(row);
		}
	}

	async assertConversationVisible(user: User, conversationId: string) {
		return this.access.assertConversationVisible(user, conversationId);
	}

	private async subscribeConversationPresence(conversation: WhatsAppConversation) {
		const provider = this.providers.getProvider(conversation.accountId);
		if (!provider?.subscribePresence || !conversation.providerChatId) return;
		let phoneHint = conversation.contact?.phoneNumber || null;
		const chatId = String(conversation.providerChatId || '').trim();
		if (
			!phoneHint &&
			(chatId.endsWith('@lid') || chatId.endsWith('@hosted.lid')) &&
			typeof provider.resolveContactIdentity === 'function'
		) {
			const identity = await provider.resolveContactIdentity(chatId).catch(() => null);
			phoneHint = identity?.phoneNumber || null;
		}
		const ids = expandPresenceSubscribeIds(chatId, phoneHint);
		this.logger.log(
			`[WHATSAPP PRESENCE] Open-chat subscribe session=${conversation.accountId} conv=${conversation.id} jids=${ids.join(',')}`,
		);
		await provider.subscribePresence(ids);
	}

	async sendConversationPresence(
		user: User,
		conversationId: string,
		state: 'composing' | 'recording' | 'paused' | 'available' = 'composing',
	) {
		const { conversation, accountAccess } = await this.assertConversationVisible(
			user,
			conversationId,
		);
		if (!accountAccess.canUse) return { ok: false };
		const provider = this.providers.getProvider(conversation.accountId);
		if (!provider?.sendPresenceUpdate || !conversation.providerChatId) {
			return { ok: false };
		}
		if (
			(state === 'composing' || state === 'recording') &&
			getWhatsAppPrivacySettings(accountAccess.account).hideTypingIndicator
		) {
			return { ok: true, suppressed: true };
		}
		await provider.sendPresenceUpdate(conversation.providerChatId, state);
		return { ok: true };
	}

	private avatarFetchChatId(conversation: WhatsAppConversation): string {
		const raw = String(
			conversation.providerChatId || conversation.contact?.waId || conversation.group?.waId || '',
		).trim();
		const phoneRaw = String(conversation.contact?.phoneNumber || '').replace(/\D/g, '');
		const phone =
			phoneRaw && !isLidDigitsStoredAsPhone(raw || conversation.contact?.waId || '', phoneRaw)
				? phoneRaw
				: '';
		if (
			phone &&
			(!raw ||
				raw.endsWith('@lid') ||
				raw.endsWith('@hosted.lid') ||
				raw.endsWith('@c.us') ||
				raw.endsWith('@s.whatsapp.net'))
		) {
			return `${phone}@s.whatsapp.net`;
		}
		return raw;
	}

	private scheduleAvatarHydration(accountId: string, delayMs = 4_000) {
		const prev = this.avatarHydrateTimers.get(accountId);
		if (prev) clearTimeout(prev);
		const timer = setTimeout(() => {
			this.avatarHydrateTimers.delete(accountId);
			void this.hydrateMissingAvatars(accountId).catch((error) =>
				this.logger.debug(
					`Avatar hydration failed for ${accountId}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				),
			);
		}, delayMs);
		this.avatarHydrateTimers.set(accountId, timer);
	}

	private async hydrateMissingAvatars(accountId: string) {
		if (this.avatarHydrateInFlight.has(accountId)) return;
		const provider = this.providers.getProvider(accountId);
		if (!provider || provider.getState() !== 'connected') return;
		if (typeof provider.getProfilePictureUrl !== 'function') return;
		this.avatarHydrateInFlight.add(accountId);
		try {
			// Include CDN-backed avatars: WhatsApp pps/mmg signatures expire and become 403.
			const rows = await this.conversationRepo
				.createQueryBuilder('conversation')
				.leftJoinAndSelect('conversation.contact', 'contact')
				.leftJoinAndSelect('conversation.group', 'group')
				.where('conversation.accountId = :accountId', { accountId })
				.andWhere(
					`(
						(contact.id IS NOT NULL AND (
							contact.avatarUrl IS NULL OR contact.avatarUrl = ''
							OR contact.avatarUrl LIKE :pps OR contact.avatarUrl LIKE :mmg OR contact.avatarUrl LIKE :fna
						))
						OR (group.id IS NOT NULL AND (
							group.avatarUrl IS NULL OR group.avatarUrl = ''
							OR group.avatarUrl LIKE :pps OR group.avatarUrl LIKE :mmg OR group.avatarUrl LIKE :fna
						))
					)`,
					{
						pps: '%pps.whatsapp.net%',
						mmg: '%mmg.whatsapp.net%',
						fna: '%media.fna.whatsapp.net%',
					},
				)
				.orderBy('conversation.lastMessageAt', 'DESC', 'NULLS LAST')
				.take(160)
				.getMany();
			let attempted = 0;
			let refreshed = 0;
			const maxPerRun = 60;
			for (const conversation of rows) {
				if (attempted >= maxPerRun) break;
				const existing = conversation.contact?.avatarUrl || conversation.group?.avatarUrl;
				const force = isExpiringWhatsAppCdnUrl(existing);
				const before = existing || null;
				attempted += 1;
				await this.hydrateConversationAvatar(conversation, { force });
				const after = conversation.contact?.avatarUrl || conversation.group?.avatarUrl || null;
				if (after && after !== before) refreshed += 1;
				if (attempted % 4 === 0) {
					await new Promise((resolve) => setTimeout(resolve, 280));
				}
			}
			if (rows.length > attempted) {
				this.scheduleAvatarHydration(accountId, refreshed > 0 ? 8_000 : 18_000);
			}
		} finally {
			this.avatarHydrateInFlight.delete(accountId);
		}
	}

	private async copyAvatarFromPhoneTwin(conversation: WhatsAppConversation): Promise<string | null> {
		if (!conversation.contact) return null;
		const waId = String(conversation.contact.waId || '');
		const phone = String(conversation.contact.phoneNumber || '').replace(/\D/g, '');
		const digits =
			phone && !isLidDigitsStoredAsPhone(waId, phone) ? phone : phoneFromWaId(waId);
		if (!digits) return null;
		const twin = await this.contactRepo
			.createQueryBuilder('c')
			.where('c.account_id = :accountId', { accountId: conversation.accountId })
			.andWhere('c.id <> :id', { id: conversation.contact.id })
			.andWhere('c.avatar_url IS NOT NULL')
			.andWhere(`TRIM(c.avatar_url) <> ''`)
			.andWhere(
				`(c.wa_id IN (:...ids) OR regexp_replace(coalesce(c.phone_number, ''), '\\D', '', 'g') = :digits)`,
				{
					ids: [`${digits}@c.us`, `${digits}@s.whatsapp.net`],
					digits,
				},
			)
			.orderBy('c.updated_at', 'DESC')
			.getOne();
		const url = String(twin?.avatarUrl || '').trim();
		return url || null;
	}

	private async hydrateConversationAvatar(
		conversation: WhatsAppConversation,
		options?: { force?: boolean; quality?: 'preview' | 'full' },
	) {
		const force = Boolean(options?.force);
		const quality = options?.quality === 'full' ? 'full' : 'preview';
		const existing = conversation.contact?.avatarUrl || conversation.group?.avatarUrl || null;
		if (existing && !force && quality !== 'full' && !isExpiringWhatsAppCdnUrl(existing)) return;

		// Prefer a twin contact that already has a fresh-looking URL (same phone / @c.us).
		if (!force || !existing) {
			const twinUrl = await this.copyAvatarFromPhoneTwin(conversation).catch(() => null);
			if (twinUrl && twinUrl !== existing && !isExpiringWhatsAppCdnUrl(twinUrl)) {
				if (conversation.contact) {
					await this.contactRepo.update(conversation.contact.id, { avatarUrl: twinUrl });
					conversation.contact.avatarUrl = twinUrl;
				}
				this.gateway.emitAccountEvent(conversation.accountId, 'conversation_updated', {
					reason: 'avatar_hydrated',
					conversationId: conversation.id,
					avatarUrl: twinUrl,
				});
				return;
			}
		}

		const provider = this.providers.getProvider(conversation.accountId);
		if (!provider || provider.getState() !== 'connected') return;
		if (typeof provider.getProfilePictureUrl !== 'function') return;

		// Resolve real PN for @lid before asking WhatsApp for the picture.
		if (conversation.contact) {
			const waId = String(conversation.contact.waId || conversation.providerChatId || '');
			const storedPhone = String(conversation.contact.phoneNumber || '').replace(/\D/g, '');
			const needsPn =
				waId.endsWith('@lid') ||
				waId.endsWith('@hosted.lid') ||
				isLidDigitsStoredAsPhone(waId, storedPhone);
			if (needsPn && typeof provider.resolveContactIdentity === 'function') {
				const identity = await provider.resolveContactIdentity(waId).catch(() => null);
				const resolved = String(identity?.phoneNumber || '').replace(/\D/g, '');
				if (resolved && resolved !== storedPhone) {
					await this.contactRepo.update(conversation.contact.id, {
						phoneNumber: resolved,
					});
					conversation.contact.phoneNumber = resolved;
				} else if (resolved && isLidDigitsStoredAsPhone(waId, storedPhone)) {
					await this.contactRepo.update(conversation.contact.id, {
						phoneNumber: resolved,
					});
					conversation.contact.phoneNumber = resolved;
				}
			}
		}

		const chatId = this.avatarFetchChatId(conversation);
		if (!chatId) return;
		const url = await provider
			.getProfilePictureUrl(chatId, {
				force: force || quality === 'full' || isExpiringWhatsAppCdnUrl(existing),
				quality,
			})
			.catch(() => null);
		if (!url) return;
		if (url === existing && !force && quality !== 'full') return;
		if (conversation.contact) {
			await this.contactRepo.update(conversation.contact.id, { avatarUrl: url });
			conversation.contact.avatarUrl = url;
		} else if (conversation.group) {
			await this.groupRepo.update(conversation.group.id, { avatarUrl: url });
			conversation.group.avatarUrl = url;
		}
		this.gateway.emitAccountEvent(conversation.accountId, 'conversation_updated', {
			reason: 'avatar_hydrated',
			conversationId: conversation.id,
			avatarUrl: url,
		});
	}

	async refreshConversationAvatar(
		user: User,
		conversationId: string,
		options?: { quality?: 'preview' | 'full' },
	) {
		const { conversation } = await this.assertConversationVisible(user, conversationId);
		const quality = options?.quality === 'full' ? 'full' : 'preview';
		await this.hydrateConversationAvatar(conversation, {
			force: true,
			quality,
		});
		const avatarUrl =
			conversation.contact?.avatarUrl || conversation.group?.avatarUrl || null;
		return {
			ok: true,
			conversationId: conversation.id,
			avatarUrl,
			quality,
		};
	}

	async listMessages(
		user: User,
		conversationId: string,
		before?: string,
		limit = 30,
		options: {
			allowLivePull?: boolean;
			starredOnly?: boolean;
			pinnedOnly?: boolean;
			search?: string;
		} = {},
	) {
		const starredOnly = Boolean(options.starredOnly);
		const pinnedOnly = Boolean(options.pinnedOnly);
		const search = String(options.search || '').trim();
		const allowLivePull =
			options.allowLivePull === true && !starredOnly && !pinnedOnly && !search;
		const { conversation, accountAccess } = await this.assertConversationVisible(
			user,
			conversationId,
		);
		// Presence and avatar belong to opening the chat, not to every "load older" page.
		if (!before && !starredOnly && !pinnedOnly && !search) {
			void this.subscribeConversationPresence(conversation).catch(() => undefined);
			void this.hydrateConversationAvatar(conversation, {
				force: isExpiringWhatsAppCdnUrl(
					conversation.contact?.avatarUrl || conversation.group?.avatarUrl,
				),
			}).catch(() => undefined);
		}
		const take = Math.min(Math.max(Number(limit) || 100, 1), search ? 200 : 200);
		const loadLocal = async (cursorId?: string) => {
			// Two steps on purpose. `.take()` on a query that joins one-to-many relations
			// makes TypeORM wrap everything in a DISTINCT subquery that joins *every*
			// message of the chat with its attachments/reactions before the LIMIT, so long
			// chats opened slowly. The page of ids comes straight off the
			// (conversation_id, provider_timestamp) index; relations load for those ids only.
			const query = this.messageRepo
				.createQueryBuilder('message')
				.select('message.id', 'id')
				.where('message.conversationId = :conversationId', { conversationId });
			if (starredOnly) {
				query.andWhere('message.isStarred = true');
			}
			if (pinnedOnly) {
				query.andWhere('message.isPinned = true');
			}
			if (search) {
				query.andWhere('message.text ILIKE :search', { search: `%${search}%` });
			}
			if (cursorId) {
				// ids are UUIDs; a client may still hold a row it made up ("live:<providerId>" from a
				// phone pull, "inbox-preview-…", "pending:…"). Passing those to Postgres failed with
				// "invalid input syntax for type uuid" and "Load older" showed an error.
				const cursorKey = String(cursorId);
				const cursor = isUUID(cursorKey)
					? await this.messageRepo.findOne({ where: { id: cursorKey, conversationId } })
					: cursorKey.startsWith('live:')
						? await this.messageRepo.findOne({
								where: { providerMessageId: cursorKey.slice(5), conversationId },
							})
						: null;
				if (!cursor) return [];
				if (cursor?.providerTimestamp) {
					query.andWhere(
						'(message.providerTimestamp < :timestamp OR (message.providerTimestamp = :timestamp AND message.id < :cursorId))',
						{
							timestamp: cursor.providerTimestamp,
							cursorId: cursor.id,
						},
					);
				}
			}
			const pageIds = (
				await query
					.orderBy('message.providerTimestamp', 'DESC')
					.addOrderBy('message.id', 'DESC')
					.limit(take)
					.getRawMany<{ id: string }>()
			).map((row) => row.id);
			if (!pageIds.length) return [];
			const rows = await this.messageRepo
				.createQueryBuilder('message')
				.leftJoinAndSelect('message.attachments', 'attachments')
				.leftJoinAndSelect('message.reactions', 'reactions')
				.leftJoinAndSelect('message.senderUser', 'senderUser')
				.where('message.id IN (:...pageIds)', { pageIds })
				.orderBy('message.providerTimestamp', 'DESC')
				.addOrderBy('message.id', 'DESC')
				.getMany();
			// Messages saved as "not supported" whose content we kept: read them again with this code.
			for (const message of rows) {
				if (String(message.type || '').toLowerCase() !== 'unsupported') continue;
				const reread = rereadUnsupportedRaw(message.raw);
				if (reread) await this.repairUnsupportedRow(message, reread).catch(() => undefined);
			}
			await this.restoreDeletedContent(conversation, rows).catch((error) =>
				this.logger.warn(`[WA] looking for deleted content failed: ${error?.message || error}`),
			);
			for (const message of rows) {
				const duration = readVoiceDurationFromRaw(message.raw);
				if (!(Number.isFinite(duration) && duration > 0)) continue;
				for (const attachment of message.attachments || []) {
					const type = String(attachment.type || '').toLowerCase();
					if (type !== 'audio' && type !== 'ptt' && type !== 'voice') continue;
					if (/voice-\d/i.test(String(attachment.fileName || ''))) continue;
					const ext = String(attachment.mimeType || '').includes('webm')
						? '.webm'
						: String(attachment.mimeType || '').includes('mpeg')
							? '.mp3'
							: '.ogg';
					attachment.fileName = `voice-${Math.round(duration)}s${ext}`;
				}
			}
			const quotedProviderIds = [
				...new Set(rows.map((item) => item.quotedProviderMessageId).filter(Boolean)),
			] as string[];
			if (quotedProviderIds.length) {
				const quotedMessages = await this.messageRepo.find({
					where: {
						conversationId,
						providerMessageId: In(quotedProviderIds),
					},
				});
				const quotedByProviderId = new Map(
					quotedMessages.map((message) => [message.providerMessageId, message]),
				);
				for (const message of rows) {
					const quoted = message.quotedProviderMessageId
						? quotedByProviderId.get(message.quotedProviderMessageId)
						: null;
					if (!quoted) continue;
					(message as any).replyTo = this.buildReplyToPayload(quoted, (message as any).raw);
				}
			}
			return rows.reverse();
		};

		const local = await loadLocal(before);
		if (!before && !starredOnly && !pinnedOnly && !search && accountAccess.canUse) {
			void this.askPhoneForUnreadable(conversation, local).catch((error) =>
				this.logger.warn(`[WA] asking the phone for unreadable messages failed: ${error?.message || error}`),
			);
		}
		if (
			allowLivePull &&
			local.length &&
			!before &&
			accountAccess.canUse &&
			local.some(
				(message) =>
					(message.attachments || []).some(
						(attachment) =>
							attachment.downloadStatus !== 'downloaded' || !attachment.storagePath,
					) || needsLocationHydration(message),
			)
		) {
			const live = await this.pullLiveMessagesFromLinkedDevice(conversation, take).catch(
				() => [],
			);
			if (live.length) {
				for (const item of live) {
					await this.persistMessage(
						conversation.accountId,
						{ ...item, chatId: conversation.providerChatId },
						null,
						false,
						{ emitEvents: false },
					).catch(() => undefined);
				}
				const refreshed = await loadLocal(before);
				await this.prepareMessagesForApi(conversation, refreshed);
				this.queuePendingAttachmentDownloads(refreshed, conversation.accountId);
				return refreshed;
			}
		}
		// Pagination cursor stays DB-only. First page with empty DB must come from
		// the linked WhatsApp Web session on the phone.
		if (local.length || before || !accountAccess.canUse || !allowLivePull) {
			await this.prepareMessagesForApi(conversation, local);
			// Prefetch media into disk cache (Baileys CDN decrypt) so the next
			// /attachments/:id/content hit is local — closer to WhatsApp Web.
			// Downloads share the in-flight map with on-demand requests (no dup work).
			this.queuePendingAttachmentDownloads(local, conversation.accountId);
			return local;
		}

		const live = await this.pullLiveMessagesFromLinkedDevice(conversation, take);
		if (!live.length) {
			await this.prepareMessagesForApi(conversation, local);
			return local;
		}

		for (const item of live) {
			await this.persistMessage(
				conversation.accountId,
				{ ...item, chatId: conversation.providerChatId },
				null,
				false,
				{ emitEvents: false },
			).catch((error) => {
				this.logger.warn(
					`Could not persist live message ${item.providerMessageId} for ${conversationId}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			});
		}
		await this.conversationRepo.update(conversation.id, {
			lastProviderSyncAt: new Date(),
		});
		const saved = await loadLocal();
		if (saved.length) {
			await this.prepareMessagesForApi(conversation, saved);
			this.queuePendingAttachmentDownloads(saved, conversation.accountId);
			return saved;
		}
		// Persist may fail (unique/db) — still return linked-device messages to the UI.
		const mapped = this.mapLiveMessagesForApi(conversation.id, live);
		await this.prepareMessagesForApi(conversation, mapped as any);
		this.queuePendingAttachmentDownloads(mapped as any, conversation.accountId);
		return mapped;
	}

	private async hydrateLocationsFromProvider(
		conversation: WhatsAppConversation,
		messages: WhatsAppMessage[],
		options: { fetchLive?: boolean } = {},
	) {
		const missing = (messages || []).filter((message) => needsLocationHydration(message));
		if (!missing.length) return;
		const provider = this.providers.getProvider(conversation.accountId);
		if (!provider) return;
		const conversationChatId = String(conversation.providerChatId || '').trim();
		for (const message of missing) {
			try {
				let live =
					typeof provider.findMessage === 'function'
						? provider.findMessage(message.providerMessageId)
						: null;
				let location = live?.location || extractWhatsAppLocation(live);
				if (!location && options.fetchLive && typeof provider.fetchMessage === 'function') {
					const chatId =
						String((message as any)?.raw?.key?.remoteJid || '').trim() ||
						conversationChatId;
					if (chatId && message.providerMessageId) {
						live = await provider.fetchMessage(chatId, message.providerMessageId, {
							allowPhoneRequest: true,
						});
						location = live?.location || extractWhatsAppLocation(live);
					}
				}
				if (!location) continue;
				const nextRaw = mergeLocationIntoRaw((message as any).raw, location);
				await this.messageRepo.update(message.id, { raw: nextRaw } as any).catch(() => undefined);
				(message as any).raw = nextRaw;
				(message as any).location = location;
			} catch (error) {
				this.logger.warn(
					`Could not hydrate WhatsApp location ${message.providerMessageId}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			}
		}
	}

	private async hydrateContactsFromProvider(
		conversation: WhatsAppConversation,
		messages: WhatsAppMessage[],
		options: { fetchLive?: boolean } = {},
	) {
		const hydrated: WhatsAppMessage[] = [];
		const missing = (messages || []).filter(message => needsContactHydration(message));
		if (!missing.length) return hydrated;
		const provider = this.providers.getProvider(conversation.accountId);
		if (!provider) return hydrated;
		const conversationChatId = String(conversation.providerChatId || '').trim();
		for (const message of missing) {
			try {
				let live =
					typeof provider.findMessage === 'function'
						? provider.findMessage(message.providerMessageId)
						: null;
				let enriched = live ? enrichContactMessageNormalized(live) : null;
				let shared = enriched
					? extractSharedContactFromRaw(enriched.raw, enriched.text)
					: null;
				if (
					!shared?.phones?.length &&
					options.fetchLive &&
					typeof provider.fetchMessage === 'function'
				) {
					const chatId =
						String(
							(message as any)?.raw?.from ||
								(message as any)?.raw?.key?.remoteJid ||
								'',
						).trim() || conversationChatId;
					if (chatId && message.providerMessageId) {
						// Runs in the background on every chat open: never wake the phone.
						live = await provider.fetchMessage(chatId, message.providerMessageId, {
							accept: (candidate) => {
								const normalized = candidate ? enrichContactMessageNormalized(candidate) : null;
								return Boolean(
									normalized &&
										extractSharedContactFromRaw(normalized.raw, normalized.text)?.phones?.length,
								);
							},
							allowPhoneRequest: false,
						});
						enriched = live ? enrichContactMessageNormalized(live) : null;
						shared = enriched
							? extractSharedContactFromRaw(enriched.raw, enriched.text)
							: null;
					}
				}
				if (!shared?.phones?.length) continue;
				const nextRaw = mergeContactIntoPersistableRaw(
					(message as any).raw,
					enriched || live || {},
				);
				const updates: Record<string, unknown> = {
					raw: nextRaw,
					type: 'contact',
				};
				const text = String(message.text || '').trim();
				if (!text || looksLikeWhatsAppJid(text)) {
					updates.text = shared.displayName;
				}
				await this.messageRepo.update(message.id, updates as any).catch(() => undefined);
				(message as any).raw = nextRaw;
				message.type = 'contact';
				if (typeof updates.text === 'string') message.text = updates.text;
				hydrated.push(message);
			} catch (error) {
				this.logger.warn(
					`Could not hydrate WhatsApp contact ${message.providerMessageId}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			}
		}
		return hydrated;
	}

	/**
	 * `fetchMessage` is a round trip to WhatsApp per shared-contact card, so it never
	 * blocks a messages response. Cards still missing phones are fetched in the
	 * background (once per TTL, so an unresolvable card is not refetched on every
	 * open) and patched into open chats through `message_updated`.
	 */
	private scheduleLiveContactHydration(
		conversation: WhatsAppConversation,
		messages: WhatsAppMessage[],
	) {
		if (!this.providers.getProvider(conversation.accountId)) return;
		const now = Date.now();
		const pending = (messages || []).filter((message) => {
			if (!message?.id || !needsContactHydration(message)) return false;
			const attemptedAt = this.liveContactFetchAt.get(message.id);
			return !attemptedAt || now - attemptedAt >= LIVE_CONTACT_FETCH_TTL_MS;
		});
		if (!pending.length) return;
		for (const message of pending) {
			this.liveContactFetchAt.delete(message.id);
			this.liveContactFetchAt.set(message.id, now);
		}
		while (this.liveContactFetchAt.size > LIVE_CONTACT_FETCH_MAX) {
			this.liveContactFetchAt.delete(this.liveContactFetchAt.keys().next().value as string);
		}
		// Copies taken before client redaction keep the full `raw` that gets persisted.
		const copies = pending.map((message) => ({ ...message }) as WhatsAppMessage);
		void this.hydrateContactsFromProvider(conversation, copies, { fetchLive: true })
			.then((hydrated) => {
				for (const message of hydrated) {
					const clientMessage = { ...message } as WhatsAppMessage;
					this.attachSharedContacts([clientMessage]);
					prepareMessagesForClient([clientMessage]);
					void this.emitScopedConversationEvent(
						conversation.id,
						'message_updated',
						{
							conversationId: conversation.id,
							messageId: message.id,
							changes: {
								type: clientMessage.type,
								text: clientMessage.text,
								raw: (clientMessage as any).raw,
								sharedContact: (clientMessage as any).sharedContact || null,
							},
						},
						conversation.accountId,
					).catch(() => undefined);
				}
			})
			.catch((error) => {
				this.logger.warn(
					`Background contact hydration failed for ${conversation.id}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			});
	}

	private attachMessageLocations(messages: WhatsAppMessage[]) {
		for (const message of messages || []) {
			const location = extractWhatsAppLocation({
				type: message.type,
				location: (message as any).location,
				raw: (message as any).raw,
			});
			if (location) (message as any).location = location;
		}
	}

	private attachSharedContacts(messages: WhatsAppMessage[]) {
		for (const message of messages || []) {
			const enriched = enrichContactMessageNormalized({
				type: message.type,
				text: message.text,
				raw: (message as any).raw,
			});
			const shared = extractSharedContactFromRaw((enriched as any).raw, message.text);
			if (!shared) continue;
			(message as any).sharedContact = shared;
			if ((enriched as any).raw && typeof (enriched as any).raw === 'object') {
				(message as any).raw = (enriched as any).raw;
			} else if ((message as any).raw && typeof (message as any).raw === 'object') {
				(message as any).raw = { ...(message as any).raw, sharedContact: shared };
			}
			message.type = 'contact';
			const text = String(message.text || '').trim();
			if (!text || looksLikeWhatsAppJid(text)) {
				message.text = shared.displayName;
			}
		}
	}

	private attachMediaPreviews(messages: WhatsAppMessage[]) {
		for (const message of messages || []) {
			const preview = mediaPreviewDataUrlFromRaw((message as any)?.raw);
			if (!preview) continue;
			for (const attachment of message.attachments || []) {
				const type = String(attachment.type || '').toLowerCase();
				if (!['image', 'sticker', 'video'].includes(type)) continue;
				(attachment as any).previewDataUrl = preview;
			}
		}
	}

	private buildReplyToPayload(quoted: WhatsAppMessage, parentRaw?: any) {
		const durationSeconds =
			readVoiceDurationFromRaw((quoted as any)?.raw) ||
			quotedDurationFromRaw(parentRaw) ||
			0;
		const attachments = Array.isArray(quoted.attachments) ? quoted.attachments : [];
		let durationFromAttachment = 0;
		for (const attachment of attachments) {
			const match = String(attachment?.fileName || '').match(/voice-(\d+(?:\.\d+)?)s/i);
			if (match) {
				const num = Number(match[1]);
				if (Number.isFinite(num) && num > 0) {
					durationFromAttachment = Math.round(num);
					break;
				}
			}
		}
		const viewOnce =
			quoted.type === 'view_once' ||
			isWhatsAppViewOnceRaw((quoted as any)?.raw) ||
			quotedIsViewOnce(parentRaw);
		return {
			id: quoted.id,
			providerMessageId: quoted.providerMessageId,
			text: viewOnce ? null : quoted.text,
			type: quoted.type,
			direction: quoted.direction,
			durationSeconds: durationSeconds || durationFromAttachment || null,
			timestamp: quoted.providerTimestamp || (quoted as any).created_at || null,
			senderName:
				String(
					(quoted as any).senderName ||
						(quoted as any).contactName ||
						(quoted as any).raw?.pushName ||
						'',
				).trim() || null,
			previewDataUrl: viewOnce
				? null
				: mediaPreviewDataUrlFromRaw((quoted as any)?.raw) ||
					quotedPreviewFromRaw(parentRaw) ||
					null,
			...(viewOnce ? { isViewOnce: true } : null),
		};
	}

	private attachReplyPreviews(messages: WhatsAppMessage[]) {
		for (const message of messages || []) {
			const raw = (message as any)?.raw;
			const storyQuote = statusQuoteFromContextInfo(baileysContextInfo(raw));
			if (storyQuote) {
				const quotedType = quotedTypeFromRaw(raw);
				(message as any).replyTo = {
					...((message as any).replyTo || {}),
					id: null,
					providerMessageId: storyQuote.statusMessageId,
					isStatus: true,
					statusOwnerWaId: storyQuote.ownerJid,
					text: quotedTextFromRaw(raw),
					type: quotedType || 'text',
					direction: message.direction === WhatsAppMessageDirection.INBOUND ? 'outbound' : 'inbound',
					durationSeconds: null,
					timestamp: null,
					senderName: null,
					previewDataUrl: quotedPreviewFromRaw(raw),
				};
				continue;
			}
			const replyTo = (message as any).replyTo;
			if (replyTo) {
				if (quotedIsViewOnce(raw)) {
					Object.assign(replyTo, { isViewOnce: true, text: null, previewDataUrl: null });
				} else if (!replyTo.previewDataUrl && !replyTo.isViewOnce) {
					replyTo.previewDataUrl = quotedPreviewFromRaw(raw) || null;
				}
				if (!replyTo.durationSeconds) {
					const duration = quotedDurationFromRaw(raw);
					if (duration) replyTo.durationSeconds = duration;
				}
				continue;
			}
			const preview = quotedPreviewFromRaw(raw);
			const type = quotedTypeFromRaw(raw);
			const text = quotedTextFromRaw(raw);
			const durationSeconds = quotedDurationFromRaw(raw);
			if (!preview && !type && !text) continue;
			(message as any).replyTo = {
				id: null,
				providerMessageId: message.quotedProviderMessageId || null,
				text,
				type: type || 'text',
				direction: null,
				durationSeconds,
				timestamp: null,
				senderName: null,
				previewDataUrl: preview,
				...(quotedIsViewOnce(raw) ? { isViewOnce: true } : null),
			};
		}
	}

	private async rememberGroupSender(
		accountId: string,
		conversation: WhatsAppConversation,
		normalized: NormalizedWhatsAppMessage,
	) {
		if (conversation.type !== WhatsAppConversationType.GROUP) return;
		const senderWaId = String(normalized.senderWaId || '').trim();
		if (!senderWaId || normalized.fromMe) return;
		if (senderWaId.endsWith('@g.us') || senderWaId.endsWith('@newsletter')) return;
		const name = String(normalized.contactName || '').trim();
		const strongName = isWeakContactDisplayName(name, senderWaId) ? null : name;
		let contact = await this.contactRepo.findOne({
			where: { accountId, waId: senderWaId },
		});
		if (!contact) {
			try {
				contact = await this.contactRepo.save(
					this.contactRepo.create({
						accountId,
						waId: senderWaId,
						phoneNumber: phoneFromWaId(senderWaId),
						name: strongName,
						avatarUrl: null,
						isBusiness: false,
					}),
				);
			} catch (error: any) {
				if (error?.code !== '23505') throw error;
				contact = await this.contactRepo.findOne({
					where: { accountId, waId: senderWaId },
				});
			}
		} else if (
			strongName &&
			isWeakContactDisplayName(contact.name, contact.waId, contact.phoneNumber)
		) {
			await this.contactRepo.update(contact.id, { name: strongName });
			contact.name = strongName;
		}
		if (conversation.groupId) {
			try {
				await this.participantRepo.upsert(
					{
						groupId: conversation.groupId,
						waId: senderWaId,
						displayName: strongName || contact?.name || null,
						isAdmin: false,
						isSuperAdmin: false,
					},
					['groupId', 'waId'],
				);
			} catch {
				// Participant rows are optional identity cache, not required for chat.
			}
		}
	}

	/**
	 * Who reacted: reactions only store the actor's JID (or 'me'), so the client could
	 * not name anyone. Resolve each actor from saved contacts and group participants —
	 * by JID, by JID without the device suffix, and by phone — and attach a display name,
	 * phone and avatar. Nothing is written; unknown actors simply stay unnamed.
	 */
	private async reactionActorIdentities(
		accountId: string,
		groupId: string | null | undefined,
		actorKeys: string[],
	): Promise<Map<string, { actorName: string | null; actorPhone: string | null; actorAvatarUrl: string | null }>> {
		const result = new Map<
			string,
			{ actorName: string | null; actorPhone: string | null; actorAvatarUrl: string | null }
		>();
		const keys = [...new Set(actorKeys.map((key) => String(key || '').trim()))].filter(
			(key) => key && key !== 'me',
		);
		if (!keys.length) return result;
		const baseOf = (key: string) => {
			const [user, server] = key.split('@');
			const bare = String(user || '').split(':')[0];
			return server ? `${bare}@${server}` : bare;
		};
		const isLid = (key: string) => /@(hosted\.)?lid$/i.test(key);
		const digitsOf = (key: string) => String(key.split('@')[0] || '').split(':')[0].replace(/\D/g, '');
		const candidates = new Set<string>();
		const phones = new Set<string>();
		for (const key of keys) {
			candidates.add(key);
			candidates.add(baseOf(key));
			if (!isLid(key)) {
				const digits = digitsOf(key);
				if (digits) {
					phones.add(digits);
					candidates.add(`${digits}@c.us`);
					candidates.add(`${digits}@s.whatsapp.net`);
				}
			}
		}
		const [contacts, phoneContacts, participants] = await Promise.all([
			this.contactRepo.find({ where: { accountId, waId: In([...candidates]) } }),
			phones.size
				? this.contactRepo.find({ where: { accountId, phoneNumber: In([...phones]) } })
				: Promise.resolve([] as WhatsAppContact[]),
			groupId
				? this.participantRepo.find({ where: { groupId, waId: In([...candidates]) } })
				: Promise.resolve([] as WhatsAppGroupParticipant[]),
		]);
		const contactByWaId = new Map(contacts.map((contact) => [contact.waId, contact]));
		const contactByPhone = new Map(
			phoneContacts.filter((contact) => contact.phoneNumber).map((contact) => [String(contact.phoneNumber), contact]),
		);
		const participantByWaId = new Map(participants.map((participant) => [participant.waId, participant]));
		for (const key of keys) {
			const base = baseOf(key);
			const digits = isLid(key) ? '' : digitsOf(key);
			const contact =
				contactByWaId.get(key) ||
				contactByWaId.get(base) ||
				(digits ? contactByWaId.get(`${digits}@c.us`) || contactByWaId.get(`${digits}@s.whatsapp.net`) : undefined) ||
				(digits ? contactByPhone.get(digits) : undefined);
			const participant = participantByWaId.get(key) || participantByWaId.get(base);
			const phone = String(contact?.phoneNumber || digits || '').replace(/\D/g, '') || null;
			const contactName =
				contact?.name && !isWeakContactDisplayName(contact.name, contact.waId, contact.phoneNumber)
					? contact.name
					: null;
			const participantName =
				participant?.displayName && !isWeakContactDisplayName(participant.displayName, participant.waId)
					? participant.displayName
					: null;
			result.set(key, {
				actorName: contactName || participantName || null,
				actorPhone: phone,
				actorAvatarUrl: contact?.avatarUrl || null,
			});
		}
		return result;
	}

	private async decorateMessageReactions(
		conversation: WhatsAppConversation,
		messages: WhatsAppMessage[],
	) {
		const actorKeys: string[] = [];
		for (const message of messages || []) {
			for (const reaction of ((message as any)?.reactions || []) as WhatsAppMessageReaction[]) {
				if (reaction?.actorKey) actorKeys.push(reaction.actorKey);
			}
		}
		if (!actorKeys.length) return;
		try {
			const identities = await this.reactionActorIdentities(
				conversation.accountId,
				conversation.groupId,
				actorKeys,
			);
			for (const message of messages || []) {
				for (const reaction of ((message as any)?.reactions || []) as any[]) {
					const identity = identities.get(String(reaction?.actorKey || '').trim());
					if (identity) Object.assign(reaction, identity);
				}
			}
		} catch {
			// Names are a convenience; reactions still render without them.
		}
	}

	private readonly groupTyperNames = new Map<string, { name: string; at: number }>();

	/**
	 * Name of the group member in a typing presence. Same sources and order as
	 * decorateGroupMessages (contact, group participant, last pushName), then the phone.
	 */
	private async resolveGroupTyperName(
		conversation: WhatsAppConversation,
		payload: any,
		providerName: string,
	): Promise<string> {
		const participantJid = String(payload?.participantJid || '').trim();
		const phoneDigits = String(payload?.participantPhoneDigits || '').replace(/\D/g, '') || null;
		const aliases = [
			...new Set(
				[
					...(Array.isArray(payload?.participantAliases) ? payload.participantAliases : []),
					...whatsAppParticipantAliases(participantJid, phoneDigits),
				]
					.map((id: unknown) => String(id || '').trim())
					.filter(Boolean),
			),
		];
		const strong = (name: unknown, waId: string, phone?: string | null) => {
			const value = String(name || '').trim();
			return value && !isWeakContactDisplayName(value, waId, phone) ? value : '';
		};
		const fromProvider = strong(providerName, participantJid, phoneDigits);
		if (fromProvider || !aliases.length) return fromProvider || (phoneDigits ? `+${phoneDigits}` : '');

		const cacheKey = `${conversation.id}:${participantJid}`;
		const cached = this.groupTyperNames.get(cacheKey);
		if (cached && Date.now() - cached.at < 10 * 60_000) return cached.name;

		let name = '';
		try {
			const contacts = await this.contactRepo.find({
				where: { accountId: conversation.accountId, waId: In(aliases) },
				select: ['waId', 'name', 'phoneNumber'],
			});
			for (const contact of contacts) {
				name = strong(contact.name, contact.waId, contact.phoneNumber);
				if (name) break;
			}
			if (!name && conversation.groupId) {
				const participants = await this.participantRepo.find({
					where: { groupId: conversation.groupId, waId: In(aliases) },
					select: ['waId', 'displayName'],
				});
				for (const participant of participants) {
					name = strong(participant.displayName, participant.waId);
					if (name) break;
				}
			}
			if (!name) {
				const row = await this.messageRepo
					.createQueryBuilder('m')
					.select(`m.raw->>'pushName'`, 'pushName')
					.addSelect('m.sender_wa_id', 'senderWaId')
					.where('m.conversation_id = :conversationId', { conversationId: conversation.id })
					.andWhere('m.sender_wa_id IN (:...aliases)', { aliases })
					.andWhere(`coalesce(m.raw->>'pushName', '') <> ''`)
					.orderBy('m.provider_timestamp', 'DESC', 'NULLS LAST')
					.limit(1)
					.getRawOne<{ pushName: string | null; senderWaId: string }>();
				name = strong(row?.pushName, row?.senderWaId || participantJid);
			}
		} catch (error) {
			this.logger.debug(
				`[WHATSAPP PRESENCE] group typer name lookup failed conv=${conversation.id}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
		const resolved = name || (phoneDigits ? `+${phoneDigits}` : '');
		if (this.groupTyperNames.size >= 2000) {
			const oldest = this.groupTyperNames.keys().next().value;
			if (oldest) this.groupTyperNames.delete(oldest);
		}
		this.groupTyperNames.set(cacheKey, { name: resolved, at: Date.now() });
		return resolved;
	}

	private async decorateGroupMessages(
		conversation: WhatsAppConversation,
		messages: WhatsAppMessage[],
	) {
		this.attachReplyPreviews(messages);
		if (conversation.type !== WhatsAppConversationType.GROUP || !messages?.length) return;
		const senderIds = [
			...new Set(
				messages.map((item) => String(item.senderWaId || '').trim()).filter(Boolean),
			),
		];
		const names = new Map<string, string>();
		const avatars = new Map<string, string>();
		if (senderIds.length) {
			const contacts = await this.contactRepo.find({
				where: { accountId: conversation.accountId, waId: In(senderIds) },
			});
			for (const contact of contacts) {
				if (
					contact.name &&
					!isWeakContactDisplayName(contact.name, contact.waId, contact.phoneNumber)
				) {
					names.set(contact.waId, contact.name);
				}
				if (contact.avatarUrl) avatars.set(contact.waId, contact.avatarUrl);
			}
			if (conversation.groupId) {
				const participants = await this.participantRepo.find({
					where: { groupId: conversation.groupId, waId: In(senderIds) },
				});
				for (const participant of participants) {
					if (
						participant.displayName &&
						!names.has(participant.waId) &&
						!isWeakContactDisplayName(participant.displayName, participant.waId)
					) {
						names.set(participant.waId, participant.displayName);
					}
				}
			}
		}
		for (const message of messages) {
			const senderWaId = String(message.senderWaId || '').trim();
			const pushName = String((message as any)?.raw?.pushName || '').trim();
			if (
				senderWaId &&
				pushName &&
				!names.has(senderWaId) &&
				!isWeakContactDisplayName(pushName, senderWaId)
			) {
				names.set(senderWaId, pushName);
			}
		}
		for (const message of messages) {
			const senderWaId = String(message.senderWaId || '').trim();
			(message as any).senderName = (senderWaId && names.get(senderWaId)) || null;
			(message as any).senderAvatarUrl = (senderWaId && avatars.get(senderWaId)) || null;
		}
	}

	private collectMentionIds(message: WhatsAppMessage): string[] {
		const ids = new Set<string>();
		const text = String(message?.text || '');
		const mentionPattern = /@(\d{8,32})\b/g;
		let match: RegExpExecArray | null;
		while ((match = mentionPattern.exec(text)) !== null) {
			ids.add(match[1]);
		}
		const raw = (message as any)?.raw;
		const mentionedJid =
			raw?.message?.extendedTextMessage?.contextInfo?.mentionedJid ||
			raw?.message?.imageMessage?.contextInfo?.mentionedJid ||
			raw?.message?.videoMessage?.contextInfo?.mentionedJid ||
			raw?.extendedTextMessage?.contextInfo?.mentionedJid ||
			raw?.contextInfo?.mentionedJid ||
			[];
		if (Array.isArray(mentionedJid)) {
			for (const jid of mentionedJid) {
				const id = String(jid || '')
					.split('@')[0]
					.replace(/\D/g, '');
				if (id) ids.add(id);
			}
		}
		return [...ids];
	}

	private mentionLabelForIdentity(
		name: string | null | undefined,
		waId: string | null | undefined,
		phone: string | null | undefined,
	): string | null {
		if (name && !isWeakContactDisplayName(name, waId, phone)) return String(name).trim();
		const phoneDigits = String(phone || '').replace(/\D/g, '');
		const idDigits = String(waId || '')
			.split('@')[0]
			.replace(/\D/g, '');
		if (
			phoneDigits &&
			phoneDigits !== idDigits &&
			phoneDigits.length >= 8 &&
			phoneDigits.length <= 15
		) {
			return `+${phoneDigits}`;
		}
		return null;
	}

	private async decorateMessageMentions(
		conversation: WhatsAppConversation,
		messages: WhatsAppMessage[],
	) {
		const mentionIds = [
			...new Set(messages.flatMap((message) => this.collectMentionIds(message))),
		];
		if (!mentionIds.length) return;
		const labels = new Map<string, string>();
		const remember = (
			waId: string | null | undefined,
			name?: string | null,
			phone?: string | null,
		) => {
			const digits = String(waId || '')
				.split('@')[0]
				.replace(/\D/g, '');
			if (!digits) return;
			const label = this.mentionLabelForIdentity(name, waId, phone);
			if (!label) return;
			const existing = labels.get(digits);
			if (existing && !/^\+?\d[\d\s-]*$/.test(existing)) return;
			labels.set(digits, label);
		};
		const waIds = mentionIds.flatMap((id) => [
			id,
			`${id}@lid`,
			`${id}@hosted.lid`,
			`${id}@c.us`,
			`${id}@s.whatsapp.net`,
		]);
		const contacts = await this.contactRepo.find({
			where: { accountId: conversation.accountId, waId: In(waIds) },
		});
		for (const contact of contacts) {
			remember(contact.waId, contact.name, contact.phoneNumber);
		}
		if (conversation.groupId) {
			const participants = await this.participantRepo.find({
				where: { groupId: conversation.groupId },
			});
			for (const participant of participants) {
				remember(participant.waId, participant.displayName, null);
			}
		}
		// Mentions of us: no contact row and no real participant name exists for our own number,
		// so they stayed as digits. Our phone and LID resolve to our own WhatsApp name, as on the phone.
		const provider = this.providers.getProvider(conversation.accountId);
		const ownName = provider?.getOwnPushName?.() || null;
		const ownJids = provider?.getOwnJids?.() || [];
		const ownDigits = new Set(
			ownJids.map((jid: string) => String(jid || '').split('@')[0].split(':')[0].replace(/\D/g, '')).filter(Boolean),
		);
		if (ownJids.length) {
			const account = await this.accountRepo
				.findOne({ where: { id: conversation.accountId }, select: ['id', 'phoneNumber'] as any })
				.catch(() => null);
			for (const jid of ownJids) remember(jid, ownName, account?.phoneNumber || null);
		}
		for (const message of messages) {
			remember(
				message.senderWaId,
				(message as any).senderName || (message as any)?.raw?.pushName,
				null,
			);
			const map: Record<string, string> = {};
			for (const id of this.collectMentionIds(message)) {
				const label = labels.get(id);
				if (label) map[id] = label;
			}
			if (Object.keys(map).length) (message as any).mentionLabels = map;
			if (this.collectMentionIds(message).some((id) => ownDigits.has(id))) (message as any).mentionsMe = true;
		}
	}

	private async prepareMessagesForApi(
		conversation: WhatsAppConversation,
		messages: WhatsAppMessage[],
	) {
		this.attachMediaPreviews(messages);
		await this.hydrateLocationsFromProvider(conversation, messages);
		await this.hydrateContactsFromProvider(conversation, messages);
		this.scheduleLiveContactHydration(conversation, messages);
		this.attachMessageLocations(messages);
		this.attachSharedContacts(messages);
		await this.decorateGroupMessages(conversation, messages);
		await this.decorateMessageReactions(conversation, messages);
		await this.decorateMessageMentions(conversation, messages);
		// Last step on purpose: everything above may read the media-crypto fields,
		// and server-side re-downloads reload `raw` from the DB, not from here.
		return prepareMessagesForClient(messages);
	}

	/** Kick off durable downloads for pending/failed media once the chat is open
	 *  (or a live media message arrives) and WhatsApp is connected. Images/stickers
	 *  first so the open chat fills like WhatsApp Web without waiting for viewport. */
	private queuePendingAttachmentDownloads(
		messages: WhatsAppMessage[],
		accountIdHint?: string,
	) {
		const ranked: Array<{ id: string; priority: number }> = [];
		let accountId = String(accountIdHint || '').trim();
		for (const message of messages || []) {
			if (!accountId) accountId = String(message.accountId || '').trim();
			const rawScore = baileysRawMediaScore((message as any)?.raw);
			for (const attachment of message.attachments || []) {
				if (attachment.downloadStatus === 'downloaded' && attachment.storagePath) continue;
				if (!attachment.id) continue;
				if (this.mediaDownloadGaveUp.has(attachment.id)) continue;
				// Skip envelopes that cannot decrypt yet (no mediaKey/path) unless
				// the file was already marked failed — then retry after raw refresh.
				// (Pictures of a Meta AI reply are plain links and have none.)
				if (rawScore < 5 && !(message as any).raw?.richImages && attachment.downloadStatus !== 'failed') continue;
				ranked.push({
					id: attachment.id,
					priority: mediaPrefetchPriority(attachment.type),
				});
			}
		}
		if (!ranked.length) return;

		const provider = accountId ? this.providers.getProvider(accountId) : null;
		if (!provider || provider.getState?.() !== 'connected') {
			this.logger.debug(
				`Media prefetch skipped for ${ranked.length} attachment(s): WhatsApp is not connected`,
			);
			return;
		}

		ranked.sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
		const uniqueIds = [
			...new Set(ranked.map((item) => item.id)),
		].slice(0, Number(process.env.WHATSAPP_MEDIA_PREFETCH_LIMIT || 40));
		void (async () => {
			const workers = Math.max(1, Math.min(this.maxConcurrentMediaDownloads, uniqueIds.length));
			let cursor = 0;
			const runWorker = async () => {
				while (cursor < uniqueIds.length) {
					const attachmentId = uniqueIds[cursor];
					cursor += 1;
					if (this.attachmentDownloads.has(attachmentId)) continue;
					const attachment = await this.attachmentRepo.findOne({
						where: { id: attachmentId },
						relations: ['message'],
					});
					if (!attachment?.message) continue;
					if (attachment.downloadStatus === 'downloaded' && attachment.storagePath) continue;
					// Account may disconnect mid-batch — stop instead of waiting per file.
					const live = this.providers.getProvider(attachment.message.accountId);
					if (!live || live.getState?.() !== 'connected') {
						this.logger.debug(
							`Media prefetch stopped early: WhatsApp disconnected (${attachmentId.slice(0, 8)}…)`,
						);
						return;
					}
					const started = Date.now();
					const download = this.downloadAttachmentInternal(attachment, {
						reconnectWaitMs: 0,
					})
						.then((result) => {
							this.logger.debug(
								`Media prefetch ${attachmentId.slice(0, 8)}… ${Date.now() - started}ms cached=${Boolean(
									(result as any)?.cached,
								)}`,
							);
							return result;
						})
						.catch((error) => {
							this.logger.debug(
								`Media prefetch failed ${attachmentId.slice(0, 8)}… ${Date.now() - started}ms: ${
									error instanceof Error ? error.message : String(error)
								}`,
							);
							return undefined;
						})
						.finally(() => {
							this.attachmentDownloads.delete(attachmentId);
						});
					this.attachmentDownloads.set(attachmentId, download);
					await download;
				}
			};
			await Promise.all(Array.from({ length: workers }, () => runWorker()));
		})();
	}

	private emitAttachmentReady(attachment: WhatsAppMessageAttachment, cached: boolean) {
		const message = attachment.message;
		const conversationId = message?.conversationId;
		if (!conversationId || !attachment.id) return;
		void this.emitScopedConversationEvent(
			conversationId,
			'attachment_ready',
			{
				attachmentId: attachment.id,
				messageId: message.id,
				downloadStatus: 'downloaded',
				mimeType: attachment.mimeType,
				type: attachment.type,
				cached,
				url: `/api/v1/whatsapp/attachments/${attachment.id}/content`,
			},
			message.accountId,
		).catch((error) =>
			this.logger.warn(
				`attachment_ready emit failed for ${attachment.id}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			),
		);
	}

	private conversationMessageAliases(conversation: WhatsAppConversation) {
		const aliases: string[] = [];
		const providerChatId = String(conversation.providerChatId || '');
		const lidUser = providerChatId.includes('@')
			? providerChatId.split('@')[0]
			: '';
		const phoneDigits = String(conversation.contact?.phoneNumber || '').replace(/\D/g, '');
		// Never treat the LID numeric id as a phone — that produced bogus
		// 15-digit @c.us lookups (Chat not found) and drowned real history sync.
		if (phoneDigits && phoneDigits !== lidUser && phoneDigits.length <= 15) {
			aliases.push(`${phoneDigits}@c.us`, `${phoneDigits}@s.whatsapp.net`);
		}
		return aliases;
	}

	private async pullLiveMessagesFromLinkedDevice(
		conversation: WhatsAppConversation,
		limit: number,
	) {
		const provider = this.providers.getProvider(conversation.accountId);
		if (!provider || provider.getState() !== 'connected') return [];
		if (typeof provider.resetChatStoreCooldown === 'function') {
			const cooldown = provider.getChatStoreCooldownMs?.() || 0;
			if (cooldown > 0) provider.resetChatStoreCooldown();
		}
		const aliases = this.conversationMessageAliases(conversation);
		const providerChatId = String(conversation.providerChatId || '');
		if (
			(providerChatId.endsWith('@lid') || providerChatId.endsWith('@hosted.lid')) &&
			typeof provider.resolveContactIdentity === 'function'
		) {
			const identity = await provider.resolveContactIdentity(providerChatId).catch(() => null);
			const resolvedPhone = String(identity?.phoneNumber || '').replace(/\D/g, '');
			if (resolvedPhone) {
				aliases.push(`${resolvedPhone}@c.us`, `${resolvedPhone}@s.whatsapp.net`);
			}
		}
		try {
			const messages = await provider.getMessages(conversation.providerChatId, {
				limit,
				aliases: [...new Set(aliases)],
			});
			this.logger.log(
				`Linked-device pull for ${conversation.id} returned ${messages.length} message(s)`,
			);
			return messages;
		} catch (error) {
			this.logger.warn(
				`Linked-device pull failed for ${conversation.id}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
			return [];
		}
	}

	private mapLiveMessagesForApi(
		conversationId: string,
		messages: NormalizedWhatsAppMessage[],
	) {
		return messages
			.filter((item) => hasChatVisibleContent(item))
			.map((item) => ({
			id: `live:${item.providerMessageId}`,
			conversationId,
			providerMessageId: item.providerMessageId,
			direction: item.fromMe
				? WhatsAppMessageDirection.OUTBOUND
				: WhatsAppMessageDirection.INBOUND,
			type: item.type || 'text',
			text: item.text || null,
			status: item.fromMe ? WhatsAppMessageStatus.SENT : WhatsAppMessageStatus.DELIVERED,
			providerTimestamp: item.timestamp,
			quotedProviderMessageId: item.quotedProviderMessageId || null,
			senderWaId: item.senderWaId || null,
			senderName: item.contactName || null,
			isStarred: Boolean(item.isStarred),
			isForwarded: Boolean(item.isForwarded),
			deletedMode: item.deletedMode || 'none',
			attachments: (item.attachments || [])
				.filter(attachment => attachment?.type)
				.map((attachment, index) => ({
					// No fake DB ids — MediaAttachment treats live-* as unavailable.
					id: null,
					type: attachment.type,
					mimeType: attachment.mimeType || null,
					fileName: attachment.fileName || null,
					fileSizeBytes: attachment.fileSizeBytes || null,
					providerMediaId: attachment.providerMediaId || item.providerMessageId,
					key: `live-att:${item.providerMessageId}:${index}`,
				})),
			reactions: [],
			location: item.location || extractWhatsAppLocation(item),
			raw: item.raw || null,
			source: 'linked_device',
		}));
	}

	async reactToMessage(user: User, conversationId: string, messageId: string, emoji?: string) {
		const { conversation, accountAccess } = await this.assertConversationVisible(
			user,
			conversationId,
		);
		if (!accountAccess.canUse) {
			throw new ForbiddenException('WhatsApp reaction access denied');
		}
		const message = await this.messageRepo.findOne({
			where: { id: messageId, conversationId },
		});
		if (!message) throw new NotFoundException('WhatsApp message not found');
		const provider = await this.providerForSend(conversation.accountId);
		if (!provider.capabilities.reactions) {
			throw new BadRequestException('Message reactions are not supported');
		}
		const normalizedEmoji = String(emoji || '').trim();
		if (normalizedEmoji.length > 16) {
			throw new BadRequestException('Invalid reaction');
		}
		await provider.sendReaction(message.providerMessageId, normalizedEmoji || false, {
			chatId: conversation.providerChatId,
			fromMe: message.direction === WhatsAppMessageDirection.OUTBOUND,
			senderWaId: message.senderWaId,
			rawHint: message.raw,
		});
		let reactions = await provider.getReactions(message.providerMessageId).catch(() => []);
		if (normalizedEmoji && !reactions.some((reaction) => reaction.actorKey === 'me')) {
			reactions = [
				...reactions.filter((reaction) => reaction.actorKey !== 'me'),
				{ actorKey: 'me', emoji: normalizedEmoji, timestamp: new Date() },
			];
		}
		if (!normalizedEmoji) {
			reactions = reactions.filter((reaction) => reaction.actorKey !== 'me');
		}
		const saved = await this.persistMessageReactions(
			conversation.accountId,
			message.providerMessageId,
			reactions,
		);
		return { messageId: message.id, reactions: saved };
	}

	private async resolveMessageAction(
		user: User,
		conversationId: string,
		messageId: string,
		requireUse = true,
	) {
		const { conversation, accountAccess } = await this.assertConversationVisible(
			user,
			conversationId,
		);
		if (requireUse && !accountAccess.canUse) {
			throw new ForbiddenException('WhatsApp message action access denied');
		}
		const message = await this.messageRepo.findOne({
			where: { id: messageId, conversationId },
			relations: ['attachments', 'reactions'],
		});
		if (!message) throw new NotFoundException('WhatsApp message not found');
		const provider = this.requireProvider(conversation.accountId);
		if (!provider.capabilities.messageActions) {
			throw new BadRequestException('Message actions are not supported');
		}
		return { conversation, message, provider };
	}

	/** Replace a row saved as "not supported", or deleted before we got it, with a copy we can read now. True when it changed. */
	private async repairUnsupportedRow(existing: WhatsAppMessage, normalized: NormalizedWhatsAppMessage) {
		if (
			(String(existing.type || '').toLowerCase() !== 'unsupported' && !isEmptyDeletedMessage(existing)) ||
			String(normalized.type || '').toLowerCase() === 'unsupported' ||
			!hasChatVisibleContent(normalized)
		) {
			return false;
		}
		const repairedRaw = persistableMessageRaw(normalized, (existing as any).raw);
		await this.messageRepo.update(existing.id, {
			type: normalized.type || 'text',
			text: normalized.text || null,
			...(repairedRaw ? { raw: repairedRaw } : {}),
		} as any);
		existing.type = normalized.type || 'text';
		existing.text = normalized.text || null;
		if (repairedRaw) (existing as any).raw = repairedRaw;
		if (normalized.attachments?.length && !existing.attachments?.length) {
			existing.attachments = await this.attachmentRepo.save(
				normalized.attachments.map((item) =>
					this.attachmentRepo.create({
						messageId: existing.id,
						type: item.type,
						mimeType: item.mimeType || null,
						fileName: item.fileName || null,
						fileSizeBytes: item.fileSizeBytes ? String(item.fileSizeBytes) : null,
						providerMediaId: item.providerMediaId || normalized.providerMessageId,
						storagePath: null,
						downloadStatus: 'pending',
					}),
				),
			);
		}
		this.logger.log(`[WA] Unsupported message repaired id=${existing.providerMessageId} type=${existing.type}`);
		return true;
	}

	/**
	 * "Try again" on a message saved as not supported: read the copy kept with it, and if that does
	 * not help ask the phone for it once more (the page of history just before the next message).
	 */
	async refetchUnsupportedMessage(user: User, conversationId: string, messageId: string) {
		const { conversation, message, provider } = await this.resolveMessageAction(user, conversationId, messageId, false);
		if (String(message.type || '').toLowerCase() !== 'unsupported') return { repaired: true, type: message.type, text: message.text };
		const stored = rereadUnsupportedRaw(message.raw);
		if (stored && (await this.repairUnsupportedRow(message, stored))) return this.repairedMessage(message.id, conversation.accountId);
		if (!message.providerTimestamp) return { repaired: false, reason: 'no_time' };
		const answered = await this.askPhoneAgain(conversation, provider, message);
		const result = await this.repairedMessage(message.id, conversation.accountId);
		return { ...result, reason: result.repaired ? null : answered ? 'still_unsupported' : 'phone_did_not_send' };
	}

	/** When each chat was last asked about, so opening it again does not wake the phone every time. */
	private unreadableAskedAt = new Map<string, number>();

	/**
	 * Business messages (buttons, lists, templates) saved by an older server hold only the name of
	 * their kind. Opening the chat asks the phone for them, once a day per chat: a page of history
	 * brings the older ones, and the last message of the chat is asked for by itself.
	 */
	private async askPhoneForUnreadable(conversation: WhatsAppConversation, rows: WhatsAppMessage[]) {
		const unreadable = rows.filter(
			(row) =>
				row.type === 'unsupported' &&
				!(row.raw as any)?.unsupportedContent &&
				/(template|buttons|list|interactive)Message/.test(String(row.text || '')),
		);
		if (!unreadable.length) return;
		const provider = this.providers.getProvider(conversation.accountId);
		if (provider?.getState() !== 'connected') return;
		if (Date.now() - (this.unreadableAskedAt.get(conversation.id) || 0) < 24 * 60 * 60_000) return;
		this.unreadableAskedAt.set(conversation.id, Date.now());
		if (this.unreadableAskedAt.size > 5_000) {
			this.unreadableAskedAt.delete(this.unreadableAskedAt.keys().next().value as string);
		}
		const newest = unreadable[unreadable.length - 1];
		const next = rows[rows.indexOf(newest) + 1];
		// The history that arrives is saved by the history handler, which repairs what we hold.
		const anchor = this.historyAnchorFromStoredMessage(next || newest, conversation.providerChatId);
		if (anchor && (next || unreadable.length > 1)) {
			await provider.getMessages(conversation.providerChatId, {
				limit: 50,
				loadEarlier: true,
				anchor,
				aliases: [...this.conversationMessageAliases(conversation)],
			});
		}
		if (!next) await this.askPhoneAgain(conversation, provider, newest);
	}

	/** Ask the phone for one stored message and save what it sends; false when it did not answer. */
	private async askPhoneAgain(
		conversation: WhatsAppConversation,
		provider: ReturnType<WhatsAppSyncService['requireProvider']>,
		message: WhatsAppMessage,
	): Promise<boolean> {
		const conversationId = conversation.id;
		const own = this.historyAnchorFromStoredMessage(message, conversation.providerChatId);
		// WhatsApp re-sends a single message for two weeks.
		const recent = Date.now() - +new Date(message.providerTimestamp) < 14 * 24 * 60 * 60_000;
		const resent =
			own && recent
				? await provider
						.resendMessage?.({ ...own, remoteJid: own.remoteJid || conversation.providerChatId })
						.catch(() => null)
				: null;
		if (resent) {
			await this.persistMessage(conversation.accountId, { ...resent, chatId: conversation.providerChatId }, null, false, { emitEvents: false });
			return true;
		}
		const next = await this.messageRepo.findOne({
			where: { conversationId, providerTimestamp: MoreThan(message.providerTimestamp) } as any,
			order: { providerTimestamp: 'ASC' } as any,
		});
		// With no later message, page back from a moment after it.
		const anchor = this.historyAnchorFromStoredMessage(next, conversation.providerChatId) || {
			id: `3EB0${Date.now().toString(16).toUpperCase()}`,
			fromMe: false,
			timestamp: Math.floor(new Date(message.providerTimestamp).getTime() / 1000) + 1,
			remoteJid: String((message.raw as any)?.key?.remoteJid || '') || undefined,
			participant: null,
		};
		const found = await provider
			.getMessages(conversation.providerChatId, {
				limit: 10,
				loadEarlier: true,
				anchor,
				aliases: [...this.conversationMessageAliases(conversation)],
			})
			.catch(() => [] as any[]);
		const copy = found.find((item: any) => item?.providerMessageId === message.providerMessageId);
		if (copy) {
			await this.persistMessage(conversation.accountId, { ...copy, chatId: conversation.providerChatId }, null, false, { emitEvents: false });
		}
		return Boolean(copy);
	}

	/** What the chat needs to show a message after "try again", with its pictures. */
	private async repairedMessage(messageId: string, accountId: string) {
		const after = await this.messageRepo.findOne({ where: { id: messageId }, relations: ['attachments'] });
		const repaired = String(after?.type || '').toLowerCase() !== 'unsupported';
		if (after && repaired && after.attachments?.length) this.queuePendingAttachmentDownloads([after], accountId);
		if (after) prepareMessagesForClient([after]);
		const { type, text, attachments } = after || ({} as Partial<WhatsAppMessage>);
		return { repaired, reason: null as string | null, type, text, attachments };
	}

	async forwardMessage(
		user: User,
		conversationId: string,
		messageId: string,
		targetConversationId: string,
	) {
		const source = await this.resolveMessageAction(user, conversationId, messageId);
		const target = await this.assertConversationVisible(user, targetConversationId);
		if (!target.accountAccess.canUse) {
			throw new ForbiddenException('WhatsApp forwarding access denied');
		}
		if (source.conversation.accountId !== target.conversation.accountId) {
			throw new BadRequestException(
				'Messages can only be forwarded within the same WhatsApp account',
			);
		}
		this.assertNotViewOnce(source.message);
		await source.provider.forwardMessage(
			target.conversation.providerChatId,
			source.message.providerMessageId,
			{ rawHint: source.message.raw },
		);
		return { ok: true, messageId, targetConversationId };
	}

	/**
	 * Re-send selected messages as fresh outbound content (text/media).
	 * Unlike WhatsApp forward, recipients do not see a "Forwarded" label.
	 */
	async shareMessagesAsOriginal(
		user: User,
		conversationId: string,
		messageIds: string[],
		targetConversationId: string,
	) {
		const uniqueIds = [...new Set((messageIds || []).map(id => String(id || '').trim()).filter(Boolean))];
		if (!uniqueIds.length) {
			throw new BadRequestException('Select at least one message to share');
		}
		if (uniqueIds.length > 40) {
			throw new BadRequestException('You can share at most 40 messages at once');
		}

		const sourceConversation = await this.assertConversationVisible(user, conversationId);
		const target = await this.assertConversationVisible(user, targetConversationId);
		if (!target.accountAccess.canUse) {
			throw new ForbiddenException('WhatsApp send access denied');
		}
		if (sourceConversation.conversation.accountId !== target.conversation.accountId) {
			throw new BadRequestException(
				'Messages can only be shared within the same WhatsApp account',
			);
		}

		const messages = await this.messageRepo.find({
			where: {
				id: In(uniqueIds),
				conversationId,
				accountId: sourceConversation.conversation.accountId,
			},
			relations: ['attachments'],
			order: { providerTimestamp: 'ASC' },
		});
		if (!messages.length) {
			throw new NotFoundException('No matching WhatsApp messages found');
		}
		const byId = new Map(messages.map(item => [item.id, item]));
		const ordered = uniqueIds.map(id => byId.get(id)).filter(Boolean) as WhatsAppMessage[];
		if (ordered.length !== uniqueIds.length) {
			throw new BadRequestException('Some selected messages were not found in this chat');
		}

		const results: Array<{ messageId: string; ok: boolean; error?: string }> = [];
		for (const message of ordered) {
			try {
				this.assertNotViewOnce(message);
				await this.resendMessageAsOriginal(user, targetConversationId, message);
				results.push({ messageId: message.id, ok: true });
				await new Promise(resolve => setTimeout(resolve, 180));
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error || 'Failed');
				this.logger.warn(`share-as-original failed for ${message.id}: ${detail}`);
				results.push({ messageId: message.id, ok: false, error: detail });
			}
		}

		const sent = results.filter(item => item.ok).length;
		const failed = results.length - sent;
		await this.audit.write({
			actorUserId: user.id,
			accountId: sourceConversation.conversation.accountId,
			action: 'whatsapp.message.shared_as_original',
			targetType: 'WhatsAppConversation',
			targetId: targetConversationId,
			metadata: {
				sourceConversationId: conversationId,
				sent,
				failed,
				messageIds: uniqueIds,
			},
		});

		if (!sent) {
			throw new BadRequestException(
				results[0]?.error || 'Could not share the selected messages',
			);
		}

		return {
			ok: true,
			targetConversationId,
			sent,
			failed,
			results,
		};
	}

	private async resolveMessageReplySnapshot(
		message: WhatsAppMessage,
	): Promise<WhatsAppEmbeddedQuote | null> {
		if (message.quotedProviderMessageId) {
			const quoted = await this.messageRepo.findOne({
				where: {
					conversationId: message.conversationId,
					providerMessageId: message.quotedProviderMessageId,
				},
			});
			if (quoted) {
				const payload = this.buildReplyToPayload(quoted, (message as any).raw);
				return {
					text: payload.text,
					type: payload.type,
					senderName: payload.senderName,
					durationSeconds: payload.durationSeconds,
				};
			}
		}
		const raw = (message as any).raw;
		const text = quotedTextFromRaw(raw);
		const type = quotedTypeFromRaw(raw);
		if (!text && !type) return null;
		return {
			text,
			type: type || 'text',
			senderName: null,
			durationSeconds: quotedDurationFromRaw(raw),
		};
	}

	private async resendMessageAsOriginal(
		user: User,
		targetConversationId: string,
		message: WhatsAppMessage,
	) {
		const embeddedQuote = await this.resolveMessageReplySnapshot(message);
		const quoteOption: WhatsAppSendQuoteOptions | undefined = embeddedQuote
			? { embeddedQuote }
			: undefined;
		const attachments = Array.isArray(message.attachments) ? message.attachments : [];
		const primary = attachments[0] || null;
		const caption = String(message.text || '').trim() || undefined;
		const type = String(primary?.type || message.type || 'text').toLowerCase();

		const mediaKinds = new Set(['image', 'video', 'audio', 'ptt', 'voice', 'document', 'sticker']);
		if (primary && mediaKinds.has(type)) {
			const fileId = await this.materializeAttachmentForOutgoingResend(user, message, primary);
			const sendType =
				type === 'ptt' || type === 'voice'
					? 'voice'
					: type === 'audio'
						? 'audio'
						: type === 'sticker'
							? 'sticker'
							: type === 'video'
								? 'video'
								: type === 'document'
									? 'document'
									: 'image';
			await this.sendMedia(user, targetConversationId, {
				type: sendType,
				fileId,
				fileName: primary.fileName,
				caption: sendType === 'sticker' || sendType === 'voice' ? undefined : caption,
				embeddedQuote: embeddedQuote || undefined,
			});
			return;
		}

		if (!caption) {
			throw new BadRequestException('This message has no text or media to share');
		}
		await this.sendText(user, targetConversationId, caption, quoteOption);
	}

	private async materializeAttachmentForOutgoingResend(
		user: User,
		message: WhatsAppMessage,
		attachment: WhatsAppMessageAttachment,
	) {
		const downloaded = await this.downloadAttachment(user, attachment.id);
		if (!downloaded?.ok) {
			throw new BadRequestException('Could not download media for this message');
		}

		const root = path.resolve(
			process.env.WHATSAPP_MEDIA_ROOT || path.join(process.cwd(), 'storage', 'whatsapp-media'),
		);
		const freshAttachment = await this.attachmentRepo.findOne({ where: { id: attachment.id } });
		let sourceAbsolute: string | null = null;
		if (freshAttachment?.storagePath) {
			sourceAbsolute = path.resolve(process.cwd(), freshAttachment.storagePath);
		} else if (downloaded.path) {
			sourceAbsolute = path.resolve(process.cwd(), downloaded.path);
		}
		if (!sourceAbsolute) {
			throw new BadRequestException('Shared media file is unavailable');
		}
		await fs.access(sourceAbsolute);

		const outgoingDir = path.join(root, 'outgoing', message.accountId, user.id);
		await fs.mkdir(outgoingDir, { recursive: true });
		const mime =
			String(downloaded.mimeType || freshAttachment?.mimeType || attachment.mimeType || '').toLowerCase() ||
			guessMimeFromPath(sourceAbsolute, attachment.type) ||
			'';
		const ext =
			mime.includes('png')
				? '.png'
				: mime.includes('webp')
					? '.webp'
					: mime.includes('gif')
						? '.gif'
						: mime.includes('mp4')
							? '.mp4'
							: mime.includes('ogg') || mime.includes('opus')
								? '.ogg'
								: mime.includes('webm')
									? '.webm'
									: mime.includes('mpeg') || mime.includes('mp3')
										? '.mp3'
										: mime.includes('pdf')
											? '.pdf'
											: path.extname(attachment.fileName || sourceAbsolute) || '.bin';
		const baseName = toSafeMediaFileName(attachment.fileName || `share${ext}`, 'file');
		const fileName = `share_${Date.now()}_${randomUUID().slice(0, 8)}_${baseName}`;
		const destAbsolute = path.join(outgoingDir, fileName);
		await fs.copyFile(sourceAbsolute, destAbsolute);
		return path.relative(root, destAbsolute).replace(/\\/g, '/');
	}

	async starMessage(user: User, conversationId: string, messageId: string, isStarred: boolean) {
		const { conversation, message, provider } = await this.resolveMessageAction(
			user,
			conversationId,
			messageId,
		);
		// Important/star is always stored in our DB. Provider sync is best-effort only.
		let syncedToWhatsApp = false;
		if (typeof provider.starMessage === 'function') {
			try {
				const result = await provider.starMessage(message.providerMessageId, isStarred);
				syncedToWhatsApp = result == null ? true : Boolean(result?.ok !== false);
			} catch (error) {
				this.logger.warn(
					`Provider starMessage failed for ${messageId}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			}
		}
		await this.messageRepo.update(message.id, { isStarred });
		const result = {
			messageId,
			changes: { isStarred },
			localOnly: !syncedToWhatsApp,
		};
		this.gateway.emitConversationEvent(
			conversationId,
			'message_updated',
			result,
			message.accountId,
			this.conversationEventScope(conversation),
		);
		return result;
	}

	async pinMessage(user: User, conversationId: string, messageId: string, isPinned: boolean) {
		const { conversation, message, provider } = await this.resolveMessageAction(
			user,
			conversationId,
			messageId,
		);
		// Pin in our inbox is local. Provider pin is best-effort (Baileys currently unsupported).
		let syncedToWhatsApp = false;
		if (typeof provider.pinMessage === 'function') {
			try {
				const result = await provider.pinMessage(message.providerMessageId, isPinned);
				syncedToWhatsApp = result == null ? true : Boolean(result?.ok !== false);
			} catch (error) {
				this.logger.warn(
					`Provider pinMessage failed for ${messageId}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			}
		}
		const pinnedUntil = isPinned ? new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) : null;
		await this.messageRepo.update(message.id, { isPinned, pinnedUntil });
		const result = {
			messageId,
			changes: { isPinned, pinnedUntil },
			localOnly: !syncedToWhatsApp,
		};
		this.gateway.emitConversationEvent(
			conversationId,
			'message_updated',
			result,
			message.accountId,
			this.conversationEventScope(conversation),
		);
		return result;
	}

	async deleteMessage(
		user: User,
		conversationId: string,
		messageId: string,
		mode: 'local' | 'everyone',
	) {
		const { conversation, message, provider } = await this.resolveMessageAction(
			user,
			conversationId,
			messageId,
		);
		if (mode === 'everyone' && message.direction !== WhatsAppMessageDirection.OUTBOUND) {
			throw new BadRequestException('Only sent messages can be deleted for everyone');
		}
		await provider.deleteMessage(conversation.providerChatId, message.providerMessageId, mode);
		const providerDeletedAt = new Date();
		await this.messageRepo.update(message.id, {
			deletedMode: mode,
			providerDeletedAt,
			text: null,
		});
		const result = {
			messageId,
			changes: { deletedMode: mode, providerDeletedAt, text: null },
		};
		this.gateway.emitConversationEvent(
			conversationId,
			'message_updated',
			result,
			conversation.accountId,
			this.conversationEventScope(conversation),
		);
		return result;
	}

	async getMessageLocation(user: User, conversationId: string, messageId: string) {
		const { conversation } = await this.assertConversationVisible(user, conversationId);
		const message = await this.messageRepo.findOne({
			where: { id: messageId, conversationId },
		});
		if (!message) throw new NotFoundException('WhatsApp message not found');
		await this.hydrateLocationsFromProvider(conversation, [message], { fetchLive: true });
		this.attachMessageLocations([message]);
		const location = (message as any).location || extractWhatsAppLocation(message);
		if (!location) {
			const provider = this.providers.getProvider(conversation.accountId);
			const connected = String(provider?.getState?.() || '').toLowerCase() === 'connected';
			if (!connected) {
				throw new BadRequestException(
					'WhatsApp is not connected. Link the account, then open this location again.',
				);
			}
			throw new NotFoundException('Location coordinates are not available for this message');
		}
		return { location };
	}

	async getMessageInfo(user: User, conversationId: string, messageId: string) {
		const { conversation, message, provider } = await this.resolveMessageAction(
			user,
			conversationId,
			messageId,
			false,
		);
		const fromMe = String(message.direction || '').toLowerCase() === 'outbound';
		const providerInfo =
			typeof provider.getMessageInfo === 'function'
				? await provider.getMessageInfo(message.providerMessageId).catch(() => null)
				: null;
		const providerStatus =
			providerInfo?.status || providerInfo?.acknowledgements?.status || null;
		// Prefer the higher ack rank so a stale provider default ("sent") cannot
		// hide a DB/socket "read" that already landed in Message info.
		const liveStatus = preferWhatsAppAckStatus(message.status, providerStatus);
		const acknowledgements = buildWhatsAppMessageAckInfo({
			status: liveStatus,
			fromMe,
			statusUpdatedAt: message.statusUpdatedAt || message.providerTimestamp,
			acknowledgements: providerInfo?.acknowledgements || null,
		});

		let senderReceiptView = null;
		if (!fromMe) {
			const unread = Math.max(0, Number(conversation.unreadCount) || 0);
			let stillUnreadLocally = false;
			if (unread > 0) {
				const recentInbound = await this.messageRepo.find({
					where: {
						conversationId,
						direction: WhatsAppMessageDirection.INBOUND,
					},
					order: { providerTimestamp: 'DESC' },
					take: unread,
					select: ['id'],
				});
				stillUnreadLocally = recentInbound.some(item => item.id === message.id);
			}
			const account = await this.accountRepo.findOne({
				where: { id: conversation.accountId },
			});
			const privacy = getWhatsAppPrivacySettings(
				account || ({ providerCapabilities: null } as WhatsAppAccount),
			);
			const readReceiptsEnabled = privacy.readReceiptMode !== 'never';
			senderReceiptView = buildInboundSenderReceiptView({
				sentAt: message.providerTimestamp,
				receivedAt: (message as any).createdAt || message.providerTimestamp,
				stillUnreadLocally,
				readReceiptsEnabled,
				readAt: stillUnreadLocally ? null : message.statusUpdatedAt,
			});
		}

		const groupReceipts =
			fromMe && conversation.type === WhatsAppConversationType.GROUP
				? await this.buildGroupReceipts(conversation, message, provider).catch((error) => {
						this.logger.warn(
							`Group receipts unavailable for message ${message.id}: ${
								error instanceof Error ? error.message : String(error)
							}`,
						);
						return null;
					})
				: null;

		return {
			groupReceipts,
			id: message.id,
			providerMessageId: message.providerMessageId,
			direction: message.direction,
			type: message.type,
			// Inbound: never promote DB "delivered" into a fake sender-tick status.
			status: fromMe ? liveStatus : senderReceiptView?.status || 'sent',
			statusUpdatedAt: message.statusUpdatedAt,
			sentAt: message.providerTimestamp,
			isStarred: message.isStarred,
			isPinned: message.isPinned,
			pinnedUntil: message.pinnedUntil,
			deletedMode: message.deletedMode,
			acknowledgements: fromMe
				? acknowledgements
				: {
						// Do not invent their ✓✓ — WhatsApp does not expose sender ticks to us.
						delivered: false,
						read: false,
						played: false,
						deliveryRemaining: null,
						readRemaining: null,
						playedRemaining: null,
						status: 'sent',
						statusUpdatedAt: senderReceiptView?.sentAt || null,
						source: 'local' as const,
						sentAt: senderReceiptView?.sentAt || null,
						arrivedLocallyAt: senderReceiptView?.arrivedLocallyAt || null,
						readLocally: Boolean(senderReceiptView?.readLocally),
						readAt: senderReceiptView?.readAt || null,
						readReceiptsEnabled: senderReceiptView?.readReceiptsEnabled ?? true,
						stillUnreadLocally: Boolean(senderReceiptView?.stillUnreadLocally),
					},
			senderReceiptView,
			provider: {
				...(providerInfo && typeof providerInfo === 'object' ? providerInfo : {}),
				acknowledgements,
				status: liveStatus,
				fromMe,
			},
		};
	}

	private historyAnchorFromStoredMessage(
		message: WhatsAppMessage | null | undefined,
		providerChatId: string,
	) {
		const id = String(message?.providerMessageId || '').trim();
		const at = message?.providerTimestamp ? new Date(message.providerTimestamp).getTime() : 0;
		if (!id || !at) return undefined;
		// Text rows are stored without the Baileys key; rebuild what the phone needs from columns.
		const key = (message?.raw as any)?.key || {};
		const inbound = message?.direction !== WhatsAppMessageDirection.OUTBOUND;
		const inGroup = String(providerChatId || key.remoteJid || '').toLowerCase().endsWith('@g.us');
		const sender = String(message?.senderWaId || '').trim();
		const senderJid = sender && !sender.includes('@') ? `${sender.replace(/\D/g, '')}@s.whatsapp.net` : sender;
		const participant =
			String(key.participant || '').trim() || (inGroup && inbound ? senderJid : '');
		return {
			id,
			fromMe: key.fromMe != null ? Boolean(key.fromMe) : message?.direction === WhatsAppMessageDirection.OUTBOUND,
			timestamp: Math.floor(at / 1000),
			remoteJid: String(key.remoteJid || '').trim() || undefined,
			participant: participant || null,
		};
	}

	async syncConversation(
		user: User,
		conversationId: string,
		mode: 'latest' | 'older',
		limit = 30,
		options: { force?: boolean } = {},
	) {
		const force = Boolean(options.force);
		const { conversation, accountAccess } = await this.assertConversationVisible(
			user,
			conversationId,
		);
		if (!accountAccess.canUse) throw new ForbiddenException('WhatsApp send/sync access denied');
		const providerChatIdEarly = String(conversation.providerChatId || '');
		if (providerChatIdEarly.endsWith('@so7ba.internal')) {
			const requestedLimit = Math.min(Math.max(Number(limit) || 100, 1), 200);
			return {
				supported: true,
				items: await this.listMessages(
					user,
					conversationId,
					undefined,
					requestedLimit,
					{ allowLivePull: false },
				),
				hasMore: false,
				syncSkipped: true,
				syncReason: 'internal_inbox',
			};
		}
		const provider = this.requireProvider(conversation.accountId);
		if (!provider.capabilities.history) {
			return { supported: false, items: [], hasMore: false, syncReason: 'unsupported' };
		}
		const [oldestBeforeSync, newestLocal, localCount] = await Promise.all([
			this.messageRepo.findOne({
				where: { conversationId },
				order: { providerTimestamp: 'ASC' },
			}),
			this.messageRepo.findOne({
				where: { conversationId },
				order: { providerTimestamp: 'DESC' },
			}),
			this.messageRepo.count({ where: { conversationId } }),
		]);
		const requestedLimit = Math.min(Math.max(Number(limit) || 100, 1), 200);
		const returnLocalOnly = async (
			syncError: string,
			message?: string,
			extra: Record<string, unknown> = {},
		) => ({
			supported: true,
			// Never live-pull again here — we just tried the provider.
			items: await this.listMessages(
				user,
				conversationId,
				mode === 'older' ? oldestBeforeSync?.id : undefined,
				requestedLimit,
				{ allowLivePull: false },
			),
			hasMore: Boolean(conversation.hasMoreProviderHistory),
			syncSkipped: true,
			syncError,
			syncReason: syncError,
			cooldownMs: provider.getChatStoreCooldownMs?.() || 0,
			lastProviderSyncAt: conversation.lastProviderSyncAt,
			message,
			...extra,
		});
		const freshSkip = shouldSkipFreshProviderSync({
			mode,
			force,
			localCount,
			lastProviderSyncAt: conversation.lastProviderSyncAt,
		});
		if (freshSkip.skip) {
			return returnLocalOnly(freshSkip.reason, undefined, {
				syncReason: freshSkip.reason,
			});
		}
		const cooldownMs = provider.getChatStoreCooldownMs?.() || 0;
		if (cooldownMs > 0) {
			// Empty chats must still attempt history once — otherwise GET /messages
			// stays [] forever while inbox metadata looks healthy.
			if (localCount === 0 && typeof provider.resetChatStoreCooldown === 'function') {
				provider.resetChatStoreCooldown();
			} else {
				return returnLocalOnly('provider_unavailable');
			}
		}
		// Do not hard-block on isHistoryReady when the inbox already lists chats.
		// A soft probe used to skip getMessages entirely and leave every
		// conversation at 0 local messages (GET /messages → []).
		const aliases: string[] = [...this.conversationMessageAliases(conversation)];
		const providerChatId = String(conversation.providerChatId || '');
		if (providerChatId.endsWith('@lid') || providerChatId.endsWith('@hosted.lid')) {
			const lidUser = providerChatId.split('@')[0] || '';
			const identity =
				typeof provider.resolveContactIdentity === 'function'
					? await provider.resolveContactIdentity(providerChatId).catch(() => null)
					: null;
			const resolvedPhone = String(identity?.phoneNumber || '').replace(/\D/g, '');
			if (resolvedPhone && resolvedPhone !== lidUser && resolvedPhone.length <= 15) {
				aliases.push(`${resolvedPhone}@c.us`, `${resolvedPhone}@s.whatsapp.net`);
			}
		}
		// Soft catch-up: only ask the provider for messages newer than our newest
		// local row. Full latest page remains available via force=1 (gap repair).
		const afterCursor =
			mode === 'latest' && !force && localCount > 0 && freshSkip.reason !== 'sparse_unhydrated'
				? String(newestLocal?.providerMessageId || '').trim() || undefined
				: undefined;
		let messages: Awaited<ReturnType<WhatsAppProvider['getMessages']>>;
		try {
			messages = await provider.getMessages(conversation.providerChatId, {
				limit: requestedLimit,
				before: mode === 'older' ? conversation.oldestProviderCursor || undefined : undefined,
				after: afterCursor,
				aliases: [...new Set(aliases)],
				loadEarlier: mode === 'older',
				// Page from the oldest message we store, not from what the provider happens to hold
				// in memory: after a restart memory is empty and "load older" used to return nothing.
				anchor: mode === 'older' ? this.historyAnchorFromStoredMessage(oldestBeforeSync, conversation.providerChatId) : undefined,
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			// Only log real attempts; cooldown short-circuits above stay quiet.
			if (!/cooling down/i.test(message)) {
				this.logger.warn(
					`syncConversation(${mode}) getMessages failed for ${conversationId}: ${message}`,
				);
			}
			// Opening a chat must still return DB history. A dead/half-ready WA Web
			// page must not surface as an unhandled Nest 500 flood.
			const sessionDead =
				/session died|detached Frame|Target closed|browser page closed|not connected|Execution context was destroyed/i.test(
					message,
				);
			const chatMissing = /chat not found/i.test(message);
			const mainNotReady = /main UI still syncing|main not ready|not ready|cooling down/i.test(
				message,
			);
			return returnLocalOnly(
				sessionDead
					? 'session_dead'
					: chatMissing
						? 'chat_not_found'
						: mainNotReady
							? 'main_not_ready'
							: 'provider_unavailable',
				sessionDead
					? 'WhatsApp Web session died on the server. Reconnect the account from WhatsApp settings, then open the chat again.'
					: mainNotReady
						? 'WhatsApp Web is still syncing with the phone. Messages will appear when ready.'
						: undefined,
			);
		}
		if (!Array.isArray(messages) || messages.length === 0) {
			// Empty provider page with empty DB usually means ChatStore has not hydrated
			// this JID yet (common for @lid / groups right after link). Soft-skip so the
			// UI keeps retrying instead of showing a permanent "no messages" empty state.
			if (localCount === 0) {
				return returnLocalOnly(
					'main_not_ready',
					'WhatsApp Web is still syncing with the phone. Messages will appear when ready.',
				);
			}
			// Catch-up found nothing new — stamp hydration so reopen stays soft.
			await this.conversationRepo.update(conversation.id, {
				lastProviderSyncAt: new Date(),
			});
			const items = await this.listMessages(
				user,
				conversationId,
				mode === 'older' ? oldestBeforeSync?.id : undefined,
				requestedLimit,
				{ allowLivePull: false },
			);
			return {
				supported: true,
				items,
				hasMore: Boolean(conversation.hasMoreProviderHistory),
				syncReason: afterCursor ? 'caught_up' : 'empty_provider_page',
				lastProviderSyncAt: new Date(),
			};
		}
		// Persist provider history with bounded concurrency. Sequential hydration
		// performs several database round trips per message and made 30 messages
		// take tens of seconds on a remote database.
		const historyWriteConcurrency = 4;
		for (let index = 0; index < messages.length; index += historyWriteConcurrency) {
			const batch = messages.slice(index, index + historyWriteConcurrency);
			const results = await Promise.allSettled(
				batch.map((item) =>
					// Always bind history to the opened conversation. Provider message
					// chatIds often flip between @lid and @c.us and would otherwise
					// create a twin conversation while the opened one stays empty.
					this.persistMessage(
						conversation.accountId,
						{
							...item,
							chatId: conversation.providerChatId,
						},
						null,
						false,
						{
							emitEvents: false,
						},
					),
				),
			);
			results.forEach((result, offset) => {
				if (result.status !== 'rejected') return;
				const item = batch[offset];
				this.logger.warn(
					`Failed to persist history message ${item?.providerMessageId || '?'} in conversation ${conversationId}: ${
						result.reason instanceof Error ? result.reason.message : String(result.reason)
					}`,
				);
			});
		}
		const newestReliableTimestamp = messages.reduce<Date | null>((latest, item) => {
			if (item.timestampReliable === false) return latest;
			const timestamp = whatsAppTimestampToDate(item.timestamp);
			if (!timestamp?.getTime?.()) return latest;
			return !latest || timestamp.getTime() > latest.getTime() ? timestamp : latest;
		}, null);
		if (
			newestReliableTimestamp &&
			newestReliableTimestamp.getTime() >
				(conversation.lastMessageAt ? new Date(conversation.lastMessageAt).getTime() : 0)
		) {
			await this.conversationRepo.update(conversation.id, {
				lastMessageAt: newestReliableTimestamp,
			});
		}
		const oldestStored = await this.messageRepo.findOne({
			where: { conversationId },
			order: { providerTimestamp: 'ASC' },
		});
		const sortedProvider = [...(messages || [])].sort((a: any, b: any) => {
			const aTime = whatsAppTimestampToDate(a?.timestamp)?.getTime() || 0;
			const bTime = whatsAppTimestampToDate(b?.timestamp)?.getTime() || 0;
			if (aTime !== bTime) return aTime - bTime;
			return String(a?.providerMessageId || '').localeCompare(String(b?.providerMessageId || ''));
		});
		const oldestFromBatch = sortedProvider[0]?.providerMessageId || null;
		// Latest sync must never move the oldest cursor forward; only older sync
		// (or first hydration) may establish how far back we reached.
		const oldest =
			mode === 'older'
				? oldestFromBatch ||
					conversation.oldestProviderCursor ||
					oldestStored?.providerMessageId ||
					null
				: conversation.oldestProviderCursor ||
					oldestStored?.providerMessageId ||
					oldestFromBatch ||
					null;
		const hasMoreProviderHistory =
			mode === 'older'
				? messages.length >= requestedLimit
				: localCount < requestedLimit
					? messages.length >= requestedLimit
					: conversation.hasMoreProviderHistory;
		// Compare with the oldest row from before this page was saved; after saving, the new page
		// is itself the oldest and "did it reach further back" was always false.
		const oldestStoredTs = oldestBeforeSync?.providerTimestamp
			? new Date(oldestBeforeSync.providerTimestamp).getTime()
			: 0;
		const oldestFromProviderTs = (messages || []).reduce((min, item) => {
			const at = item?.timestamp?.getTime?.() || 0;
			return at && (min === 0 || at < min) ? at : min;
		}, 0);
		const olderPageDidExtend =
			!oldestStoredTs ||
			(oldestFromProviderTs > 0 && oldestFromProviderTs < oldestStoredTs - 500);
		// Full provider page ⇒ assume more history exists. Short page that did not
		// move older ⇒ stop. Previously requiring BOTH full-page AND extend flipped
		// hasMore off too early when WhatsApp returned an overlapping window first.
		const nextHasMore =
			mode === 'older'
				? messages.length >= requestedLimit || olderPageDidExtend
				: hasMoreProviderHistory;
		await this.conversationRepo.update(conversation.id, {
			lastProviderSyncAt: new Date(),
			oldestProviderCursor: oldest,
			hasMoreProviderHistory: nextHasMore,
		});
		const items = await this.listMessages(
			user,
			conversationId,
			mode === 'older' ? oldestBeforeSync?.id : undefined,
			requestedLimit,
			{ allowLivePull: false },
		);
		if (items.length) {
			return {
				supported: true,
				items,
				hasMore: nextHasMore,
				syncReason: afterCursor ? 'incremental' : force ? 'forced' : 'full_latest',
				lastProviderSyncAt: new Date(),
			};
		}
		// If DB still empty after persist attempts, serve linked-device payload directly.
		const liveItems = this.mapLiveMessagesForApi(conversationId, messages) as any;
		this.attachSharedContacts(liveItems);
		return {
			supported: true,
			items: liveItems,
			hasMore: nextHasMore,
			source: 'linked_device',
			syncReason: 'linked_device',
			lastProviderSyncAt: new Date(),
		};
	}

	/** Raw SQL runner for the assignee-unread helpers. */
	private readonly runSql = (sql: string, params?: unknown[]) =>
		this.conversationRepo.manager.query(sql, params as any[]);

	/**
	 * Clear the unread this reader owns: the account's when they see the whole account, their
	 * own assignee unread when the chat is theirs. Staff reading never clears the owner's badge.
	 */
	private async clearUnreadForReader(
		conversation: WhatsAppConversation,
		userId: string,
		canSeeAll: boolean,
	): Promise<'account' | 'assignee' | 'both' | null> {
		const isAssignee = Boolean(conversation.assignedUserId) && conversation.assignedUserId === userId;
		if (canSeeAll) await this.conversationRepo.update(conversation.id, { unreadCount: 0 });
		if (isAssignee) await setAssigneeUnread(this.runSql, conversation.id, userId, 0).catch(() => undefined);
		if (canSeeAll && isAssignee) return 'both';
		if (canSeeAll) return 'account';
		return isAssignee ? 'assignee' : null;
	}

	private async markReadAfterReply(
		conversation: WhatsAppConversation,
		account: WhatsAppAccount,
		provider: WhatsAppProvider,
		userId: string,
		canSeeAll = true,
	) {
		const privacy = getWhatsAppPrivacySettings(account);
		// Replying shows the sender the second grey tick held back by "hold delivery tick".
		if (typeof provider.releaseDeliveryReceipts === 'function') {
			await provider.releaseDeliveryReceipts(conversation.providerChatId).catch((error) =>
				this.logger.warn(
					`Could not release delivery receipts for ${conversation.id}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				),
			);
		}
		if (privacy.readReceiptMode !== 'on_reply') return;

		try {
			await provider.markChatRead(conversation.providerChatId);
			const scope = await this.clearUnreadForReader(conversation, userId, canSeeAll);
			this.gateway.emitAccountEvent(
				conversation.accountId,
				'conversation_read',
				{ conversationId: conversation.id, userId, scope },
				this.conversationEventScope(conversation),
			);
		} catch (error) {
			// The outgoing message already succeeded. A receipt failure must not make
			// the frontend retry and accidentally send the message twice.
			this.logger.warn(
				`Could not mark conversation ${conversation.id} read after reply: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
	}

	async markConversationRead(user: User, conversationId: string, manualReceiptRequested = false) {
		const { conversation, accountAccess } = await this.assertConversationVisible(
			user,
			conversationId,
		);
		const privacy = getWhatsAppPrivacySettings(accountAccess.account);
		const shouldSendReceipt =
			accountAccess.canUse &&
			(privacy.readReceiptMode === 'on_open' ||
				(privacy.readReceiptMode === 'manual' && manualReceiptRequested));
		let providerReceiptSent = false;
		if (shouldSendReceipt) {
			const provider = this.providers.getProvider(conversation.accountId);
			if (provider?.getState() === 'connected') {
				try {
					await provider.markChatRead(conversation.providerChatId);
					providerReceiptSent = true;
				} catch (error) {
					this.logger.warn(
						`Could not send WhatsApp read receipt for ${conversationId}: ${
							error instanceof Error ? error.message : String(error)
						}`,
					);
				}
			}
		}
		const scope = await this.clearUnreadForReader(
			conversation,
			user.id,
			this.access.canSeeAllConversations(user, accountAccess),
		);
		this.gateway.emitAccountEvent(
			conversation.accountId,
			'conversation_read',
			{ conversationId, userId: user.id, scope },
			this.conversationEventScope(conversation),
		);
		await this.audit.write({
			actorUserId: user.id,
			accountId: conversation.accountId,
			action: 'whatsapp.conversation.read',
			targetType: 'WhatsAppConversation',
			targetId: conversationId,
			metadata: {
				providerReceiptSent,
				readReceiptMode: privacy.readReceiptMode,
				manualReceiptRequested,
			},
		});
		return {
			ok: true,
			providerReceiptSent,
			readReceiptMode: privacy.readReceiptMode,
		};
	}

	async markConversationUnread(user: User, conversationId: string) {
		const { conversation, accountAccess } = await this.assertConversationVisible(
			user,
			conversationId,
		);
		const canSeeAll = this.access.canSeeAllConversations(user, accountAccess);
		const isAssignee = conversation.assignedUserId === user.id;
		let nextUnread = Math.max(1, Number(conversation.unreadCount) || 0);
		if (canSeeAll) {
			await this.conversationRepo.update(conversationId, { unreadCount: nextUnread });
		}
		let assigneeUnreadCount: number | undefined;
		if (isAssignee) {
			const current = await getAssigneeUnread(this.runSql, conversationId, user.id).catch(() => 0);
			assigneeUnreadCount = await setAssigneeUnread(this.runSql, conversationId, user.id, Math.max(1, current));
			if (!canSeeAll) nextUnread = assigneeUnreadCount;
		}
		if (accountAccess.canUse && canSeeAll) {
			try {
				const provider = this.requireProvider(conversation.accountId);
				if (typeof provider.markChatUnread === 'function') {
					await provider.markChatUnread(conversation.providerChatId);
				}
			} catch (error) {
				this.logger.warn(
					`markConversationUnread provider failed for ${conversationId}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			}
		}
		this.gateway.emitAccountEvent(conversation.accountId, 'conversation_updated', {
			conversationId,
			...(canSeeAll ? { unreadCount: Math.max(1, Number(conversation.unreadCount) || 0) } : {}),
			...(assigneeUnreadCount != null ? { assigneeUnreadCount } : {}),
			userId: user.id,
		});
		return { ok: true, conversationId, unreadCount: nextUnread };
	}

	async listConversationNotes(user: User, conversationId: string) {
		await this.assertConversationVisible(user, conversationId);
		return this.noteRepo.find({
			where: { conversationId },
			relations: ['author'],
			order: { created_at: 'ASC' },
			take: 200,
		});
	}

	async createConversationNote(user: User, conversationId: string, text: string) {
		await this.assertConversationVisible(user, conversationId);
		const trimmed = String(text || '').trim();
		if (!trimmed) throw new BadRequestException('Note text is required');
		if (trimmed.length > 2000) {
			throw new BadRequestException('Note text must be at most 2000 characters');
		}
		const note = await this.noteRepo.save(
			this.noteRepo.create({
				conversationId,
				authorUserId: user.id,
				text: trimmed,
			}),
		);
		return this.noteRepo.findOne({
			where: { id: note.id },
			relations: ['author'],
		});
	}

	async sendText(
		user: User,
		conversationId: string,
		text: string,
		quote?: string | WhatsAppSendQuoteOptions,
		clientMessageId?: string,
		persistClientMessageId?: string,
		mentions?: string[],
	) {
		if (clientMessageId) {
			return this.runIdempotentSend(user.id, conversationId, clientMessageId, () =>
				this.sendText(
					user,
					conversationId,
					text,
					quote,
					undefined,
					clientMessageId,
					mentions,
				),
			);
		}
		const quotedProviderMessageId =
			typeof quote === 'string'
				? quote
				: quote?.quotedProviderMessageId || undefined;
		const storyQuoteId =
			typeof quote === 'object' ? quote?.statusQuote?.statusMessageId || undefined : undefined;
		const { conversation, accountAccess } = await this.assertConversationVisible(
			user,
			conversationId,
		);
		if (!accountAccess.canUse) throw new ForbiddenException('WhatsApp send access denied');
		const provider = await this.providerForSend(conversation.accountId);
		let quoteForProvider: string | WhatsAppSendQuoteOptions | undefined = quote;
		if (quotedProviderMessageId) {
			const quotedRow = await this.messageRepo.findOne({
				where: {
					conversationId,
					providerMessageId: quotedProviderMessageId,
				},
			});
			if (quotedRow) {
				const raw = (quotedRow as any).raw;
				if (
					raw &&
					typeof (provider as any).primeQuotedRaw === 'function'
				) {
					(provider as any).primeQuotedRaw(quotedProviderMessageId, raw);
				}
				quoteForProvider = {
					quotedProviderMessageId,
					embeddedQuote:
						(typeof quote === 'object' && quote?.embeddedQuote) || {
							text: quotedRow.text,
							type: quotedRow.type || 'text',
						},
				};
			}
		}
		const mentionJids =
			conversation.type === WhatsAppConversationType.GROUP
				? sanitizeWhatsAppOutboundMentions(text, mentions)
				: [];
		let result: any;
		try {
			result = await provider.sendText(
				conversation.providerChatId,
				text,
				quoteForProvider,
				mentionJids.length ? { mentions: mentionJids } : undefined,
			);
		} catch (error) {
			// The reason used to vanish into a bare 500 and the chat only showed "Retry".
			// Log what failed, and hand the client a readable, retryable 503.
			const reason = error instanceof Error ? error.message : String(error);
			this.logger.warn(
				`[WA SEND] text failed account=${conversation.accountId} conversation=${conversationId} chars=${text.length} quoted=${Boolean(quotedProviderMessageId)} provider=${provider.getState?.() || '?'}: ${reason}`,
			);
			if (error instanceof HttpException) throw error;
			throw new ServiceUnavailableException(`WhatsApp did not accept the message: ${reason}`.slice(0, 300));
		}
		const id =
			providerMessageId(result) ||
			`local_out_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
		if (!providerMessageId(result)) {
			this.logger.warn(
				`sendText returned without a stable provider id for conversation ${conversationId}; persisting with local fallback id`,
			);
		}
		await this.markReadAfterReply(
			conversation,
			accountAccess.account,
			provider,
			user.id,
			this.access.canSeeAllConversations(user, accountAccess),
		);
		const persisted = await this.persistMessage(
			conversation.accountId,
			{
				providerMessageId: id,
				chatId: conversation.providerChatId,
				fromMe: true,
				type: 'text',
				text,
				timestamp: new Date(),
				timestampReliable: true,
				quotedProviderMessageId: quotedProviderMessageId || storyQuoteId || null,
				raw: result,
			},
			user.id,
			false,
			{ clientMessageId: persistClientMessageId },
		);
		const saved = await this.messageRepo.findOneOrFail({
			where: { id: persisted.id },
			relations: ['attachments', 'senderUser', 'reactions'],
		});
		this.attachReplyPreviews([saved]);
		if (persistClientMessageId) (saved as any).clientMessageId = persistClientMessageId;
		await this.audit.write({
			actorUserId: user.id,
			accountId: conversation.accountId,
			action: 'whatsapp.message.sent',
			targetType: 'WhatsAppMessage',
			targetId: saved.id,
			metadata: { conversationId },
		});
		prepareMessagesForClient([saved]);
		return { ok: true, message: saved, providerResult: { id } };
	}

	/**
	 * A text reply to someone's story. It goes to the poster's chat quoting the story,
	 * which is how WhatsApp itself links the reply to the status.
	 */
	async replyToStatus(
		user: User,
		accountId: string,
		statusId: string,
		text: string,
		clientMessageId?: string,
	) {
		const body = String(text || '').trim();
		if (!body) throw new BadRequestException('Reply text is required');
		if (body.length > 4096) throw new BadRequestException('Reply is too long');
		const target = await this.statusService.resolveStatusInteractionTarget(user, accountId, statusId);
		const conversation = await this.openConversationByChatId(user, accountId, target.ownerJid, {
			title: target.title,
		});
		const sent = await this.sendText(
			user,
			conversation.id,
			body,
			{ statusQuote: target.statusQuote },
			clientMessageId,
		);
		await this.audit.write({
			actorUserId: user.id,
			accountId,
			action: 'whatsapp.status.replied',
			targetType: 'WhatsAppStatus',
			targetId: target.statusId,
			metadata: { conversationId: conversation.id, messageId: sent.message?.id || null },
		});
		return { ...sent, conversationId: conversation.id, conversation };
	}

	private readonly statusReactionsInFlight = new Set<string>();

	/**
	 * One reaction per story: repeating the same emoji is a no-op, a different one is
	 * sent and replaces the stored reaction (WhatsApp delivers each as a story reply).
	 */
	async reactToStatus(user: User, accountId: string, statusId: string, emojiValue: string) {
		const emoji = String(emojiValue || '').trim();
		if (!isStatusReactionText(emoji)) {
			throw new BadRequestException('A story reaction must be a single emoji');
		}
		const target = await this.statusService.resolveStatusInteractionTarget(user, accountId, statusId);
		const statusKey = target.statusQuote.statusMessageId;
		const lockKey = `${accountId}:${statusKey}`;
		if (this.statusReactionsInFlight.has(lockKey)) {
			throw new HttpException('A reaction to this story is already being sent', 409);
		}
		this.statusReactionsInFlight.add(lockKey);
		try {
			const existing = await this.statusService.getOwnStatusReaction(accountId, statusKey);
			if (existing?.emoji === emoji) {
				return { ok: true, duplicate: true, reaction: existing, conversationId: null, message: null };
			}
			const conversation = await this.openConversationByChatId(user, accountId, target.ownerJid, {
				title: target.title,
			});
			const sent = await this.sendText(user, conversation.id, emoji, {
				statusQuote: target.statusQuote,
			});
			const reaction = await this.statusService.saveStatusReaction(
				accountId,
				statusKey,
				'me',
				emoji,
				sent.message?.id || null,
				new Date(),
			);
			await this.audit.write({
				actorUserId: user.id,
				accountId,
				action: 'whatsapp.status.reacted',
				targetType: 'WhatsAppStatus',
				targetId: target.statusId,
				metadata: { conversationId: conversation.id, messageId: sent.message?.id || null },
			});
			return {
				ok: true,
				duplicate: false,
				reaction,
				conversationId: conversation.id,
				conversation,
				message: sent.message,
			};
		} finally {
			this.statusReactionsInFlight.delete(lockKey);
		}
	}

	/** The phone's heart on someone's story: private, no chat message, only the poster sees it. */
	async likeStatus(user: User, accountId: string, statusId: string, liked: boolean) {
		const target = await this.statusService.resolveStatusInteractionTarget(user, accountId, statusId);
		const provider = this.providers.getProvider(accountId);
		if (typeof provider?.likeStatus !== 'function') {
			throw new BadRequestException('Liking stories is not supported on this WhatsApp connection');
		}
		const statusKey = target.statusQuote.statusMessageId;
		const lockKey = `${accountId}:${statusKey}:like`;
		if (this.statusReactionsInFlight.has(lockKey)) {
			throw new HttpException('This story like is already being sent', 409);
		}
		this.statusReactionsInFlight.add(lockKey);
		try {
			const emoji = liked ? STATUS_LIKE_EMOJI : '';
			try {
				await provider.likeStatus(
					target.statusQuote.providerStatusId || statusKey,
					target.statusQuote.ownerJid,
					emoji,
				);
			} catch (error) {
				throw new BadRequestException(
					error instanceof Error ? error.message : 'Could not like this story',
				);
			}
			await this.statusService.recordStatusLike(accountId, statusKey, null, emoji, new Date());
			await this.audit.write({
				actorUserId: user.id,
				accountId,
				action: liked ? 'whatsapp.status.liked' : 'whatsapp.status.unliked',
				targetType: 'WhatsAppStatus',
				targetId: target.statusId,
				metadata: {},
			});
			return { ok: true, liked };
		} finally {
			this.statusReactionsInFlight.delete(lockKey);
		}
	}

	/** Single-emoji story replies are reactions: from contacts on our stories, or ours from the phone. */
	private async recordStatusReactionFromMessage(
		accountId: string,
		normalized: NormalizedWhatsAppMessage,
		messageId?: string | null,
	) {
		const quote = statusQuoteFromContextInfo(baileysContextInfo(normalized?.raw));
		if (!quote || !isStatusReactionText(normalized?.text)) return;
		const actorKey = normalized.fromMe
			? 'me'
			: statusActorKey(normalized.senderWaId || normalized.chatId);
		if (!actorKey) return;
		await this.statusService
			.saveStatusReaction(
				accountId,
				quote.statusMessageId,
				actorKey,
				String(normalized.text || '').trim(),
				messageId || null,
				normalized.timestamp || new Date(),
			)
			.catch((error) =>
				this.logger.warn(
					`Story reaction persist failed for ${accountId}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				),
			);
	}

	async sendContact(
		user: User,
		conversationId: string,
		contact: { displayName: string; phoneNumber: string; waId?: string },
	) {
		const { conversation, accountAccess } = await this.assertConversationVisible(
			user,
			conversationId,
		);
		if (!accountAccess.canUse) throw new ForbiddenException('WhatsApp send access denied');
		const provider = await this.providerForSend(conversation.accountId);
		if (typeof provider.sendContact !== 'function') {
			throw new BadRequestException('Contact send is not supported by this provider');
		}
		const displayName = String(contact?.displayName || '').trim() || 'Contact';
		const phoneNumber = String(contact?.phoneNumber || contact?.waId || '').trim();
		if (!phoneNumber) throw new BadRequestException('Contact phone number is required');
		const result = await provider.sendContact(conversation.providerChatId, {
			displayName,
			phoneNumber,
			waId: contact?.waId,
		});
		const id =
			providerMessageId(result) ||
			`local_out_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
		const persisted = await this.persistMessage(
			conversation.accountId,
			{
				providerMessageId: id,
				chatId: conversation.providerChatId,
				fromMe: true,
				type: 'contact',
				text: displayName,
				timestamp: new Date(),
				timestampReliable: true,
				raw: {
					...(result && typeof result === 'object' ? result : {}),
					contact: { displayName, phoneNumber, waId: contact?.waId || null },
				},
			},
			user.id,
			false,
		);
		const saved = await this.messageRepo.findOneOrFail({
			where: { id: persisted.id },
			relations: ['attachments', 'senderUser', 'reactions'],
		});
		prepareMessagesForClient([saved]);
		return { ok: true, message: saved };
	}

	async editMessageText(user: User, conversationId: string, messageId: string, text: string) {
		const { conversation, accountAccess } = await this.assertConversationVisible(
			user,
			conversationId,
		);
		if (!accountAccess.canUse) throw new ForbiddenException('WhatsApp send access denied');
		const trimmed = String(text || '').trim();
		if (!trimmed) throw new BadRequestException('Message text is required');
		const message = await this.messageRepo.findOne({
			where: { id: messageId, conversationId },
		});
		if (!message) throw new BadRequestException('Message not found');
		if (message.direction !== WhatsAppMessageDirection.OUTBOUND) {
			throw new ForbiddenException('Only your messages can be edited');
		}
		if (String(message.type || '').toLowerCase() !== 'text') {
			throw new BadRequestException('Only text messages can be edited');
		}
		// WhatsApp drops edits of older messages without an error, so the CRM showed an edit the
		// phone never got. Refuse instead of pretending it worked.
		if (!isWithinWhatsAppEditWindow(message.providerTimestamp)) {
			throw new BadRequestException(
				`WhatsApp only lets you edit a message within ${WHATSAPP_EDIT_WINDOW_MINUTES} minutes of sending it.`,
			);
		}
		const provider = this.requireProvider(conversation.accountId);
		if (typeof provider.editText !== 'function') {
			throw new BadRequestException('Edit is not supported by this provider');
		}
		await provider.editText(message.providerMessageId, trimmed, {
			key: (message as any).raw?.key || null,
			chatId: conversation.providerChatId,
		});
		const editedAt = new Date();
		// Re-read: the provider echo of this edit may already have been persisted.
		const current = await this.messageRepo.findOne({
			where: { id: message.id },
			select: ['id', 'editHistory'],
		});
		const editHistory = appendWhatsAppEditHistory(current?.editHistory ?? message.editHistory, {
			previousText: message.text,
			text: trimmed,
			editedAt,
			by: 'staff',
		});
		await this.messageRepo.update(message.id, {
			text: trimmed,
			editedAt,
			...(editHistory ? { editHistory } : {}),
		} as any);
		const saved = await this.messageRepo.findOneOrFail({
			where: { id: message.id },
			relations: ['attachments', 'senderUser', 'reactions'],
		});
		prepareMessagesForClient([saved]);
		this.gateway.emitConversationEvent(
			conversationId,
			'message_updated',
			{ conversationId, message: saved },
			conversation.accountId,
			this.conversationEventScope(conversation),
		);
		return { ok: true, message: saved };
	}

	async sendMedia(
		user: User,
		conversationId: string,
		input: {
			type: string;
			fileId: string;
			/** Original name the user picked; the stored file has an internal unique name. */
			fileName?: string | null;
			caption?: string;
			quotedProviderMessageId?: string;
			embeddedQuote?: WhatsAppEmbeddedQuote;
			clientMessageId?: string;
			persistClientMessageId?: string;
		},
	) {
		if (input.clientMessageId) {
			const { clientMessageId, persistClientMessageId: _ignored, ...singleSendInput } = input as any;
			return this.runIdempotentSend(user.id, conversationId, clientMessageId, () =>
				this.sendMedia(user, conversationId, {
					...singleSendInput,
					persistClientMessageId: clientMessageId,
				}),
			);
		}
		const { conversation, accountAccess } = await this.assertConversationVisible(
			user,
			conversationId,
		);
		if (!accountAccess.canUse) throw new ForbiddenException('WhatsApp send access denied');
		const root = path.resolve(
			process.env.WHATSAPP_MEDIA_ROOT || path.join(process.cwd(), 'storage', 'whatsapp-media'),
		);
		const normalizedFileId = String(input.fileId || '').replace(/\\/g, '/');
		if (!normalizedFileId || normalizedFileId.includes('..')) {
			throw new BadRequestException('Invalid WhatsApp media identifier');
		}
		const absolutePath = path.normalize(path.resolve(root, normalizedFileId));
		const allowedUploadRoot = path.normalize(
			path.join(root, 'outgoing', String(conversation.accountId), String(user.id)),
		);
		if (
			absolutePath !== allowedUploadRoot &&
			!absolutePath.startsWith(`${allowedUploadRoot}${path.sep}`)
		) {
			throw new BadRequestException(
				'Uploaded media does not match this conversation account. Re-select the chat and try again.',
			);
		}
		await fs.access(absolutePath);
		const provider = await this.providerForSend(conversation.accountId);
		let mimeGuess =
			guessMimeFromPath(absolutePath, input.type) ||
			(input.type === 'voice' || input.type === 'audio' ? 'audio/ogg; codecs=opus' : null);
		let sendPath = absolutePath;
		// Voice notes keep the storage name: its `voice-<n>s` tag carries the duration.
		let sendFileName =
			input.type === 'voice'
				? path.basename(absolutePath)
				: resolveOutgoingDisplayFileName({
						requested: input.fileName,
						storagePath: absolutePath,
						type: input.type,
					});
		let durablePath = absolutePath;
		if (input.type === 'voice') {
			const alreadyValid = await isValidWhatsAppVoiceOggFile(absolutePath).catch(() => false);
			if (alreadyValid) {
				sendPath = absolutePath;
				durablePath = absolutePath;
				sendFileName = path.basename(absolutePath);
				mimeGuess = WHATSAPP_VOICE_MIME;
			} else {
			try {
				const converted = await ensureWhatsAppVoiceOgg(absolutePath, {
					mimeType: mimeGuess,
					fileName: sendFileName,
				});
				const committed = await commitConvertedVoiceOgg(converted.filePath, absolutePath);
				await converted.cleanup?.();
				sendPath = committed.sendPath;
				durablePath = committed.sendPath;
				sendFileName = committed.fileName;
				mimeGuess = converted.mimeType;
			} catch (error) {
				const detail =
					error instanceof Error ? error.message : String(error || 'Voice conversion failed');
				throw new BadRequestException(
					`Could not prepare voice note for WhatsApp (${detail}). Ensure FFmpeg is installed on the server.`,
				);
			}
			}
		}
		let result: unknown;
		try {
			if (input.quotedProviderMessageId) {
				const quotedRow = await this.messageRepo.findOne({
					where: {
						conversationId,
						providerMessageId: input.quotedProviderMessageId,
					},
				});
				const raw = (quotedRow as any)?.raw;
				if (raw && typeof (provider as any).primeQuotedRaw === 'function') {
					(provider as any).primeQuotedRaw(input.quotedProviderMessageId, raw);
				}
			}
			result = await provider.sendMedia(conversation.providerChatId, sendPath, {
				caption: input.caption,
				fileName: sendFileName,
				isVoice: input.type === 'voice',
				isSticker: input.type === 'sticker',
				mimeType: mimeGuess,
				voiceAlreadyConverted: input.type === 'voice',
				quotedProviderMessageId: input.quotedProviderMessageId,
				embeddedQuote: input.embeddedQuote,
			});
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error || 'unknown provider error');
			throw new BadGatewayException(
				detail.startsWith('Failed to send WhatsApp media')
					? detail
					: `Failed to send WhatsApp media: ${detail}`,
			);
		}
		const id =
			providerMessageId(result) ||
			`local_out_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
		if (!providerMessageId(result)) {
			this.logger.warn(
				`sendMedia returned without a stable provider id for conversation ${conversationId}; persisting with local fallback id`,
			);
		}
		await this.markReadAfterReply(
			conversation,
			accountAccess.account,
			provider,
			user.id,
			this.access.canSeeAllConversations(user, accountAccess),
		);
		// WhatsApp already has the message from here on. A local step that fails below (the
		// upload removed by the browser that gave up waiting, a copy that cannot be written)
		// must not answer "failed": the person would see Retry on a message that was sent.
		const stat = await fs.stat(durablePath).catch((error) => {
			this.logger.warn(
				`Sent media ${id} but its local file is gone (${error instanceof Error ? error.message : String(error)}); saving it without a local copy`,
			);
			return null;
		});
		const attachmentType =
			input.type === 'voice' ? 'ptt' : input.type === 'audio' ? 'audio' : input.type;
		const saved = await this.persistMessage(
			conversation.accountId,
			{
				providerMessageId: id,
				chatId: conversation.providerChatId,
				fromMe: true,
				type: attachmentType,
				text: input.caption || null,
				timestamp: new Date(),
				timestampReliable: true,
				quotedProviderMessageId: input.quotedProviderMessageId || null,
				attachments: [
					{
						type: attachmentType,
						mimeType: mimeGuess,
						fileName: sendFileName,
						fileSizeBytes: stat?.size ?? null,
						providerMediaId: id,
					},
				],
				raw: result,
			},
			user.id,
			false,
			{ clientMessageId: input.persistClientMessageId },
		);
		if (input.persistClientMessageId) {
			(saved as any).clientMessageId = input.persistClientMessageId;
		}
		// Always bind a durable copy — upsert may have created the row first, and the
		// outgoing upload path must not be the only copy (FE / cleanup can remove it).
		if (stat) {
			await this.bindOutboundLocalAttachment({
				accountId: conversation.accountId,
				providerMessageId: id,
				messageId: saved.id,
				sourcePath: durablePath,
				mimeType: mimeGuess,
				attachmentType,
				fileName: sendFileName,
				fileSizeBytes: stat.size,
			}).catch((error) =>
				this.logger.warn(
					`Sent media ${id} but could not keep a local copy: ${error instanceof Error ? error.message : String(error)}`,
				),
			);
		}
		const refreshed = await this.messageRepo.findOne({
			where: { id: saved.id },
			relations: ['attachments', 'senderUser'],
		});
		const outbound = refreshed || saved;
		this.attachReplyPreviews([outbound]);
		await this.audit
			.write({
				actorUserId: user.id,
				accountId: conversation.accountId,
				action: 'whatsapp.message.media_sent',
				targetType: 'WhatsAppMessage',
				targetId: saved.id,
				metadata: { conversationId, type: input.type },
			})
			.catch((error) =>
				this.logger.warn(
					`Could not audit sent media ${id}: ${error instanceof Error ? error.message : String(error)}`,
				),
			);
		prepareMessagesForClient([outbound]);
		return { ok: true, message: outbound, providerResult: { id } };
	}

	private async bindOutboundLocalAttachment(input: {
		accountId: string;
		providerMessageId: string;
		messageId: string;
		sourcePath: string;
		mimeType?: string | null;
		attachmentType: string;
		fileName: string;
		fileSizeBytes: number;
	}) {
		const root = path.resolve(
			process.env.WHATSAPP_MEDIA_ROOT || path.join(process.cwd(), 'storage', 'whatsapp-media'),
		);
		const accountFolder = path.join(root, input.accountId);
		await fs.mkdir(accountFolder, { recursive: true });
		let attachment =
			(await this.attachmentRepo.find({ where: { messageId: input.messageId } }))?.[0] || null;
		if (!attachment) {
			const message = await this.messageRepo.findOne({
				where: {
					accountId: input.accountId,
					providerMessageId: input.providerMessageId,
				},
				relations: ['attachments'],
			});
			attachment = message?.attachments?.[0] || null;
			if (!attachment && message) {
				attachment = await this.attachmentRepo.save(
					this.attachmentRepo.create({
						messageId: message.id,
						type: input.attachmentType,
						mimeType: input.mimeType || null,
						fileName: input.fileName,
						fileSizeBytes: String(input.fileSizeBytes),
						providerMediaId: input.providerMessageId,
						storagePath: null,
						downloadStatus: 'pending',
					}),
				);
			}
		}
		if (!attachment) return;
		const safeName = `${attachment.id}-${toSafeMediaFileName(input.fileName)}`;
		const durablePath = path.resolve(accountFolder, safeName);
		if (!durablePath.startsWith(`${accountFolder}${path.sep}`)) {
			throw new Error('Invalid media storage path');
		}
		await fs.copyFile(input.sourcePath, durablePath);
		let mimeType = input.mimeType || attachment.mimeType || null;
		try {
			const bytes = await readFileHeader(durablePath, MEDIA_HEADER_BYTES);
			mimeType =
				sniffVideoMime(bytes) ||
				sniffImageMime(bytes) ||
				sniffAudioMime(bytes) ||
				mimeType ||
				guessMimeFromPath(durablePath, input.attachmentType);
		} catch {
			/* keep prior mime */
		}
		attachment.storagePath = path.relative(process.cwd(), durablePath).replace(/\\/g, '/');
		attachment.downloadStatus = 'downloaded';
		attachment.mimeType = mimeType;
		attachment.type = input.attachmentType || attachment.type;
		attachment.fileName = input.fileName || attachment.fileName;
		attachment.fileSizeBytes = String(input.fileSizeBytes);
		attachment.providerMediaId = input.providerMessageId;
		await this.attachmentRepo.save(attachment);
		const message = await this.messageRepo.findOne({
			where: { id: attachment.messageId },
		});
		if (message) {
			(attachment as any).message = message;
			this.emitAttachmentReady(attachment, true);
		}
	}

	async listGroups(user: User, accountId: string) {
		const accountAccess = await this.access.getAccountAccess(user, accountId);
		if (!accountAccess.canView) throw new ForbiddenException('WhatsApp account access denied');
		const groups = await this.groupRepo.find({
			where: { accountId },
			relations: ['participants'],
			order: { subject: 'ASC' },
			take: 500,
		});
		const canSeeAll = this.access.canSeeAllConversations(user, accountAccess);
		const conversations = groups.length
			? await this.conversationRepo
					.createQueryBuilder('conversation')
					.where('conversation.accountId = :accountId', { accountId })
					.andWhere('conversation.groupId IN (:...groupIds)', {
						groupIds: groups.map((group) => group.id),
					})
					.andWhere(
						canSeeAll ? '1 = 1' : 'conversation.assignedUserId = :userId',
						canSeeAll ? {} : { userId: user.id },
					)
					.getMany()
			: [];
		const conversationByGroup = new Map(
			conversations.map((conversation) => [conversation.groupId, conversation.id]),
		);
		// Assigned-only staff see just the groups whose chat is assigned to them.
		const visibleGroups = canSeeAll
			? groups
			: groups.filter((group) => conversationByGroup.has(group.id));
		return visibleGroups.map((group) => ({
			...group,
			conversationId: conversationByGroup.get(group.id) || null,
		}));
	}

	async getGroupDetails(user: User, accountId: string, groupId: string, refresh = false) {
		const accountAccess = await this.access.getAccountAccess(user, accountId);
		if (!accountAccess.canView) throw new ForbiddenException('WhatsApp account access denied');
		let group = await this.groupRepo.findOne({
			where: { id: groupId, accountId },
			relations: ['participants'],
		});
		if (!group) throw new NotFoundException('WhatsApp group not found');

		if (refresh) {
			const provider = this.requireProvider(accountId);
			if (provider.capabilities.groupParticipants) {
				try {
					await this.syncGroupMetadata(provider, accountId, group.waId);
				} catch {
					// Return stored details when WhatsApp cannot refresh participants.
				}
			}
			try {
				const providerGroups = (await (provider as any).getGroups?.()) || [];
				const providerGroup = providerGroups.find(
					(item: any) => waId(item) === group!.waId || waId(item?.id) === group!.waId,
				);
				if (providerGroup) {
					await this.groupRepo.update(group.id, {
						subject:
							providerGroup?.name ||
							providerGroup?.subject ||
							providerGroup?.formattedTitle ||
							group.subject,
						description:
							providerGroup?.groupMetadata?.desc || providerGroup?.description || group.description,
						ownerWaId:
							waId(providerGroup?.groupMetadata?.owner) ||
							waId(providerGroup?.owner) ||
							group.ownerWaId,
					});
				}
			} catch {
				// Participant details are still useful when full group metadata is unavailable.
			}
			group = await this.groupRepo.findOneOrFail({
				where: { id: groupId, accountId },
				relations: ['participants'],
			});
		}

		const canSeeAll = this.access.canSeeAllConversations(user, accountAccess);
		const conversationQuery = this.conversationRepo
			.createQueryBuilder('conversation')
			.where('conversation.accountId = :accountId', { accountId })
			.andWhere('conversation.groupId = :groupId', { groupId });
		if (!canSeeAll) {
			conversationQuery.andWhere('conversation.assignedUserId = :userId', {
				userId: user.id,
			});
		}
		const conversation = await conversationQuery.getOne();
		if (!canSeeAll && !conversation) throw new NotFoundException('WhatsApp group not found');
		const participants = await this.describeGroupParticipants(accountId, group.participants || []);
		return { ...group, participants, conversationId: conversation?.id || null };
	}

	/**
	 * Members as people: newer groups list them by a hidden WhatsApp id (…@lid), not a phone
	 * number, and the stored rows keep only that id. Resolve each one's number (the provider's
	 * LID map, or a contact saved under the id), then their name and photo from the contacts.
	 * `phoneNumber` is digits only, or null when WhatsApp has not told us the number.
	 */
	private async describeGroupParticipants(accountId: string, participants: WhatsAppGroupParticipant[]) {
		if (!participants.length) return participants;
		const provider: any = this.providers.getProvider(accountId);
		const ids = [...new Set(participants.map((p) => p.waId).filter(Boolean))];
		const savedUnderId = ids.length
			? await this.contactRepo.find({ where: { accountId, waId: In(ids) } })
			: [];
		const contactById = new Map(savedUnderId.map((c) => [c.waId, c]));
		const phoneById = new Map<string, string | null>();
		for (const id of ids) {
			const fromProvider =
				typeof provider?.phoneForWaId === 'function' ? provider.phoneForWaId(id) : null;
			const fromContact = String(contactById.get(id)?.phoneNumber || '').replace(/\D/g, '');
			phoneById.set(id, phoneFromWaId(id) || fromProvider || fromContact || null);
		}
		const digits = [...new Set([...phoneById.values()].filter((d): d is string => Boolean(d)))];
		const savedUnderPhone = digits.length
			? await this.contactRepo
					.createQueryBuilder('c')
					.where('c.account_id = :accountId', { accountId })
					.andWhere(`regexp_replace(coalesce(c.phone_number, ''), '\\D', '', 'g') IN (:...digits)`, {
						digits,
					})
					.getMany()
			: [];
		const contactByPhone = new Map<string, WhatsAppContact>();
		for (const contact of savedUnderPhone) {
			const key = String(contact.phoneNumber || '').replace(/\D/g, '');
			// prefer the contact that has a real name
			if (key && (!contactByPhone.has(key) || contact.name)) contactByPhone.set(key, contact);
		}
		const goodName = (contact?: WhatsAppContact | null) => {
			if (!contact) return null;
			const label = preferWhatsAppContactName(contact.name, null, contact.waId, contact.phoneNumber);
			return label && !isWeakWhatsAppContactName(label, contact.waId, contact.phoneNumber) ? label : null;
		};
		return participants.map((participant) => {
			const phone = phoneById.get(participant.waId) || null;
			const byPhone = phone ? contactByPhone.get(phone) : undefined;
			const byId = contactById.get(participant.waId);
			const providerName =
				typeof provider?.nameForWaId === 'function' ? provider.nameForWaId(participant.waId) : null;
			const displayName =
				participant.displayName ||
				goodName(byPhone) ||
				goodName(byId) ||
				(providerName && !isWeakWhatsAppContactName(providerName, participant.waId, phone)
					? providerName
					: null);
			return {
				...participant,
				displayName,
				phoneNumber: phone,
				avatarUrl: byPhone?.avatarUrl || byId?.avatarUrl || null,
			};
		});
	}

	async tryDownloadAttachmentQuiet(user: User, attachmentId: string) {
		try {
			return await this.downloadAttachment(user, attachmentId);
		} catch {
			return null;
		}
	}

	/** Media that is not on disk is pulled through the single linked WhatsApp Web
	 *  page. Concurrent requests for the same attachment (chat reopened, retry,
	 *  bulk download) share one download instead of queueing duplicate work. */
	/**
	 * Re-send an existing video attachment's audio track as a WhatsApp voice note.
	 * FFmpeg strips the video server-side and the result goes through the normal
	 * `sendMedia` voice path, so PTT conversion, waveform and duration stay in one
	 * place instead of being reimplemented in the browser.
	 */
	async sendVideoAsVoice(
		user: User,
		conversationId: string,
		attachmentId: string,
		options: { clientMessageId?: string } = {},
	) {
		const { accountAccess } = await this.assertConversationVisible(user, conversationId);
		if (!accountAccess.canUse) throw new ForbiddenException('WhatsApp send access denied');

		const attachment = await this.assertAttachmentVisible(user, attachmentId);
		if (!['video', 'audio', 'document'].includes(String(attachment.type || '').toLowerCase())) {
			throw new BadRequestException('Only video or audio attachments can be sent as a voice note');
		}

		const source = await this.resolveAttachmentFile(user, attachmentId);
		const converted = await ensureWhatsAppVoiceOgg(source.absolutePath, {
			mimeType: source.mimeType,
			fileName: source.fileName,
		}).catch((error) => {
			const detail = error instanceof Error ? error.message : String(error);
			throw new BadRequestException(
				`Could not extract audio from this video (${detail}). Ensure FFmpeg is installed on the server.`,
			);
		});

		try {
			return await this.sendVoiceFromFile(user, conversationId, converted.filePath, {
				clientMessageId: options.clientMessageId,
			});
		} finally {
			await converted.cleanup?.();
		}
	}

	/**
	 * Send an already-encoded OGG/Opus file as a voice note.
	 *
	 * `sendMedia` only accepts paths inside the caller's outgoing folder, so the
	 * file is copied there first. Callers keep ownership of their own temp file.
	 */
	async sendVoiceFromFile(
		user: User,
		conversationId: string,
		filePath: string,
		options: { seconds?: number; clientMessageId?: string } = {},
	) {
		const seconds =
			options.seconds && options.seconds > 0
				? Math.round(options.seconds)
				: Math.max(1, Math.round(await probeAudioSeconds(filePath)) || 1);
		return this.sendMediaFromFile(user, conversationId, filePath, {
			type: 'voice',
			fileName: `voice-${seconds}s.ogg`,
			clientMessageId: options.clientMessageId,
		});
	}

	/**
	 * Send any file that already exists on the server as a WhatsApp message.
	 *
	 * `sendMedia` only accepts paths inside the caller's outgoing folder, so the file
	 * is copied there first. The caller keeps ownership of the source file — this is
	 * what lets the saved-media library re-send the same item repeatedly.
	 */
	async sendMediaFromFile(
		user: User,
		conversationId: string,
		filePath: string,
		options: { type: string; fileName?: string; clientMessageId?: string },
	) {
		const { conversation, accountAccess } = await this.assertConversationVisible(
			user,
			conversationId,
		);
		if (!accountAccess.canUse) throw new ForbiddenException('WhatsApp send access denied');

		const root = path.resolve(
			process.env.WHATSAPP_MEDIA_ROOT || path.join(process.cwd(), 'storage', 'whatsapp-media'),
		);
		const outgoingDir = path.join(root, 'outgoing', String(conversation.accountId), String(user.id));
		await fs.mkdir(outgoingDir, { recursive: true });

		const extension = path.extname(options.fileName || filePath) || '';
		const safeBase = path
			.basename(options.fileName || filePath, extension)
			.replace(/[^a-zA-Z0-9._-]/g, '_')
			.slice(0, 60);
		const outgoingPath = path.join(
			outgoingDir,
			`${safeBase || 'media'}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${extension}`,
		);
		await fs.copyFile(filePath, outgoingPath);

		try {
			return await this.sendMedia(user, conversationId, {
				type: options.type as any,
				fileId: path.relative(root, outgoingPath).replace(/\\/g, '/'),
				fileName: options.fileName,
				clientMessageId: options.clientMessageId,
			});
		} catch (error) {
			await fs.rm(outgoingPath, { force: true }).catch(() => undefined);
			throw error;
		}
	}

	/**
	 * Access check only — no bytes. Lets the signed-URL routes authorise without
	 * paying for a full provider download first.
	 */
	async assertAttachmentVisible(user: User, attachmentId: string) {
		const attachment = await this.attachmentRepo.findOne({
			where: { id: attachmentId },
			relations: ['message'],
		});
		if (!attachment) throw new NotFoundException('WhatsApp attachment not found');
		await this.assertConversationVisible(user, attachment.message.conversationId);
		return attachment;
	}

	/**
	 * Batch form of {@link assertAttachmentVisible}: one attachment query and one
	 * visibility check per distinct conversation (a screenful of media is usually a
	 * single chat). Missing or hidden attachments are left out of the result.
	 */
	async visibleAttachmentsById(user: User, attachmentIds: string[]) {
		const visible = new Map<string, WhatsAppMessageAttachment>();
		const ids = attachmentIds.filter((id) => /^[0-9a-f-]{36}$/i.test(id));
		if (!ids.length) return visible;
		const attachments = await this.attachmentRepo.find({
			where: { id: In(ids) },
			relations: ['message'],
		});
		const conversationIds = [
			...new Set(attachments.map((item) => item.message?.conversationId).filter(Boolean)),
		] as string[];
		const allowed = new Set<string>();
		await Promise.all(
			conversationIds.map((conversationId) =>
				this.assertConversationVisible(user, conversationId).then(
					() => allowed.add(conversationId),
					() => undefined,
				),
			),
		);
		for (const attachment of attachments) {
			if (allowed.has(attachment.message?.conversationId)) visible.set(attachment.id, attachment);
		}
		return visible;
	}

	/**
	 * Fire-and-forget pull so the file is already on disk by the time the browser
	 * issues its first Range request. Callers must not await this. Pass the
	 * attachment from `assertAttachmentVisible` to skip already-cached media —
	 * otherwise a batch of 60 signed URLs re-stats 60 files for nothing.
	 */
	private assertNotViewOnce(message: { raw?: unknown } | null | undefined) {
		if (message && isWhatsAppViewOnceRaw(message.raw)) {
			throw new ForbiddenException('View once media can only be opened on the phone');
		}
	}

	warmAttachment(user: User, attachmentId: string, attachment?: WhatsAppMessageAttachment) {
		if (attachment?.storagePath && attachment.downloadStatus === 'downloaded') return;
		// Prefetch for whatever the chat rendered: expired media waits for an explicit open.
		void this.downloadAttachment(user, attachmentId, { allowPhoneRequest: false }).catch(
			() => undefined,
		);
	}

	async downloadAttachment(
		user: User,
		attachmentId: string,
		options: { allowPhoneRequest?: boolean } = {},
	) {
		const attachment = await this.attachmentRepo.findOne({
			where: { id: attachmentId },
			relations: ['message'],
		});
		if (!attachment) throw new NotFoundException('WhatsApp attachment not found');
		await this.assertConversationVisible(user, attachment.message.conversationId);
		this.assertNotViewOnce(attachment.message);
		const inFlight = this.attachmentDownloads.get(attachmentId);
		if (inFlight) return inFlight;
		this.clearScheduledMediaRetry(attachmentId);
		this.mediaDownloadGaveUp.delete(attachmentId);
		this.mediaDownloadAttempts.delete(attachmentId);
		const download = this.downloadAttachmentInternal(attachment, {
			allowPhoneRequest: options.allowPhoneRequest !== false,
		}).finally(() => {
			this.attachmentDownloads.delete(attachmentId);
		});
		this.attachmentDownloads.set(attachmentId, download);
		return download;
	}

	/** A socket blip must not leave media dead-lettered. One fresh cycle after reconnect. */
	private async retryFailedMediaAfterReconnect() {
		const ids = [...this.mediaDownloadGaveUp].slice(0, 40);
		if (!ids.length) return;
		this.mediaDownloadGaveUp.clear();
		this.mediaDownloadAttempts.clear();
		for (const id of ids) {
			const attachment = await this.attachmentRepo
				.findOne({ where: { id }, relations: ['message'] })
				.catch(() => null);
			if (!attachment?.message) continue;
			if (attachment.downloadStatus === 'downloaded' && attachment.storagePath) continue;
			this.scheduleMediaRetry(attachment, 1);
		}
	}

	private clearScheduledMediaRetry(attachmentId: string) {
		const timer = this.mediaRetryTimers.get(attachmentId);
		if (timer) clearTimeout(timer);
		this.mediaRetryTimers.delete(attachmentId);
	}

	private scheduleMediaRetry(attachment: WhatsAppMessageAttachment, attempt: number) {
		if (this.mediaRetryTimers.has(attachment.id) || this.mediaDownloadGaveUp.has(attachment.id)) {
			return;
		}
		const delay = mediaDownloadRetryDelayMs(attempt);
		const timer = setTimeout(() => {
			this.mediaRetryTimers.delete(attachment.id);
			if (this.mediaDownloadGaveUp.has(attachment.id)) return;
			if (this.attachmentDownloads.has(attachment.id)) return;
			const download = this.downloadAttachmentInternal(attachment, {
				reconnectWaitMs: 0,
				background: true,
			})
				.catch(() => undefined)
				.finally(() => {
					this.attachmentDownloads.delete(attachment.id);
				});
			this.attachmentDownloads.set(attachment.id, download);
		}, delay);
		timer.unref?.();
		this.mediaRetryTimers.set(attachment.id, timer);
	}

	private async downloadAttachmentInternal(
		attachment: WhatsAppMessageAttachment,
		options: {
			reconnectWaitMs?: number;
			background?: boolean;
			/** A user asked for this file; expired media may be re-uploaded by the phone. */
			allowPhoneRequest?: boolean;
		} = {},
	) {
		if (options.background && this.mediaDownloadGaveUp.has(attachment.id)) {
			return { ok: false, supported: true };
		}
		const debugMedia = process.env.WHATSAPP_MEDIA_DEBUG === '1';
		const started = Date.now();
		const reconnectWaitMs = Number.isFinite(options.reconnectWaitMs)
			? Math.max(0, Number(options.reconnectWaitMs))
			: 8_000;
		const logStep = (step: string) => {
			if (!debugMedia) return;
			this.logger.log(
				`[media-debug] ${String(attachment.id).slice(0, 8)}… ${step} +${Date.now() - started}ms`,
			);
		};
		logStep('start');
		const fresh = await this.attachmentRepo.findOne({
			where: { id: attachment.id },
			relations: ['message'],
		});
		if (fresh?.message) attachment = fresh;
		if (isWhatsAppViewOnceRaw(attachment.message?.raw)) {
			return { ok: false, supported: false, viewOnce: true };
		}

		if (attachment.storagePath && attachment.downloadStatus === 'downloaded') {
			const cachedPath = path.resolve(process.cwd(), attachment.storagePath);
			try {
				const audioType = ['audio', 'ptt', 'voice'].includes(
					String(attachment.type || '').toLowerCase(),
				);
				if (audioType) {
					const cachedBuffer = await readFileHeader(cachedPath, MEDIA_HEADER_BYTES);
					if (!isValidAudioBuffer(cachedBuffer, attachment.mimeType)) {
						throw new Error('Cached audio is invalid');
					}
					const sniffedMime =
						sniffAudioMime(cachedBuffer) ||
						guessMimeFromPath(cachedPath, attachment.type);
					if (sniffedMime && sniffedMime !== attachment.mimeType) {
						attachment.mimeType = sniffedMime;
						await this.attachmentRepo.save(attachment);
					}
				} else {
					// Images/video/docs: existence + size only (avoid reading whole file into RAM).
					const stats = await fs.stat(cachedPath);
					if (!stats.isFile() || stats.size <= 0) {
						throw new Error('Cached media is missing');
					}
					const kind = String(attachment.type || '').toLowerCase();
					if (kind === 'video' || kind === 'image' || kind === 'sticker') {
						const head = Buffer.alloc(16);
						const handle = await fs.open(cachedPath, 'r');
						try {
							await handle.read(head, 0, 16, 0);
						} finally {
							await handle.close();
						}
						if (kind === 'video' && !sniffVideoMime(head) && sniffImageMime(head)) {
							throw new Error('Cached video is a thumbnail');
						}
						const expectedBytes =
							Number(baileysRawMediaNode((attachment.message as any)?.raw)?.fileLength) ||
							Number(attachment.fileSizeBytes) ||
							0;
						if (
							kind === 'image' &&
							isIncompleteChatImageDownload(stats.size, {
								type: kind,
								mimeType: attachment.mimeType,
								fileSizeBytes: expectedBytes || attachment.fileSizeBytes,
							})
						) {
							throw new Error('Cached image is a thumbnail');
						}
						if (
							!attachment.mimeType ||
							String(attachment.mimeType).includes('octet-stream')
						) {
							const sniffedMime =
								(kind === 'video' ? sniffVideoMime(head) : sniffImageMime(head)) ||
								guessMimeFromPath(cachedPath, attachment.type);
							if (sniffedMime && sniffedMime !== attachment.mimeType) {
								attachment.mimeType = sniffedMime;
								await this.attachmentRepo.save(attachment);
							}
						}
					} else if (!attachment.mimeType || String(attachment.mimeType).includes('octet-stream')) {
						const head = Buffer.alloc(64);
						const handle = await fs.open(cachedPath, 'r');
						try {
							await handle.read(head, 0, 64, 0);
						} finally {
							await handle.close();
						}
						const sniffedMime =
							sniffImageMime(head) || guessMimeFromPath(cachedPath, attachment.type);
						if (sniffedMime && sniffedMime !== attachment.mimeType) {
							attachment.mimeType = sniffedMime;
							await this.attachmentRepo.save(attachment);
						}
					}
				}
				logStep(`cache-hit path=${attachment.storagePath}`);
				return {
					ok: true,
					path: attachment.storagePath,
					url: `/api/v1/whatsapp/attachments/${attachment.id}/content`,
					cached: true,
					mimeType: attachment.mimeType,
					type: attachment.type,
				};
			} catch {
				await fs.rm(cachedPath, { force: true }).catch(() => {});
				attachment.storagePath = null;
				attachment.downloadStatus = 'pending';
				await this.attachmentRepo.save(attachment);
				logStep('cache-invalid');
			}
		}
		const provider = await this.ensureProviderConnectedForMedia(attachment.message.accountId, {
			waitMs: reconnectWaitMs,
			tryConnect: reconnectWaitMs > 0,
		});
		if (!provider) {
			attachment.downloadStatus = 'pending';
			await this.attachmentRepo.save(attachment);
			throw new BadRequestException(
				'Linked device is not connected. Wait until the account shows Connected, then retry.',
			);
		}
		if (!provider.capabilities.mediaDownload) {
			return { ok: false, supported: false };
		}
		attachment.downloadStatus = 'downloading';
		await this.attachmentRepo.save(attachment);
		let partPath: string | null = null;
		try {
			const mediaId = attachment.providerMediaId || attachment.message.providerMessageId;
			if (!mediaId) throw new Error('Attachment has no provider media id');
			const absolutePath = await this.attachmentDownloadPath(attachment);
			// Unique per attempt: overlapping downloads of one attachment must not interleave bytes.
			const toFile = `${absolutePath}.${randomUUID().slice(0, 8)}.part`;
			partPath = toFile;
			let rawHint = attachment.message?.raw || null;
			const attemptDownload = async (hint: any) =>
				this.withMediaDownloadSlot(() =>
					provider.downloadMedia(mediaId, {
						rawHint: hint,
						toFile,
						allowPhoneRequest: options.allowPhoneRequest === true,
					}),
				);

			let data: any;
			try {
				logStep('provider-download');
				data = await attemptDownload(rawHint);
			} catch (error: any) {
				const refreshed = await this.refreshAttachmentRawFromLive(attachment).catch(
					() => false,
				);
				if (refreshed) {
					const reloaded = await this.attachmentRepo.findOne({
						where: { id: attachment.id },
						relations: ['message'],
					});
					if (reloaded?.message) {
						attachment = reloaded;
						rawHint = attachment.message?.raw || rawHint;
					}
				}
				await new Promise((resolve) => setTimeout(resolve, refreshed ? 250 : 500));
				try {
					logStep('provider-retry');
					data = await attemptDownload(rawHint);
				} catch (retryError: any) {
					const detail = String(retryError?.message || error?.message || error || '');
					throw new Error(
						detail && detail !== 'Object'
							? detail
							: 'Media is unavailable from WhatsApp right now',
					);
				}
			}
			const size = await this.storeDownloadedMedia(attachment, data, rawHint, absolutePath);
			attachment.storagePath = path.relative(process.cwd(), absolutePath).replace(/\\/g, '/');
			attachment.fileSizeBytes = String(size);
			attachment.downloadStatus = 'downloaded';
			await this.attachmentRepo.save(attachment);
			this.mediaDownloadAttempts.delete(attachment.id);
			this.mediaDownloadGaveUp.delete(attachment.id);
			this.clearScheduledMediaRetry(attachment.id);
			logStep(`downloaded bytes=${size}`);
			this.logger.log(
				`[WA] Media stored type=${attachment.type || 'file'} bytes=${size}`,
			);
			this.logger.log('[WA] Media URL generated');
			this.emitAttachmentReady(attachment, false);
			return {
				ok: true,
				path: attachment.storagePath,
				url: `/api/v1/whatsapp/attachments/${attachment.id}/content`,
				cached: false,
				mimeType: attachment.mimeType,
				type: attachment.type,
			};
		} catch (error: any) {
			if (partPath) await fs.rm(partPath, { force: true }).catch(() => {});
			const detail = String(error?.message || error || '');
			const safeDetail = redactMediaLog(detail && detail !== 'Object' ? detail : 'WhatsApp media is not available');
			const attempt = (this.mediaDownloadAttempts.get(attachment.id) || 0) + 1;
			this.mediaDownloadAttempts.set(attachment.id, attempt);
			const outcome = mediaDownloadOutcome(attempt, safeDetail);
			if (outcome === 'retry') {
				attachment.downloadStatus = 'pending';
				await this.attachmentRepo.save(attachment);
				this.logger.warn(
					`[WA] Media download failed reason=${safeDetail} attempt=${attempt} retry=scheduled`,
				);
				this.scheduleMediaRetry(attachment, attempt);
			} else {
				this.mediaDownloadGaveUp.add(attachment.id);
				this.clearScheduledMediaRetry(attachment.id);
				attachment.downloadStatus = 'failed';
				await this.attachmentRepo.save(attachment);
				this.logger.warn(
					`[WA] Media download failed reason=${safeDetail} attempt=${attempt} status=failed`,
				);
			}
			logStep(`failed ${safeDetail}`);
			throw new BadRequestException(safeDetail);
		}
	}

	private async attachmentDownloadPath(attachment: WhatsAppMessageAttachment): Promise<string> {
		const root = path.resolve(
			process.env.WHATSAPP_MEDIA_ROOT || path.join(process.cwd(), 'storage', 'whatsapp-media'),
		);
		const accountFolder = path.join(root, attachment.message.accountId);
		await fs.mkdir(accountFolder, { recursive: true });
		const safeName = `${attachment.id}-${toSafeMediaFileName(attachment.fileName)}`;
		const absolutePath = path.resolve(accountFolder, safeName);
		if (!absolutePath.startsWith(`${accountFolder}${path.sep}`)) {
			throw new Error('Invalid media storage path');
		}
		return absolutePath;
	}

	/**
	 * Validates a provider download and moves it to `absolutePath`. Providers that
	 * stream (`{ filePath }`) are checked from the file header, so large videos
	 * never sit in memory; buffer payloads keep the original write path.
	 */
	private async storeDownloadedMedia(
		attachment: WhatsAppMessageAttachment,
		data: any,
		rawHint: any,
		absolutePath: string,
	): Promise<number> {
		const streamedPath = typeof data?.filePath === 'string' ? data.filePath : null;
		const buffer = streamedPath ? null : decodeProviderMedia(data);
		const size = streamedPath ? (await fs.stat(streamedPath)).size : buffer!.length;
		if (!size) throw new Error('Provider returned empty media');
		const header = streamedPath ? await readFileHeader(streamedPath, MEDIA_HEADER_BYTES) : buffer!;
		const mediaKind = String(attachment.type || '').toLowerCase();
		const audioType = ['audio', 'ptt', 'voice'].includes(mediaKind);
		if (audioType && !isValidAudioBuffer(header, attachment.mimeType)) {
			throw new Error('Provider returned invalid audio media');
		}
		if (mediaKind === 'video') {
			const videoMime = sniffVideoMime(header);
			if (!videoMime && sniffImageMime(header)) {
				throw new Error('Provider returned a thumbnail instead of video');
			}
			if (videoMime) attachment.mimeType = videoMime;
		}
		const expectedImageBytes =
			Number(baileysRawMediaNode(rawHint)?.fileLength) ||
			Number(attachment.fileSizeBytes) ||
			0;
		if (
			mediaKind === 'image' &&
			isIncompleteChatImageDownload(size, {
				type: mediaKind,
				mimeType: attachment.mimeType || sniffImageMime(header),
				fileSizeBytes: expectedImageBytes || attachment.fileSizeBytes,
			})
		) {
			throw new Error('Provider returned a thumbnail instead of the full image');
		}
		const sniffedMime =
			(audioType ? sniffAudioMime(header) : null) ||
			(mediaKind === 'video' ? sniffVideoMime(header) : sniffImageMime(header)) ||
			guessMimeFromPath(attachment.fileName || '', attachment.type);
		if (sniffedMime && sniffedMime !== attachment.mimeType) {
			attachment.mimeType = sniffedMime;
		}
		if (streamedPath) {
			await fs.rename(streamedPath, absolutePath);
		} else {
			await fs.writeFile(absolutePath, buffer!);
		}
		return size;
	}

	private async refreshAttachmentRawFromLive(
		attachment: WhatsAppMessageAttachment,
	): Promise<boolean> {
		const message = attachment.message;
		if (!message?.conversationId || !message.providerMessageId) return false;
		const conversation = await this.conversationRepo.findOne({
			where: { id: message.conversationId },
			relations: ['contact'],
		});
		if (!conversation) return false;
		const live = await this.pullLiveMessagesFromLinkedDevice(conversation, 80).catch(() => []);
		const hit = live.find(
			(item) => String(item.providerMessageId) === String(message.providerMessageId),
		);
		if (!hit) return false;
		const before = baileysRawMediaScore((message as any).raw);
		await this.persistMessage(
			conversation.accountId,
			{ ...hit, chatId: conversation.providerChatId },
			null,
			false,
			{ emitEvents: false },
		);
		const updated = await this.messageRepo.findOne({ where: { id: message.id } });
		const after = baileysRawMediaScore((updated as any)?.raw);
		if (updated) (attachment as any).message = { ...message, ...updated };
		return after > before;
	}

	/** Range requests for one video/voice arrive in bursts; the visibility check
	 *  and attachment lookups only need to run once per user per short window. */
	async resolveAttachmentFile(user: User, attachmentId: string) {
		const cacheKey = `${user?.id || ''}:${attachmentId}`;
		const cached = this.resolvedAttachmentFiles.get<{
			absolutePath: string;
			mimeType: string;
			fileName: string;
		}>(cacheKey);
		if (cached) {
			try {
				await fs.access(cached.absolutePath);
				return cached;
			} catch {
				this.resolvedAttachmentFiles.del(cacheKey);
			}
		}
		const resolved = await this.resolveAttachmentFileUncached(user, attachmentId);
		this.resolvedAttachmentFiles.set(cacheKey, resolved);
		return resolved;
	}

	private async resolveAttachmentFileUncached(user: User, attachmentId: string) {
		const downloaded = await this.downloadAttachment(user, attachmentId);
		if (!downloaded?.ok || !downloaded.path) {
			throw new BadRequestException('WhatsApp media is not available');
		}
		const absolutePath = path.resolve(process.cwd(), downloaded.path.replace(/^\/+/, ''));
		const privateRoot = path.resolve(
			process.env.WHATSAPP_MEDIA_ROOT || path.join(process.cwd(), 'storage', 'whatsapp-media'),
		);
		const legacyRoot = path.resolve(path.join(process.cwd(), 'uploads', 'whatsapp-media'));
		if (
			![privateRoot, legacyRoot].some(
				(root) => absolutePath === root || absolutePath.startsWith(`${root}${path.sep}`),
			)
		) {
			throw new BadRequestException('Invalid WhatsApp media storage path');
		}
		await fs.access(absolutePath);
		const attachment = await this.attachmentRepo.findOne({
			where: { id: attachmentId },
		});
		let mimeType = downloaded.mimeType || attachment?.mimeType || null;
		if (!mimeType || String(mimeType).includes('octet-stream')) {
			try {
				const head = Buffer.alloc(64);
				const handle = await fs.open(absolutePath, 'r');
				try {
					await handle.read(head, 0, 64, 0);
				} finally {
					await handle.close();
				}
				mimeType =
					sniffImageMime(head) ||
					sniffAudioMime(head) ||
					guessMimeFromPath(absolutePath, attachment?.type) ||
					mimeType;
			} catch {
				/* keep prior */
			}
		}
		return {
			absolutePath,
			mimeType: mimeType || 'application/octet-stream',
			fileName: attachment?.fileName || path.basename(absolutePath),
		};
	}

	/** HMAC media tokens already proved access at issue time — Range requests must
	 *  not reload the user or re-run visibility on every byte slice. Stale
	 *  "downloaded" rows with missing local files are repaired here so local/dev
	 *  (DB restored without uploads/) can re-pull once WhatsApp is connected. */
	async resolveDownloadedAttachment(attachmentId: string) {
		const attachment = await this.attachmentRepo.findOne({
			where: { id: attachmentId },
			relations: ['message'],
		});
		if (!attachment) throw new NotFoundException('WhatsApp attachment not found');
		this.assertNotViewOnce(attachment.message);

		const resolveExisting = async () => {
			if (!attachment.storagePath || attachment.downloadStatus !== 'downloaded') {
				return null;
			}
			const absolutePath = path.resolve(
				process.cwd(),
				String(attachment.storagePath).replace(/^\/+/, ''),
			);
			const privateRoot = path.resolve(
				process.env.WHATSAPP_MEDIA_ROOT || path.join(process.cwd(), 'storage', 'whatsapp-media'),
			);
			const legacyRoot = path.resolve(path.join(process.cwd(), 'uploads', 'whatsapp-media'));
			if (
				![privateRoot, legacyRoot].some(
					(root) => absolutePath === root || absolutePath.startsWith(`${root}${path.sep}`),
				)
			) {
				return null;
			}
			try {
				await fs.access(absolutePath);
				return {
					absolutePath,
					mimeType: attachment.mimeType || 'application/octet-stream',
					fileName: attachment.fileName || path.basename(absolutePath),
				};
			} catch {
				attachment.storagePath = null;
				attachment.downloadStatus = 'pending';
				await this.attachmentRepo.save(attachment);
				return null;
			}
		};

		const existing = await resolveExisting();
		if (existing) return existing;

		// The signed-URL routes kick a background warm-up, so a pull for this
		// attachment is usually already running. Joining it avoids two writers on the
		// same file and inherits its provider-reconnect tolerance; only start a fresh
		// download (with no reconnect wait) when nothing is in flight.
		const inFlight = this.attachmentDownloads.get(attachmentId);
		const downloaded = inFlight
			? await inFlight.catch(() => null)
			: await this.downloadAttachmentInternal(attachment, { reconnectWaitMs: 0 });
		if (!downloaded?.ok || !downloaded.path) {
			throw new BadRequestException('WhatsApp media is not available');
		}
		const absolutePath = path.resolve(
			process.cwd(),
			String(downloaded.path).replace(/^\/+/, ''),
		);
		await fs.access(absolutePath);
		return {
			absolutePath,
			mimeType: downloaded.mimeType || attachment.mimeType || 'application/octet-stream',
			fileName: attachment.fileName || path.basename(absolutePath),
		};
	}
}
