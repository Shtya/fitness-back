import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { TypeOrmModule } from '@nestjs/typeorm';
import { User } from '../../entities/global.entity';
import { NotificationModule } from '../notification/notification.module';
import { RedisModule } from '../redis/redis.module';
import { WhatsAppAccountsController } from './controllers/whatsapp-accounts.controller';
import { WhatsAppPresenceController } from './controllers/whatsapp-presence.controller';
import { WhatsAppStaffPresenceService } from './services/whatsapp-staff-presence.service';
import { WhatsAppAssignmentsController } from './controllers/whatsapp-assignments.controller';
import { WhatsAppConnectionController } from './controllers/whatsapp-connection.controller';
import { WhatsAppConversationsController } from './controllers/whatsapp-conversations.controller';
import { WhatsAppAttachmentStreamController } from './controllers/whatsapp-attachment-stream.controller';
import { WhatsAppReportsController } from './controllers/whatsapp-reports.controller';
import {
	WhatsAppStatusController,
	WhatsAppStatusMediaController,
} from './controllers/whatsapp-status.controller';
import { WhatsAppVoiceChangerController } from './controllers/whatsapp-voice-changer.controller';
import { WhatsAppMediaLibraryController } from './controllers/whatsapp-media-library.controller';
import { WhatsAppSocialDownloadController } from './controllers/whatsapp-social-download.controller';
import { WhatsAppStoryController } from './controllers/whatsapp-story.controller';
import { WhatsAppStickersController } from './controllers/whatsapp-stickers.controller';
import { WhatsAppMessageSchedulesController } from './controllers/whatsapp-message-schedules.controller';
import { WhatsAppBoardsController } from './controllers/whatsapp-boards.controller';
import { WhatsAppAssignmentAlertsController } from './controllers/whatsapp-assignment-alerts.controller';
import { WhatsAppAutoForwardController } from './controllers/whatsapp-auto-forward.controller';
import { WhatsAppContactsController } from './controllers/whatsapp-contacts.controller';
import { WhatsAppPageLockController } from './controllers/whatsapp-page-lock.controller';
import { WhatsAppPageLockService } from './services/whatsapp-page-lock.service';
import { WhatsAppTypingAttemptsController } from './controllers/whatsapp-typing-attempts.controller';
import { WhatsAppTypingAttemptsService } from './services/whatsapp-typing-attempts.service';
import { WhatsAppOnlinePresenceService } from './services/whatsapp-online-presence.service';
import { WhatsAppPresenceWatchService } from './services/whatsapp-presence-watch.service';
import { MailService } from 'common/nodemailer';
import { WhatsAppAiMediaController } from './ai-media/whatsapp-ai-media.controller';
import { WhatsAppAiMediaService } from './ai-media/whatsapp-ai-media.service';
import { WHATSAPP_AI_IMAGE_PROVIDERS } from './ai-media/whatsapp-ai-image.provider';
import { PollinationsWhatsAppImageProvider } from './ai-media/pollinations-whatsapp-image.provider';
import { GeminiWhatsAppImageProvider } from './ai-media/gemini-whatsapp-image.provider';
import { HuggingFaceWhatsAppImageProvider } from './ai-media/huggingface-whatsapp-image.provider';
import {
	WhatsAppAccount,
	WhatsAppAccountAccess,
	WhatsAppAuditLog,
	WhatsAppConnectionLog,
	WhatsAppContact,
	WhatsAppConversation,
	WhatsAppConversationAssignment,
	WhatsAppConversationNote,
	WhatsAppConversationPreference,
	WhatsAppGroup,
	WhatsAppGroupParticipant,
	WhatsAppMessage,
	WhatsAppMessageAttachment,
	WhatsAppMessageReaction,
	WhatsAppMessageReceipt,
	WhatsAppProviderSession,
	WhatsAppStatus,
	WhatsAppStatusHistory,
	WhatsAppVoiceChangerCredential,
	WhatsAppVoiceChangerSettings,
	WhatsAppSavedSticker,
	WhatsAppChatMessageGroup,
	WhatsAppChatMessageGroupItem,
	WhatsAppMediaLibraryFolder,
	WhatsAppMediaLibraryItem,
	WhatsAppSocialDownload,
	WhatsAppStoryDraft,
	WhatsAppMessageSchedule,
	WhatsAppMessageScheduleRecipient,
	WhatsAppMessageScheduleRun,
	WhatsAppMessageScheduleDelivery,
	WhatsAppBoard,
	WhatsAppBoardColumn,
	WhatsAppBoardCard,
	WhatsAppBoardCardLink,
	WhatsAppAssignmentAlertRule,
	WhatsAppAutoForwardRule,
} from './entities/whatsapp.entity';
import { WhatsAppAccessService } from './services/whatsapp-access.service';
import { WhatsAppAccountsService } from './services/whatsapp-accounts.service';
import { WhatsAppAuditService } from './services/whatsapp-audit.service';
import { WhatsAppSessionService } from './services/whatsapp-session.service';
import { WhatsAppProviderManagerService } from './services/whatsapp-provider-manager.service';
import { WhatsAppGateway } from './gateways/whatsapp.gateway';
import { WhatsAppAssignmentService } from './services/whatsapp-assignment.service';
import { WhatsAppSyncService } from './services/whatsapp-sync.service';
import { WhatsAppInboxCacheService } from './services/whatsapp-inbox-cache.service';
import { WhatsAppContactPresenceService } from './services/whatsapp-contact-presence.service';
import { WhatsAppPersistDeadLetterService } from './services/whatsapp-persist-dead-letter.service';
import { WhatsAppStatusService } from './services/whatsapp-status.service';
import { WhatsAppReportsService } from './services/whatsapp-reports.service';
import { WhatsAppSchemaService } from './services/whatsapp-schema.service';
import { WhatsAppVoiceChangerService } from './services/whatsapp-voice-changer.service';
import { WhatsAppVoiceEditorService } from './services/whatsapp-voice-editor.service';
import { WhatsAppMediaLibraryService } from './services/whatsapp-media-library.service';
import { WhatsAppSocialDownloadService } from './services/whatsapp-social-download.service';
import { WhatsAppStoryService } from './services/whatsapp-story.service';
import { WhatsAppStickersService } from './services/whatsapp-stickers.service';
import { WhatsAppMessageGroupsService } from './services/whatsapp-message-groups.service';
import { WhatsAppBoardsService } from './services/whatsapp-boards.service';
import { WhatsAppMessageSchedulesService } from './services/whatsapp-message-schedules.service';
import { WhatsAppMessageSchedulesScheduler } from './whatsapp-message-schedules.scheduler';
import { WhatsAppAssignmentAlertsService } from './services/whatsapp-assignment-alerts.service';
import { WhatsAppAutoForwardService } from './services/whatsapp-auto-forward.service';
import { WhatsAppContactsService } from './services/whatsapp-contacts.service';
import { AiContentStudioModule } from '../ai-content-studio/ai-content-studio.module';
import { TranscriptionModule } from '../transcription/transcription.module';
import { AiModule } from '../ai/ai.module';

