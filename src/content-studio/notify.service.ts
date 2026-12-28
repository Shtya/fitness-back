import { Injectable, Logger } from '@nestjs/common';
import { CsStore } from './cs.store';
import { call } from './providers/http';
import { SettingsService } from './settings.service';

/** Telegram through its official Bot API. Without a token every message is only written down as a demo. */
@Injectable()
export class NotifyService {
	private readonly logger = new Logger('ContentStudioTelegram');
	constructor(private readonly store: CsStore, private readonly settings: SettingsService) {}

	token() { return this.settings.env('CONTENT_STUDIO_TELEGRAM_BOT_TOKEN'); }
	chat() { return this.settings.env('CONTENT_STUDIO_TELEGRAM_CHAT_ID'); }
	live() { return Boolean(this.token() && this.chat()); }
	health() { return { name: 'telegram', label: 'تليجرام (تنبيهات وأفكار)', live: this.live(), keyName: 'CONTENT_STUDIO_TELEGRAM_BOT_TOKEN + CONTENT_STUDIO_TELEGRAM_CHAT_ID', note: this.live() ? 'بيرد على الـchat ID بتاعك بس' : 'الرسايل بتتسجل هنا بس' }; }

	/** The address holds the token, so errors are rebuilt without it. */
	async api(method: string, body: any, timeoutMs = 20_000): Promise<any> {
		const base = this.settings.env('TELEGRAM_API_BASE_URL') || 'https://api.telegram.org';
		const r: any = await (await call('تليجرام', `${base}/bot${this.token()}/${method}`, { method: 'POST', once: method === 'sendMessage', tries: 1, timeoutMs, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
		return r.result;
	}

	async test() {
		if (!this.live()) return { ok: false, message: 'ناقص التوكن أو الـchat ID على السيرفر. التنبيهات بتتسجل هنا بس.' };
		const me = await this.api('getMe', {});
		return { ok: true, message: `متصل بالبوت @${me.username}.` };
	}

	/** Never throws: a lost message must not break the work it reports on. */
	async send(kind: string, body: string, ideaId: string | null = null, dedupe: string | null = null) {
		const row = await this.store.insertOnce('cs_notifications', { kind, body: body.slice(0, 3500), idea_id: ideaId, dedupe, status: this.live() ? 'sending' : 'demo' });
		if (!row || !this.live()) return row;
		try {
			await this.api('sendMessage', { chat_id: this.chat(), text: body.slice(0, 3500), link_preview_options: { is_disabled: true } });
			await this.store.update('cs_notifications', { id: row.id }, { status: 'sent' });
		} catch (error: any) {
			this.logger.warn(`Message not sent: ${error?.message}`);
			await this.store.update('cs_notifications', { id: row.id }, { status: 'failed', error: String(error?.message || '').slice(0, 300) });
		}
		return row;
	}
}
