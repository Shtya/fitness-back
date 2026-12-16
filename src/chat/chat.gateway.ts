// src/chat/chat.gateway.ts
import { WebSocketGateway, WebSocketServer, SubscribeMessage, OnGatewayConnection, OnGatewayDisconnect } from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { User } from 'entities/global.entity';
import { ChatConversation, ChatMessage, ChatParticipant } from 'entities/global.entity';
import { ChatPushService } from './chat-push.service';
import { withoutPrivateFields } from './chat-fields';
import { isUUID } from 'class-validator';
import { corsOriginDelegate } from 'common/cors-origin';

@WebSocketGateway({
	cors: {
		origin: corsOriginDelegate(),
		credentials: true,
	},
})
@Injectable()
export class ChatGateway implements OnGatewayConnection, OnGatewayDisconnect {
	@WebSocketServer()
	server: Server;

	/** userId → set of socket ids (supports multiple tabs / mobile + web) */
	private connectedUsers = new Map<string, Set<string>>();

	  constructor(
    private jwtService: JwtService,
    private chatPushService: ChatPushService,
    @InjectRepository(User) private userRepo: Repository<User>,
    @InjectRepository(ChatConversation) private conversationRepo: Repository<ChatConversation>,
    @InjectRepository(ChatMessage) private messageRepo: Repository<ChatMessage>,
    @InjectRepository(ChatParticipant) private participantRepo: Repository<ChatParticipant>,
  ) {}

	async handleConnection(client: Socket) {
		try {
			const token = client.handshake.auth.token || client.handshake.headers.token;
			if (!token) {
				client.disconnect();
				return;
			}

			const decoded = this.jwtService.verify(token, {
				secret: process.env.JWT_SECRET!,
			});

			const user = await this.userRepo.findOne({ where: { id: decoded.id } });
			if (!user) {
				client.disconnect();
				return;
			}

			const sockets = this.connectedUsers.get(user.id) ?? new Set<string>();
			sockets.add(client.id);
			this.connectedUsers.set(user.id, sockets);
			client.data.userId = user.id;
			client.join(`user_${user.id}`);

			// Join all user's conversations
			const participants = await this.participantRepo.find({
				where: { user: { id: user.id }, isActive: true },
				relations: ['conversation'],
			});

			participants.forEach(participant => {
				client.join(`conversation_${participant.conversation.id}`);
			});

			// Presence only within this user's conversation rooms (not global broadcast)
			for (const room of client.rooms) {
				if (String(room).startsWith('conversation_')) {
					client.to(room).emit('user_online', { userId: user.id, online: true });
				}
			}

			// Tell the newcomer which of their conversation partners are already here.
			const conversationIds = participants.map(p => p.conversation?.id).filter(Boolean);
			if (conversationIds.length) {
				const others = await this.participantRepo.find({ where: { conversation: { id: In(conversationIds) }, isActive: true }, relations: ['user'] });
				for (const id of new Set(others.map(p => p.user?.id))) {
					if (id && id !== user.id && this.connectedUsers.has(id)) client.emit('user_online', { userId: id, online: true });
				}
			}
		} catch (error) {
			console.error('Connection error:', error);
			client.disconnect();
		}
	}

	private async emitPresence(userId: string, online: boolean) {
		try {
			const participants = await this.participantRepo.find({
				where: { user: { id: userId }, isActive: true },
				relations: ['conversation'],
			});
			for (const p of participants) {
				const cid = p.conversation?.id;
				if (cid) this.server.to(`conversation_${cid}`).emit('user_online', { userId, online });
			}
		} catch (e) {
			console.error('Presence emit failed:', e);
		}
	}

	handleDisconnect(client: Socket) {
		const userId = client.data?.userId as string | undefined;
		if (userId && this.connectedUsers.has(userId)) {
			const sockets = this.connectedUsers.get(userId)!;
			sockets.delete(client.id);
			if (!sockets.size) {
				this.connectedUsers.delete(userId);
				void this.emitPresence(userId, false);
			}
			return;
		}

		for (const [uid, socketIds] of this.connectedUsers.entries()) {
			if (socketIds.has(client.id)) {
				socketIds.delete(client.id);
				if (!socketIds.size) {
					this.connectedUsers.delete(uid);
					void this.emitPresence(uid, false);
				}
				break;
			}
		}
	}

	private emitToUserSockets(userId: string, event: string, payload: unknown) {
		const socketIds = this.connectedUsers.get(userId);
		if (!socketIds?.size) return;
		for (const socketId of socketIds) {
			this.server.to(socketId).emit(event, payload);
		}
	}

	@SubscribeMessage('join_conversation')
	async handleJoinConversation(client: Socket, conversationId: string) {
		const userId = client.data?.userId;
		if (!userId || !isUUID(conversationId)) return;
		const member = await this.participantRepo.findOne({ where: { conversation: { id: conversationId }, user: { id: userId }, isActive: true } });
		if (!member) return;
		client.join(`conversation_${conversationId}`);
	}

