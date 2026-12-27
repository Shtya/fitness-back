import { Logger } from '@nestjs/common';
import { createWriteStream, promises as fs } from 'fs';
import * as path from 'path';
import { pipeline } from 'stream/promises';
import * as qrcode from 'qrcode';
import {
	NormalizedWhatsAppMessage,
	NormalizedWhatsAppParticipantReceipt,
	NormalizedWhatsAppReaction,
	WhatsAppProvider,
	WhatsAppProviderCapabilities,
	WhatsAppProviderEvent,
	WhatsAppEmbeddedQuote,
	WhatsAppFetchMessageOptions,
	WhatsAppNumberCheck,
	WhatsAppNumberProfile,
	WhatsAppProviderUnavailableError,
	WhatsAppReactionTarget,
	WhatsAppSendQuoteOptions,
	WhatsAppSendTextOptions,
} from './whatsapp-provider';
import { loadBaileysModule } from './baileys-loader';
import {
	historyNotificationKey,
	readHistorySync,
	statusMessagesOfHistory,
} from '../utils/whatsapp-status-history';
import {
	WA_SECRET_ENC_TYPE_MESSAGE_EDIT,
	decryptWaSecretEncryptedPayload,
	findWaMessageSecret,
	waNonAdJid,
	waSecretBytes,
} from '../utils/whatsapp-message-secret';
import { buildBaileysRetryMessage, reviveBaileysWaMessage } from '../utils/baileys-media-raw';
import { TtlCacheStore } from '../utils/ttl-cache-store';
import { withSenderKeyAliases } from '../utils/whatsapp-sender-key-alias';
import { prepareBundleMessages, readGroupHistoryBundle } from '../utils/whatsapp-group-history-bundle';
import { extractWhatsAppLocation } from '../utils/whatsapp-location';
import { redactMediaLog } from '../utils/whatsapp-media-download-policy';
import { PhoneRequestGate, type PhoneRequestOutcome } from '../utils/whatsapp-phone-request-gate';
import { normalizeBaileysPresenceUpdate } from '../utils/whatsapp-presence-normalize';
import { buildWhatsAppMessageAckInfo } from '../utils/whatsapp-message-info';
import { HeldDeliveryReceipts } from '../utils/whatsapp-held-receipts';
import { statusMessageKey } from '../utils/whatsapp-status-interactions';
import {
	buildVoiceWaveform,
	ensureWhatsAppVoiceOgg,
	isValidWhatsAppVoiceOggFile,
	resolveVoiceSeconds,
	WHATSAPP_VOICE_MIME,
} from '../utils/whatsapp-voice-ogg';
import { probeVideoMeta, renderVideoThumbnail } from '../utils/whatsapp-video-probe';
import {
	enrichContactMessageNormalized,
	statusAudienceJids,
} from '../utils/whatsapp-contact';

type BaileysSocket = any;

/** Soft caps so long-lived Baileys sessions do not grow RAM without bound. */
const CACHE_MAX = {
	chats: 5_000,
	contacts: 8_000,
	lidToPn: 8_000,
	groupSubject: 2_000,
	newsletterName: 1_000,
	avatarUrl: 2_000,
	messagesByChat: 2_000,
	/** Across all chat buckets; chats × perChatMessages alone allowed ~1M rows with raw payloads. */
	rememberedMessages: 40_000,
	rawByMessageId: 4_000,
	reactions: 4_000,
	perChatMessages: 500,
	statuses: 2_000,
	statusRaw: 2_000,
	historyMessageIds: 20_000,
	historyMessageIdsKeep: 15_000,
} as const;

/** Drop oldest Map entries (insertion order) until size <= max. */
function trimMapToMax<K, V>(map: Map<K, V>, max: number) {
	if (map.size <= max) return;
	const drop = map.size - max;
	let i = 0;
	for (const key of map.keys()) {
		map.delete(key);
		i += 1;
		if (i >= drop) break;
	}
}

const sessionRoot = () =>
	path.resolve(
		process.env.WHATSAPP_BAILEYS_DIR ||
			process.env.WHATSAPP_TOKEN_FOLDER ||
			path.join(process.cwd(), 'tokens', 'baileys'),
	);

function jidOf(value: any): string {
	if (!value) return '';
	if (typeof value === 'string') return normalizeInboxJid(value);
	return normalizeInboxJid(String(value._serialized || value.id || value.user || ''));
}

/** Keep CRM chat ids compatible with older WPP @c.us rows. */
function normalizeInboxJid(jid: string): string {
	const raw = String(jid || '').trim();
	if (!raw) return '';
	if (raw.endsWith('@s.whatsapp.net')) {
		return `${raw.slice(0, -'@s.whatsapp.net'.length)}@c.us`;
	}
	return raw;
}

const LIVE_FROM_ME_WINDOW_MS = 30 * 60 * 1000;

/**
 * Ask WhatsApp for the full archive when a device is linked (like WhatsApp Desktop), not the
 * short recent window WhatsApp Web gets: with that window, chats older than it showed up
 * empty and older messages never arrived. On unless WHATSAPP_SYNC_FULL_HISTORY=false.
 */
export function shouldSyncFullHistory() {
	const value = String(process.env.WHATSAPP_SYNC_FULL_HISTORY ?? '')
		.trim()
		.toLowerCase();
	return !['0', 'false', 'no', 'off'].includes(value);
}

/**
 * Requests the server makes on its own that wake WhatsApp on the phone (re-sending a story it
 * could not decrypt, the latest messages of a chat it holds nothing for). Each one makes the phone
 * sync and show "Finished syncing with WhatsApp on Google Chrome (Ubuntu)", over and over. Off
 * unless WHATSAPP_AUTO_PHONE_SYNC=1; requests the user starts (load older messages, Sync now,
 * opening a story) are not affected.
 */
export function autoPhoneSyncEnabled() {
	const value = String(process.env.WHATSAPP_AUTO_PHONE_SYNC ?? '')
		.trim()
		.toLowerCase();
	return ['1', 'true', 'yes', 'on'].includes(value);
}

/**
 * The device name sent to WhatsApp. Never "<Mac OS|Windows>, Desktop": with full history on,
 * Baileys then says it is the desktop app, and WhatsApp closes that connection (428) before it
 * sends any QR, so no new number could be linked (checked against WhatsApp on 2026-12-27).
 */
export function pickLinkBrowser(browsers: any): [string, string, string] {
	return browsers?.ubuntu?.('Chrome') || ['Ubuntu', 'Chrome', '22.04.4'];
}

/** Phone opened/read the chat → unreadCount 0. Marked unread is -1. Missing stays prev. */
export function applyLiveChatUnread(
	prev: number,
	incoming: unknown,
): { next: number; phoneRead: boolean } {
	if (incoming === null || incoming === undefined || incoming === '') {
		return { next: prev, phoneRead: false };
	}
	const value = Math.floor(Number(incoming));
	if (!Number.isFinite(value)) return { next: prev, phoneRead: false };
	if (value === 0) return { next: 0, phoneRead: true };
	if (value < 0) return { next: prev, phoneRead: false };
	return { next: value, phoneRead: false };
}

/** Phone-sent echoes often arrive as `append`, not `notify`. Treat recent fromMe as live. */
export function isHistoryMessageUpsert(type: string, raw: any): boolean {
	const kind = String(type || 'notify').toLowerCase();
	if (kind === 'notify') return false;
	if (!raw?.key?.fromMe) return true;
	if (kind !== 'append') return true;
	const ts = Number(raw.messageTimestamp) || 0;
	const tsMs = ts > 1e12 ? ts : ts * 1000;
	if (!Number.isFinite(tsMs) || tsMs <= 0) return true;
	return Date.now() - tsMs > LIVE_FROM_ME_WINDOW_MS;
}

/** proto.WebMessageInfo.Status: 2=SERVER_ACK, 3=DELIVERY_ACK, 4=READ, 5=PLAYED */
export function mapBaileysMessageStatus(status: unknown): string | null {
	if (status === 0 || status === 'ERROR' || status === 'failed') return 'failed';
	if (status === 1 || status === 'PENDING' || status === 'pending') return 'pending';
	if (status === 2 || status === 'SERVER_ACK' || status === 'sent') return 'sent';
	if (status === 3 || status === 'DELIVERY_ACK' || status === 'delivered') return 'delivered';
	if (status === 4 || status === 'READ' || status === 'read') return 'read';
	if (status === 5 || status === 'PLAYED' || status === 'played') return 'played';
	return null;
}

function isStatusBroadcastJid(jid: string | null | undefined): boolean {
	const id = String(jid || '').toLowerCase();
	return Boolean(id) && (id.includes('status@') || id.endsWith('@broadcast'));
}

/** Pipes a Baileys media stream to disk; returns bytes written (0 = nothing usable). */
export async function writeMediaStreamToFile(
	stream: AsyncIterable<any> | NodeJS.ReadableStream,
	filePath: string,
): Promise<number> {
	await pipeline(stream as any, createWriteStream(filePath));
	return (await fs.stat(filePath)).size;
}

export function shouldSkipMediaReupload(raw: any): boolean {
	return isStatusBroadcastJid(jidOf(raw?.key?.remoteJid));
}

export function attachFullMediaUrls(
	content: any,
	getUrlFromDirectPath?: ((directPath: string, host?: string) => string) | null,
) {
	if (!content || typeof content !== 'object' || typeof getUrlFromDirectPath !== 'function') {
		return content;
	}
	for (const key of [
		'imageMessage',
		'videoMessage',
		'ptvMessage',
		'audioMessage',
		'documentMessage',
		'stickerMessage',
	]) {
		const node = content[key];
		if (node?.directPath && !node.url) {
			try {
				node.url = getUrlFromDirectPath(node.directPath);
			} catch {
				/* keep directPath-only node */
			}
		}
	}
	return content;
}

/** Companion CDN download. Phone re-upload is a later fallback and must not run first. */
export const DEFAULT_MEDIA_DOWNLOAD_TIMEOUT_MS = 120_000;
/**
 * WhatsApp documents go up to 2 GB. Downloads that stream to disk use this ceiling.
 * Callers that keep bytes in RAM must stay under {@link DEFAULT_MEDIA_BUFFER_MAX_BYTES}.
 */
export const DEFAULT_MEDIA_MAX_BYTES = 2 * 1024 * 1024 * 1024;
/** Safety cap when media is buffered in process memory instead of written to a file. */
export const DEFAULT_MEDIA_BUFFER_MAX_BYTES = 128 * 1024 * 1024;
export const PHONE_REUPLOAD_TIMEOUT_MS = 12_000;

/** Slow-link floor (~256 KB/s) so a ~500 MB document is not killed by the default 2-minute timer. */
export function mediaDownloadTimeoutForBytes(
	declaredBytes: number,
	baseMs = DEFAULT_MEDIA_DOWNLOAD_TIMEOUT_MS,
): number {
	const declared = Number(declaredBytes) || 0;
	if (declared <= 32 * 1024 * 1024) return baseMs;
	const scaled = Math.ceil(declared / (256 * 1024)) * 1000;
	return Math.min(45 * 60_000, Math.max(baseMs, scaled));
}

const LINKED_DEVICE_MEDIA_NODES = [
	['imageMessage', 'image'],
	['videoMessage', 'video'],
	['ptvMessage', 'video'],
	['audioMessage', 'audio'],
	['documentMessage', 'document'],
	['stickerMessage', 'sticker'],
] as const;

function declaredMediaBytes(node: any): number {
	const raw = node?.fileLength;
	const value = typeof raw?.toNumber === 'function' ? raw.toNumber() : Number(raw);
	return Number.isFinite(value) && value > 0 ? value : 0;
}

async function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
	if (!ms || ms <= 0) return work;
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			work,
			new Promise<T>((_, reject) => {
				timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
				timer.unref?.();
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

async function readPlaintextStream(stream: AsyncIterable<any>, maxBytes: number): Promise<Buffer> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of stream) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		total += buf.length;
		if (total > maxBytes) {
			throw new Error(`Media file exceeds limit (${maxBytes} bytes)`);
		}
		chunks.push(buf);
	}
	return Buffer.concat(chunks);
}

export type LinkedDeviceMediaDeps = {
	downloadContentFromMessage?: (message: any, type: string) => Promise<AsyncIterable<any>>;
	downloadMediaMessage?: (
		raw: any,
		kind: 'buffer' | 'stream',
		options: Record<string, never>,
		extra: Record<string, unknown>,
	) => Promise<any>;
	updateMediaMessage?: (raw: any) => Promise<any>;
	getUrlFromDirectPath?: (directPath: string, host?: string) => string;
	logger?: { log?: (message: string) => void; warn?: (message: string) => void };
	timeoutMs?: number;
	maxBytes?: number;
	reuploadTimeoutMs?: number;
};

/**
 * Download and decrypt media for a linked device.
 *
 * The message already carries `mediaKey` and a CDN `directPath`. Baileys
 * `downloadContentFromMessage` fetches ciphertext from the WhatsApp media host
 * and decrypts it. `updateMediaMessage` asks the primary phone to re-upload and,
 * in Baileys 7, waits with no timeout — so it runs only after the CDN path fails.
 */
export async function downloadLinkedDeviceMedia(
	rawInput: any,
	options: { id?: string; toFile?: string | null },
	deps: LinkedDeviceMediaDeps,
): Promise<{ data?: Buffer; filePath?: string; raw: any }> {
	const diskMaxBytes = deps.maxBytes || DEFAULT_MEDIA_MAX_BYTES;
	// Buffering a multi-hundred-MB document in RAM OOMs the process; disk stream uses the full ceiling.
	const maxBytes = options.toFile
		? diskMaxBytes
		: Math.min(diskMaxBytes, DEFAULT_MEDIA_BUFFER_MAX_BYTES);
	const baseTimeoutMs = deps.timeoutMs || DEFAULT_MEDIA_DOWNLOAD_TIMEOUT_MS;
	const reuploadTimeoutMs = deps.reuploadTimeoutMs || PHONE_REUPLOAD_TIMEOUT_MS;
	const id = options.id || String(rawInput?.key?.id || '');
	let raw = rawInput;
	const log = (message: string) => deps.logger?.log?.(message);
	const warn = (message: string) => deps.logger?.warn?.(message);
	let lastError = 'Baileys returned empty media';

	const mediaType = () => {
		const content = unwrapMessageContent(raw?.message);
		for (const [key, type] of LINKED_DEVICE_MEDIA_NODES) {
			if (content?.[key]) return type;
		}
		return 'unknown';
	};

	log(`[WA] Media download started type=${mediaType()} id=${id.slice(0, 12)}`);

	const tryCdn = async (): Promise<{ data?: Buffer; filePath?: string } | null> => {
		if (typeof deps.downloadContentFromMessage !== 'function') return null;
		const content = unwrapMessageContent(raw?.message);
		attachFullMediaUrls(content, deps.getUrlFromDirectPath);
		for (const [key, type] of LINKED_DEVICE_MEDIA_NODES) {
			const node = content?.[key];
			if (!node?.directPath && !node?.url) continue;
			const declared = declaredMediaBytes(node);
			const timeoutMs = mediaDownloadTimeoutForBytes(declared, baseTimeoutMs);
			if (declared > maxBytes) {
				throw new Error(
					`Media file exceeds limit (${declared} bytes; max ${maxBytes} bytes)`,
				);
			}
			try {
				const stream = await withTimeout(
					Promise.resolve(
						deps.downloadContentFromMessage(
							{
								mediaKey: node.mediaKey,
								directPath: node.directPath,
								url: node.url,
							},
							type,
						),
					),
					timeoutMs,
					'Media download',
				);
				if (options.toFile) {
					const streamedBytes = await withTimeout(
						writeMediaStreamToFile(stream, options.toFile),
						timeoutMs,
						'Media download',
					);
					if (streamedBytes > maxBytes) {
						await fs.rm(options.toFile, { force: true }).catch(() => undefined);
						throw new Error(
							`Media file exceeds limit (${streamedBytes} bytes; max ${maxBytes} bytes)`,
						);
					}
					if (streamedBytes) {
						log(`[WA] Media decryption completed type=${type} bytes=${streamedBytes} source=cdn`);
						log(`[WA] Media download completed type=${type} bytes=${streamedBytes} source=cdn`);
						return { filePath: options.toFile };
					}
					continue;
				}
				const buffer = await withTimeout(
					readPlaintextStream(stream, maxBytes),
					timeoutMs,
					'Media download',
				);
				if (buffer.length) {
					log(`[WA] Media decryption completed type=${type} bytes=${buffer.length} source=cdn`);
					log(`[WA] Media download completed type=${type} bytes=${buffer.length} source=cdn`);
					return { data: buffer };
				}
			} catch (error) {
				lastError = error instanceof Error ? error.message : String(error);
				warn(`[WA] Media download failed type=${type} source=cdn reason=${redactMediaLog(lastError)}`);
				if (/exceeds limit/i.test(lastError)) throw error;
			}
		}
		return null;
	};

	const tryLibrary = async (): Promise<{ data?: Buffer; filePath?: string } | null> => {
		if (typeof deps.downloadMediaMessage !== 'function') return null;
		const declared = (() => {
			const content = unwrapMessageContent(raw?.message);
			for (const [key] of LINKED_DEVICE_MEDIA_NODES) {
				const node = content?.[key];
				if (node) return declaredMediaBytes(node);
			}
			return 0;
		})();
		const timeoutMs = mediaDownloadTimeoutForBytes(declared, baseTimeoutMs);
		try {
			const downloaded = await withTimeout(
				Promise.resolve(deps.downloadMediaMessage(raw, options.toFile ? 'stream' : 'buffer', {}, {})),
				timeoutMs,
				'Media download',
			);
			if (options.toFile) {
				const streamedBytes = await writeMediaStreamToFile(downloaded, options.toFile);
				if (streamedBytes > maxBytes) {
					await fs.rm(options.toFile, { force: true }).catch(() => undefined);
					throw new Error(
						`Media file exceeds limit (${streamedBytes} bytes; max ${maxBytes} bytes)`,
					);
				}
				if (!streamedBytes) return null;
				log(`[WA] Media decryption completed bytes=${streamedBytes} source=library`);
				log(`[WA] Media download completed bytes=${streamedBytes} source=library`);
				return { filePath: options.toFile };
			}
			const buffer = Buffer.isBuffer(downloaded)
				? downloaded
				: downloaded instanceof Uint8Array
					? Buffer.from(downloaded)
					: null;
			if (!buffer?.length) return null;
			if (buffer.length > maxBytes) {
				throw new Error(
					`Media file exceeds limit (${buffer.length} bytes; max ${maxBytes} bytes)`,
				);
			}
			log(`[WA] Media decryption completed bytes=${buffer.length} source=library`);
			log(`[WA] Media download completed bytes=${buffer.length} source=library`);
			return { data: buffer };
		} catch (error) {
			lastError = error instanceof Error ? error.message : String(error);
			warn(`[WA] Media download failed source=library reason=${redactMediaLog(lastError)}`);
			if (/exceeds limit/i.test(lastError)) throw error;
			return null;
		}
	};

	for (let pass = 0; pass < 2; pass += 1) {
		const fromCdn = await tryCdn();
		if (fromCdn) return { ...fromCdn, raw };
		const fromLibrary = await tryLibrary();
		if (fromLibrary) return { ...fromLibrary, raw };
		if (
			pass > 0 ||
			shouldSkipMediaReupload(raw) ||
			typeof deps.updateMediaMessage !== 'function'
		) {
			break;
		}
		try {
			log('[WA] Media CDN miss; requesting phone re-upload');
			const refreshed = await withTimeout(
				Promise.resolve(deps.updateMediaMessage(raw)),
				reuploadTimeoutMs,
				'Phone media re-upload',
			);
			if (refreshed?.message) raw = refreshed;
		} catch (error) {
			lastError = error instanceof Error ? error.message : String(error);
			warn(
				`[WA] Media download failed source=phone-reupload reason=${redactMediaLog(lastError)}`,
			);
			break;
		}
	}

	warn(`[WA] Media download failed reason=${redactMediaLog(lastError)}`);
	throw new Error(lastError || 'Baileys returned empty media');
}

/** Unix seconds, unix ms, Date, or protobuf Long — story receipts use any of these. */
export function protoUnixDate(value: unknown): Date | null {
	if (value == null || value === '') return null;
	if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
	let n: number;
	if (typeof value === 'object' && value !== null && typeof (value as any).toNumber === 'function') {
		n = Number((value as any).toNumber());
	} else {
		n = Number(value);
	}
	if (!Number.isFinite(n) || n <= 0) return null;
	const ms = n > 1e12 ? n : n * 1000;
	const date = new Date(ms);
	return Number.isNaN(date.getTime()) ? null : date;
}

function bareReceiptJid(value: string) {
	return jidOf(String(value || '').replace(/:\d+@/, '@'));
}

function isOwnReceiptJid(participantJid: string, ownJids: string[]) {
	const own = new Set(ownJids.map(bareReceiptJid));
	return own.has(bareReceiptJid(participantJid));
}

/**
 * Viewers already attached to a status message (history / reconnect / loadMessage).
 * Delivery-only receipts are not views — WhatsApp only lists read or played.
 */
export function statusReceiptsFromUserReceipts(
	raw: any,
	ownJids: string[] = [],
): NormalizedWhatsAppParticipantReceipt[] {
	const remoteJid = jidOf(raw?.key?.remoteJid) || String(raw?.key?.remoteJid || '');
	if (!isStatusBroadcastJid(remoteJid) || raw?.key?.fromMe === false) return [];
	const list = Array.isArray(raw?.userReceipt) ? raw.userReceipt : [];
	const receipts: NormalizedWhatsAppParticipantReceipt[] = [];
	for (const item of list) {
		const participantJid = String(item?.userJid || '').trim();
		if (!participantJid || isOwnReceiptJid(participantJid, ownJids)) continue;
		const readAt =
			protoUnixDate(item?.readTimestamp) || protoUnixDate(item?.playedTimestamp);
		if (!readAt) continue;
		receipts.push({ participantJid, readAt });
	}
	return receipts;
}

function mergeStatusUserReceipt(raw: any, receipt: any) {
	if (!raw || !receipt?.userJid) return;
	if (!Array.isArray(raw.userReceipt)) raw.userReceipt = [];
	const existing = raw.userReceipt.find(
		(item: any) => String(item?.userJid || '') === String(receipt.userJid),
	);
	if (existing) {
		Object.assign(existing, receipt);
		return;
	}
	raw.userReceipt.push(receipt);
}

/**
 * Splits Baileys per-member receipts into chat receipts (group ticks) and story views.
 *
 * A story view is a read receipt on a status we posted. Our own other devices report
 * receipts on the same channel and are never viewers.
 */
export function routeBaileysReceiptUpdates(
	updates: any[],
	ownJids: string[] = [],
): WhatsAppProviderEvent[] {
	if (!Array.isArray(updates)) return [];
	const grouped = new Map<
		string,
		{ chatId: string; receipts: NormalizedWhatsAppParticipantReceipt[] }
	>();
	const storyViews = new Map<string, NormalizedWhatsAppParticipantReceipt[]>();
	for (const item of updates) {
		const providerMessageId = String(item?.key?.id || '').trim();
		const chatId = jidOf(item?.key?.remoteJid) || '';
		const participantJid = String(item?.receipt?.userJid || '').trim();
		if (!providerMessageId || !chatId || !participantJid) continue;
		if (isStatusBroadcastJid(chatId)) {
			// Video stories can report only a played receipt; the phone still lists that viewer.
			const readAt =
				protoUnixDate(item?.receipt?.readTimestamp) ||
				protoUnixDate(item?.receipt?.playedTimestamp);
			if (item?.key?.fromMe === false || !readAt) continue;
			if (isOwnReceiptJid(participantJid, ownJids)) continue;
			const views = storyViews.get(providerMessageId) || [];
			views.push({ participantJid, readAt });
			storyViews.set(providerMessageId, views);
			continue;
		}
		const receipt = {
			participantJid,
			deliveredAt: protoUnixDate(item?.receipt?.receiptTimestamp),
			readAt: protoUnixDate(item?.receipt?.readTimestamp),
			playedAt: protoUnixDate(item?.receipt?.playedTimestamp),
		};
		if (!receipt.deliveredAt && !receipt.readAt && !receipt.playedAt) continue;
		const entry = grouped.get(providerMessageId) || { chatId, receipts: [] };
		entry.receipts.push(receipt);
		grouped.set(providerMessageId, entry);
	}
	const events: WhatsAppProviderEvent[] = [];
	for (const [providerMessageId, entry] of grouped) {
		events.push({
			type: 'message_receipts',
			providerMessageId,
			chatId: entry.chatId,
			receipts: entry.receipts,
		});
	}
	for (const [statusMessageId, receipts] of storyViews) {
		events.push({ type: 'status_receipts', statusMessageId, receipts });
	}
	return events;
}

function toBaileysJid(jid: string): string {
	const raw = String(jid || '').trim();
	if (!raw) return '';
	if (raw.endsWith('@c.us')) {
		return `${raw.slice(0, -'@c.us'.length)}@s.whatsapp.net`;
	}
	return raw;
}

function waitMs(ms: number) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The gate refused for the whole account, so trying another id shape is pointless. */
function phoneRequestBlocked(outcome: PhoneRequestOutcome) {
	return (
		outcome === 'skipped_background' ||
		outcome === 'skipped_rate_limit' ||
		outcome === 'skipped_phone_unresponsive'
	);
}

function phoneReuploadErrorMessage(outcome: PhoneRequestOutcome) {
	switch (outcome) {
		case 'skipped_background':
			return 'Media expired on WhatsApp servers; the phone is asked to re-upload only when you open it';
		case 'skipped_phone_unresponsive':
			return 'The phone is not answering media requests. Open WhatsApp on the phone, then retry in a few minutes';
		case 'skipped_rate_limit':
			return 'Too many media requests to the phone. Retry in a minute';
		case 'skipped_duplicate':
			return 'The phone was already asked to re-upload this media. Open WhatsApp on the phone, then retry';
		default:
			return 'The phone did not re-upload this media. Open WhatsApp on the phone, then retry';
	}
}

/** True when a label is just an id/phone — not a real contact/group name. */
function isWeakDisplayName(
	name: string | null | undefined,
	chatId?: string | null,
	phone?: string | null,
): boolean {
	const n = String(name || '').trim();
	if (!n) return true;
	const phoneDigits = String(phone || '').replace(/\D/g, '');
	if (phoneDigits && n.replace(/\D/g, '') === phoneDigits && /^\+?\d[\d\s-]*$/.test(n)) {
		return true;
	}
	const user = String(chatId || '')
		.split('@')[0]
		.split(':')[0]
		.trim();
	if (user && n === user) return true;
	if (/^\d{8,32}$/.test(n)) return true;
	return false;
}

function extractChatDisplayName(chat: any): string | null {
	const chatId = jidOf(chat?.id) || jidOf(chat);
	const candidates = [
		chat?.name,
		chat?.verifiedName,
		chat?.displayName,
		chat?.notify,
		chat?.notifyName,
		chat?.pushName,
		chat?.pushname,
		chat?.username,
		chat?.formattedTitle,
		chat?.formattedName,
		chat?.contact?.name,
		chat?.contact?.verifiedName,
		chat?.contact?.pushname,
		chat?.contact?.formattedName,
		chat?.threadMetadata?.name,
		chat?.thread_metadata?.name,
	];
	for (const value of candidates) {
		if (!value) continue;
		if (typeof value === 'object') {
			const nested = String(value.text || value.name || '').trim();
			if (nested && !isWeakDisplayName(nested, chatId)) return nested;
			continue;
		}
		const text = String(value).trim();
		if (text && text !== '[object Object]' && !isWeakDisplayName(text, chatId)) return text;
	}
	return null;
}

function newsletterDisplayName(meta: any): string | null {
	const candidates = [
		meta?.name,
		meta?.thread_metadata?.name,
		meta?.threadMetadata?.name,
		meta?.result?.thread_metadata?.name,
		meta?.result?.name,
	];
	for (const value of candidates) {
		if (typeof value === 'string' && value.trim()) return value.trim();
		const text = String(value?.text || '').trim();
		if (text) return text;
	}
	return null;
}

function resolveWhatsAppPictureUrl(value: any): string | null {
	if (!value) return null;
	if (typeof value === 'string') {
		const text = value.trim();
		if (text.startsWith('http')) return text;
		if (text.startsWith('/')) return `https://pps.whatsapp.net${text}`;
		return null;
	}
	const url = String(value.url || value.eurl || '').trim();
	if (url.startsWith('http')) return url;
	const path = String(value.directPath || value.direct_path || '').trim();
	if (path.startsWith('http')) return path;
	if (path.startsWith('/')) return `https://pps.whatsapp.net${path}`;
	return null;
}

function newsletterPictureUrl(meta: any): string | null {
	const candidates = [
		meta?.picture,
		meta?.preview,
		meta?.thread_metadata?.picture,
		meta?.thread_metadata?.preview,
		meta?.threadMetadata?.picture,
		meta?.threadMetadata?.preview,
		meta?.result?.picture,
		meta?.result?.thread_metadata?.picture,
		meta?.result?.thread_metadata?.preview,
	];
	for (const value of candidates) {
		const url = resolveWhatsAppPictureUrl(value);
		if (url) return url;
	}
	return null;
}

/**
 * A business "template" message (title, body, footer, buttons, maybe a picture/video/file
 * header) as a plain message we already show: the header becomes the attachment and the
 * words its caption, otherwise a text message. Button labels are listed under the text.
 */
/** Words for a WhatsApp notice message, in the app's English (the chat translates the known ones). */
export function noticeText(content: any): string {
	const meta = content?.messageHistoryNotice?.messageHistoryMetadata;
	if (content?.messageHistoryNotice) {
		const count = Number(meta?.messageCount) || 0;
		return count ? `history_shared:${count}` : 'history_shared';
	}
	return '';
}