export const WHATSAPP_ENTITIES = [
	WhatsAppAccount,
	WhatsAppAccountAccess,
	WhatsAppProviderSession,
	WhatsAppContact,
	WhatsAppGroup,
	WhatsAppGroupParticipant,
	WhatsAppConversation,
	WhatsAppConversationAssignment,
	WhatsAppConversationNote,
	WhatsAppConversationPreference,
	WhatsAppMessage,
	WhatsAppMessageAttachment,
	WhatsAppMessageReaction,
	WhatsAppMessageReceipt,
	WhatsAppStatus,
	WhatsAppStatusHistory,
	WhatsAppConnectionLog,
	WhatsAppAuditLog,
	WhatsAppVoiceChangerSettings,
	WhatsAppVoiceChangerCredential,
	WhatsAppSavedSticker,
	WhatsAppChatMessageGroup,
	WhatsAppChatMessageGroupItem,
	WhatsAppMediaLibraryFolder,
	WhatsAppMediaLibraryItem,
	WhatsAppSocialDownload,
	WhatsAppStoryDraft,
	WhatsAppMessageSchedule,
	WhatsAppMessageScheduleRecipient,
	WhatsAppMessageScheduleRun,
	WhatsAppMessageScheduleDelivery,
	WhatsAppBoard,
	WhatsAppBoardColumn,
	WhatsAppBoardCard,
	WhatsAppBoardCardLink,
	WhatsAppAssignmentAlertRule,
	WhatsAppAutoForwardRule,
];