	@SubscribeMessage('leave_conversation')
	async handleLeaveConversation(client: Socket, conversationId: string) {
		client.leave(`conversation_${conversationId}`);
	}

	@SubscribeMessage('send_message')
	async handleMessage(
		client: Socket,
		payload: {
			conversationId: string;
			content: string | null;
			messageType?: string;
			attachments?: {
				name: string;
				type?: string;
				size?: number;
				url: string;
				mimeType?: string;
				duration?: number;
			}[];
			replyToId?: string;
			tempId?: string;
		},
	) {
		try {
			const token = client.handshake.auth.token;
			let decoded: { id: string };
			try {
				decoded = this.jwtService.verify(token, { secret: process.env.JWT_SECRET! });
			} catch {
				// The session ended while the connection stayed open: the app renews it and sends again.
				client.emit('message_error', { tempId: payload.tempId, error: 'Session expired' });
				return { ok: false, code: 'auth' };
			}
			const user = await this.userRepo.findOne({ where: { id: decoded.id } });

			if (!user) return { ok: false, code: 'forbidden' };

			// Check if user is participant of conversation
			const participant = await this.participantRepo.findOne({
				where: {
					conversation: { id: payload.conversationId },
					user: { id: user.id },
					isActive: true,
				},
			});

			if (!participant) {
				client.emit('message_error', { tempId: payload.tempId, error: 'Not a participant' });
				return { ok: false, code: 'forbidden' };
			}

			// Sent before, and only the answer was lost: say so again instead of saving a copy.
			const clientId = payload.tempId ? String(payload.tempId).slice(0, 64) : null;
			const sentBefore = clientId ? await this.findSent(user.id, clientId) : null;
			if (sentBefore) {
				client.emit('new_message', this.forClients(sentBefore, payload.tempId));
				return { ok: true, message: this.forClients(sentBefore, payload.tempId) };
			}

			// Create and save message
			const message = this.messageRepo.create({
				conversation: { id: payload.conversationId },
				sender: { id: user.id },
				content: payload.content ?? null,
				messageType: payload.messageType || 'text',
				attachments: payload.attachments?.length ? payload.attachments : null,
				replyTo: payload.replyToId ? { id: payload.replyToId } : null,
				clientId,
			});

			const savedMessage = await this.messageRepo.save(message);

			// Update conversation last message
			await this.conversationRepo.update(payload.conversationId, {
				lastMessageAt: new Date(),
			});

			// Get complete message with relations
			const messageWithRelations = await this.messageRepo.findOne({
				where: { id: savedMessage.id },
				relations: ['sender', 'conversation', 'replyTo', 'replyTo.sender'],
			});

			const messageToEmit = this.forClients(messageWithRelations, payload.tempId);

			const participants = await this.participantRepo.find({
				where: { conversation: { id: payload.conversationId }, isActive: true },
				relations: ['user'],
			});

			// A conversation that started after they connected is not among their rooms yet.
			const room = `conversation_${payload.conversationId}`;
			for (const p of participants) this.server.in(`user_${p.user.id}`).socketsJoin(room);

			// Emit to all participants in the conversation
			this.server.to(room).emit('new_message', messageToEmit);

			// The sender has the answer now; lists and phones are told after it.
			void this.tellParticipants(payload.conversationId, savedMessage, user, participants).catch(e => console.error('Error after message:', e));
			return { ok: true, message: messageToEmit };
		} catch (error) {
			console.error('Error sending message:', error);
			// Emit error back to sender
			client.emit('message_error', {
				tempId: payload.tempId,
				error: 'Failed to send message',
			});
			return { ok: false, code: 'failed' };
		}
	}

	private findSent(senderId: string, clientId: string) {
		return this.messageRepo.findOne({
			where: { sender: { id: senderId }, clientId },
			relations: ['sender', 'conversation', 'replyTo', 'replyTo.sender'],
		});
	}

	private forClients(message: ChatMessage, tempId?: string) {
		return withoutPrivateFields({ ...message, tempId, conversation: { id: message.conversation.id }, attachments: message.attachments || [] });
	}

	/** The conversation lists of everyone in it, and a push for those who did not write it. */
	private async tellParticipants(conversationId: string, message: ChatMessage, sender: User, participants: ChatParticipant[]) {
		for (const { user } of participants) {
			this.emitToUserSockets(user.id, 'conversation_updated', await this.getConversationWithUnreadCount(conversationId, user.id));
			if (user.id !== sender.id) await this.chatPushService.messageSent(conversationId, message, sender, user);
		}
	}

