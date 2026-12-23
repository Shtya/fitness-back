import { IsBoolean, IsOptional, IsUUID } from 'class-validator';

export class SaveWhatsAppAssignmentAlertDto {
	/** The staff member whose assigned chats are watched. */
	@IsUUID()
	userId: string;

	/** The WhatsApp group that gets the message. */
	@IsUUID()
	targetConversationId: string;

	@IsOptional()
	@IsBoolean()
	isActive?: boolean;
}
