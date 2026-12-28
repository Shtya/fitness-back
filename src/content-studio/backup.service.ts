import { Injectable, Logger } from '@nestjs/common';
import { createWriteStream, existsSync } from 'fs';
import { mkdir, readdir, unlink } from 'fs/promises';
import { join } from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { createGzip } from 'zlib';
import { TABLES } from './cs.schema';
import { Actor, CsStore } from './cs.store';
import { cairoDay } from './cs.dates';
import { csvCell } from './growth.service';
import { FilesService } from './files.service';
import { STAGES } from './flow.service';
import { CATEGORIES } from './script.logic';

const KEEP = 7;
@Injectable()
export class BackupService {
	private readonly logger = new Logger('ContentStudioBackup');
	constructor(private readonly store: CsStore, private readonly files: FilesService) {}

	/** Every studio table as JSON, a page at a time. The table of saved keys is left out. */
	private async *json() {
		yield `{"app":"content-studio","made_at":${JSON.stringify(new Date().toISOString())},"tables":{`;
		for (const [i, t] of TABLES.filter(x => x !== 'cs_keys').entries()) {
			yield `${i ? ',' : ''}\n${JSON.stringify(t)}:[`;
			for (let at = 0; ; at += 500) {
				const rows = await this.store.sql(`SELECT * FROM ${t} ORDER BY 1 LIMIT 500 OFFSET ${at}`);
				for (const [k, r] of rows.entries()) {
					if (t === 'cs_waitlist') { delete r.delete_hash; delete r.ip_hash; }
					if (t === 'cs_settings' && r.key === 'salt') r.value = null;
					yield `${at + k ? ',' : ''}\n${JSON.stringify(r)}`;
				}
				if (rows.length < 500) break;
			}
			yield ']';
		}
		yield '}}';
	}
	stream() { return Readable.from(this.json()); }

	async nightly() {
		const dir = join(this.files.root(), 'backups');
		await mkdir(dir, { recursive: true });
		await pipeline(this.stream(), createGzip(), createWriteStream(join(dir, `studio-${cairoDay()}.json.gz`)));
		const old = (await readdir(dir)).filter(f => /^studio-\d{4}-\d\d-\d\d\.json\.gz$/.test(f)).sort().slice(0, -KEEP);
		for (const f of old) await unlink(join(dir, f));
		this.logger.log('Nightly copy saved');
	}
	async saved() { const dir = join(this.files.root(), 'backups'); return existsSync(dir) ? (await readdir(dir)).filter(f => /^studio-.*\.json\.gz$/.test(f)).sort().reverse() : []; }

	/** All files plus the JSON in one zip, written straight to the response. */
	async zip(actor: Actor, res: any) {
		await this.store.audit(actor, 'backup.zip');
		const archiver = require('archiver');
		const zip = typeof archiver === 'function' ? archiver('zip', { store: true }) : new archiver.ZipArchive({ store: true });
		zip.on('error', (e: any) => { this.logger.error(e?.message); res.destroy(); });
		res.on('close', () => zip.abort());
		zip.pipe(res);
		zip.append(this.stream(), { name: 'data.json' });
		if (existsSync(this.files.root())) zip.glob('**/*', { cwd: this.files.root(), ignore: ['backups/**', 'tmp/**'] }, { prefix: 'files' });
		await zip.finalize();
	}
	async ideasCsv() {
		const rows = await this.store.sql(`SELECT i.*, s.title AS series FROM cs_ideas i LEFT JOIN cs_series s ON s.id = i.series_id ORDER BY i.created_at`);
		return `\ufeffالعنوان,النوع,المرحلة,الأولوية,السلسلة,الحلقة,التاجات,المناسبة,ملاحظات\n${rows.map(r => [r.title, CATEGORIES[r.category as 'deen'], STAGES[r.stage], r.priority, r.series, r.episode_no, (r.tags || []).join(' '), r.occasion, r.notes].map(csvCell).join(',')).join('\n')}\n`;
	}
}
