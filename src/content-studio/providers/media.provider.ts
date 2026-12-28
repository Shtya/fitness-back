import { Injectable } from '@nestjs/common';
import { fail } from '../cs.errors';
import { SettingsService } from '../settings.service';
import { demoClip } from './ffmpeg';
import { call } from './http';
import { MediaHit, MediaProvider, ProviderError } from './types';

type Q = { query: string; kind: 'video' | 'image'; page: number };
const HOSTS = /^https:\/\/([a-z0-9-]+\.)*(pexels\.com|pixabay\.com|vimeo\.com|vimeocdn\.com)\//i;

async function fetchFile(service: string, url: string, headers: Record<string, string> = {}, localBase = ''): Promise<Buffer> {
	if (!HOSTS.test(url) && !(localBase && url.startsWith(localBase))) throw new ProviderError(service, 'رابط اللقطة مش من الموقع نفسه، فماتحملتش.');
	const r = await call(service, url, { timeoutMs: 120_000, headers });
	const max = 150 * 1024 * 1024;
	if (Number(r.headers.get('content-length') || 0) > max) throw new ProviderError(service, 'اللقطة كبيرة أوي (أكتر من 150 ميجا). اختار غيرها.');
	const body = Buffer.from(await r.arrayBuffer());
	if (body.length > max) throw new ProviderError(service, 'اللقطة كبيرة أوي. اختار غيرها.');
	return body;
}

/** Picks the smallest file that still fills a 1080x1920 frame. */
const best = <T extends { width?: number; height?: number }>(files: T[]) => { const ok = files.filter(f => (f.width || 0) >= 1080 && (f.height || 0) >= 1080); return (ok.length ? ok.sort((a, b) => a.width! * a.height! - b.width! * b.height!) : files.sort((a, b) => (b.width || 0) * (b.height || 0) - (a.width || 0) * (a.height || 0)))[0]; };

class PexelsProvider implements MediaProvider {
	constructor(private readonly settings: SettingsService) {}
	private key() { return this.settings.env('PEXELS_API_KEY'); }
	private base() { return this.settings.env('PEXELS_BASE_URL') || 'https://api.pexels.com'; }
	health() { return { name: 'pexels', label: 'Pexels (لقطات)', live: Boolean(this.key()), keyName: 'PEXELS_API_KEY', note: this.key() ? '200 طلب في الساعة' : 'لقطات تجريبية' }; }
	private async get(path: string): Promise<any> { return (await call('Pexels', `${this.base()}${path}`, { headers: { Authorization: this.key() } })).json(); }
	async test() { if (!this.key()) return { ok: false, message: 'مفيش مفتاح على السيرفر.' }; await this.get('/v1/videos/search?query=olive&per_page=1'); return { ok: true, message: 'متصل.' }; }
	private video(v: any): MediaHit { const f: any = best((v.video_files || []).filter((x: any) => x.file_type === 'video/mp4')); return { provider: 'pexels', externalId: String(v.id), kind: 'video', title: decodeURIComponent(String(v.url || '').split('/').filter(Boolean).pop() || '').replace(/-/g, ' '), preview: v.image, width: f?.width || v.width, height: f?.height || v.height, durationMs: (v.duration || 0) * 1000, author: v.user?.name || '', pageUrl: v.url, license: 'Pexels License', downloadUrl: f?.link || '', demo: false }; }
	private photo(p: any): MediaHit { return { provider: 'pexels', externalId: String(p.id), kind: 'image', title: p.alt || '', preview: p.src?.medium, width: p.width, height: p.height, durationMs: null, author: p.photographer || '', pageUrl: p.url, license: 'Pexels License', downloadUrl: p.src?.large2x || p.src?.original, demo: false }; }
	async search({ query, kind, page }: Q) {
		const q = `query=${encodeURIComponent(query)}&orientation=portrait&per_page=24&page=${page}`;
		return kind === 'video' ? ((await this.get(`/v1/videos/search?${q}`)).videos || []).map((v: any) => this.video(v)) : ((await this.get(`/v1/search?${q}`)).photos || []).map((p: any) => this.photo(p));
	}
	async find(id: string, kind: 'video' | 'image') { return kind === 'video' ? this.video(await this.get(`/v1/videos/videos/${encodeURIComponent(id)}`)) : this.photo(await this.get(`/v1/photos/${encodeURIComponent(id)}`)); }
	download(hit: MediaHit) { return fetchFile('Pexels', hit.downloadUrl, {}, this.settings.env('PEXELS_BASE_URL')); }
}

