import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { CampaignsService } from './campaigns.service';
import { IntegrationsService } from './integrations.service';
import { todayIn } from './logic/guard';
import { Ctx, MarketingService } from './marketing.service';
import { MarketingStore } from './marketing.store';
import { ResultsService } from './results.service';

@Injectable()
export class MarketingCron {
	private readonly logger = new Logger(MarketingCron.name);
	private busy = false;

	constructor(
		private readonly store: MarketingStore,
		private readonly marketing: MarketingService,
		private readonly integrations: IntegrationsService,
		private readonly campaigns: CampaignsService,
		private readonly results: ResultsService,
	) {}

	/** Real projects whose workspace has a connected platform. */
	private async contexts(where = `status <> 'disconnected' AND secrets IS NOT NULL`): Promise<Ctx[]> {
		const rows = await this.store.sql(`SELECT p.id, p.workspace_id FROM mkt_projects p WHERE p.is_demo = false AND EXISTS (SELECT 1 FROM mkt_integrations i WHERE i.workspace_id = p.workspace_id AND ${where})`);
		const out: Ctx[] = [];
		for (const row of rows) {
			const workspace = await this.store.one('mkt_workspaces', { id: row.workspace_id });
			const project = await this.store.one('mkt_projects', { id: row.id });
			if (workspace && project) out.push(this.marketing.contextFor(workspace.owner_user_id, workspace, project));
		}
		return out;
	}

	@Cron('15 6 * * *', { timeZone: 'Africa/Cairo' })
	async daily() {
		for (const c of await this.contexts()) await this.results.sync(c).catch(error => this.logger.warn(`Daily sync failed: ${error?.message}`));
	}

	/** A second line of defence: if real spending passes a cap, everything this page started is paused. */
	@Cron('*/30 * * * *')
	async guardSpend() {
		if (this.busy) return;
		this.busy = true;
		try {
			const seen = new Set<string>();
			for (const c of await this.contexts(`i.provider = 'meta' AND i.secrets IS NOT NULL AND i.write_enabled = true`)) {
				if (seen.has(c.workspace.id)) continue;
				seen.add(c.workspace.id);
				await this.checkWorkspace(c).catch(error => this.logger.warn(`Spend check failed: ${error?.message}`));
			}
		} finally {
			this.busy = false;
		}
	}

	private async checkWorkspace(c: Ctx) {
		const [running] = await this.store.sql(`SELECT 1 FROM mkt_campaigns WHERE workspace_id = $1 AND provider = 'meta' AND status IN ('active', 'launching') LIMIT 1`, [c.workspace.id]);
		if (!running) return;
		const meta = await this.integrations.meta(c);
		const { timezone } = await meta.account();
		const today = todayIn(timezone || c.settings.timezone);
		const spentToday = (await meta.metrics(today, today)).reduce((sum, r) => sum + r.spend_minor, 0);
		const spentMonth = await meta.spentThisMonthMinor();
		const { dailyCapMinor, monthlyCapMinor } = c.settings;
		if ((dailyCapMinor && spentToday > dailyCapMinor) || (monthlyCapMinor && spentMonth > monthlyCapMinor)) {
			this.logger.warn(`Workspace ${c.workspace.id} passed its spending cap. Pausing its campaigns.`);
			await this.campaigns.stopAll(c, 'spend-guard');
		}
	}
}
