import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AiModule } from '../ai/ai.module';
import { FacebookEngagementModule } from '../facebook-engagement/facebook-engagement.module';
import { NotificationModule } from '../notification/notification.module';
import { FacebookPlatform } from './platforms/facebook.platform';
import { SocialController } from './social.controller';
import { SOCIAL_ENTITIES } from './social.entity';
import { SocialLogins } from './social.logins';
import { SocialService } from './social.service';
import { SocialWorker } from './social.worker';

@Module({
	imports: [ConfigModule, AiModule, FacebookEngagementModule, NotificationModule, TypeOrmModule.forFeature(SOCIAL_ENTITIES)],
	controllers: [SocialController],
	providers: [FacebookPlatform, SocialService, SocialLogins, SocialWorker],
})
export class SocialModule {}
