import { Injectable } from '@nestjs/common';
import { createHash, randomBytes } from 'crypto';
import { open } from 'fs/promises';
import { extname } from 'path';
import { z } from 'zod';
import { Actor, CsStore, Row, SYSTEM } from './cs.store';
import { cairoDay } from './cs.dates';
import { CsError, day, fail, maybe, parse, text } from './cs.errors';
import { FilesService } from './files.service';
import { csvCell } from './growth.service';
import { NotifyService } from './notify.service';
import { SettingsService } from './settings.service';

const num = (max: number) => z.number().min(0).max(max).nullish();
const Sample = z.object({ title: text(120), price: num(1e7), unit: maybe(40), pressedOn: day.nullish(), acidity: num(100), peroxide: num(1000), labNotes: maybe(2000), taste: z.number().int().min(1).max(10).nullish(), tasteNotes: maybe(2000) });
export const AREAS = { license: 'الترخيص', trademark: 'العلامة التجارية', bottle: 'العبوة', label: 'الملصق', pricing: 'التسعير', other: 'حاجات تانية' } as const;
const area = z.enum(Object.keys(AREAS) as [string, ...string[]]);
const PLATFORM = /^(tiktok|facebook|instagram)$/;

/** Mobile number or e-mail in one shape, so the same person cannot join twice. */
export function contactOf(raw: string): { kind: 'phone' | 'email'; value: string } | null {
	const v = String(raw || '').trim().replace(/[٠-٩]/g, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)));
	if (v.includes('@')) return z.email().max(200).safeParse(v.toLowerCase()).success ? { kind: 'email', value: v.toLowerCase() } : null;
	if (!/^[+\d\s().-]+$/.test(v)) return null;
	let d = v.replace(/[^\d+]/g, '').replace(/^00/, '+');
	if (/^01[0125]\d{8}$/.test(d)) d = `+2${d}`;
	else if (/^201[0125]\d{8}$/.test(d)) d = `+${d}`;
	return /^\+[1-9]\d{7,14}$/.test(d) ? { kind: 'phone', value: d } : null;
}

@Injectable()
export class LaunchService {
	constructor(private readonly store: CsStore, private readonly settings: SettingsService, private readonly files: FilesService, private readonly notify: NotifyService) {}

	/* ---------- Suppliers and samples ---------- */
	async suppliers() {
		const [suppliers, samples] = [await this.store.find('cs_suppliers', { archived_at: null }), await this.store.find('cs_samples')];
		return suppliers.map(s => ({ ...s, samples: samples.filter(x => x.supplier_id === s.id).map(x => ({ ...x, files: x.files.map(({ file, ...f }: any) => f) })) }));
	}
	async saveSupplier(actor: Actor, body: unknown, id?: string) {
		const f = parse(z.object({ name: text(120), contact: maybe(200), place: maybe(120), notes: maybe(2000) }), body);
		if (id) await this.store.get('cs_suppliers', id);
		const row = id ? await this.store.update('cs_suppliers', { id }, f) : await this.store.insert('cs_suppliers', f);
		await this.store.audit(actor, id ? 'supplier.update' : 'supplier.create', row!.id, { name: f.name });
		return row;
	}
	async archiveSupplier(actor: Actor, id: string) { await this.store.get('cs_suppliers', id); await this.store.update('cs_suppliers', { id }, { archived_at: new Date() }); await this.store.audit(actor, 'supplier.archive', id); }
	async saveSample(actor: Actor, body: any, id?: string) {
		const f = parse(Sample, body);
		const row = { title: f.title, price: f.price, unit: f.unit, pressed_on: f.pressedOn, acidity: f.acidity, peroxide: f.peroxide, lab_notes: f.labNotes, taste: f.taste, taste_notes: f.tasteNotes };
		if (id) await this.store.get('cs_samples', id);
		else await this.store.get('cs_suppliers', body?.supplierId);
		const saved = id ? await this.store.update('cs_samples', { id }, row) : await this.store.insert('cs_samples', { supplier_id: body.supplierId, ...row });
		await this.store.audit(actor, id ? 'sample.update' : 'sample.create', saved!.id, { title: f.title });
		return saved;
	}
	async removeSample(actor: Actor, id: string) {
		const s = await this.store.get('cs_samples', id);
		await this.store.remove('cs_samples', id);
		for (const f of s.files) await this.files.discard(f.file);
		await this.store.audit(actor, 'sample.delete', id, { title: s.title });
	}
	async addSampleFile(actor: Actor, id: string, upload: { path: string; originalname: string }) {
		const s = await this.store.get('cs_samples', id);
		if (s.files.length >= 12) fail('too_many', 'العينة عليها 12 ملف. امسح واحد الأول.');
		let ext = extname(upload.originalname).slice(1).toLowerCase();
		if (ext === 'pdf') {
			const h = await open(upload.path, 'r');
			const head = (await h.read(Buffer.alloc(5), 0, 5, 0)).buffer.toString('latin1');
			await h.close();
			if (head !== '%PDF-') fail('bad_file', 'ملف الـPDF ده تالف.', 400);
		} else ext = (await this.files.inspect(upload.path, upload.originalname, ['image'])).ext;
		const file = await this.files.adopt('samples', ext, upload.path);
		const entry = { id: randomBytes(6).toString('hex'), name: upload.originalname.slice(0, 120), ext, file };
		await this.store.sql(`UPDATE cs_samples SET files = files || $2::jsonb, updated_at = now() WHERE id = $1`, [id, [entry]]);
		await this.store.audit(actor, 'sample.file', id, { name: entry.name });
		return { id: entry.id, name: entry.name, ext };
	}
	async sampleFile(id: string, fileId: string) { const f = (await this.store.get('cs_samples', id)).files.find((x: any) => x.id === fileId); return f && this.files.exists(f.file) ? this.files.path(f.file) : fail('not_found', 'الملف ده مش موجود.', 404); }