/** Label of a "native flow" button (quick reply, URL, call, copy code…): its JSON carries display_text. */
function nativeFlowLabel(button: any): string {
	try {
		const params = JSON.parse(String(button?.buttonParamsJson || button?.paramsJson || '{}'));
		return String(params?.display_text || params?.title || params?.text || '').trim();
	} catch {
		return '';
	}
}

/** Header media of a business message, with the words as its caption. */
function withHeaderMedia(header: any, words: string, contextInfo: any): any {
	if (header?.imageMessage) return { imageMessage: { ...header.imageMessage, caption: words || header.imageMessage.caption, contextInfo } };
	if (header?.videoMessage) return { videoMessage: { ...header.videoMessage, caption: words || header.videoMessage.caption, contextInfo } };
	if (header?.documentMessage) {
		return { documentMessage: { ...header.documentMessage, caption: words || header.documentMessage.caption, contextInfo } };
	}
	if (header?.locationMessage) return { locationMessage: { ...header.locationMessage, comment: words, contextInfo } };
	return words ? { extendedTextMessage: { text: words, contextInfo } } : null;
}

const joinWords = (parts: string[], buttons: string[]) =>
	[...parts.map((part) => String(part || '').trim()), buttons.length ? buttons.map((label) => `▸ ${label}`).join('\n') : '']
		.filter(Boolean)
		.join('\n\n');

/**
 * A business "interactive" message (also the newer template format): header, body, footer and
 * native-flow buttons, or a carousel of such cards. Flattened to text (+ header media) with the
 * buttons as "▸ label" lines, which the chat draws as buttons.
 */
export function flattenInteractiveMessage(message: any, contextInfo?: any): any {
	if (!message || typeof message !== 'object') return null;
	const ctx = contextInfo || message.contextInfo || undefined;
	const buttons = (message.nativeFlowMessage?.buttons || []).map(nativeFlowLabel).filter(Boolean);
	const cards = (message.carouselMessage?.cards || [])
		.map((card: any) =>
			[card?.header?.title, card?.body?.text, card?.footer?.text].map((x) => String(x || '').trim()).filter(Boolean).join('\n'),
		)
		.filter(Boolean);
	const words = joinWords(
		[message.header?.title, message.header?.subtitle, message.body?.text, ...cards, message.footer?.text],
		buttons,
	);
	return withHeaderMedia(message.header, words, ctx);
}

/** Older business messages: buttons message and list message. */
export function flattenButtonsMessage(message: any): any {
	if (!message || typeof message !== 'object') return null;
	const buttons = (message.buttons || [])
		.map((b: any) => String(b?.buttonText?.displayText || '').trim() || nativeFlowLabel(b?.nativeFlowInfo))
		.filter(Boolean);
	const words = joinWords([message.text, message.contentText, message.footerText], buttons);
	return withHeaderMedia(message, words, message.contextInfo || undefined);
}

export function flattenListMessage(message: any): any {
	if (!message || typeof message !== 'object') return null;
	const rows = (message.sections || []).flatMap((section: any) =>
		(section?.rows || []).map((row: any) => String(row?.title || '').trim()).filter(Boolean),
	);
	const words = joinWords([message.title, message.description, message.footerText], rows.length ? rows : [message.buttonText].filter(Boolean));
	return words ? { extendedTextMessage: { text: words, contextInfo: message.contextInfo || undefined } } : null;
}

export function flattenTemplateMessage(template: any): any {
	if (template?.interactiveMessageTemplate) {
		const flat = flattenInteractiveMessage(template.interactiveMessageTemplate, template.contextInfo || undefined);
		if (flat) return flat;
	}
	const t = template?.hydratedTemplate || template?.hydratedFourRowTemplate || template?.fourRowTemplate || null;
	if (!t) return null;
	const textOf = (value: any) =>
		typeof value === 'string' ? value : String(value?.text || value?.namespace || '').trim();
	const buttons = (t.hydratedButtons || t.buttons || [])
		.map((button: any) =>
			String(
				button?.quickReplyButton?.displayText ||
					button?.urlButton?.displayText ||
					button?.callButton?.displayText ||
					button?.quickReplyButton?.displayText?.text ||
					'',
			).trim(),
		)
		.filter(Boolean);
	const words = [
		String(t.hydratedTitleText || '').trim(),
		String(t.hydratedContentText || textOf(t.content) || '').trim(),
		String(t.hydratedFooterText || textOf(t.footer) || '').trim(),
		buttons.length ? buttons.map((label: string) => `▸ ${label}`).join('\n') : '',
	]
		.filter(Boolean)
		.join('\n\n');
	const contextInfo = template?.contextInfo || undefined;
	if (t.imageMessage) return { imageMessage: { ...t.imageMessage, caption: words || t.imageMessage.caption, contextInfo } };
	if (t.videoMessage) return { videoMessage: { ...t.videoMessage, caption: words || t.videoMessage.caption, contextInfo } };
	if (t.documentMessage) {
		return { documentMessage: { ...t.documentMessage, caption: words || t.documentMessage.caption, contextInfo } };
	}
	if (t.locationMessage) return { locationMessage: { ...t.locationMessage, comment: words, contextInfo } };
	return words ? { extendedTextMessage: { text: words, contextInfo } } : null;
}

function unwrapMessageContent(message: any): any {
	if (!message || typeof message !== 'object') return message;
	if (message.templateMessage) {
		const flat = flattenTemplateMessage(message.templateMessage);
		if (flat) return flat;
	}
	if (message.interactiveMessage) {
		const flat = flattenInteractiveMessage(message.interactiveMessage);
		if (flat) return flat;
	}
	if (message.buttonsMessage) {
		const flat = flattenButtonsMessage(message.buttonsMessage);
		if (flat) return flat;
	}
	if (message.listMessage) {
		const flat = flattenListMessage(message.listMessage);
		if (flat) return flat;
	}
	return (
		message.ephemeralMessage?.message ||
		message.viewOnceMessage?.message ||
		message.viewOnceMessageV2?.message ||
		message.viewOnceMessageV2Extension?.message ||
		message.documentWithCaptionMessage?.message ||
		message.editedMessage?.message ||
		// newer wrappers: animated (Lottie) stickers from the sticker store, @mentions of a group,
		// messages addressed to a bot, and a child of an album / grouped message
		message.lottieStickerMessage?.message ||
		// a sticker with sound (see baileys-proto-extras)
		message.audioStickerMessage?.message ||
		message.groupMentionedMessage?.message ||
		message.botInvokeMessage?.message ||
		message.associatedChildMessage?.message ||
		message
	);
}

/** unwrapMessageContent until stable (e.g. ephemeralMessage → editedMessage → protocolMessage). */
function deepUnwrapMessageContent(message: any): any {
	let current = message;
	for (let i = 0; i < 5; i += 1) {
		const next = unwrapMessageContent(current);
		if (next === current) return current;
		current = next;
	}
	return current;
}

function contextInfoOf(content: any) {
	if (!content || typeof content !== 'object') return null;
	return (
		content.extendedTextMessage?.contextInfo ||
		content.imageMessage?.contextInfo ||
		content.videoMessage?.contextInfo ||
		content.ptvMessage?.contextInfo ||
		content.audioMessage?.contextInfo ||
		content.documentMessage?.contextInfo ||
		content.stickerMessage?.contextInfo ||
		content.locationMessage?.contextInfo ||
		content.liveLocationMessage?.contextInfo ||
		null
	);
}

function normalizeSendQuoteOptions(
	quote?: string | WhatsAppSendQuoteOptions,
): WhatsAppSendQuoteOptions | null {
	if (!quote) return null;
	if (typeof quote === 'string') {
		const id = quote.trim();
		return id ? { quotedProviderMessageId: id } : null;
	}
	if (quote.quotedProviderMessageId || quote.embeddedQuote || quote.statusQuote) return quote;
	return null;
}

function buildEmbeddedQuotedMessage(quote: WhatsAppEmbeddedQuote): any {
	const type = String(quote.type || 'text').toLowerCase();
	const text = String(quote.text || '').trim();
	if (['image', 'sticker'].includes(type)) {
		return text ? { imageMessage: { caption: text } } : { imageMessage: {} };
	}
	if (type === 'video') {
		return { videoMessage: { caption: text || undefined } };
	}
	if (['audio', 'ptt', 'voice'].includes(type)) {
		const seconds = Math.max(1, Math.round(Number(quote.durationSeconds) || 1));
		return { audioMessage: { ptt: type !== 'audio', seconds } };
	}
	if (type === 'document') {
		return {
			documentMessage: {
				caption: text || undefined,
				fileName: text || 'document',
			},
		};
	}
	if (['location', 'live_location', 'livelocation'].includes(type)) {
		return {
			locationMessage: {
				name: text || undefined,
				address: text || undefined,
			},
		};
	}
	return { conversation: text || 'Message' };
}

function messageText(message: any): string {
	if (!message) return '';
	return (
		message.conversation ||
		message.extendedTextMessage?.text ||
		message.imageMessage?.caption ||
		message.videoMessage?.caption ||
		message.documentMessage?.caption ||
		message.buttonsResponseMessage?.selectedDisplayText ||
		message.listResponseMessage?.title ||
		message.templateButtonReplyMessage?.selectedDisplayText ||
		message.contactMessage?.displayName ||
		message.contactsArrayMessage?.displayName ||
		message.pollCreationMessage?.name ||
		message.pollCreationMessageV3?.name ||
		message.eventMessage?.name ||
		''
	);
}

/** The sound of a sticker with sound: inside the sticker, or next to it. */
export function stickerAudioOf(content: any): any {
	if (!content?.stickerMessage) return null;
	return content.stickerMessage.audioMessage || content.audioMessage || null;
}

/** Media id of a sticker's sound: the message id with this suffix. */
export const STICKER_AUDIO_SUFFIX = ':sticker-audio';

function detectType(message: any): string {
	if (!message) return 'text';
	if (message.stickerMessage) return 'sticker';
	if (message.imageMessage) return 'image';
	if (message.videoMessage || message.ptvMessage) return 'video';
	if (message.audioMessage) return message.audioMessage.ptt ? 'ptt' : 'audio';
	if (message.documentMessage) return 'document';
	if (message.stickerMessage) return 'sticker';
	if (message.contactMessage || message.contactsArrayMessage) return 'contact';
	if (message.liveLocationMessage) return 'live_location';
	if (message.locationMessage) return 'location';
	if (message.pollCreationMessage || message.pollCreationMessageV3) return 'poll';
	// WhatsApp's own notice in a chat (e.g. "message history was shared"), shown as a centred note
	if (message.messageHistoryNotice) return 'notice';
	return 'text';
}

const CONTROL_ONLY_KEYS = new Set([
	'protocolMessage',
	'senderKeyDistributionMessage',
	'messageContextInfo',
	'reactionMessage',
	'encReactionMessage',
	'pollUpdateMessage',
	'keepInChatMessage',
	'pinInChatMessage',
	// only announces how many pictures/videos follow; each one arrives as its own message
	'albumMessage',
	'associatedChildMessage',
]);

/** Parts of a message that are content we do not handle (not text, not control/metadata). */
const TEXT_KEYS = new Set(['conversation', 'extendedTextMessage']);
export function unsupportedContentKinds(content: any): string[] {
	if (!content || typeof content !== 'object') return [];
	return Object.keys(content).filter(
		(key) => content[key] != null && !CONTROL_ONLY_KEYS.has(key) && !TEXT_KEYS.has(key),
	);
}

function isControlOnlyContent(content: any): boolean {
	if (!content || typeof content !== 'object') return true;
	const keys = Object.keys(content).filter((key) => content[key] != null);
	if (!keys.length) return true;
	return keys.every((key) => CONTROL_ONLY_KEYS.has(key));
}

export type BaileysDisconnectKind = 'logged_out' | 'replaced' | 'phone_closed' | 'connection_lost';

/**
 * WhatsApp allows one WebSocket per linked-device identity. When we (or another
 * process) open a second socket with the same creds, the previous one is kicked
 * with conflict/replaced — that is not the phone going to sleep.
 */
export function classifyBaileysDisconnect(
	update: any,
	DisconnectReason?: { loggedOut?: number; connectionReplaced?: number; connectionClosed?: number; connectionLost?: number; timedOut?: number },
	context: { sessionHadOpened?: boolean } = {},
): BaileysDisconnectKind {
	const err = update?.lastDisconnect?.error;
	const statusCode = Number(err?.output?.statusCode || err?.data?.reason || 0);
	const msg = String(err?.message || err?.output?.payload?.message || err?.data || '');
	const node = err?.data?.content?.[0] || err?.data || err?.reasonNode || {};
	const inner = Array.isArray(err?.data?.content) ? err.data.content[0] : null;
	const replaced =
		statusCode === DisconnectReason?.connectionReplaced ||
		statusCode === 440 ||
		/stream errored \(conflict\)|conflict.*replaced|type":"replaced"/i.test(msg) ||
		node?.tag === 'conflict' ||
		node?.attrs?.type === 'replaced' ||
		inner?.tag === 'conflict' ||
		inner?.attrs?.type === 'replaced';
	const handshakeFailure = /connection failure/i.test(msg);
	// CB:failure during login often carries WhatsApp's 401 even when the
	// companion keys are still valid. Treating that as logout wiped nothing on
	// disk (Baileys creds stayed) and immediately logged in with the same
	// identity — an infinite "scan QR" loop without a QR.
	if (
		(statusCode === DisconnectReason?.loggedOut || statusCode === 401) &&
		!(handshakeFailure && !context.sessionHadOpened)
	) {
		return 'logged_out';
	}
	if (replaced) return 'replaced';
	if (handshakeFailure) return 'connection_lost';
	// 408/428/500/503 close the companion WebSocket. Multi-device keeps delivering
	// to this socket while the phone is offline, so these are not "phone closed".
	return 'connection_lost';
}

const RECONNECT_BASE_MS = 2_000;
const RECONNECT_MAX_MS = 5 * 60_000;
export const RECONNECT_ALERT_AFTER = 12;

/** Exponential backoff with equal jitter: attempt 1 → 1–2 s, doubling, capped at 2.5–5 min. */
export function computeReconnectDelayMs(
	attempt: number,
	minDelayMs = 0,
	random: () => number = Math.random,
) {
	const exponent = Math.min(Math.max(attempt, 1) - 1, 16);
	const ceiling = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** exponent);
	const jittered = ceiling / 2 + random() * (ceiling / 2);
	return Math.max(minDelayMs, Math.round(jittered));
}

async function resolveBaileysSocketVersion(baileys: any): Promise<number[]> {
	const configured = process.env.WHATSAPP_BAILEYS_VERSION?.trim();
	if (configured) {
		const parts = configured.split(/[.,]/).map((part) => Number(part.trim()));
		if (parts.length === 3 && parts.every((n) => Number.isFinite(n) && n >= 0)) {
			return parts;
		}
	}
	const web = await baileys.fetchLatestWaWebVersion?.().catch(() => null);
	if (web?.isLatest && Array.isArray(web.version) && web.version.length === 3) {
		return web.version;
	}
	const fallback = await baileys.fetchLatestBaileysVersion();
	return fallback.version;
}

function toDate(ts: any): Date {
	const n =
		typeof ts === 'number'
			? ts
			: typeof ts?.toNumber === 'function'
				? ts.toNumber()
				: Number(ts) || 0;
	if (!n) return new Date();
	return new Date(n > 1e12 ? n : n * 1000);
}

/**
 * Baileys-backed WhatsApp provider (protocol WebSocket — no Chromium).
 * Live inbound path mirrors Dragify: messages.upsert → normalize → emit.
 * Chat/message history is kept in-memory from upserts + history sync events
 * and served to the existing CRM sync layer via getChats / getMessages.
 */

/**
 * Why a story from a <status> stanza could not be opened, when asking the poster to send it
 * again can help: not for a duplicate ("Key used already"), an empty stanza, or a story
 * older than a day (it is gone from their phone's story list anyway).
 */
export function statusDecryptFailure(fullMessage: any, stanzaTime?: string | number): string {
	const CIPHERTEXT = 2;
	if (fullMessage?.messageStubType !== CIPHERTEXT) return '';
	const reason = String(fullMessage?.messageStubParameters?.[0] || 'decrypt failed');
	if (reason === 'Key used already or never filled' || reason === 'Message absent from node') return '';
	const sent = Number(stanzaTime) || Number(fullMessage?.messageTimestamp) || 0;
	if (sent > 0 && Date.now() / 1000 - sent > 24 * 60 * 60) return '';
	return reason.slice(0, 120);
}

export class BaileysProvider implements WhatsAppProvider {
	readonly name = 'baileys';
	readonly capabilities: WhatsAppProviderCapabilities = {
		qr: true,
		history: true,
		contacts: true,
		groups: true,
		groupParticipants: true,
		mediaDownload: true,
		statusFetch: true,
		statusPublish: true,
		statusView: true,
		reactions: true,
		messageActions: true,
	};

	private readonly logger = new Logger(BaileysProvider.name);
	private socket: BaileysSocket | null = null;
	private authKeys: { set?: (data: Record<string, Record<string, unknown>>) => Promise<void> } | null = null;
	private socketGeneration = 0;
	private opening: Promise<void> | null = null;
	private state: string = 'disconnected';
	private onlinePresence = false;
	/** Raw `presence.update` packets from Baileys (before any matching), for diagnostics. */
	private presenceRaw = { received: 0, unparsed: 0, lastAt: 0 };
	/** Why the device could not be marked available last time (surfaced in presence diagnostics). */
	private availabilityError: string | null = null;
	private qr: string | null = null;
	private pairingCode: string | null = null;
	private closing = false;
	private reconnectTimer: NodeJS.Timeout | null = null;
	private reconnectAttempt = 0;
	private socketOpened = false;
	private phoneNumberHint: string | null = null;
	private readonly listeners = new Set<(event: WhatsAppProviderEvent) => void | Promise<void>>();
	private readonly chats = new Map<string, any>();
	private readonly contacts = new Map<
		string,
		{
			id: string;
			name?: string | null;
			notify?: string | null;
			phoneNumber?: string | null;
			lid?: string | null;
			imgUrl?: string | null;
		}
	>();
	/** LID chat id → phone digits (no @domain). */
	private readonly lidToPn = new Map<string, string>();
	/**
	 * Stickers favourited on the phone. WhatsApp syncs them to linked devices as app-state
	 * "stickerAction" updates (with the CDN path and key to download each one). Baileys has no
	 * handler for them and only logs "unprocessable update", so socketLogger() catches them.
	 */
	private readonly phoneStickers = new Map<string, any>();
	private phoneStickersSeenAt = 0;
	/** What the last phone-sticker refresh saw (returned to the Sync button, which shows why when 0). */
	private phoneStickerDiag: { collections: Array<{ name: string; ok: boolean; error?: string }>; stickerUpdates: number; otherUpdates: number } = { collections: [], stickerUpdates: 0, otherUpdates: 0 };
	private readonly groupSubjectCache = new Map<string, string | null>();
	private readonly newsletterNameCache = new Map<string, string | null>();
	private readonly avatarUrlCache = new Map<string, { url: string | null; at: number }>();
	private readonly messagesByChat = new Map<string, Map<string, NormalizedWhatsAppMessage>>();
	private rememberedMessageCount = 0;
	/** Original WAMessage by provider id — required for Baileys media download. */
	private readonly rawByMessageId = new Map<string, any>();
	private readonly reactionsByMessageId = new Map<string, NormalizedWhatsAppReaction[]>();
	/**
	 * Per story sender, what happened to their stories in this session: kept, could not be
	 * decrypted (with the error), or recovered from our own phone. Read by the Stories debug view
	 * so "some people's stories never arrive" can be checked on the live server.
	 */
	private readonly storyDiagnostics = new Map<
		string,
		{ kept: number; failed: number; recovered: number; lastError: string | null; lastAt: number; keyFallbacks: number }
	>();
	/** Undecryptable stories waiting for our phone to send its copy (placeholder resend). */
	private readonly storyRecoveryQueue = new Map<string, { raw: any; queuedAt: number }>();
	private storyRecoveryRunning = false;
	/** Raw key store read, before the sender-key aliasing wrapper (to report what is stored where). */
	private rawAuthGet: ((type: string, ids: string[]) => Promise<Record<string, any>>) | null = null;
	private readonly statusesById = new Map<string, any>();
	private readonly statusRawById = new Map<string, any>();
	private statusChangeTimer: NodeJS.Timeout | null = null;
	private connectedAtMs = 0;
	/**
	 * First connect of this process. The story cache lives in RAM: it survives reconnects but
	 * starts empty after a restart, so it only holds every live story once it is 24h old.
	 */
	private statusCacheSinceMs = 0;

	/** How long the in-memory story cache has been filling (0 before the first connect). */
	statusCacheAgeMs(): number {
		return this.statusCacheSinceMs ? Date.now() - this.statusCacheSinceMs : 0;
	}
	private historySyncChunks = 0;
	/** Provider ids already included in a messaging-history.set batch. */
	private readonly recentHistoryMessageIds = new Set<string>();
	/** Owned by the provider (not the socket) so they survive reconnects. */
	private readonly msgRetryCounterCache = new TtlCacheStore(60 * 60_000, 5_000);
	private rawLookup: ((providerMessageId: string) => Promise<{ raw?: any } | null>) | null = null;
	/** Account privacy: hold the "delivered" tick until a reply is sent from the app. */
	private deliveryHoldCheck: (() => boolean | Promise<boolean>) | null = null;
	private readonly heldDeliveries = new HeldDeliveryReceipts((jid) => {
		const pn = normalizeInboxJid(jid);
		return [...new Set([jid, pn, toBaileysJid(pn)])];
	});
	private readonly groupMetadataCache = new TtlCacheStore(30 * 60_000, 500); // group changes clear it (groups.update / group-participants.update)
	private messageLookup:
		| ((providerMessageId: string) => Promise<{ text?: string | null; raw?: any } | null>)
		| null = null;

	/** Every request that makes the primary phone do work goes through this gate. */
	private readonly phoneRequests: PhoneRequestGate;

	constructor(private readonly accountId: string) {
		this.phoneRequests = new PhoneRequestGate(accountId, {
			log: (line) => this.logger.log?.(line),
		});
	}

	onEvent(listener: (event: WhatsAppProviderEvent) => void | Promise<void>) {
		this.listeners.add(listener);
	}

	/** Persisted-message fallback for retry receipts after a reconnect or restart. */
	setMessageLookup(
		lookup: (providerMessageId: string) => Promise<{ text?: string | null; raw?: any } | null>,
	) {
		this.messageLookup = lookup;
	}

	/** Stored raw of any message (inbound or outbound), used to decrypt later edits of it. */
	setRawLookup(lookup: (providerMessageId: string) => Promise<{ raw?: any } | null>) {
		this.rawLookup = lookup;
	}

	setDeliveryReceiptHold(check: () => boolean | Promise<boolean>) {
		this.deliveryHoldCheck = check;
	}

	/**
	 * Baileys `shouldSendDeliveryReceipt` (added by scripts/patch-baileys-delivery-receipts.mjs).
	 * false = only ack the message to the server; the receipt waits for releaseDeliveryReceipts.
	 */
	private async shouldSendDeliveryReceipt(msg: any): Promise<boolean> {
		const key = msg?.key;
		const remoteJid = String(key?.remoteJid || '');
		if (!remoteJid || key?.fromMe || !key?.id) return true;
		if (remoteJid === 'status@broadcast' || remoteJid.endsWith('@broadcast') || remoteJid.endsWith('@newsletter')) {
			return true;
		}
		if (!this.deliveryHoldCheck) return true;
		let hold = false;
		try {
			hold = Boolean(await this.deliveryHoldCheck());
		} catch {
			return true;
		}
		if (!hold) return true;
		this.heldDeliveries.hold(
			{ remoteJid, id: String(key.id), participant: key.participant || undefined },
			[key.remoteJidAlt],
		);
		return false;
	}

	/** Sends the held "delivered" receipts of a chat (second grey tick for the sender). */
	async releaseDeliveryReceipts(chatId: string): Promise<number> {
		const keys = this.heldDeliveries.take([chatId, toBaileysJid(chatId), normalizeInboxJid(chatId)]);
		if (!keys.length) return 0;
		if (!this.socket || this.state !== 'connected' || typeof this.socket.sendReceipts !== 'function') {
			for (const key of keys) this.heldDeliveries.hold(key);
			return 0;
		}
		await this.socket.sendReceipts(
			keys.map((key) => ({ remoteJid: key.remoteJid, id: key.id, participant: key.participant, fromMe: false })),
			undefined,
		);
		this.logger.log(`[WA RECEIPT] released ${keys.length} held delivery receipt(s) for ${chatId}`);
		return keys.length;
	}

	/** Baileys `getMessage`: re-encrypt a message a recipient could not decrypt. */
	async getMessageForRetry(key: { id?: string | null } | null | undefined) {
		const id = String(key?.id || '').trim();
		if (!id) return undefined;
		const cached = this.rawByMessageId.get(id);
		if (cached?.message) return cached.message;
		if (!this.messageLookup) return undefined;
		try {
			return buildBaileysRetryMessage(await this.messageLookup(id));
		} catch (error) {
			this.logger.warn(
				`getMessage lookup failed for ${this.accountId}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
			return undefined;
		}
	}

	/**
	 * Baileys `cachedGroupMetadata`: avoid a metadata query on every group send. When the
	 * refresh fails (WhatsApp answers "rate-overlimit" or times out), the last members we knew
	 * are used: returning nothing made Baileys ask again itself, fail the same way, and the
	 * message ended up as "Retry" in groups only.
	 */
	async getCachedGroupMetadata(jid: string) {
		const id = String(jid || '').trim();
		if (!id.endsWith('@g.us')) return undefined;
		const cached = this.groupMetadataCache.get<any>(id);
		if (cached) return cached;
		const lastKnown = this.lastGroupMetadata.get(id);
		if (!this.socket || typeof this.socket.groupMetadata !== 'function') return lastKnown;
		try {
			return this.rememberGroupMetadata(id, await this.socket.groupMetadata(id)) || lastKnown;
		} catch (error) {
			if (lastKnown) {
				this.logger.warn(
					`[WA SEND] group members refresh failed for ${id} (${error instanceof Error ? error.message : String(error)}); sending with the last known members account=${this.accountId}`,
				);
			}
			return lastKnown;
		}
	}

	/** Last members seen per group, kept past the cache's lifetime as the fallback above. */
	private readonly lastGroupMetadata = new Map<string, any>();

	private rememberGroupMetadata(id: string, meta: any) {
		if (meta && Array.isArray(meta.participants)) {
			this.groupMetadataCache.set(id, meta);
			this.lastGroupMetadata.delete(id);
			this.lastGroupMetadata.set(id, meta);
			trimMapToMax(this.lastGroupMetadata, CACHE_MAX.groupSubject);
		}
		return meta || undefined;
	}

	private emit(event: WhatsAppProviderEvent) {
		for (const listener of this.listeners) {
			try {
				void Promise.resolve(listener(event)).catch((error) => {
					this.logger.warn(
						`Baileys event listener failed: ${
							error instanceof Error ? error.message : String(error)
						}`,
					);
				});
			} catch (error) {
				this.logger.warn(
					`Baileys event listener threw: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			}
		}
	}

	getQr() {
		return this.qr;
	}

	getPairingCode() {
		return this.pairingCode;
	}

	getState() {
		return this.state;
	}

	getChatStoreCooldownMs() {
		return 0;
	}

	resetChatStoreCooldown() {}

	async isChatStoreHydrated() {
		return this.isHistoryReady();
	}

	async isHistoryReady() {
		if (this.state !== 'connected') return false;
		// Do not treat socket-open as "inbox ready". WhatsApp still has to send
		// messaging-history.set; bootstrapping immediately produced a 1–2 chat
		// inbox and left every other thread without messages.
		if (this.historySyncChunks > 0) return true;
		if (!this.connectedAtMs) return false;
		const openForMs = Date.now() - this.connectedAtMs;
		// Some sessions never emit history (phone asleep). Give WhatsApp a window,
		// then proceed with whatever chats.upsert already delivered.
		if (this.chats.size > 0 && openForMs >= 8_000) return true;
		return openForMs >= 12_000;
	}

	private sessionDir() {
		return path.join(sessionRoot(), this.accountId);
	}

