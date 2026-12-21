import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';
import { HttpException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MarketingAiService } from './ai/marketing-ai.service';
import { MarketingStore, Row } from './marketing.store';
import { Ctx, fail } from './marketing.service';
import { DemoAds } from './platforms/demo-ads';
import { MetaAds } from './platforms/meta-ads';
import { GoogleAdsReader, ReadOnlyAds, TikTokAdsReader } from './platforms/read-only-ads';
import { AdsPlatform, PlatformError, TestStep } from './platforms/types';
import { say } from './lang';

/** Which fields each platform needs. Secret ones are encrypted and never leave the server again. */
const FIELDS: Record<string, { secret: string[]; plain: string[]; required: string[] }> = {
	meta: { secret: ['accessToken', 'appSecret'], plain: ['accountId', 'pageId', 'pixelId', 'igUserId', 'whatsappDatasetId', 'testEventCode', 'version'], required: ['accessToken', 'accountId'] },
	google: { secret: ['clientSecret', 'refreshToken'], plain: ['clientId', 'customerId', 'loginCustomerId'], required: ['clientId', 'clientSecret', 'refreshToken', 'customerId'] },
	tiktok: { secret: ['accessToken'], plain: ['advertiserId'], required: ['accessToken', 'advertiserId'] },
};

/** Turns a platform error into the screen's shape. The platform's own words stay as the reason. */
export async function platformCall<T>(work: () => Promise<T>): Promise<T> {
	try {
		return await work();
	} catch (error) {
		if (error instanceof PlatformError) throw new HttpException({ code: `platform_${error.code}`, message: error.message, detail: error.detail }, error.code === 'busy' ? 429 : 502);
		throw error;
	}
}

@Injectable()
export class IntegrationsService {
	constructor(private readonly store: MarketingStore, private readonly config: ConfigService, private readonly ai: MarketingAiService) {}

	private key() {
		const dedicated = this.config.get<string>('MARKETING_ENCRYPTION_KEY')?.trim();
		if (dedicated) {
			const key = Buffer.from(dedicated, 'base64');
			if (key.length !== 32) throw new Error('MARKETING_ENCRYPTION_KEY must decode to 32 bytes');
			return key;
		}
		const secret = this.config.get<string>('JWT_SECRET');
		if (!secret) throw new Error('MARKETING_ENCRYPTION_KEY or JWT_SECRET is required');
		return createHash('sha256').update(`so7bafit:marketing-credentials:${secret}`).digest();
	}

	private encrypt(value: Row) {
		const iv = randomBytes(12);
		const cipher = createCipheriv('aes-256-gcm', this.key(), iv);
		const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
		return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
	}

	private decrypt(encoded: string | null): Row {
		if (!encoded) return {};
		try {
			const raw = Buffer.from(encoded, 'base64');
			const decipher = createDecipheriv('aes-256-gcm', this.key(), raw.subarray(0, 12));
			decipher.setAuthTag(raw.subarray(12, 28));
			return JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8'));
		} catch {
			return fail('secrets_unreadable', say('مفتاح التشفير على السيرفر اتغير، فمش قادرين نقرا بيانات الربط. ادخلها تاني من تبويب الربط.', 'The encryption key on the server changed, so the connection details cannot be read. Enter them again in the Connect tab.'), 503);
		}
	}

	private provider(name: string) {
		return FIELDS[name] ? name : fail('bad_provider', say('المنصة دي مش مدعومة.', 'That platform is not supported.'), 404);
	}

	/** What the screen may see: which secrets exist, never their value. */
	private publicView(name: string, row: Row | null) {
		let saved: string[] = [];
		let unreadable = false;
		try {
			saved = row?.secrets ? Object.keys(this.decrypt(row.secrets)) : [];
		} catch {
			unreadable = true;
		}
		return {
			provider: name,
			status: unreadable ? 'error' : row?.status || 'disconnected',
			savedSecrets: saved,
			config: row?.config || {},
			writeEnabled: Boolean(row?.write_enabled),
			lastTest: row?.last_test || null,
			lastSyncAt: row?.last_sync_at || null,
			lastError: unreadable ? say('مفتاح التشفير على السيرفر اتغير. ادخل البيانات تاني.', 'The encryption key on the server changed. Enter the details again.') : row?.last_error || null,
		};
	}

