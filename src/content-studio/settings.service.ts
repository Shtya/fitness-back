import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { z } from 'zod';
import { Actor, CsStore, Row } from './cs.store';
import { CsError, fail, parse } from './cs.errors';
import { seal, unseal } from './keys';

const color = z.string().regex(/^#[0-9a-f]{6}$/i);
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const SETTINGS = {
	brand: z.object({ name: z.string().trim().min(1).max(60), logoMediaId: z.string().max(40).nullable(), colors: z.object({ olive: color, cream: color, gold: color, ink: color }), font: z.enum(['tajawal', 'messiri', 'amiri']), tone: z.string().trim().max(600), banned: z.array(z.string().trim().min(1).max(60)).max(60) }),
	plan: z.object({ mix: z.object({ deen: z.number().min(0).max(100), olive_quran: z.number().min(0).max(100), olive_oil: z.number().min(0).max(100) }).refine(m => m.deen + m.olive_quran + m.olive_oil === 100), perDay: z.number().min(0.1).max(5), stockDays: z.number().int().min(1).max(60), times: z.object({ tiktok: time, facebook: time, instagram: time }) }),
	spend: z.object({ dailyUsd: z.number().min(0).max(500), monthlyUsd: z.number().min(0).max(5000) }),
	calendar: z.object({ hijriOffset: z.number().int().min(-2).max(2), season: z.object({ from: z.string().regex(/^\d\d-\d\d$/), to: z.string().regex(/^\d\d-\d\d$/) }) }),
	voice: z.object({ voiceId: z.string().max(60).nullable(), voiceName: z.string().max(120).nullable(), model: z.string().regex(/^[a-z0-9_.-]{3,60}$/), stability: z.number().min(0).max(1), similarity: z.number().min(0).max(1), style: z.number().min(0).max(1), speed: z.number().min(0.7).max(1.2) }),
	publish: z.object({ organizationId: z.string().max(60).nullable(), channels: z.object({ tiktok: z.string().max(60).nullable(), facebook: z.string().max(60).nullable(), instagram: z.string().max(60).nullable() }) }),
	flow: z.object({ voice: z.enum(['ai', 'mine', 'none']) }),
	waitlist: z.object({ enabled: z.boolean(), headline: z.string().trim().min(3).max(120), intro: z.string().trim().max(400), consent: z.string().trim().min(10).max(400) }),
};
export type SettingKey = keyof typeof SETTINGS;
export const DEFAULTS: { [K in SettingKey]: z.infer<(typeof SETTINGS)[K]> } = {
	brand: { name: 'حكاية زيتونة', logoMediaId: null, colors: { olive: '#59672F', cream: '#F4EDDC', gold: '#C3A256', ink: '#262A1B' }, font: 'tajawal', tone: 'مصري بسيط ومحترم، كأنك بتحكي لصاحبك. جمل قصيرة، من غير وعظ ولا تخويف ولا مبالغة.', banned: ['صدمة', 'مش هتصدق', 'معجزة'] },
	plan: { mix: { deen: 60, olive_quran: 25, olive_oil: 15 }, perDay: 1, stockDays: 5, times: { tiktok: '20:00', facebook: '19:00', instagram: '21:00' } },
	spend: { dailyUsd: 2, monthlyUsd: 20 },
	calendar: { hijriOffset: 0, season: { from: '10-01', to: '12-31' } },
	voice: { voiceId: null, voiceName: null, model: 'eleven_v4', stability: 0.5, similarity: 0.75, style: 0, speed: 1 },
	publish: { organizationId: null, channels: { tiktok: null, facebook: null, instagram: null } },
	flow: { voice: 'ai' },
	waitlist: { enabled: false, headline: 'زيت زيتون بحكاية', intro: 'بنجهز زيت زيتون بكر ممتاز. سيب اسمك ورقمك أو إيميلك، وأول ما نبدأ هنقولك.', consent: 'موافق إنكم تحفظوا اسمي ووسيلة التواصل دي عشان تبلغوني ببداية البيع بس. أقدر أمسح بياناتي في أي وقت.' },
};

export const PROMPTS: Record<string, { title: string; body: string }> = {
	script: { title: 'كتابة السكريبت', body: `اكتب سكريبت فيديو رأسي قصير (30 لـ45 ثانية) بالعامية المصرية البسيطة المحترمة.
الشكل: جملة افتتاحية تشد من غير تهويل، وبعدها المعنى خطوة خطوة، وبعدها تطبيق عملي صغير يتعمل النهارده.
الكلام المنطوق كله من 60 لـ90 كلمة. كل مشهد جملة أو جملتين، ونص الشاشة أقصر من الكلام.
وصف TikTok وInstagram قصير، ووصف Facebook أطول شوية وفيه سؤال هادي للنقاش. هاشتاجات قليلة (3 لـ5).
كلمات البحث عن اللقطات بالإنجليزي: طبيعة، شجر، أكل، نور، أماكن. من غير وشوش ناس.` },
	ideas: { title: 'اقتراح الأفكار', body: `اقترح أفكار فيديوهات قصيرة لناس مصريين وعرب. كل فكرة سؤال أو معلومة واحدة واضحة، تتشرح في 40 ثانية، وينفع نلاقي لها مصدر موثوق.
ابعد عن المكرر والمواضيع الخلافية. اكتب في "المصدر المقترح" فين ندور (سورة، باب، كتاب)، من غير ما تكتب نص آية أو حديث.` },
	review: { title: 'فحص النص قبل الموافقة', body: `راجع السكريبت قدام المصادر المرفقة بس. طلّع أي جملة فيها معلومة مش موجودة في المصادر، أو ادعاء صحي، أو حكم شرعي، أو مبالغة. لو كله سليم رجّع قائمة فاضية.` },
	research: { title: 'البحث عن المصادر', body: `إنت باحث بيدور على مراجع موثوقة لفيديو قصير. حدد كلمات بحث بسيطة ومباشرة، واختار النتايج اللي بتشرح الفكرة نفسها بس.
لو الفكرة عن القرآن اكتب أرقام السورة والآية بس من غير نص. لو مش متأكد من الرقم سيبه فاضي.` },
};

@Injectable()
export class SettingsService implements OnModuleInit, OnModuleDestroy {
	private readonly logger = new Logger('ContentStudioKeys');
	/** Keys saved on the page, open in memory only. */
	private saved: Record<string, string> = {};
	private timer: NodeJS.Timeout | null = null;
	constructor(private readonly store: CsStore, private readonly config: ConfigService) {}

	/** Every key and address is read here: what was saved on the page first, then the server's own .env. */
	env(name: string) { return this.savedKey(name) || this.config.get<string>(name)?.trim() || ''; }

	/* ---------- Keys typed on the page ---------- */
	async onModuleInit() {
		await this.loadKeys();
		// Another copy of the server may have saved one.
		this.timer = setInterval(() => void this.loadKeys(), 60_000); this.timer.unref?.();
	}
	onModuleDestroy() { if (this.timer) clearInterval(this.timer); }
	private secret() { return this.config.get<string>('JWT_SECRET')?.trim() || ''; }
	savedKey(name: string) { return this.saved[name] || ''; }
	async loadKeys() {
		try {
			const next: Record<string, string> = {};
			for (const r of await this.store.sql('SELECT name, sealed FROM cs_keys')) { const v = unseal(r.sealed, this.secret()); if (v) next[r.name] = v; }
			this.saved = next;
		} catch (error: any) { this.logger.warn(`Saved keys were not read: ${error?.message}`); }
	}
	/** Null or empty removes it. Values never reach the log. */
	async setKeys(actor: Actor, values: Record<string, string | null>) {
		if (!this.secret()) fail('no_secret', 'السيرفر ناقصه JWT_SECRET، فماينفعش نحفظ مفاتيح.', 500);
		for (const [name, value] of Object.entries(values)) {
			if (value) await this.store.sql('INSERT INTO cs_keys (name, sealed, saved_by) VALUES ($1, $2, $3) ON CONFLICT (name) DO UPDATE SET sealed = EXCLUDED.sealed, saved_by = EXCLUDED.saved_by, updated_at = now()', [name, seal(value, this.secret()), actor.name]);
			else await this.store.sql('DELETE FROM cs_keys WHERE name = $1', [name]);
		}
		await this.loadKeys();
	}
	keyRows() { return this.store.sql('SELECT name, updated_at FROM cs_keys'); }

	async get<K extends SettingKey>(key: K): Promise<(typeof DEFAULTS)[K]> {
		const row = await this.store.one('cs_settings', { key }, 'key');
		return { ...DEFAULTS[key], ...(row?.value || {}) } as any;
	}

	async all() {
		const rows = await this.store.find('cs_settings', {}, 'key');
		const value = (key: SettingKey) => ({ ...DEFAULTS[key], ...(rows.find(r => r.key === key)?.value || {}) });
		return { ...Object.fromEntries((Object.keys(SETTINGS) as SettingKey[]).map(k => [k, value(k)])), emergency: Boolean(rows.find(r => r.key === 'emergency')?.value?.on) } as Row;
	}

	async save(actor: Actor, key: string, body: unknown) {
		if (!(key in SETTINGS)) fail('bad_setting', 'الإعداد ده مش موجود.', 404);
		const value = parse(SETTINGS[key as SettingKey] as any, { ...(await this.get(key as SettingKey)), ...(body as any) });
		await this.raw(key, value);
		await this.store.audit(actor, 'settings.save', key, value);
		return value;
	}

	async raw(key: string, value: any) { await this.store.upsert('cs_settings', { key, value }, ['key']); }
	async internal(key: string): Promise<any> { return (await this.store.one('cs_settings', { key }, 'key'))?.value || null; }

	/* ---------- Emergency stop and spending ---------- */
	async emergency() { return Boolean((await this.internal('emergency'))?.on); }

	async assertRunning() {
		if (await this.emergency()) throw new CsError('emergency', 'إيقاف الطوارئ شغال، فكل التوليد والنشر واقف. اقفله من الإعدادات الأول.', 423);
	}

	async spending() {
		const [r] = await this.store.sql(`SELECT COALESCE(SUM(usd) FILTER (WHERE created_at >= date_trunc('month', now() AT TIME ZONE 'Africa/Cairo') AT TIME ZONE 'Africa/Cairo'), 0)::float AS month,
			COALESCE(SUM(usd) FILTER (WHERE created_at >= date_trunc('day', now() AT TIME ZONE 'Africa/Cairo') AT TIME ZONE 'Africa/Cairo'), 0)::float AS today FROM cs_costs WHERE NOT demo`);
		const cap = await this.get('spend');
		return { today: r.today, month: r.month, dailyUsd: cap.dailyUsd, monthlyUsd: cap.monthlyUsd, blocked: r.today >= cap.dailyUsd || r.month >= cap.monthlyUsd };
	}

	/**
	 * Holds the estimated price before a paid call and settles the real one after it.
	 * Holding happens under a lock, so parallel calls cannot slip past the cap together.
	 */
	async paid<T>(input: { service: string; action: string; estimateUsd: number; ideaId?: string | null }, work: () => Promise<{ result: T; usd: number; units?: any }>): Promise<T> {
		await this.assertRunning();
		const id = await this.store.locked('spend', async sql => {
			const { today, month, dailyUsd, monthlyUsd } = await this.spending();
			if (today + input.estimateUsd > dailyUsd) throw new CsError('cap_daily', `العملية دي (حوالي ${input.estimateUsd.toFixed(3)}$) هتعدي حد النهارده (${dailyUsd}$). زوّد الحد من الإعدادات أو استنى بكرة.`, 402);
			if (month + input.estimateUsd > monthlyUsd) throw new CsError('cap_monthly', `العملية دي هتعدي حد الشهر (${monthlyUsd}$). زوّد الحد من الإعدادات أو استنى أول الشهر.`, 402);
			return (await sql(`INSERT INTO cs_costs (service, action, usd, state, idea_id) VALUES ($1, $2, $3, 'held', $4) RETURNING id`, [input.service, input.action, input.estimateUsd, input.ideaId || null]))[0].id;
		});
		try {
			const done = await work();
			await this.store.update('cs_costs', { id }, { usd: done.usd, units: done.units || null, state: 'final' });
			return done.result;
		} catch (error: any) {
			// A refused request costs nothing. When the outcome is unknown the estimate stays counted.
			await this.store.update('cs_costs', { id }, error?.uncertain ? { state: 'uncertain' } : { usd: error?.usd || 0, state: 'failed' });
			throw error;
		}
	}

	async demoCost(service: string, action: string, usd: number, units: any, ideaId?: string | null) {
		await this.store.insert('cs_costs', { service, action, usd, units, demo: true, idea_id: ideaId || null });
	}

	/* ---------- Prompts ---------- */
	async prompt(key: string) {
		if (!PROMPTS[key]) fail('bad_prompt', 'التعليمات دي مش موجودة.', 404);
		return (await this.store.one('cs_prompt_versions', { key }))?.body || PROMPTS[key].body;
	}

	async prompts() {
		const rows = await this.store.find('cs_prompt_versions', {}, 'created_at DESC', 300);
		return Object.entries(PROMPTS).map(([key, p]) => {
			const versions = rows.filter(r => r.key === key);
			return { key, title: p.title, body: versions[0]?.body || p.body, isDefault: !versions[0] || versions[0].body === p.body, defaultBody: p.body, versions: versions.map(v => ({ id: v.id, body: v.body, at: v.created_at, by: v.created_by })) };
		});
	}

	async savePrompt(actor: Actor, key: string, body: unknown) {
		const now = await this.prompt(key);
		const input = parse(z.object({ body: z.string().trim().min(20).max(6000).optional(), reset: z.boolean().optional() }), body);
		const next = input.reset ? PROMPTS[key].body : input.body;
		if (!next) fail('bad_input', 'اكتب التعليمات الأول (20 حرف على الأقل).', 400);
		if (next !== now) {
			// The very first edit also keeps the original in the history.
			if (!(await this.store.one('cs_prompt_versions', { key }))) await this.store.insert('cs_prompt_versions', { key, body: now, created_by: 'الافتراضي' });
			await this.store.insert('cs_prompt_versions', { key, body: next, created_by: actor.name });
			await this.store.audit(actor, input.reset ? 'prompt.reset' : 'prompt.save', key);
		}
		return this.prompts();
	}
}
