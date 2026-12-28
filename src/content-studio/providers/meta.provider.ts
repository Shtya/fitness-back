import { Injectable } from '@nestjs/common';
import { openAsBlob, statSync } from 'fs';
import { SettingsService } from '../settings.service';
import { call } from './http';
import { ProviderError } from './types';

const V = 'v27.0';
export type MetaPage = { id: string; name: string; token: string; ig: { id: string; username: string } | null };
type Send = { platform: string; file: string; caption: string; aiLabel: boolean; /** Upload started by an earlier try. */ asset: string | null; keep: (asset: string) => Promise<unknown> };
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/**
 * Posts straight to the owner's own Facebook Page and its linked Instagram account through Meta's
 * official API (developers.facebook.com, read December 2026). One upload has one number on Meta's
 * side, so a repeated try asks about that number first and can never make a second post.
 */
@Injectable()
export class MetaProvider {
	/** Milliseconds between two looks at a video Meta is still preparing. */
	pause = 5000;
	constructor(private readonly settings: SettingsService) {}
	private token() { return this.settings.env('CONTENT_STUDIO_META_TOKEN'); }
	private pageId() { return this.settings.env('CONTENT_STUDIO_META_PAGE_ID'); }
	private igId() { return this.settings.env('CONTENT_STUDIO_META_IG_ID'); }
	private graph() { return `${this.settings.env('META_GRAPH_URL') || 'https://graph.facebook.com'}/${V}`; }
	private uploads() { return this.settings.env('META_UPLOAD_URL') || 'https://rupload.facebook.com'; }

	can(platform: string) { return Boolean(this.token() && (platform === 'facebook' ? this.pageId() : platform === 'instagram' ? this.igId() : '')); }
	account(platform: string) { return this.settings.env(platform === 'facebook' ? 'CONTENT_STUDIO_META_PAGE_NAME' : 'CONTENT_STUDIO_META_IG_NAME'); }
	health() {
		const on = this.can('facebook');
		return { name: 'meta', label: 'Facebook وInstagram (نشر مباشر)', live: on, keyName: 'CONTENT_STUDIO_META_TOKEN', note: on ? `صفحة ${this.account('facebook') || this.pageId()}${this.can('instagram') ? ` وإنستجرام ${this.account('instagram')}` : '، ومفيش حساب إنستجرام مربوط بيها'}` : 'بينزل الفيديو على صفحتك على طول' };
	}