	async list(c: Ctx) {
		const rows = await this.store.find('mkt_integrations', { workspace_id: c.workspace.id });
		const [whatsapp] = await this.whatsapp(c);
		return {
			platforms: Object.keys(FIELDS).map(name => this.publicView(name, rows.find(r => r.provider === name) || null)),
			claude: { configured: this.ai.configured(), models: { strategy: this.ai.model('strategy'), task: this.ai.model('task') } },
			whatsapp: { connected: whatsapp?.connection_status === 'connected', number: whatsapp?.display_phone_number || null },
		};
	}

	/** The official WhatsApp connection already made on the WhatsApp page. */
	whatsapp(c: Ctx) {
		return this.store
			.sql(`SELECT id, waba_id, display_phone_number, connection_status::text AS connection_status FROM meta_whatsapp_config WHERE owner_user_id = $1 AND enabled = true LIMIT 1`, [c.userId])
			.catch(() => [] as Row[]);
	}

	row(c: Ctx, name: string) {
		return this.store.one('mkt_integrations', { workspace_id: c.workspace.id, provider: this.provider(name) });
	}

	async credentials(c: Ctx, name: string): Promise<Row | null> {
		const row = await this.row(c, name);
		if (!row?.secrets || row.status === 'disconnected') return null;
		return { ...row.config, ...this.decrypt(row.secrets) };
	}

	async save(c: Ctx, name: string, body: any) {
		const spec = FIELDS[this.provider(name)];
		const old = await this.row(c, name);
		const config: Row = { ...(old?.config || {}) };
		for (const key of spec.plain) if (body?.[key] !== undefined) config[key] = String(body[key] ?? '').trim().slice(0, 200);
		// A blank secret box means "keep the saved one".
		const secrets: Row = old?.secrets ? this.decrypt(old.secrets) : {};
		for (const key of spec.secret) {
			const value = String(body?.[key] ?? '').trim();
			if (value) secrets[key] = value.slice(0, 4000);
		}
		const missing = spec.required.filter(key => !(secrets[key] || config[key]));
		if (missing.length) fail('fields_missing', say(`ناقص: ${missing.join('، ')}`, `Missing: ${missing.join(', ')}`));
		if (config.version && !/^v\d+\.\d+$/.test(config.version)) fail('bad_version', say('رقم النسخة شكله v27.0', 'The version looks like v27.0'));
		for (const key of ['accountId', 'pageId', 'pixelId', 'igUserId', 'whatsappDatasetId', 'customerId', 'loginCustomerId', 'advertiserId'])
			if (config[key] && !/^(act_)?[\d-]+$/.test(config[key])) fail('bad_id', say(`الرقم ده لازم يبقى أرقام بس: ${key}`, `This ID must be digits only: ${key}`));
		const accountChanged = old && (old.config?.accountId || '') !== (config.accountId || '');
		if (name === 'meta' && accountChanged && (await this.store.sql(`SELECT 1 FROM mkt_campaigns WHERE workspace_id = $1 AND provider = 'meta' AND status IN ('active', 'launching') LIMIT 1`, [c.workspace.id])).length)
			fail('campaigns_running', say('في حملات شغالة على الحساب الحالي. وقّفها الأول، عشان زرار الإيقاف يفضل شغال عليها.', 'Campaigns are running on the current account. Pause them first, so the stop button keeps working on them.'));
		await this.store.upsert(
			'mkt_integrations',
			// New details always start as read only and untested.
			{ workspace_id: c.workspace.id, provider: name, secrets: this.encrypt(secrets), config, status: 'saved', write_enabled: false, last_error: null, last_test: null },
			['workspace_id', 'provider'],
		);
		await this.store.audit(c.workspace.id, c.userId, 'integration.save', name, null, { fields: [...Object.keys(secrets), ...Object.keys(config).filter(k => config[k])] });
		return this.test(c, name);
	}

	async test(c: Ctx, name: string) {
		const reader = await this.reader(c, name);
		if (!reader) fail('not_connected', say('مفيش بيانات ربط محفوظة. ادخلها الأول.', 'No connection details are saved. Enter them first.'));
		let steps: TestStep[];
		try {
			steps = await reader.test();
		} catch (error: any) {
			steps = [{ name: say('الاتصال بالمنصة', 'Reaching the platform'), ok: false, detail: error?.message || say('المنصة ما ردتش', 'The platform did not answer'), fix: say('جرّب تاني بعد شوية.', 'Try again shortly.') }];
		}
		const ok = steps.length > 0 && steps.every(s => s.ok);
		const row = await this.store.update('mkt_integrations', { workspace_id: c.workspace.id, provider: name }, { status: ok ? 'connected' : 'error', last_test: { at: new Date().toISOString(), steps }, last_error: ok ? null : steps.find(s => !s.ok)?.detail });
		return this.publicView(name, row);
	}

