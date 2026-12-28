import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { CsStore } from './cs.store';
import { cairoLocal } from './cs.dates';
import { FlowService } from './flow.service';
import { IdeasService } from './ideas.service';
import { JobsService } from './jobs.service';
import { NotifyService } from './notify.service';
import { PLATFORM_NAMES } from './publish.service';
import { SettingsService } from './settings.service';
import { StudioService } from './studio.service';

const BOT = { id: 'telegram', name: 'بوت تليجرام', role: 'telegram' };

@Injectable()
export class TelegramService implements OnApplicationBootstrap, OnApplicationShutdown {
	private readonly logger = new Logger('ContentStudioTelegram');
	private closing = false;
	constructor(private readonly store: CsStore, private readonly settings: SettingsService, private readonly notify: NotifyService, private readonly ideas: IdeasService, private readonly studio: StudioService, private readonly jobs: JobsService, private readonly flow: FlowService) {}

	onApplicationBootstrap() { if (this.notify.live() && this.jobs.enabled()) void this.loop(); }
	onApplicationShutdown() { this.closing = true; }

	private async loop() {
		while (!this.closing) {
			try { await this.poll(25); } catch (error: any) { this.logger.warn(`Polling: ${error?.message}`); await new Promise(r => setTimeout(r, 15_000).unref?.()); }
		}
	}

	/** The offset is saved after each message, so a restart never adds an idea twice. */
	async poll(wait = 0) {
		const offset = (await this.settings.internal('telegram'))?.offset || 0;
		const updates: any[] = (await this.notify.api('getUpdates', { offset, timeout: wait, allowed_updates: ['message'] }, (wait + 15) * 1000)) || [];
		for (const u of updates) {
			await this.settings.raw('telegram', { offset: u.update_id + 1 });
			await this.handle(u.message).catch(e => this.logger.warn(`Message: ${e?.message}`));
		}
		return updates.length;
	}

	/** Anyone else gets no answer at all, so the bot does not even show that it works. */
	async handle(message: any) {
		if (!message || String(message.chat?.id) !== this.notify.chat() || message.chat?.type !== 'private') return null;
		const text = String(message.text || '').trim();
		if (!text) return this.notify.send('reply', 'ابعت الفكرة كنص، وأنا أحطها في بنك الأفكار.');
		if (/^\/start/.test(text)) return this.notify.send('reply', 'أهلا بيك. ابعت أي فكرة وهتدخل بنك الأفكار. اكتب /today عشان ملخص النهارده.');
		if (/^\/today/.test(text)) return this.notify.send('digest', await this.summary());
		if (text.startsWith('/')) return this.notify.send('reply', 'الأمر ده مش موجود. ابعت الفكرة كنص عادي.');
		const [title, ...rest] = text.split('\n');
		const long = title.length > 200;
		const { idea, similar } = await this.ideas.create(BOT, { title: title.slice(0, 200), description: (long ? text : rest.join('\n')).slice(0, 2000) || null });
		await this.store.update('cs_ideas', { id: idea.id }, { origin: 'telegram' });
		await this.flow.settle(idea.id);
		return this.notify.send('reply', `✅ دخلت بنك الأفكار: ${idea.title}${similar.length ? `\n⚠️ شبه فكرة موجودة: ${similar[0].title}` : ''}`, idea.id);
	}

	async summary() {
		const h = await this.studio.home();
		const lines = [`☀️ شغل النهارده (${h.hijri})`, `• مستني موافقتك: ${h.waiting.length}`, ...h.waiting.slice(0, 5).map(w => `   - ${w.title} (${w.stage === 'script_review' ? 'نص' : 'فيديو'})`), `• هينزل النهارده: ${h.posts.length}`, ...h.posts.slice(0, 6).map(p => `   - ${cairoLocal(p.scheduled_at).slice(11)} ${PLATFORM_NAMES[p.platform]}: ${p.title}`), `• فشل: ${h.failed.length + h.unknown.length}`, `• المخزون: ${h.stock.count} فيديو (${h.stock.days} يوم)${h.stock.low ? ' ⚠️ أقل من المطلوب' : ''}`, `• المصروف الشهر ده: ${h.spending.month.toFixed(2)}$ من ${h.spending.monthlyUsd}$`];
		if (h.emergency) lines.push('🛑 إيقاف الطوارئ شغال.');
		return lines.join('\n');
	}
	async morning(day: string) { return this.notify.send('digest', await this.summary(), null, `digest:${day}`); }
}