	/* ---------- Launch tasks ---------- */
	tasks() { return this.store.find('cs_launch_tasks', {}, 'position, created_at'); }
	async saveTask(actor: Actor, body: any, id?: string) {
		const f = parse(z.object({ area: area.optional(), title: z.string().trim().min(1).max(200).optional(), notes: maybe(2000), dueOn: day.nullish(), done: z.boolean().optional() }), body);
		const patch: Row = { area: f.area, title: f.title, ...('notes' in (body || {}) ? { notes: f.notes } : {}), ...('dueOn' in (body || {}) ? { due_on: f.dueOn || null } : {}), ...(f.done === undefined ? {} : { done_at: f.done ? new Date() : null }) };
		if (!id && (!f.title || !f.area)) fail('bad_input', 'اكتب المهمة واختار القسم.', 400);
		if (id) await this.store.get('cs_launch_tasks', id);
		const row = id ? await this.store.update('cs_launch_tasks', { id }, patch) : await this.store.insert('cs_launch_tasks', { ...patch, position: 100 });
		await this.store.audit(actor, id ? 'task.update' : 'task.create', row!.id, { title: row!.title, done: f.done });
		return row;
	}
	async removeTask(actor: Actor, id: string) { const t = await this.store.get('cs_launch_tasks', id); await this.store.remove('cs_launch_tasks', id); await this.store.audit(actor, 'task.delete', id, { title: t.title }); }

	/* ---------- Waiting list: public side ---------- */
	private hits = new Map<string, { n: number; until: number }>();
	private limit(ip: string, action: string, max: number) {
		const now = Date.now(), key = `${action}:${ip}`;
		if (this.hits.size > 5000) for (const [k, v] of this.hits) if (v.until < now) this.hits.delete(k);
		const h = this.hits.get(key);
		if (!h || h.until < now) return void this.hits.set(key, { n: 1, until: now + 3_600_000 });
		if (++h.n > max) throw new CsError('slow_down', 'محاولات كتير. جرّب تاني بعد ساعة.', 429);
	}
	private async ipHash(ip: string) {
		let salt = (await this.settings.internal('salt'))?.v;
		if (!salt) { await this.store.insertOnce('cs_settings', { key: 'salt', value: { v: randomBytes(24).toString('hex') } }); salt = (await this.settings.internal('salt')).v; }
		return createHash('sha256').update(`${salt}|${ip}`).digest('hex').slice(0, 32);
	}
	private async origin(ref: any, platform: any) {
		const code = /^[a-z0-9]{6}$/.test(ref || '') && (await this.store.one('cs_ideas', { ref_code: ref })) ? ref : null;
		return { ref_code: code as string | null, platform: PLATFORM.test(platform || '') ? (platform as string) : null };
	}
	async publicInfo() {
		const w = await this.settings.get('waitlist'), b = await this.settings.get('brand');
		return { enabled: w.enabled, brand: b.name, colors: b.colors, headline: w.headline, intro: w.intro, consent: w.consent };
	}
	private async open() { if (!(await this.settings.get('waitlist')).enabled) fail('closed', 'قايمة الانتظار مش مفتوحة دلوقتي.', 404); }
	async visit(ip: string, body: any) {
		await this.open(); this.limit(ip, 'visit', 60);
		const o = await this.origin(body?.ref, body?.platform);
		await this.store.sql(`INSERT INTO cs_waitlist_visits (day, ref_code, platform, visits) VALUES ($1, $2, $3, 1) ON CONFLICT (day, ref_code, platform) DO UPDATE SET visits = cs_waitlist_visits.visits + 1`, [cairoDay(), o.ref_code || '', o.platform || '']);
		return { ok: true };
	}
	async join(ip: string, body: any) {
		await this.open(); this.limit(ip, 'join', 6);
		const f = parse(z.object({ name: text(80), contact: text(200), consent: z.boolean(), website: z.string().max(500).optional(), elapsedMs: z.number().optional(), ref: z.unknown().optional(), platform: z.unknown().optional() }), body);
		if (!f.consent) fail('consent', 'لازم توافق على حفظ بياناتك عشان نقدر نبلغك.', 400);
		// People do not fill hidden boxes or finish a form in under two seconds. The answer looks the same on purpose.
		if (f.website || (f.elapsedMs ?? 0) < 2000) return { ok: true, token: null };
		const contact = contactOf(f.contact);
		if (!contact) return fail('bad_contact', 'اكتب رقم موبايل صحيح (زي 01012345678) أو إيميل صحيح.', 400);
		const token = randomBytes(24).toString('base64url');
		const { consent } = await this.settings.get('waitlist');
		const row = await this.store.insertOnce('cs_waitlist', { name: f.name.replace(/[<>]/g, ''), contact: contact.value, contact_kind: contact.kind, consent_text: consent, consent_at: new Date(), ...(await this.origin(f.ref, f.platform)), delete_hash: createHash('sha256').update(token).digest('hex'), ip_hash: await this.ipHash(ip) });
		return { ok: true, token: row ? token : null };
	}
	/** The private link shown after joining removes the row at once. */
	async leave(ip: string, body: any) {
		this.limit(ip, 'leave', 20);
		const { token } = parse(z.object({ token: text(100) }), body);
		const gone = await this.store.sql('DELETE FROM cs_waitlist WHERE delete_hash = $1 RETURNING id', [createHash('sha256').update(token).digest('hex')]);
		if (gone.length) await this.store.audit(SYSTEM, 'waitlist.left');
		return { ok: true };
	}
	/** Without the link anyone could name someone else's number, so the owner confirms this one. */
	async forget(ip: string, body: any) {
		this.limit(ip, 'forget', 6);
		const contact = contactOf(parse(z.object({ contact: text(200) }), body).contact);
		if (!contact) return fail('bad_contact', 'اكتب الرقم أو الإيميل اللي سجلت بيه.', 400);
		const row = await this.store.update('cs_waitlist', { contact: contact.value, delete_requested_at: null }, { delete_requested_at: new Date() });
		if (row) await this.notify.send('waitlist', 'حد طلب مسح بياناته من قايمة الانتظار. راجع الطلب من الاستوديو.', null, `forget:${row.id}`);
		return { ok: true };
	}

