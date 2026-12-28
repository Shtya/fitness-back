import { Injectable, BadRequestException, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Not, Repository } from 'typeorm';
import { FitnessLead } from '../../fitness-leads/entities/fitness-leads.entity';
import {
	MetaWaMessageDirection,
	MetaWaMessageStatus,
	MetaWhatsAppConversation,
	MetaWhatsAppMessage,
} from '../entities/meta-whatsapp.entity';
import { isWithinCustomerCareWindow, bestMessageTimestamp, normalizeWaId, CUSTOMER_CARE_WINDOW_MS } from './meta-whatsapp-crypto.service';
import { MetaWhatsAppConfigService } from './meta-whatsapp-config.service';
import { MetaWhatsAppLabelsService } from './meta-whatsapp-labels.service';

@Injectable()
export class MetaWhatsAppConversationsService {
	constructor(
		@InjectRepository(MetaWhatsAppConversation)
		private readonly conversationRepo: Repository<MetaWhatsAppConversation>,
		@InjectRepository(MetaWhatsAppMessage)
		private readonly messageRepo: Repository<MetaWhatsAppMessage>,
		@InjectRepository(FitnessLead)
		private readonly leadRepo: Repository<FitnessLead>,
		private readonly configService: MetaWhatsAppConfigService,
		private readonly labels: MetaWhatsAppLabelsService,
	) {}

	private async ownerConfigId(userId: string) {
		const cfg = await this.configService.getOrCreate(userId);
		return cfg.id;
	}

	async list(userId: string, q?: string, limit = 50, filter?: string, labelId?: string) {
		const configId = await this.ownerConfigId(userId);
		const normalizedFilter = String(filter || 'all').trim().toLowerCase();
		const maxLimit =
			labelId ||
			normalizedFilter === 'replied' ||
			normalizedFilter === 'window24h' ||
			normalizedFilter === 'unreplied'
				? 5000
				: 500;
		const qb = this.conversationRepo
			.createQueryBuilder('c')
			.where('c.config_id = :configId', { configId })
			.orderBy('c.last_message_at', 'DESC', 'NULLS LAST')
			.take(Math.min(Math.max(Number(limit) || 50, 1), maxLimit));

		if (q?.trim()) {
			const term = `%${q.trim().toLowerCase()}%`;
			qb.andWhere(
				`(LOWER(COALESCE(c.display_name, '')) LIKE :term OR LOWER(COALESCE(c.business_name, '')) LIKE :term OR c.wa_id LIKE :digits)`,
				{ term, digits: `%${q.replace(/\D/g, '')}%` },
			);
		}

		if (labelId) {
			qb.andWhere(`EXISTS (SELECT 1 FROM meta_whatsapp_conversation_labels cl WHERE cl.conversation_id = c.id AND cl.label_id = :labelId)`, { labelId });
		}

		if (normalizedFilter === 'unread') {
			qb.andWhere('c.unread_count > 0');
		} else if (normalizedFilter === 'leads') {
			qb.andWhere('c.lead_id IS NOT NULL');
		} else if (normalizedFilter === 'fav') {
			qb.andWhere('c.is_favorite = true');
		} else if (normalizedFilter === 'window24h') {
			qb.andWhere('c.last_inbound_at IS NOT NULL').andWhere(
				`c.last_inbound_at > NOW() - INTERVAL '24 hours'`,
			);
		} else if (normalizedFilter === 'unreplied') {
			// Customer’s last message is waiting — we haven’t sent anything after it.
			this.applyUnrepliedFilter(qb);
		} else if (normalizedFilter === 'replied') {
			qb.andWhere(
				`EXISTS (
					SELECT 1
					FROM meta_whatsapp_messages t
					INNER JOIN meta_whatsapp_messages r
						ON r.conversation_id = t.conversation_id
						AND r.direction = :inbound
						AND r.created_at > t.created_at
					WHERE t.conversation_id = c.id
						AND t.direction = :outbound
						AND LOWER(t.message_type) = :templateType
				)`,
			).setParameters({
				inbound: MetaWaMessageDirection.INBOUND,
				outbound: MetaWaMessageDirection.OUTBOUND,
				templateType: 'template',
			});
		}

		const rows = await qb.getMany();
		const ids = rows.map(c => c.id);
		const [repliedIds, labelIds, lastSent] = await Promise.all([
			normalizedFilter === 'replied' ? new Set(ids) : this.findRepliedToTemplateIds(ids),
			this.labels.idsByConversation(ids),
			this.lastSentStatuses(ids),
		]);
		return rows.map(c => ({
			...this.serializeConversation(c, { repliedToTemplate: repliedIds.has(c.id) }),
			labelIds: labelIds.get(c.id) || [],
			lastMessageStatus: lastSent.get(c.id) || null,
		}));
	}

