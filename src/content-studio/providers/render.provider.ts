import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import { readFileSync } from 'fs';
import { copyFile, readFile, writeFile } from 'fs/promises';
import { extname, join } from 'path';
import { resolveChromeExecutablePath } from '../../common/chrome-executable';
import { ffmpeg, ffmpegPath, probe, withTemp } from './ffmpeg';
import { backdrop, chunks, frameHtml, slideHtml } from './frames';
import { ProviderError, RenderInput, RenderLook, RenderProvider, RenderScene } from './types';

const FPS = 30;

/** Chromium draws the Arabic text (joined letters, tashkeel, right to left); FFmpeg puts the video together. */
@Injectable()
export class LocalRenderProvider implements RenderProvider, OnApplicationShutdown {
	private browser: any = null;
	private opening: Promise<any> | null = null;
	private idle: NodeJS.Timeout | null = null;
	private users = 0;

	health() { return { name: 'render', label: 'تركيب الفيديو (Chromium + FFmpeg)', live: true, keyName: '', note: 'شغال على السيرفر نفسه، من غير تكلفة' }; }
	async test() {
		await ffmpeg(['-version'], { allowFail: true, timeoutMs: 15_000 });
		await this.shoot('<!doctype html><p>اختبار</p>', 200, 100);
		return { ok: true, message: `شغال (${ffmpegPath().includes('ffmpeg-static') ? 'FFmpeg بتاع المشروع' : 'FFmpeg بتاع السيرفر'}).` };
	}
	async onApplicationShutdown() { await this.browser?.close().catch(() => undefined); }

	private async page<T>(width: number, height: number, work: (page: any) => Promise<T>): Promise<T> {
		if (this.idle) clearTimeout(this.idle);
		this.users++;
		let page: any;
		try {
			if (!this.browser?.connected) {
				this.opening ||= (async () => {
					const puppeteer = require('puppeteer');
					return (puppeteer.default || puppeteer).launch({ headless: true, executablePath: resolveChromeExecutablePath(process.env.CHROME_EXECUTABLE_PATH), args: ['--no-sandbox', '--disable-dev-shm-usage', '--font-render-hinting=none', '--hide-scrollbars'] });
				})();
				try { this.browser = await this.opening; } catch { throw new ProviderError('Chromium', 'مش قادرين نشغّل Chromium على السيرفر عشان نرسم النص.', { retry: true }); } finally { this.opening = null; }
			}
			page = await this.browser.newPage();
			// Frames are self-contained: nothing in them may load from the network.
			await page.setRequestInterception(true);
			page.on('request', (r: any) => (/^(data:|about:)/.test(r.url()) ? r.continue() : r.abort()));
			await page.setViewport({ width, height, deviceScaleFactor: 1 });
			return await work(page);
		} finally {
			await page?.close().catch(() => undefined);
			if (!--this.users) this.idle = setTimeout(() => { const b = this.browser; this.browser = null; b?.close().catch(() => undefined); }, 45_000);
			this.idle?.unref?.();
		}
	}
	private async set(page: any, html: string) { await page.setContent(html, { waitUntil: 'load' }); await page.evaluate('document.fonts.ready.then(() => true)'); }
	private shoot(html: string, width: number, height: number, transparent = false): Promise<Buffer> {
		return this.page(width, height, async page => { await this.set(page, html); return Buffer.from(await page.screenshot({ type: 'png', omitBackground: transparent })); });
	}
	slide(slide: Parameters<typeof slideHtml>[0], look: RenderLook) { return this.shoot(slideHtml(slide, look), 1080, 1350); }

	private async poster(media: RenderScene['media']): Promise<string | null> {
		if (!media) return null;
		const jpg = await withTemp(async dir => { const out = join(dir, 'p.jpg'); await ffmpeg(['-i', media.file, '-frames:v', '1', '-vf', 'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920', '-q:v', '5', out], { timeoutMs: 60_000 }); return readFile(out); });
		return `url(data:image/jpeg;base64,${jpg.toString('base64')})`;
	}
	async still({ scene, look, index, total }: { scene: RenderScene; look: RenderLook; index: number; total: number }) {
		return this.shoot(frameHtml(scene, look, { index, total, chunk: 0, background: (await this.poster(scene.media)) || backdrop(look) }), 1080, 1920);
	}

