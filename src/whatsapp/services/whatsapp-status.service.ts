import {
	BadRequestException,
	ForbiddenException,
	Injectable,
	Logger,
	NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { promises as fs } from 'fs';
import * as path from 'path';
import { In, Repository } from 'typeorm';
import { User } from '../../../entities/global.entity';
import {
	WhatsAppAccount,
	WhatsAppContact,
	WhatsAppConversation,
	WhatsAppStatus,
	WhatsAppStatusHistory,
} from '../entities/whatsapp.entity';
import { WhatsAppGateway } from '../gateways/whatsapp.gateway';
import {
	NormalizedWhatsAppParticipantReceipt,
	WhatsAppProvider,
	WhatsAppStatusQuote,
} from '../providers/whatsapp-provider';
import {
	OWN_STATUS_ACTORS,
	STATUS_LIKE_ACTOR,
	isStatusReactionText,
	statusActorKey,
	statusMessageKey,
} from '../utils/whatsapp-status-interactions';
import { dedupeStatusRows, isOwnStatusSender, ownStatusUsers } from '../utils/whatsapp-status-owner';
import { WhatsAppAccessService } from './whatsapp-access.service';
import { WhatsAppAuditService } from './whatsapp-audit.service';
import { WhatsAppProviderManagerService } from './whatsapp-provider-manager.service';
import { whatsAppTimestampToDate } from '../utils/whatsapp-time';
import { getWhatsAppPrivacySettings } from '../utils/whatsapp-privacy';
import {
	decodeProviderMedia,
	isIncompleteStatusMedia,
} from '../utils/whatsapp-media-decode';
import {
	isWeakWhatsAppContactName,
	preferWhatsAppContactName,
} from '../utils/whatsapp-contact-name';
import { statusAudienceJids } from '../utils/whatsapp-contact';
import {
	type WhatsAppStoryAudienceMode,
	getWhatsAppStoryAudience,
	mergeWhatsAppStoryAudience,
	resolveStoryAudience,
} from '../utils/whatsapp-story-audience';

function statusId(item: any) {
	return String(
		item?.id?._serialized ||
			(typeof item?.id === 'string' || typeof item?.id === 'number' ? item.id : '') ||
			item?.messageId ||
			'',
	);
}

function normalizeStatusType(value: unknown) {
	const type = String(value || 'text').toLowerCase();
	if (type === 'chat') return 'text';
	return type || 'text';
}

/** Phone digits for a story sender — LID senders only resolve through a saved contact. */
function statusSenderPhone(senderWaId: string | null | undefined, contactPhones: Map<string, string>) {
	const raw = String(senderWaId || '').trim();
	if (!raw) return null;
	const known = contactPhones.get(raw);
	if (known) return known;
	if (/@(hosted\.)?lid$/i.test(raw)) return null;
	const digits = raw.replace(/@.*$/, '').split(':')[0].replace(/\D/g, '');
	return digits.length >= 8 ? digits : null;
}

function isUuid(value: unknown) {
	return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
		String(value || '').trim(),
	);
}

/**
 * Ceiling on how many recipients one publish is encrypted for.
 *
 * Not a WhatsApp limit — a guard on our side, since the cost of publishing grows with
 * the audience and an account that blasts thousands of copies at once is one that gets
 * throttled.
 */
const STATUS_AUDIENCE_LIMIT = 800;
const STATUS_PRUNE_INTERVAL_MS = 5 * 60_000;

type StatusRow = WhatsAppStatus | WhatsAppStatusHistory;
type StatusRowSource = 'active' | 'history';

export interface StatusReactionRow {
	statusMessageId: string;
	actorKey: string;
	emoji: string;
	messageId: string | null;
	reactedAt: Date | null;
}

/** A story lives 24 hours. */
const STATUS_LIFETIME_MS = 24 * 60 * 60 * 1000;

/** Opening Stories asks the phone for its stories at most this often (Sync now ignores it). */
const PHONE_STORY_REQUEST_INTERVAL_MS = 3 * 60 * 1000;

/**
 * A stored story as a history anchor for the phone: its bare message id, poster and time.
 * Ids look like `<fromMe>_status@broadcast_<messageId>[_<participant>]`.
 */
export function storyAnchorFromRow(row: { providerStatusId: string; publishedAt: Date | string | null }) {
	const id = String(row.providerStatusId || '').trim();
	const match = id.match(/^(true|false)_status@broadcast_([^_]+)(?:_(.+))?$/i);
	const timestamp = Math.floor(new Date(row.publishedAt || 0).getTime() / 1000);
	if (!match || !timestamp) return null;
	return {
		id: match[2],
		fromMe: match[1].toLowerCase() === 'true',
		participant: match[3] || null,
		timestamp,
	};
}

/** Upper bound on viewers returned for one story; WhatsApp audiences are capped well below. */
const STATUS_VIEWERS_LIMIT = 2000;

/** TypeORM/pg returns `[rows, rowCount]` for UPDATE … RETURNING and plain rows otherwise. */
function affectedRowCount(result: unknown): number {
	if (Array.isArray(result) && result.length === 2 && typeof result[1] === 'number') {
		return result[1];
	}
	return Array.isArray(result) ? result.length : 0;
}

@Injectable()

export class WhatsAppStatusService {
	private readonly logger = new Logger(WhatsAppStatusService.name);
	private readonly lastPruneAt = new Map<string, number>();
	/** LID→phone folds already applied in this process (skip repeat UPDATEs per receipt). */
	private readonly foldedStatusActors = new Set<string>();
	private readonly syncRuns = new Map<
		string,
		{ promise: Promise<any>; rerun: Promise<any> | null }
	>();

	constructor(
		@InjectRepository(WhatsAppStatus)
		private readonly repo: Repository<WhatsAppStatus>,
		@InjectRepository(WhatsAppStatusHistory)
		private readonly historyRepo: Repository<WhatsAppStatusHistory>,
		@InjectRepository(WhatsAppContact)
		private readonly contactRepo: Repository<WhatsAppContact>,
		@InjectRepository(WhatsAppConversation)
		private readonly conversationRepo: Repository<WhatsAppConversation>,
		private readonly access: WhatsAppAccessService,
		private readonly providers: WhatsAppProviderManagerService,
		private readonly audit: WhatsAppAuditService,
		private readonly gateway: WhatsAppGateway,
	) {}
	/** Our own ids for this account (phone JID, LID, account number) as bare user parts. */
	private async ownUsers(accountId: string): Promise<Set<string>> {
		const provider = this.providers.getProvider(accountId);
		const ownJids = typeof provider?.getOwnJids === 'function' ? provider.getOwnJids() : [];
		const rows = await this.repo.manager
			.query(`SELECT phone_number FROM whatsapp_accounts WHERE id = $1`, [accountId])
			.catch(() => []);
		return ownStatusUsers(ownJids || [], rows?.[0]?.phone_number || null);
	}

	/** A story is ours if stored as ours, or if its sender is one of our own ids. */
	private async isOwnStatusRow(accountId: string, row: { isOwn: boolean; senderWaId: string | null }) {
		if (row.isOwn) return true;
		if (!row.senderWaId) return false;
		return isOwnStatusSender(row.senderWaId, await this.ownUsers(accountId));
	}

	private provider(accountId: string) {
		const provider = this.providers.getProvider(accountId);
		if (!provider || provider.getState() !== 'connected') {
			throw new BadRequestException('WhatsApp account is not connected');
		}
		return provider;
	}

	private async ensureStatusProvider(accountId: string, timeoutMs = 60000) {
		let provider = this.providers.getProvider(accountId);
		let state = provider?.getState() || 'disconnected';
		if (state === 'connected') {
			return { provider, state, ready: true as const };
		}
		try {
			provider = await this.providers.connect(accountId);
			state = provider.getState();
		} catch {
			return { provider: provider || null, state, ready: false as const };
		}
		if (state !== 'connected') {
			const ready = await this.providers.waitUntilConnected(accountId, timeoutMs);
			provider = this.providers.getProvider(accountId);
			state = provider?.getState() || state;
			if (!ready || state !== 'connected') {
				return { provider: provider || null, state, ready: false as const };
			}
		}
		return { provider: provider!, state: 'connected' as const, ready: true as const };
	}

	private statusRefreshHint(state: string) {
		if (state === 'connected') return null;
		if (['connecting', 'qr_pending'].includes(state)) {
			return 'whatsapp_session_not_ready';
		}
		return 'whatsapp_not_connected';
	}

	/**
	 * Internal: pull statuses from the linked provider and upsert into Postgres.
	 *
	 * One sync per account at a time. Overlapping runs inserted the same new story twice,
	 * hit the unique key, and aborted mid-list — the newest stories (often the one just
	 * posted from the phone) were the ones skipped. A call during a run waits for it and
	 * then runs once more, so nothing that arrived meanwhile is missed.
	 */
	async syncFromProvider(accountId: string): Promise<{
		providerCount: number;
		upserted: number;
		hint: string | null;
	}> {
		const running = this.syncRuns.get(accountId);
		if (running) {
			if (!running.rerun) {
				running.rerun = running.promise
					.catch(() => undefined)
					.then(() => {
						if (this.syncRuns.get(accountId) === running) this.syncRuns.delete(accountId);
						return this.syncFromProvider(accountId);
					});
			}
			return running.rerun;
		}
		const entry: { promise: Promise<any>; rerun: Promise<any> | null } = {
			promise: this.runProviderSync(accountId),
			rerun: null,
		};
		this.syncRuns.set(accountId, entry);
		try {
			return await entry.promise;
		} finally {
			if (this.syncRuns.get(accountId) === entry) this.syncRuns.delete(accountId);
		}
	}

	private async runProviderSync(accountId: string) {
		const readiness = await this.ensureStatusProvider(accountId, 45_000);
		const provider = readiness.provider;
		if (!readiness.ready || !provider?.capabilities.statusFetch) {
			return { providerCount: 0, upserted: 0, hint: this.statusRefreshHint(readiness.state) };
		}
		try {
			const statuses = await Promise.race([
				provider.getStatuses(),
				new Promise<any[]>((_, reject) => {
					setTimeout(() => reject(new Error('Story sync timed out')), 45_000);
				}),
			]);
			const list = Array.isArray(statuses) ? statuses : [];
			const contactNames = new Map<string, string>();
			const upserted = list.length
				? await this.upsertProviderStatuses(accountId, list, contactNames)
				: 0;
			this.logger.log(
				`Status sync ${accountId}: provider=${list.length} upserted=${upserted}`,
			);
			// Persist media while Baileys still has the raw message in RAM.
			// Metadata-only rows are unplayable after process restart / cache eviction.
			if (list.length) {
				await this.prefetchLiveStatusMedia(accountId, list);
			}
			return {
				providerCount: list.length,
				upserted,
				hint: list.length ? null : 'whatsapp_stories_empty',
			};
		} catch (error) {
			this.logger.warn(
				`Status sync failed for ${accountId}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
			return { providerCount: 0, upserted: 0, hint: 'whatsapp_stories_sync_failed' };
		}
	}

	/**
	 * Download + disk-cache media for statuses currently in the provider session.
	 * Without this, CRM only stores metadata and playback dies with "session cache".
	 */
	private async prefetchLiveStatusMedia(accountId: string, statuses: any[]) {
		for (const item of statuses || []) {
			const providerStatusId = statusId(item);
			if (!providerStatusId) continue;
			const type = normalizeStatusType(item?.type);
			if (type === 'text') continue;
			const row = await this.repo.findOne({
				where: { accountId, providerStatusId },
			});
			if (!row || row.mediaPath) continue;
			try {
				await this.resolveStatusMedia(row, 'active', accountId, {
					allowSyncRetry: false,
					allowPhoneRequest: false,
				});
			} catch (error) {
				this.logger.debug(
					`Prefetch skipped for ${providerStatusId}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			}
		}
	}