	/** Where our message got to, for the chats whose last message is ours. */
	private async lastSentStatuses(conversationIds: string[]) {
		if (!conversationIds.length) return new Map<string, string>();
		const rows: Array<{ id: string; status: string }> = await this.messageRepo.query(
			`SELECT c.id, m.status
			 FROM unnest($1::uuid[]) AS c(id)
			 CROSS JOIN LATERAL (
				SELECT direction, status FROM meta_whatsapp_messages
				WHERE conversation_id = c.id
				ORDER BY created_at DESC
				LIMIT 1
			 ) m
			 WHERE m.direction = $2`,
			[conversationIds, MetaWaMessageDirection.OUTBOUND],
		);
		return new Map(rows.map(row => [row.id, row.status]));
	}

	async filterCounts(userId: string) {
		const configId = await this.ownerConfigId(userId);
		const base = () =>
			this.conversationRepo
				.createQueryBuilder('c')
				.where('c.config_id = :configId', { configId });

		const unrepliedQb = base();
		this.applyUnrepliedFilter(unrepliedQb);

		const repliedQb = base()
			.andWhere(
				`EXISTS (
					SELECT 1
					FROM meta_whatsapp_messages t
					INNER JOIN meta_whatsapp_messages r
						ON r.conversation_id = t.conversation_id
						AND r.direction = :inbound
						AND r.created_at > t.created_at
					WHERE t.conversation_id = c.id
						AND t.direction = :outbound
						AND LOWER(t.message_type) = :templateType
				)`,
			)
			.setParameters({
				inbound: MetaWaMessageDirection.INBOUND,
				outbound: MetaWaMessageDirection.OUTBOUND,
				templateType: 'template',
			});

		const [
			all,
			unread,
			unreadMessagesRow,
			leads,
			fav,
			replied,
			window24h,
			unreplied,
			labels,
		] = await Promise.all([
			base().getCount(),
			base().andWhere('c.unread_count > 0').getCount(),
			base()
				.select('COALESCE(SUM(c.unread_count), 0)', 'unreadMessages')
				.getRawOne(),
			base().andWhere('c.lead_id IS NOT NULL').getCount(),
			base().andWhere('c.is_favorite = true').getCount(),
			repliedQb.getCount(),
			base()
				.andWhere('c.last_inbound_at IS NOT NULL')
				.andWhere(`c.last_inbound_at > NOW() - INTERVAL '24 hours'`)
				.getCount(),
			unrepliedQb.getCount(),
			this.labels.listForConfig(configId),
		]);

		return {
			all: Number(all) || 0,
			unread: Number(unread) || 0,
			unreadMessages: Number(unreadMessagesRow?.unreadMessages) || 0,
			leads: Number(leads) || 0,
			fav: Number(fav) || 0,
			replied: Number(replied) || 0,
			window24h: Number(window24h) || 0,
			unreplied: Number(unreplied) || 0,
			labels,
		};
	}

	/** Last activity is inbound — business has not replied yet. */
	private applyUnrepliedFilter(qb: any) {
		qb.andWhere('c.last_inbound_at IS NOT NULL')
			.andWhere('c.last_message_at IS NOT NULL')
			.andWhere('c.last_inbound_at >= c.last_message_at')
			.andWhere(
				`EXISTS (
					SELECT 1
					FROM meta_whatsapp_messages m
					WHERE m.conversation_id = c.id
						AND m.direction = :unrepliedInbound
						AND m.created_at = (
							SELECT MAX(m2.created_at)
							FROM meta_whatsapp_messages m2
							WHERE m2.conversation_id = c.id
						)
				)`,
			)
			.setParameter('unrepliedInbound', MetaWaMessageDirection.INBOUND);
		return qb;
	}