	/**
	 * A relink reconnects the socket a few times (515 restart, network blips). Sends made in that
	 * window used to fail at once with "not connected" / "Connection Closed"; they now wait for it.
	 */
	private async waitUntilConnected(timeoutMs = 25_000) {
		const ready = () => Boolean(this.socket) && this.state === 'connected';
		if (ready()) return;
		const recovering = ['connecting', 'disconnected', 'reconnecting'].includes(String(this.state));
		if (recovering && !this.closing) {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline && !this.closing) {
				await new Promise(resolve => setTimeout(resolve, 250));
				if (ready()) return;
				if (!['connecting', 'disconnected', 'reconnecting'].includes(String(this.state))) break;
			}
		}
		throw new Error('WhatsApp account is not connected');
	}

	/** True for errors that mean the socket dropped under the send, not that the send is invalid. */
	/** Baileys' id generator, captured on connect so a resent message keeps its id. */
	private generateMessageId: ((userId?: string) => string) | null = null;

	private isSocketDropError(error: unknown) {
		const text = String((error as any)?.message || error || '');
		return /connection closed|connection lost|connection terminated|socket closed|not connected/i.test(text);
	}

	/**
	 * Sends with a fixed message id; if the socket drops mid-send, waits for the reconnect and
	 * sends the same id again (the same id is one message for WhatsApp, not a duplicate).
	 */
	private async sendWithReconnect(jid: string, content: any, options: any = {}) {
		const messageId = options.messageId || this.generateMessageId?.(this.socket?.user?.id) || undefined;
		const sendOptions = messageId ? { ...options, messageId } : options;
		try {
			return await this.socket!.sendMessage(jid, content, sendOptions);
		} catch (error) {
			// Without a fixed id a second attempt could deliver the message twice.
			if (!messageId || !this.isSocketDropError(error)) throw error;
			this.logger.warn(`[WA] send hit a closed socket account=${this.accountId}; retrying after reconnect`);
			await this.waitUntilConnected();
			return this.socket!.sendMessage(jid, content, sendOptions);
		}
	}

	private setState(status: string, extra: Partial<Extract<WhatsAppProviderEvent, { type: 'connection' }>> = {}) {
		this.state = status;
		// Every (re)connect starts as `unavailable` (markOnlineOnConnect=false).
		this.onlinePresence = false;
		this.emit({ type: 'connection', status, ...extra });
	}

	private rememberHistoryMessageId(id: string) {
		const key = String(id || '').trim();
		if (!key) return;
		this.recentHistoryMessageIds.add(key);
		// Evict oldest ids only — never wipe the whole set (that re-opens duplicates).
		if (this.recentHistoryMessageIds.size > CACHE_MAX.historyMessageIds) {
			const drop =
				this.recentHistoryMessageIds.size - CACHE_MAX.historyMessageIdsKeep;
			let i = 0;
			for (const old of this.recentHistoryMessageIds) {
				this.recentHistoryMessageIds.delete(old);
				i += 1;
				if (i >= drop) break;
			}
		}
	}

	private rememberChat(chatId: string, patch: Record<string, unknown> = {}) {
		if (!chatId || isStatusBroadcastJid(chatId)) return;
		const prev = this.chats.get(chatId) || {
			id: { _serialized: chatId },
			name: null,
			t: 0,
			unreadCount: 0,
		};
		const patchedName = patch.name != null ? String(patch.name).trim() || null : undefined;
		const next = {
			...prev,
			...patch,
			// Prefer a real display name over raw LID/phone digits.
			name:
				patchedName && !isWeakDisplayName(patchedName, chatId)
					? patchedName
					: prev.name && !isWeakDisplayName(String(prev.name), chatId)
						? prev.name
						: patchedName || prev.name || null,
			id: { _serialized: chatId },
		};
		// Refresh insertion order for LRU-ish trim (delete+set).
		if (this.chats.has(chatId)) this.chats.delete(chatId);
		this.chats.set(chatId, next);
		trimMapToMax(this.chats, CACHE_MAX.chats);
	}

	private rememberLidMapping(lid: string | null | undefined, pn: string | null | undefined) {
		const lidId = lid ? jidOf(lid) || String(lid).trim() : '';
		const pnRaw = pn ? String(pn).trim() : '';
		if (!lidId || !pnRaw) return;
		const digits = pnRaw.includes('@') ? pnRaw.split('@')[0].split(':')[0] : pnRaw.replace(/\D/g, '');
		if (!digits) return;
		if (this.lidToPn.has(lidId)) this.lidToPn.delete(lidId);
		this.lidToPn.set(lidId, digits);
		const hosted = lidId.replace(/@lid$/i, '@hosted.lid');
		if (hosted !== lidId) {
			if (this.lidToPn.has(hosted)) this.lidToPn.delete(hosted);
			this.lidToPn.set(hosted, digits);
		}
		trimMapToMax(this.lidToPn, CACHE_MAX.lidToPn);
	}

	private rememberContact(contact: any) {
		if (!contact) return;
		const id = jidOf(contact.id) || jidOf(contact);
		if (!id || isStatusBroadcastJid(id)) return;
		const lid = contact.lid ? jidOf(contact.lid) : id.endsWith('@lid') || id.endsWith('@hosted.lid') ? id : null;
		const phoneJid = contact.phoneNumber
			? jidOf(contact.phoneNumber)
			: id.endsWith('@c.us') || id.endsWith('@s.whatsapp.net')
				? id
				: null;
		const phoneDigits = phoneJid
			? phoneJid.split('@')[0].split(':')[0].replace(/\D/g, '')
			: null;
		// Baileys: `name` / verifiedName / shortName = address book.
		// `notify` / pushname = WhatsApp profile display name the peer set.
		const savedRaw = [contact.name, contact.verifiedName, contact.shortName]
			.map((v) => String(v || '').trim())
			.find((v) => v && !isWeakDisplayName(v, id, phoneDigits)) || null;
		const pushRaw = [contact.notify, contact.pushname, contact.pushName]
			.map((v) => String(v || '').trim())
			.find((v) => v && !isWeakDisplayName(v, id, phoneDigits)) || null;
		const picUrl =
			resolveWhatsAppPictureUrl(contact.imgUrl) ||
			resolveWhatsAppPictureUrl(contact.profilePictureUrl) ||
			null;
		const merge = (key: string) => {
			if (!key) return;
			const prev = this.contacts.get(key) || { id: key };
			const nextSaved =
				savedRaw ||
				(prev.name && !isWeakDisplayName(String(prev.name), key, phoneDigits || prev.phoneNumber)
					? prev.name
					: null);
			const nextNotify = pushRaw || prev.notify || null;
			const nextPic = picUrl || resolveWhatsAppPictureUrl(prev.imgUrl) || null;
			if (this.contacts.has(key)) this.contacts.delete(key);
			this.contacts.set(key, {
				...prev,
				id: key,
				// Never promote pushName into the address-book slot.
				name: nextSaved,
				notify: nextNotify,
				phoneNumber: phoneDigits || prev.phoneNumber || null,
				lid: lid || prev.lid || null,
				imgUrl: nextPic,
			});
			if (nextPic) this.attachChatPicture(key, nextPic);
		};
		merge(id);
		if (lid) merge(lid);
		if (phoneDigits) {
			merge(`${phoneDigits}@c.us`);
			merge(`${phoneDigits}@s.whatsapp.net`);
		}
		if (lid && phoneDigits) this.rememberLidMapping(lid, phoneDigits);
		trimMapToMax(this.contacts, CACHE_MAX.contacts);
		// Address-book name replaces a profile name already copied onto the chat.
		if (savedRaw) {
			const keys = [id, lid, phoneDigits ? `${phoneDigits}@c.us` : null].filter(Boolean) as string[];
			for (const key of keys) {
				if (key.endsWith('@g.us') || key.endsWith('@newsletter')) continue;
				this.rememberChat(key, { name: savedRaw });
			}
		}
	}

	/** Name saved on the phone. Profile pushName is not this. */
	private savedContactName(chatId: string): string | null {
		const id = jidOf(chatId) || String(chatId || '').trim();
		if (!id) return null;
		const hit = this.contacts.get(id);
		const phone = hit?.phoneNumber || this.lidToPn.get(id) || null;
		const own =
			hit?.name && !isWeakDisplayName(hit.name, id, phone) ? String(hit.name).trim() : '';
		if (own) return own;
		if (!phone) return null;
		const byPhone =
			this.contacts.get(`${phone}@c.us`) || this.contacts.get(`${phone}@s.whatsapp.net`);
		const saved = String(byPhone?.name || '').trim();
		return saved && !isWeakDisplayName(saved, id, phone) ? saved : null;
	}

	private contactDisplayName(chatId: string): string | null {
		const id = jidOf(chatId) || String(chatId || '').trim();
		if (!id) return null;
		const hit = this.contacts.get(id);
		const phone = hit?.phoneNumber || this.lidToPn.get(id) || null;
		const label =
			(hit?.name && !isWeakDisplayName(hit.name, id, phone) ? hit.name : null) ||
			(hit?.notify && !isWeakDisplayName(hit.notify, id, phone) ? hit.notify : null) ||
			null;
		if (label) return label;
		if (phone) {
			const byPhone =
				this.contacts.get(`${phone}@c.us`) || this.contacts.get(`${phone}@s.whatsapp.net`);
			const phoneLabel =
				(byPhone?.name && !isWeakDisplayName(byPhone.name, id, phone)
					? byPhone.name
					: null) ||
				(byPhone?.notify && !isWeakDisplayName(byPhone.notify, id, phone)
					? byPhone.notify
					: null);
			if (phoneLabel) return phoneLabel;
		}
		return null;
	}

	private async fetchGroupSubject(groupId: string): Promise<string | null> {
		const id = jidOf(groupId) || String(groupId || '').trim();
		if (!id.endsWith('@g.us')) return null;
		if (this.groupSubjectCache.has(id)) return this.groupSubjectCache.get(id) || null;
		const known = this.groupMetadataCache.get<any>(id);
		if (!known && (!this.socket || this.state !== 'connected')) return null;
		try {
			const meta =
				known || this.rememberGroupMetadata(id, await this.socket.groupMetadata(id));
			const subject = String(meta?.subject || '').trim() || null;
			this.groupSubjectCache.set(id, subject);
			trimMapToMax(this.groupSubjectCache, CACHE_MAX.groupSubject);
			if (subject) this.rememberChat(id, { name: subject });
			return subject;
		} catch (error) {
			this.logger.debug(
				`groupMetadata failed for ${this.accountId}/${id}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
			this.groupSubjectCache.set(id, null);
			trimMapToMax(this.groupSubjectCache, CACHE_MAX.groupSubject);
			return null;
		}
	}

	private attachChatPicture(chatId: string, url: string | null) {
		const id = jidOf(chatId) || String(chatId || '').trim();
		if (!id || !url) return;
		if (!this.chats.has(id)) this.rememberChat(id);
		const chat = this.chats.get(id);
		if (!chat) return;
		chat.imgUrl = url;
		chat.profilePicThumbObj = { ...(chat.profilePicThumbObj || {}), eurl: url };
	}

	private async fetchNewsletterName(newsletterId: string): Promise<string | null> {
		const meta = await this.fetchNewsletterMetadata(newsletterId);
		return meta.name;
	}

	private async fetchNewsletterMetadata(
		newsletterId: string,
	): Promise<{ name: string | null; pictureUrl: string | null }> {
		const id = jidOf(newsletterId) || String(newsletterId || '').trim();
		if (!id.endsWith('@newsletter')) return { name: null, pictureUrl: null };
		const cachedName = this.newsletterNameCache.has(id)
			? this.newsletterNameCache.get(id) || null
			: undefined;
		const cachedPicture = this.avatarUrlCache.get(id);
		if (cachedName !== undefined && cachedPicture) {
			return {
				name: cachedName,
				pictureUrl: cachedPicture.url || null,
			};
		}
		if (!this.socket || this.state !== 'connected') {
			return { name: cachedName || null, pictureUrl: cachedPicture?.url || null };
		}
		let name = cachedName || null;
		let pictureUrl = cachedPicture?.url || null;
		if (typeof this.socket.newsletterMetadata === 'function' && cachedName === undefined) {
			try {
				const meta = await this.socket.newsletterMetadata('jid', id);
				name = newsletterDisplayName(meta) || name;
				pictureUrl = newsletterPictureUrl(meta) || pictureUrl;
			} catch {
				/* keep fallbacks below */
			}
			this.newsletterNameCache.set(id, name);
			trimMapToMax(this.newsletterNameCache, CACHE_MAX.newsletterName);
			if (name) {
				this.rememberChat(id, { name });
				this.rememberContact({ id, name, verifiedName: name });
			}
		}
		if (!pictureUrl && typeof this.socket.profilePictureUrl === 'function') {
			try {
				const jid = toBaileysJid(id) || id;
				pictureUrl = String((await this.socket.profilePictureUrl(jid, 'preview')) || '').trim() || null;
			} catch (error) {
				this.logger.debug(
					`profilePictureUrl failed for ${this.accountId}/${id}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
				pictureUrl = pictureUrl || null;
			}
		}
		this.avatarUrlCache.set(id, { url: pictureUrl, at: Date.now() });
		trimMapToMax(this.avatarUrlCache, CACHE_MAX.avatarUrl);
		this.attachChatPicture(id, pictureUrl);
		return { name, pictureUrl };
	}

	/** Drops least-recently-touched chat buckets until both the chat and total-message caps hold. */
	private evictRememberedChats(keepChatId: string) {
		for (const [chatId, bucket] of this.messagesByChat) {
			if (
				this.messagesByChat.size <= CACHE_MAX.messagesByChat &&
				this.rememberedMessageCount <= CACHE_MAX.rememberedMessages
			) {
				return;
			}
			if (chatId === keepChatId) continue;
			this.rememberedMessageCount = Math.max(0, this.rememberedMessageCount - bucket.size);
			this.messagesByChat.delete(chatId);
		}
	}

	private rememberMessage(normalized: NormalizedWhatsAppMessage, rawMessage?: any) {
		if (!normalized.chatId || !normalized.providerMessageId) return;
		let bucket = this.messagesByChat.get(normalized.chatId);
		if (!bucket) {
			bucket = new Map();
			this.messagesByChat.set(normalized.chatId, bucket);
		} else {
			// Touch chat bucket for LRU-ish eviction of whole chats.
			this.messagesByChat.delete(normalized.chatId);
			this.messagesByChat.set(normalized.chatId, bucket);
		}
		if (!bucket.has(normalized.providerMessageId)) this.rememberedMessageCount += 1;
		bucket.set(normalized.providerMessageId, normalized);
		if (rawMessage?.message) {
			this.rawByMessageId.set(normalized.providerMessageId, rawMessage);
		}
		// Cap per-chat memory so long-lived sessions do not grow forever.
		const perChatMax = CACHE_MAX.perChatMessages;
		if (bucket.size > perChatMax) {
			const keys = [...bucket.keys()].slice(0, bucket.size - perChatMax);
			for (const key of keys) {
				bucket.delete(key);
				this.rawByMessageId.delete(key);
				this.reactionsByMessageId.delete(key);
			}
			this.rememberedMessageCount -= keys.length;
		}
		this.evictRememberedChats(normalized.chatId);
		trimMapToMax(this.rawByMessageId, CACHE_MAX.rawByMessageId);
		trimMapToMax(this.reactionsByMessageId, CACHE_MAX.reactions);
		if (normalized.contactName && !normalized.fromMe) {
			const contactId = normalized.chatId.endsWith('@g.us')
				? normalized.senderWaId || normalized.chatId
				: normalized.chatId;
			if (contactId) {
				// pushName only — never write into the address-book `name` slot.
				this.rememberContact({
					id: contactId,
					notify: normalized.contactName,
				});
			}
		}
		const ts = normalized.timestamp?.getTime?.() || Date.now();
		const existingName = this.chats.get(normalized.chatId)?.name || null;
		// In groups contactName is the sender (a member), never the group title.
		const nextName = normalized.chatId.endsWith('@g.us')
			? this.groupSubjectCache.get(normalized.chatId) || existingName
			: this.contactDisplayName(normalized.chatId) ||
				(normalized.contactName &&
				!isWeakDisplayName(normalized.contactName, normalized.chatId)
					? normalized.contactName
					: null) ||
				existingName;
		const fromHistory = Boolean((normalized as any).__fromHistory);
		const prevUnread = Number(this.chats.get(normalized.chatId)?.unreadCount) || 0;
		let nextUnread = prevUnread;
		if (!fromHistory && !normalized.fromMe) nextUnread = prevUnread + 1;
		// Outbound send must not wipe unreads — only an explicit mark-read does that.
		this.rememberChat(normalized.chatId, {
			t: Math.floor(ts / 1000),
			name: nextName,
			unreadCount: nextUnread,
			lastMessage: {
				id: { _serialized: normalized.providerMessageId },
				body: normalized.text,
				t: Math.floor(ts / 1000),
				fromMe: normalized.fromMe,
				type: normalized.type,
			},
		});
		if (
			normalized.chatId.endsWith('@newsletter') &&
			isWeakDisplayName(nextName, normalized.chatId) &&
			!this.newsletterNameCache.has(normalized.chatId)
		) {
			void this.fetchNewsletterName(normalized.chatId);
		}
	}

	private ownUserJid(): string {
		const full = String(this.socket?.user?.id || this.socket?.user?.lid || '').trim();
		if (!full) return '';
		const bare = full.includes(':') ? full.split(':')[0] : full.split('@')[0];
		const domain = full.includes('@') ? full.split('@')[1] : 's.whatsapp.net';
		return jidOf(`${bare}@${domain}`) || jidOf(full);
	}

	getOwnPushName(): string | null {
		return String(this.socket?.authState?.creds?.me?.name || '').trim() || null;
	}

	getOwnJids(): string[] {
		const ids = [this.socket?.user?.id, this.socket?.user?.lid]
			.map((value) => String(value || '').trim())
			.filter(Boolean)
			.map((full) => {
				const [user, server] = full.split('@');
				return `${String(user || '').split(':')[0]}@${server || 's.whatsapp.net'}`;
			});
		return [...new Set(ids)];
	}

	private statusSerializedId(raw: any): string {
		const id = String(raw?.key?.id || '').trim();
		const fromMe = Boolean(raw?.key?.fromMe);
		const participant =
			jidOf(raw?.key?.participant) ||
			jidOf(raw?.key?.participantAlt) ||
			jidOf(raw?.key?.remoteJidAlt) ||
			(fromMe ? this.ownUserJid() : '');
		if (!id) return '';
		return `${fromMe ? 'true' : 'false'}_status@broadcast_${id}${
			participant ? `_${participant}` : ''
		}`;
	}

	private emitStatusChanged() {
		if (this.statusChangeTimer) clearTimeout(this.statusChangeTimer);
		this.statusChangeTimer = setTimeout(() => {
			this.statusChangeTimer = null;
			this.emit({ type: 'status_changed' });
		}, 750);
	}

	private pruneExpiredStatuses() {
		const cutoff = Date.now() / 1000 - 24 * 60 * 60;
		for (const [id, item] of this.statusesById) {
			if (Number(item?.timestamp) > 0 && Number(item.timestamp) < cutoff) {
				this.statusesById.delete(id);
				this.statusRawById.delete(id);
				const messageId = String(item?.messageId || '').trim();
				if (messageId) this.statusRawById.delete(messageId);
			}
		}
		if (this.statusesById.size > CACHE_MAX.statuses) {
			const extra = [...this.statusesById.keys()].slice(
				0,
				this.statusesById.size - CACHE_MAX.statuses,
			);
			for (const id of extra) {
				const item = this.statusesById.get(id);
				this.statusesById.delete(id);
				this.statusRawById.delete(id);
				const messageId = String(item?.messageId || '').trim();
				if (messageId) this.statusRawById.delete(messageId);
			}
		}
		trimMapToMax(this.statusRawById, CACHE_MAX.statusRaw);
	}

	/**
	 * Baileys marks a status@broadcast message as ours only when its sender is our phone JID
	 * (groups check the LID too, broadcasts do not). Stories and likes we send from the phone
	 * arrive under our LID, so they came in as someone else's: own stories listed as a
	 * contact's, with no viewers. Set `fromMe` when the sender is any of our own ids.
	 */
	private claimOwnBroadcast(raw: any) {
		if (!raw?.key || raw.key.fromMe) return;
		const remoteJid = jidOf(raw.key.remoteJid) || String(raw.key.remoteJid || '');
		if (!isStatusBroadcastJid(remoteJid)) return;
		const own = this.getOwnJids();
		if (!own.length) return;
		const senders = [raw.key.participant, raw.key.participantAlt, raw.participant]
			.map((value) => String(value || '').trim())
			.filter(Boolean);
		if (senders.some((jid) => isOwnReceiptJid(jid, own))) {
			raw.key = { ...raw.key, fromMe: true };
		}
	}

	private decryptMessageNode: ((...args: any[]) => any) | null = null;
	private buildAckStanza: ((node: any, errorCode?: number, meId?: string) => any) | null = null;
	/** <status> stanzas seen this session (debug view). */
	private statusStanzaCount = 0;

	/**
	 * A story delivered as a top-level <status> stanza: read it like a status@broadcast message
	 * (same encryption: sender key, SKDM, our PN/LID key fallback, phone recovery), keep it through
	 * rememberStatus, and always ack it the way Baileys acks other stanzas.
	 */
	async handleStatusStanza(node: any, socket: any) {
		const attrs = node?.attrs || {};
		this.statusStanzaCount += 1;
		const encTypes = (Array.isArray(node?.content) ? node.content : [])
			.filter((child: any) => child?.tag === 'enc')
			.map((child: any) => child?.attrs?.type || '?');
		let retried = false;
		try {
			const from = String(attrs.from || '');
			const isGroupStatus = from.endsWith('@g.us');
			if (encTypes.length && !isGroupStatus && this.decryptMessageNode && socket?.signalRepository) {
				// Same shape as <message from="status@broadcast" participant="poster">.
				const participant = String(attrs.participant || (from.endsWith('@broadcast') ? '' : from) || '');
				if (participant) {
					const stanza = {
						...node,
						tag: 'message',
						attrs: { ...attrs, from: 'status@broadcast', participant },
					};
					const me = socket?.authState?.creds?.me || {};
					const { fullMessage, decrypt } = this.decryptMessageNode(
						stanza,
						me.id,
						me.lid || '',
						socket.signalRepository,
						this.baileysLogger(),
					);
					await decrypt();
					const kept = this.rememberStatus(fullMessage);
					// Likes on our stories and a poster deleting a story come the same way; they
					// used to be read and then dropped here, so some likes never reached the list.
					const handled =
						!kept && Boolean(fullMessage?.message)
							? this.ingestRevoke(fullMessage)
								? 'revoke'
								: this.ingestReaction(fullMessage)
									? 'like'
									: ''
							: '';
					if (handled === 'like') this.statusLikeStanzas += 1;
					const failure = statusDecryptFailure(fullMessage, attrs.t);
					if (failure) {
						retried = await this.requestStatusRetry(node, socket, encTypes, failure);
					}
					this.logger.log(
						`[WA STORIES] <status> stanza id=${attrs.id || '?'} from=${participant} type=${attrs.type || '?'} enc=${encTypes.join(',')} kept=${kept}${handled ? ` handled=${handled}` : ''}${failure ? ` failed="${failure}" retry_sent=${retried}` : ''} account=${this.accountId}`,
					);
				}
			} else {
				this.logger.log(
					`[WA STORIES] <status> stanza id=${attrs.id || '?'} from=${from || '?'} type=${attrs.type || '?'} enc=${encTypes.join(',') || 'none'} acked-only account=${this.accountId}`,
				);
			}
		} catch (error) {
			this.logger.warn(
				`[WA STORIES] <status> stanza id=${attrs.id || '?'} could not be read: ${error instanceof Error ? error.message : String(error)} account=${this.accountId}`,
			);
		} finally {
			// Ack even when it could not be read: an unacked <status> makes the server end the stream.
			try {
				const me = socket?.authState?.creds?.me?.id;
				// After a retry receipt, ack with "unhandled" (500) like Baileys does for messages it
				// could not decrypt, so the server keeps the story for the resend.
				const ack = this.buildAckStanza
					? this.buildAckStanza(node, retried ? 500 : undefined, me)
					: {
							tag: 'ack',
							attrs: {
								id: attrs.id,
								to: attrs.from,
								class: 'status',
								...(attrs.participant ? { participant: attrs.participant } : {}),
								...(attrs.recipient ? { recipient: attrs.recipient } : {}),
								...(attrs.type ? { type: attrs.type } : {}),
							},
						};
				await socket?.sendNode?.(ack);
			} catch (error) {
				this.logger.warn(`[WA STORIES] <status> ack failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
	}

	/** Retry receipts sent for stories we could not decrypt (debug view). */
	private statusRetryReceipts = 0;
	/** Likes on our stories that came as a <status> stanza (debug view). */
	private statusLikeStanzas = 0;

	/**
	 * We could not open a story: ask the poster's phone to send it again (WhatsApp's retry
	 * receipt). Their phone answers with the story plus their story key (SKDM), which we
	 * missed: it came with a story from before <status> stanzas were read, so the phone
	 * thinks we have it and every later story stays unreadable until it is sent again.
	 * Baileys does this for every <message> it cannot decrypt; <status> goes around Baileys.
	 */
	private async requestStatusRetry(node: any, socket: any, encTypes: string[], failure: string) {
		if (typeof socket?.sendRetryRequest !== 'function') return false;
		try {
			// The receipt goes back to whoever sent the stanza (to = its `from`, with its participant).
			await socket.sendRetryRequest({ ...node, tag: 'message' }, encTypes.length === 0);
			this.statusRetryReceipts += 1;
			return true;
		} catch (error) {
			this.logger.warn(
				`[WA STORIES] <status> retry receipt failed id=${node?.attrs?.id || '?'} (${failure}): ${error instanceof Error ? error.message : String(error)} account=${this.accountId}`,
			);
			return false;
		}
	}

	/** Pino-shaped logger for Baileys helpers called directly. */
	/**
	 * The socket's logger: Baileys' usual one (pino at info), plus a hook on the "unprocessable
	 * update" debug line, which is where the phone's favourite stickers end up.
	 */
	private socketLoggerInstance: any = null;
	private socketLogger() {
		if (this.socketLoggerInstance) return this.socketLoggerInstance;
		let base: any;
		try {
			// eslint-disable-next-line @typescript-eslint/no-var-requires
			base = require('pino')({ level: process.env.WHATSAPP_BAILEYS_LOG_LEVEL || 'info' }).child({ class: 'baileys' });
		} catch {
			return undefined;
		}
		const wrap = (target: any): any =>
			new Proxy(target, {
				get: (t, prop) => {
					if (prop === 'debug') {
						return (obj: any, msg?: string) => {
							if (msg === 'unprocessable update') this.onUnprocessedSyncAction(obj);
							return t.debug(obj, msg);
						};
					}
					if (prop === 'child') return (...args: any[]) => wrap(t.child(...args));
					const value = t[prop];
					return typeof value === 'function' ? value.bind(t) : value;
				},
			});
		this.socketLoggerInstance = wrap(base);
		return this.socketLoggerInstance;
	}

	private onUnprocessedSyncAction(obj: any) {
		const action = obj?.syncAction?.syncAction?.value?.stickerAction;
		if (!action) {
			this.phoneStickerDiag.otherUpdates += 1;
			return;
		}
		this.phoneStickerDiag.stickerUpdates += 1;
		const key = String(
			action.imageHash ? Buffer.from(action.imageHash).toString('base64') : action.directPath || '',
		);
		if (!key) return;
		this.phoneStickersSeenAt = Date.now();
		if (action.isFavorite === false) {
			this.phoneStickers.delete(key);
			return;
		}
		if (!action.directPath && !action.url) return;
		this.phoneStickers.set(key, { ...action, key });
	}

	/** Stickers favourited on the phone that WhatsApp has told this session about. */
	phoneStickerList() {
		return [...this.phoneStickers.values()].map((item) => ({
			key: item.key,
			mimeType: item.mimetype || 'image/webp',
			isLottie: Boolean(item.isLottie),
			fileLength: Number(item.fileLength) || null,
		}));
	}

	/**
	 * Ask the phone for its favourite stickers again: forget the stored app-state versions so
	 * WhatsApp sends full snapshots (same trick as pullAddressBook), then wait for them.
	 */
	async refreshPhoneStickers(timeoutMs = 20_000) {
		const socket = this.socket as { resyncAppState?: (names: string[], initial: boolean) => Promise<void> } | null;
		if (!socket?.resyncAppState || this.state !== 'connected') return this.phoneStickerList();
		const before = this.phoneStickersSeenAt;
		this.phoneStickerDiag = { collections: [], stickerUpdates: 0, otherUpdates: 0 };
		// favourite stickers can sit in any of the non-critical collections
		for (const collection of ['regular_low', 'regular', 'regular_high']) {
			try {
				if (this.authKeys?.set) {
					await this.authKeys.set({ 'app-state-sync-version': { [collection]: null } });
				}
				await withTimeout(socket.resyncAppState([collection], false), timeoutMs, `resync ${collection}`);
				this.phoneStickerDiag.collections.push({ name: collection, ok: true });
			} catch (error) {
				this.phoneStickerDiag.collections.push({ name: collection, ok: false, error: error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160) });
				this.logger.warn(
					`Phone stickers: resync ${collection} failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			if (this.phoneStickersSeenAt !== before) break;
		}
		return this.phoneStickerList();
	}

	/** What the last refreshPhoneStickers saw: collections read (or why not), sticker vs other updates. */
	getPhoneStickerDiag() {
		return { ...this.phoneStickerDiag, collections: [...this.phoneStickerDiag.collections], connected: this.state === 'connected' };
	}

	/** This account's own chat ("Message yourself"), or '' when not connected. */
	ownChatJid(): string {
		return this.ownUserJid();
	}

	/** Download one phone sticker (decrypted bytes), or null. */
	async downloadPhoneSticker(key: string): Promise<Buffer | null> {
		const item = this.phoneStickers.get(key);
		if (!item) return null;
		try {
			const baileys = (await loadBaileysModule()) as any;
			const node = {
				url: item.url || (item.directPath ? baileys.getUrlFromDirectPath?.(item.directPath) : undefined),
				directPath: item.directPath,
				mediaKey: item.mediaKey,
				mimetype: item.mimetype,
				fileLength: item.fileLength,
			};
			const stream = await withTimeout(
				baileys.downloadContentFromMessage(node, 'sticker'),
				30_000,
				'phone sticker download',
			);
			return await withTimeout(readPlaintextStream(stream as any, 8 * 1024 * 1024), 30_000, 'phone sticker read');
		} catch (error) {
			this.logger.warn(
				`Phone sticker download failed: ${error instanceof Error ? error.message : String(error)}`,
			);
			return null;
		}
	}

	private baileysLogger() {
		const noop = () => undefined;
		const self: any = {
			error: (obj: any, msg?: string) => this.logger.debug?.(`[baileys] ${msg || ''} ${obj?.err?.message || ''}`),
			warn: noop,
			info: noop,
			debug: noop,
			trace: noop,
			child: () => self,
			level: 'silent',
		};
		return self;
	}

	private storySenderKey(raw: any): string {
		return (
			jidOf(raw?.key?.participantAlt) ||
			jidOf(raw?.key?.remoteJidAlt) ||
			jidOf(raw?.key?.participant) ||
			String(raw?.key?.participant || '?')
		);
	}

	private emptyStoryDiag() {
		return { kept: 0, failed: 0, recovered: 0, lastError: null as string | null, lastAt: 0, keyFallbacks: 0 };
	}

	private noteStoryOutcome(raw: any, outcome: 'kept' | 'failed' | 'recovered', error: string | null = null) {
		if (raw?.key?.fromMe) return;
		const sender = this.storySenderKey(raw);
		const entry = this.storyDiagnostics.get(sender) || this.emptyStoryDiag();
		entry[outcome] += 1;
		if (error) entry.lastError = error.slice(0, 160);
		entry.lastAt = Date.now();
		this.storyDiagnostics.set(sender, entry);
		if (this.storyDiagnostics.size > 2000) {
			this.storyDiagnostics.delete(this.storyDiagnostics.keys().next().value as string);
		}
	}

	/** Called by the key store when a sender key was found only under the person's other address. */
	private noteSenderKeyFallback(requested: string, found: string) {
		if (!requested.startsWith('status@broadcast::')) return;
		const address = String(requested.split('::')[1] || '');
		const lid = address.endsWith('_1') || address.endsWith('_129');
		const user = address.split('_')[0];
		// Same normalisation as storySenderKey (jidOf), so fallbacks land on the sender's own row.
		const sender = jidOf(lid ? `${user}@lid` : `${user}@s.whatsapp.net`) || `${user}@${lid ? 'lid' : 'c.us'}`;
		const entry = this.storyDiagnostics.get(sender) || this.emptyStoryDiag();
		if (entry.keyFallbacks === 0) {
			this.logger.log(`[WA STORIES] sender key found under the other address: ${requested} -> ${found} account=${this.accountId}`);
		}
		entry.keyFallbacks += 1;
		this.storyDiagnostics.set(sender, entry);
	}

	/**
	 * A story we could not decrypt is asked from our own phone (which decrypted it), like WhatsApp
	 * Web's "waiting for this message". Baileys only asks the sender to resend, which some phones
	 * never answer for stories. One request at a time, spaced, through the phone request gate.
	 */
	private queueStoryRecovery(raw: any) {
		const id = String(raw?.key?.id || '').trim();
		if (!id || raw?.key?.fromMe) return;
		if (!autoPhoneSyncEnabled()) return; // no "Finished syncing…" on the phone for every story
		const published = Number(raw?.messageTimestamp) || 0;
		if (published && Date.now() / 1000 - published > 24 * 60 * 60) return; // expired story
		if (this.storyRecoveryQueue.has(id) || this.storyRecoveryQueue.size >= 200) return;
		this.storyRecoveryQueue.set(id, { raw, queuedAt: Date.now() });
		void this.runStoryRecovery();
	}

	private async runStoryRecovery() {
		if (this.storyRecoveryRunning) return;
		this.storyRecoveryRunning = true;
		try {
			while (this.storyRecoveryQueue.size && this.state === 'connected') {
				const sock = this.socket;
				if (!sock || typeof sock.requestPlaceholderResend !== 'function') break;
				const [id, item] = this.storyRecoveryQueue.entries().next().value as [string, { raw: any; queuedAt: number }];
				if (Date.now() - item.queuedAt > 30 * 60_000) {
					this.storyRecoveryQueue.delete(id);
					continue;
				}
				const key = {
					remoteJid: 'status@broadcast',
					id,
					fromMe: false,
					participant: item.raw?.key?.participant || undefined,
				};
				const outcome = await this.phoneRequests.run('placeholder_resend', `story:${id}`, async () => {
					// msgData keeps the original key (LID / phone alt) for the phone's reply.
					await sock.requestPlaceholderResend(key, {
						key: item.raw?.key,
						messageTimestamp: item.raw?.messageTimestamp,
						pushName: item.raw?.pushName,
					});
					const started = Date.now();
					while (Date.now() - started < 8_000) {
						await waitMs(400);
						if (!this.storyRecoveryQueue.has(id)) return true; // rememberStatus kept it
					}
					return false;
				});
				if (
					this.storyRecoveryQueue.has(id) &&
					(outcome === 'skipped_rate_limit' || outcome === 'skipped_phone_unresponsive')
				) {
					// The gate held it back (too many phone requests / phone not answering): keep the
					// story queued and try again later instead of losing it.
					await waitMs(15_000);
					continue;
				}
				if (this.storyRecoveryQueue.has(id)) {
					this.storyRecoveryQueue.delete(id);
					this.logger.warn(`[WA STORIES] phone did not resend story id=${id} outcome=${outcome} account=${this.accountId}`);
				}
				await waitMs(1_500);
			}
		} finally {
			this.storyRecoveryRunning = false;
		}
	}

	/** Per-sender story outcomes for the debug view, with where that sender's story key is stored. */
	async getStoryDiagnostics() {
		const rows = [...this.storyDiagnostics.entries()].sort((a, b) => b[1].lastAt - a[1].lastAt).slice(0, 300);
		const readRaw = this.rawAuthGet;
		const out: any[] = [];
		for (const [sender, entry] of rows) {
			let keyStored: 'phone' | 'lid' | 'both' | 'none' | 'unknown' = 'unknown';
			if (readRaw) {
				try {
					const user = sender.split('@')[0].split(':')[0];
					const isLid = sender.endsWith('@lid') || sender.endsWith('@hosted.lid');
					const mapKey = isLid ? `${user}_reverse` : user;
					const mapped = String((await readRaw('lid-mapping', [mapKey]))?.[mapKey] || '');
					const pnUser = isLid ? mapped : user;
					const lidUser = isLid ? user : mapped;
					const pnId = pnUser ? `status@broadcast::${pnUser}::0` : '';
					const lidId = lidUser ? `status@broadcast::${lidUser}_1::0` : '';
					const found = await readRaw('sender-key', [pnId, lidId].filter(Boolean));
					const onPhone = Boolean(pnId && found[pnId]);
					const onLid = Boolean(lidId && found[lidId]);
					keyStored = onPhone && onLid ? 'both' : onPhone ? 'phone' : onLid ? 'lid' : 'none';
				} catch {
					keyStored = 'unknown';
				}
			}
			out.push({ sender, ...entry, lastAt: new Date(entry.lastAt).toISOString(), keyStored });
		}
		return {
			pendingPhoneRecovery: this.storyRecoveryQueue.size,
			statusStanzas: this.statusStanzaCount,
			statusRetryReceipts: this.statusRetryReceipts,
			statusLikeStanzas: this.statusLikeStanzas,
			senders: out,
		};
	}

	private rememberStatus(raw: any): boolean {
		const remoteJid = jidOf(raw?.key?.remoteJid) || String(raw?.key?.remoteJid || '');
		if (!isStatusBroadcastJid(remoteJid)) return false;
		this.claimOwnBroadcast(raw);
		// Every story that does not make it into the list says why (it used to vanish silently,
		// so a phone showing many stories and the site showing few left nothing to go on).
		const storyRef = () =>
			`id=${raw?.key?.id || '?'} from=${raw?.key?.participantAlt || raw?.key?.participant || (raw?.key?.fromMe ? 'me' : '?')} account=${this.accountId}`;
		if (!raw?.message) {
			this.logger.warn(
				`[WA STORIES] dropped ${storyRef()} reason=no_content stub=${raw?.messageStubType ?? 'none'} params=${JSON.stringify(raw?.messageStubParameters || [])}`,
			);
			this.noteStoryOutcome(raw, 'failed', String(raw?.messageStubParameters?.[0] || `stub ${raw?.messageStubType ?? 'none'}`));
			this.queueStoryRecovery(raw);
			return false;
		}
		const content = unwrapMessageContent(raw.message);
		if (!content || isControlOnlyContent(content)) {
			const keys = Object.keys(content || {}).filter(key => content?.[key] != null);
			// Likes and deletions on stories are handled by ingestReaction / ingestRevoke.
			if (!keys.some(key => key === 'reactionMessage' || key === 'protocolMessage' || key === 'encReactionMessage')) {
				this.logger.warn(`[WA STORIES] dropped ${storyRef()} reason=control_only keys=${keys.join(',') || 'none'}`);
			}
			return false;
		}
		const serialized = this.statusSerializedId(raw);
		if (!serialized) return false;
		const fromMe = Boolean(raw?.key?.fromMe);
		const senderWaId =
			jidOf(raw?.key?.participant) ||
			jidOf(raw?.key?.participantAlt) ||
			jidOf(raw?.key?.remoteJidAlt) ||
			(fromMe ? this.ownUserJid() : '') ||
			null;
		const type = detectType(content);
		const caption = messageText(content) || null;
		const published = toDate(raw.messageTimestamp);
		const timestamp = Math.floor(published.getTime() / 1000) || Math.floor(Date.now() / 1000);
		const contactName =
			(senderWaId ? this.contactDisplayName(senderWaId) : '') ||
			(!fromMe && String(raw.pushName || '').trim()) ||
			null;
		const item = {
			id: { _serialized: serialized, id: String(raw?.key?.id || ''), remote: 'status@broadcast' },
			messageId: String(raw?.key?.id || ''),
			author: { _serialized: senderWaId },
			from: { _serialized: senderWaId },
			sender: senderWaId,
			notifyName: contactName,
			contactName,
			timestamp,
			type,
			caption,
			body: type === 'text' ? caption : caption,
			fromMe,
			isOwn: fromMe,
		};
		if (!this.statusesById.has(serialized)) {
			const recovered = this.storyRecoveryQueue.delete(String(raw?.key?.id || ''));
			this.logger.log(
				`[WA STORIES] kept ${storyRef()} type=${type} own=${fromMe}${recovered ? ' recovered_from_phone=1' : ''} keys=${Object.keys(content).filter(key => content[key] != null).join(',')}`,
			);
			if (!fromMe) this.noteStoryOutcome(raw, recovered ? 'recovered' : 'kept');
		}
		this.statusesById.set(serialized, item);
		this.statusRawById.set(serialized, raw);
		if (item.messageId) this.statusRawById.set(item.messageId, raw);
		if (senderWaId && !fromMe && String(raw.pushName || '').trim()) {
			this.rememberContact({
				id: senderWaId,
				notify: String(raw.pushName).trim(),
			});
		}
		this.emitOwnStatusReceipts(raw);
		this.pruneExpiredStatuses();
		this.emitStatusChanged();
		return true;
	}

	private emitOwnStatusReceipts(raw: any) {
		const statusMessageId = String(raw?.key?.id || '').trim();
		if (!statusMessageId || raw?.key?.fromMe === false) return;
		const receipts = statusReceiptsFromUserReceipts(raw, this.getOwnJids());
		if (!receipts.length) return;
		this.emit({ type: 'status_receipts', statusMessageId, receipts });
	}

	private applyStatusReceiptUpdate(item: any, emitSnapshot = false) {
		const chatId = jidOf(item?.key?.remoteJid) || String(item?.key?.remoteJid || '');
		if (!isStatusBroadcastJid(chatId)) return;
		const id = String(item?.key?.id || '').trim();
		if (!id) return;
		const raw = this.resolveStatusRaw(id, null) || this.statusRawById.get(id);
		if (!raw) return;
		if (item?.receipt) mergeStatusUserReceipt(raw, item.receipt);
		for (const receipt of Array.isArray(item?.update?.userReceipt) ? item.update.userReceipt : []) {
			mergeStatusUserReceipt(raw, receipt);
		}
		if (Array.isArray(item?.userReceipt)) {
			for (const receipt of item.userReceipt) mergeStatusUserReceipt(raw, receipt);
		}
		if (emitSnapshot) this.emitOwnStatusReceipts(raw);
	}

	private resolveStatusRaw(statusId: string, senderWaId?: string | null) {
		const id = String(statusId || '').trim();
		if (!id) return null;
		const direct = this.statusRawById.get(id);
		if (direct?.message) return direct;
		const hex = id.match(/status@broadcast_([^_]+)/i)?.[1] || '';
		const sender = jidOf(senderWaId) || '';
		for (const [key, raw] of this.statusRawById) {
			const messageId = String(raw?.key?.id || '');
			if (messageId === id || (hex && (messageId === hex || key.includes(hex)))) {
				if (sender) {
					const participant = jidOf(raw?.key?.participant);
					if (participant && participant !== sender && !key.includes(sender)) continue;
				}
				if (raw?.message) return raw;
			}
		}
		return null;
	}

	private extractStatusMessageIds(providerStatusId: string): string[] {
		const id = String(providerStatusId || '').trim();
		if (!id) return [];
		const ids = new Set<string>();
		ids.add(id);
		const hex = statusMessageKey(id);
		if (hex) ids.add(hex);
		const statusPart = id.match(/_(3A[0-9A-Fa-f]+)(?:_|$)/i)?.[1];
		if (statusPart) ids.add(statusPart);
		return [...ids];
	}

	private parseStatusProviderKey(providerStatusId: string, senderWaId?: string | null) {
		const id = String(providerStatusId || '').trim();
		const fromMe = id.startsWith('true_');
		let participant = jidOf(senderWaId) || '';
		if (!participant) {
			const tail = id.match(/status@broadcast_(?:[^_]+_)?(.+)$/i)?.[1];
			if (tail && tail.includes('@')) {
				participant = jidOf(tail.includes('_') ? tail.split('_').pop() : tail) || '';
			}
		}
		const messageIds = this.extractStatusMessageIds(id);
		return { fromMe, participant, messageIds };
	}

	private async hydrateStatusRaw(
		providerStatusId: string,
		senderWaId?: string | null,
		allowPhoneRequest = false,
	): Promise<any | null> {
		let raw = this.resolveStatusRaw(providerStatusId, senderWaId);
		if (raw?.message) return raw;

		const { fromMe, participant, messageIds } = this.parseStatusProviderKey(
			providerStatusId,
			senderWaId,
		);
		const sock = this.socket;
		if (sock && this.state === 'connected' && typeof sock.loadMessage === 'function') {
			for (const messageId of messageIds) {
				if (!messageId || messageId.includes('@')) continue;
				try {
					const loaded = await sock.loadMessage('status@broadcast', messageId);
					if (loaded?.message) {
						this.rememberStatus(loaded);
						raw =
							this.resolveStatusRaw(providerStatusId, senderWaId) ||
							this.statusRawById.get(this.statusSerializedId(loaded)) ||
							loaded;
						if (raw?.message) return raw;
					}
				} catch {
					/* try next id shape */
				}
			}
		}

		for (const messageId of messageIds) {
			const cached = this.statusRawById.get(messageId);
			if (!cached?.message) continue;
			if (participant) {
				const cachedParticipant = jidOf(cached?.key?.participant);
				if (cachedParticipant && cachedParticipant !== participant) continue;
			}
			return cached;
		}

		if (sock?.requestPlaceholderResend && messageIds.length) {
			for (const messageId of messageIds) {
				if (!messageId || messageId.includes('@')) continue;
				const outcome = await this.phoneRequests.run(
					'placeholder_resend',
					messageId,
					async () => {
						await sock.requestPlaceholderResend({
							remoteJid: 'status@broadcast',
							id: messageId,
							fromMe,
							participant: participant || undefined,
						});
						await waitMs(2500);
						raw =
							this.resolveStatusRaw(providerStatusId, senderWaId) ||
							this.statusRawById.get(messageId) ||
							null;
						return Boolean(raw?.message);
					},
					{ background: !allowPhoneRequest },
				);
				if (outcome === 'ok' && raw?.message) return raw;
				if (phoneRequestBlocked(outcome)) break;
			}
		}

		return null;
	}

	/**
	 * Raw history messages (history sync, or a group's shared history) → normalized messages
	 * marked as history, so sync persists them without unread counts or a push flood.
	 */
	private ingestHistoryRawMessages(messages: any[]): NormalizedWhatsAppMessage[] {
		const historyMessages: NormalizedWhatsAppMessage[] = [];
		const deleted: NormalizedWhatsAppMessage[] = [];
		for (const raw of messages) {
			if (this.rememberStatus(raw)) continue;
			const tombstone = this.deletedHistoryMessage(raw);
			if (tombstone) deleted.push(tombstone);
			if (this.ingestRevoke(raw) || tombstone) continue;
			if (this.ingestEdit(raw)) continue;
			if (this.ingestReaction(raw)) continue;
			const normalized = this.normalizeWaMessage(raw);
			if (!normalized) continue;
			(normalized as any).__fromHistory = true;
			if (normalized.raw && typeof normalized.raw === 'object') {
				normalized.raw = { ...normalized.raw, __fromHistory: true };
			}
			this.rememberMessage(normalized, raw);
			this.rememberHistoryMessageId(normalized.providerMessageId);
			historyMessages.push(normalized);
		}
		// Last, because the phone may list a deletion before the message it deleted.
		const byId = new Map(historyMessages.map((item) => [item.providerMessageId, item]));
		for (const item of deleted) {
			const known = byId.get(item.providerMessageId);
			if (known) {
				known.deletedMode = 'everyone';
				known.deletedAt = known.deletedAt || item.deletedAt;
				continue;
			}
			byId.set(item.providerMessageId, item);
			if (!this.findRememberedMessage(item.providerMessageId)) this.rememberMessage(item);
			this.rememberHistoryMessageId(item.providerMessageId);
			historyMessages.push(item);
		}
		return historyMessages;
	}

	/**
	 * A message deleted for everyone before this history was sent. The phone keeps only its place
	 * (who, when), either as an empty "revoked" entry or as the deletion itself pointing at the
	 * message. Returned without content, so the chat shows "This message was deleted".
	 */
	private deletedHistoryMessage(raw: any): NormalizedWhatsAppMessage | null {
		if (!raw?.key || isStatusBroadcastJid(jidOf(raw.key.remoteJid) || String(raw.key.remoteJid || ''))) return null;
		const protocol = unwrapMessageContent(raw.message)?.protocolMessage;
		const type = protocol ? protocol.type ?? 0 : null;
		const revoke = type === 0 || type === 'REVOKE';
		const targetId = revoke ? String(protocol.key?.id || '').trim() : '';
		const stub = raw.messageStubType;
		const emptyRevoked = !raw.message && [1, 132, 'REVOKE', 'ADMIN_REVOKE'].includes(stub);
		if (!targetId && !emptyRevoked) return null;
		const key = { ...raw.key };
		if (targetId) {
			key.id = targetId;
			// A group admin can delete someone else's message: the deletion names its author.
			const author = String(protocol.key?.participant || '');
			if (jidOf(raw.key.remoteJid).endsWith('@g.us') && author) {
				key.participant = author;
				key.fromMe = raw.key.fromMe
					? Boolean(protocol.key.fromMe)
					: [...this.getOwnJids()].some((own) => jidOf(own) === jidOf(author));
			}
		} else if (!key.participant && raw.participant) {
			key.participant = raw.participant;
		}
		// Read the ids and the time exactly as for any message, then drop the stand-in text.
		const base = this.normalizeWaMessage({
			key,
			messageTimestamp: raw.messageTimestamp,
			pushName: raw.pushName,
			message: { conversation: '-' },
		});
		if (!base) return null;
		return {
			...base,
			text: null,
			deletedMode: 'everyone',
			deletedAt: targetId && raw.messageTimestamp ? toDate(raw.messageTimestamp) : null,
			raw: { key, messageTimestamp: raw.messageTimestamp, __fromHistory: true },
			__fromHistory: true,
		} as NormalizedWhatsAppMessage;
	}

	/** Bundles already imported (or being imported) in this process, by message id. */
	private readonly importedHistoryBundles = new Set<string>();

	/**
	 * "X sent you message history": a group member shared the group's earlier messages with us.
	 * Download and read the bundle, then store its messages as history of that group.
	 */
	private async importGroupHistoryBundle(raw: any, bundle: any) {
		const groupJid = jidOf(raw?.key?.remoteJid);
		const bundleId = String(raw?.key?.id || '');
		// Only groups, and only bundles shared with us (one we shared is history we already have).
		if (!groupJid.endsWith('@g.us') || raw?.key?.fromMe) return;
		if (bundleId && this.importedHistoryBundles.has(bundleId)) return;
		if (bundleId) this.importedHistoryBundles.add(bundleId);
		const declared = Number(String(bundle?.messageHistoryMetadata?.messageCount ?? 0)) || 0;
		this.logger.log(`[WA] Group history bundle for ${this.accountId} chat=${groupJid} declared=${declared}`);
		try {
			const { proto } = await loadBaileysModule();
			const read = await readGroupHistoryBundle(bundle, proto as any);
			const prepared = prepareBundleMessages(read.messages, {
				groupJid,
				sharerJid: jidOf(raw?.key?.participant) || jidOf(raw?.participant) || null,
				ownJids: this.getOwnJids(),
			});
			const historyMessages = this.ingestHistoryRawMessages(prepared);
			this.ensureChatsFromMessages();
			this.logger.log(
				`[WA] Group history bundle read for ${this.accountId} chat=${groupJid}: layout=${read.layout} key="${read.keyInfo}" packing=${read.packing} decoded=${read.messages.length} stored=${historyMessages.length}`,
			);
			if (historyMessages.length) {
				this.emit({ type: 'history_sync', chats: 1, messages: historyMessages.length, payload: historyMessages });
			}
		} catch (error) {
			// Let a later copy of the same bundle (reconnect, history) try again.
			if (bundleId) this.importedHistoryBundles.delete(bundleId);
			this.logger.warn(
				`[WA] Group history bundle failed for ${this.accountId} chat=${groupJid}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
	}

	/** History notifications already read for stories in this process. */
	private readonly importedStatusHistories = new Set<string>();

	/** The history-sync notification in a message (the phone sending us history), if any. */
	private historyNotificationOf(raw: any) {
		return deepUnwrapMessageContent(raw?.message)?.protocolMessage?.historySyncNotification || null;
	}

	/**
	 * Read the stories in a history sync ourselves (see whatsapp-status-history.ts: Baileys
	 * drops them). Done for the stories sync the phone sends at link time, and for any history
	 * while a "Sync now" full-history request is pending.
	 */
	private async importStatusHistory(note: any) {
		let key = '';
		try {
			const baileys = (await loadBaileysModule()) as any;
			const proto = baileys?.proto;
			const syncType = Number(note?.syncType);
			const statusSync = proto?.HistorySync?.HistorySyncType?.INITIAL_STATUS_V3;
			if (syncType !== statusSync && !this.fullSyncPending()) return;
			key = historyNotificationKey(note);
			if (key && this.importedStatusHistories.has(key)) return;
			if (key) this.importedStatusHistories.add(key);
			const sync = await readHistorySync(note, { proto, downloadHistory: baileys.downloadHistory });
			const stories = statusMessagesOfHistory(sync, jid => isStatusBroadcastJid(jidOf(jid) || jid));
			const before = this.statusesById.size;
			this.ingestHistoryRawMessages(stories);
			this.logger.log(
				`[WA STORIES] history stories syncType=${syncType} statusV3=${sync?.statusV3Messages?.length || 0} found=${stories.length} new=${this.statusesById.size - before} account=${this.accountId}`,
			);
		} catch (error) {
			if (key) this.importedStatusHistories.delete(key);
			this.logger.warn(
				`[WA STORIES] reading history stories failed account=${this.accountId}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
	}

	/** The shared-history pointer in a message, if that is what it is. */
	private groupHistoryBundleOf(raw: any) {
		return deepUnwrapMessageContent(raw?.message)?.messageHistoryBundle || null;
	}

	/** Ensure every chat that has messages is visible in getChats. */
	private ensureChatsFromMessages() {
		for (const chatId of this.messagesByChat.keys()) {
			if (!this.chats.has(chatId)) this.rememberChat(chatId);
		}
	}

	findMessage(providerMessageId: string): NormalizedWhatsAppMessage | null {
		const id = String(providerMessageId || '').trim();
		if (!id) return null;
		const remembered = this.findRememberedMessage(id);
		if (extractWhatsAppLocation(remembered)) return remembered;
		const raw = this.rawByMessageId.get(id);
		if (raw) {
			const normalized = this.normalizeWaMessage(raw);
			if (normalized) return normalized;
		}
		return remembered;
	}

	/**
	 * RAM and socket store first. Only `allowPhoneRequest` (a user opening this
	 * message) may fall through to on-demand history / placeholder resend.
	 */
	async fetchMessage(
		chatId: string,
		providerMessageId: string,
		options: WhatsAppFetchMessageOptions = {},
	): Promise<NormalizedWhatsAppMessage | null> {
		const id = String(providerMessageId || '').trim();
		if (!id) return null;
		const accept =
			options.accept || ((message: NormalizedWhatsAppMessage | null) => Boolean(extractWhatsAppLocation(message)));
		const located = this.messageWithLocation(this.findMessage(id));
		if (accept(located)) return located;

		const loaded = await this.loadMessageFromSocket(chatId, id);
		if (accept(loaded)) return loaded;

		try {
			const recent = await this.getMessages(chatId, { limit: 200 });
			const found = recent.find((item) => item.providerMessageId === id) || null;
			if (found) this.rememberMessage(found);
			const fromList = this.messageWithLocation(found);
			if (accept(fromList)) return fromList;
		} catch {
			/* RAM lookup only */
		}

		if (options.allowPhoneRequest) {
			const fromHistory = await this.pullHistoryThenFind(chatId, id);
			if (accept(fromHistory)) return fromHistory;

			const fromPhone = await this.requestMessageFromPhone(chatId, id);
			if (accept(fromPhone)) return fromPhone;
		}

		return this.messageWithLocation(this.findMessage(id)) || loaded || located;
	}

	private messageWithLocation(
		message: NormalizedWhatsAppMessage | null,
	): NormalizedWhatsAppMessage | null {
		if (!message) return null;
		const location = message.location || extractWhatsAppLocation(message);
		return location ? { ...message, location } : message;
	}

	private loadMessageJids(chatId: string): string[] {
		const raw = String(chatId || '').trim();
		const ids = new Set<string>();
		const add = (value: string | null | undefined) => {
			const v = String(value || '').trim();
			if (v) ids.add(v);
		};
		add(raw);
		add(normalizeInboxJid(raw));
		add(toBaileysJid(raw));
		add(toBaileysJid(normalizeInboxJid(raw)));
		for (const extra of this.collectMessageLookupIds(raw)) add(extra);
		return [...ids];
	}

	private async loadMessageFromSocket(
		chatId: string,
		providerMessageId: string,
	): Promise<NormalizedWhatsAppMessage | null> {
		const sock = this.socket;
		if (!sock || this.state !== 'connected') return null;
		for (const jid of this.loadMessageJids(chatId)) {
			if (typeof sock.loadMessage !== 'function') break;
			try {
				const raw = await sock.loadMessage(jid, providerMessageId);
				const normalized = raw ? this.normalizeWaMessage(raw) : null;
				if (normalized) {
					this.rememberMessage(normalized, raw);
					if (extractWhatsAppLocation(normalized)) {
						return this.messageWithLocation(normalized);
					}
				}
			} catch {
				/* try the next JID shape */
			}
		}
		return null;
	}

	private async requestMessageFromPhone(
		chatId: string,
		providerMessageId: string,
	): Promise<NormalizedWhatsAppMessage | null> {
		const sock = this.socket;
		if (!sock || this.state !== 'connected') return null;
		if (typeof sock.requestPlaceholderResend !== 'function') return null;
		const remembered = this.findRememberedMessage(providerMessageId);
		const raw = this.rawByMessageId.get(providerMessageId);
		const fromMe = Boolean(raw?.key?.fromMe ?? remembered?.fromMe);
		const jids = this.loadMessageJids(chatId || remembered?.chatId || raw?.key?.remoteJid);
		await this.phoneRequests.run('placeholder_resend', providerMessageId, async () => {
			let requested = false;
			for (const jid of jids) {
				try {
					await sock.requestPlaceholderResend({
						remoteJid: toBaileysJid(jid) || jid,
						id: providerMessageId,
						fromMe,
						participant: raw?.key?.participant || undefined,
					});
					requested = true;
					break;
				} catch {
					/* try the next JID shape */
				}
			}
			if (!requested) throw new Error('Placeholder resend was not accepted');
			await waitMs(2000);
			return Boolean(this.rawByMessageId.get(providerMessageId)?.message);
		});
		return this.messageWithLocation(this.findMessage(providerMessageId));
	}

	private historyAnchorForChat(chatId: string): { key: any; timestamp: number } | null {
		const ids = this.collectMessageLookupIds(chatId);
		let oldest: NormalizedWhatsAppMessage | null = null;
		let newest: NormalizedWhatsAppMessage | null = null;
		for (const id of ids) {
			const bucket = this.messagesByChat.get(id);
			if (!bucket) continue;
			for (const msg of bucket.values()) {
				const ts = msg.timestamp?.getTime?.() || 0;
				if (!oldest || ts < (oldest.timestamp?.getTime?.() || 0)) oldest = msg;
				if (!newest || ts > (newest.timestamp?.getTime?.() || 0)) newest = msg;
			}
		}
		const pick = oldest || newest;
		if (!pick) return null;
		const raw = this.rawByMessageId.get(pick.providerMessageId);
		const key = raw?.key || {
			remoteJid: toBaileysJid(pick.chatId) || pick.chatId,
			id: pick.providerMessageId,
			fromMe: pick.fromMe,
		};
		const timestamp =
			Number(raw?.messageTimestamp) ||
			Math.floor((pick.timestamp?.getTime?.() || Date.now()) / 1000);
		if (!key?.id || !key?.remoteJid) return null;
		return { key, timestamp };
	}

	/**
	 * On-demand history sync: the phone sends the messages before `anchor` as a history chunk.
	 * Resolves true when a chunk arrived (it is already in memory when this returns).
	 */
	private async requestOlderHistoryFromPhone(
		chatId: string,
		anchor: { id: string; fromMe: boolean; timestamp: number; remoteJid?: string; participant?: string | null },
		count: number,
	): Promise<boolean> {
		const sock = this.socket;
		if (!sock || this.state !== 'connected') return false;
		if (typeof sock.fetchMessageHistory !== 'function') return false;
		const raw = this.rawByMessageId.get(anchor.id);
		// The phone answers for the JID it files the chat under (often @lid); a message of this
		// chat that we hold in memory tells us which one that is.
		const remoteJid = String(
			raw?.key?.remoteJid ||
				anchor.remoteJid ||
				this.historyAnchorForChat(chatId)?.key?.remoteJid ||
				toBaileysJid(chatId) ||
				chatId,
		);
		const participant = anchor.participant ? toBaileysJid(anchor.participant) || anchor.participant : '';
		const key = raw?.key || {
			remoteJid,
			id: anchor.id,
			fromMe: Boolean(anchor.fromMe),
			...(participant && remoteJid.endsWith('@g.us') ? { participant } : {}),
		};
		const outcome = await this.phoneRequests.run(
			'history_on_demand',
			`${remoteJid}:older:${anchor.id}`,
			async () => {
				const chunksBefore = this.historySyncChunks;
				await sock.fetchMessageHistory(
					Math.max(1, Math.min(count, 50)),
					key,
					this.historyTimestampMs(anchor.timestamp),
				);
				const started = Date.now();
				while (Date.now() - started < 9_000) {
					await waitMs(400);
					if (this.historySyncChunks > chunksBefore) {
						// The chunk is processed in one go; give it a beat to finish storing.
						await waitMs(600);
						return true;
					}
				}
				return false;
			},
		);
		return outcome === 'ok';
	}

	/** Empty-chat requests still waiting on the phone (by chat id). */
	private readonly emptyChatRequests = new Map<string, Promise<boolean>>();

	/** Last time we asked the phone about a chat we had no message of (per chat). */
	private readonly emptyChatHistoryAskedAt = new Map<string, number>();
	static readonly EMPTY_CHAT_RETRY_MS = 30 * 60_000;

	/**
	 * On-demand history needs a message of the chat to page back from. With none, the request
	 * is anchored "now" (a key no message has, timestamp = now), asking for what came before:
	 * the chat's newest messages. Whether the phone answers is up to it; the outcome is logged.
	 */
	private async requestHistoryForEmptyChat(chatId: string, count: number): Promise<boolean> {
		if (!autoPhoneSyncEnabled()) return false; // see autoPhoneSyncEnabled
		const sock = this.socket;
		if (!sock || this.state !== 'connected' || typeof sock.fetchMessageHistory !== 'function') return false;
		const primary = String(this.historyAnchorForChat(chatId)?.key?.remoteJid || toBaileysJid(chatId) || chatId);
		if (!primary || isStatusBroadcastJid(primary) || primary.endsWith('@newsletter')) return false;
		const last = this.emptyChatHistoryAskedAt.get(primary) || 0;
		if (Date.now() - last < BaileysProvider.EMPTY_CHAT_RETRY_MS) return false;
		this.emptyChatHistoryAskedAt.set(primary, Date.now());
		trimMapToMax(this.emptyChatHistoryAskedAt, 2_000);
		// The phone files many one-to-one chats under the person's LID now, others under the
		// phone number: ask under one, then the other when the first gets no answer.
		const targets = [primary];
		const alternate = await this.alternateChatJid(primary);
		if (alternate && alternate !== primary) targets.push(alternate);
		for (const remoteJid of targets) {
			const id = this.generateMessageId?.(this.socket?.user?.id) || `3EB0${Date.now().toString(16).toUpperCase()}`;
			const key = { remoteJid, id, fromMe: false };
			const chunksBefore = this.historySyncChunks;
			const outcome = await this.phoneRequests.run('history_on_demand', `${remoteJid}:empty`, async () => {
				await sock.fetchMessageHistory(Math.max(1, Math.min(count, 50)), key, Date.now());
				const started = Date.now();
				while (Date.now() - started < 8_000) {
					await waitMs(400);
					if (this.historySyncChunks > chunksBefore) {
						await waitMs(600);
						return true;
					}
				}
				return false;
			});
			this.logger.log(
				`[WA HISTORY] empty chat ${remoteJid}: asked the phone for its latest messages outcome=${outcome} chunks=${this.historySyncChunks - chunksBefore} account=${this.accountId}`,
			);
			if (outcome === 'ok') return true;
		}
		return false;
	}

	/** The same one-to-one chat under its other address: phone number ↔ LID. */
	private async alternateChatJid(jid: string): Promise<string | null> {
		if (jid.endsWith('@g.us')) return null;
		const mapping = this.socket?.signalRepository?.lidMapping;
		const user = jid.split('@')[0].split(':')[0];
		try {
			if (jid.endsWith('@lid')) {
				const digits = String(this.lidToPn.get(jidOf(jid) || jid) || '').replace(/\D/g, '');
				if (digits) return `${digits}@s.whatsapp.net`;
				const pn = mapping?.getPNForLID ? await mapping.getPNForLID(jid) : null;
				return pn ? `${String(pn).split('@')[0].split(':')[0]}@s.whatsapp.net` : null;
			}
			const lid = mapping?.getLIDForPN ? await mapping.getLIDForPN(`${user}@s.whatsapp.net`) : null;
			return lid ? `${String(lid).split('@')[0].split(':')[0]}@lid` : null;
		} catch {
			return null;
		}
	}

	private async pullHistoryThenFind(
		chatId: string,
		providerMessageId: string,
	): Promise<NormalizedWhatsAppMessage | null> {
		const sock = this.socket;
		if (!sock || this.state !== 'connected') return null;
		if (typeof sock.fetchMessageHistory !== 'function') return null;
		const anchor = this.historyAnchorForChat(chatId);
		if (!anchor) return null;
		const outcome = await this.phoneRequests.run(
			'history_on_demand',
			String(anchor.key.remoteJid || chatId),
			async () => {
				const chunksBefore = this.historySyncChunks;
				await sock.fetchMessageHistory(30, anchor.key, this.historyTimestampMs(anchor.timestamp));
				await waitMs(1500);
				return this.historySyncChunks > chunksBefore || Boolean(this.findMessage(providerMessageId));
			},
		);
		if (outcome !== 'ok' && outcome !== 'no_response') return null;
		return this.messageWithLocation(this.findMessage(providerMessageId));
	}

	private findRememberedMessage(providerMessageId: string): NormalizedWhatsAppMessage | null {
		for (const bucket of this.messagesByChat.values()) {
			const found = bucket.get(providerMessageId);
			if (found) return found;
		}
		return null;
	}

	/** protocolMessage type 0 = REVOKE ("delete for everyone"), sent by the peer or by our own phone. */
	private ingestRevoke(raw: any): boolean {
		const protocol = unwrapMessageContent(raw?.message)?.protocolMessage;
		if (!protocol) return false;
		const type = protocol.type ?? 0;
		if (type !== 0 && type !== 'REVOKE') return false;
		const targetId = String(protocol.key?.id || '').trim();
		if (!targetId) return false;
		// A story deleted by its poster: drop it from the cache (or every sync would put it back)
		// and say so; stories are not in the messages table `message_deleted` looks in.
		const remoteJid = jidOf(raw?.key?.remoteJid) || String(raw?.key?.remoteJid || '');
		if (isStatusBroadcastJid(remoteJid)) {
			let removed = 0;
			for (const [serialized, item] of this.statusesById) {
				if (String(item?.messageId || '') !== targetId) continue;
				this.statusesById.delete(serialized);
				this.statusRawById.delete(serialized);
				removed += 1;
			}
			this.statusRawById.delete(targetId);
			this.logger.log(
				`[WA STORIES] deleted by poster id=${targetId} from=${raw?.key?.participantAlt || raw?.key?.participant || (raw?.key?.fromMe ? 'me' : '?')} cached=${removed} account=${this.accountId}`,
			);
			this.emit({ type: 'status_deleted', statusMessageId: targetId, at: toDate(raw?.messageTimestamp) });
			this.emitStatusChanged();
			return true;
		}
		this.emit({ type: 'message_deleted', providerMessageId: targetId, mode: 'everyone' });
		return true;
	}

	/** protocolMessage type 14 = MESSAGE_EDIT; carries the full new content of the target message. */
	private ingestEdit(raw: any): boolean {
		if (this.ingestSecretEdit(raw)) return true;
		const protocol = deepUnwrapMessageContent(raw?.message)?.protocolMessage;
		if (!protocol) return false;
		const type = protocol.type;
		if (type !== 14 && type !== 'MESSAGE_EDIT') return false;
		const targetId = String(protocol.key?.id || '').trim();
		if (!targetId) return true;
		const timestampMs = Number(protocol.timestampMs);
		this.emitEdit(
			targetId,
			protocol.editedMessage,
			Number.isFinite(timestampMs) && timestampMs > 0
				? new Date(timestampMs)
				: toDate(raw?.messageTimestamp),
			Boolean(raw?.key?.fromMe),
		);
		return true;
	}

	/**
	 * Current WhatsApp clients send edits as `secretEncryptedMessage` (MESSAGE_EDIT), encrypted
	 * with the original message's messageSecret. Baileys does not decrypt these, so we do.
	 */
	private ingestSecretEdit(raw: any): boolean {
		const secretMsg = deepUnwrapMessageContent(raw?.message)?.secretEncryptedMessage;
		if (!secretMsg) return false;
		const encType = secretMsg.secretEncType;
		if (encType !== WA_SECRET_ENC_TYPE_MESSAGE_EDIT && encType !== 'MESSAGE_EDIT') return true;
		void this.decryptSecretEdit(raw, secretMsg).catch((error) => {
			this.logger.warn(
				`[WA EDIT] secret edit failed for ${this.accountId}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		});
		return true;
	}

	private async findMessageSecret(providerMessageId: string): Promise<{ secret: Buffer | null; key: any }> {
		const cached = this.rawByMessageId.get(providerMessageId);
		const fromMemory = findWaMessageSecret(cached?.message);
		if (fromMemory) return { secret: fromMemory, key: cached?.key || null };
		const lookup = this.rawLookup || this.messageLookup;
		if (!lookup) return { secret: null, key: cached?.key || null };
		const stored = await lookup(providerMessageId).catch(() => null);
		const raw = stored?.raw;
		return {
			secret: waSecretBytes(raw?.messageSecret) || findWaMessageSecret(raw?.message),
			key: raw?.key || cached?.key || null,
		};
	}

	/** Every jid form this user may be addressed by (LID / phone), for key derivation. */
	private authorJidCandidates(...values: unknown[]): string[] {
		const out = new Set<string>();
		for (const value of values) {
			const jid = waNonAdJid(value);
			if (!jid || jid.endsWith('@g.us') || jid.endsWith('@broadcast')) continue;
			out.add(jid);
			const phone = this.lidToPn.get(jid) || this.contacts.get(jid)?.phoneNumber;
			if (phone) out.add(`${String(phone).replace(/\D/g, '')}@s.whatsapp.net`);
			if (jid.endsWith('@s.whatsapp.net')) {
				const digits = jid.split('@')[0];
				for (const [lid, pn] of this.lidToPn) {
					if (pn === digits) out.add(waNonAdJid(lid));
				}
			}
		}
		return [...out].filter(Boolean);
	}

	private async decryptSecretEdit(raw: any, secretMsg: any) {
		const target = secretMsg.targetMessageKey || {};
		const targetId = String(target.id || '').trim();
		if (!targetId) return;
		const { secret, key: originalKey } = await this.findMessageSecret(targetId);
		if (!secret) {
			this.logger.warn(
				`[WA EDIT] no messageSecret for edited message ${targetId} (${this.accountId}); original not in memory or stored before secrets were kept`,
			);
			return;
		}
		const encPayload = waSecretBytes(secretMsg.encPayload);
		const encIv = waSecretBytes(secretMsg.encIv);
		if (!encPayload || !encIv) return;
		const fromMe = Boolean(raw?.key?.fromMe);
		const own = fromMe || target.fromMe ? this.getOwnJids() : [];
		const author = this.authorJidCandidates(
			target.participant,
			target.remoteJid,
			originalKey?.participant,
			originalKey?.participantAlt,
			originalKey?.remoteJid,
			originalKey?.remoteJidAlt,
			raw?.key?.participant,
			raw?.key?.participantAlt,
			raw?.key?.remoteJid,
			raw?.key?.remoteJidAlt,
			...own,
		);
		const plain = decryptWaSecretEncryptedPayload({
			secret,
			origMsgId: targetId,
			origSenders: author,
			modificationSenders: author,
			encPayload,
			encIv,
		});
		if (!plain) {
			this.logger.warn(
				`[WA EDIT] could not decrypt edit of ${targetId} (${this.accountId}); tried ${author.length} jid form(s)`,
			);
			return;
		}
		const { proto } = await loadBaileysModule();
		const decoded: any = proto.Message.decode(plain);
		const inner = deepUnwrapMessageContent(decoded);
		const protocol = inner?.protocolMessage;
		const content = protocol?.editedMessage || inner;
		const timestampMs = Number(protocol?.timestampMs);
		this.logger.log(`[WA EDIT] decrypted edit of ${targetId} (${this.accountId})`);
		this.emitEdit(
			targetId,
			content,
			Number.isFinite(timestampMs) && timestampMs > 0 ? new Date(timestampMs) : toDate(raw?.messageTimestamp),
			fromMe,
		);
	}

	private emitEdit(providerMessageId: string, edited: any, editedAt: Date, fromMe: boolean) {
		const text = messageText(unwrapMessageContent(edited)).trim();
		if (!providerMessageId || !text) return;
		const remembered = this.findRememberedMessage(providerMessageId);
		if (remembered) (remembered as any).text = text;
		this.emit({ type: 'message_edited', providerMessageId, text, editedAt, fromMe });
	}

	private ingestReaction(raw: any): boolean {
		const content = unwrapMessageContent(raw?.message);
		const reaction = content?.reactionMessage;
		const targetId = String(reaction?.key?.id || '').trim();
		if (!targetId) return false;
		const emoji = String(reaction.text || '').trim();
		const remoteJid = jidOf(raw?.key?.remoteJid) || String(raw?.key?.remoteJid || '');
		if (isStatusBroadcastJid(remoteJid)) {
			// A like we gave from the phone is ours, not a viewer's reaction.
			this.claimOwnBroadcast(raw);
			const fromMe = Boolean(raw?.key?.fromMe);
			const participant = String(raw?.key?.participant || '').trim();
			const participantAlt = String(raw?.key?.participantAlt || '').trim();
			this.emit({
				type: 'status_like',
				statusMessageId: targetId,
				actorJid: fromMe
					? null
					: participantAlt.endsWith('@s.whatsapp.net')
						? participantAlt
						: participant || participantAlt || null,
				fromMe,
				emoji,
				at: toDate(raw?.messageTimestamp),
			});
			return true;
		}
		const actorKey = raw?.key?.fromMe
			? 'me'
			: String(raw?.key?.participant || raw?.key?.remoteJid || 'unknown');
		const current = this.reactionsByMessageId.get(targetId) || [];
		const withoutActor = current.filter((item) => item.actorKey !== actorKey);
		const next = emoji
			? [...withoutActor, { actorKey, emoji, timestamp: toDate(raw.messageTimestamp) }]
			: withoutActor;
		this.reactionsByMessageId.set(targetId, next);
		this.emit({
			type: 'message_reactions',
			providerMessageId: targetId,
			reactions: next,
		});
		return true;
	}

	private setOwnReaction(providerMessageId: string, emoji: string) {
		const current = this.reactionsByMessageId.get(providerMessageId) || [];
		const withoutMe = current.filter((item) => item.actorKey !== 'me');
		const next = emoji
			? [...withoutMe, { actorKey: 'me', emoji, timestamp: new Date() }]
			: withoutMe;
		this.reactionsByMessageId.set(providerMessageId, next);
		this.emit({
			type: 'message_reactions',
			providerMessageId,
			reactions: next,
		});
		return next;
	}

	private normalizeWaMessage(raw: any): NormalizedWhatsAppMessage | null {
		const remoteJid = jidOf(raw?.key?.remoteJid);
		const remoteJidAlt = jidOf(raw?.key?.remoteJidAlt);
		const id = String(raw?.key?.id || '').trim();
		// Linked devices never receive view-once content: WhatsApp sends an
		// <unavailable type="view_once"/> stanza that Baileys surfaces as a key-only stub.
		const viewOnceStub = !raw?.message && raw?.key?.isViewOnce === true;
		if (!remoteJid || !id || (!raw?.message && !viewOnceStub)) return null;
		if (isStatusBroadcastJid(remoteJid)) return null;

		// deep: a template or sound sticker inside a disappearing-message wrapper
		const content = viewOnceStub ? {} : deepUnwrapMessageContent(raw.message);
		if (!viewOnceStub && isControlOnlyContent(content)) return null;
		let type = viewOnceStub ? 'view_once' : detectType(content);
		let text: string | null = messageText(content) || (type === 'notice' ? noticeText(content) : null) || null;
		const contextInfo = contextInfoOf(content);
		const quoted = contextInfo?.stanzaId || null;
		const attachments = [];
		if (['image', 'video', 'audio', 'ptt', 'document', 'sticker'].includes(type)) {
			const media =
				type === 'sticker'
					? content.stickerMessage
					: content.imageMessage ||
						content.videoMessage ||
						content.ptvMessage ||
						content.audioMessage ||
						content.documentMessage ||
						content.stickerMessage;
			attachments.push({
				type,
				mimeType: media?.mimetype || null,
				fileName: media?.fileName || media?.caption || null,
				fileSizeBytes: Number(media?.fileLength) || null,
				providerMediaId: id,
			});
			// a sticker with sound: the clip is a second attachment, downloaded on its own
			const sound = type === 'sticker' ? stickerAudioOf(content) : null;
			if (sound) {
				attachments.push({
					type: 'audio',
					mimeType: sound.mimetype || 'audio/ogg; codecs=opus',
					fileName: 'sticker-sound',
					fileSizeBytes: Number(sound.fileLength) || null,
					providerMediaId: `${id}${STICKER_AUDIO_SUFFIX}`,
				});
			}
		}
		if (
			!viewOnceStub &&
			type === 'text' &&
			!String(text || '')
				.replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\u00AD]/g, '')
				.trim() &&
			!attachments.length
		) {
			// Nothing we know how to show. A message kind WhatsApp added that we do not handle yet
			// is kept as an "unsupported" message naming its parts (shown in the chat as an error
			// card and in the server log), instead of vanishing. Empty text stays dropped.
			const kinds = unsupportedContentKinds(content);
			if (!kinds.length) return null;
			this.logger.warn(
				`[WA] Unsupported message kept id=${id} chat=${remoteJid} kinds=${kinds.join(',')}`,
			);
			type = 'unsupported';
			text = kinds.join(',');
		}

		const fromMe = Boolean(raw?.key?.fromMe);
		// Prefer stable phone JID when Baileys provides remoteJidAlt (LID primary).
		const chatId =
			remoteJid.endsWith('@lid') || remoteJid.endsWith('@hosted.lid')
				? remoteJidAlt &&
					(remoteJidAlt.endsWith('@c.us') || remoteJidAlt.endsWith('@s.whatsapp.net'))
					? remoteJidAlt
					: remoteJid
				: remoteJid;
		if (
			(remoteJid.endsWith('@lid') || remoteJid.endsWith('@hosted.lid')) &&
			remoteJidAlt &&
			(remoteJidAlt.endsWith('@c.us') || remoteJidAlt.endsWith('@s.whatsapp.net'))
		) {
			this.rememberLidMapping(remoteJid, remoteJidAlt);
		}

		return enrichContactMessageNormalized({
			providerMessageId: id,
			chatId,
			senderWaId: raw?.key?.participant || (fromMe ? null : chatId),
			fromMe,
			type,
			text,
			timestamp: toDate(raw.messageTimestamp),
			timestampReliable: Boolean(raw.messageTimestamp),
			quotedProviderMessageId: quoted,
			isForwarded: Boolean(
				contextInfo?.isForwarded || Number(contextInfo?.forwardingScore) > 0,
			),
			// Never use your own pushName to title the peer conversation.
			contactName: fromMe ? null : raw.pushName || null,
			attachments,
			location: viewOnceStub ? null : extractWhatsAppLocation({ type, raw }),
			raw: viewOnceStub ? { ...raw, isViewOnce: true } : raw,
		});
	}

	async connect(phoneNumber?: string) {
		this.closing = false;
		this.phoneNumberHint = phoneNumber ? String(phoneNumber).replace(/\D/g, '') : null;
		if (this.opening) return this.opening;
		if (this.socket && this.state === 'connected') return;
		if (this.socket && ['connecting', 'qr_pending'].includes(this.state)) return;
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
		this.qr = null;
		this.pairingCode = null;
		this.setState('connecting');
		await this.openSocket();
	}

	private async openSocket() {
		if (this.opening) return this.opening;
		this.opening = this.openSocketOnce().finally(() => {
			this.opening = null;
		});
		return this.opening;
	}

	private async openSocketOnce() {
		const baileys = await loadBaileysModule();
		this.generateMessageId = (baileys as any).generateMessageIDV2 || null;
		this.decryptMessageNode = (baileys as any).decryptMessageNode || null;
		this.buildAckStanza = (baileys as any).buildAckStanza || null;
		const {
			default: makeWASocket,
			useMultiFileAuthState,
			DisconnectReason,
			Browsers,
			proto,
		} = baileys as any;
		const fullSyncType = proto?.HistorySync?.HistorySyncType?.FULL;

		await fs.mkdir(this.sessionDir(), { recursive: true });
		const { state, saveCreds } = await useMultiFileAuthState(this.sessionDir());
		// WhatsApp only answers a linked device's presence subscription with real data when it
		// carries the contact's privacy token (tctoken). Tokens arrive when someone messages us
		// (or via history sync); announce each new one so we subscribe to that person right away.
		const rawKeySet = state.keys.set.bind(state.keys);
		state.keys.set = async (data: any) => {
			await rawKeySet(data);
			const tokens = data?.tctoken;
			if (!tokens || typeof tokens !== 'object') return;
			const jids = Object.entries(tokens)
				.filter(([jid, value]: [string, any]) => jid !== '__index' && value?.token?.length)
				.map(([jid]) => jid);
			if (jids.length) this.emit({ type: 'presence_token', jids });
		};
		// Stories / group messages: a sender key stored under someone's phone number must also be
		// found under their LID and vice versa (see whatsapp-sender-key-alias.ts). Without it the
		// stories of people whose addressing changed never decrypt.
		this.rawAuthGet = state.keys.get.bind(state.keys);
		withSenderKeyAliases(state.keys, (requested, found) => this.noteSenderKeyFallback(requested, found));
		this.authKeys = state.keys;
		const version = await resolveBaileysSocketVersion(baileys);

		this.socketOpened = false;
		const generation = ++this.socketGeneration;
		const previous = this.socket;
		this.socket = null;
		if (previous) {
			try {
				previous.end?.(undefined);
			} catch {
				/* ignore */
			}
			await new Promise((resolve) => setTimeout(resolve, 400));
		}

		const socket = makeWASocket({
			auth: state,
			version,
			printQRInTerminal: false,
			markOnlineOnConnect: false,
			syncFullHistory: shouldSyncFullHistory(),
			// Baileys drops FULL history by default; let it through while we asked the phone for
			// one (Sync now on the Stories tab), so the stories in it are not thrown away.
			shouldSyncHistoryMessage: ({ syncType }: { syncType?: number }) =>
				syncType !== fullSyncType || shouldSyncFullHistory() || this.fullSyncPending(),
			connectTimeoutMs: 60_000,
			browser: pickLinkBrowser(Browsers),
			msgRetryCounterCache: this.msgRetryCounterCache,
			getMessage: (key: any) => this.getMessageForRetry(key),
			cachedGroupMetadata: (jid: string) => this.getCachedGroupMetadata(jid),
			shouldSendDeliveryReceipt: (msg: any) => this.shouldSendDeliveryReceipt(msg),
			// Baileys' own logger, plus a hook that keeps the phone's favourite stickers
			...(this.socketLogger() ? { logger: this.socketLogger() } : {}),
		});
		this.socket = socket;

		socket.ev.on('creds.update', saveCreds);

		socket.ev.on('groups.update', (updates: any[]) => {
			for (const update of Array.isArray(updates) ? updates : []) {
				if (!update?.id) continue;
				const id = String(update.id);
				this.groupMetadataCache.del(id);
				const subject = String(update.subject || '').trim();
				if (subject) {
					this.groupSubjectCache.set(id, subject);
					this.rememberChat(id, { name: subject });
				} else {
					this.groupSubjectCache.delete(id);
				}
			}
		});
		socket.ev.on('group-participants.update', (update: any) => {
			if (update?.id) this.groupMetadataCache.del(String(update.id));
		});

		socket.ev.on('connection.update', async (update: any) => {
			if (this.closing) return;
			if (generation !== this.socketGeneration || this.socket !== socket) return;
			if (update.qr) {
				try {
					this.qr = await qrcode.toDataURL(String(update.qr), { margin: 1, width: 320 });
				} catch {
					this.qr = String(update.qr);
				}
				this.pairingCode = null;
				this.setState('qr_pending');
				this.emit({ type: 'qr', qr: this.qr });
			}

			if (update.connection === 'open') {
				this.reconnectAttempt = 0;
				this.socketOpened = true;
				this.qr = null;
				this.pairingCode = null;
				this.connectedAtMs = Date.now();
				if (!this.statusCacheSinceMs) this.statusCacheSinceMs = this.connectedAtMs;
				const fullId = String(socket.user?.id || '');
				const phone = fullId.split(':')[0] || this.phoneNumberHint || undefined;
				this.setState('connected', { phoneNumber: phone });
				return;
			}

			if (update.connection === 'close') {
				if (this.socket === socket) this.socket = null;
				if (this.closing) return;
				const err = update?.lastDisconnect?.error;
				const statusCode = Number(err?.output?.statusCode || err?.data?.reason || 0);
				const kind = classifyBaileysDisconnect(update, DisconnectReason, {
					sessionHadOpened: this.socketOpened,
				});
				this.logger.warn(
					`[WA] connection account=${this.accountId} event=close kind=${kind} code=${
						statusCode || 'n/a'
					} uptimeMs=${this.connectedAtMs ? Date.now() - this.connectedAtMs : 0} reconnectAttempt=${
						this.reconnectAttempt
					} generation=${generation}`,
				);
				if (kind === 'logged_out') {
					this.setState('error', {
						error: 'WhatsApp logged out this linked device. Scan the QR again.',
					});
					this.emit({
						type: 'session_invalid',
						reason: 'WhatsApp logged out this linked device. Scan the QR again.',
					});
					return;
				}
				if (kind === 'replaced') {
					this.logger.warn(
						`WhatsApp session replaced for ${this.accountId}; waiting before a single reconnect.`,
					);
					this.setState('disconnected', {
						reason: 'session_replaced',
						error: 'This linked device signed in from another connection. Reconnecting once…',
					});
					this.scheduleReconnect(8_000);
					return;
				}
				if (statusCode === 515) {
					this.setState('connecting');
					this.scheduleReconnect(1_500);
					return;
				}
				this.setState('disconnected', {
					reason: kind === 'phone_closed' ? 'phone_closed' : 'connection_lost',
					error:
						kind === 'phone_closed'
							? 'Linked device socket closed. Reconnecting.'
							: undefined,
				});
				const handshakeFailure = /connection failure/i.test(String(err?.message || ''));
				this.scheduleReconnect(handshakeFailure ? 5_000 : 0);
			}
		});

		// WhatsApp is moving contacts' stories to a top-level <status> stanza (gradual rollout, per
		// account and contact). Baileys 7.0.0-rc14 has no handler for it: those stories never reached
		// messages.upsert (some people's stories arrived, others never did), and the stanza was never
		// acked, so the server dropped the connection every ~50 min and held back new messages.
		socket.ws?.on?.('CB:status', (node: any) => {
			void this.handleStatusStanza(node, socket);
		});

		socket.ev.on('messages.upsert', async (upsert: any) => {
			const type = String(upsert?.type || 'notify');
			const list = Array.isArray(upsert?.messages) ? upsert.messages : [];
			// notify = live while online. append / other types are usually store /
			// history dumps, except a recent fromMe echo from the phone app.
			for (const raw of list) {
				this.learnOwnPushName(raw);
				// The phone sending history: read the stories in it, which Baileys drops.
				const historyNote = this.historyNotificationOf(raw);
				if (historyNote) void this.importStatusHistory(historyNote);
				// Shared group history: import what it points at; the pointer itself is not a message.
				const historyBundle = this.groupHistoryBundleOf(raw);
				if (historyBundle) {
					void this.importGroupHistoryBundle(raw, historyBundle);
					continue;
				}
				if (this.rememberStatus(raw)) continue;
				if (this.ingestRevoke(raw)) continue;
				if (this.ingestEdit(raw)) continue;
				if (this.ingestReaction(raw)) continue;
				const normalized = this.normalizeWaMessage(raw);
				if (!normalized) continue;
				const fromHistory = isHistoryMessageUpsert(type, raw);
				if (fromHistory) {
					(normalized as any).__fromHistory = true;
					if (normalized.raw && typeof normalized.raw === 'object') {
						normalized.raw = { ...normalized.raw, __fromHistory: true };
					}
				}
				this.rememberMessage(normalized, raw);
				if (
					fromHistory &&
					this.recentHistoryMessageIds.has(normalized.providerMessageId)
				) {
					continue;
				}
				if (!fromHistory) {
					const mediaTypes = (normalized.attachments || [])
						.map((item) => item.type)
						.filter(Boolean)
						.join(',');
					this.logger.log(`[WA] Message received type=${normalized.type || 'text'}`);
					if (mediaTypes) this.logger.log(`[WA] Media detected type=${mediaTypes}`);
				}
				this.emit({ type: 'message', message: normalized });
			}
		});

		socket.ev.on('messages.update', async (updates: any[]) => {
			if (!Array.isArray(updates)) return;
			const readChatIds = new Set<string>();
			for (const item of updates) {
				const providerMessageId = String(item?.key?.id || '').trim();
				const stubType = item?.update?.messageStubType;
				if (
					providerMessageId &&
					item?.update?.message === null &&
					(stubType === 1 || stubType === 'REVOKE')
				) {
					this.emit({ type: 'message_deleted', providerMessageId, mode: 'everyone' });
					continue;
				}
				const editedContent = item?.update?.message?.editedMessage?.message;
				if (providerMessageId && editedContent) {
					this.emitEdit(
						providerMessageId,
						editedContent,
						toDate(item?.update?.messageTimestamp),
						Boolean(item?.key?.fromMe),
					);
				}
				if (Array.isArray(item?.update?.userReceipt) && item.update.userReceipt.length) {
					this.applyStatusReceiptUpdate(item, true);
				}
				const status = mapBaileysMessageStatus(item?.update?.status);
				if (providerMessageId && status) {
					const remembered = this.findRememberedMessage(providerMessageId);
					if (remembered) {
						(remembered as any).status = status;
						(remembered as any).statusUpdatedAt = new Date();
					}
					const raw = this.rawByMessageId.get(providerMessageId);
					if (raw && typeof raw === 'object') {
						(raw as any).status = item?.update?.status;
					}
					// WhatsApp answered the send with an error: keep its code, it is the only clue to why.
					const errorCode =
						status === 'failed'
							? String(item?.update?.messageStubParameters?.[0] ?? '').trim() || null
							: null;
					if (status === 'failed') {
						this.logger.warn(
							`[WA] WhatsApp refused message id=${providerMessageId} chat=${jidOf(item?.key?.remoteJid) || '?'} code=${errorCode || 'none'}`,
						);
					}
					this.emit({ type: 'message_status', providerMessageId, status, errorCode });
				}
				if (status !== 'read' && status !== 'played') continue;
				const fromMe = Boolean(item?.key?.fromMe ?? item?.update?.key?.fromMe);
				if (fromMe) continue;
				const chatId =
					jidOf(item?.key?.remoteJid) ||
					jidOf(item?.update?.key?.remoteJid) ||
					'';
				if (chatId && !isStatusBroadcastJid(chatId)) readChatIds.add(chatId);
			}
			for (const chatId of readChatIds) {
				this.rememberChat(chatId, { unreadCount: 0 });
				this.emit({ type: 'chat_unread', chatId, unreadCount: 0 });
			}
		});

		// Group (and status) receipts arrive per member here, never on messages.update.
		socket.ev.on('message-receipt.update', (updates: any[]) => {
			if (Array.isArray(updates)) {
				for (const item of updates) this.applyStatusReceiptUpdate(item);
			}
			for (const event of routeBaileysReceiptUpdates(updates, this.getOwnJids())) {
				this.emit(event);
			}
		});

		socket.ev.on('chats.upsert', (chats: any[]) => {
			for (const chat of chats || []) {
				const id = jidOf(chat?.id);
				if (!id) continue;
				const incoming = Number(chat.unreadCount);
				const prev = Number(this.chats.get(id)?.unreadCount) || 0;
				const pic =
					resolveWhatsAppPictureUrl(chat?.imgUrl) ||
					resolveWhatsAppPictureUrl(chat?.profilePictureUrl) ||
					null;
				this.rememberChat(id, {
					name:
						this.savedContactName(id) ||
						extractChatDisplayName(chat),
					t: Number(chat.conversationTimestamp) || Number(chat.t) || 0,
					unreadCount: Number.isFinite(incoming) && incoming > 0 ? incoming : prev,
					...(pic ? { imgUrl: pic, profilePicThumbObj: { eurl: pic } } : {}),
				});
			}
		});

		socket.ev.on('chats.update', (chats: any[]) => {
			for (const chat of chats || []) {
				const id = jidOf(chat?.id);
				if (!id) continue;
				const prev = Number(this.chats.get(id)?.unreadCount) || 0;
				const applied = applyLiveChatUnread(prev, chat.unreadCount);
				const pic =
					resolveWhatsAppPictureUrl(chat?.imgUrl) ||
					resolveWhatsAppPictureUrl(chat?.profilePictureUrl) ||
					null;
				this.rememberChat(id, {
					name:
						this.savedContactName(id) ||
						extractChatDisplayName(chat) ||
						this.chats.get(id)?.name ||
						null,
					t: Number(chat.conversationTimestamp) || Number(chat.t) || this.chats.get(id)?.t || 0,
					unreadCount: applied.next,
					...(pic ? { imgUrl: pic, profilePicThumbObj: { eurl: pic } } : {}),
				});
				if (applied.phoneRead) {
					this.emit({
						type: 'chat_unread',
						chatId: id,
						unreadCount: 0,
					});
				}
			}
		});

		socket.ev.on('contacts.upsert', (contacts: any[]) => {
			for (const contact of contacts || []) this.rememberContact(contact);
			this.captureAddressBook(contacts);
		});

		socket.ev.on('contacts.update', (contacts: any[]) => {
			for (const contact of contacts || []) this.rememberContact(contact);
		});

		socket.ev.on('lid-mapping.update', (mapping: any) => {
			this.rememberLidMapping(mapping?.lid, mapping?.pn);
		});

		socket.ev.on('presence.update', (update: any) => {
			this.presenceRaw.received += 1;
			this.presenceRaw.lastAt = Date.now();
			const rawId = String(update?.id || '');
			const normalized = normalizeBaileysPresenceUpdate(update, (jid) => {
				const mapped = this.lidToPn.get(jid) || this.contacts.get(jid)?.phoneNumber || null;
				return mapped ? String(mapped).replace(/\D/g, '') : null;
			});

			this.logger.debug(
				`[WHATSAPP PRESENCE] Baileys RAW session=${this.accountId} id=${rawId} normalized=${
					normalized
						? `${normalized.chatId}/${normalized.state}`
						: 'empty-or-unknown'
				}`,
			);

			if (!normalized) {
				this.presenceRaw.unparsed += 1;
				return;
			}

			const isGroup = normalized.chatId.endsWith('@g.us');
			// In groups the name must be the member who is typing, never the group subject.
			const senderName = isGroup
				? (normalized.participantPhoneDigits
						? this.contactDisplayName(`${normalized.participantPhoneDigits}@c.us`)
						: null) ||
					(normalized.participantJid ? this.contactDisplayName(normalized.participantJid) : null) ||
					''
				: this.contactDisplayName(normalized.chatId) ||
					this.contactDisplayName(normalized.chatIdRaw) ||
					'';

			this.logger.debug(
				`[WHATSAPP PRESENCE]\n` +
					`  Session: ${this.accountId}\n` +
					`  JID: ${normalized.chatId}\n` +
					`  RawJID: ${normalized.chatIdRaw}\n` +
					`  Status: ${normalized.state}\n` +
					`  LastSeen: ${normalized.lastSeen || 'n/a'}\n` +
					`  Timestamp: ${new Date().toISOString()}\n` +
					`  Source: baileys.presence.update`,
			);

			this.emit({
				type: 'presence',
				payload: {
					chatId: normalized.chatId,
					chatIdRaw: normalized.chatIdRaw,
					chatIdAliases: normalized.chatIdAliases,
					phoneDigits: normalized.phoneDigits,
					isOnline: normalized.isOnline,
					isGroup,
					participantJid: normalized.participantJid,
					participantPhoneDigits: normalized.participantPhoneDigits,
					participantAliases: normalized.participantAliases,
					state: normalized.state,
					typing: normalized.typing,
					recording: normalized.recording,
					t: Date.now(),
					senderName,
					lastSeen: normalized.lastSeen,
					lastSeenRestricted: normalized.lastSeenRestricted,
				},
			});
		});

		// Optional history dump on link (Baileys versions that emit it).
		socket.ev.on('messaging-history.set', (data: any) => {
			const chats = Array.isArray(data?.chats) ? data.chats : [];
			const messages = Array.isArray(data?.messages) ? data.messages : [];
			const contacts = Array.isArray(data?.contacts) ? data.contacts : [];
			const lidPnMappings = Array.isArray(data?.lidPnMappings) ? data.lidPnMappings : [];
			for (const mapping of lidPnMappings) {
				this.rememberLidMapping(mapping?.lid, mapping?.pn);
			}
			for (const contact of contacts) this.rememberContact(contact);
			for (const chat of chats) {
				const id = jidOf(chat?.id);
				if (!id) continue;
				const contactName = this.contactDisplayName(id);
				const pic =
					resolveWhatsAppPictureUrl(chat?.imgUrl) ||
					resolveWhatsAppPictureUrl(chat?.profilePictureUrl) ||
					null;
				this.rememberChat(id, {
					name: this.savedContactName(id) || extractChatDisplayName(chat) || contactName || null,
					t: Number(chat.conversationTimestamp) || 0,
					unreadCount: Number(chat.unreadCount) || 0,
					...(pic ? { imgUrl: pic, profilePicThumbObj: { eurl: pic } } : {}),
				});
			}
			// A shared-history pointer can also arrive inside a history dump.
			for (const raw of messages) {
				const historyBundle = this.groupHistoryBundleOf(raw);
				if (historyBundle) void this.importGroupHistoryBundle(raw, historyBundle);
			}
			const historyMessages = this.ingestHistoryRawMessages(
				messages.filter((raw: any) => !this.groupHistoryBundleOf(raw)),
			);
			this.ensureChatsFromMessages();
			this.historySyncChunks += 1;
			const statusCount = messages.filter((raw: any) =>
				isStatusBroadcastJid(jidOf(raw?.key?.remoteJid) || String(raw?.key?.remoteJid || '')),
			).length;
			this.logger.log(
				`Baileys history set for ${this.accountId}: chunk=${this.historySyncChunks} syncType=${data?.syncType ?? 'unknown'} chats=${chats.length} messages=${messages.length} statuses=${statusCount} contacts=${contacts.length}${this.fullSyncPending() ? ' (after full sync request)' : ''}`,
			);
			if (statusCount) {
				this.logger.log(`[WA STORIES] history brought ${statusCount} stories syncType=${data?.syncType ?? 'unknown'} account=${this.accountId}`);
			}
			this.emit({
				type: 'history_sync',
				chats: chats.length,
				messages: historyMessages.length,
				payload: historyMessages,
			});
		});

		if (this.phoneNumberHint && typeof socket.requestPairingCode === 'function') {
			try {
				const code = await socket.requestPairingCode(this.phoneNumberHint);
				this.pairingCode = String(code || '');
				if (this.pairingCode) {
					this.setState('qr_pending');
					this.emit({ type: 'pairing_code', code: this.pairingCode });
				}
			} catch (error) {
				this.logger.warn(
					`Baileys pairing code failed for ${this.accountId}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			}
		}
	}

	private scheduleReconnect(minDelayMs = 0) {
		if (this.closing || this.reconnectTimer || this.opening) return;
		this.reconnectAttempt += 1;
		if (this.reconnectAttempt === RECONNECT_ALERT_AFTER) {
			this.logger.error(
				`Baileys reconnect for ${this.accountId} failed ${RECONNECT_ALERT_AFTER} times; still retrying with backoff.`,
			);
			this.setState('disconnected', {
				reason: 'reconnect_retrying',
				error: 'WhatsApp reconnect keeps failing. Still retrying automatically; check the phone connection.',
			});
		}
		const delay = computeReconnectDelayMs(this.reconnectAttempt, minDelayMs);
		this.logger.warn(
			`[WA] connection account=${this.accountId} event=reconnect_scheduled attempt=${this.reconnectAttempt} delayMs=${delay}`,
		);
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = null;
			if (this.closing || this.opening) return;
			this.setState('connecting');
			void this.openSocket().catch((error) => {
				this.logger.warn(
					`Baileys reconnect failed for ${this.accountId}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
				this.scheduleReconnect();
			});
		}, delay);
		this.reconnectTimer.unref?.();
	}

	async disconnect() {
		this.closing = true;
		this.socketGeneration += 1;
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
		try {
			this.socket?.end?.(undefined);
		} catch {
			/* ignore */
		}
		this.socket = null;
		this.qr = null;
		this.pairingCode = null;
		this.connectedAtMs = 0;
		this.socketOpened = false;
		this.setState('disconnected');
	}

	async logout() {
		this.closing = true;
		this.socketGeneration += 1;
		try {
			await this.socket?.logout?.();
		} catch {
			/* ignore */
		}
		try {
			await fs.rm(this.sessionDir(), { recursive: true, force: true });
		} catch {
			/* ignore */
		}
		this.socket = null;
		this.chats.clear();
		this.contacts.clear();
		this.lidToPn.clear();
		this.groupSubjectCache.clear();
		this.newsletterNameCache.clear();
		this.avatarUrlCache.clear();
		this.messagesByChat.clear();
		this.rememberedMessageCount = 0;
		this.rawByMessageId.clear();
		this.qr = null;
		this.pairingCode = null;
		this.connectedAtMs = 0;
		this.socketOpened = false;
		this.historySyncChunks = 0;
		this.recentHistoryMessageIds.clear();
		this.setState('disconnected');
	}

	async getChats(limit = 50) {
		this.ensureChatsFromMessages();
		const count = Math.min(Math.max(Number(limit) || 50, 1), 1000);
		const list = [...this.chats.values()]
			.sort((a, b) => Number(b.t || 0) - Number(a.t || 0))
			.slice(0, count);
		// Fill missing titles / channel pictures before CRM sync.
		let newsletterFetches = 0;
		let groupFetches = 0;
		for (const chat of list) {
			const id = String(chat?.id?._serialized || '');
			if (!id) continue;
			const current = String(chat.name || '').trim();
			const saved = this.savedContactName(id);
			const fromContact = this.contactDisplayName(id);
			if (
				saved &&
				!id.endsWith('@g.us') &&
				!id.endsWith('@newsletter')
			) {
				chat.name = saved;
			} else if (
				(!current || isWeakDisplayName(current, id)) &&
				fromContact &&
				!id.endsWith('@g.us')
			) {
				chat.name = fromContact;
			}
			if (id.endsWith('@g.us')) {
				// The stored name may be a member's pushName; the subject is authoritative.
				const cached = this.groupSubjectCache.has(id);
				const weak = !chat.name || isWeakDisplayName(chat.name, id);
				if (cached || weak || groupFetches < 40) {
					if (!cached) groupFetches += 1;
					const subject = await this.fetchGroupSubject(id);
					if (subject) chat.name = subject;
				}
			}
			if (id.endsWith('@newsletter')) {
				const missingName = !chat.name || isWeakDisplayName(String(chat.name), id);
				const missingPicture = !String(chat.imgUrl || chat?.profilePicThumbObj?.eurl || '').trim();
				if (!missingName && !missingPicture) continue;
				if (!this.newsletterNameCache.has(id) && newsletterFetches >= 20) continue;
				if (!this.newsletterNameCache.has(id)) newsletterFetches += 1;
				const meta = await this.fetchNewsletterMetadata(id);
				if (meta.name) chat.name = meta.name;
				if (meta.pictureUrl) this.attachChatPicture(id, meta.pictureUrl);
			}
		}
		return list;
	}

	async getMessages(
		chatId: string,
		options: {
			limit?: number;
			before?: string;
			after?: string;
			aliases?: string[];
			loadEarlier?: boolean;
			anchor?: {
				id: string;
				fromMe: boolean;
				timestamp: number;
				remoteJid?: string;
				participant?: string | null;
			};
		} = {},
	) {
		const limit = Math.min(Math.max(Number(options.limit) || 50, 1), 200);
		const ids = this.collectMessageLookupIds(chatId, options.aliases);
		const collect = () => {
			const merged = new Map<string, NormalizedWhatsAppMessage>();
			for (const id of ids) {
				const bucket = this.messagesByChat.get(id);
				if (!bucket) continue;
				for (const [key, value] of bucket) merged.set(key, value);
			}
			return [...merged.values()].sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
		};
		let list = collect();
		const beforeId = String(options.before || '').trim();
		const anchor = options.anchor && String(options.anchor.id || '').trim() ? options.anchor : null;
		// A chat we hold no message of (it was outside the history WhatsApp sent at link time):
		// there is nothing to page back from, so ask the phone for its newest messages. In the
		// background: phones mostly ignore a request with no real message to start from (seen in
		// production: outcome=no_response), and waiting on it held the chat on a spinner for 8–16s.
		// If the phone does answer, the messages are stored by the history handler.
		if (!list.length && !beforeId && !anchor) {
			const request = this.requestHistoryForEmptyChat(chatId, Math.min(limit, 50)).catch(() => false);
			this.emptyChatRequests.set(chatId, request);
			void request.finally(() => {
				if (this.emptyChatRequests.get(chatId) === request) this.emptyChatRequests.delete(chatId);
			});
		}
		const anchorTsMs = anchor ? this.historyTimestampMs(anchor.timestamp) : 0;
		// Memory only holds what this session saw since it started. Older pages have to come from
		// the phone: ask for the page before the oldest message we store, then read memory again.
		if (options.loadEarlier && anchor) {
			const olderInMemory = list.filter((item) => item.timestamp.getTime() < anchorTsMs).length;
			if (olderInMemory < limit) {
				const pulled = await this.requestOlderHistoryFromPhone(chatId, anchor, Math.min(limit, 50));
				if (pulled) list = collect();
			}
			list = list.filter(
				(item) =>
					item.timestamp.getTime() < anchorTsMs ||
					(item.timestamp.getTime() === anchorTsMs && item.providerMessageId !== anchor.id),
			);
			return list.slice(-limit);
		}
		if (beforeId) {
			const beforeMsg = list.find((item) => item.providerMessageId === beforeId);
			if (!beforeMsg) return [];
			const beforeTs = beforeMsg.timestamp.getTime();
			list = list.filter(
				(item) =>
					item.timestamp.getTime() < beforeTs ||
					(item.timestamp.getTime() === beforeTs &&
						item.providerMessageId !== beforeId),
			);
		}
		const afterId = String(options.after || '').trim();
		if (afterId) {
			const afterMsg = list.find((item) => item.providerMessageId === afterId);
			if (afterMsg) {
				const afterTs = afterMsg.timestamp.getTime();
				list = list.filter((item) => item.timestamp.getTime() > afterTs);
			}
		}
		return list.slice(-limit);
	}

	/** LID and @c.us are often stored in different memory buckets for the same person. */
	private collectMessageLookupIds(chatId: string, aliases: string[] = []): string[] {
		const seed = [chatId, ...(aliases || [])].map(String).filter(Boolean);
		const ids = new Set<string>();
		const add = (value: string | null | undefined) => {
			const raw = String(value || '').trim();
			if (!raw) return;
			ids.add(raw);
			const normalized = normalizeInboxJid(raw);
			if (normalized) ids.add(normalized);
			if (raw.endsWith('@c.us')) {
				ids.add(`${raw.slice(0, -'@c.us'.length)}@s.whatsapp.net`);
			}
			if (normalized.endsWith('@c.us')) {
				ids.add(`${normalized.slice(0, -'@c.us'.length)}@s.whatsapp.net`);
			}
		};
		for (const id of seed) add(id);
		for (const id of [...ids]) {
			const contact = this.contacts.get(id);
			add(contact?.lid || null);
			const digits =
				this.lidToPn.get(id) ||
				contact?.phoneNumber ||
				null;
			if (digits) {
				add(`${digits}@c.us`);
				add(`${digits}@s.whatsapp.net`);
			}
		}
		for (const id of [...ids]) {
			const user = id.split('@')[0]?.split(':')[0] || '';
			if (!user) continue;
			for (const [lid, phone] of this.lidToPn) {
				if (phone === user) add(lid);
			}
		}
		return [...ids];
	}

	/**
	 * Phone address-book names live in WhatsApp app state. A reconnect skips that
	 * download, so a manual sync asks for the contact snapshot again.
	 */
	/** Latest full address-book snapshot: who is saved on the phone right now. */
	private addressBook: { digits: Set<string>; at: number } | null = null;
	private addressBookCapture: Set<string> | null = null;
	private addressBookRun: Promise<{ digits: string[]; at: number } | null> | null = null;

	/** While a snapshot is being pulled, note every number that comes with an address-book name. */
	private captureAddressBook(contacts: any[]) {
		const capture = this.addressBookCapture;
		if (!capture) return;
		for (const contact of contacts || []) {
			if (!String(contact?.name || '').trim()) continue;
			for (const candidate of [contact?.phoneNumber, contact?.id]) {
				const jid = String(candidate || '');
				if (!jid.endsWith('@s.whatsapp.net') && !jid.endsWith('@c.us')) continue;
				const digits = jid.split('@')[0].split(':')[0].replace(/\D/g, '');
				if (/^\d{8,15}$/.test(digits)) capture.add(digits);
			}
		}
	}

	/**
	 * Who is saved on the phone now. Deleting a contact reaches us as an update that still
	 * carries the old name (Baileys drops the remove part), so the contact store cannot
	 * tell. A full snapshot of the address book only holds the contacts that exist now.
	 */
	async getAddressBookSnapshot(maxAgeMs = 10 * 60_000) {
		const cached = this.addressBook;
		if (cached && Date.now() - cached.at < maxAgeMs) return { digits: [...cached.digits], at: cached.at };
		if (this.addressBookRun) return this.addressBookRun;
		this.addressBookRun = (async () => {
			const capture = new Set<string>();
			this.addressBookCapture = capture;
			try {
				await withTimeout(this.pullAddressBook(), 20_000, 'Address book snapshot');
				// Baileys hands the snapshot over as buffered contact events; let them land.
				await new Promise(resolve => setTimeout(resolve, 1_500));
			} catch (error) {
				this.logger.warn(
					`Address book snapshot failed for ${this.accountId}: ${error instanceof Error ? error.message : String(error)}`,
				);
			} finally {
				this.addressBookCapture = null;
			}
			if (capture.size) this.addressBook = { digits: capture, at: Date.now() };
			const latest = this.addressBook;
			this.logger.log(
				`Address book snapshot ${this.accountId}: saved=${capture.size}${capture.size ? '' : ' (no answer, keeping the last one)'}`,
			);
			return latest ? { digits: [...latest.digits], at: latest.at } : null;
		})().finally(() => {
			this.addressBookRun = null;
		});
		return this.addressBookRun;
	}

	async pullAddressBook() {
		const socket = this.socket as { resyncAppState?: (names: string[], initial: boolean) => Promise<void> } | null;
		if (!socket?.resyncAppState || this.state !== 'connected') return;
		if (this.authKeys?.set) {
			await this.authKeys.set({
				'app-state-sync-version': { critical_unblock_low: null },
			});
		}
		await socket.resyncAppState(['critical_unblock_low'], false);
	}

	async getContacts() {
		return [...this.contacts.values()].map((contact) => {
			const id = String(contact.id || '');
			const fromChat = resolveWhatsAppPictureUrl(this.chats.get(id)?.imgUrl);
			const pic =
				resolveWhatsAppPictureUrl(contact.imgUrl) ||
				fromChat ||
				resolveWhatsAppPictureUrl(this.chats.get(id)?.profilePicThumbObj?.eurl);
			const chatName = String(this.chats.get(id)?.name || '').trim();
			const display = this.contactDisplayName(id);
			const push =
				(contact.notify && !isWeakDisplayName(contact.notify, id, contact.phoneNumber)
					? contact.notify
					: null) ||
				display ||
				(chatName && !isWeakDisplayName(chatName, id, contact.phoneNumber) ? chatName : null) ||
				null;
			return {
				id: { _serialized: contact.id },
				// Keep fields separate so sync can prefer address-book over pushName.
				name: contact.name || null,
				pushname: push,
				notify: push,
				number: contact.phoneNumber || this.lidToPn.get(id) || null,
				...(pic ? { profilePicThumbObj: { eurl: pic } } : {}),
			};
		});
	}

	private pictureUrlFromStore(chatId: string): string | null {
		const id = jidOf(chatId) || String(chatId || '').trim();
		if (!id) return null;
		const keys = new Set<string>([id]);
		const phone =
			this.lidToPn.get(id) ||
			this.contacts.get(id)?.phoneNumber ||
			null;
		if (phone) {
			const digits = String(phone).replace(/\D/g, '');
			if (digits) {
				keys.add(`${digits}@c.us`);
				keys.add(`${digits}@s.whatsapp.net`);
			}
		}
		for (const key of keys) {
			const chat = this.chats.get(key);
			const fromChat =
				resolveWhatsAppPictureUrl(chat?.imgUrl) ||
				resolveWhatsAppPictureUrl(chat?.profilePicThumbObj?.eurl);
			if (fromChat) return fromChat;
			const fromContact = resolveWhatsAppPictureUrl(this.contacts.get(key)?.imgUrl);
			if (fromContact) return fromContact;
		}
		return null;
	}

	private async resolveProfilePictureJid(chatId: string): Promise<string> {
		const id = jidOf(chatId) || String(chatId || '').trim();
		if (!id) return id;
		if (id.endsWith('@g.us') || id.endsWith('@newsletter') || id.endsWith('@broadcast')) {
			return toBaileysJid(id) || id;
		}
		if (id.endsWith('@c.us') || id.endsWith('@s.whatsapp.net')) {
			return toBaileysJid(id) || id;
		}
		if (id.endsWith('@lid') || id.endsWith('@hosted.lid')) {
			const mapped =
				this.lidToPn.get(id) ||
				this.contacts.get(id)?.phoneNumber ||
				null;
			const digits = String(mapped || '').replace(/\D/g, '');
			if (digits) return `${digits}@s.whatsapp.net`;
			if (this.socket?.signalRepository?.lidMapping?.getPNForLID) {
				try {
					const pnJid = await this.socket.signalRepository.lidMapping.getPNForLID(
						toBaileysJid(id) || id,
					);
					const resolved = jidOf(pnJid);
					if (resolved) return toBaileysJid(resolved) || resolved;
				} catch {
					/* ignore */
				}
			}
		}
		return toBaileysJid(id) || id;
	}

	async getProfilePictureUrl(
		chatId: string,
		options?: { force?: boolean; quality?: 'preview' | 'full' },
	): Promise<string | null> {
		const id = jidOf(chatId) || String(chatId || '').trim();
		if (!id) return null;
		const force = Boolean(options?.force);
		// Baileys: profilePictureUrl(jid, 'preview' | 'image') → WA IQ xmlns w:profile:picture.
		// 'image' is the full-resolution CDN URL; 'preview' is the tiny thumb.
		const wantFull = options?.quality === 'full' || force;
		const cacheKey = wantFull ? `full:${id}` : id;
		if (force || wantFull) this.avatarUrlCache.delete(cacheKey);
		if (force) this.avatarUrlCache.delete(id);
		const cached = this.avatarUrlCache.get(cacheKey);
		// Positive hits keep longer; null misses must retry soon (CDN / LID resolve race).
		const cacheTtlMs = cached?.url ? 6 * 60 * 60 * 1000 : 45 * 1000;
		if (!force && !wantFull && cached && Date.now() - cached.at < cacheTtlMs) {
			return cached.url;
		}
		if (!force && !wantFull) {
			const fromStore = this.pictureUrlFromStore(id);
			if (fromStore) {
				this.avatarUrlCache.set(id, { url: fromStore, at: Date.now() });
				trimMapToMax(this.avatarUrlCache, CACHE_MAX.avatarUrl);
				return fromStore;
			}
		}
		if (!this.socket || this.state !== 'connected') {
			return cached?.url || null;
		}
		if (id.endsWith('@newsletter')) {
			const meta = await this.fetchNewsletterMetadata(id);
			return meta.pictureUrl;
		}
		try {
			const jid = await this.resolveProfilePictureJid(id);
			const primaryType: 'preview' | 'image' = wantFull ? 'image' : 'preview';
			const fallbackType: 'preview' | 'image' = wantFull ? 'preview' : 'image';
			let url = await this.socket.profilePictureUrl(jid, primaryType);
			let next = String(url || '').trim() || null;
			if (!next) {
				url = await this.socket.profilePictureUrl(jid, fallbackType);
				next = String(url || '').trim() || null;
			}
			this.avatarUrlCache.set(cacheKey, { url: next, at: Date.now() });
			if (!wantFull || next) {
				this.avatarUrlCache.set(id, { url: next, at: Date.now() });
			}
			trimMapToMax(this.avatarUrlCache, CACHE_MAX.avatarUrl);
			if (next) this.attachChatPicture(id, next);
			return next;
		} catch (error) {
			this.logger.debug(
				`profilePictureUrl failed for ${this.accountId}/${id}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
			this.avatarUrlCache.set(cacheKey, { url: null, at: Date.now() });
			trimMapToMax(this.avatarUrlCache, CACHE_MAX.avatarUrl);
			return force || wantFull ? null : cached?.url || null;
		}
	}

	private requireLiveSocket(feature: string, method: string) {
		const socket = this.socket;
		if (!socket || this.state !== 'connected') {
			throw new WhatsAppProviderUnavailableError(
				'not_connected',
				'WhatsApp account is not connected',
			);
		}
		if (typeof socket[method] !== 'function') {
			throw new WhatsAppProviderUnavailableError(
				'unsupported',
				`This WhatsApp library version cannot ${feature}`,
			);
		}
		return socket;
	}

	/** Phone-number JID for contact actions; LIDs are mapped back to their number. */
	private contactPhoneJid(chatId: string): string {
		const id = jidOf(chatId) || String(chatId || '').trim();
		if (id.endsWith('@c.us') || id.endsWith('@s.whatsapp.net')) return toBaileysJid(id);
		const digits = String(this.lidToPn.get(id) || this.contacts.get(id)?.phoneNumber || '').replace(
			/\D/g,
			'',
		);
		if (!digits) {
			throw new Error('No phone number is known for this chat');
		}
		return `${digits}@s.whatsapp.net`;
	}

	async checkWhatsAppNumbers(phoneDigits: string[]): Promise<WhatsAppNumberCheck[]> {
		const socket = this.requireLiveSocket('check numbers', 'onWhatsApp');
		const digits = [
			...new Set(phoneDigits.map((value) => String(value || '').replace(/\D/g, '')).filter(Boolean)),
		];
		if (!digits.length) return [];
		const results = await withTimeout(
			socket.onWhatsApp(...digits.map((value) => `${value}@s.whatsapp.net`)) as Promise<
				Array<{ jid?: string; exists?: boolean }> | undefined
			>,
			15_000,
			'WhatsApp number check',
		);
		if (!Array.isArray(results)) {
			throw new Error('WhatsApp did not answer the number check');
		}
		// Baileys only returns numbers that have an account; WhatsApp may answer with a
		// slightly different user part (e.g. Brazil's 9th digit), so a single query takes
		// the one answer instead of matching digits exactly.
		const found = results
			.filter((item) => item?.exists && item?.jid)
			.map((item) => jidOf(String(item.jid)));
		return digits.map((value) => {
			const exact = found.find((jid) => jid.split('@')[0] === value);
			const chatId = exact || (digits.length === 1 ? found[0] || null : null);
			return { phoneDigits: value, exists: Boolean(chatId), chatId };
		});
	}

	async getNumberProfile(chatId: string): Promise<WhatsAppNumberProfile> {
		const socket = this.requireLiveSocket('read profiles', 'profilePictureUrl');
		const id = jidOf(chatId) || String(chatId || '').trim();
		const jid = toBaileysJid(id);
		const refused = (error: any) => {
			const code = Number(error?.data ?? error?.output?.statusCode);
			const text = String(error?.message || '').toLowerCase();
			return code === 401 || code === 404 || /not-authorized|item-not-found/.test(text);
		};

		const [picture, about, business] = await Promise.allSettled([
			withTimeout(socket.profilePictureUrl(jid, 'image') as Promise<string | undefined>, 10_000, 'profile picture'),
			typeof socket.fetchStatus === 'function'
				? withTimeout(socket.fetchStatus(jid) as Promise<any[] | undefined>, 10_000, 'about')
				: Promise.reject(new Error('unsupported')),
			typeof socket.getBusinessProfile === 'function'
				? withTimeout(socket.getBusinessProfile(jid) as Promise<any>, 10_000, 'business profile')
				: Promise.reject(new Error('unsupported')),
		]);

		const pictureUrl =
			picture.status === 'fulfilled' ? String(picture.value || '').trim() || null : null;
		const aboutEntry =
			about.status === 'fulfilled' && Array.isArray(about.value) ? about.value[0]?.status : null;
		const aboutText = String(aboutEntry?.status || '').trim() || null;
		const aboutSetAt =
			aboutEntry?.setAt instanceof Date && aboutEntry.setAt.getTime() > 0 ? aboutEntry.setAt : null;
		const biz = business.status === 'fulfilled' ? business.value : null;
		const text = (value: unknown) => String(value || '').trim() || null;
		const known = this.contacts.get(id) || this.contacts.get(jid) || null;

		return {
			picture: pictureUrl
				? { status: 'available', url: pictureUrl }
				: {
						status:
							picture.status === 'fulfilled' || refused((picture as PromiseRejectedResult).reason)
								? 'hidden'
								: 'error',
						url: null,
					},
			about:
				about.status === 'rejected'
					? { status: refused(about.reason) ? 'hidden' : 'error', text: null, setAt: null }
					: aboutText
						? { status: 'available', text: aboutText, setAt: aboutSetAt }
						: { status: 'hidden', text: null, setAt: null },
			business:
				business.status === 'rejected'
					? { status: refused(business.reason) ? 'not_business' : 'error' }
					: biz
						? {
								status: 'available',
								description: text(biz.description),
								category: text(biz.category),
								email: text(biz.email),
								websites: (Array.isArray(biz.website) ? biz.website : [])
									.map((site: unknown) => String(site || '').trim())
									.filter(Boolean),
								address: text(biz.address),
							}
						: { status: 'not_business' },
			pushName: text(known?.notify),
			savedName: this.savedContactName(id),
		};
	}

	async saveContactToWhatsApp(chatId: string, contact: { fullName: string; firstName?: string | null }) {
		const socket = this.requireLiveSocket('write contacts', 'addOrEditContact');
		const fullName = String(contact.fullName || '').trim();
		if (!fullName) throw new Error('Contact name is required');
		const jid = this.contactPhoneJid(chatId);
		const lid = this.contacts.get(jidOf(jid))?.lid || null;
		await withTimeout(
			socket.addOrEditContact(jid, {
				fullName,
				firstName: String(contact.firstName || '').trim() || fullName.split(/\s+/)[0],
				// Ask the primary phone to keep it in its own address book too.
				saveOnPrimaryAddressbook: true,
				...(lid ? { lidJid: toBaileysJid(lid) } : {}),
			}) as Promise<void>,
			20_000,
			'WhatsApp contact save',
		);
		this.rememberContact({ id: jid, name: fullName, ...(lid ? { lid } : {}) });
	}

	async removeContactFromWhatsApp(chatId: string) {
		const socket = this.requireLiveSocket('remove contacts', 'removeContact');
		const jid = this.contactPhoneJid(chatId);
		await withTimeout(socket.removeContact(jid) as Promise<void>, 20_000, 'WhatsApp contact removal');
		for (const key of [jidOf(jid), jid]) {
			const known = this.contacts.get(key);
			if (known) this.contacts.set(key, { ...known, name: null });
		}
	}

	async resolveContactIdentity(chatId: string) {
		const id = jidOf(chatId) || String(chatId || '').trim();
		if (!id) return null;

		if (id.endsWith('@newsletter')) {
			const existing =
				this.contactDisplayName(id) ||
				(() => {
					const chatName = String(this.chats.get(id)?.name || '').trim();
					return chatName && !isWeakDisplayName(chatName, id) ? chatName : null;
				})();
			if (existing) return { phoneNumber: null, name: existing };
			const fetched = await this.fetchNewsletterName(id);
			return fetched ? { phoneNumber: null, name: fetched } : null;
		}

		let phoneNumber: string | null = this.lidToPn.get(id) || this.contacts.get(id)?.phoneNumber || null;
		if (
			phoneNumber &&
			(id.endsWith('@lid') || id.endsWith('@hosted.lid')) &&
			String(phoneNumber).replace(/\D/g, '') === id.split('@')[0].split(':')[0]
		) {
			phoneNumber = null;
		}

		if (
			!phoneNumber &&
			(id.endsWith('@lid') || id.endsWith('@hosted.lid')) &&
			this.socket?.signalRepository?.lidMapping?.getPNForLID
		) {
			try {
				const pnJid = await this.socket.signalRepository.lidMapping.getPNForLID(
					id.endsWith('@hosted.lid') ? id : toBaileysJid(id) || id,
				);
				const digits = String(pnJid || '')
					.split('@')[0]
					.split(':')[0]
					.replace(/\D/g, '');
				if (digits) {
					phoneNumber = digits;
					this.rememberLidMapping(id, digits);
				}
			} catch {
				/* ignore */
			}
		}

		if (!phoneNumber && (id.endsWith('@c.us') || id.endsWith('@s.whatsapp.net'))) {
			const digits = id.split('@')[0].split(':')[0].replace(/\D/g, '');
			if (/^\d{8,15}$/.test(digits)) phoneNumber = digits;
		}

		const name = this.contactDisplayName(id) || (() => {
			const chatName = String(this.chats.get(id)?.name || '').trim();
			return chatName && !isWeakDisplayName(chatName, id, phoneNumber) ? chatName : null;
		})();

		if (!phoneNumber && !name) return null;
		return { phoneNumber, name };
	}

	async getGroups() {
		return [...this.chats.values()].filter((chat) =>
			String(chat?.id?._serialized || '').endsWith('@g.us'),
		);
	}

	/** The phone number behind a WhatsApp id (a …@lid id resolves through the LID map), digits only. */
	phoneForWaId(waId: string): string | null {
		const id = jidOf(waId) || String(waId || '').trim();
		if (!id) return null;
		const known = this.lidToPn.get(id) || this.contacts.get(id)?.phoneNumber || null;
		if (known) return String(known).replace(/\D/g, '') || null;
		if (id.endsWith('@s.whatsapp.net') || id.endsWith('@c.us')) return id.split('@')[0].split(':')[0].replace(/\D/g, '') || null;
		return null;
	}

	/** Name for a WhatsApp id: saved on the phone first, then the profile name. */
	nameForWaId(waId: string): string | null {
		return this.savedContactName(waId) || this.contactDisplayName(waId) || null;
	}

	async getGroupParticipants(groupId: string) {
		await this.waitUntilConnected();
		const jid = toBaileysJid(groupId);
		if (!String(jid).endsWith('@g.us')) return [];
		try {
			const meta =
				typeof (this.socket as any).groupMetadata === 'function'
					? this.rememberGroupMetadata(jid, await (this.socket as any).groupMetadata(jid))
					: null;
			const participants = Array.isArray(meta?.participants) ? meta.participants : [];
			return participants.map((participant: any) => {
				const rawId = String(participant?.id || participant?.jid || '');
				const id = jidOf(rawId) || rawId;
				// LID groups name members by a hidden id (…@lid); WhatsApp sends the real number
				// alongside it (phoneNumber / jid / pn, depending on the version). Keep it.
				if (id.endsWith('@lid')) {
					const pn = [participant?.phoneNumber, participant?.pn, participant?.jid].find(
						(value: any) => /@(s\.whatsapp\.net|c\.us)$/i.test(String(value || '')),
					);
					if (pn) this.rememberLidMapping(id, pn);
				} else if (participant?.lid) {
					this.rememberLidMapping(participant.lid, id);
				}
				const phoneDigits =
					this.lidToPn.get(id) ||
					this.contacts.get(id)?.phoneNumber ||
					(id.endsWith('@s.whatsapp.net') || id.endsWith('@c.us')
						? id.split('@')[0].split(':')[0].replace(/\D/g, '')
						: null);
				const name =
					this.savedContactName(id) ||
					this.contactDisplayName(id) ||
					(phoneDigits
						? this.savedContactName(`${phoneDigits}@c.us`) ||
							this.contactDisplayName(`${phoneDigits}@c.us`)
						: null) ||
					null;
				return {
					id,
					name,
					pushname: name,
					phoneNumber: phoneDigits || null,
					isAdmin: Boolean(participant?.admin),
					isSuperAdmin: participant?.admin === 'superadmin',
				};
			});
		} catch (error) {
			this.logger.warn(
				`getGroupParticipants(${jid}) failed: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
			return [];
		}
	}

	private resolveQuotedPayload(
		chatId: string,
		quote?: string | WhatsAppSendQuoteOptions | null,
	): any | null {
		const options = normalizeSendQuoteOptions(quote || undefined);
		if (!options) return null;
		const jid = toBaileysJid(chatId);
		if (options.statusQuote?.statusMessageId && options.statusQuote.ownerJid) {
			// A quote keyed on status@broadcast is what WhatsApp renders as a story reply.
			const story = options.statusQuote;
			const cached = this.resolveStatusRaw(
				story.providerStatusId || story.statusMessageId,
				story.ownerJid,
			);
			return {
				key: {
					remoteJid: 'status@broadcast',
					id: story.statusMessageId,
					fromMe: false,
					participant: toBaileysJid(story.ownerJid),
				},
				message:
					cached?.message ||
					buildEmbeddedQuotedMessage({ text: story.caption, type: story.type || 'text' }),
			};
		}
		if (options.quotedProviderMessageId) {
			const quotedId = String(options.quotedProviderMessageId).trim();
			const stored = this.rawByMessageId.get(quotedId);
			if (stored?.key && stored?.message) return stored;
			const remembered = this.findRememberedMessage(quotedId);
			const fromMe = Boolean(remembered?.fromMe);
			const chatJid = toBaileysJid(remembered?.chatId || chatId);
			const isGroup = chatJid.endsWith('@g.us');
			const participant =
				!fromMe && isGroup && remembered?.senderWaId
					? toBaileysJid(remembered.senderWaId)
					: undefined;
			const messageBody = options.embeddedQuote
				? buildEmbeddedQuotedMessage(options.embeddedQuote)
				: remembered?.text
					? { conversation: String(remembered.text) }
					: { conversation: ' ' };
			return {
				key: {
					remoteJid: chatJid,
					id: quotedId,
					fromMe,
					...(participant ? { participant } : {}),
				},
				message: messageBody,
			};
		}
		if (options.embeddedQuote) {
			return {
				key: {
					remoteJid: jid,
					id: `embed_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
					fromMe: false,
				},
				message: buildEmbeddedQuotedMessage(options.embeddedQuote),
			};
		}
		return null;
	}

	/** Seed in-memory raw for a quote target loaded from Postgres. */
	primeQuotedRaw(providerMessageId: string, rawHint?: any) {
		const id = String(providerMessageId || '').trim();
		if (!id || !rawHint) return;
		const revived =
			reviveBaileysWaMessage(rawHint) ||
			(rawHint?.key && rawHint?.message
				? {
						key: rawHint.key,
						message: rawHint.message,
						messageTimestamp: rawHint.messageTimestamp,
					}
				: null);
		if (revived?.key && revived?.message) {
			this.rawByMessageId.set(id, revived);
		}
	}

	async sendText(
		chatId: string,
		text: string,
		quote?: string | WhatsAppSendQuoteOptions,
		options?: WhatsAppSendTextOptions,
	) {
		await this.waitUntilConnected();
		const jid = toBaileysJid(chatId);
		const mentions = (options?.mentions || []).map(toBaileysJid).filter(Boolean);
		const content = mentions.length ? { text, mentions } : { text };
		// Baileys expects `quoted` in the 3rd options arg — putting it on the
		// content object is ignored, so WhatsApp receives a plain text message.
		const quotedPayload = this.resolveQuotedPayload(chatId, quote);
		const result = await this.sendWithReconnect(
			jid,
			content,
			quotedPayload ? { quoted: quotedPayload } : {},
		);
		const normalized = this.normalizeWaMessage(result);
		if (normalized) this.rememberMessage(normalized, result);
		return result;
	}

	async sendContact(
		chatId: string,
		contact: { displayName: string; phoneNumber: string; waId?: string },
	) {
		await this.waitUntilConnected();
		const jid = toBaileysJid(chatId);
		const displayName = String(contact?.displayName || '').trim() || 'Contact';
		const phone = String(contact?.phoneNumber || contact?.waId || '')
			.replace(/[^\d+]/g, '')
			.replace(/^\+/, '');
		if (!phone) throw new Error('Contact phone number is required');
		const vcard =
			`BEGIN:VCARD\nVERSION:3.0\nFN:${displayName}\nTEL;type=CELL;type=VOICE;waid=${phone}:+${phone}\nEND:VCARD`;
		const result = await this.socket.sendMessage(jid, {
			contacts: {
				displayName,
				contacts: [{ vcard, displayName }],
			},
		});
		const normalized = this.normalizeWaMessage(result);
		if (normalized) this.rememberMessage(normalized, result);
		return result;
	}

	async editText(
		providerMessageId: string,
		text: string,
		options: { key?: { remoteJid?: string; id?: string; participant?: string } | null; chatId?: string | null } = {},
	) {
		await this.waitUntilConnected();
		const id = String(providerMessageId || '').trim();
		const body = String(text || '').trim();
		if (!id || !body) throw new Error('Message id and text are required');
		if (typeof this.socket.sendMessage !== 'function') {
			throw new Error('Edit is not supported by this session');
		}
		const key = this.editKeyFor(id, options);
		if (!key) throw new Error('Original message not found');
		// Sent to the same address as the original: an edit keyed to the chat's phone JID while
		// the message went out on its LID (or the reverse) is accepted but never shows on the phone.
		return this.socket.sendMessage(key.remoteJid, { text: body, edit: key });
	}

	/** The original message key: stored raw first, then this session's cache, then the chat id. */
	private editKeyFor(
		id: string,
		options: { key?: { remoteJid?: string; id?: string; participant?: string } | null; chatId?: string | null },
	) {
		const stored = options.key?.remoteJid ? options.key : this.rawByMessageId.get(id)?.key;
		if (stored?.remoteJid) {
			return {
				remoteJid: String(stored.remoteJid),
				id,
				fromMe: true,
				...(stored.participant ? { participant: String(stored.participant) } : {}),
			};
		}
		let chatId = options.chatId || null;
		if (!chatId) {
			for (const bucket of this.messagesByChat.values()) {
				const hit = bucket.get(id);
				if (hit) {
					chatId = hit.chatId;
					break;
				}
			}
		}
		return chatId ? { remoteJid: toBaileysJid(chatId), id, fromMe: true } : null;
	}

	async sendMedia(
		chatId: string,
		filePath: string,
		options: {
			caption?: string;
			fileName?: string;
			isVoice?: boolean;
			isSticker?: boolean;
			mimeType?: string | null;
			voiceAlreadyConverted?: boolean;
			quotedProviderMessageId?: string;
			embeddedQuote?: WhatsAppEmbeddedQuote;
		} = {},
	) {
		await this.waitUntilConnected();
		const jid = toBaileysJid(chatId);
		const lower = String(filePath || options.fileName || '').toLowerCase();
		let mime =
			String(options.mimeType || '').trim() ||
			(lower.endsWith('.jpg') || lower.endsWith('.jpeg')
				? 'image/jpeg'
				: lower.endsWith('.png')
					? 'image/png'
					: lower.endsWith('.webp')
						? 'image/webp'
						: lower.endsWith('.gif')
							? 'image/gif'
							: lower.endsWith('.mp4')
								? 'video/mp4'
								: lower.endsWith('.ogg') || lower.endsWith('.opus')
									? 'audio/ogg; codecs=opus'
									: lower.endsWith('.webm')
										? 'audio/webm; codecs=opus'
										: lower.endsWith('.mp3')
											? 'audio/mpeg'
											: lower.endsWith('.m4a')
												? 'audio/mp4'
												: '');
		let sendPath = filePath;
		let convertedVoice: Awaited<ReturnType<typeof ensureWhatsAppVoiceOgg>> | null = null;
		try {
			if (options.isVoice) {
				const validPrepared =
					options.voiceAlreadyConverted && (await isValidWhatsAppVoiceOggFile(filePath));
				if (!validPrepared) {
					convertedVoice = await ensureWhatsAppVoiceOgg(filePath, {
						mimeType: mime,
						fileName: options.fileName,
					});
					sendPath = convertedVoice.filePath;
					mime = convertedVoice.mimeType;
				} else {
					mime = WHATSAPP_VOICE_MIME;
				}
			}
			const buffer = await fs.readFile(sendPath);
			let content: any;
			if (options.isSticker) {
				content = { sticker: buffer };
			} else if (options.isVoice || mime.startsWith('audio/')) {
				const isPtt = Boolean(options.isVoice);
				const resolvedSeconds = isPtt
					? await resolveVoiceSeconds(sendPath, options.fileName || path.basename(filePath))
					: undefined;
				const seconds = isPtt
					? Math.max(1, Math.min(299, Math.round(resolvedSeconds || 1)))
					: undefined;
				// Without waveform WhatsApp mobile renders a flat progress line; seconds are required for PTT playback.
				const waveform = isPtt ? Buffer.from(await buildVoiceWaveform(sendPath)) : undefined;
				content = {
					audio: buffer,
					mimetype: isPtt ? WHATSAPP_VOICE_MIME : mime || WHATSAPP_VOICE_MIME,
					ptt: isPtt,
					...(isPtt ? { seconds, waveform } : {}),
				};
			} else if (mime.startsWith('image/')) {
				content = { image: buffer, caption: options.caption || undefined, mimetype: mime };
			} else if (mime.startsWith('video/')) {
				content = { video: buffer, caption: options.caption || undefined, mimetype: mime };
			} else {
				content = {
					document: buffer,
					mimetype: mime || 'application/octet-stream',
					fileName: options.fileName || path.basename(filePath),
					caption: options.caption || undefined,
				};
			}
			const quotedPayload = options.embeddedQuote
				? this.resolveQuotedPayload(chatId, { embeddedQuote: options.embeddedQuote })
				: options.quotedProviderMessageId
					? this.resolveQuotedPayload(chatId, options.quotedProviderMessageId)
					: null;
			const result = await this.sendWithReconnect(
				jid,
				content,
				quotedPayload ? { quoted: quotedPayload } : {},
			);
			const normalized = this.normalizeWaMessage(result);
			if (normalized) this.rememberMessage(normalized, result);
			return result;
		} finally {
			await convertedVoice?.cleanup?.();
		}
	}

	async sendReaction(
		providerMessageId: string,
		emoji: string | false,
		target: WhatsAppReactionTarget = {},
	) {
		await this.waitUntilConnected();
		const id = String(providerMessageId || '').trim();
		if (!id) throw new Error('Message is unavailable for reactions');
		const key = this.reactionTargetKey(id, target);
		if (!key.remoteJid) {
			throw new Error('Cannot react: message chat is unknown');
		}
		const text = emoji ? String(emoji) : '';
		await this.socket.sendMessage(key.remoteJid, { react: { text, key } });
		this.setOwnReaction(id, text);
		return { ok: true };
	}

	/**
	 * The phone matches a reaction to its message by the exact original key
	 * (remoteJid, id, fromMe, and participant only inside groups). A key that
	 * differs is accepted by the server but silently dropped on the phone.
	 */
	private reactionTargetKey(id: string, target: WhatsAppReactionTarget) {
		const hint = target.rawHint?.key?.id === id ? target.rawHint : null;
		const originalKey = this.rawByMessageId.get(id)?.key || hint?.key;
		if (originalKey?.remoteJid) {
			return {
				remoteJid: String(originalKey.remoteJid),
				fromMe: Boolean(originalKey.fromMe),
				id: String(originalKey.id || id),
				...(originalKey.participant ? { participant: String(originalKey.participant) } : {}),
			};
		}
		const remembered = this.findRememberedMessage(id);
		const remoteJid = toBaileysJid(remembered?.chatId || target.chatId || '');
		const fromMe = Boolean(remembered?.fromMe ?? target.fromMe);
		const senderWaId = remembered?.senderWaId || target.senderWaId || '';
		const participant =
			remoteJid.endsWith('@g.us') && !fromMe && senderWaId
				? toBaileysJid(senderWaId)
				: undefined;
		return {
			remoteJid,
			fromMe,
			id,
			...(participant ? { participant } : {}),
		};
	}

	async getReactions(providerMessageId: string): Promise<NormalizedWhatsAppReaction[]> {
		return this.reactionsByMessageId.get(String(providerMessageId || '').trim()) || [];
	}

	async forwardMessage(chatId: string, providerMessageId: string, options: { rawHint?: any } = {}) {
		await this.waitUntilConnected();
		const id = String(providerMessageId || '').trim();
		if (!id) throw new Error('Message id is required');
		const stored = this.rawByMessageId.get(id);
		const hint = options.rawHint?.key && options.rawHint?.message ? options.rawHint : null;
		const raw =
			(stored?.key && stored?.message ? stored : null) ||
			reviveBaileysWaMessage(hint) ||
			(hint
				? {
						key: hint.key,
						message: hint.message,
						messageTimestamp: hint.messageTimestamp,
					}
				: null);
		if (!raw?.key || !raw?.message) {
			throw new Error('Original message is not available to forward');
		}
		const jid = toBaileysJid(chatId);
		const result = await this.socket.sendMessage(jid, { forward: raw });
		const normalized = this.normalizeWaMessage(result);
		if (normalized) this.rememberMessage(normalized, result);
		return result;
	}

	async deleteMessage(chatId: string, providerMessageId: string, mode: 'local' | 'everyone') {
		await this.waitUntilConnected();
		const id = String(providerMessageId || '').trim();
		const jid = toBaileysJid(chatId);
		const raw = this.rawByMessageId.get(id);
		const key = raw?.key || {
			remoteJid: jid,
			id,
			fromMe: mode === 'everyone',
		};
		if (mode === 'everyone') {
			await this.socket.sendMessage(jid, { delete: key });
		} else if (typeof this.socket.chatModify === 'function' && raw?.key) {
			try {
				await this.socket.chatModify(
					{
						deleteForMe: {
							deleteMedia: true,
							key: raw.key,
							timestamp: Number(raw.messageTimestamp || Date.now() / 1000),
						},
					},
					jid,
				);
			} catch {
				/* Local CRM hide still proceeds below. */
			}
		}
		const bucket = this.messagesByChat.get(chatId) || this.messagesByChat.get(jid);
		if (bucket?.delete(id)) this.rememberedMessageCount = Math.max(0, this.rememberedMessageCount - 1);
		this.rawByMessageId.delete(id);
		return { ok: true };
	}

	async starMessage() {
		return { ok: false };
	}

	async pinMessage() {
		return { ok: false };
	}

	async getMessageInfo(providerMessageId: string) {
		const id = String(providerMessageId || '').trim();
		if (!id) return null;
		const remembered = this.findRememberedMessage(id);
		const raw = this.rawByMessageId.get(id) || null;
		const fromMe = Boolean(remembered?.fromMe ?? raw?.key?.fromMe);
		const status =
			String((remembered as any)?.status || '').toLowerCase() ||
			mapBaileysMessageStatus(raw?.status) ||
			(fromMe ? 'sent' : 'delivered');
		const statusUpdatedAt =
			(remembered as any)?.statusUpdatedAt || remembered?.timestamp || toDate(raw?.messageTimestamp);
		const acknowledgements = buildWhatsAppMessageAckInfo({
			status,
			fromMe,
			statusUpdatedAt,
		});
		return {
			message: remembered
				? {
						id: remembered.providerMessageId,
						type: remembered.type,
						timestamp: remembered.timestamp,
						ack: status,
						fromMe,
					}
				: raw
					? {
							id,
							type: null,
							timestamp: toDate(raw.messageTimestamp),
							ack: status,
							fromMe,
						}
					: {
							id,
							type: null,
							timestamp: null,
							ack: status,
							fromMe,
						},
			acknowledgements,
			status,
			fromMe,
		};
	}

	async markChatRead(chatId: string) {
		if (!this.socket || this.state !== 'connected') return;
		const jid = toBaileysJid(chatId);
		const bucket =
			this.messagesByChat.get(normalizeInboxJid(chatId)) ||
			this.messagesByChat.get(chatId) ||
			this.messagesByChat.get(jid);
		if (!bucket?.size) {
			await this.releaseDeliveryReceipts(chatId).catch(() => 0);
			this.rememberChat(normalizeInboxJid(chatId), { unreadCount: 0 });
			return;
		}
		const keys = [...bucket.values()]
			.filter((msg) => !msg.fromMe)
			.slice(-20)
			.map((msg) => ({
				remoteJid: jid,
				id: msg.providerMessageId,
				fromMe: false,
			}));
		if (keys.length && typeof this.socket.readMessages === 'function') {
			await this.socket.readMessages(keys);
		}
		// A read receipt also counts as delivered, so anything still held is released with it.
		await this.releaseDeliveryReceipts(chatId).catch(() => 0);
		this.rememberChat(normalizeInboxJid(chatId), { unreadCount: 0 });
	}

	async setChatMuted(chatId: string, muted: boolean, mutedUntil: Date | null) {
		await this.waitUntilConnected();
		if (typeof this.socket.chatModify !== 'function') return;
		// App-state muteAction: end time in ms since epoch, -1 for "always", null to unmute.
		const until = mutedUntil ? mutedUntil.getTime() : NaN;
		const value = !muted ? null : Number.isFinite(until) ? until : -1;
		await this.socket.chatModify({ mute: value }, toBaileysJid(chatId));
	}

	async markChatUnread(chatId: string) {
		await this.waitUntilConnected();
		const jid = toBaileysJid(chatId);
		if (typeof this.socket.chatModify === 'function') {
			await this.socket.chatModify({ markRead: false }, jid);
		}
		this.rememberChat(normalizeInboxJid(chatId), { unreadCount: -1 });
	}

	async subscribePresence(chatId: string | string[]) {
		if (!this.socket || this.state !== 'connected') {
			this.logger.log(
				`[WHATSAPP PRESENCE] Baileys subscribe skipped — not connected session=${this.accountId} state=${this.state}`,
			);
			return 0;
		}
		const ids = Array.isArray(chatId) ? chatId : [chatId];
		const seen = new Set<string>();
		let count = 0;
		for (const raw of ids) {
			const jid = toBaileysJid(String(raw || '').trim());
			if (!jid || seen.has(jid)) continue;
			seen.add(jid);
			try {
				if (typeof this.socket.presenceSubscribe === 'function') {
					await this.socket.presenceSubscribe(jid);
					count += 1;
					if (count <= 8 || count % 25 === 0) {
						this.logger.debug(
							`[WHATSAPP PRESENCE] Baileys presenceSubscribe ok session=${this.accountId} jid=${jid} n=${count}`,
						);
					}
					// Avoid flooding WhatsApp with hundreds of subscribe nodes at once.
					if (count % 15 === 0) await waitMs(40);
				}
			} catch (error) {
				this.logger.warn(
					`[WHATSAPP PRESENCE] Baileys presenceSubscribe failed session=${this.accountId} jid=${jid}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			}
		}
		this.logger.log(
			`[WHATSAPP PRESENCE] Baileys subscribe done session=${this.accountId} unique=${seen.size} subscribed=${count}`,
		);
		return count;
	}

	async unsubscribePresence(_chatId: string | string[]) {
		return 0;
	}

	isOnlinePresence() {
		return this.onlinePresence;
	}

	/**
	 * Messages sent from the phone carry our own WhatsApp profile name (`pushName`). Baileys needs
	 * that name to announce `available`; it normally arrives with app-state sync, which some
	 * linked devices never receive. Learn it from our own traffic — never invent one.
	 */
	private learnOwnPushName(raw: any) {
		const me = this.socket?.authState?.creds?.me;
		if (!me || me.name || !raw?.key?.fromMe) return;
		const name = String(raw?.pushName || '').trim();
		if (!name) return;
		me.name = name;
		this.availabilityError = null;
		this.logger.log(
			`[WHATSAPP PRESENCE] Baileys push name learned from own message session=${this.accountId}`,
		);
	}

	/**
	 * Contacts we hold an unexpired privacy token for — the only ones WhatsApp gives a linked
	 * device real presence for. Read from the session's key files (Baileys multi-file store).
	 */
	async presenceTokenJids(): Promise<string[]> {
		const dir = this.sessionDir();
		let files: string[] = [];
		try {
			files = (await fs.readdir(dir)).filter(
				(name) => name.startsWith('tctoken-') && name.endsWith('.json') && !name.includes('__index'),
			);
		} catch {
			return [];
		}
		const now = Math.floor(Date.now() / 1000);
		// Same rolling window Baileys uses (4 buckets of 7 days).
		const bucket = 604_800;
		const cutoff = (Math.floor(now / bucket) - 3) * bucket;
		const jids: string[] = [];
		for (const name of files) {
			try {
				const entry = JSON.parse(await fs.readFile(path.join(dir, name), 'utf8'));
				const token = entry?.token;
				const size = typeof token?.data === 'string' ? token.data.length : Array.isArray(token?.data) ? token.data.length : 0;
				const ts = Number(entry?.timestamp);
				if (!size || !Number.isFinite(ts) || ts < cutoff) continue;
				jids.push(name.slice('tctoken-'.length, -'.json'.length));
			} catch {
				/* unreadable key file — skip */
			}
		}
		return jids;
	}

	/** What decides whether WhatsApp will stream contacts' presence to this device. */
	presenceDiagnostics() {
		const me = this.socket?.authState?.creds?.me;
		return {
			providerState: this.state,
			deviceAvailable: this.onlinePresence,
			hasPushName: Boolean(me?.name),
			availabilityError: this.availabilityError,
			rawPresencePackets: this.presenceRaw.received,
			unparsedPresencePackets: this.presenceRaw.unparsed,
			lastRawPresenceAt: this.presenceRaw.lastAt ? new Date(this.presenceRaw.lastAt).toISOString() : null,
			knownContacts: this.contacts.size,
			lidMappings: this.lidToPn.size,
		};
	}

	/**
	 * Baileys sends `unavailable` on every connect (markOnlineOnConnect=false),
	 * and WhatsApp withholds chatstate nodes from unavailable devices.
	 */
	async setOnlinePresence(online: boolean) {
		if (!this.socket || this.state !== 'connected') return false;
		if (typeof this.socket.sendPresenceUpdate !== 'function') return false;
		const me = this.socket.authState?.creds?.me;
		if (me && !me.name) {
			// Baileys refuses `available` without our push name, and WhatsApp then answers every
			// presence subscription with `unavailable`. The name normally arrives via app-state sync;
			// when it hasn't, use our own contact record's WhatsApp name (never an invented one).
			const digits = String(me.id || '').split('@')[0].split(':')[0].replace(/\D/g, '');
			const own =
				this.contacts.get(`${digits}@c.us`) ||
				this.contacts.get(`${digits}@s.whatsapp.net`) ||
				(me.lid ? this.contacts.get(String(me.lid).replace(/:\d+@/, '@')) : undefined);
			const name = String(own?.notify || '').trim();
			if (name) {
				me.name = name;
				this.logger.log(
					`[WHATSAPP PRESENCE] Baileys push name restored from own contact record session=${this.accountId}`,
				);
			}
		}
		if (!this.socket.authState?.creds?.me?.name) {
			this.availabilityError = 'no push name on this linked device yet (WhatsApp app-state sync pending)';
			this.logger.warn(
				`[WHATSAPP PRESENCE] Baileys cannot mark ${online ? 'available' : 'unavailable'} — account has no push name yet session=${this.accountId}`,
			);
			return false;
		}
		try {
			await this.socket.sendPresenceUpdate(online ? 'available' : 'unavailable');
			this.onlinePresence = online;
			this.availabilityError = null;
			this.logger.log(
				`[WHATSAPP PRESENCE] Baileys device marked ${online ? 'available' : 'unavailable'} session=${this.accountId}`,
			);
			return true;
		} catch (error) {
			this.availabilityError = `availability update failed: ${
				error instanceof Error ? error.message : String(error)
			}`;
			this.logger.warn(
				`[WHATSAPP PRESENCE] Baileys availability update failed session=${this.accountId}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
			return false;
		}
	}

	/** Staff typing indicator toward a chat (Baileys). */
	async sendPresenceUpdate(
		chatId: string,
		state: 'composing' | 'recording' | 'paused' | 'available' = 'composing',
	) {
		if (!this.socket || this.state !== 'connected') return;
		const jid = toBaileysJid(chatId);
		if (!jid || typeof this.socket.sendPresenceUpdate !== 'function') return;
		try {
			await this.socket.sendPresenceUpdate(state, jid);
		} catch (error) {
			this.logger.debug(
				`sendPresenceUpdate failed for ${this.accountId}/${jid}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
	}

	async downloadMedia(
		providerMessageId: string,
		options: { rawHint?: any; toFile?: string; allowPhoneRequest?: boolean } = {},
	) {
		await this.waitUntilConnected();
		const requested = String(providerMessageId || '').trim();
		// the sound of a sticker with sound: same message, its clip instead of its picture
		const stickerSound = requested.endsWith(STICKER_AUDIO_SUFFIX);
		const id = stickerSound ? requested.slice(0, -STICKER_AUDIO_SUFFIX.length) : requested;
		if (!id) throw new Error('Media message id is required');

		let raw = this.rawByMessageId.get(id);
		const hint = options.rawHint;
		const hintedRaw =
			hint && (hint.protocol === 'baileys' || (hint.key && hint.message))
				? reviveBaileysWaMessage(hint) ||
					(hint.key && hint.message
						? {
								key: hint.key,
								message: hint.message,
								messageTimestamp: hint.messageTimestamp,
							}
						: null)
				: null;
		if (isStatusBroadcastJid(jidOf(hintedRaw?.key?.remoteJid)) && hintedRaw?.message) {
			raw = hintedRaw;
		}
		if (!raw?.message && hintedRaw?.message) {
			raw = hintedRaw;
		}
		if (!raw?.message) {
			// Last resort: scan in-memory chat buckets for this id.
			for (const bucket of this.messagesByChat.values()) {
				const hit = bucket.get(id);
				if (hit?.raw?.message) {
					raw = hit.raw;
					break;
				}
			}
		}
		if (!raw?.message) {
			throw new Error('Media message is not available in the current session cache');
		}
		if (stickerSound) {
			const sound = stickerAudioOf(deepUnwrapMessageContent(raw.message));
			if (!sound) throw new Error('This sticker has no sound');
			const baileys = (await loadBaileysModule()) as any;
			const downloaded = await downloadLinkedDeviceMedia(
				{ key: raw.key, messageTimestamp: raw.messageTimestamp, message: { audioMessage: sound } },
				{ id, toFile: options.toFile || null },
				{
					downloadContentFromMessage: baileys.downloadContentFromMessage,
					getUrlFromDirectPath: baileys.getUrlFromDirectPath,
					logger: this.logger,
				},
			);
			if (downloaded.filePath) return { filePath: downloaded.filePath };
			if (!downloaded.data?.length) throw new Error('Baileys returned empty media');
			return { data: downloaded.data };
		}

		const baileys = await loadBaileysModule();
		const { downloadMediaMessage, downloadContentFromMessage, getUrlFromDirectPath } =
			baileys as any;
		const reuploadTimeoutMs =
			Number(process.env.WHATSAPP_MEDIA_REUPLOAD_TIMEOUT_MS) || PHONE_REUPLOAD_TIMEOUT_MS;
		const socket = this.socket;
		const updateMediaMessage =
			typeof socket.updateMediaMessage === 'function'
				? async (message: any) => {
						let refreshed: any = null;
						const outcome = await this.phoneRequests.run(
							'media_reupload',
							id,
							async () => {
								refreshed = await withTimeout(
									Promise.resolve(socket.updateMediaMessage(message)),
									reuploadTimeoutMs,
									'Phone media re-upload',
								);
								return Boolean(refreshed?.message);
							},
							{ background: !options.allowPhoneRequest },
						);
						if (outcome === 'ok') return refreshed;
						throw new Error(phoneReuploadErrorMessage(outcome));
					}
				: undefined;
		const downloaded = await downloadLinkedDeviceMedia(
			raw,
			{ id, toFile: options.toFile || null },
			{
				downloadContentFromMessage,
				downloadMediaMessage,
				updateMediaMessage,
				getUrlFromDirectPath,
				logger: this.logger,
				timeoutMs:
					Number(process.env.WHATSAPP_MEDIA_DOWNLOAD_TIMEOUT_MS) ||
					DEFAULT_MEDIA_DOWNLOAD_TIMEOUT_MS,
				maxBytes: Number(process.env.WHATSAPP_MEDIA_MAX_BYTES) || DEFAULT_MEDIA_MAX_BYTES,
				reuploadTimeoutMs,
			},
		);
		this.rawByMessageId.set(id, downloaded.raw || raw);
		if (downloaded.filePath) return { filePath: downloaded.filePath };
		if (!downloaded.data?.length) throw new Error('Baileys returned empty media');
		return { data: downloaded.data };
	}

	async downloadStatus(
		providerStatusId: string,
		senderWaId?: string | null,
		options: { allowPhoneRequest?: boolean } = {},
	) {
		const allowPhoneRequest = options.allowPhoneRequest === true;
		const raw = await this.hydrateStatusRaw(providerStatusId, senderWaId, allowPhoneRequest);
		if (!raw?.message) {
			throw new Error('Status media is not available in the current session cache');
		}
		const id = String(raw?.key?.id || providerStatusId || '').trim();
		return this.downloadMedia(id, { rawHint: raw, allowPhoneRequest });
	}

	/**
	 * Baileys `fetchMessageHistory` writes into proto `oldestMsgTimestampMs`.
	 * WhatsApp message timestamps are usually seconds — convert when needed.
	 */
	private historyTimestampMs(value: number): number {
		const n = Number(value) || 0;
		if (!n) return Date.now();
		return n < 1e12 ? Math.floor(n * 1000) : Math.floor(n);
	}

	/**
	 * Ask the phone for the stories it has now, instead of waiting for each one to arrive.
	 *
	 * The story cache only fills from stories delivered while this session is up (and from the
	 * first link's history), so after a restart / re-link it misses everything posted before.
	 * Stories are the `status@broadcast` chat on the phone; this asks for that chat's history
	 * page by page (on-demand history sync), newest known story first, until a page reaches
	 * past a story's 24h life or brings nothing new.
	 *
	 * `anchors` are stories known from the database, used when the cache is empty.
	 */
	/** When the last full-history request went to the phone (0: never). */
	private fullSyncRequestedAt = 0;
	static readonly FULL_SYNC_INTERVAL_MS = 30 * 60_000;
	static readonly FULL_SYNC_PENDING_MS = 15 * 60_000;

	/** A full-history request was sent recently, so a FULL history chunk is expected. */
	fullSyncPending(now = Date.now()) {
		return this.fullSyncRequestedAt > 0 && now - this.fullSyncRequestedAt < BaileysProvider.FULL_SYNC_PENDING_MS;
	}

	/**
	 * Ask the phone to send its history again (FULL_HISTORY_SYNC_ON_DEMAND), small and recent,
	 * hoping it includes the stories that are live now. The phone may ignore it; whatever it
	 * sends goes through messaging-history.set like any history. At most once per 30 minutes.
	 */
	async requestFullSyncFromPhone(): Promise<{
		requested: boolean;
		reason?: string;
		requestId?: string;
		nextAllowedAt?: string;
	}> {
		const sock = this.socket as any;
		if (!sock || this.state !== 'connected') return { requested: false, reason: 'not_connected' };
		if (typeof sock.sendPeerDataOperationMessage !== 'function') return { requested: false, reason: 'unsupported' };
		const now = Date.now();
		if (this.fullSyncRequestedAt && now - this.fullSyncRequestedAt < BaileysProvider.FULL_SYNC_INTERVAL_MS) {
			return {
				requested: false,
				reason: 'rate_limited',
				nextAllowedAt: new Date(this.fullSyncRequestedAt + BaileysProvider.FULL_SYNC_INTERVAL_MS).toISOString(),
			};
		}
		const { proto } = (await loadBaileysModule()) as any;
		const type = proto?.Message?.PeerDataOperationRequestType?.FULL_HISTORY_SYNC_ON_DEMAND ?? 6;
		const requestId = `so7ba-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
		this.fullSyncRequestedAt = now;
		try {
			await sock.sendPeerDataOperationMessage({
				peerDataOperationRequestType: type,
				fullHistorySyncOnDemandRequest: {
					requestMetadata: { requestId },
					historySyncConfig: {
						recentSyncDaysLimit: 2,
						fullSyncDaysLimit: 2,
						fullSyncSizeMbLimit: 25,
						inlineInitialPayloadInE2EeMsg: true,
						supportGroupHistory: true,
						onDemandReady: true,
						completeOnDemandReady: true,
					},
				},
			});
		} catch (error) {
			this.fullSyncRequestedAt = 0;
			const message = error instanceof Error ? error.message : String(error);
			this.logger.warn(`[WA STORIES] full sync request failed account=${this.accountId}: ${message}`);
			return { requested: false, reason: 'send_failed' };
		}
		this.logger.log(`[WA STORIES] full sync requested id=${requestId} account=${this.accountId}`);
		return { requested: true, requestId };
	}

	async requestStatusesFromPhone(
		anchors: Array<{ id: string; participant?: string | null; fromMe?: boolean; timestamp: number }> = [],
		options: { maxPages?: number; waitMs?: number } = {},
	): Promise<{ requested: boolean; reason?: string; pages: number; before: number; after: number }> {
		const sock = this.socket;
		const before = this.statusesById.size;
		if (!sock || this.state !== 'connected') return { requested: false, reason: 'not_connected', pages: 0, before, after: before };
		if (typeof sock.fetchMessageHistory !== 'function') {
			return { requested: false, reason: 'unsupported', pages: 0, before, after: before };
		}
		type Anchor = { key: { remoteJid: string; id: string; fromMe: boolean; participant?: string }; timestamp: number };
		const toAnchor = (raw: any): Anchor | null => {
			const id = String(raw?.key?.id || raw?.id || '').trim();
			const timestamp = Number(String(raw?.messageTimestamp ?? raw?.timestamp ?? 0)) || 0;
			if (!id || !timestamp) return null;
			const participant = String(raw?.key?.participant || raw?.participant || '').trim();
			return {
				key: { remoteJid: 'status@broadcast', id, fromMe: Boolean(raw?.key?.fromMe ?? raw?.fromMe), ...(participant ? { participant } : {}) },
				timestamp,
			};
		};
		const candidates: Anchor[] = [];
		const pushUnique = (anchor: Anchor | null) => {
			if (!anchor) return;
			if (candidates.some(item => item.key.id === anchor.key.id && item.key.fromMe === anchor.key.fromMe)) return;
			candidates.push(anchor);
		};
		for (const raw of this.statusRawById.values()) {
			pushUnique(toAnchor(raw));
		}
		for (const item of anchors) {
			pushUnique(
				toAnchor({
					key: { id: item.id, participant: item.participant || undefined, fromMe: Boolean(item.fromMe) },
					messageTimestamp: item.timestamp,
				}),
			);
		}
		// After a fresh link the cache and DB can both be empty briefly while a few live
		// stories trickle in — wait once so Sync now has something to page from.
		if (!candidates.length) {
			const waitForLive =
				options.waitMs === 0 ? 0 : Math.min(Math.max(options.waitMs ?? 6_000, 2_000), 8_000);
			const started = Date.now();
			while (waitForLive > 0 && Date.now() - started < waitForLive && this.state === 'connected') {
				await waitMs(400);
				for (const raw of this.statusRawById.values()) pushUnique(toAnchor(raw));
				if (candidates.length) break;
			}
		}
		if (!candidates.length) return { requested: false, reason: 'no_anchor', pages: 0, before, after: before };
		// Newest first: the phone returns what came before the anchor.
		candidates.sort((a, b) => b.timestamp - a.timestamp);
		const oldestAllowed = Math.floor(Date.now() / 1000) - 24 * 60 * 60;
		const maxPages = Math.max(1, Math.min(options.maxPages ?? 6, 12));
		const wait = options.waitMs ?? 7_000;
		let anchor: Anchor | null = candidates[0];
		let pages = 0;
		const seenAnchors = new Set<string>();
		while (anchor && pages < maxPages && this.state === 'connected') {
			if (seenAnchors.has(anchor.key.id)) break;
			seenAnchors.add(anchor.key.id);
			const sizeBefore = this.statusesById.size;
			const current: Anchor = anchor;
			const outcome = await this.phoneRequests.run('history_on_demand', `status@broadcast:${current.key.id}`, async () => {
				await sock.fetchMessageHistory(50, current.key, this.historyTimestampMs(current.timestamp));
				const started = Date.now();
				while (Date.now() - started < wait) {
					await waitMs(500);
					if (this.statusesById.size > sizeBefore) {
						// Give the rest of the page a moment to land.
						await waitMs(1_000);
						return true;
					}
				}
				return false;
			});
			pages += 1;
			this.logger.log(
				`[WA STORIES] phone history page ${pages} for ${this.accountId}: outcome=${outcome} stories ${sizeBefore}→${this.statusesById.size}`,
			);
			if (outcome !== 'ok') break;
			// Next page: before the oldest story we hold now, while still inside a story's life.
			let oldest: Anchor | null = null;
			for (const raw of this.statusRawById.values()) {
				const next = toAnchor(raw);
				if (next && (!oldest || next.timestamp < oldest.timestamp)) oldest = next;
			}
			anchor = oldest && oldest.timestamp > oldestAllowed ? oldest : null;
		}
		const after = this.statusesById.size;
		if (after > before) this.emitStatusChanged();
		return { requested: true, pages, before, after };
	}

	async getStatuses() {
		this.pruneExpiredStatuses();
		const items = [...this.statusesById.values()];
		this.logger.debug(
			`Baileys status cache for ${this.accountId}: ${items.length} active item(s)`,
		);
		return items;
	}

	/**
	 * Viewers WhatsApp already attached to our own status (history + live receipts
	 * merged into the session cache). Used when the CRM list is missing people who
	 * opened the story before this linked session started recording receipts.
	 */
	async getOwnStatusReceipts(providerStatusId: string, senderWaId?: string | null) {
		let raw =
			this.resolveStatusRaw(providerStatusId, senderWaId) ||
			this.statusRawById.get(String(providerStatusId || '').trim()) ||
			null;
		const absorb = (source: any) => {
			if (!source) return;
			if (!raw) raw = source;
			for (const receipt of Array.isArray(source.userReceipt) ? source.userReceipt : []) {
				mergeStatusUserReceipt(raw, receipt);
			}
		};
		const sock = this.socket;
		if (sock && this.state === 'connected' && typeof sock.loadMessage === 'function') {
			for (const messageId of this.extractStatusMessageIds(providerStatusId)) {
				if (!messageId || messageId.includes('@')) continue;
				try {
					const loaded = await sock.loadMessage('status@broadcast', messageId);
					if (!loaded) continue;
					if (!raw && loaded.message) this.rememberStatus(loaded);
					absorb(loaded);
				} catch {
					/* next id shape */
				}
			}
		} else {
			absorb(await this.hydrateStatusRaw(providerStatusId, senderWaId, false));
		}
		const hex = statusMessageKey(providerStatusId);
		if (hex) {
			for (const cached of this.statusRawById.values()) {
				if (String(cached?.key?.id || '') !== hex) continue;
				absorb(cached);
			}
		}
		if (!raw || raw.key?.fromMe === false) return [];
		return statusReceiptsFromUserReceipts(raw, this.getOwnJids());
	}

	/**
	 * The personal contacts a published status should reach.
	 *
	 * WhatsApp does not derive this server-side: a status sent without a recipient
	 * list uploads fine and is shown to nobody. Groups, newsletters and broadcast
	 * lists are excluded because a status is only delivered to individual users.
	 */
	/**
	 * The people a status will be sent to.
	 *
	 * The in-memory contact map only fills up when WhatsApp pushes an app-state sync,
	 * which it does not repeat on every reconnect — so after a restart it is empty and
	 * this would otherwise report that the account has no contacts at all. The caller
	 * passes the audience it has persisted, and this merges the two.
	 */
	private statusAudienceJids(extra: Iterable<unknown> = []): string[] {
		const candidates: unknown[] = [];
		for (const contact of this.contacts.values()) {
			candidates.push(contact?.phoneNumber || contact?.id || '');
		}
		for (const value of extra) candidates.push(value);
		return statusAudienceJids(candidates);
	}

	/**
	 * Publishes a status (story). `content` is the text for `type: 'text'`, and an
	 * absolute file path for `image` / `video` — the same contract WPPConnect uses.
	 */
	async publishStatus(
		content: string,
		options: {
			type: string;
			caption?: string;
			audienceWaIds?: string[];
			exactAudience?: boolean;
			excludeAudienceWaIds?: string[];
		},
	) {
		await this.waitUntilConnected();
		const type = String(options.type || 'text').toLowerCase();
		const excluded = new Set(statusAudienceJids(options.excludeAudienceWaIds || []));
		const statusJidList = (
			options.exactAudience
				? statusAudienceJids(options.audienceWaIds || [])
				: this.statusAudienceJids(options.audienceWaIds || [])
		).filter((jid) => !excluded.has(jid));
		if (!statusJidList.length) {
			throw new Error(
				'No contacts are known for this account yet, so a status would be published to nobody. Open a chat with someone, or wait for the contact sync to finish, then try again.',
			);
		}

		let payload: any;
		if (type === 'text') {
			const text = String(content || '').trim();
			if (!text) throw new Error('A text status cannot be empty');
			payload = { text };
		} else if (type === 'image') {
			const buffer = await fs.readFile(content);
			payload = {
				image: buffer,
				caption: options.caption || undefined,
				mimetype: 'image/jpeg',
			};
		} else if (type === 'video') {
			const buffer = await fs.readFile(content);
			// The status viewer needs the length to schedule the clip, and shows the cover
			// frame while it fetches. Baileys computes duration for audio only and sizes
			// only images, so without this a status video goes out with no length at all.
			const [meta, jpegThumbnail] = await Promise.all([
				probeVideoMeta(content),
				renderVideoThumbnail(content),
			]);
			payload = {
				video: buffer,
				caption: options.caption || undefined,
				mimetype: 'video/mp4',
				...(meta.seconds > 0 ? { seconds: Math.round(meta.seconds) } : {}),
				...(meta.width && meta.height ? { width: meta.width, height: meta.height } : {}),
				...(jpegThumbnail ? { jpegThumbnail } : {}),
			};
			if (!jpegThumbnail || !meta.seconds) {
				this.logger.warn(
					`Status video metadata incomplete for ${this.accountId} (seconds=${meta.seconds}, thumbnail=${Boolean(jpegThumbnail)}); check FFMPEG_PATH`,
				);
			}
		} else {
			throw new Error(`Unsupported status type: ${type}`);
		}

		const result = await this.socket.sendMessage('status@broadcast', payload, {
			statusJidList,
			broadcast: true,
		});
		this.logger.log(
			`Published ${type} status for ${this.accountId} to ${statusJidList.length} contact(s)`,
		);
		// Caching it lets the status list show our own story without a full resync.
		this.rememberStatus(result);
		return result;
	}

	async viewStatus(statusId: string, senderWaId?: string) {
		if (!this.socket || this.state !== 'connected' || typeof this.socket.readMessages !== 'function') {
			return { ok: false };
		}
		const raw = this.resolveStatusRaw(statusId, senderWaId);
		const key = raw?.key;
		if (!key?.id) return { ok: false };
		await this.socket.readMessages([
			{
				remoteJid: 'status@broadcast',
				id: key.id,
				participant: key.participant || senderWaId || undefined,
				fromMe: Boolean(key.fromMe),
			},
		]);
		return { ok: true };
	}

	async likeStatus(statusId: string, senderWaId: string | null | undefined, emoji: string) {
		if (!this.socket || this.state !== 'connected') {
			throw new Error('WhatsApp is not connected');
		}
		const raw =
			this.resolveStatusRaw(statusId, senderWaId) ||
			(await this.hydrateStatusRaw(statusId, senderWaId, false));
		const id = String(raw?.key?.id || statusMessageKey(statusId)).trim();
		const { keyJid, deliveryJid } = await this.statusPosterJids(raw, senderWaId);
		if (!id || !keyJid) throw new Error('This story is no longer available in the session');
		const me = toBaileysJid(this.ownUserJid());
		// Two different JIDs, as WhatsApp expects for a story like on LID accounts:
		// - the reaction key names the story exactly as it arrived (the poster's LID). A phone
		//   number there makes the poster's phone drop the like, which is why it never showed;
		// - delivery (statusJidList) uses the poster's phone number, which is what the device
		//   lookup for status@broadcast resolves. Never mix LID and PN in that list.
		const recipients = [...new Set([deliveryJid || keyJid, me].filter(Boolean))];
		await this.socket.sendMessage(
			'status@broadcast',
			{
				react: {
					text: emoji,
					key: { remoteJid: 'status@broadcast', id, participant: keyJid, fromMe: false },
				},
			},
			{ statusJidList: recipients },
		);
		this.logger.log(
			`[WA STORIES] like id=${id} key=${keyJid} to=${recipients.join(',')} emoji=${emoji ? 'on' : 'off'} account=${this.accountId}`,
		);
		return { ok: true };
	}

	/**
	 * The poster of a story as the reaction key must name it (LID when WhatsApp sent the story
	 * by LID) and as a phone-number JID for delivery.
	 */
	private async statusPosterJids(raw: any, senderWaId: string | null | undefined) {
		// User JIDs only: a device suffix (":5") names one device, not the person.
		const bare = (value: unknown) => {
			const text = String(value || '').trim();
			if (!text) return '';
			const jid = toBaileysJid(text) || text;
			const at = jid.indexOf('@');
			if (at < 0) return jid;
			return `${jid.slice(0, at).split(':')[0]}${jid.slice(at)}`;
		};
		const candidates = [raw?.key?.participant, raw?.key?.participantAlt, raw?.participant, senderWaId]
			.map(bare)
			.filter(Boolean);
		const isLid = (jid: string) => jid.endsWith('@lid') || jid.endsWith('@hosted.lid');
		const isPn = (jid: string) => jid.endsWith('@s.whatsapp.net');
		let lid = candidates.find(isLid) || '';
		let pn = candidates.find(isPn) || '';
		const mapping = this.socket?.signalRepository?.lidMapping;
		if (lid && !pn) {
			const digits = String(this.lidToPn.get(jidOf(lid) || lid) || '').replace(/\D/g, '');
			if (digits) pn = `${digits}@s.whatsapp.net`;
			else if (mapping?.getPNForLID) {
				try {
					pn = bare(await mapping.getPNForLID(lid));
				} catch {
					/* ignore */
				}
			}
		}
		if (pn && !lid && mapping?.getLIDForPN) {
			try {
				lid = bare(await mapping.getLIDForPN(pn));
			} catch {
				/* ignore */
			}
		}
		// The key keeps the story's own participant when we have it.
		const keyJid = bare(raw?.key?.participant) || lid || pn || candidates[0] || '';
		return { keyJid, deliveryJid: pn || '' };
	}
}

/** Bytes saved through JSON ({ type: 'Buffer', data }) back to Buffers, everywhere in the object. */
function reviveJsonBytes(value: any): any {
	if (Array.isArray(value)) return value.map(reviveJsonBytes);
	if (!value || typeof value !== 'object') return value;
	if (value.type === 'Buffer' && Array.isArray(value.data)) return Buffer.from(value.data);
	const out: Record<string, any> = {};
	for (const [key, item] of Object.entries(value)) out[key] = reviveJsonBytes(item);
	return out;
}

/** The full content of a message we could not read, kept so a newer server can read it later. */
export function unreadableContentForStorage(normalized: { type?: string; raw?: any; timestamp?: Date } | null): Record<string, any> | null {
	if (String(normalized?.type || '') !== 'unsupported' || !normalized?.raw?.message || !normalized.raw.key) return null;
	try {
		const content = JSON.parse(JSON.stringify(normalized.raw.message));
		if (JSON.stringify(content).length > 256 * 1024) return null;
		const at = normalized.timestamp instanceof Date ? normalized.timestamp.getTime() : 0;
		return {
			key: JSON.parse(JSON.stringify(normalized.raw.key)),
			messageTimestamp: at > 0 ? Math.floor(at / 1000) : undefined,
			unsupportedContent: content,
		};
	} catch {
		return null;
	}
}

let rereader: BaileysProvider | null = null;
/** Read a stored "not supported" message again with this server's code; null if it still cannot. */
export function rereadUnsupportedRaw(stored: any): NormalizedWhatsAppMessage | null {
	if (!stored?.key || !stored?.unsupportedContent) return null;
	rereader ||= new BaileysProvider('stored-message-reread');
	try {
		const out = (rereader as any).normalizeWaMessage({
			key: stored.key,
			message: reviveJsonBytes(stored.unsupportedContent),
			messageTimestamp: stored.messageTimestamp,
		}) as NormalizedWhatsAppMessage | null;
		return out && out.type !== 'unsupported' ? out : null;
	} catch {
		return null;
	}
}
