import { Injectable } from '@nestjs/common';
import { SettingsService } from '../settings.service';
import { call } from './http';
import { ProviderError } from './types';

const NAME = 'Gemini';
/** A few of the ready voices. All of them speak every supported language, Egyptian Arabic included. */
const VOICES: [string, string][] = [['Charon', 'هادي وواضح'], ['Sulafat', 'دافي'], ['Achird', 'ودود'], ['Algieba', 'ناعم'], ['Gacrux', 'ناضج'], ['Vindemiatrix', 'رقيق'], ['Sadaltager', 'واثق'], ['Kore', 'ثابت']];
export const GEMINI_VOICE = 'gemini:';

/** Google's Interactions API (aistudio.google.com/docs), read December 2026. Text and speech both have a free tier. */
@Injectable()
export class GeminiClient {
	constructor(private readonly settings: SettingsService) {}
	private key() { return this.settings.env('CONTENT_STUDIO_GEMINI_API_KEY') || this.settings.env('GEMINI_API_KEY'); }
	live() { return Boolean(this.key()); }
	textModel() { return this.settings.env('CONTENT_STUDIO_GEMINI_MODEL') || 'gemini-3.8-flash'; }
	voiceModel() { return this.settings.env('CONTENT_STUDIO_GEMINI_VOICE_MODEL') || 'gemini-3.8-flash-tts'; }
	voices() { return VOICES.map(([id, note]) => ({ id: `${GEMINI_VOICE}${id}`, name: `${id} (${note})`, labels: { language: 'ar-EG' }, previewUrl: null, demo: false })); }

	private async send(body: any, timeoutMs: number): Promise<any[]> {
		const base = this.settings.env('GEMINI_BASE_URL') || 'https://generativelanguage.googleapis.com';
		const r: any = await (await call(NAME, `${base}/v1beta/interactions`, { method: 'POST', tries: 2, timeoutMs, headers: { 'x-goog-api-key': this.key(), 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
		return (r?.steps || []).filter((s: any) => !s.type || s.type === 'model_output').flatMap((s: any) => s.content || []);
	}

	async text(prompt: string, schema: any): Promise<string> {
		const parts = await this.send({ model: this.textModel(), input: [{ type: 'user_input', content: [{ type: 'text', text: prompt }] }], response_format: { type: 'text', mime_type: 'application/json', schema } }, 120_000);
		return parts.filter(p => typeof p.text === 'string').map(p => p.text).join('');
	}

	async speak(text: string, voiceId: string, style: string): Promise<Buffer> {
		const parts = await this.send({
			model: this.voiceModel(), input: [{ type: 'user_input', content: [{ type: 'text', text, annotations: [{ type: 'speech_metadata', style }] }] }],
			response_format: { type: 'audio' }, generation_config: { speech_config: [{ voice: voiceId.slice(GEMINI_VOICE.length) }] },
		}, 180_000);
		const data = parts.find(p => typeof p.data === 'string')?.data;
		if (!data) throw new ProviderError(NAME, 'Gemini ماطلعش صوت المرة دي. جرّب تاني.', { retry: true });
		return Buffer.from(data, 'base64');
	}

	async test() {
		const base = this.settings.env('GEMINI_BASE_URL') || 'https://generativelanguage.googleapis.com';
		await call(NAME, `${base}/v1beta/models/${encodeURIComponent(this.textModel())}`, { headers: { 'x-goog-api-key': this.key() } });
		return { ok: true, message: `متصل، والموديل ${this.textModel()} متاح.` };
	}
}