	async render(input: RenderInput) {
		const { width, height, scenes, look } = input;
		let stop = false;
		const check = async () => { if (await input.cancelled()) { stop = true; throw new ProviderError('render', 'التركيب اتوقف.'); } };
		return withTemp(async dir => {
			const file = (name: string) => join(dir, name).replace(/\\/g, '/');
			const steps = scenes.reduce((n, s) => n + Math.max(1, s.words.length), 0);
			const list: { name: string; seconds: number }[] = [];
			const total = scenes[scenes.length - 1].end;
			let done = 0, cursor = 0;

			// 1. Text layer: one transparent picture per spoken word, each held until the next word starts.
			await this.page(1080, 1920, async page => {
				const snap = async (name: string) => { await writeFile(file(name), Buffer.from(await page.screenshot({ type: 'png', omitBackground: true, optimizeForSpeed: true }))); };
				for (const [i, scene] of scenes.entries()) {
					await check();
					const groups = chunks(scene.words);
					if (!groups.length) {
						await this.set(page, frameHtml(scene, look, { index: i, total: scenes.length, chunk: 0 }));
						await snap(`t${i}.png`);
						list.push({ name: `t${i}.png`, seconds: scene.end - cursor }); cursor = scene.end; done++;
						continue;
					}
					const flat = groups.flat();
					for (const [g, group] of groups.entries()) {
						await this.set(page, frameHtml(scene, look, { index: i, total: scenes.length, chunk: g }));
						for (const [w, word] of group.entries()) {
							await page.evaluate((n: number) => document.querySelectorAll('.w').forEach((el: any) => el.classList.toggle('on', Number(el.dataset.i) === n)), w);
							const name = `t${i}-${g}-${w}.png`;
							await snap(name);
							const next = flat[flat.indexOf(word) + 1];
							const until = Math.max(cursor + 0.04, next ? next.start : scene.end);
							list.push({ name, seconds: until - cursor }); cursor = until; done++;
						}
						await input.onProgress(Math.round((done / steps) * 50), 'بنرسم النص');
					}
				}
			});

			// 2. The picture behind each scene, cut to the exact number of frames.
			let plain = '';
			const frames = scenes.map(s => [Math.round(s.start * FPS), Math.round(s.end * FPS)]);
			for (const [i, scene] of scenes.entries()) {
				await check();
				const count = frames[i][1] - frames[i][0];
				const fit = `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},setsar=1`;
				const enc = ['-frames:v', String(count), '-an', '-r', String(FPS), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-video_track_timescale', '15360', file(`b${i}.mp4`)];
				if (scene.media?.kind === 'video') await ffmpeg(['-stream_loop', '-1', '-i', scene.media.file, '-vf', `fps=${FPS},${fit}`, ...enc], { cancelled: () => stop });
				else {
					if (!scene.media && !plain) { plain = file('plain.png'); await writeFile(plain, await this.shoot(`<!doctype html><body style="margin:0;width:1080px;height:1920px;background:${backdrop(look)}">`, 1080, 1920)); }
					const zoom = i % 2 ? `1.12-0.12*on/${count}` : `1+0.12*on/${count}`;
					await ffmpeg(['-i', scene.media?.file || plain, '-vf', `scale=${width * 2}:${height * 2}:force_original_aspect_ratio=increase,crop=${width * 2}:${height * 2},zoompan=z='${zoom}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${count}:s=${width}x${height}:fps=${FPS},setsar=1`, ...enc], { cancelled: () => stop });
				}
				await input.onProgress(50 + Math.round(((i + 1) / scenes.length) * 20), 'بنجهز اللقطات');
			}

			// 3. Everything together.
			await writeFile(file('bg.txt'), scenes.map((_, i) => `file 'b${i}.mp4'`).join('\n'));
			await writeFile(file('text.txt'), `ffconcat version 1.0\n${list.map(l => `file '${l.name}'\nduration ${l.seconds.toFixed(4)}`).join('\n')}\nfile '${list[list.length - 1].name}'\n`);
			const seconds = frames[frames.length - 1][1] / FPS;
			await ffmpeg([
				'-f', 'concat', '-safe', '0', '-i', file('bg.txt'), '-f', 'concat', '-safe', '0', '-i', file('text.txt'),
				...(input.audio ? ['-i', input.audio] : ['-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo']),
				'-filter_complex', `[1:v]fps=${FPS},scale=${width}:${height},format=rgba[t];[0:v][t]overlay=0:0:eof_action=repeat,format=yuv420p[v];[2:a]${input.audio ? 'loudnorm=I=-15:TP=-1.5:LRA=11,' : ''}apad,aresample=44100[a]`,
				'-map', '[v]', '-map', '[a]', '-t', seconds.toFixed(3), '-r', String(FPS), '-c:v', 'libx264', '-profile:v', 'high', '-preset', 'veryfast', '-crf', width < 1000 ? '27' : '21', '-c:a', 'aac', '-b:a', '160k', '-ac', '2', '-movflags', '+faststart', file('out.mp4'),
			], { timeoutMs: 15 * 60_000, cancelled: () => stop, onTime: t => void input.cancelled().then(c => { stop ||= c; }).then(() => input.onProgress(70 + Math.min(27, Math.round((t / total) * 27)), 'بنركّب الفيديو')) });
			await check();
			await ffmpeg(['-ss', Math.min(input.coverMs / 1000, Math.max(0, seconds - 0.1)).toFixed(3), '-i', file('out.mp4'), '-frames:v', '1', '-q:v', '3', file('cover.jpg')]);
			await copyFile(file('out.mp4'), input.out);
			await copyFile(file('cover.jpg'), input.cover);
			return { durationMs: (await probe(input.out)).durationMs };
		});
	}
}
export const imageData = (file: string) => `data:image/${extname(file).slice(1).replace('jpg', 'jpeg')};base64,${readFileSync(file).toString('base64')}`;