	/** Live providerStatusIds currently held in the Baileys/WPP RAM cache. */
	private async liveProviderStatusIds(accountId: string): Promise<{
		ids: Set<string>;
		fetched: boolean;
		count: number;
	}> {
		const provider = this.providers.getProvider(accountId);
		if (!provider || provider.getState() !== 'connected' || !provider.capabilities.statusFetch) {
			return { ids: new Set(), fetched: false, count: 0 };
		}
		try {
			const statuses = await provider.getStatuses();
			const list = Array.isArray(statuses) ? statuses : [];
			const ids = new Set<string>();
			for (const item of list) {
				const id = statusId(item);
				if (id) ids.add(id);
			}
			return { ids, fetched: true, count: list.length };
		} catch {
			return { ids: new Set(), fetched: false, count: 0 };
		}
	}

	private async archiveStatusRow(row: StatusRow) {
		await this.archiveStatusRows([row]);
	}

	private async archiveStatusRows(rows: StatusRow[]) {
		if (!rows.length) return;
		const archivedAt = new Date();
		// One INSERT … ON CONFLICT cannot touch the same key twice.
		const unique = [
			...new Map(rows.map(row => [`${row.accountId}:${row.providerStatusId}`, row])).values(),
		];
		await this.historyRepo.upsert(
			unique.map(row => ({
				accountId: row.accountId,
				providerStatusId: row.providerStatusId,
				senderWaId: row.senderWaId,
				type: row.type,
				caption: row.caption,
				isOwn: row.isOwn,
				publishedAt: row.publishedAt,
				expiresAt: row.expiresAt,
				mediaPath: row.mediaPath,
				archivedAt,
			})),
			['accountId', 'providerStatusId'],
		);
	}

	private async pruneExpiredStatuses(accountId: string) {
		const expired = await this.repo
			.createQueryBuilder('status')
			.where('status.accountId = :accountId', { accountId })
			.andWhere('status.expiresAt IS NOT NULL')
			.andWhere('status.expiresAt <= :now', { now: new Date() })
			.getMany();
		if (!expired.length) return;
		await this.archiveStatusRows(expired);
		await this.repo.delete(expired.map(row => row.id));
	}