@Module({
	imports: [
		TypeOrmModule.forFeature([...WHATSAPP_ENTITIES, User]),
		JwtModule.registerAsync({
			useFactory: () => ({
				secret: process.env.JWT_SECRET,
			}),
		}),
		NotificationModule,
		RedisModule,
		AiModule,
		AiContentStudioModule,
		TranscriptionModule,
	],
	controllers: [
		WhatsAppAccountsController,
		WhatsAppPresenceController,
		WhatsAppAssignmentsController,
		WhatsAppConnectionController,
		WhatsAppConversationsController,
		WhatsAppAttachmentStreamController,
		WhatsAppReportsController,
		WhatsAppStatusController,
		WhatsAppStatusMediaController,
		WhatsAppVoiceChangerController,
		WhatsAppMediaLibraryController,
		WhatsAppSocialDownloadController,
		WhatsAppStoryController,
		WhatsAppStickersController,
		WhatsAppMessageSchedulesController,
		WhatsAppBoardsController,
		WhatsAppAssignmentAlertsController,
		WhatsAppAutoForwardController,
		WhatsAppContactsController,
		WhatsAppPageLockController,
		WhatsAppTypingAttemptsController,
		WhatsAppAiMediaController,
	],
	providers: [
		WhatsAppAccessService,
		WhatsAppAccountsService,
		WhatsAppAuditService,
		WhatsAppSessionService,
		WhatsAppInboxCacheService,
		WhatsAppGateway,
		WhatsAppProviderManagerService,
		WhatsAppSyncService,
		WhatsAppContactPresenceService,
		WhatsAppPersistDeadLetterService,
		WhatsAppAssignmentService,
		WhatsAppStatusService,
		WhatsAppReportsService,
		WhatsAppStaffPresenceService,
		WhatsAppSchemaService,
		WhatsAppVoiceChangerService,
		WhatsAppVoiceEditorService,
		WhatsAppMediaLibraryService,
		WhatsAppSocialDownloadService,
		WhatsAppStoryService,
		WhatsAppStickersService,
		WhatsAppMessageGroupsService,
		WhatsAppMessageSchedulesService,
		WhatsAppBoardsService,
		WhatsAppMessageSchedulesScheduler,
		WhatsAppAssignmentAlertsService,
		WhatsAppAutoForwardService,
		WhatsAppContactsService,
		WhatsAppPageLockService,
		WhatsAppTypingAttemptsService,
		WhatsAppOnlinePresenceService,
		WhatsAppPresenceWatchService,
		MailService,
		PollinationsWhatsAppImageProvider,
		GeminiWhatsAppImageProvider,
		HuggingFaceWhatsAppImageProvider,
		WhatsAppAiMediaService,
		{
			provide: WHATSAPP_AI_IMAGE_PROVIDERS,
			inject: [
				PollinationsWhatsAppImageProvider,
				GeminiWhatsAppImageProvider,
				HuggingFaceWhatsAppImageProvider,
			],
			useFactory: (
				pollinations: PollinationsWhatsAppImageProvider,
				gemini: GeminiWhatsAppImageProvider,
				huggingface: HuggingFaceWhatsAppImageProvider,
			) => [pollinations, gemini, huggingface],
		},
	],
	exports: [
		TypeOrmModule,
		WhatsAppAccessService,
		WhatsAppAccountsService,
		WhatsAppAuditService,
		WhatsAppGateway,
		WhatsAppProviderManagerService,
		WhatsAppSyncService,
	],
})
export class WhatsAppModule {}
