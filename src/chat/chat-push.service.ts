import { Injectable } from '@nestjs/common';
import { ChatMessage, User } from 'entities/global.entity';
import { PushDeliveryService } from '../notification/push-delivery.service';

const KINDS: Record<string, { ar: string; en: string }> = {
	image: { ar: '📷 صورة', en: '📷 Photo' },
	video: { ar: '🎬 فيديو', en: '🎬 Video' },
	file: { ar: '📎 ملف', en: '📎 File' },
	voice: { ar: '🎤 رسالة صوتية', en: '🎤 Voice message' },
	message: { ar: 'رسالة جديدة', en: 'New message' },
};

@Injectable()
export class ChatPushService {
	constructor(private readonly pushDelivery: PushDeliveryService) {}

	/** One push for each receiver, unless they muted the conversation or blocked the sender. */
	async messageSent(conversationId: string, message: ChatMessage, sender: User, receiver: User) {
		const settings: any = receiver.chatSettings ?? {};
		if ((settings.mutedConversationIds ?? []).includes(conversationId)) return 0;
		if ((settings.blockedUserIds ?? []).includes(sender.id)) return 0;

		const preview = settings.showPreview !== false;
		const text = preview && message.messageType === 'text' ? message.content?.slice(0, 240) : null;
		const kind = (preview && KINDS[message.messageType]) || KINDS.message;
		return this.pushDelivery.send(receiver.id, {
			kind: 'chat',
			title: sender.name || sender.email || (l => KINDS.message[l]),
			body: text || (l => kind[l]),
			data: { type: 'chat_message', conversationId, senderId: sender.id, messageId: message.id, showPreview: preview },
			tag: settings.groupByConversation === false ? `chat_${conversationId}_${message.id}` : `chat_${conversationId}`,
		});
	}
}
