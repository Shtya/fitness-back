import { Injectable } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { WeeklyReportService } from './weekly-report.service';

@Injectable()
export class WeeklyReportScheduler {
	constructor(private readonly service: WeeklyReportService) {}

	@Cron(CronExpression.EVERY_MINUTE)
	async handleTick() {
		await this.service.runSchedules(new Date());
	}
}