	/* ---------- Waiting list: owner side ---------- */
	async waitlist() {
		const [people, joins, visits] = await Promise.all([
			this.store.sql('SELECT id, name, contact, contact_kind, ref_code, platform, consent_at, created_at, delete_requested_at FROM cs_waitlist ORDER BY delete_requested_at NULLS LAST, created_at DESC LIMIT 2000'),
			this.store.sql(`SELECT COALESCE(ref_code, '') AS ref_code, COALESCE(platform, '') AS platform, COUNT(*)::int AS n FROM cs_waitlist GROUP BY 1, 2`),
			this.store.sql('SELECT ref_code, platform, SUM(visits)::int AS n FROM cs_waitlist_visits GROUP BY 1, 2'),
		]);
		const ideas = await this.store.sql(`SELECT id, title, ref_code FROM cs_ideas WHERE stage IN ('approved','scheduled','published') OR ref_code IN (SELECT ref_code FROM cs_waitlist_visits)`);
		const keys = [...new Set([...joins, ...visits].map(r => `${r.ref_code}|${r.platform}`))];
		const from = keys.map(k => { const [ref, platform] = k.split('|'); const idea = ideas.find(i => i.ref_code === ref); const pick = (l: Row[]) => l.find(r => r.ref_code === ref && r.platform === platform)?.n || 0; return { ideaId: idea?.id || null, title: idea?.title || 'دخول مباشر', platform: platform || null, visits: pick(visits), joins: pick(joins) }; }).sort((a, b) => b.joins - a.joins || b.visits - a.visits);
		return { total: (await this.store.sql('SELECT COUNT(*)::int AS n FROM cs_waitlist'))[0].n, people, from, settings: await this.settings.get('waitlist'), links: ideas.map(i => ({ id: i.id, title: i.title, code: i.ref_code })) };
	}
	async removePerson(actor: Actor, id: string) { await this.store.get('cs_waitlist', id); await this.store.remove('cs_waitlist', id); await this.store.audit(actor, 'waitlist.delete', id); }
	async waitlistCsv(actor: Actor) {
		await this.store.audit(actor, 'waitlist.export');
		const rows = await this.store.find('cs_waitlist', { delete_requested_at: null }, 'created_at', 100_000);
		return `\ufeffname,contact,platform,joined\n${rows.map(r => [r.name, r.contact, r.platform, cairoDay(r.created_at)].map(v => (/^\+\d+$/.test(String(v)) ? `"'${v}"` : csvCell(v))).join(',')).join('\n')}\n`;
	}
}