	async findRepliedToTemplateIds(conversationIds: string[]) {
		const ids = [...new Set(conversationIds.filter(Boolean))];
		if (!ids.length) return new Set<string>();

		const rows = await this.messageRepo
			.createQueryBuilder('t')
			.select('DISTINCT t.conversation_id', 'conversationId')
			.innerJoin(
				MetaWhatsAppMessage,
				'r',
				`r.conversation_id = t.conversation_id
					AND r.direction = :inbound
					AND r.created_at > t.created_at`,
			)
			.where('t.conversation_id IN (:...ids)', { ids })
			.andWhere('t.direction = :outbound')
			.andWhere('LOWER(t.message_type) = :templateType')
			.setParameters({
				inbound: MetaWaMessageDirection.INBOUND,
				outbound: MetaWaMessageDirection.OUTBOUND,
				templateType: 'template',
			})
			.getRawMany<{ conversationId: string }>();

		return new Set(rows.map(row => row.conversationId).filter(Boolean));
	}

	async findEntity(conversationId: string, configId?: string) {
		const c = await this.conversationRepo.findOne({ where: { id: conversationId } });
		if (!c) throw new NotFoundException('Conversation not found');
		if (configId && c.configId !== configId) {
			throw new NotFoundException('Conversation not found');
		}
		return c;
	}

	async get(userId: string, conversationId: string) {
		const configId = await this.ownerConfigId(userId);
		const conversation = await this.findEntity(conversationId, configId);
		await this.syncLastInboundAt(conversation);
		const labelIds = await this.labels.idsByConversation([conversation.id]);
		return { ...(await this.toConversationDto(conversation)), labelIds: labelIds.get(conversation.id) || [] };
	}

	async syncLastInboundAtById(conversationId: string) {
		const conversation = await this.conversationRepo.findOne({ where: { id: conversationId } });
		if (!conversation) return null;
		return this.syncLastInboundAt(conversation);
	}

	/**
	 * Keep customer-care window in sync with stored inbound messages.
	 * Repairs cases where webhooks saved the message but lastInboundAt stayed null/stale.
	 */
	async syncLastInboundAt(conversation: MetaWhatsAppConversation) {
		const lastInbound = await this.messageRepo.findOne({
			where: {
				conversationId: conversation.id,
				direction: MetaWaMessageDirection.INBOUND,
			},
			order: { createdAt: 'DESC' },
		});
		if (!lastInbound) return conversation;

		const next = bestMessageTimestamp(lastInbound.createdAt, lastInbound.providerTimestamp);
		if (!next) return conversation;

		const current = bestMessageTimestamp(conversation.lastInboundAt);
		if (next <= current) {
			// Still refresh DTO window if stored lastInboundAt is broken/old vs messages.
			if (!isWithinCustomerCareWindow(conversation.lastInboundAt) && isWithinCustomerCareWindow(new Date(next))) {
				conversation.lastInboundAt = new Date(next);
				return this.conversationRepo.save(conversation);
			}
			return conversation;
		}

		conversation.lastInboundAt = new Date(next);
		return this.conversationRepo.save(conversation);
	}

	async messages(userId: string, conversationId: string, limit = 100, before?: string) {
		const configId = await this.ownerConfigId(userId);
		const conversation = await this.findEntity(conversationId, configId);
		await this.syncLastInboundAt(conversation);

		const qb = this.messageRepo
			.createQueryBuilder('m')
			.where('m.conversation_id = :conversationId', { conversationId })
			.orderBy('m.created_at', 'DESC')
			.take(Math.min(Math.max(limit, 1), 200));
		if (before) {
			qb.andWhere('m.created_at < :before', { before: new Date(before) });
		}
		const rows = await qb.getMany();
		const messages = rows.reverse().map(m => this.serializeMessage(m));
		const care = await this.resolveCustomerCareWindow(conversationId, conversation);
		return {
			messages,
			...care,
		};
	}

	/**
	 * Source of truth for the compose bar: latest inbound message time (createdAt).
	 * Window is open for 24h from that timestamp.
	 */
	async resolveCustomerCareWindow(
		conversationId: string,
		conversation?: MetaWhatsAppConversation | null,
	) {
		const lastInbound = await this.messageRepo.findOne({
			where: {
				conversationId,
				direction: MetaWaMessageDirection.INBOUND,
			},
			order: { createdAt: 'DESC' },
		});

		const lastInboundAtMs = lastInbound
			? bestMessageTimestamp(lastInbound.createdAt, lastInbound.providerTimestamp)
			: bestMessageTimestamp(conversation?.lastInboundAt);

		const lastInboundAt = lastInboundAtMs ? new Date(lastInboundAtMs) : null;
		const withinWindow = isWithinCustomerCareWindow(lastInboundAt);
		const remainingMs = withinWindow && lastInboundAtMs
			? Math.max(0, CUSTOMER_CARE_WINDOW_MS - (Date.now() - lastInboundAtMs))
			: 0;

		return {
			lastInboundAt,
			withinCustomerCareWindow: withinWindow,
			canSendFreeform: withinWindow,
			requiresTemplate: !withinWindow,
			customerCareRemainingMs: remainingMs,
		};
	}

