import { Module } from '@nestjs/common';
import { MarketingAiService } from './ai/marketing-ai.service';
import { AudienceService } from './audience.service';
import { CampaignsService } from './campaigns.service';
import { IntegrationsService } from './integrations.service';
import { MarketingController, MarketingTrackController } from './marketing.controller';
import { MarketingCron } from './marketing.cron';
import { MarketingService } from './marketing.service';
import { MarketingStore } from './marketing.store';
import { ResultsService } from './results.service';

/** The marketing manager page. Needs no other module; it only reads the official WhatsApp tables. */
@Module({
	controllers: [MarketingController, MarketingTrackController],
	providers: [MarketingStore, MarketingAiService, MarketingService, IntegrationsService, CampaignsService, ResultsService, AudienceService, MarketingCron],
})
export class MarketingModule {}