	private async getConversationWithUnreadCount(conversationId: string, userId: string) {
		const conversation = await this.conversationRepo.findOne({
			where: { id: conversationId },
			relations: ['chatParticipants', 'chatParticipants.user'],
		});

		if (!conversation) return null;

		// Get last message
		const lastMessage = await this.messageRepo.findOne({
			where: { conversation: { id: conversationId } },
			relations: ['sender'],
			order: { created_at: 'DESC' },
		});

		// Calculate unread count
		const participant = await this.participantRepo.findOne({
			where: {
				conversation: { id: conversationId },
				user: { id: userId },
			},
		});

		let unreadCount = 0;
		if (participant?.lastReadAt) {
			unreadCount = await this.messageRepo
				.createQueryBuilder('message')
				.where('message.conversationId = :conversationId', { conversationId })
				.andWhere('message.created_at > :lastRead', {
					lastRead: participant.lastReadAt,
				})
				.andWhere('message.senderId != :userId', { userId })
				.andWhere('message.isDeleted = false')
				.getCount();
		} else {
			unreadCount = await this.messageRepo.createQueryBuilder('message').where('message.conversationId = :conversationId', { conversationId }).andWhere('message.senderId != :userId', { userId }).andWhere('message.isDeleted = false').getCount();
		}

		return withoutPrivateFields({
			...conversation,
			lastMessage,
			unreadCount,
		});
	}

	@SubscribeMessage('typing_start')
	async handleTypingStart(client: Socket, conversationId: string) {
		try {
			const token = client.handshake.auth.token;
			const decoded = this.jwtService.verify(token, { secret: process.env.JWT_SECRET! });
			const user = await this.userRepo.findOne({ where: { id: decoded.id } });

			if (!user) return;

			if (!client.rooms.has(`conversation_${conversationId}`)) return;
			client.to(`conversation_${conversationId}`).emit('user_typing', {
				conversationId,
				userId: user.id,
				userName: user.name,
				typing: true,
			});
		} catch (error) {
			console.error('Error handling typing start:', error);
		}
	}

	@SubscribeMessage('typing_stop')
	async handleTypingStop(client: Socket, conversationId: string) {
		try {
			const token = client.handshake.auth.token;
			const decoded = this.jwtService.verify(token, { secret: process.env.JWT_SECRET! });
			const user = await this.userRepo.findOne({ where: { id: decoded.id } });

			if (!user) return;

			if (!client.rooms.has(`conversation_${conversationId}`)) return;
			client.to(`conversation_${conversationId}`).emit('user_typing', {
				conversationId,
				userId: user.id,
				userName: user.name,
				typing: false,
			});
		} catch (error) {
			console.error('Error handling typing stop:', error);
		}
	}

	/** `upTo` is the newest message the reader saw, for a "read" that is sent later than it happened. */
	@SubscribeMessage('mark_as_read')
	async handleMarkAsRead(client: Socket, payload: string | { conversationId: string; upTo?: string }) {
		try {
			const conversationId = typeof payload === 'string' ? payload : payload?.conversationId;
			if (!isUUID(conversationId)) return { ok: false, code: 'forbidden' };
			const seen = typeof payload === 'object' ? new Date(payload.upTo ?? NaN).getTime() : NaN;
			// Messages are saved to the microsecond, and the app only knows the millisecond.
			const readAt = new Date(Number.isNaN(seen) ? Date.now() : Math.min(Date.now(), seen + 1));
			const token = client.handshake.auth.token;
			const decoded = this.jwtService.verify(token, { secret: process.env.JWT_SECRET! });
			const user = await this.userRepo.findOne({ where: { id: decoded.id } });

			if (!user) return;

			// Update last read time
			const member = await this.participantRepo.findOne({ where: { conversation: { id: conversationId }, user: { id: user.id }, isActive: true } });
			if (!member) return { ok: false, code: 'forbidden' };
			if (!member.lastReadAt || member.lastReadAt < readAt) await this.participantRepo.update(member.id, { lastReadAt: readAt });

			// Mark messages as read
			await this.messageRepo
				.createQueryBuilder()
				.update(ChatMessage)
				.set({ readBy: () => 'CURRENT_TIMESTAMP' }) // ✅ timestamptz
				.where('conversationId = :conversationId', { conversationId })
				.andWhere('senderId != :userId', { userId: user.id })
				.andWhere('readBy IS NULL') // ✅ مفيش JSON ولا @>
				.andWhere('created_at <= :readAt', { readAt })
				.execute();

			// Notify others in conversation
			client.to(`conversation_${conversationId}`).emit('messages_read', {
				conversationId,
				userId: user.id,
				readAt: new Date(),
			});

			// Update conversation unread count for user
			const updatedConvo = await this.getConversationWithUnreadCount(conversationId, user.id);
			// On the user's other devices too, so their badges follow.
			this.emitToUserSockets(user.id, 'conversation_updated', updatedConvo);
			return { ok: true };
		} catch (error) {
			console.error('Error marking messages as read:', error);
			return { ok: false, code: 'failed' };
		}
	}
}
