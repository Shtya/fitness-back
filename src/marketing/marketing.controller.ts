import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { UserRole } from '../../entities/global.entity';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guard/jwt-auth.guard';
import { RolesGuard } from '../auth/guard/roles.guard';
import { MarketingAiService } from './ai/marketing-ai.service';
import { AudienceService } from './audience.service';
import { CampaignsService } from './campaigns.service';
import { IntegrationsService } from './integrations.service';
import { checkContent } from './logic/content-check';
import { MarketingService } from './marketing.service';
import { MarketingStore } from './marketing.store';
import { ResultsService } from './results.service';

/** Every request works on the caller's own workspace and its open project. Bodies are checked in the services. */
@Controller('marketing')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN)
export class MarketingController {
	constructor(
		private readonly marketing: MarketingService,
		private readonly campaigns: CampaignsService,
		private readonly results: ResultsService,
		private readonly audience: AudienceService,
		private readonly integrations: IntegrationsService,
		private readonly ai: MarketingAiService,
		private readonly store: MarketingStore,
	) {}

	private c(req: any) {
		return this.marketing.ctx(req.user);
	}

	@Get('overview') async overview(@Req() req: any) {
		return this.results.overview(await this.c(req));
	}
	@Get('jobs') async jobs(@Req() req: any) {
		return this.marketing.jobs(await this.c(req));
	}

	/* Project and research */
	@Post('projects') async createProject(@Req() req: any, @Body() body: any) {
		return this.marketing.createProject(await this.c(req), body?.name);
	}
	@Post('projects/reset-demo') async resetDemo(@Req() req: any) {
		return this.marketing.resetDemo(await this.c(req));
	}
	@Post('projects/:id/open') @HttpCode(200) async openProject(@Req() req: any, @Param('id') id: string) {
		return this.marketing.openProject(await this.c(req), id);
	}
	@Put('project') async saveBrief(@Req() req: any, @Body() body: any) {
		return this.marketing.saveBrief(await this.c(req), body);
	}
	@Get('research') async research(@Req() req: any) {
		return this.marketing.research(await this.c(req));
	}
	@Post('research') async addResearch(@Req() req: any, @Body() body: any) {
		return this.marketing.addResearch(await this.c(req), body);
	}
	@Post('research/run') async runResearch(@Req() req: any) {
		return this.marketing.startResearch(await this.c(req));
	}
	@Post('research/analyse-ad') @HttpCode(200) async analyseAd(@Req() req: any, @Body() body: any) {
		return this.marketing.analyseAd(await this.c(req), body?.text);
	}
	@Delete('research/:id') @HttpCode(204) async deleteResearch(@Req() req: any, @Param('id') id: string) {
		await this.store.remove('mkt_research_items', (await this.c(req)).workspace.id, id);
	}

	/* Plan */
	@Get('strategy') async strategy(@Req() req: any) {
		return this.marketing.strategies(await this.c(req));
	}
	@Post('strategy/generate') async generateStrategy(@Req() req: any, @Body() body: any) {
		return this.marketing.generateStrategy(await this.c(req), body?.part);
	}
	@Post('strategy/template') async templateStrategy(@Req() req: any) {
		return this.marketing.templateStrategy(await this.c(req));
	}
	@Put('strategy') async editStrategy(@Req() req: any, @Body() body: any) {
		return this.marketing.editStrategy(await this.c(req), body);
	}
	@Post('strategy/:id/restore') async restoreStrategy(@Req() req: any, @Param('id') id: string) {
		return this.marketing.restoreStrategy(await this.c(req), id);
	}
	@Get('tasks') async tasks(@Req() req: any) {
		return this.marketing.tasks(await this.c(req));
	}
	@Patch('tasks/:id') async setTask(@Req() req: any, @Param('id') id: string, @Body() body: any) {
		return this.marketing.setTask(await this.c(req), id, body?.done === true);
	}