	async markRead(userId: string, conversationId: string) {
		const c = await this.findEntity(conversationId, await this.ownerConfigId(userId));
		c.unreadCount = 0;
		await this.conversationRepo.save(c);
		await this.syncLastInboundAt(c);
		return this.toConversationDto(c);
	}

	/** The customer's last message, or null while it still waits for our answer. */
	async answeredInboundWamid(userId: string, conversationId: string) {
		await this.findEntity(conversationId, await this.ownerConfigId(userId));
		const newest = await this.messageRepo.findOne({
			where: { conversationId, status: Not(MetaWaMessageStatus.FAILED) },
			order: { createdAt: 'DESC' },
		});
		if (newest?.direction !== MetaWaMessageDirection.OUTBOUND) return null;
		return this.lastInboundWamid(conversationId);
	}

	async lastInboundWamid(conversationId: string) {
		const last = await this.messageRepo.findOne({
			where: { conversationId, direction: MetaWaMessageDirection.INBOUND },
			order: { createdAt: 'DESC' },
		});
		return last?.wamid || null;
	}

	/** Puts the chat back in "unread" as a reminder. Only this inbox changes: Meta has no way to undo a read receipt. */
	async markUnread(userId: string, conversationId: string) {
		const c = await this.findEntity(conversationId, await this.ownerConfigId(userId));
		c.unreadCount = Math.max(1, c.unreadCount || 0);
		await this.conversationRepo.update({ id: c.id }, { unreadCount: c.unreadCount });
		return this.toConversationDto(c);
	}

	async setFavorite(userId: string, conversationId: string, isFavorite: boolean) {
		const c = await this.findEntity(conversationId, await this.ownerConfigId(userId));
		c.isFavorite = Boolean(isFavorite);
		await this.conversationRepo.save(c);
		return this.toConversationDto(c);
	}

	async openByPhone(userId: string, phone: string, displayName?: string) {
		const waId = normalizeWaId(phone);
		if (!waId) {
			throw new BadRequestException(
				'Invalid phone number. Use country code, e.g. 2010xxxxxxx or +20 10 xxxx xxxx',
			);
		}
		const configId = await this.ownerConfigId(userId);
		const lead = await this.leadRepo
			.createQueryBuilder('l')
			.where(`regexp_replace(COALESCE(l.phone, ''), '\\D', '', 'g') = :waId`, { waId })
			.getOne()
			.catch(() => null);
		const conversation = await this.findOrCreateByWaId({
			configId,
			waId,
			leadId: lead?.id || null,
			displayName: displayName || lead?.businessName || waId,
			businessName: lead?.businessName || null,
		});
		const messageCount = await this.messageRepo.count({
			where: { conversationId: conversation.id },
		});
		return {
			...(await this.toConversationDto(conversation)),
			messageCount,
			syncedFromDb: true,
			metaHistoryNote:
				'Meta Cloud API does not expose historical WhatsApp chats from before the webhook was connected. Showing messages stored in this system only.',
		};
	}

	serializeMessage(m: MetaWhatsAppMessage) {
		let mediaId = m.mediaId;
		let mediaMimeType = m.mediaMimeType;
		const raw = m.rawPayload;
		if (!mediaId && raw && typeof raw === 'object') {
			const bucket =
				raw.sticker ||
				raw.image ||
				raw.video ||
				raw.audio ||
				raw.document ||
				null;
			if (bucket?.id) {
				mediaId = String(bucket.id);
				mediaMimeType = bucket.mime_type || mediaMimeType;
			}
		}
		const hasMedia = Boolean(mediaId || m.mediaUrl);
		return {
			id: m.id,
			conversationId: m.conversationId,
			direction: m.direction,
			messageType: m.messageType,
			body: m.body,
			templateName: m.templateName,
			templateLanguage: m.templateLanguage,
			templateComponents: m.templateComponents,
			wamid: m.wamid,
			status: m.status,
			errorCode: m.errorCode,
			errorMessage: m.errorMessage,
			mediaId: mediaId || null,
			mediaMimeType: mediaMimeType || null,
			mediaFileName: m.mediaFileName,
			mediaUrl: hasMedia ? `/meta-whatsapp/messages/${m.id}/media` : null,
			hasMedia,
			sentBy: m.sentBy,
			leadId: m.leadId,
			providerTimestamp: m.providerTimestamp,
			createdAt: m.createdAt,
			updatedAt: m.updatedAt,
		};
	}

