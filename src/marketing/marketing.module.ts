import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { MarketingAiService } from './ai/marketing-ai.service';
import { AudienceService } from './audience.service';
import { CampaignsService } from './campaigns.service';
import { IntegrationsService } from './integrations.service';
import { MarketingController, MarketingTrackController } from './marketing.controller';
import { MarketingCron } from './marketing.cron';
import { MarketingService } from './marketing.service';
import { MarketingStore } from './marketing.store';
import { langFrom, withLang } from './lang';
import { ResultsService } from './results.service';

/** The marketing manager page. Needs no other module; it only reads the official WhatsApp tables. */
@Module({
	controllers: [MarketingController, MarketingTrackController],
	providers: [MarketingStore, MarketingAiService, MarketingService, IntegrationsService, CampaignsService, ResultsService, AudienceService, MarketingCron],
})
export class MarketingModule implements NestModule {
	/** Every marketing request runs in its own language, read from ?lang= (sent by the web app). */
	configure(consumer: MiddlewareConsumer) {
		consumer.apply((req: any, _res: any, next: () => void) => withLang(langFrom(req.query?.lang), next)).forRoutes(MarketingController);
	}
}