class PixabayProvider implements MediaProvider {
	constructor(private readonly settings: SettingsService) {}
	private key() { return this.settings.env('PIXABAY_API_KEY'); }
	private base() { return this.settings.env('PIXABAY_BASE_URL') || 'https://pixabay.com'; }
	health() { return { name: 'pixabay', label: 'Pixabay (لقطات)', live: Boolean(this.key()), keyName: 'PIXABAY_API_KEY', note: this.key() ? '100 طلب في الدقيقة' : 'لقطات تجريبية' }; }
	private async get(kind: string, q: string): Promise<any> { return (await call('Pixabay', `${this.base()}/api/${kind === 'video' ? 'videos/' : ''}?key=${encodeURIComponent(this.key())}&safesearch=true&${q}`)).json(); }
	async test() { if (!this.key()) return { ok: false, message: 'مفيش مفتاح على السيرفر.' }; await this.get('image', 'q=olive&per_page=3'); return { ok: true, message: 'متصل.' }; }
	private hit(h: any, kind: 'video' | 'image'): MediaHit {
		const f: any = kind === 'video' ? best(Object.values(h.videos || {}).filter((v: any) => v?.url) as any[]) : null;
		return { provider: 'pixabay', externalId: String(h.id), kind, title: h.tags || '', preview: kind === 'video' ? h.videos?.small?.thumbnail || f?.thumbnail : h.webformatURL, width: f?.width || h.imageWidth, height: f?.height || h.imageHeight, durationMs: kind === 'video' ? (h.duration || 0) * 1000 : null, author: h.user || '', pageUrl: h.pageURL, license: 'Pixabay Content License', downloadUrl: f?.url || h.largeImageURL, demo: false };
	}
	async search({ query, kind, page }: Q) { return ((await this.get(kind, `q=${encodeURIComponent(query.slice(0, 100))}&per_page=24&page=${page}${kind === 'image' ? '&orientation=vertical' : ''}`)).hits || []).map((h: any) => this.hit(h, kind)); }
	async find(id: string, kind: 'video' | 'image') { const h = (await this.get(kind, `id=${encodeURIComponent(id)}`)).hits?.[0]; return h ? this.hit(h, kind) : fail('media_gone', 'اللقطة دي مابقتش موجودة على Pixabay.', 404); }
	download(hit: MediaHit) { return fetchFile('Pixabay', hit.downloadUrl, {}, this.settings.env('PIXABAY_BASE_URL')); }
}

const DEMO = [['olive-grove', 'غيط زيتون', '59672F', 'A7B26A'], ['golden-light', 'نور الفجر', 'C3A256', 'F4EDDC'], ['oil-pour', 'زيت بيتصب', '8A7A1F', 'D9C15A'], ['old-paper', 'ورق قديم', 'B79B6C', 'EADFC4'], ['night-sky', 'سما بالليل', '1B2430', '4A5A74'], ['stone-press', 'معصرة حجر', '5B5548', '9A917D']];
class DemoMedia implements MediaProvider {
	health() { return { name: 'demo', label: 'لقطات تجريبية', live: false, keyName: '', note: '' }; }
	async test() { return { ok: true, message: 'تجريبي' }; }
	private hit([id, title, a, b]: string[], kind: 'video' | 'image'): MediaHit {
		const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="270" height="480"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#${a}"/><stop offset="1" stop-color="#${b}"/></linearGradient></defs><rect width="270" height="480" fill="url(#g)"/></svg>`;
		return { provider: 'demo', externalId: `${id}-${kind}`, kind, title: `${title} (تجريبي)`, preview: `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`, width: 1080, height: 1920, durationMs: kind === 'video' ? 8000 : null, author: 'تجريبي', pageUrl: '', license: 'لقطة تجريبية من النظام', downloadUrl: `${a}/${b}`, demo: true };
	}
	async search({ kind, page }: Q) { return page > 1 ? [] : DEMO.map(d => this.hit(d, kind)); }
	async find(id: string, kind: 'video' | 'image') { const d = DEMO.find(x => id === `${x[0]}-${kind}`); return d ? this.hit(d, kind) : fail('media_gone', 'اللقطة التجريبية مش موجودة.', 404); }
	download(hit: MediaHit) { const [a, b] = hit.downloadUrl.split('/'); return demoClip(a, b, hit.kind); }
}

@Injectable()
export class MediaProviders {
	private readonly list: Record<string, MediaProvider>;
	/** Pixabay asks for a 24 hour cache; it also saves Pexels requests. */
	private readonly cache = new Map<string, { at: number; hits: MediaHit[] }>();
	constructor(settings: SettingsService) { this.list = { pexels: new PexelsProvider(settings), pixabay: new PixabayProvider(settings), demo: new DemoMedia() }; }
	all() { return [this.list.pexels, this.list.pixabay]; }
	get(name: string) { return this.list[name] || fail('bad_provider', 'مصدر اللقطات ده مش معروف.', 400); }

	async search(q: Q) {
		const live = this.all().filter(p => p.health().live);
		if (!live.length) return { hits: await this.list.demo.search(q), demo: true, errors: [] as string[] };
		const errors: string[] = [];
		const lists = await Promise.all(live.map(async p => {
			const key = `${p.health().name}|${q.kind}|${q.page}|${q.query.toLowerCase()}`;
			const old = this.cache.get(key);
			if (old && Date.now() - old.at < 86_400_000) return old.hits;
			try {
				const hits = await p.search(q);
				if (this.cache.size > 300) this.cache.delete(this.cache.keys().next().value!);
				this.cache.set(key, { at: Date.now(), hits });
				return hits;
			} catch (error: any) { errors.push(error.message); return [] as MediaHit[]; }
		}));
		const hits: MediaHit[] = [];
		for (let i = 0; i < Math.max(...lists.map(l => l.length)); i++) for (const l of lists) if (l[i]) hits.push(l[i]);
		return { hits, demo: false, errors };
	}
}
