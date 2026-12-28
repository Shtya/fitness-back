import { spawn } from 'child_process';
import { randomUUID } from 'crypto';
import { mkdtemp, readFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { ProviderError } from './types';

export function ffmpegPath(): string {
	if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
	try { return require('ffmpeg-static') || 'ffmpeg'; } catch { return 'ffmpeg'; }
}

/** Runs ffmpeg with an argument list (never through a shell) and a hard time limit. */
export function ffmpeg(args: string[], o: { timeoutMs?: number; onTime?: (seconds: number) => void; cancelled?: () => boolean; allowFail?: boolean } = {}): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn(ffmpegPath(), ['-hide_banner', '-nostdin', '-y', ...args], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
		let log = '';
		const kill = () => child.kill('SIGKILL');
		const timer = setTimeout(kill, o.timeoutMs ?? 180_000);
		const watch = o.cancelled ? setInterval(() => o.cancelled!() && kill(), 1000) : null;
		const done = () => { clearTimeout(timer); if (watch) clearInterval(watch); };
		child.stderr.on('data', chunk => {
			log = (log + chunk).slice(-20_000);
			const t = /time=(\d+):(\d+):([\d.]+)/.exec(String(chunk));
			if (t && o.onTime) o.onTime(Number(t[1]) * 3600 + Number(t[2]) * 60 + Number(t[3]));
		});
		child.on('error', () => { done(); reject(new ProviderError('FFmpeg', 'برنامج FFmpeg مش موجود على السيرفر.')); });
		child.on('close', code => {
			done();
			if (code === 0 || o.allowFail) return resolve(log);
			reject(Object.assign(new ProviderError('FFmpeg', 'تركيب الملف فشل. ممكن يكون ملف منهم تالف أو صيغته مش مدعومة.', { retry: true }), { log: log.slice(-1500) }));
		});
	});
}

export async function probe(file: string) {
	const log = await ffmpeg(['-i', file], { allowFail: true, timeoutMs: 30_000 });
	const d = /Duration: (\d+):(\d+):([\d.]+)/.exec(log);
	const v = /Stream #.*Video: (\w+).*?,.*? (\d{2,5})x(\d{2,5})/.exec(log);
	const a = /Stream #.*Audio: (\w+)/.exec(log);
	return { durationMs: d ? Math.round((Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3])) * 1000) : 0, width: v ? Number(v[2]) : 0, height: v ? Number(v[3]) : 0, video: v?.[1] || null, audio: a?.[1] || null };
}

export async function withTemp<T>(work: (dir: string) => Promise<T>): Promise<T> {
	const dir = await mkdtemp(join(tmpdir(), `cs-${randomUUID().slice(0, 8)}-`));
	try { return await work(dir); } finally { await rm(dir, { recursive: true, force: true }).catch(() => undefined); }
}
const made = (args: string[], name: string) => withTemp(async dir => { const out = join(dir, name); await ffmpeg([...args, out]); return readFile(out); });

/** The stand-in voice of the demo mode: a soft hum, clearly not speech. */
export const tone = (seconds: number, hz: number) => made(['-f', 'lavfi', '-i', `sine=frequency=${hz}:duration=${seconds.toFixed(2)}`, '-af', `volume=0.12,tremolo=f=2.4:d=0.8,afade=t=in:d=0.08,afade=t=out:st=${Math.max(0, seconds - 0.15).toFixed(2)}:d=0.15`, '-ar', '44100', '-ac', '1', '-b:a', '64k'], 'tone.mp3');
export const demoClip = (a: string, b: string, kind: 'video' | 'image') => kind === 'image'
	? made(['-f', 'lavfi', '-i', `gradients=s=1080x1920:c0=0x${a}:c1=0x${b}:x0=0:y0=0:x1=1080:y1=1920:d=1:n=2`, '-frames:v', '1'], 'demo.png')
	: made(['-f', 'lavfi', '-i', `gradients=s=1080x1920:c0=0x${a}:c1=0x${b}:d=8:speed=0.02:n=2:r=30`, '-t', '8', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-pix_fmt', 'yuv420p'], 'demo.mp4');
