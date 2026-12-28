import { Injectable, NotFoundException } from '@nestjs/common';
import { createHash, randomUUID } from 'crypto';
import { createReadStream, existsSync, mkdirSync, statSync } from 'fs';
import { rename, copyFile, unlink, writeFile } from 'fs/promises';
import { extname, join, resolve, sep } from 'path';
import { SettingsService } from './settings.service';
import { fail } from './cs.errors';
import { probe } from './providers/ffmpeg';

export const MIME: Record<string, string> = { mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', pdf: 'application/pdf', json: 'application/json' };

/** Private storage outside the public /uploads folder. The database keeps only a relative name. */
@Injectable()
export class FilesService {
	constructor(private readonly settings: SettingsService) {}
	root() { return resolve(this.settings.env('CONTENT_STUDIO_STORAGE_DIR') || join(process.cwd(), 'storage', 'content-studio')); }

	path(name: string) {
		const full = resolve(this.root(), name);
		if (!full.startsWith(this.root() + sep)) throw new NotFoundException();
		return full;
	}
	fresh(folder: string, ext: string) {
		const name = `${folder}/${randomUUID()}.${ext}`;
		mkdirSync(join(this.root(), folder), { recursive: true });
		return { name, full: this.path(name) };
	}
	async save(folder: string, ext: string, body: Buffer) { const f = this.fresh(folder, ext); await writeFile(f.full, body); return f.name; }
	async adopt(folder: string, ext: string, from: string) {
		const f = this.fresh(folder, ext);
		await rename(from, f.full).catch(async () => { await copyFile(from, f.full); await unlink(from).catch(() => undefined); });
		return f.name;
	}
	exists(name?: string | null) { return Boolean(name && existsSync(this.path(name))); }
	size(name: string) { return statSync(this.path(name)).size; }
	hash(name: string): Promise<string> {
		return new Promise((done, bad) => { const h = createHash('sha256'); createReadStream(this.path(name)).on('data', c => h.update(c)).on('error', bad).on('end', () => done(h.digest('hex'))); });
	}
	async discard(name?: string | null) { if (name) await unlink(this.path(name)).catch(() => undefined); }

	/** Opens the file to learn what it really is; the name and type sent by the browser are not trusted. */
	async inspect(path: string, original: string, allowed: ('video' | 'image' | 'audio')[]) {
		const ext = extname(original).slice(1).toLowerCase();
		const say = { video: 'فيديو (mp4, mov, webm)', image: 'صورة (jpg, png, webp)', audio: 'صوت (mp3, m4a, wav, ogg)' };
		const kinds: Record<string, string[]> = { video: ['mp4', 'mov', 'webm'], image: ['jpg', 'jpeg', 'png', 'webp'], audio: ['mp3', 'm4a', 'wav', 'ogg'] };
		const kind = allowed.find(k => kinds[k].includes(ext));
		const wrong = () => fail('bad_file', `الملف ده مش مدعوم أو تالف. المسموح: ${allowed.map(k => say[k]).join('، ')}.`, 400);
		if (!kind) return wrong();
		if (kind === 'image') {
			const m = await require('sharp')(path).metadata().catch(() => null);
			if (!m?.width || !['jpeg', 'png', 'webp'].includes(m.format)) return wrong();
			return { kind, ext: ext === 'jpeg' ? 'jpg' : ext, width: m.width as number, height: m.height as number, durationMs: null as number | null };
		}
		const p = await probe(path);
		if (!p.durationMs || (kind === 'video' ? !p.video : !p.audio)) return wrong();
		return { kind, ext, width: p.width || null, height: p.height || null, durationMs: p.durationMs };
	}
}
