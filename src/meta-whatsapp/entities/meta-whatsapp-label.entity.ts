import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn, PrimaryGeneratedColumn } from 'typeorm';
import { MetaWhatsAppConversation } from './meta-whatsapp.entity';

/** A category the account owner made up to sort customers, e.g. "Gyms" or "January campaign". */
@Entity('meta_whatsapp_labels')
@Index('idx_meta_wa_labels_config', ['configId'])
export class MetaWhatsAppLabel {
	@PrimaryGeneratedColumn('uuid')
	id: string;

	@Column({ name: 'config_id', type: 'uuid' })
	configId: string;

	@Column({ type: 'varchar', length: 40 })
	name: string;

	@Column({ type: 'varchar', length: 16 })
	color: string;

	@CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
	createdAt: Date;
}

/** Which chats are in which category. Goes away with the chat or the category. */
@Entity('meta_whatsapp_conversation_labels')
@Index('idx_meta_wa_conversation_labels_label', ['labelId'])
export class MetaWhatsAppConversationLabel {
	@PrimaryColumn({ name: 'conversation_id', type: 'uuid' })
	conversationId: string;

	@PrimaryColumn({ name: 'label_id', type: 'uuid' })
	labelId: string;

	@ManyToOne(() => MetaWhatsAppConversation, { onDelete: 'CASCADE' })
	@JoinColumn({ name: 'conversation_id' })
	conversation: MetaWhatsAppConversation;

	@ManyToOne(() => MetaWhatsAppLabel, { onDelete: 'CASCADE' })
	@JoinColumn({ name: 'label_id' })
	label: MetaWhatsAppLabel;
}