	private async api(service: string, method: string, path: string, body?: any, o: { token?: string; once?: boolean } = {}): Promise<any> {
		const r = await call(service, `${this.graph()}/${path}`, { method, once: o.once, timeoutMs: 45_000, headers: { Authorization: `Bearer ${o.token || this.token()}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
		return r.json();
	}

	/** The pages behind a token. A person's or a system user's token lists them; a page's own token is one page. */
	async pages(token: string): Promise<MetaPage[]> {
		const fields = 'id,name,access_token,instagram_business_account{id,username}';
		const row = (p: any, own: string): MetaPage => ({ id: String(p.id), name: String(p.name || ''), token: own, ig: p.instagram_business_account?.id ? { id: String(p.instagram_business_account.id), username: String(p.instagram_business_account.username || '') } : null });
		const list = await this.api('Facebook', 'GET', `me/accounts?limit=100&fields=${encodeURIComponent(fields)}`, null, { token }).catch((e: any) => { if (e?.opts?.status === 400) return null; throw e; });
		if (list?.data?.length) return list.data.filter((p: any) => p.access_token).map((p: any) => row(p, p.access_token));
		const me = await this.api('Facebook', 'GET', 'me?fields=id,name,category,instagram_business_account%7Bid,username%7D', null, { token }).catch((e: any) => { if (e?.opts?.status === 400 && list) return null; throw e; });
		return me?.id && me.category ? [row(me, token)] : [];
	}

	async test() {
		if (!this.can('facebook')) return { ok: false, message: 'صفحتك لسه مش متوصلة.' };
		const p = await this.api('Facebook', 'GET', `${this.pageId()}?fields=id,name`);
		return { ok: true, message: `متصل بصفحة ${p.name}${this.can('instagram') ? ` وحساب إنستجرام ${this.account('instagram')}` : '. مفيش حساب إنستجرام احترافي مربوط بالصفحة'}.` };
	}

	private async put(service: string, url: string, file: string) {
		const r: any = await (await call(service, url, { method: 'POST', tries: 2, timeoutMs: 300_000, headers: { Authorization: `OAuth ${this.token()}`, offset: '0', file_size: String(statSync(file).size) }, body: await openAsBlob(file) })).json();
		if (!r?.success) throw new ProviderError(service, `${service} ماستلمش ملف الفيديو. جرّب تاني.`, { retry: true });
	}

	/** Returns once Meta says the post is out. Throws a "retry" while it is still being prepared. */
	send(i: Send): Promise<{ id: string; url: string | null }> { return i.platform === 'facebook' ? this.reel(i) : this.instagram(i); }

	private async reel(i: Send) {
		const F = 'Facebook', page = this.pageId();
		const look = async (id: string) => (await this.api(F, 'GET', `${id}?fields=status`)).status || {};
		const bad = (s: any) => s.video_status === 'error' || [s.uploading_phase, s.processing_phase, s.publishing_phase].some(p => p?.status === 'error');
		const out = (s: any) => s.publishing_phase?.status === 'complete' || s.publishing_phase?.publish_status === 'published';
		let id = i.asset, now = id ? await look(id) : null;
		if (id && (bad(now) || now.uploading_phase?.status !== 'complete')) id = null;
		if (!id) {
			const start = await this.api(F, 'POST', `${page}/video_reels`, { upload_phase: 'start' });
			if (!start.video_id) throw new ProviderError(F, 'Facebook ماردّش برقم للفيديو. جرّب تاني.', { retry: true });
			id = String(start.video_id);
			await this.put(F, `${this.uploads()}/video-upload/${V}/${id}`, i.file);
			await i.keep(id);
			now = null;
		}
		// The finish call names the same upload, so asking for it again after a cut connection is safe.
		if (!now || !['in_progress', 'complete'].includes(now.publishing_phase?.status)) await this.api(F, 'POST', `${page}/video_reels`, { video_id: id, upload_phase: 'finish', video_state: 'PUBLISHED', description: i.caption, ...(i.aiLabel ? { is_ai_generated: true } : {}) }, { once: true });
		for (let n = 0; n < 24; n++) {
			now = await look(id);
			if (out(now)) return { id, url: `https://www.facebook.com/reel/${id}` };
			if (bad(now)) throw new ProviderError(F, `Facebook رفض الفيديو: ${String([now.uploading_phase, now.processing_phase, now.publishing_phase].flatMap((p: any) => p?.errors || (p?.error ? [p.error] : [])).map((e: any) => e.message)[0] || 'من غير سبب').slice(0, 200)}`);
			await sleep(this.pause);
		}
		throw new ProviderError(F, 'Facebook لسه بيجهز الفيديو.', { retry: true });
	}

	private async instagram(i: Send) {
		const I = 'Instagram', ig = this.igId();
		const look = async (id: string) => String((await this.api(I, 'GET', `${id}?fields=status_code`)).status_code || '');
		let id = i.asset, now = id ? await look(id) : '';
		if (id && ['ERROR', 'EXPIRED'].includes(now)) id = null;
		if (id && now === 'PUBLISHED') return { id, url: null };
		if (!id) {
			const box = await this.api(I, 'POST', `${ig}/media`, { media_type: 'REELS', upload_type: 'resumable', caption: i.caption, ...(i.aiLabel ? { is_ai_generated: true } : {}) });
			if (!box.id) throw new ProviderError(I, 'Instagram ماردّش برقم للفيديو. جرّب تاني.', { retry: true });
			id = String(box.id);
			await this.put(I, `${this.uploads()}/ig-api-upload/${V}/${id}`, i.file);
			await i.keep(id);
		}
		for (let n = 0; n < 24; n++) {
			now = await look(id);
			if (now === 'PUBLISHED') return { id, url: null };
			if (now === 'FINISHED') {
				const post = await this.api(I, 'POST', `${ig}/media_publish`, { creation_id: id }, { once: true });
				const link = await this.api(I, 'GET', `${post.id}?fields=permalink`).catch(() => null);
				return { id: String(post.id), url: link?.permalink || null };
			}
			if (['ERROR', 'EXPIRED'].includes(now)) throw new ProviderError(I, 'Instagram رفض الفيديو. اتأكد إنه رأسي (9:16) وبصيغة mp4.');
			await sleep(this.pause);
		}
		throw new ProviderError(I, 'Instagram لسه بيجهز الفيديو.', { retry: true });
	}
}
