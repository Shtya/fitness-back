import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { SaveMetaLabelDto } from '../dto/meta-whatsapp-label.dto';
import { MetaWhatsAppConversationLabel, MetaWhatsAppLabel } from '../entities/meta-whatsapp-label.entity';
import { MetaWhatsAppConversation } from '../entities/meta-whatsapp.entity';
import { MetaWhatsAppConfigService } from './meta-whatsapp-config.service';

const MAX_LABELS = 50;

@Injectable()
export class MetaWhatsAppLabelsService {
	constructor(
		@InjectRepository(MetaWhatsAppLabel)
		private readonly labelRepo: Repository<MetaWhatsAppLabel>,
		@InjectRepository(MetaWhatsAppConversationLabel)
		private readonly linkRepo: Repository<MetaWhatsAppConversationLabel>,
		@InjectRepository(MetaWhatsAppConversation)
		private readonly conversationRepo: Repository<MetaWhatsAppConversation>,
		private readonly configService: MetaWhatsAppConfigService,
	) {}

	private async ownerConfigId(userId: string) {
		return (await this.configService.getOrCreate(userId)).id;
	}

	async list(userId: string) {
		return this.listForConfig(await this.ownerConfigId(userId));
	}

	async listForConfig(configId: string) {
		const rows = await this.labelRepo
			.createQueryBuilder('l')
			.leftJoin(MetaWhatsAppConversationLabel, 'cl', 'cl.label_id = l.id')
			.select(['l.id AS id', 'l.name AS name', 'l.color AS color', 'COUNT(cl.conversation_id) AS count'])
			.where('l.config_id = :configId', { configId })
			.groupBy('l.id')
			.orderBy('l.created_at', 'ASC')
			.getRawMany<{ id: string; name: string; color: string; count: string }>();
		return rows.map(row => ({ ...row, count: Number(row.count) || 0 }));
	}

	async create(userId: string, dto: SaveMetaLabelDto) {
		const configId = await this.ownerConfigId(userId);
		if ((await this.labelRepo.count({ where: { configId } })) >= MAX_LABELS) {
			throw new BadRequestException(`You can have up to ${MAX_LABELS} categories`);
		}
		const name = await this.freeName(configId, dto.name);
		const label = await this.labelRepo.save(this.labelRepo.create({ configId, name, color: dto.color }));
		return { id: label.id, name: label.name, color: label.color, count: 0 };
	}

	async update(userId: string, id: string, dto: SaveMetaLabelDto) {
		const label = await this.findOwned(await this.ownerConfigId(userId), id);
		label.name = await this.freeName(label.configId, dto.name, id);
		label.color = dto.color;
		await this.labelRepo.save(label);
		return { id: label.id, name: label.name, color: label.color };
	}

	/** Only the category goes; the chats in it stay. */
	async remove(userId: string, id: string) {
		const label = await this.findOwned(await this.ownerConfigId(userId), id);
		await this.labelRepo.delete({ id: label.id });
		return { ok: true };
	}

	/** Replaces the categories of one chat. */
	async setForConversation(userId: string, conversationId: string, labelIds: string[]) {
		const configId = await this.ownerConfigId(userId);
		if (!(await this.conversationRepo.exists({ where: { id: conversationId, configId } }))) {
			throw new NotFoundException('Conversation not found');
		}
		const wanted = [...new Set(labelIds)];
		const owned = wanted.length ? await this.labelRepo.find({ where: { id: In(wanted), configId } }) : [];
		if (owned.length !== wanted.length) throw new NotFoundException('Category not found');
		await this.linkRepo.manager.transaction(async manager => {
			await manager.delete(MetaWhatsAppConversationLabel, { conversationId });
			if (wanted.length) {
				await manager.insert(MetaWhatsAppConversationLabel, wanted.map(labelId => ({ conversationId, labelId })));
			}
		});
		return { labelIds: wanted };
	}

	/** Adds one chat to a category and keeps its others. The category may have been deleted meanwhile. */
	async addToConversation(configId: string | null, conversationId: string, labelId: string) {
		if (!configId || !(await this.labelRepo.exists({ where: { id: labelId, configId } }))) return;
		await this.linkRepo.createQueryBuilder().insert().values({ conversationId, labelId }).orIgnore().execute();
	}

	async findOwned(configId: string, id: string) {
		const label = await this.labelRepo.findOne({ where: { id, configId } });
		if (!label) throw new NotFoundException('Category not found');
		return label;
	}

	async idsByConversation(conversationIds: string[]) {
		const map = new Map<string, string[]>();
		if (!conversationIds.length) return map;
		const links = await this.linkRepo.find({ where: { conversationId: In(conversationIds) } });
		for (const { conversationId, labelId } of links) {
			map.set(conversationId, [...(map.get(conversationId) || []), labelId]);
		}
		return map;
	}

	private async freeName(configId: string, raw: string, exceptId?: string) {
		const name = String(raw || '').replace(/\s+/g, ' ').trim();
		if (!name) throw new BadRequestException('Category name is required');
		const taken = await this.labelRepo
			.createQueryBuilder('l')
			.where('l.config_id = :configId AND LOWER(l.name) = LOWER(:name)', { configId, name })
			.getOne();
		if (taken && taken.id !== exceptId) throw new BadRequestException('A category with this name already exists');
		return name;
	}
}