	/* Content */
	@Get('content') async content(@Req() req: any) {
		return (await this.marketing.content(await this.c(req))).map(item => ({ ...item, checks: checkContent(item as any) }));
	}
	@Post('content') async createContent(@Req() req: any, @Body() body: any) {
		return this.marketing.createContent(await this.c(req), body);
	}
	@Post('content/generate') async generateContent(@Req() req: any, @Body() body: any) {
		return this.marketing.generateContent(await this.c(req), body);
	}
	@Patch('content/:id') async editContent(@Req() req: any, @Param('id') id: string, @Body() body: any) {
		return this.marketing.editContent(await this.c(req), id, body);
	}
	@Post('content/:id/move') @HttpCode(200) async moveContent(@Req() req: any, @Param('id') id: string, @Body() body: any) {
		return this.marketing.moveContent(await this.c(req), id, body?.to, body?.when);
	}
	@Post('content/:id/publish') @HttpCode(200) async publish(@Req() req: any, @Param('id') id: string, @Body() body: any) {
		return this.audience.publish(await this.c(req), id, body);
	}
	@Delete('content/:id') @HttpCode(204) async deleteContent(@Req() req: any, @Param('id') id: string) {
		await this.store.remove('mkt_content_items', (await this.c(req)).workspace.id, id);
	}

	/* Campaigns */
	@Get('campaigns') async listCampaigns(@Req() req: any) {
		return this.campaigns.list(await this.c(req));
	}
	@Post('campaigns') async createCampaign(@Req() req: any, @Body() body: any) {
		return this.campaigns.save(await this.c(req), body);
	}
	@Post('campaigns/stop-all') @HttpCode(200) async stopAll(@Req() req: any) {
		return this.campaigns.stopAll(await this.c(req));
	}
	@Put('campaigns/:id') async editCampaign(@Req() req: any, @Param('id') id: string, @Body() body: any) {
		return this.campaigns.save(await this.c(req), body, id);
	}
	@Delete('campaigns/:id') @HttpCode(204) async deleteCampaign(@Req() req: any, @Param('id') id: string) {
		await this.campaigns.remove(await this.c(req), id);
	}
	@Get('campaigns/:id/checks') async checks(@Req() req: any, @Param('id') id: string) {
		return this.campaigns.checks(await this.c(req), id);
	}
	@Post('campaigns/:id/create-paused') @HttpCode(200) async createPaused(@Req() req: any, @Param('id') id: string) {
		return this.campaigns.createPaused(await this.c(req), id);
	}
	@Post('campaigns/:id/pause') @HttpCode(200) async pause(@Req() req: any, @Param('id') id: string) {
		return this.campaigns.pause(await this.c(req), id);
	}
	@Post('campaigns/:id/propose') async propose(@Req() req: any, @Param('id') id: string, @Body() body: any) {
		return this.campaigns.propose(await this.c(req), id, body?.action === 'budget' ? 'budget' : 'launch', body);
	}
	@Post('approvals/:id/approve') @HttpCode(200) async approve(@Req() req: any, @Param('id') id: string) {
		return this.campaigns.approve(await this.c(req), id);
	}
	@Post('approvals/:id/reject') @HttpCode(200) async reject(@Req() req: any, @Param('id') id: string) {
		return this.campaigns.reject(await this.c(req), id);
	}

	/* Results */
	@Get('results') async getResults(@Req() req: any, @Query('days') days: string) {
		const c = await this.c(req);
		const [results, recommendations, notes] = await Promise.all([this.results.results(c, days), this.results.recommendations(c), this.results.notes(c)]);
		return { ...results, recommendations, notes };
	}
	@Post('results/sync') @HttpCode(200) async sync(@Req() req: any) {
		return this.results.sync(await this.c(req));
	}
	@Post('results/report') async report(@Req() req: any) {
		return this.results.weeklyReport(await this.c(req));
	}
	@Post('results/notes') async addNote(@Req() req: any, @Body() body: any) {
		return this.results.addNote(await this.c(req), body);
	}
	@Post('recommendations/:id') @HttpCode(200) async decide(@Req() req: any, @Param('id') id: string, @Body() body: any) {
		return this.results.decide(await this.c(req), id, body);
	}