	/** Editing is a second permission with its own check and its own click. */
	async setWrite(c: Ctx, enabled: boolean) {
		const row = await this.row(c, 'meta');
		if (!row || row.status !== 'connected') fail('not_connected', say('اختبر ربط ميتا للقراءة الأول.', 'Test the Meta read connection first.'));
		if (enabled) {
			const step = await (await this.meta(c)).testWrite();
			const steps = [...(row.last_test?.steps || []).filter((s: any) => s.name !== step.name), step];
			await this.store.update('mkt_integrations', { id: row.id }, { last_test: { at: new Date().toISOString(), steps } });
			if (!step.ok) fail('write_denied', `${step.detail} ${step.fix || ''}`, 422);
		}
		const saved = await this.store.update('mkt_integrations', { id: row.id }, { write_enabled: enabled });
		await this.store.audit(c.workspace.id, c.userId, 'integration.write', 'meta', { writeEnabled: row.write_enabled }, { writeEnabled: enabled });
		return this.publicView('meta', saved);
	}

	async disconnect(c: Ctx, name: string) {
		this.provider(name);
		if (name === 'meta') {
			const [running] = await this.store.sql(`SELECT 1 FROM mkt_campaigns WHERE workspace_id = $1 AND provider = 'meta' AND status IN ('active', 'launching') LIMIT 1`, [c.workspace.id]);
			if (running) fail('campaigns_running', say('في حملات شغالة. وقّفها الأول، لأن بعد الفصل مش هنقدر نوقفها من هنا.', 'Campaigns are running. Pause them first, because after disconnecting we cannot stop them from here.'));
		}
		const row = await this.store.update('mkt_integrations', { workspace_id: c.workspace.id, provider: name }, { status: 'disconnected', secrets: null, write_enabled: false, last_test: null, last_error: null });
		await this.store.audit(c.workspace.id, c.userId, 'integration.disconnect', name);
		return this.publicView(name, row);
	}

	/* ---------- Platforms ---------- */
	async meta(c: Ctx): Promise<MetaAds> {
		const cred = await this.credentials(c, 'meta');
		if (!cred) fail('not_connected', say('حساب ميتا مش متوصل. وصّله من تبويب الربط.', 'The Meta account is not connected. Connect it in the Connect tab.'), 409);
		return new MetaAds(cred as any);
	}

	private async reader(c: Ctx, name: string): Promise<ReadOnlyAds | null> {
		const row = await this.row(c, name);
		if (!row?.secrets) return null;
		const cred: any = { ...row.config, ...this.decrypt(row.secrets) };
		if (name === 'meta') return new MetaAds(cred);
		return name === 'google' ? new GoogleAdsReader(cred) : new TikTokAdsReader(cred);
	}

	/** Every connected source of numbers. */
	async readers(c: Ctx): Promise<{ name: string; account: string; reader: ReadOnlyAds }[]> {
		const rows = await this.store.find('mkt_integrations', { workspace_id: c.workspace.id });
		const out = [];
		for (const r of rows)
			if (r.secrets && r.status !== 'disconnected' && FIELDS[r.provider]) out.push({ name: r.provider, account: String(r.config.accountId || r.config.customerId || r.config.advertiserId), reader: await this.reader(c, r.provider) });
		return out;
	}

	demo(c: Ctx): DemoAds {
		return new DemoAds(async () =>
			(await this.store.find('mkt_campaigns', { project_id: c.project.id, provider: 'demo' })).filter(r => r.platform_id).map(r => ({ platformId: r.platform_id, name: r.name, status: r.status, dailyMinor: r.daily_budget_minor, endsOn: r.ends_on })),
		);
	}

	/** The platform that can create campaigns for this project. */
	ads(c: Ctx): Promise<AdsPlatform> {
		return c.project.is_demo ? Promise.resolve(this.demo(c)) : this.meta(c);
	}

	async canWrite(c: Ctx) {
		return c.project.is_demo || Boolean((await this.row(c, 'meta'))?.write_enabled);
	}
}
