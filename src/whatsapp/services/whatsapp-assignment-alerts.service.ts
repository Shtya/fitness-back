import {
	BadRequestException,
	ForbiddenException,
	Injectable,
	Logger,
	NotFoundException,
	OnModuleDestroy,
	OnModuleInit,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { User } from '../../../entities/global.entity';
import { SaveWhatsAppAssignmentAlertDto } from '../dto/whatsapp-assignment-alerts.dto';
import {
	WhatsAppAssignmentAlertRule,
	WhatsAppConversation,
	WhatsAppConversationType,
	WhatsAppMessage,
} from '../entities/whatsapp.entity';
import { claimAssigneeAlert, releaseAssigneeAlert } from '../utils/whatsapp-assignee-unread';
import { isWeakWhatsAppContactName } from '../utils/whatsapp-contact-name';
import { WhatsAppAccessService } from './whatsapp-access.service';
import { WhatsAppAuditService } from './whatsapp-audit.service';
import { WhatsAppSyncService } from './whatsapp-sync.service';

/** A moment for the assignee to read it: a chat they have open right now needs no alert. */
export const ALERT_DELAY_MS = 6_000;
/** After any reply, wait this long before alerting, so a chat being answered stays quiet. */
export const REPLY_QUIET_MS = 3 * 60_000;
/** Between two messages to the same group; chats that come in meanwhile share the next one. */
const SEND_GAP_MS = 2_000;

type PendingAlert = { rule: WhatsAppAssignmentAlertRule; conversationId: string; line: string };

const RULE_RELATIONS = ['user', 'targetConversation', 'targetConversation.group'];

/** The chat's name as the chat list shows it. */
export function alertChatName(conversation: WhatsAppConversation): string {
	if (conversation.type === WhatsAppConversationType.GROUP) {
		const subject = String(conversation.group?.subject || '').trim();
		if (!subject) return 'جروب';
		return /^(ال)?(جروب|مجموعة)(\s|$)/.test(subject) ? subject : `جروب ${subject}`;
	}
	const contact = conversation.contact;
	const phone = String(contact?.phoneNumber || '').replace(/\D/g, '');
	const name = [contact?.localName, contact?.name, contact?.phonebookName].find(
		value => !isWeakWhatsAppContactName(value, conversation.providerChatId, phone),
	);
	return String(name || '').trim() || (phone ? `+${phone}` : 'رقم غير معروف');
}

export function alertLine(conversation: WhatsAppConversation, staffName?: string | null): string {
	const text = `${alertChatName(conversation)} بعت مسج دلوقتي`;
	return staffName ? `${staffName}: ${text}` : text;
}

/**
 * A client writes to a chat assigned to a staff member, and the chat is unread: one short message
 * goes to the group chosen for that person ("نور بعت مسج دلوقتي"). One alert per unread: the next
 * comes only after the assignee read the chat or someone replied in it.
 */
@Injectable()
export class WhatsAppAssignmentAlertsService implements OnModuleInit, OnModuleDestroy {
	private readonly logger = new Logger(WhatsAppAssignmentAlertsService.name);
	private unsubscribes: Array<() => void> = [];
	private readonly timers = new Map<string, NodeJS.Timeout>();
	private readonly lastReplyAt = new Map<string, number>();
	private readonly outbox = new Map<string, PendingAlert[]>();
	private stopped = false;

	constructor(
		@InjectRepository(WhatsAppAssignmentAlertRule)
		private readonly ruleRepo: Repository<WhatsAppAssignmentAlertRule>,
		@InjectRepository(WhatsAppConversation)
		private readonly conversationRepo: Repository<WhatsAppConversation>,
		@InjectRepository(User)
		private readonly userRepo: Repository<User>,
		private readonly access: WhatsAppAccessService,
		private readonly sync: WhatsAppSyncService,
		private readonly audit: WhatsAppAuditService,
	) {}

	onModuleInit() {
		this.unsubscribes = [
			this.sync.onInboundMessagePersisted((_accountId, message) => this.handleInbound(message)),
			this.sync.onOutboundMessagePersisted((_accountId, message) => this.handleReply(message)),
		];
	}

	onModuleDestroy() {
		this.stopped = true;
		for (const unsubscribe of this.unsubscribes) unsubscribe();
		for (const timer of this.timers.values()) clearTimeout(timer);
		this.timers.clear();
	}

	async listForAccount(user: User, accountId: string) {
		await this.assertCanEdit(user, accountId);
		const rules = await this.ruleRepo.find({
			where: { accountId },
			relations: RULE_RELATIONS,
			order: { created_at: 'ASC' },
		});
		return rules.map(rule => this.serialize(rule));
	}

	async save(user: User, accountId: string, dto: SaveWhatsAppAssignmentAlertDto) {
		const account = await this.assertCanEdit(user, accountId);
		const target = await this.access.assertConversationVisible(user, dto.targetConversationId);
		if (target.conversation.accountId !== accountId) {
			throw new BadRequestException('The group must belong to this WhatsApp account');
		}
		if (target.conversation.type !== WhatsAppConversationType.GROUP) {
			throw new BadRequestException('Choose a WhatsApp group');
		}
		if (account.ownerAdminId !== dto.userId) {
			const staff = await this.userRepo.findOne({ where: { id: dto.userId } });
			if (!staff) throw new NotFoundException('Staff member not found');
			const staffAccess = await this.access.getAccountAccess(staff, accountId).catch(() => null);
			if (!staffAccess?.canView || !staffAccess?.canUse) {
				throw new ForbiddenException(
					'This person must have view and use access to this WhatsApp account',
				);
			}
		}
		const changes = {
			targetConversationId: dto.targetConversationId,
			createdByUserId: user.id,
			isActive: dto.isActive !== false,
			lastError: null,
		};
		await this.ruleRepo.upsert({ accountId, userId: dto.userId, ...changes }, ['accountId', 'userId']);
		const rule = await this.ruleRepo.findOneOrFail({
			where: { accountId, userId: dto.userId },
			relations: RULE_RELATIONS,
		});
		await this.audit.write({
			actorUserId: user.id,
			accountId,
			action: 'whatsapp.assignment_alert.saved',
			targetType: 'WhatsAppAssignmentAlertRule',
			targetId: rule.id,
			metadata: { userId: dto.userId, ...changes },
		});
		return this.serialize(rule);
	}

	async remove(user: User, ruleId: string) {
		const rule = await this.ruleRepo.findOne({ where: { id: ruleId } });
		if (!rule) throw new NotFoundException('Alert not found');
		await this.assertCanEdit(user, rule.accountId);
		await this.ruleRepo.delete(rule.id);
		await this.audit.write({
			actorUserId: user.id,
			accountId: rule.accountId,
			action: 'whatsapp.assignment_alert.deleted',
			targetType: 'WhatsAppAssignmentAlertRule',
			targetId: rule.id,
			metadata: { userId: rule.userId, targetConversationId: rule.targetConversationId },
		});
		return { ok: true, id: rule.id };
	}

	private async assertCanEdit(user: User, accountId: string) {
		const { account, ...access } = await this.access.getAccountAccess(user, accountId);
		if (!access.canUse || (!access.canAssign && !access.canManage)) {
			throw new ForbiddenException('WhatsApp account permission denied: canAssign');
		}
		return account;
	}

	private readonly runSql = (sql: string, params?: unknown[]) =>
		this.ruleRepo.manager.query(sql, params as any[]);

	/** The chat and the active rule of whoever it is assigned to now; null when there is none. */
	private async findAlert(conversationId: string) {
		const conversation = await this.conversationRepo.findOne({
			where: { id: conversationId },
			relations: ['contact', 'group'],
		});
		if (!conversation?.assignedUserId) return null;
		const rule = await this.ruleRepo.findOne({
			where: {
				accountId: conversation.accountId,
				userId: conversation.assignedUserId,
				isActive: true,
			},
			relations: ['user'],
		});
		// The alert group itself may be assigned to them too: it must not report on itself.
		if (!rule || rule.targetConversationId === conversation.id) return null;
		return { conversation, rule };
	}

	private async handleInbound(message: WhatsAppMessage) {
		const conversationId = message.conversationId;
		if (this.timers.has(conversationId) || !(await this.findAlert(conversationId))) return;
		if (this.stopped || this.timers.has(conversationId)) return;
		const quietLeft = (this.lastReplyAt.get(conversationId) || 0) + REPLY_QUIET_MS - Date.now();
		const timer = setTimeout(
			() => {
				this.timers.delete(conversationId);
				void this.alert(conversationId).catch(error =>
					this.logger.warn(`Assignment alert for ${conversationId} failed: ${error?.message || error}`),
				);
			},
			Math.max(ALERT_DELAY_MS, quietLeft),
		);
		this.timers.set(conversationId, timer);
	}

	/** Any reply (the app or the phone) answers the chat: drop a waiting alert, allow a new one. */
	private async handleReply(message: WhatsAppMessage) {
		const conversationId = message.conversationId;
		const now = Date.now();
		this.lastReplyAt.set(conversationId, now);
		if (this.lastReplyAt.size > 2_000) {
			for (const [id, at] of this.lastReplyAt) if (now - at > REPLY_QUIET_MS) this.lastReplyAt.delete(id);
		}
		const timer = this.timers.get(conversationId);
		if (timer) clearTimeout(timer);
		this.timers.delete(conversationId);
		await releaseAssigneeAlert(this.runSql, conversationId);
	}

	private async alert(conversationId: string) {
		// Looked up again: the chat may have been read, reassigned or the alert switched off since.
		const found = await this.findAlert(conversationId);
		if (!found) return;
		const { conversation, rule } = found;
		if (!(await claimAssigneeAlert(this.runSql, conversationId, rule.userId))) return;
		// Several people share the group: say whose chat it is.
		const sharing = await this.ruleRepo.count({
			where: { targetConversationId: rule.targetConversationId, isActive: true },
		});
		const item = {
			rule,
			conversationId,
			line: alertLine(conversation, sharing > 1 ? rule.user?.name : null),
		};
		const waiting = this.outbox.get(rule.targetConversationId);
		if (waiting) {
			waiting.push(item);
			return;
		}
		this.outbox.set(rule.targetConversationId, [item]);
		await this.drain(rule.targetConversationId);
	}

	private async drain(targetConversationId: string) {
		try {
			for (;;) {
				const items = this.outbox.get(targetConversationId)?.splice(0) || [];
				if (!items.length || this.stopped) return;
				await this.send(targetConversationId, items);
				await new Promise(resolve => setTimeout(resolve, SEND_GAP_MS));
			}
		} finally {
			this.outbox.delete(targetConversationId);
		}
	}

	private async send(targetConversationId: string, items: PendingAlert[]) {
		const rules = new Map(items.map(item => [item.rule.id, item.rule]));
		try {
			const sender = await this.userRepo.findOne({ where: { id: items[0].rule.createdByUserId } });
			if (!sender) throw new Error('The person who set this alert no longer exists');
			await this.sync.sendText(sender, targetConversationId, items.map(item => item.line).join('\n'));
			for (const id of rules.keys()) {
				const sent = items.filter(item => item.rule.id === id).length;
				await this.ruleRepo.update(id, {
					sentCount: () => `sent_count + ${sent}`,
					lastSentAt: new Date(),
					lastError: null,
				});
			}
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error || 'Failed');
			this.logger.warn(`Assignment alert to ${targetConversationId} failed: ${detail}`);
			for (const id of rules.keys()) {
				await this.ruleRepo.update(id, { lastError: detail.slice(0, 500) }).catch(() => undefined);
			}
			// Not told: the chat's next message tries again.
			for (const item of items) {
				await releaseAssigneeAlert(this.runSql, item.conversationId).catch(() => undefined);
			}
		}
	}

	private serialize(rule: WhatsAppAssignmentAlertRule) {
		return {
			id: rule.id,
			accountId: rule.accountId,
			userId: rule.userId,
			userName: rule.user?.name || rule.user?.email || null,
			targetConversationId: rule.targetConversationId,
			targetTitle: rule.targetConversation?.group?.subject || null,
			isActive: rule.isActive,
			sentCount: rule.sentCount,
			lastSentAt: rule.lastSentAt,
			lastError: rule.lastError,
		};
	}
}
