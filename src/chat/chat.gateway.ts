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
import { BadgeService } from '../notification/badge.service';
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
    private badgeService: BadgeService,
    @InjectRepository(User) private userRepo: Repository<User>,
    @InjectRepository(ChatConversation) private conversationRepo: Repository<ChatConversation>,
    @InjectRepository(ChatMessage) private messageRepo: Repository<ChatMessage>,
    @InjectRepository(ChatParticipant) private participantRepo: Repository<ChatParticipant>,
  ) {}

	  private buildPushBody(message: ChatMessage, receiverSettings?: any) {
    if (!receiverSettings?.showPreview) return 'New message';

    if (message.messageType === 'text') return message.content || 'New message';
    if (message.messageType === 'image') return 'Photo';
    if (message.messageType === 'video') return 'Video';
    if (message.messageType === 'file') return 'File';
    if (message.messageType === 'voice') return 'Voice message';

    return 'New message';
  }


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
			const decoded = this.jwtService.verify(token, { secret: process.env.JWT_SECRET! });
			const user = await this.userRepo.findOne({ where: { id: decoded.id } });

			if (!user) return;

			// Check if user is participant of conversation
			const participant = await this.participantRepo.findOne({
				where: {
					conversation: { id: payload.conversationId },
					user: { id: user.id },
					isActive: true,
				},
			});

			if (!participant) return;

			// Create and save message
			const message = this.messageRepo.create({
				conversation: { id: payload.conversationId },
				sender: user,
				content: payload.content ?? null,
				messageType: payload.messageType || 'text',
				attachments: payload.attachments?.length ? payload.attachments : null,
				replyTo: payload.replyToId ? { id: payload.replyToId } : null,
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

			// Prepare message for emission
			const messageToEmit = {
				...messageWithRelations,
				tempId: payload.tempId,
				conversation: {
					id: messageWithRelations.conversation.id,
				},
				attachments: messageWithRelations.attachments || [],
			};

			// Emit to all participants in the conversation
			this.server.to(`conversation_${payload.conversationId}`).emit('new_message', messageToEmit);

			// Update conversation list for all participants
			const participants = await this.participantRepo.find({
				where: { conversation: { id: payload.conversationId }, isActive: true },
				relations: ['user'],
			});

			      // Emit conversation update to all participants + Expo push for receivers
      for (const participant of participants) {
        const updatedConvo = await this.getConversationWithUnreadCount(
          payload.conversationId,
          participant.user.id,
        );

        this.emitToUserSockets(participant.user.id, 'conversation_updated', updatedConvo);

        if (participant.user.id === user.id) continue;

        const receiver = await this.userRepo.findOne({
          where: { id: participant.user.id },
          select: ['id', 'name', 'email', 'expoPushTokens', 'chatSettings'],
        });

        const tokens = receiver?.expoPushTokens || [];
        const settings: any = receiver?.chatSettings || {};

        // Always attempt push for reliability when app is backgrounded but socket still "online".
        // Clients suppress chat banners while AppState === active.
        if (settings?.notificationsEnabled !== false && tokens.length) {
          // The receiver's JS is not running when the app is killed, so the icon
          // badge can only come from the payload — send the absolute total.
          const badge = settings?.badge === false ? 0 : await this.badgeService.getTotalBadge(participant.user.id);

          const deadTokens = await this.chatPushService.sendPushNotifications(tokens, {
            title: user.name || user.email || 'New message',
            body: this.buildPushBody(savedMessage as any, settings),
            data: {
              conversationId: payload.conversationId,
              senderId: user.id,
              messageId: savedMessage.id,
              type: 'chat_message',
              showPreview: settings?.showPreview ?? true,
            },
            sound: settings?.sound === false ? null : 'default',
            badge,
          });

          if (deadTokens?.length) {
            const next = (receiver.expoPushTokens || []).filter((t) => !deadTokens.includes(t));
            if (next.length !== (receiver.expoPushTokens || []).length) {
              await this.userRepo.update(receiver.id, { expoPushTokens: next });
            }
          }
        }
      }
		} catch (error) {
			console.error('Error sending message:', error);
			// Emit error back to sender
			client.emit('message_error', {
				tempId: payload.tempId,
				error: 'Failed to send message',
			});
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

		return {
			...conversation,
			lastMessage,
			unreadCount,
		};
	}

	@SubscribeMessage('typing_start')
	async handleTypingStart(client: Socket, conversationId: string) {
		try {
			const token = client.handshake.auth.token;
			const decoded = this.jwtService.verify(token, { secret: process.env.JWT_SECRET! });
			const user = await this.userRepo.findOne({ where: { id: decoded.id } });

			if (!user) return;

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

	@SubscribeMessage('mark_as_read')
	async handleMarkAsRead(client: Socket, conversationId: string) {
		try {
			const token = client.handshake.auth.token;
			const decoded = this.jwtService.verify(token, { secret: process.env.JWT_SECRET! });
			const user = await this.userRepo.findOne({ where: { id: decoded.id } });

			if (!user) return;

			// Update last read time
			await this.participantRepo.update({ conversation: { id: conversationId }, user: { id: user.id } }, { lastReadAt: new Date() });

			// Mark messages as read
			await this.messageRepo
				.createQueryBuilder()
				.update(ChatMessage)
				.set({ readBy: () => 'CURRENT_TIMESTAMP' }) // ✅ timestamptz
				.where('conversationId = :conversationId', { conversationId })
				.andWhere('senderId != :userId', { userId: user.id })
				.andWhere('readBy IS NULL') // ✅ مفيش JSON ولا @>
				.execute();

			// Notify others in conversation
			client.to(`conversation_${conversationId}`).emit('messages_read', {
				conversationId,
				userId: user.id,
				readAt: new Date(),
			});

			// Update conversation unread count for user
			const updatedConvo = await this.getConversationWithUnreadCount(conversationId, user.id);
			client.emit('conversation_updated', updatedConvo);
		} catch (error) {
			console.error('Error marking messages as read:', error);
		}
	}
}
