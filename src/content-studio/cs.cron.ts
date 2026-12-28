import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { BackupService } from './backup.service';
import { cairoDay } from './cs.dates';
import { GrowthService } from './growth.service';
import { JobsService } from './jobs.service';
import { PublishService } from './publish.service';
import { TelegramService } from './telegram.service';

const zone = { timeZone: 'Africa/Cairo' };
/** Runs only where the queue worker runs, so a second server or a laptop never acts twice. */
@Injectable()
export class ContentStudioCron {
	private readonly logger = new Logger('ContentStudioCron');
	private busy = new Set<string>();
	constructor(private readonly jobs: JobsService, private readonly publish: PublishService, private readonly growth: GrowthService, private readonly telegram: TelegramService, private readonly backup: BackupService) {}

	private async safe(name: string, work: () => Promise<any>) {
		if (!this.jobs.enabled() || this.busy.has(name)) return;
		this.busy.add(name);
		try { await work(); } catch (error: any) { this.logger.warn(`${name}: ${error?.message}`); } finally { this.busy.delete(name); }
	}
	@Cron('* * * * *') due() { return this.safe('due', () => this.publish.due()); }
	@Cron('*/5 * * * *') sync() { return this.safe('sync', () => this.publish.sync()); }
	@Cron('0 8 * * *', zone) morning() { return this.safe('morning', () => this.telegram.morning(cairoDay())); }
	@Cron('30 5 * * *', zone) metrics() { return this.safe('metrics', () => this.growth.sync()); }
	@Cron('0 7 * * 6', zone) weekly() { return this.safe('weekly', () => this.growth.report()); }
	@Cron('30 3 * * *', zone) nightly() { return this.safe('backup', () => this.backup.nightly()); }
}
