import { Module } from '@nestjs/common';
import { BackupService } from './backup.service';
import { ContentStudioController, OliveWaitlistController } from './content-studio.controller';
import { ContentStudioCron } from './cs.cron';
import { CsStore } from './cs.store';
import { FilesService } from './files.service';
import { FlowService } from './flow.service';
import { GrowthService } from './growth.service';
import { IdeasService } from './ideas.service';
import { JobsService } from './jobs.service';
import { LaunchService } from './launch.service';
import { MediaService } from './media.service';
import { PipelineService } from './pipeline.service';
import { ResearchService } from './research.service';
import { GeminiClient } from './providers/gemini';
import { MetaProvider } from './providers/meta.provider';
import { OwnService } from './own.service';
import { NotifyService } from './notify.service';
import { ClaudeProvider } from './providers/ai.provider';
import { MediaProviders } from './providers/media.provider';
import { BufferProvider } from './providers/publish.provider';
import { LocalRenderProvider } from './providers/render.provider';
import { ElevenLabsProvider } from './providers/voice.provider';
import { PublishService } from './publish.service';
import { QuranService } from './quran.service';
import { ScriptsService } from './scripts.service';
import { SeedService } from './seed.service';
import { SettingsService } from './settings.service';
import { SourcesService } from './sources.service';
import { StudioService } from './studio.service';
import { TelegramService } from './telegram.service';
import { VideoService } from './video.service';
import { VoiceService } from './voice.service';

export const CS_PROVIDERS = [CsStore, SettingsService, FlowService, QuranService, FilesService, NotifyService, JobsService, GeminiClient, ClaudeProvider, ElevenLabsProvider, MediaProviders, BufferProvider, MetaProvider, LocalRenderProvider, IdeasService, ScriptsService, SourcesService, VoiceService, MediaService, VideoService, PublishService, OwnService, ResearchService, PipelineService, GrowthService, LaunchService, BackupService, StudioService, TelegramService, SeedService, ContentStudioCron];

/** The content studio of the olive oil brand. Stands alone: no other module uses it and it changes no other table. */
@Module({ controllers: [ContentStudioController, OliveWaitlistController], providers: CS_PROVIDERS })
export class ContentStudioModule {}