	/* Customers */
	@Get('leads') async leads(@Req() req: any) {
		return this.audience.leads(await this.c(req));
	}
	@Post('leads') async addLead(@Req() req: any, @Body() body: any) {
		return this.audience.addLead(await this.c(req), body);
	}
	@Post('leads/import-whatsapp') @HttpCode(200) async importWhatsapp(@Req() req: any) {
		return this.audience.importWhatsapp(await this.c(req));
	}
	@Patch('leads/:id') async editLead(@Req() req: any, @Param('id') id: string, @Body() body: any) {
		return this.audience.editLead(await this.c(req), id, body);
	}
	@Post('leads/:id/move') @HttpCode(200) async moveLead(@Req() req: any, @Param('id') id: string, @Body() body: any) {
		return this.audience.moveLead(await this.c(req), id, body);
	}
	@Post('leads/:id/consent') async consent(@Req() req: any, @Param('id') id: string, @Body() body: any) {
		return this.audience.consent(await this.c(req), id, body);
	}
	@Post('leads/:id/reply') @HttpCode(200) async reply(@Req() req: any, @Param('id') id: string, @Body() body: any) {
		return this.audience.suggestReply(await this.c(req), id, body);
	}
	@Get('leads/:id/events') async leadEvents(@Req() req: any, @Param('id') id: string) {
		return this.audience.leadEvents(await this.c(req), id);
	}
	@Delete('leads/:id') @HttpCode(204) async deleteLead(@Req() req: any, @Param('id') id: string) {
		await this.audience.deleteLead(await this.c(req), id);
	}

	/* Connections and settings */
	@Get('connections') async connections(@Req() req: any) {
		const c = await this.c(req);
		const [list, tracking, usage] = await Promise.all([this.integrations.list(c), this.audience.tracking(c), this.ai.usage(c.workspace.id)]);
		return { ...list, tracking, usage, settings: c.settings };
	}
	@Put('connections/:provider') async saveConnection(@Req() req: any, @Param('provider') provider: string, @Body() body: any) {
		return this.integrations.save(await this.c(req), provider, body);
	}
	@Post('connections/:provider/test') @HttpCode(200) async testConnection(@Req() req: any, @Param('provider') provider: string) {
		return this.integrations.test(await this.c(req), provider);
	}
	@Post('connections/meta/write') @HttpCode(200) async setWrite(@Req() req: any, @Body() body: any) {
		return this.integrations.setWrite(await this.c(req), body?.enabled === true);
	}
	@Delete('connections/:provider') async disconnect(@Req() req: any, @Param('provider') provider: string) {
		return this.integrations.disconnect(await this.c(req), provider);
	}
	@Get('instagram/limit') async instagramLimit(@Req() req: any) {
		return this.audience.instagramLimit(await this.c(req));
	}
	@Put('settings') async settings(@Req() req: any, @Body() body: any) {
		return this.marketing.saveSettings(await this.c(req), body);
	}
	@Get('audit') async audit(@Req() req: any) {
		return this.store.auditLog((await this.c(req)).workspace.id, 100);
	}
	@Post('seo') @HttpCode(200) async seo(@Req() req: any, @Body() body: any) {
		return this.audience.seo(await this.c(req), body?.url);
	}

	/* Lessons and the assistant */
	@Get('lessons') async lessons(@Req() req: any) {
		return this.marketing.lessons(await this.c(req));
	}
	@Put('lessons/:id') async saveLesson(@Req() req: any, @Param('id') id: string, @Body() body: any) {
		return this.marketing.saveLesson(await this.c(req), id, body);
	}
	@Post('ask') @HttpCode(200) async ask(@Req() req: any, @Body() body: any) {
		const c = await this.c(req);
		return this.marketing.ask(c, body, await this.results.facts(c));
	}
}

/** Public: the owner's website reports visits and sales here, using the project's public key. */
@Controller('marketing-track')
export class MarketingTrackController {
	constructor(private readonly audience: AudienceService) {}

	@Post(':key') @HttpCode(204) async track(@Param('key') key: string, @Body() body: any, @Req() req: any) {
		await this.audience.track(key, body, { ip: String(req.ip || ''), userAgent: String(req.headers?.['user-agent'] || '').slice(0, 500) }).catch((): null => null);
	}
}