	async openForLead(userId: string, leadId: string) {
		const lead = await this.leadRepo.findOne({ where: { id: leadId } });
		if (!lead) throw new NotFoundException('Lead not found');
		const waId = normalizeWaId(lead.phone);
		if (!waId) throw new NotFoundException('Lead has no valid WhatsApp phone number');

		return this.toConversationDto(
			await this.findOrCreateByWaId({
				configId: await this.ownerConfigId(userId),
				waId,
				leadId: lead.id,
				displayName: lead.businessName || waId,
				businessName: lead.businessName || null,
			}),
		);
	}

	async findOrCreateByWaId(input: {
		configId: string;
		waId: string;
		leadId?: string | null;
		displayName?: string | null;
		businessName?: string | null;
	}) {
		const waId = normalizeWaId(input.waId);
		if (!waId) throw new NotFoundException('Invalid WhatsApp id');
		if (!input.configId) throw new BadRequestException('WhatsApp config is required');
		let conversation = await this.conversationRepo.findOne({
			where: { configId: input.configId, waId },
		});

		// Migrate legacy rows stored as local EG 01… into E.164 201…
		if (!conversation && waId.startsWith('20') && waId.length >= 11) {
			const local = `0${waId.slice(2)}`;
			const legacy = await this.conversationRepo.findOne({
				where: { configId: input.configId, waId: local },
			});
			if (legacy) {
				legacy.waId = waId;
				conversation = legacy;
			}
		}

		if (!conversation) {
			conversation = this.conversationRepo.create({
				configId: input.configId,
				waId,
				leadId: input.leadId || null,
				displayName: input.displayName || input.businessName || waId,
				businessName: input.businessName || null,
			});
		} else {
			if (input.leadId) conversation.leadId = input.leadId;
			if (input.displayName) conversation.displayName = input.displayName;
			if (input.businessName) conversation.businessName = input.businessName;
		}
		return this.conversationRepo.save(conversation);
	}

	async touchConversation(
		conversation: MetaWhatsAppConversation,
		preview: string,
		opts?: { inbound?: boolean; bumpUnread?: boolean },
	) {
		const now = new Date();
		conversation.lastMessagePreview = preview.slice(0, 500);
		conversation.lastMessageAt = now;
		if (opts?.inbound) conversation.lastInboundAt = now;
		if (opts?.bumpUnread) conversation.unreadCount = (conversation.unreadCount || 0) + 1;
		return this.conversationRepo.save(conversation);
	}

	async toConversationDto(c: MetaWhatsAppConversation) {
		const repliedIds = await this.findRepliedToTemplateIds([c.id]);
		const care = await this.resolveCustomerCareWindow(c.id, c);
		return {
			...this.serializeConversation(c, {
				repliedToTemplate: repliedIds.has(c.id),
				lastInboundOverride: care.lastInboundAt,
			}),
			canSendFreeform: care.canSendFreeform,
			withinCustomerCareWindow: care.withinCustomerCareWindow,
			requiresTemplate: care.requiresTemplate,
			lastInboundAt: care.lastInboundAt,
			customerCareRemainingMs: care.customerCareRemainingMs,
		};
	}

	serializeConversation(
		c: MetaWhatsAppConversation,
		extra?: { repliedToTemplate?: boolean; lastInboundOverride?: Date | number | null },
	) {
		const inboundAt = extra?.lastInboundOverride ?? c.lastInboundAt;
		const withinWindow = isWithinCustomerCareWindow(
			inboundAt != null ? new Date(inboundAt) : c.lastInboundAt,
		);
		return {
			id: c.id,
			leadId: c.leadId,
			waId: c.waId,
			displayName: c.displayName,
			businessName: c.businessName,
			lastMessagePreview: c.lastMessagePreview,
			lastMessageAt: c.lastMessageAt,
			lastInboundAt: inboundAt ? new Date(inboundAt) : c.lastInboundAt,
			unreadCount: c.unreadCount,
			isFavorite: Boolean(c.isFavorite),
			repliedToTemplate: Boolean(extra?.repliedToTemplate),
			withinCustomerCareWindow: withinWindow,
			canSendFreeform: withinWindow,
			requiresTemplate: !withinWindow,
			createdAt: c.createdAt,
			updatedAt: c.updatedAt,
		};
	}
}