	/**
	 * Reads already exclude expired rows, so archiving is housekeeping:
	 * run it off the request path, at most once per interval per account.
	 */
	private schedulePrune(accountId: string) {
		const last = this.lastPruneAt.get(accountId) || 0;
		if (Date.now() - last < STATUS_PRUNE_INTERVAL_MS) return;
		this.lastPruneAt.set(accountId, Date.now());
		void this.pruneExpiredStatuses(accountId).catch(error => {
			this.lastPruneAt.delete(accountId);
			this.logger.warn(
				`Status prune failed for ${accountId}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		});
	}

	private async upsertProviderStatuses(
		accountId: string,
		statuses: any[],
		contactNames: Map<string, string>,
	) {
		const existingRows = await this.repo.find({ where: { accountId } });
		const own = await this.ownUsers(accountId);
		const existingActiveCount = existingRows.filter(
			row => !row.expiresAt || row.expiresAt > new Date(),
		).length;
		const byProviderId = new Map(
			existingRows.map(row => [row.providerStatusId, row] as const),
		);

		const refreshedProviderIds = new Set<string>();
		for (const item of statuses || []) {
			const id = statusId(item);
			if (!id) continue;
			refreshedProviderIds.add(id);
			const senderWaId =
				item?.author?._serialized ||
				item?.from?._serialized ||
				String(item?.sender || item?.author || item?.from || '') ||
				null;
			const contactName = String(
				item?.contactName || item?.notifyName || item?.sender?.pushname || '',
			).trim();
			if (senderWaId && contactName && !isWeakWhatsAppContactName(contactName, senderWaId)) {
				const previous = contactNames.get(senderWaId);
				contactNames.set(
					senderWaId,
					preferWhatsAppContactName(previous, contactName, senderWaId) || contactName,
				);
				const existing = await this.contactRepo.findOne({
					where: { accountId, waId: senderWaId },
				});
				const nextName = preferWhatsAppContactName(
					existing?.name,
					contactName,
					senderWaId,
					existing?.phoneNumber || String(senderWaId).replace(/@.*/, '') || null,
				);
				await this.contactRepo.upsert(
					{
						accountId,
						waId: senderWaId,
						name: nextName,
						phoneNumber:
							existing?.phoneNumber || String(senderWaId).replace(/@.*/, '') || null,
					},
					['accountId', 'waId'],
				);
			}
			const publishedAt =
				whatsAppTimestampToDate(item?.timestamp ?? item?.t) || new Date();
			const providerType = normalizeStatusType(item?.type);
			const payload = {
				senderWaId,
				type: providerType,
				caption: item?.caption || item?.body || null,
				// Never downgrade a story already known to be ours.
				isOwn:
					Boolean(item?.fromMe || item?.isOwn) ||
					isOwnStatusSender(senderWaId, own) ||
					Boolean(byProviderId.get(id)?.isOwn),
				publishedAt,
				expiresAt: new Date(publishedAt.getTime() + 24 * 60 * 60 * 1000),
			};

			const existing = byProviderId.get(id);
			if (existing) {
				Object.assign(existing, payload);
				await this.repo.save(existing);
				await this.archiveStatusRow(existing);
			} else {
				// publish() also upserts outside the sync lock, so the row may appear in between.
				let created: WhatsAppStatus;
				try {
					created = await this.repo.save(
						this.repo.create({
							accountId,
							providerStatusId: id,
							...payload,
							mediaPath: null,
						}),
					);
				} catch (error: any) {
					if (error?.code !== '23505') throw error;
					const raced = await this.repo.findOne({ where: { accountId, providerStatusId: id } });
					if (!raced) throw error;
					Object.assign(raced, payload);
					created = await this.repo.save(raced);
				}
				byProviderId.set(id, created);
				existingRows.push(created);
				await this.archiveStatusRow(created);
			}
		}

		// A story missing from the provider is only gone if the provider could have seen it: its
		// cache is RAM, empty after every restart (each deploy), so until it has been filling for
		// a full story lifetime, "not in the cache" just means "arrived before the restart".
		// Pruning on that deleted live stories; they now simply expire with `expiresAt`.
		const provider = this.providers.getProvider(accountId);
		const cacheAgeMs =
			typeof provider?.statusCacheAgeMs === 'function' ? provider.statusCacheAgeMs() : 0;
		const cacheCoversStoryLifetime = cacheAgeMs >= STATUS_LIFETIME_MS;
		const allowStalePrune =
			cacheCoversStoryLifetime &&
			refreshedProviderIds.size > 0 &&
			(existingActiveCount === 0 ||
				refreshedProviderIds.size >= Math.max(3, Math.ceil(existingActiveCount * 0.65)));
		if (allowStalePrune) {
			// By the bare story id: the same story can be stored under another serialized id.
			const refreshedKeys = new Set([...refreshedProviderIds].map(id => statusMessageKey(id) || id));
			const stale = existingRows.filter(
				row =>
					(!row.expiresAt || row.expiresAt > new Date()) &&
					!refreshedKeys.has(statusMessageKey(row.providerStatusId) || row.providerStatusId),
			);
			for (const row of stale) {
				await this.archiveStatusRow(row);
			}
			if (stale.length) {
				await this.repo.delete(stale.map(row => row.id));
			}
		} else if (refreshedProviderIds.size > 0 && existingActiveCount > refreshedProviderIds.size) {
			this.logger.debug(
				`Status sync ${accountId}: kept stories missing from the cache (provider=${refreshedProviderIds.size} dbActive=${existingActiveCount} cacheAgeMin=${Math.round(cacheAgeMs / 60_000)})`,
			);
		}
		return refreshedProviderIds.size;
	}

	/**
	 * The poster deleted a story: it leaves the live list at once, and its history copy is
	 * marked so the history can say it was deleted. Returns how many live rows were removed.
	 */
	async markStatusDeletedByPoster(accountId: string, statusMessageIdValue: string, at: Date | null = null) {
		const key = statusMessageKey(statusMessageIdValue);
		if (!key || !isUuid(accountId)) return 0;
		const revokedAt = at instanceof Date && !Number.isNaN(at.getTime()) ? at : new Date();
		const pattern = `%status@broadcast_${key}%`;
		const candidates = await this.repo
			.createQueryBuilder('status')
			.where('status.accountId = :accountId', { accountId })
			.andWhere('(status.providerStatusId = :key OR status.providerStatusId LIKE :pattern)', { key, pattern })
			.getMany();
		const live = candidates.filter(row => statusMessageKey(row.providerStatusId) === key);
		if (live.length) {
			await this.archiveStatusRows(live);
			await this.repo.delete(live.map(row => row.id));
		}
		await this.historyRepo
			.createQueryBuilder()
			.update()
			.set({ revokedAt })
			.where('account_id = :accountId', { accountId })
			.andWhere('(provider_status_id = :key OR provider_status_id LIKE :pattern)', { key, pattern })
			.execute();
		this.logger.log(`[WA STORIES] poster deleted ${key} for ${accountId}: live rows removed=${live.length}`);
		return live.length;
	}

	/** Last time each account asked its phone for stories (automatic requests are spaced out). */
	private readonly phoneStoryRequests = new Map<string, number>();

	/** Live + recent history rows as phone-history anchors (cache is empty after re-link). */
	private async storyAnchorsForPhone(accountId: string) {
		const since = new Date(Date.now() - STATUS_LIFETIME_MS);
		const [liveRows, historyRows] = await Promise.all([
			this.repo.find({
				where: { accountId },
				order: { publishedAt: 'DESC' },
				take: 40,
			}),
			this.historyRepo.find({
				where: { accountId },
				order: { publishedAt: 'DESC' },
				take: 40,
			}),
		]);
		const seen = new Set<string>();
		const anchors: Array<{ id: string; participant?: string | null; fromMe?: boolean; timestamp: number }> = [];
		for (const row of [...liveRows, ...historyRows]) {
			if (row.publishedAt && row.publishedAt < since) continue;
			if (row.expiresAt && row.expiresAt <= new Date()) continue;
			const anchor = storyAnchorFromRow(row);
			if (!anchor || seen.has(anchor.id)) continue;
			seen.add(anchor.id);
			anchors.push(anchor);
		}
		return anchors;
	}

	/**
	 * Ask the phone for the stories it has now. Opening Stories triggers it in the background
	 * (spaced out); "Sync now" awaits the pages so the response already includes what the phone
	 * sent. Stories also arrive live via `status_changed` → sync → `statuses_updated`.
	 */
	requestStoriesFromPhone(accountId: string, options: { force?: boolean } = {}) {
		const run = this.requestStoriesFromPhoneAsync(accountId, options);
		if (!run) return false;
		void run.catch(error =>
			this.logger.warn(
				`[WA STORIES] phone request failed for ${accountId}: ${error instanceof Error ? error.message : String(error)}`,
			),
		);
		return true;
	}

	requestStoriesFromPhoneAsync(
		accountId: string,
		options: { force?: boolean; maxPages?: number; waitMs?: number } = {},
	): Promise<{ requested: boolean; reason?: string; pages: number; before: number; after: number }> | null {
		const last = this.phoneStoryRequests.get(accountId) || 0;
		if (!options.force && Date.now() - last < PHONE_STORY_REQUEST_INTERVAL_MS) return null;
		const provider = this.providers.getProvider(accountId);
		if (typeof provider?.requestStatusesFromPhone !== 'function' || provider.getState() !== 'connected') {
			return null;
		}
		this.phoneStoryRequests.set(accountId, Date.now());
		return (async () => {
			const anchors = await this.storyAnchorsForPhone(accountId);
			const result = await provider.requestStatusesFromPhone!(anchors, {
				maxPages: options.maxPages ?? (options.force ? 10 : 6),
				waitMs: options.waitMs ?? (options.force ? 8_000 : 6_000),
			});
			this.logger.log(
				`[WA STORIES] phone request ${accountId}: requested=${result.requested}${result.reason ? ` reason=${result.reason}` : ''} pages=${result.pages} stories ${result.before}→${result.after} anchors=${anchors.length}`,
			);
			return result;
		})();
	}

	async list(user: User, accountId: string, refresh = false, debug = false, fromPhone = false) {
		await this.access.assertWholeAccountAccess(user, accountId, 'canView');
		this.schedulePrune(accountId);
		const contactNames = new Map<string, string>();
		let provider = this.providers.getProvider(accountId);
		let providerState = provider?.getState() || this.providers.getProviderState(accountId);
		let sessionReady = providerState === 'connected';
		let refreshHint: string | null = null;
		let providerCount = 0;
		const excluded: Array<{ id: string; reason: string; sender?: string | null; at?: Date | null }> = [];

		if (refresh) {
			if (fromPhone) {
				// Sync now: wait for the phone pages, then persist whatever landed.
				const phoneRun = this.requestStoriesFromPhoneAsync(accountId, {
					force: true,
					maxPages: 10,
					waitMs: 8_000,
				});
				if (phoneRun) {
					const phone = await phoneRun.catch(error => {
						this.logger.warn(
							`[WA STORIES] Sync now phone wait failed for ${accountId}: ${
								error instanceof Error ? error.message : String(error)
							}`,
						);
						return null;
					});
					// Nothing came page by page (or nothing to start from, as right after a relink):
					// ask the phone to send its history again; the stories in it are read as well.
					const nothingNew = !phone || !phone.requested || phone.after <= phone.before;
					const providerNow = this.providers.getProvider(accountId);
					if (nothingNew && typeof providerNow?.requestFullSyncFromPhone === 'function') {
						const full = await providerNow.requestFullSyncFromPhone().catch(() => null);
						this.logger.log(
							`[WA STORIES] Sync now full resend ${accountId}: requested=${Boolean(full?.requested)}${full?.reason ? ` reason=${full.reason}` : ''}`,
						);
						if (full?.requested) refreshHint = 'whatsapp_stories_full_sync_requested';
						else if (full?.reason === 'rate_limited') refreshHint = 'whatsapp_stories_full_sync_wait';
					}
					if (!refreshHint && phone && !phone.requested && phone.reason === 'no_anchor') {
						refreshHint = 'whatsapp_stories_waiting_for_live';
					}
				}
			} else {
				this.requestStoriesFromPhone(accountId, { force: false });
			}
			const synced = await this.syncFromProvider(accountId);
			providerCount = synced.providerCount;
			refreshHint = refreshHint || synced.hint;
			provider = this.providers.getProvider(accountId);
			providerState = provider?.getState() || providerState;
			sessionReady = providerState === 'connected';
		}

		const live = await this.liveProviderStatusIds(accountId);
		if (live.fetched) {
			providerCount = Math.max(providerCount, live.count);
		}

		const items = await this.repo
			.createQueryBuilder('status')
			.where('status.accountId = :accountId', { accountId })
			.andWhere('(status.expiresAt IS NULL OR status.expiresAt > :now)', { now: new Date() })
			.orderBy('status.publishedAt', 'DESC')
			.take(500)
			.getMany();
		const dedupedItems: typeof items = [];
		const seenProviderIds = new Set<string>();
		const seenRowIds = new Set<string>();
		for (const item of items) {
			const providerKey = String(item.providerStatusId || '').trim().toLowerCase();
			if (providerKey && seenProviderIds.has(providerKey)) {
				if (debug) excluded.push({ id: item.id, sender: item.senderWaId || null, at: item.publishedAt || null, reason: 'duplicate_provider_id' });
				continue;
			}
			if (seenRowIds.has(item.id)) {
				if (debug) excluded.push({ id: item.id, sender: item.senderWaId || null, at: item.publishedAt || null, reason: 'duplicate_row_id' });
				continue;
			}
			if (providerKey) seenProviderIds.add(providerKey);
			seenRowIds.add(item.id);
			dedupedItems.push(item);
		}
		// Stories we posted from the phone that were stored as a contact's: claim them, and
		// write that down so the next read (or an offline session) knows too.
		const own = await this.ownUsers(accountId);
		const healed = dedupedItems.filter(item => !item.isOwn && isOwnStatusSender(item.senderWaId, own));
		for (const item of healed) item.isOwn = true;
		if (healed.length) {
			const providerIds = healed.map(item => item.providerStatusId);
			await Promise.all([
				this.repo.update({ accountId, providerStatusId: In(providerIds) }, { isOwn: true }),
				this.historyRepo.update({ accountId, providerStatusId: In(providerIds) }, { isOwn: true }),
			]).catch(error =>
				this.logger.warn(
					`Own story heal failed for ${accountId}: ${error instanceof Error ? error.message : String(error)}`,
				),
			);
			this.logger.log(`Status list ${accountId}: ${healed.length} own stor(ies) from the phone were stored as a contact's`);
		}
		// One row per story (the same story stored under two ids would show twice).
		const unique = dedupeStatusRows(dedupedItems);
		if (debug) for (const row of unique.dropped) excluded.push({ id: row.id, sender: row.senderWaId || null, at: row.publishedAt || null, reason: 'duplicate_story' });
		dedupedItems.length = 0;
		dedupedItems.push(...unique.kept);
		const senderIds = [
			...new Set(dedupedItems.map(item => item.senderWaId).filter(Boolean) as string[]),
		];
		const contactAvatars = new Map<string, string>();
		const contactPhones = new Map<string, string>();
		if (senderIds.length) {
			const contacts = await this.contactRepo.find({
				where: { accountId, waId: In(senderIds) },
			});
			// Address-book / DB labels win over ephemeral status pushNames.
			for (const contact of contacts) {
				const phone = contact.phoneNumber;
				const phoneDigits = String(phone || '').replace(/\D/g, '');
				if (phoneDigits) contactPhones.set(contact.waId, phoneDigits);
				if (contact.avatarUrl) {
					contactAvatars.set(contact.waId, contact.avatarUrl);
				}
				if (
					contact.name &&
					!isWeakWhatsAppContactName(contact.name, contact.waId, phone)
				) {
					contactNames.set(contact.waId, contact.name);
					continue;
				}
				if (!contactNames.has(contact.waId) && contact.name) {
					contactNames.set(contact.waId, contact.name);
				}
			}
		}
		await this.resolveLidSenderPhones(accountId, provider, senderIds, contactPhones, contactNames);
		const mapped = dedupedItems
			.map(item => {
				const fromMap = item.senderWaId ? contactNames.get(item.senderWaId) : null;
				const phoneHint = item.senderWaId
					? String(item.senderWaId).replace(/@.*$/, '').replace(/\D/g, '')
					: '';
				const contactName = item.isOwn
					? fromMap || 'You'
					: fromMap ||
						(phoneHint.length >= 8 ? `+${phoneHint}` : null);
				const inSession = live.ids.has(String(item.providerStatusId || '').trim());
				const isText = normalizeStatusType(item.type) === 'text';
				const hasDiskMedia = Boolean(String(item.mediaPath || '').trim());
				const mediaReady = isText || hasDiskMedia || inSession;
				return {
					...item,
					contactName,
					contactAvatarUrl: item.senderWaId
						? contactAvatars.get(item.senderWaId) || null
						: null,
					senderPhone: statusSenderPhone(item.senderWaId, contactPhones),
					mediaReady,
					inSession,
				};
			})
			.filter(item => {
				if (item.isOwn && normalizeStatusType(item.type) === 'text') return true;
				if (!item.senderWaId && !item.isOwn) {
					if (debug) excluded.push({ id: item.id, sender: item.senderWaId || null, at: item.publishedAt || null, reason: 'missing_sender' });
					return false;
				}
				// Hide metadata-only media stories that are no longer in the live
				// Baileys cache and were never downloaded to disk. Refresh cannot
				// resurrect those — they only produce "session cache" errors.
				if (!item.mediaReady) {
					if (debug) {
						excluded.push({ id: item.id, sender: item.senderWaId || null, at: item.publishedAt || null, reason: 'no_media_and_not_in_session' });
					}
					return false;
				}
				return true;
			});
		if (debug || process.env.WHATSAPP_STATUS_DEBUG === '1') {
			this.logger.log(
				`Status list ${accountId}: provider=${providerCount} db=${items.length} deduped=${dedupedItems.length} api=${mapped.length} excluded=${excluded.length}`,
			);
			if (excluded.length) {
				this.logger.debug(
					`Status exclusions ${accountId}: ${JSON.stringify(excluded.slice(0, 20))}`,
				);
			}
		}
		// Receipts that reached the session while no socket listener persisted them
		// still sit on the story itself; copy them so the ring count matches the phone.
		await Promise.all(
			mapped
				.filter(item => item.isOwn && item.inSession)
				.slice(0, 30)
				.map(item => this.backfillStatusViewersFromSession(accountId, item)),
		);
		return {
			supported: provider?.capabilities.statusFetch ?? true,
			sessionReady,
			providerState,
			hint: refreshHint,
			items: await this.withStatusInteractions(accountId, mapped),
			...(debug || process.env.WHATSAPP_STATUS_DEBUG === '1'
				? {
						debug: {
							providerCount,
							dbCount: items.length,
							dedupedCount: dedupedItems.length,
							apiCount: mapped.length,
							liveCount: live.count,
							excluded,
							// Per sender in this session: stories kept / undecryptable (+error) /
							// recovered from our phone, and where that sender's story key is stored.
							stories: await provider?.getStoryDiagnostics?.().catch(() => null),
						},
					}
				: {}),
		};
	}

	/**
	 * Stories from LID senders need the real phone so the inbox can ring the
	 * matching phone-based chat. Saved LID contacts often carry the LID digits as
	 * their "phone", so those are discarded and re-resolved via the live LID map,
	 * then by an exact same-name contact that has a real number.
	 */
	private async resolveLidSenderPhones(
		accountId: string,
		provider: WhatsAppProvider | null | undefined,
		senderIds: string[],
		contactPhones: Map<string, string>,
		contactNames: Map<string, string>,
	) {
		const isLid = (id: string) => /@(hosted\.)?lid$/i.test(id);
		const lidDigits = (id: string) => id.replace(/@.*$/, '').split(':')[0].replace(/\D/g, '');
		const validPhone = (id: string, digits: string) =>
			/^\d{8,15}$/.test(digits) && digits !== lidDigits(id);
		const missing: string[] = [];
		for (const id of senderIds) {
			if (!isLid(id)) continue;
			const known = contactPhones.get(id);
			if (known && validPhone(id, known)) continue;
			contactPhones.delete(id);
			missing.push(id);
		}
		if (!missing.length) return;

		const canResolve =
			typeof provider?.resolveContactIdentity === 'function' && provider.getState() === 'connected';
		if (canResolve) {
			const healed: Array<{ waId: string; phone: string }> = [];
			await Promise.all(
				missing.slice(0, 80).map(async id => {
					const identity = await Promise.race([
						provider!.resolveContactIdentity!(id).catch(() => null),
						new Promise<null>(resolve => setTimeout(() => resolve(null), 1500)),
					]);
					const digits = String(identity?.phoneNumber || '').replace(/\D/g, '');
					if (!validPhone(id, digits)) return;
					contactPhones.set(id, digits);
					healed.push({ waId: id, phone: digits });
				}),
			);
			for (const { waId, phone } of healed) {
				void this.contactRepo
					.update({ accountId, waId }, { phoneNumber: phone })
					.catch(() => undefined);
			}
		}

		const byName = new Map<string, string[]>();
		for (const id of missing) {
			if (contactPhones.has(id)) continue;
			const name = String(contactNames.get(id) || '').trim();
			if (!name || isWeakWhatsAppContactName(name, id, null)) continue;
			byName.set(name, [...(byName.get(name) || []), id]);
		}
		if (!byName.size) return;
		const namesakes = await this.contactRepo.find({
			where: { accountId, name: In([...byName.keys()]) },
			select: ['waId', 'name', 'phoneNumber'],
		});
		const phonesByName = new Map<string, Set<string>>();
		for (const contact of namesakes) {
			if (isLid(contact.waId)) continue;
			const digits = String(contact.phoneNumber || '').replace(/\D/g, '');
			if (!/^\d{8,15}$/.test(digits)) continue;
			const name = String(contact.name || '').trim();
			if (!phonesByName.has(name)) phonesByName.set(name, new Set());
			phonesByName.get(name)!.add(digits);
		}
		for (const [name, ids] of byName) {
			const phones = phonesByName.get(name);
			if (!phones || phones.size !== 1) continue;
			const [phone] = [...phones];
			for (const id of ids) contactPhones.set(id, phone);
		}
	}

	async listHistory(user: User, accountId: string) {
		await this.access.assertWholeAccountAccess(user, accountId, 'canView');
		const historyCount = await this.historyRepo.count({ where: { accountId } });
		if (!historyCount) {
			const activeRows = await this.repo.find({ where: { accountId }, take: 500 });
			await this.archiveStatusRows(activeRows);
		}
		const items = await this.historyRepo
			.createQueryBuilder('status')
			.where('status.accountId = :accountId', { accountId })
			.orderBy('status.publishedAt', 'DESC')
			.take(5000)
			.getMany();
		// Same as the live list: phone-posted stories are ours, and each story is listed once.
		const own = await this.ownUsers(accountId);
		for (const item of items) {
			if (!item.isOwn && isOwnStatusSender(item.senderWaId, own)) item.isOwn = true;
		}
		const deduped = dedupeStatusRows(items).kept;
		items.length = 0;
		items.push(...deduped);
		const contactNames = new Map<string, string>();
		const senderIds = [
			...new Set(items.map(item => item.senderWaId).filter(Boolean) as string[]),
		];
		const contactAvatars = new Map<string, string>();
		const contactPhones = new Map<string, string>();
		if (senderIds.length) {
			const contacts = await this.contactRepo.find({
				where: { accountId, waId: In(senderIds) },
			});
			for (const contact of contacts) {
				const phone = contact.phoneNumber;
				const phoneDigits = String(phone || '').replace(/\D/g, '');
				if (phoneDigits) contactPhones.set(contact.waId, phoneDigits);
				if (contact.avatarUrl) {
					contactAvatars.set(contact.waId, contact.avatarUrl);
				}
				if (
					contact.name &&
					!isWeakWhatsAppContactName(contact.name, contact.waId, phone)
				) {
					contactNames.set(contact.waId, contact.name);
					continue;
				}
				if (!contactNames.has(contact.waId) && contact.name) {
					contactNames.set(contact.waId, contact.name);
				}
			}
		}
		await this.resolveLidSenderPhones(
			accountId,
			this.providers.getProvider(accountId),
			senderIds,
			contactPhones,
			contactNames,
		);
		const mapped = items
			.map(item => {
				const fromMap = item.senderWaId ? contactNames.get(item.senderWaId) : null;
				const phoneHint = item.senderWaId
					? String(item.senderWaId).replace(/@.*$/, '').replace(/\D/g, '')
					: '';
				const contactName = item.isOwn
					? fromMap || 'You'
					: fromMap || (phoneHint.length >= 8 ? `+${phoneHint}` : null);
				const isText = normalizeStatusType(item.type) === 'text';
				const hasDiskMedia = Boolean(String(item.mediaPath || '').trim());
				return {
					...item,
					contactName,
					contactAvatarUrl: item.senderWaId
						? contactAvatars.get(item.senderWaId) || null
						: null,
					senderPhone: statusSenderPhone(item.senderWaId, contactPhones),
					isHistory: true,
					mediaReady: isText || hasDiskMedia,
				};
			})
			.filter(item => {
				if (!(item.isOwn || item.senderWaId)) return false;
				// History without saved media cannot be recovered after WhatsApp expiry.
				return Boolean(item.mediaReady);
			});
		return { items: await this.withStatusInteractions(accountId, mapped) };
	}

	/**
	 * Throws unless this user may publish a status on this account.
	 *
	 * Split out so a caller that is about to do expensive preparation — cutting a
	 * video into story clips, for one — can fail before spending the CPU.
	 */
	async assertCanPublish(user: User, accountId: string) {
		await this.access.assertWholeAccountAccess(user, accountId, 'canUse');
		const provider = this.provider(accountId);
		if (!provider.capabilities.statusPublish) {
			throw new BadRequestException('Status publishing is not supported by this provider');
		}
		return provider;
	}

	/**
	 * Everyone this account could publish a status to, taken from what has been synced
	 * into the database rather than from the provider's memory.
	 *
	 * A status reaches only the recipients named in the send. The provider's own contact
	 * list is populated by an app-state sync that WhatsApp does not repeat on every
	 * reconnect, so after a restart it is empty and a publish would silently go to
	 * nobody. Persisted contacts and the people we already have chats with survive that.
	 */
	private async publishAudience(accountId: string): Promise<string[]> {
		const [conversations, contacts] = await Promise.all([
			this.conversationRepo.find({
				where: { accountId },
				select: ['providerChatId'],
				// Publishing encrypts a copy per recipient, so the most recently active
				// chats — the people actually likely to open it — come first.
				order: { lastMessageAt: 'DESC' },
				take: STATUS_AUDIENCE_LIMIT,
			}),
			this.contactRepo.find({
				where: { accountId },
				select: ['waId', 'phoneNumber'],
				take: STATUS_AUDIENCE_LIMIT,
			}),
		]);
		// Group and broadcast chat ids come through here too; the filter drops them,
		// since neither can view a status.
		const audience = statusAudienceJids([
			...conversations.map(conversation => conversation.providerChatId),
			...contacts.flatMap(contact => [contact.phoneNumber, contact.waId]),
		]);
		return audience.slice(0, STATUS_AUDIENCE_LIMIT);
	}

	/**
	 * The numbers saved on the phone right now, for the "saved contacts only" audience: a fresh
	 * address-book snapshot (deleted contacts drop out). If the phone does not answer, the
	 * picker's "Saved" people (which may still hold someone deleted since the last snapshot).
	 */
	private async savedAudience(accountId: string): Promise<string[]> {
		const snapshot = await this.addressBookSnapshot(accountId);
		if (snapshot) return statusAudienceJids(snapshot.digits.map(digits => `${digits}@s.whatsapp.net`));
		const people = await this.audiencePeople(accountId);
		return people.filter(person => person.kind === 'saved').map(person => person.waId);
	}

	private async addressBookSnapshot(accountId: string) {
		const provider = this.providers.getProvider(accountId);
		if (!provider || provider.getState() !== 'connected' || typeof provider.getAddressBookSnapshot !== 'function') {
			return null;
		}
		return provider.getAddressBookSnapshot().catch(() => null);
	}

	/** When each account last asked the phone for its address book, so the picker does not spam it. */
	private readonly addressBookPulledAt = new Map<string, number>();

	/**
	 * Names saved in the phone's address book, keyed by phone digits, straight from the live
	 * session. Contact sync only stores these during a full inbox sync, so rows synced before
	 * `phonebook_name` existed (or after a restart) would otherwise all look like profile names.
	 */
	private async livePhonebookNames(accountId: string): Promise<Map<string, string>> {
		const names = new Map<string, string>();
		const provider = this.providers.getProvider(accountId);
		if (!provider || provider.getState() !== 'connected') return names;
		const read = async () => {
			for (const contact of (await provider.getContacts().catch(() => [])) || []) {
				const id = String(contact?.id?._serialized || contact?.id || '');
				const digits = String(contact?.number || '').replace(/\D/g, '') || id.split('@')[0].split(':')[0];
				if (!/^\d{8,15}$/.test(digits) || id.endsWith('@g.us')) continue;
				const name = String(contact?.name || '').trim();
				if (name && !isWeakWhatsAppContactName(name, id, digits)) names.set(digits, name);
			}
		};
		await read();
		const last = this.addressBookPulledAt.get(accountId) || 0;
		if (!names.size && provider.pullAddressBook && Date.now() - last > 10 * 60_000) {
			this.addressBookPulledAt.set(accountId, Date.now());
			// The snapshot arrives as contact events; give it a bounded wait, then read again.
			await Promise.race([
				provider.pullAddressBook().catch(() => undefined),
				new Promise(resolve => setTimeout(resolve, 15_000)),
			]);
			await read();
		}
		return names;
	}

	/** Store phonebook names learned from the live session, in the background. */
	private persistPhonebookNames(accountId: string, updates: Array<{ waId: string; phonebookName: string }>) {
		if (!updates.length) return;
		void (async () => {
			for (let index = 0; index < updates.length; index += 50) {
				await Promise.all(
					updates
						.slice(index, index + 50)
						.map(({ waId, phonebookName }) => this.contactRepo.update({ accountId, waId }, { phonebookName })),
				);
			}
		})().catch(error =>
			this.logger.warn(
				`Could not store phonebook names for ${accountId}: ${error instanceof Error ? error.message : String(error)}`,
			),
		);
	}

	/**
	 * The people this account's stories can reach, named, for the audience picker.
	 * Same sources as {@link publishAudience}, keyed by the phone JID a publish uses.
	 */
	private async audiencePeople(accountId: string) {
		const [phonebook, conversations, contacts, snapshot] = await Promise.all([
			this.livePhonebookNames(accountId),
			this.conversationRepo.find({
				where: { accountId },
				select: ['providerChatId', 'lastMessageAt'],
				order: { lastMessageAt: 'DESC' },
				take: STATUS_AUDIENCE_LIMIT,
			}),
			this.contactRepo.find({
				where: { accountId },
				select: [
					'waId',
					'phoneNumber',
					'name',
					'phonebookName',
					'avatarUrl',
					'isSaved',
					'localName',
				],
			}),
			this.addressBookSnapshot(accountId),
		]);
		// With a fresh snapshot, "saved" means saved on the phone now, not "had a name once".
		const savedNow = snapshot ? new Set(snapshot.digits) : null;
		const people = new Map<
			string,
			{
				waId: string;
				savedName: string | null;
				profileName: string | null;
				avatarUrl: string | null;
				lastMessageAt: Date | null;
				saved: boolean;
			}
		>();
		const entry = (jid: string) => {
			let person = people.get(jid);
			if (!person) {
				person = {
					waId: jid,
					savedName: null,
					profileName: null,
					avatarUrl: null,
					lastMessageAt: null,
					saved: false,
				};
				people.set(jid, person);
			}
			return person;
		};
		// Passing the digits as the phone also rejects a "name" that is just "+2010…".
		const strong = (name: string | null | undefined, jid: string) =>
			name && !isWeakWhatsAppContactName(name, jid, jid.split('@')[0]) ? name.trim() : null;
		const learned: Array<{ waId: string; phonebookName: string }> = [];
		for (const conversation of conversations) {
			const [jid] = statusAudienceJids([conversation.providerChatId]);
			if (jid) entry(jid).lastMessageAt = conversation.lastMessageAt;
		}
		for (const contact of contacts) {
			const [jid] = statusAudienceJids([contact.phoneNumber, contact.waId]);
			if (!jid) continue;
			const person = entry(jid);
			const live = phonebook.get(jid.split('@')[0]) || null;
			if (live && live !== contact.phonebookName) learned.push({ waId: contact.waId, phonebookName: live });
			// Phonebook (or a name typed in the contact manager) = saved; anything else
			// WhatsApp gave us is the profile name the person set for themselves.
			const savedName =
				strong(contact.localName, jid) || strong(live, jid) || strong(contact.phonebookName, jid);
			if (savedNow ? savedNow.has(jid.split('@')[0]) : savedName || contact.isSaved) person.saved = true;
			person.savedName = person.savedName || savedName;
			const profileName = strong(contact.name, jid);
			if (profileName && profileName !== savedName) {
				person.profileName = preferWhatsAppContactName(person.profileName, profileName, jid) || person.profileName;
			}
			person.avatarUrl = person.avatarUrl || contact.avatarUrl || null;
		}
		// Someone in the phonebook with only a chat row (no contact row) is still saved.
		for (const [jid, person] of people) {
			const live = person.savedName ? null : phonebook.get(jid.split('@')[0]);
			if (live) {
				person.savedName = live;
				if (!savedNow || savedNow.has(jid.split('@')[0])) person.saved = true;
			}
		}
		// Saved on the phone but with no chat or contact row here yet.
		for (const digits of (savedNow || new Set<string>()) as Set<string>) {
			const jid = `${digits}@s.whatsapp.net`;
			if (people.has(jid)) continue;
			const person = entry(jid);
			person.saved = true;
			person.savedName = phonebook.get(digits) || null;
		}
		this.persistPhonebookNames(accountId, learned);
		return [...people.values()]
			.map(({ savedName, profileName, ...person }) => {
				const name = savedName || profileName;
				const kind: 'saved' | 'profile' | 'number' = person.saved
					? 'saved'
					: name
						? 'profile'
						: 'number';
				return {
					...person,
					name,
					profileName: savedName ? null : profileName,
					kind,
					added: false,
					phone: person.waId.replace(/@.*$/, ''),
				};
			})
			.sort(
				(a, b) =>
					(b.lastMessageAt?.getTime() || 0) - (a.lastMessageAt?.getTime() || 0) ||
					String(a.name || '\uffff').localeCompare(String(b.name || '\uffff')),
			);
	}

	async getAudience(user: User, accountId: string) {
		const account = await this.access.assertWholeAccountAccess(user, accountId, 'canUse');
		const settings = getWhatsAppStoryAudience(account);
		const people = await this.audiencePeople(accountId);
		const byWaId = new Map(people.map(person => [person.waId, person]));
		const extras = new Set(settings.extraWaIds);
		// Hand-added numbers lead the list; a saved choice can also name someone who has
		// since left the synced lists. Keep both visible.
		const missing: typeof people = [];
		for (const waId of [...settings.extraWaIds, ...settings.waIds]) {
			const known = byWaId.get(waId);
			if (known) {
				if (extras.has(waId)) known.added = true;
				continue;
			}
			const person = {
				waId,
				name: null,
				profileName: null,
				avatarUrl: null,
				lastMessageAt: null,
				saved: false,
				kind: 'number' as const,
				added: extras.has(waId),
				phone: waId.replace(/@.*$/, ''),
			};
			byWaId.set(waId, person);
			missing.push(person);
		}
		people.unshift(...missing);
		const savedWaIds = people.filter(person => person.kind === 'saved').map(person => person.waId);
		const recipients = resolveStoryAudience(
			settings.mode === 'saved' ? savedWaIds : people.map(person => person.waId),
			settings,
		).waIds.length;
		return { ...settings, recipients, savedCount: savedWaIds.length, people };
	}

	/**
	 * Current profile picture for one person in the audience picker. Stored URLs are signed
	 * WhatsApp CDN links that expire, and many rows never had one, so the picker asks for
	 * rows on screen whose image is missing or fails to load. `null` = hidden by privacy
	 * settings, no photo, or the account is offline.
	 */
	async audienceAvatar(user: User, accountId: string, waId: string, quality: 'preview' | 'full' = 'preview') {
		await this.access.assertWholeAccountAccess(user, accountId, 'canUse');
		const [jid] = statusAudienceJids([waId]);
		if (!jid) throw new BadRequestException('Not a phone number');
		const provider = this.providers.getProvider(accountId);
		if (!provider || provider.getState() !== 'connected' || typeof provider.getProfilePictureUrl !== 'function') {
			return { waId: jid, avatarUrl: null, connected: false };
		}
		const avatarUrl = await provider.getProfilePictureUrl(jid, { quality }).catch(() => null);
		// Only the small thumb is stored; it is what every avatar in the app shows.
		if (avatarUrl && quality === 'preview') {
			const digits = jid.split('@')[0];
			await this.contactRepo
				.createQueryBuilder()
				.update()
				.set({ avatarUrl })
				.where('account_id = :accountId', { accountId })
				.andWhere('(wa_id IN (:...ids) OR phone_number = :digits)', {
					ids: [jid, `${digits}@c.us`],
					digits,
				})
				.execute()
				.catch(() => undefined);
		}
		return { waId: jid, avatarUrl: avatarUrl || null, connected: true };
	}

	/**
	 * Forget a person completely (the audience picker's delete): their 1:1 chat and contact rows
	 * are removed and they leave the story audience lists. Like "Delete chat", the rows are soft
	 * deleted: if they message you again, the chat comes back as new. Someone still saved in the
	 * phone's address book shows up again as "saved" — delete them on the phone too.
	 */
	async forgetAudiencePerson(user: User, accountId: string, waId: string) {
		await this.access.assertWholeAccountAccess(user, accountId, 'canUse');
		const [jid] = statusAudienceJids([waId]);
		if (!jid) throw new BadRequestException('Not a phone number');
		const digits = jid.split('@')[0];
		const jids = [`${digits}@c.us`, `${digits}@s.whatsapp.net`];

		const contacts = await this.contactRepo
			.createQueryBuilder('c')
			.select(['c.id', 'c.waId'])
			.where('c.account_id = :accountId', { accountId })
			.andWhere(
				`(c.wa_id IN (:...jids) OR regexp_replace(coalesce(c.phone_number, ''), '\\D', '', 'g') = :digits)`,
				{ jids, digits },
			)
			.getMany();
		const contactIds = contacts.map((contact) => contact.id);
		const chatIds = [...new Set([...jids, ...contacts.map((contact) => contact.waId).filter(Boolean)])];

		const chats = this.conversationRepo
			.createQueryBuilder('v')
			.select(['v.id'])
			.where('v.account_id = :accountId', { accountId })
			.andWhere("v.provider_chat_id NOT LIKE '%@g.us'");
		if (contactIds.length) {
			chats.andWhere('(v.provider_chat_id IN (:...chatIds) OR v.contact_id IN (:...contactIds))', {
				chatIds,
				contactIds,
			});
		} else {
			chats.andWhere('v.provider_chat_id IN (:...chatIds)', { chatIds });
		}
		const conversationIds = (await chats.getMany()).map((row) => row.id);

		if (conversationIds.length) await this.conversationRepo.softDelete(conversationIds);
		if (contactIds.length) await this.contactRepo.softDelete(contactIds);
		for (const conversationId of conversationIds) {
			this.gateway.emitAccountEvent(accountId, 'conversation_deleted', { conversationId, deleted: true });
		}

		// out of the story audience lists too
		const accounts = this.repo.manager.getRepository(WhatsAppAccount);
		const account = await accounts.findOneByOrFail({ id: accountId });
		const settings = getWhatsAppStoryAudience(account);
		const keep = (list: string[]) => list.filter((id) => !jids.includes(id) && id.split('@')[0] !== digits);
		if (keep(settings.waIds).length !== settings.waIds.length || keep(settings.extraWaIds).length !== settings.extraWaIds.length) {
			const nextWaIds = keep(settings.waIds);
			account.providerCapabilities = mergeWhatsAppStoryAudience(account, {
				// "only" with nobody left would refuse to publish; fall back to all contacts
				mode: settings.mode === 'only' && !nextWaIds.length ? 'contacts' : settings.mode,
				waIds: nextWaIds,
				extraWaIds: keep(settings.extraWaIds),
			}) as any;
			await accounts.update(accountId, { providerCapabilities: account.providerCapabilities });
			this.access.invalidateAccount(accountId);
		}

		await this.audit.write({
			actorUserId: user.id,
			accountId,
			action: 'whatsapp.contact.forgotten',
			targetType: 'WhatsAppContact',
			targetId: jid,
			metadata: { contacts: contactIds.length, conversations: conversationIds.length },
		});
		return { waId: jid, removedContacts: contactIds.length, removedConversations: conversationIds.length };
	}

	async updateAudience(
		user: User,
		accountId: string,
		input: { mode: WhatsAppStoryAudienceMode; waIds?: string[]; extraWaIds?: string[] },
	) {
		await this.access.assertWholeAccountAccess(user, accountId, 'canUse');
		if (input.mode === 'only' && !statusAudienceJids(input.waIds || []).length) {
			throw new BadRequestException('Pick at least one person who can see your stories');
		}
		const accounts = this.repo.manager.getRepository(WhatsAppAccount);
		const account = await accounts.findOneByOrFail({ id: accountId });
		account.providerCapabilities = mergeWhatsAppStoryAudience(account, input) as any;
		await accounts.update(accountId, { providerCapabilities: account.providerCapabilities });
		this.access.invalidateAccount(accountId);
		const settings = getWhatsAppStoryAudience(account);
		await this.audit.write({
			actorUserId: user.id,
			accountId,
			action: 'whatsapp.status.audience_updated',
			targetType: 'WhatsAppAccount',
			targetId: accountId,
			metadata: { mode: settings.mode, count: settings.waIds.length },
		});
		return this.getAudience(user, accountId);
	}

	async publish(
		user: User,
		accountId: string,
		input: { type: string; content: string; caption?: string },
	) {
		const provider = await this.assertCanPublish(user, accountId);
		const account = await this.access.assertWholeAccountAccess(user, accountId, 'canUse');
		const settings = getWhatsAppStoryAudience(account);
		const audience = resolveStoryAudience(
			settings.mode === 'saved'
				? await this.savedAudience(accountId)
				: await this.publishAudience(accountId),
			settings,
		);
		if (audience.exact && !audience.waIds.length) {
			throw new BadRequestException('Pick at least one person who can see your stories');
		}
		const result = await provider.publishStatus(input.content, {
			type: input.type,
			caption: input.caption,
			audienceWaIds: audience.waIds,
			exactAudience: audience.exact,
			excludeAudienceWaIds: audience.excludeWaIds,
		});
		const publishedId = statusId(result);
		if (publishedId) {
			const contactNames = new Map<string, string>();
			await this.upsertProviderStatuses(
				accountId,
				[
					{
						...result,
						id: publishedId,
						type: input.type,
						caption: input.caption || (input.type === 'text' ? input.content : null),
						body: input.type === 'text' ? input.content : null,
						fromMe: true,
						isOwn: true,
						timestamp: Date.now() / 1000,
					},
				],
				contactNames,
			);
		}
		// WhatsApp may take a moment to surface the new status in StatusV3Store.
		try {
			await new Promise(resolve => setTimeout(resolve, 1200));
			await this.list(user, accountId, true);
		} catch {
			/* publish already succeeded; list refresh is best-effort */
		}
		this.gateway.emitAccountEvent(accountId, 'statuses_updated', {
			reason: 'published',
			providerStatusId: publishedId || null,
			type: input.type,
		});
		await this.audit.write({
			actorUserId: user.id,
			accountId,
			action: 'whatsapp.status.published',
			targetType: 'WhatsAppStatus',
			targetId: publishedId || null,
			metadata: { type: input.type },
		});
		const listed = await this.list(user, accountId, false);
		return { ok: true, providerStatusId: publishedId || null, providerResult: result, ...listed };
	}

	/**
	 * Publish someone else's (or your own) story onto this account's status, with
	 * optional new copy. Image/video keep the original media; only the caption
	 * changes. Text baked into a photo cannot be rewritten.
	 */
	async repost(
		user: User,
		accountId: string,
		statusIdValue: string,
		input: { text?: string } = {},
	) {
		const found = await this.findStatusRow(accountId, statusIdValue);
		if (!found) throw new NotFoundException('WhatsApp status not found');
		const row = found.row;
		const type = normalizeStatusType(row.type);
		const edited = String(input?.text ?? '').trim();
		if (type === 'text') {
			const content = edited || String(row.caption || '').trim();
			if (!content) {
				throw new BadRequestException('Write some text before posting this story');
			}
			return this.publish(user, accountId, { type: 'text', content });
		}
		const publishType = String(row.type || '').toLowerCase().includes('video')
			? 'video'
			: 'image';
		const media = await this.resolveStatusMedia(row, found.source, accountId);
		return this.publish(user, accountId, {
			type: publishType,
			content: media.absolutePath,
			caption: edited || undefined,
		});
	}

	async view(user: User, accountId: string, statusProviderId: string, senderWaId?: string) {
		const account = await this.access.assertWholeAccountAccess(user, accountId, 'canView');
		const privacy = getWhatsAppPrivacySettings(account);
		if (privacy.hideStatusViewReceipts) {
			return { ok: true, receiptSuppressed: true };
		}
		const provider = this.provider(accountId);
		if (!provider.capabilities.statusView) {
			throw new BadRequestException('Status viewing is not supported by this provider');
		}
		await provider.viewStatus(statusProviderId, senderWaId);
		return { ok: true };
	}

	/**
	 * One person, one key: LID receipts are folded onto the phone JID when the live
	 * session (or a saved contact) knows it, so a viewer who also reacts is counted once.
	 */
	private async canonicalStatusActor(
		accountId: string,
		jid: string,
		folds?: Map<string, string>,
	): Promise<string> {
		const key = statusActorKey(jid);
		if (!/@(hosted\.)?lid$/.test(key)) return key;
		const canonical = await this.lidStatusActorToPhone(accountId, jid, key);
		if (canonical !== key) folds?.set(key, canonical);
		return canonical;
	}

	private async lidStatusActorToPhone(accountId: string, jid: string, key: string) {
		const phones = new Map<string, string>();
		const contact = await this.contactRepo
			.findOne({ where: { accountId, waId: jid }, select: ['waId', 'phoneNumber'] })
			.catch(() => null);
		const saved = String(contact?.phoneNumber || '').replace(/\D/g, '');
		if (saved) phones.set(jid, saved);
		await this.resolveLidSenderPhones(
			accountId,
			this.providers.getProvider(accountId),
			[jid],
			phones,
			new Map(),
		).catch(() => undefined);
		const phone = phones.get(jid);
		return phone ? `${phone}@s.whatsapp.net` : key;
	}

	/**
	 * Rows stored under a LID before its phone was known would otherwise be counted as
	 * a second person by the totals query while the viewers list shows one. Moves them
	 * onto the phone key (earliest view, newest reaction win). Idempotent.
	 */
	private async foldStatusActorKeys(accountId: string, folds: Map<string, string>) {
		let changed = false;
		for (const [fromKey, toKey] of folds) {
			if (!fromKey || !toKey || fromKey === toKey) continue;
			const memo = `${accountId}|${fromKey}|${toKey}`;
			if (this.foldedStatusActors.has(memo)) continue;
			await this.repo.manager.query(
				`INSERT INTO whatsapp_status_viewers (account_id, status_message_id, viewer_key, viewed_at)
				SELECT account_id, status_message_id, $3, viewed_at FROM whatsapp_status_viewers
				WHERE account_id = $1 AND viewer_key = $2 AND deleted_at IS NULL
				ON CONFLICT (account_id, status_message_id, viewer_key) DO UPDATE SET
					viewed_at = LEAST(whatsapp_status_viewers.viewed_at, EXCLUDED.viewed_at),
					deleted_at = NULL,
					updated_at = now()`,
				[accountId, fromKey, toKey],
			);
			await this.repo.manager.query(
				`INSERT INTO whatsapp_status_reactions (account_id, status_message_id, actor_key, emoji, message_id, reacted_at)
				SELECT account_id, status_message_id, $3, emoji, message_id, reacted_at FROM whatsapp_status_reactions
				WHERE account_id = $1 AND actor_key = $2 AND deleted_at IS NULL
				ON CONFLICT (account_id, status_message_id, actor_key) DO UPDATE SET
					emoji = EXCLUDED.emoji,
					message_id = COALESCE(EXCLUDED.message_id, whatsapp_status_reactions.message_id),
					reacted_at = EXCLUDED.reacted_at,
					deleted_at = NULL,
					updated_at = now()
				WHERE whatsapp_status_reactions.deleted_at IS NOT NULL
					OR whatsapp_status_reactions.reacted_at IS NULL
					OR EXCLUDED.reacted_at >= whatsapp_status_reactions.reacted_at`,
				[accountId, fromKey, toKey],
			);
			const removed = await Promise.all([
				this.repo.manager.query(
					`UPDATE whatsapp_status_viewers SET deleted_at = now(), updated_at = now()
					WHERE account_id = $1 AND viewer_key = $2 AND deleted_at IS NULL
					RETURNING status_message_id`,
					[accountId, fromKey],
				),
				this.repo.manager.query(
					`UPDATE whatsapp_status_reactions SET deleted_at = now(), updated_at = now()
					WHERE account_id = $1 AND actor_key = $2 AND deleted_at IS NULL
					RETURNING status_message_id`,
					[accountId, fromKey],
				),
			]);
			if (this.foldedStatusActors.size > 5_000) this.foldedStatusActors.clear();
			this.foldedStatusActors.add(memo);
			if (removed.some(rows => affectedRowCount(rows) > 0)) changed = true;
		}
		return changed;
	}

	/** Persist contacts who opened one of our own stories (WhatsApp status read receipts). */
	async recordStatusViewers(
		accountId: string,
		statusMessageIdValue: string,
		receipts: NormalizedWhatsAppParticipantReceipt[],
	) {
		const statusMessageId = statusMessageKey(statusMessageIdValue);
		if (!statusMessageId || !isUuid(accountId)) return;
		const byViewer = new Map<string, Date>();
		const folds = new Map<string, string>();
		for (const receipt of receipts || []) {
			const viewedAt = receipt?.readAt || receipt?.playedAt || null;
			if (!(viewedAt instanceof Date) || Number.isNaN(viewedAt.getTime())) continue;
			const jid = String(receipt?.participantJid || '').trim();
			if (!statusActorKey(jid)) continue;
			const key = await this.canonicalStatusActor(accountId, jid, folds);
			const previous = byViewer.get(key);
			if (!previous || viewedAt < previous) byViewer.set(key, viewedAt);
		}
		if (!byViewer.size) return;
		const params: unknown[] = [];
		const values = [...byViewer.entries()].map(([key, viewedAt], index) => {
			params.push(accountId, statusMessageId, key, viewedAt);
			const base = index * 4;
			return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4})`;
		});
		await this.repo.manager.query(
			`INSERT INTO whatsapp_status_viewers (account_id, status_message_id, viewer_key, viewed_at)
			VALUES ${values.join(', ')}
			ON CONFLICT (account_id, status_message_id, viewer_key) DO UPDATE SET
				viewed_at = LEAST(whatsapp_status_viewers.viewed_at, EXCLUDED.viewed_at),
				deleted_at = NULL,
				updated_at = now()`,
			params,
		);
		await this.foldStatusActorKeys(accountId, folds).catch(error =>
			this.logger.warn(
				`Story viewer LID fold failed for ${accountId}: ${error instanceof Error ? error.message : String(error)}`,
			),
		);
		await this.emitStatusInteractionsUpdated(accountId, statusMessageId);
	}

	/**
	 * Upsert one person's reaction to a story. `actorKey = 'me'` is this account
	 * reacting to someone else's story; an older event never overwrites a newer one.
	 */
	async saveStatusReaction(
		accountId: string,
		statusMessageIdValue: string,
		actorKeyValue: string,
		emoji: string,
		messageId: string | null,
		reactedAt: Date | null,
	): Promise<StatusReactionRow | null> {
		const statusMessageId = statusMessageKey(statusMessageIdValue);
		const folds = new Map<string, string>();
		const actorKey = OWN_STATUS_ACTORS.includes(actorKeyValue)
			? actorKeyValue
			: await this.canonicalStatusActor(accountId, actorKeyValue, folds);
		const value = String(emoji || '').trim().slice(0, 32);
		if (!statusMessageId || !actorKey || !value || !isUuid(accountId)) return null;
		const at = reactedAt instanceof Date && !Number.isNaN(reactedAt.getTime()) ? reactedAt : new Date();
		await this.repo.manager.query(
			`INSERT INTO whatsapp_status_reactions (account_id, status_message_id, actor_key, emoji, message_id, reacted_at)
			VALUES ($1, $2, $3, $4, $5, $6)
			ON CONFLICT (account_id, status_message_id, actor_key) DO UPDATE SET
				emoji = EXCLUDED.emoji,
				message_id = COALESCE(EXCLUDED.message_id, whatsapp_status_reactions.message_id),
				reacted_at = EXCLUDED.reacted_at,
				deleted_at = NULL,
				updated_at = now()
			WHERE whatsapp_status_reactions.reacted_at IS NULL
				OR whatsapp_status_reactions.emoji = EXCLUDED.emoji
				OR EXCLUDED.reacted_at >= whatsapp_status_reactions.reacted_at`,
			[accountId, statusMessageId, actorKey, value, messageId, at],
		);
		await this.foldStatusActorKeys(accountId, folds).catch(() => undefined);
		const row = await this.findStatusReaction(accountId, statusMessageId, actorKey);
		await this.emitStatusInteractionsUpdated(
			accountId,
			statusMessageId,
			actorKey === 'me'
				? { myReaction: row?.emoji || null }
				: actorKey === STATUS_LIKE_ACTOR
					? { myLiked: Boolean(row) }
					: {},
		);
		return row;
	}

	/**
	 * A like or unlike, from a contact on our story or from us (web or phone) on theirs.
	 * Unlike only clears like rows: an emoji reply row carries the reply's message id.
	 */
	async recordStatusLike(
		accountId: string,
		statusMessageIdValue: string,
		actorJid: string | null,
		emoji: string,
		at: Date | null,
	) {
		const actor = actorJid ? String(actorJid).trim() : STATUS_LIKE_ACTOR;
		if (!actor) return;
		if (String(emoji || '').trim()) {
			await this.saveStatusReaction(accountId, statusMessageIdValue, actor, emoji, null, at);
			return;
		}
		const statusMessageId = statusMessageKey(statusMessageIdValue);
		if (!statusMessageId || !isUuid(accountId)) return;
		const actorKey =
			actor === STATUS_LIKE_ACTOR ? actor : await this.canonicalStatusActor(accountId, actor, new Map());
		await this.repo.manager.query(
			`UPDATE whatsapp_status_reactions SET deleted_at = now(), updated_at = now()
			WHERE account_id = $1 AND status_message_id = $2 AND actor_key = $3
				AND message_id IS NULL AND deleted_at IS NULL`,
			[accountId, statusMessageId, actorKey],
		);
		await this.emitStatusInteractionsUpdated(
			accountId,
			statusMessageId,
			actorKey === STATUS_LIKE_ACTOR ? { myLiked: false } : {},
		);
	}

	async getOwnStatusReaction(accountId: string, statusMessageIdValue: string) {
		return this.findStatusReaction(accountId, statusMessageKey(statusMessageIdValue), 'me');
	}

	private async findStatusReaction(
		accountId: string,
		statusMessageId: string,
		actorKey: string,
	): Promise<StatusReactionRow | null> {
		if (!statusMessageId || !isUuid(accountId)) return null;
		const rows = await this.repo.manager.query(
			`SELECT status_message_id, actor_key, emoji, message_id, reacted_at
			FROM whatsapp_status_reactions
			WHERE account_id = $1 AND status_message_id = $2 AND actor_key = $3 AND deleted_at IS NULL
			LIMIT 1`,
			[accountId, statusMessageId, actorKey],
		);
		const row = rows?.[0];
		if (!row) return null;
		return {
			statusMessageId: row.status_message_id,
			actorKey: row.actor_key,
			emoji: row.emoji,
			messageId: row.message_id || null,
			reactedAt: row.reacted_at ? new Date(row.reacted_at) : null,
		};
	}

	/** Viewer and reaction totals per story; a reaction implies a view. */
	private async statusInteractionCounts(accountId: string, keys: string[]) {
		const counts = new Map<string, { viewerCount: number; reactionCount: number }>();
		if (!keys.length || !isUuid(accountId)) return counts;
		const rows = await this.repo.manager.query(
			`SELECT status_message_id,
				COUNT(DISTINCT actor)::int AS viewer_count,
				COUNT(DISTINCT actor) FILTER (WHERE is_reaction)::int AS reaction_count
			FROM (
				SELECT status_message_id, viewer_key AS actor, false AS is_reaction
				FROM whatsapp_status_viewers
				WHERE account_id = $1 AND status_message_id = ANY($2::varchar[]) AND deleted_at IS NULL
				UNION ALL
				SELECT status_message_id, actor_key AS actor, true AS is_reaction
				FROM whatsapp_status_reactions
				WHERE account_id = $1 AND status_message_id = ANY($2::varchar[])
					AND actor_key NOT IN ('me', 'me:like') AND deleted_at IS NULL
			) interactions
			GROUP BY status_message_id`,
			[accountId, keys],
		);
		for (const row of rows || []) {
			counts.set(row.status_message_id, {
				viewerCount: Number(row.viewer_count) || 0,
				reactionCount: Number(row.reaction_count) || 0,
			});
		}
		return counts;
	}

	/**
	 * Account rooms reach every staff member with view access, so the live event
	 * carries totals only — never who viewed or reacted.
	 */
	private async emitStatusInteractionsUpdated(
		accountId: string,
		statusMessageId: string,
		extra: Record<string, unknown> = {},
	) {
		const counts = await this.statusInteractionCounts(accountId, [statusMessageId]).catch(
			() => new Map<string, { viewerCount: number; reactionCount: number }>(),
		);
		const total = counts.get(statusMessageId);
		this.gateway.emitAccountEvent(accountId, 'status_interactions_updated', {
			statusMessageId,
			viewerCount: total?.viewerCount || 0,
			reactionCount: total?.reactionCount || 0,
			...extra,
		});
	}

	/** Adds view totals to our own stories and our reaction to everyone else's. */
	private async withStatusInteractions<T extends { providerStatusId: string; isOwn: boolean }>(
		accountId: string,
		items: T[],
	): Promise<T[]> {
		const keys = [
			...new Set(items.map(item => statusMessageKey(item.providerStatusId)).filter(Boolean)),
		];
		if (!keys.length) return items;
		try {
			const [counts, mine] = await Promise.all([
				this.statusInteractionCounts(accountId, keys),
				this.repo.manager.query(
					`SELECT status_message_id, actor_key, emoji FROM whatsapp_status_reactions
					WHERE account_id = $1 AND status_message_id = ANY($2::varchar[])
						AND actor_key = ANY($3::varchar[]) AND deleted_at IS NULL`,
					[accountId, keys, OWN_STATUS_ACTORS],
				),
			]);
			const myReactions = new Map<string, string>();
			const myLikes = new Set<string>();
			for (const row of mine || []) {
				if (row.actor_key === STATUS_LIKE_ACTOR) myLikes.add(row.status_message_id);
				else myReactions.set(row.status_message_id, row.emoji);
			}
			return items.map(item => {
				const key = statusMessageKey(item.providerStatusId);
				if (item.isOwn) {
					const total = counts.get(key);
					return {
						...item,
						viewerCount: total?.viewerCount || 0,
						reactionCount: total?.reactionCount || 0,
					};
				}
				return { ...item, myReaction: myReactions.get(key) || null, myLiked: myLikes.has(key) };
			});
		} catch (error) {
			this.logger.warn(
				`Story interaction totals unavailable for ${accountId}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
			return items;
		}
	}

	/**
	 * Linked-device receipts only arrive while this session is online. WhatsApp still
	 * attaches the full viewer list on the status message (`userReceipt`) — copy those
	 * into our table before listing so the CRM matches the phone.
	 */
	private async backfillStatusViewersFromSession(
		accountId: string,
		row: Pick<StatusRow, 'providerStatusId' | 'senderWaId'>,
	) {
		const provider = this.providers.getProvider(accountId) as WhatsAppProvider | null;
		if (typeof provider?.getOwnStatusReceipts !== 'function') return;
		try {
			const receipts = await provider.getOwnStatusReceipts(
				row.providerStatusId,
				row.senderWaId,
			);
			if (!receipts?.length) return;
			await this.recordStatusViewers(accountId, row.providerStatusId, receipts);
		} catch (error) {
			this.logger.warn(
				`Story viewer backfill failed for ${accountId}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
	}

	/** Who opened one of our own stories, with any reaction they sent. Owner-only. */
	async listStatusViewers(user: User, accountId: string, statusIdValue: string) {
		await this.access.assertWholeAccountAccess(user, accountId, 'canView');
		const found = await this.findStatusRow(accountId, statusIdValue);
		if (!found) throw new NotFoundException('WhatsApp status not found');
		// Stories posted from the phone were stored as a contact's; they are ours all the same.
		if (!(await this.isOwnStatusRow(accountId, found.row))) {
			throw new ForbiddenException('Only the story owner can see who viewed it');
		}
		const statusMessageId = statusMessageKey(found.row.providerStatusId);
		// Receipts the session holds are a bonus, not worth a long spinner: wait a moment, and
		// let a slow session finish in the background (the socket refreshes the open list).
		await Promise.race([
			this.backfillStatusViewersFromSession(accountId, found.row),
			new Promise(resolve => setTimeout(resolve, 1_500)),
		]);
		const [viewerRows, reactionRows] = await Promise.all([
			this.repo.manager.query(
				`SELECT viewer_key, viewed_at FROM whatsapp_status_viewers
				WHERE account_id = $1 AND status_message_id = $2 AND deleted_at IS NULL
				ORDER BY viewed_at DESC NULLS LAST
				LIMIT ${STATUS_VIEWERS_LIMIT}`,
				[accountId, statusMessageId],
			),
			this.repo.manager.query(
				`SELECT actor_key, emoji, reacted_at FROM whatsapp_status_reactions
				WHERE account_id = $1 AND status_message_id = $2
					AND actor_key NOT IN ('me', 'me:like') AND deleted_at IS NULL
				LIMIT ${STATUS_VIEWERS_LIMIT}`,
				[accountId, statusMessageId],
			),
		]);
		type StoryReply = {
			messageId: string;
			conversationId: string;
			type: string;
			text: string | null;
			at: Date | null;
		};
		type Person = {
			viewedAt: Date | null;
			reaction: string | null;
			reactedAt: Date | null;
			replies: StoryReply[];
		};
		const people = new Map<string, Person>();
		const personFor = (key: string) => {
			const entry = people.get(key) || { viewedAt: null, reaction: null, reactedAt: null, replies: [] };
			people.set(key, entry);
			return entry;
		};
		for (const row of viewerRows || []) {
			personFor(row.viewer_key).viewedAt = row.viewed_at ? new Date(row.viewed_at) : null;
		}
		for (const row of reactionRows || []) {
			const entry = personFor(row.actor_key);
			entry.reaction = row.emoji || null;
			entry.reactedAt = row.reacted_at ? new Date(row.reacted_at) : null;
		}
		// Comments: replies quoting this story land in each person's chat; list them here too.
		// A reply that is a single emoji is already counted as that person's reaction.
		const replyRows = await this.repo.manager
			.query(
				`SELECT m.id, m.conversation_id, m.sender_wa_id, m.type, m.text, m.provider_timestamp,
					c.provider_chat_id
				FROM whatsapp_messages m
				JOIN whatsapp_conversations c ON c.id = m.conversation_id
				WHERE m.account_id = $1 AND m.quoted_provider_message_id = $2
					AND m.direction = 'inbound' AND m.deleted_at IS NULL
				ORDER BY m.provider_timestamp ASC
				LIMIT ${STATUS_VIEWERS_LIMIT}`,
				[accountId, statusMessageId],
			)
			.catch(error => {
				this.logger.warn(
					`Story replies unavailable for ${accountId}: ${error instanceof Error ? error.message : String(error)}`,
				);
				return [];
			});
		for (const row of replyRows || []) {
			const text = row.text == null ? null : String(row.text);
			if (text && isStatusReactionText(text)) continue;
			const key = statusActorKey(row.sender_wa_id || row.provider_chat_id);
			if (!key) continue;
			personFor(key).replies.push({
				messageId: row.id,
				conversationId: row.conversation_id,
				type: String(row.type || 'text'),
				text,
				at: row.provider_timestamp ? new Date(row.provider_timestamp) : null,
			});
		}

		const keys = [...people.keys()];
		const contactIds = [
			...new Set(keys.flatMap(key => [key, key.replace(/@s\.whatsapp\.net$/, '@c.us')])),
		];
		const contacts = contactIds.length
			? await this.contactRepo.find({
					where: { accountId, waId: In(contactIds) },
					select: ['waId', 'name', 'phoneNumber', 'avatarUrl'],
				})
			: [];
		const contactByKey = new Map<string, WhatsAppContact>();
		for (const contact of contacts) {
			const key = statusActorKey(contact.waId);
			const current = contactByKey.get(key);
			if (!current || (!current.name && contact.name)) contactByKey.set(key, contact);
		}
		const names = new Map<string, string>();
		const phones = new Map<string, string>();
		for (const key of keys) {
			const contact = contactByKey.get(key);
			if (contact?.name) names.set(key, contact.name);
			const digits = String(contact?.phoneNumber || '').replace(/\D/g, '');
			if (digits) phones.set(key, digits);
		}
		await this.resolveLidSenderPhones(
			accountId,
			this.providers.getProvider(accountId),
			keys.filter(key => /@(hosted\.)?lid$/.test(key)),
			phones,
			names,
		).catch(() => undefined);

		const merged = new Map<
			string,
			{
				id: string;
				name: string | null;
				phone: string | null;
				avatarUrl: string | null;
				viewedAt: Date | null;
				reaction: string | null;
				reactedAt: Date | null;
				replies: StoryReply[];
			}
		>();
		const earliest = (a: Date | null, b: Date | null) => (!a ? b : !b ? a : a <= b ? a : b);
		const folds = new Map<string, string>();
		for (const [key, entry] of people) {
			const phone = statusSenderPhone(key, phones);
			if (phone && /@(hosted\.)?lid$/.test(key)) folds.set(key, `${phone}@s.whatsapp.net`);
			const contact = contactByKey.get(key);
			const rawName = names.get(key) || null;
			const name =
				rawName && !isWeakWhatsAppContactName(rawName, key, phone) ? rawName : null;
			const identity = phone ? `phone:${phone}` : key;
			const current = merged.get(identity);
			if (!current) {
				merged.set(identity, {
					id: key,
					name,
					phone,
					avatarUrl: contact?.avatarUrl || null,
					viewedAt: entry.viewedAt,
					reaction: entry.reaction,
					reactedAt: entry.reactedAt,
					replies: [...entry.replies],
				});
				continue;
			}
			current.name = current.name || name;
			current.avatarUrl = current.avatarUrl || contact?.avatarUrl || null;
			current.viewedAt = earliest(current.viewedAt, entry.viewedAt);
			current.replies.push(...entry.replies);
			if (
				entry.reaction &&
				(!current.reactedAt || (entry.reactedAt && entry.reactedAt > current.reactedAt))
			) {
				current.reaction = entry.reaction;
				current.reactedAt = entry.reactedAt;
			}
		}
		const activity = (item: { viewedAt: Date | null; reactedAt: Date | null; replies: StoryReply[] }) =>
			Math.max(
				item.viewedAt?.getTime() || 0,
				item.reactedAt?.getTime() || 0,
				...item.replies.map(reply => reply.at?.getTime() || 0),
			);
		for (const item of merged.values()) {
			item.replies.sort((a, b) => (a.at?.getTime() || 0) - (b.at?.getTime() || 0));
		}
		const viewers = [...merged.values()].sort((a, b) => activity(b) - activity(a));
		// Self-heal legacy LID rows so the story ring total matches this list.
		if (folds.size) {
			const changed = await this.foldStatusActorKeys(accountId, folds).catch(() => false);
			if (changed) await this.emitStatusInteractionsUpdated(accountId, statusMessageId);
		}
		return {
			statusId: found.row.id,
			providerStatusId: found.row.providerStatusId,
			viewerCount: viewers.length,
			reactionCount: viewers.filter(item => item.reaction).length,
			replyCount: viewers.reduce((sum, item) => sum + item.replies.length, 0),
			viewers,
		};
	}

	/**
	 * Validates a reply/reaction to someone else's live story and returns where it
	 * goes. LID posters are answered in their phone chat when the number is known.
	 */
	async resolveStatusInteractionTarget(user: User, accountId: string, statusIdValue: string) {
		await this.access.assertWholeAccountAccess(user, accountId, 'canUse');
		const found = await this.findStatusRow(accountId, statusIdValue);
		if (!found) throw new NotFoundException('WhatsApp status not found');
		const row = found.row;
		if (await this.isOwnStatusRow(accountId, row)) {
			throw new BadRequestException('You cannot reply or react to your own story');
		}
		const expiresAt = row.expiresAt ? new Date(row.expiresAt).getTime() : null;
		if (found.source === 'history' || (expiresAt !== null && expiresAt <= Date.now())) {
			throw new BadRequestException('This story has expired');
		}
		const senderWaId = String(row.senderWaId || '').trim();
		if (!senderWaId) throw new BadRequestException('The story sender is unknown');
		const statusMessageId = statusMessageKey(row.providerStatusId);
		if (!statusMessageId) throw new BadRequestException('The story id is unknown');

		const contact = await this.contactRepo.findOne({
			where: { accountId, waId: senderWaId },
			select: ['waId', 'name', 'phoneNumber'],
		});
		const phones = new Map<string, string>();
		const names = new Map<string, string>();
		const savedDigits = String(contact?.phoneNumber || '').replace(/\D/g, '');
		if (savedDigits) phones.set(senderWaId, savedDigits);
		if (contact?.name) names.set(senderWaId, contact.name);
		let chatJid = senderWaId;
		if (/@(hosted\.)?lid$/i.test(senderWaId)) {
			await this.resolveLidSenderPhones(
				accountId,
				this.providers.getProvider(accountId),
				[senderWaId],
				phones,
				names,
			).catch(() => undefined);
			const phone = phones.get(senderWaId);
			if (phone) chatJid = `${phone}@c.us`;
		}
		const name = names.get(senderWaId) || null;
		const statusQuote: WhatsAppStatusQuote = {
			statusMessageId,
			providerStatusId: row.providerStatusId,
			ownerJid: senderWaId,
			type: normalizeStatusType(row.type),
			caption: row.caption,
		};
		return {
			statusId: row.id,
			ownerJid: chatJid,
			title: name && !isWeakWhatsAppContactName(name, senderWaId, null) ? name : null,
			statusQuote,
		};
	}
	private async findStatusRow(
		accountId: string,
		statusIdValue: string,
		options?: { historyOnly?: boolean },
	): Promise<{ row: StatusRow; source: StatusRowSource } | null> {
		const id = String(statusIdValue || '').trim();
		if (!id) return null;
		if (!isUuid(accountId)) return null;

		const lookupHistory = async () => {
			if (isUuid(id)) {
				const byPk = await this.historyRepo.findOne({ where: { id, accountId } });
				if (byPk) return { row: byPk, source: 'history' as const };
			}
			const byProvider = await this.historyRepo.findOne({
				where: { providerStatusId: id, accountId },
			});
			if (byProvider) return { row: byProvider, source: 'history' as const };
			return null;
		};

		const lookupActive = async () => {
			if (isUuid(id)) {
				const byPk = await this.repo.findOne({ where: { id, accountId } });
				if (byPk) return { row: byPk, source: 'active' as const };
			}
			const byProvider = await this.repo.findOne({
				where: { providerStatusId: id, accountId },
			});
			if (byProvider) return { row: byProvider, source: 'active' as const };
			return null;
		};

		if (options?.historyOnly) return lookupHistory();
		const active = await lookupActive();
		if (active) return active;
		return lookupHistory();
	}

	async resolveContent(
		user: User,
		accountId: string,
		statusIdValue: string,
		options?: { history?: boolean },
	) {
		await this.access.assertWholeAccountAccess(user, accountId, 'canView');
		const found = await this.findStatusRow(accountId, statusIdValue, {
			historyOnly: options?.history,
		});
		if (!found) throw new NotFoundException('WhatsApp status not found');
		return this.resolveStatusMedia(found.row, found.source, accountId);
	}

	/**
	 * Bytes behind a signed story URL. The token was issued by `resolveContent` for a
	 * user who could view this story, and is bound to this exact story.
	 */
	async resolveSignedContent(accountId: string, statusIdValue: string, history: boolean) {
		if (!isUuid(accountId)) throw new NotFoundException('WhatsApp status not found');
		const found = await this.findStatusRow(accountId, statusIdValue, { historyOnly: history });
		if (!found) throw new NotFoundException('WhatsApp status not found');
		return this.resolveStatusMedia(found.row, found.source, accountId, {
			allowPhoneRequest: false,
		});
	}

	private async resolveStatusMedia(
		status: StatusRow,
		source: StatusRowSource,
		accountId: string,
		options?: { allowSyncRetry?: boolean; allowPhoneRequest?: boolean },
	) {
		if (normalizeStatusType(status.type) === 'text') {
			throw new BadRequestException('Text status does not have media content');
		}
		const allowSyncRetry = options?.allowSyncRetry !== false;
		const allowPhoneRequest = options?.allowPhoneRequest !== false;
		const root = path.resolve(
			process.env.WHATSAPP_MEDIA_ROOT ||
				path.join(process.cwd(), 'storage', 'whatsapp-media'),
		);
		const folder = path.join(root, 'statuses', accountId);
		await fs.mkdir(folder, { recursive: true });
		if (status.mediaPath) {
			const cached = path.resolve(process.cwd(), status.mediaPath);
			const allowedRoots = [
				folder,
				path.join(process.cwd(), 'uploads', 'whatsapp-media', 'statuses', accountId),
				path.join(process.cwd(), 'storage', 'whatsapp-media', 'statuses', accountId),
			].map(value => path.resolve(value));
			const underAllowedRoot = allowedRoots.some(
				rootPath =>
					cached === rootPath || cached.startsWith(`${rootPath}${path.sep}`),
			);
			if (underAllowedRoot) {
				try {
					const cachedBuffer = await fs.readFile(cached);
					const detectedMime =
						this.detectMediaMime(cachedBuffer) || this.statusMimeType(status.type);
					if (!isIncompleteStatusMedia(cachedBuffer, detectedMime, status.type)) {
						return {
							absolutePath: cached,
							mimeType: detectedMime,
							fileName: path.basename(cached),
						};
					}
					await fs.unlink(cached).catch(() => undefined);
					status.mediaPath = null;
					if (source === 'history') {
						await this.historyRepo.save(status as WhatsAppStatusHistory);
					} else {
						await this.repo.save(status as WhatsAppStatus);
					}
				} catch {
					// Download again when a stale DB path points to a removed file.
				}
			}
		}
		let data: any = null;
		if (source === 'history') {
			// Last chance: still in the live Baileys cache (rare for archived rows).
			try {
				const liveProvider = this.provider(accountId);
				if (
					!liveProvider.capabilities.mediaDownload ||
					typeof liveProvider.downloadStatus !== 'function'
				) {
					throw new Error('unsupported');
				}
				data = await liveProvider.downloadStatus(
					status.providerStatusId,
					status.senderWaId,
					{ allowPhoneRequest },
				);
				const liveBuffer = decodeProviderMedia(data);
				const liveMime =
					this.detectMediaMime(liveBuffer) || this.statusMimeType(status.type);
				if (
					!liveBuffer.length ||
					isIncompleteStatusMedia(liveBuffer, liveMime, status.type)
				) {
					throw new Error('empty');
				}
			} catch (error) {
				if (error instanceof BadRequestException) throw error;
				throw new BadRequestException(
					'Archived story media is no longer available. It was not saved before expiry.',
				);
			}
		} else {
			let provider;
			try {
				provider = this.provider(accountId);
			} catch (error) {
				if (error instanceof BadRequestException) throw error;
				throw new BadRequestException(
					'WhatsApp account is not connected. Link the account, then open this story again.',
				);
			}
			if (!provider.capabilities.mediaDownload) {
				throw new BadRequestException('Status media download is not supported');
			}
			let lastDownloadError: any = null;
			try {
				data =
					typeof provider.downloadStatus === 'function'
						? await provider.downloadStatus(status.providerStatusId, status.senderWaId, {
								allowPhoneRequest,
							})
						: await provider.downloadMedia(status.providerStatusId);
			} catch (error: any) {
				lastDownloadError = error;
				const detail = String(error?.message || error || '');
				const recoverable =
					allowSyncRetry &&
					(/session cache/i.test(detail) ||
						/not found in whatsapp store/i.test(detail) ||
						/unavailable from whatsapp/i.test(detail));
				if (recoverable) {
					try {
						await this.syncFromProvider(accountId);
						data =
							typeof provider.downloadStatus === 'function'
								? await provider.downloadStatus(
										status.providerStatusId,
										status.senderWaId,
										{ allowPhoneRequest },
									)
								: await provider.downloadMedia(status.providerStatusId);
						lastDownloadError = null;
					} catch (retryError: any) {
						lastDownloadError = retryError;
					}
				}
				if (lastDownloadError) {
					const retryDetail = String(lastDownloadError?.message || lastDownloadError || '');
					if (/session cache/i.test(retryDetail)) {
						throw new BadRequestException(
							'This story is no longer in the live WhatsApp session and was not saved to disk when it arrived. Open a newly posted story, or wait for the next status from this contact.',
						);
					}
					throw new BadRequestException(
						retryDetail && retryDetail !== 'Object'
							? retryDetail
							: 'Status media is unavailable from WhatsApp. Refresh stories and try again.',
					);
				}
			}
		}
		let buffer: Buffer;
		try {
			buffer = decodeProviderMedia(data);
		} catch {
			throw new BadRequestException(
				'Status media is unavailable from WhatsApp. Refresh stories and try again.',
			);
		}
		if (!buffer.length) {
			throw new BadRequestException(
				'Status media is unavailable from WhatsApp. Refresh stories and try again.',
			);
		}
		const mimeFromData =
			typeof data?.data === 'string'
				? data.data.match(/^data:([^;]+);base64,/)?.[1]
				: typeof data === 'string'
					? data.match(/^data:([^;]+);base64,/)?.[1]
					: undefined;
		const detectedMime =
			this.detectMediaMime(buffer) || mimeFromData || this.statusMimeType(status.type);
		if (isIncompleteStatusMedia(buffer, detectedMime, status.type)) {
			throw new BadRequestException(
				'Full status media is unavailable from WhatsApp (got thumbnail only). Refresh stories and try again.',
			);
		}
		if (detectedMime.startsWith('video/') && !String(status.type).toLowerCase().includes('video')) {
			status.type = 'video';
		} else if (
			detectedMime.startsWith('image/') &&
			!['image', 'sticker', 'gif'].some(value =>
				String(status.type).toLowerCase().includes(value),
			)
		) {
			status.type = detectedMime.includes('gif') ? 'gif' : 'image';
		}
		const mimeType = detectedMime;
		const extension = mimeType.includes('video')
			? '.mp4'
			: mimeType.includes('webp')
				? '.webp'
				: mimeType.includes('png')
					? '.png'
					: mimeType.includes('gif')
						? '.gif'
						: '.jpg';
		const absolutePath = path.join(folder, `${status.id}${extension}`);
		await fs.writeFile(absolutePath, buffer);
		status.mediaPath = path.relative(process.cwd(), absolutePath).replace(/\\/g, '/');
		if (source === 'history') {
			await this.historyRepo.save(status as WhatsAppStatusHistory);
		} else {
			const active = status as WhatsAppStatus;
			await this.repo.save(active);
			await this.archiveStatusRow(active);
		}
		return { absolutePath, mimeType, fileName: path.basename(absolutePath) };
	}
	private detectMediaMime(buffer: Buffer): string | null {
		if (!buffer?.length || buffer.length < 12) return null;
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
		if (buffer.toString('ascii', 4, 8) === 'ftyp') {
			return 'video/mp4';
		}
		return null;
	}
	private statusMimeType(type: string) {
		const value = String(type || '').toLowerCase();
		if (value.includes('video')) return 'video/mp4';
		if (value.includes('gif')) return 'image/gif';
		if (value.includes('webp') || value.includes('sticker')) return 'image/webp';
		return 'image/jpeg';
	}
}
