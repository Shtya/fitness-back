import { Logger, Module, OnModuleInit } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { RedisModule } from '../redis/redis.module';
import { AiFreeModule } from '../ai-free/ai-free.module';
import {
	FitnessLead,
	FitnessLeadsCredential,
	FitnessLeadsJob,
} from './entities/fitness-leads.entity';
import { FitnessLeadsController } from './fitness-leads.controller';
import { FitnessLeadsService } from './fitness-leads.service';
import { FitnessLeadsCredentialsService } from './fitness-leads-credentials.service';
import { FitnessGooglePlacesService } from './fitness-google-places.service';
import { FitnessOsmService } from './fitness-osm.service';
import { FitnessWebsiteEnrichService } from './fitness-website-enrich.service';
import { FitnessEmailProvidersService } from './fitness-email-providers.service';

/**
 * The live database may run with synchronize off: add the newer columns at boot (additive, safe to repeat).
 * Same statements as migrations/20261228_lead_scout_large_searches.sql.
 */
export const LEAD_SCOUT_COLUMNS = [
	`ALTER TABLE fitness_leads_jobs ADD COLUMN IF NOT EXISTS all_cities boolean NOT NULL DEFAULT false`,
	`ALTER TABLE fitness_leads_jobs ADD COLUMN IF NOT EXISTS google_requests integer NOT NULL DEFAULT 0`,
	`ALTER TABLE fitness_leads_jobs ADD COLUMN IF NOT EXISTS stopped_by_user boolean NOT NULL DEFAULT false`,
	`ALTER TABLE fitness_leads ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now()`,
];

@Module({
	imports: [
		ConfigModule,
		RedisModule,
		AiFreeModule,
		TypeOrmModule.forFeature([FitnessLead, FitnessLeadsJob, FitnessLeadsCredential]),
	],
	controllers: [FitnessLeadsController],
	providers: [
		FitnessLeadsService,
		FitnessLeadsCredentialsService,
		FitnessGooglePlacesService,
		FitnessOsmService,
		FitnessWebsiteEnrichService,
		FitnessEmailProvidersService,
	],
	exports: [FitnessLeadsService],
})
export class FitnessLeadsModule implements OnModuleInit {
	constructor(private readonly dataSource: DataSource) {}

	async onModuleInit() {
		try {
			for (const sql of LEAD_SCOUT_COLUMNS) await this.dataSource.query(sql);
		} catch (error: any) {
			new Logger(FitnessLeadsModule.name).warn(`Lead Scout columns not ensured: ${error?.message || error}`);
		}
	}
}
