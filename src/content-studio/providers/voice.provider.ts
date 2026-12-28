import { Injectable } from '@nestjs/common';
import { tokens } from '../cs.arabic';
import { SettingsService } from '../settings.service';
import { tone } from './ffmpeg';
import { GEMINI_VOICE, GeminiClient } from './gemini';
import { call } from './http';
import type { VoiceProvider, VoiceSettings } from './types';

/** API price per 1,000 characters (elevenlabs.io/pricing/api, December 2026). */
const PRICE: [RegExp, number][] = [[/turbo|flash|conversational/, 0.04], [/./, 0.08]];
const NAME = 'ElevenLabs';

@Injectable()
export class ElevenLabsProvider implements VoiceProvider {
	constructor(private readonly settings: SettingsService, private readonly gemini: GeminiClient) {}
	private key() { return this.settings.env('ELEVENLABS_API_KEY'); }
	private base() { return this.settings.env('ELEVENLABS_BASE_URL') || 'https://api.elevenlabs.io'; }
	private headers() { return { 'xi-api-key': this.key() }; }

	/** A voice whose free plan counts requests reads the whole text in one go; it is cut into scenes afterwards. */
	whole(voiceId: string) { return voiceId.startsWith(GEMINI_VOICE); }
	modelFor(voiceId: string, saved: string) { return this.whole(voiceId) ? this.gemini.voiceModel() : /^gemini/.test(saved) ? 'eleven_v4' : saved; }

	health() {
		if (!this.key()) return { name: 'voice', label: this.gemini.live() ? 'Gemini (الصوت)' : 'الصوت', live: this.gemini.live(), keyName: 'GEMINI_API_KEY', note: this.gemini.live() ? 'صوت حقيقي بالعامية المصرية' : 'بيطلع نغمة هادية مكان الصوت' };
		return { name: 'voice', label: 'ElevenLabs (الصوت)', live: true, keyName: 'ELEVENLABS_API_KEY', note: 'صوت حقيقي' };
	}
	price(chars: number, model: string) { return /^gemini/.test(model) ? 0 : (chars / 1000) * PRICE.find(([re]) => re.test(model))![1]; }

	async test() {
		if (!this.key() && this.gemini.live()) return this.gemini.test();
		if (!this.key()) return { ok: false, message: 'مفيش مفتاح على السيرفر. الصوت شغال تجريبي.' };
		const voices = await this.voices();
		return { ok: true, message: `متصل، وعندك ${voices.length} صوت متاح.` };
	}

	async voices() {
		const free = this.gemini.live() ? this.gemini.voices() : [];
		if (!this.key() && free.length) return free;
		if (!this.key()) return [{ id: 'demo-calm', name: 'صوت هادي (تجريبي)', labels: { language: 'ar' }, previewUrl: null, demo: true }, { id: 'demo-warm', name: 'صوت دافي (تجريبي)', labels: { language: 'ar' }, previewUrl: null, demo: true }];
		const out: any[] = [];
		let next = '';
		for (let page = 0; page < 5; page++) {
			const r: any = await (await call(NAME, `${this.base()}/v2/voices?page_size=100&include_total_count=false${next ? `&next_page_token=${encodeURIComponent(next)}` : ''}`, { headers: this.headers() })).json();
			out.push(...(r.voices || []));
			next = r.has_more ? r.next_page_token : '';
			if (!next) break;
		}
		return [...free, ...out.map(v => ({ id: v.voice_id, name: v.name || v.voice_id, labels: v.labels || {}, previewUrl: /^https:\/\//.test(v.preview_url || '') ? v.preview_url : null, demo: false }))];
	}

	async models() {
		if (!this.key() && this.gemini.live()) return [{ id: this.gemini.voiceModel(), name: 'Gemini', arabic: true }];
		if (!this.key()) return [{ id: 'eleven_v4', name: 'Eleven v4 (تجريبي)', arabic: true }];
		const r: any = await (await call(NAME, `${this.base()}/v1/models`, { headers: this.headers() })).json();
		return (r || []).filter((m: any) => m.can_do_text_to_speech).map((m: any) => ({ id: m.model_id, name: m.name || m.model_id, arabic: (m.languages || []).some((l: any) => /^ar/.test(l.language_id || '')) }));
	}

	async speak(input: { text: string; voiceId: string; model: string; settings: VoiceSettings; ideaId?: string | null }) {
		const chars = input.text.length;
		if (this.whole(input.voiceId) && this.gemini.live()) return this.settings.paid({ service: 'gemini', action: 'speech', estimateUsd: 0, ideaId: input.ideaId }, async () => ({ result: { audio: await this.gemini.speak(input.text, input.voiceId, 'Warm, calm narrator speaking natural Egyptian Arabic at an easy pace. Leave a clear silent pause of about one second between paragraphs.'), ext: 'wav', alignment: null, demo: false }, usd: 0, units: { chars } }));
		if (!this.key()) {
			await this.settings.assertRunning();
			const seconds = Math.max(1.2, tokens(input.text).length / 2.35);
			await this.settings.demoCost('elevenlabs', 'speech', this.price(chars, input.model), { chars }, input.ideaId);
			return { audio: await tone(seconds, input.voiceId === 'demo-warm' ? 196 : 247), ext: 'mp3', alignment: null, demo: true };
		}
		return this.settings.paid({ service: 'elevenlabs', action: 'speech', estimateUsd: this.price(chars, input.model), ideaId: input.ideaId }, async () => {
			const r: any = await (await call(NAME, `${this.base()}/v1/text-to-speech/${encodeURIComponent(input.voiceId)}/with-timestamps?output_format=mp3_44100_128`, {
				method: 'POST', once: true, timeoutMs: 90_000, headers: { ...this.headers(), 'Content-Type': 'application/json' },
				// language_code is documented as unsupported on multilingual_v2.
				body: JSON.stringify({ text: input.text, model_id: input.model, ...(/multilingual_v2/.test(input.model) ? {} : { language_code: 'ar' }), voice_settings: { stability: input.settings.stability, similarity_boost: input.settings.similarity, style: input.settings.style, speed: input.settings.speed, use_speaker_boost: true } }),
			})).json();
			const a = r.alignment;
			return { result: { audio: Buffer.from(r.audio_base64, 'base64'), ext: 'mp3', alignment: a ? { characters: a.characters, starts: a.character_start_times_seconds, ends: a.character_end_times_seconds } : null, demo: false }, usd: this.price(chars, input.model), units: { chars } };
		});
	}
}
