import { Injectable, Logger } from '@nestjs/common';
import { safeFetch } from '../site-inspector/url-guard';
import { MarketingAiService } from './ai/marketing-ai.service';
import { briefText, outside } from './ai/prompts';
import { briefSchema, replySchema } from './ai/schemas';
import { IntegrationsService, platformCall } from './integrations.service';
import { isSupportedCurrency } from './logic/settings';
import { dedupeEvents, normalizeEmail, normalizePhone, websiteEvent, whatsappPurchaseEvent } from './logic/tracking';
import { inspectSeo } from './logic/seo';
import { Ctx, fail, MarketingService } from './marketing.service';
import { MarketingStore, Row } from './marketing.store';
import { say } from './lang';

export const STAGES = ['new', 'talking', 'interested', 'won', 'lost'];
const EVENTS = ['PageView', 'ViewContent', 'Lead', 'Contact', 'InitiateCheckout', 'Purchase'];
const MAX_EVENTS_PER_HOUR = 3000;

/** Customers, consent, tracking events, Instagram publishing and the page check. */
@Injectable()
export class AudienceService {
	private readonly logger = new Logger(AudienceService.name);
	private readonly hits = new Map<string, { since: number; count: number }>();

	constructor(
		private readonly store: MarketingStore,
		private readonly marketing: MarketingService,
		private readonly integrations: IntegrationsService,
		private readonly ai: MarketingAiService,
	) {}

	/* ---------- Customers ---------- */
	async leads(c: Ctx) {
		const rows = await this.store.sql(
			`SELECT l.*, k.name AS campaign_name, a.name AS ad_name,
				(SELECT x.granted FROM mkt_consents x WHERE x.lead_id = l.id ORDER BY x.created_at DESC LIMIT 1) AS consent
			 FROM mkt_leads l LEFT JOIN mkt_ads a ON a.platform_id = l.utm->>'ad_id' AND a.workspace_id = l.workspace_id
			 LEFT JOIN mkt_ad_sets s ON s.id = a.ad_set_id LEFT JOIN mkt_campaigns k ON k.id = s.campaign_id
			 WHERE l.project_id = $1 ORDER BY l.created_at DESC LIMIT 1000`,
			[c.project.id],
		);
		return rows.map(({ ctwa_clid, ...r }) => ({ ...r, from_ad: Boolean(ctwa_clid) }));
	}

	private async lead(c: Ctx, id: string) {
		const row = await this.store.get('mkt_leads', c.workspace.id, id);
		return row.project_id === c.project.id ? row : fail('not_found', say('العميل ده مش من المشروع المفتوح.', 'This lead is not from the open project.'), 404);
	}

	private readLead(body: any): Row {
		const out: Row = {};
		if (body?.name !== undefined) out.name = String(body.name).trim().slice(0, 160) || fail('name_required', say('اكتب اسم العميل.', 'Write the lead name.'));
		if (body?.phone !== undefined) {
			out.phone = body.phone ? normalizePhone(body.phone) : null;
			if (body.phone && !out.phone) fail('bad_phone', say('رقم التليفون مش مظبوط.', 'The phone number is not valid.'));
		}
		if (body?.email !== undefined) {
			out.email = body.email ? normalizeEmail(body.email) : null;
			if (body.email && !out.email) fail('bad_email', say('الإيميل مش مظبوط.', 'The email is not valid.'));
		}
		if (body?.notes !== undefined) out.notes = String(body.notes || '').slice(0, 5000);
		if (body?.source !== undefined) out.source = String(body.source || 'manual').slice(0, 60);
		if (body?.follow_up_at !== undefined) {
			out.follow_up_at = body.follow_up_at ? new Date(body.follow_up_at) : null;
			if (out.follow_up_at && Number.isNaN(+out.follow_up_at)) fail('bad_date', say('ميعاد المتابعة مش مظبوط.', 'The follow-up time is not valid.'));
		}
		return out;
	}

	async addLead(c: Ctx, body: any) {
		const row = await this.store.insert('mkt_leads', { workspace_id: c.workspace.id, project_id: c.project.id, ...this.readLead({ ...body, name: body?.name ?? '' }) });
		await this.store.insert('mkt_lead_events', { workspace_id: c.workspace.id, lead_id: row.id, kind: 'created', data: { source: row.source } });
		return row;
	}

	async editLead(c: Ctx, id: string, body: any) {
		const lead = await this.lead(c, id);
		return this.store.update('mkt_leads', { id: lead.id }, this.readLead(body));
	}

	async moveLead(c: Ctx, id: string, body: any) {
		const lead = await this.lead(c, id);
		const stage = STAGES.includes(body?.stage) ? body.stage : fail('bad_stage', say('المرحلة دي مش موجودة.', 'That stage does not exist.'));
		if (stage === lead.stage && stage !== 'won') return { lead, conversion: null };
		const patch: Row = { stage };
		if (stage === 'won') {
			const value = Number(body?.valueMinor ?? lead.value_minor ?? c.project.brief?.priceMinor);
			if (!Number.isInteger(value) || value < 0) fail('value_required', say('اكتب قيمة البيعة.', 'Write the sale value.'));
			Object.assign(patch, { value_minor: value, currency: c.settings.currency, won_at: lead.won_at || new Date() });
		} else if (lead.stage === 'won') patch.won_at = null;
		const row = await this.store.update('mkt_leads', { id: lead.id, stage: lead.stage }, patch);
		if (!row) fail('changed', say('العميل اتحرك من مكان تاني. حدّث الصفحة.', 'The lead was moved elsewhere. Refresh the page.'), 409);
		await this.store.insert('mkt_lead_events', { workspace_id: c.workspace.id, lead_id: id, kind: 'stage', data: { from: lead.stage, to: stage } });
		const conversion = stage === 'won' && row.ctwa_clid && !c.project.is_demo ? await this.reportWhatsappSale(c, row) : null;
		return { lead: row, conversion };
	}

	leadEvents(c: Ctx, id: string) {
		return this.store.find('mkt_lead_events', { lead_id: id, workspace_id: c.workspace.id }, 'created_at DESC', 100);
	}

	async consent(c: Ctx, id: string, body: any) {
		const lead = await this.lead(c, id);
		const granted = body?.granted === true;
		const source = String(body?.source || '').trim().slice(0, 500);
		if (granted && !source) fail('source_required', say('اكتب العميل وافق إزاي وإمتى، عشان يبقى عندك إثبات.', 'Write how and when the lead agreed, so you have proof.'));
		return this.store.insert('mkt_consents', { workspace_id: c.workspace.id, lead_id: lead.id, channel: 'whatsapp', granted, source });
	}

	/** Removes the person completely. The audit line keeps no personal detail. */
	async deleteLead(c: Ctx, id: string) {
		const lead = await this.lead(c, id);
		await this.store.remove('mkt_leads', c.workspace.id, lead.id);
		await this.store.audit(c.workspace.id, c.userId, 'lead.delete', id);
	}

	/** Suggested replies. Nothing is sent from here: the owner copies one and sends it. */
	async suggestReply(c: Ctx, id: string, body: any) {
		const lead = await this.lead(c, id);
		const message = String(body?.message || '').trim().slice(0, 3000);
		if (c.project.is_demo) return { replies: [{ label: say('تجريبي: قصير', 'Practice: short'), text: say('أهلاً بيك. السعر 1,200 جنيه لـ5 وجبات شامل التوصيل. تحب نبدأ من يوم إيه؟', 'Hello! The price is 1,200 EGP for 5 meals including delivery. Which day would you like to start?') }, { label: say('تجريبي: مطمئن', 'Practice: reassuring'), text: say('أهلاً، ابدأ بأسبوع واحد بس من غير أي التزام. أبعتلك المنيو؟', 'Hello, start with just one week, no commitment. Shall I send you the menu?') }] };
		return this.ai.json(c.workspace, {
			purpose: 'reply',
			task: 'task',
			schema: replySchema,
			effort: 'low',
			maxTokens: 6000,
			prompt: `Suggest 2 or 3 short WhatsApp replies the owner can send. Polite, no pressure, one clear next step, and no promise that is not in the business facts.\n\nBusiness:\n${briefText(briefSchema.parse(c.project.brief), c.settings.currency, this.marketing.economics(c))}\n\nThe customer is at stage "${lead.stage}".\nThe owner's notes:\n${outside(lead.notes, 2000)}\n\nThe customer's last message:\n${message ? outside(message) : 'not given: write a polite follow-up'}`,
		});
	}

	/** New people from the official WhatsApp connection. The ad click id was already stored with their first message. */
	async importWhatsapp(c: Ctx) {
		if (c.project.is_demo) fail('demo_only', say('المشروع التجريبي مش بيقرا عملاءك الحقيقيين. افتح مشروعك.', 'The practice project does not read your real leads. Open your project.'));
		const [wa] = await this.integrations.whatsapp(c);
		if (!wa) fail('not_connected', say('واتساب الرسمي مش متوصل. وصّله من صفحة واتساب الأول.', 'Official WhatsApp is not connected. Connect it from the WhatsApp page first.'), 409);
		const rows = await this.store.sql(
			`SELECT v.wa_id, v.display_name, v.created_at, r.ref FROM meta_whatsapp_conversations v
			 LEFT JOIN LATERAL (SELECT m.raw_payload->'referral' AS ref FROM meta_whatsapp_messages m WHERE m.conversation_id = v.id AND m.raw_payload->'referral' IS NOT NULL ORDER BY m.created_at LIMIT 1) r ON true
			 WHERE v.config_id = $1 AND v.last_inbound_at > now() - interval '90 days' ORDER BY v.last_inbound_at DESC LIMIT 1000`,
			[wa.id],
		);
		let added = 0;
		let fromAds = 0;
		for (const r of rows) {
			const ref = r.ref || {};
			const clid = ref.ctwa_clid ? String(ref.ctwa_clid) : null;
			const utm = ref.source_id ? { ad_id: String(ref.source_id), headline: String(ref.headline || '').slice(0, 200) } : {};
			const row = await this.store.insertOnce('mkt_leads', { workspace_id: c.workspace.id, project_id: c.project.id, name: String(r.display_name || r.wa_id).slice(0, 160), phone: r.wa_id, source: clid ? 'whatsapp_ad' : 'whatsapp', ctwa_clid: clid, utm, external_ref: `wa:${r.wa_id}`, created_at: r.created_at });
			if (row) {
				added++;
				if (clid) fromAds++;
			} else if (clid) await this.store.sql(`UPDATE mkt_leads SET ctwa_clid = $3, utm = $4::jsonb, source = 'whatsapp_ad', updated_at = now() WHERE project_id = $1 AND external_ref = $2 AND ctwa_clid IS NULL`, [c.project.id, `wa:${r.wa_id}`, clid, JSON.stringify(utm)]);
		}
		return { found: rows.length, added, fromAds };
	}

	private async reportWhatsappSale(c: Ctx, lead: Row) {
		const cred = await this.integrations.credentials(c, 'meta').catch((): null => null);
		const [wa] = await this.integrations.whatsapp(c);
		if (!cred?.whatsappDatasetId || !wa?.waba_id) return { sent: false, reason: say('البيعة اتسجلت هنا. عشان توصل لميتا كمان، ضيف رقم Dataset بتاع واتساب في ربط ميتا.', 'The sale is recorded here. To send it to Meta too, add the WhatsApp dataset ID in the Meta connection.') };
		const eventId = `lead-${lead.id}`;
		const log = await this.store.insertOnce('mkt_tracking_events', { workspace_id: c.workspace.id, project_id: c.project.id, event_name: 'Purchase', event_id: eventId, source: 'whatsapp', value_minor: lead.value_minor, currency: lead.currency });
		if (!log) return { sent: false, reason: say('البيعة دي اتبعتت لميتا قبل كده.', 'This sale was already sent to Meta.') };
		try {
			await (await this.integrations.meta(c)).sendEvents(cred.whatsappDatasetId, [whatsappPurchaseEvent({ ctwaClid: lead.ctwa_clid, wabaId: wa.waba_id, valueMinor: lead.value_minor, currency: lead.currency, eventId })]);
			await this.store.update('mkt_tracking_events', { id: log.id }, { sent_status: 'sent' });
			return { sent: true, reason: null };
		} catch (error: any) {
			const reason = [error?.message, error?.detail].filter(Boolean).join(' ');
			// Removed so that marking the sale again retries it. The event id keeps Meta from counting it twice.
			await this.store.remove('mkt_tracking_events', c.workspace.id, log.id);
			this.logger.warn(`WhatsApp purchase event failed: ${reason}`);
			return { sent: false, reason: say(`البيعة اتسجلت هنا بس ما وصلتش لميتا: ${reason}`, `The sale is recorded here but did not reach Meta: ${reason}`) };
		}
	}

	/* ---------- Website tracking ---------- */
	/** Called by the owner's website. Answers the same way whatever happened, so it reveals nothing. */
	async track(publicKey: string, body: any, meta: { ip: string; userAgent: string }) {
		const now = Date.now();
		if (this.hits.size > 5000) this.hits.clear();
		const window = this.hits.get(publicKey);
		if (!window || now - window.since > 3_600_000) this.hits.set(publicKey, { since: now, count: 1 });
		else if (++window.count > MAX_EVENTS_PER_HOUR) return;

		if (!/^[0-9a-f]{32}$/.test(String(publicKey))) return;
		const project = await this.store.one('mkt_projects', { public_key: publicKey });
		if (!project || project.is_demo) return;
		const name = EVENTS.includes(body?.event_name) ? body.event_name : null;
		const eventId = String(body?.event_id || '').slice(0, 120);
		if (!name || !/^[\w.:-]{8,120}$/.test(eventId)) return;
		const consent = body?.consent === true || body?.consent === 'true';
		const isTest = body?.test === true || body?.test === 'true';
		const amount = body?.value === undefined || body.value === '' ? null : Math.round(Number(body.value) * 100);
		const valueMinor = Number.isFinite(amount) && amount >= 0 && amount < 1e11 ? amount : null;
		const currency = isSupportedCurrency(body?.currency) ? String(body.currency).toUpperCase() : null;
		let url = '';
		try {
			const parsed = new URL(String(body?.url || ''));
			url = `${parsed.origin}${parsed.pathname}`.slice(0, 500);
		} catch {
			/* no page address */
		}
		const row = await this.store.insertOnce('mkt_tracking_events', { workspace_id: project.workspace_id, project_id: project.id, event_name: name, event_id: eventId, source: 'server', is_test: isTest, value_minor: valueMinor, currency, detail: { url, consent } });
		if (!row) return;

		const workspace = await this.store.one('mkt_workspaces', { id: project.workspace_id });
		const c = this.marketing.contextFor(workspace.owner_user_id, workspace, project);
		const cred = await this.integrations.credentials(c, 'meta').catch((): null => null);
		let status = 'received';
		let detail: Row = { url, consent };
		// Without consent the visit is counted here and nothing goes to Meta.
		if (!consent) status = 'no_consent';
		else if (!cred?.pixelId) status = 'no_pixel';
		else if (isTest && !cred.testEventCode) status = 'no_test_code';
		else
			try {
				const text = (v: any, max = 200) => (v ? String(v).slice(0, max) : undefined);
				const event = websiteEvent({ eventName: name, eventId, url, email: text(body?.email), phone: text(body?.phone), fbp: text(body?.fbp), fbc: text(body?.fbc, 500), ip: meta.ip, userAgent: meta.userAgent, valueMinor, currency, consent });
				await (await this.integrations.meta(c)).sendEvents(cred.pixelId, [event], isTest ? cred.testEventCode : undefined);
				status = 'sent';
			} catch (error: any) {
				status = 'failed';
				detail = { ...detail, error: [error?.message, error?.detail].filter(Boolean).join(' ').slice(0, 400) };
			}
		await this.store.update('mkt_tracking_events', { id: row.id }, { sent_status: status, detail });
	}

	async tracking(c: Ctx) {
		const rows = await this.store.find('mkt_tracking_events', { project_id: c.project.id }, 'created_at DESC', 500);
		const cred = (await this.integrations.row(c, 'meta'))?.config || {};
		return { events: rows.slice(0, 30), counted: dedupeEvents(rows as any).length, received: rows.length, pixelId: cred.pixelId || null, testCode: Boolean(cred.testEventCode), publicKey: c.project.is_demo ? null : c.project.public_key };
	}

	/* ---------- Instagram ---------- */
	private async instagram(c: Ctx) {
		const cred = await this.integrations.credentials(c, 'meta');
		if (!cred?.igUserId) fail('no_instagram', say('اكتب رقم حساب إنستجرام الاحترافي في ربط ميتا الأول.', 'Enter the Instagram professional account ID in the Meta connection first.'), 409);
		return { id: cred.igUserId as string, meta: await this.integrations.meta(c) };
	}

	async instagramLimit(c: Ctx) {
		if (c.project.is_demo) return { total: null, used: null, left: null, demo: true };
		const { id, meta } = await this.instagram(c);
		return platformCall(() => meta.instagramLimit(id));
	}

	/** Public and immediate, so the screen asks for a separate confirmation first. */
	async publish(c: Ctx, contentId: string, body: any) {
		if (body?.confirm !== true) fail('confirm_required', say('محتاجين تأكيدك قبل النشر.', 'We need your confirmation before publishing.'));
		const item = await this.store.get('mkt_content_items', c.workspace.id, contentId);
		if (item.project_id !== c.project.id || item.kind !== 'post') fail('bad_kind', say('النشر على إنستجرام للبوستات بس.', 'Only posts can be published to Instagram.'));
		if (!['approved', 'scheduled'].includes(item.status)) fail('not_approved', say('وافق على البوست الأول.', 'Approve the post first.'));
		if (c.project.is_demo) return this.store.update('mkt_content_items', { id: item.id }, { status: 'published', published_at: new Date(), published_ref: 'demo' });
		if (!item.meta?.image_url) fail('no_image', say('إنستجرام محتاج صورة. ضيف لينك صورة JPEG مفتوح للكل.', 'Instagram needs a picture. Add a public link to a JPEG.'));
		const { id, meta } = await this.instagram(c);
		const locked = await this.store.update('mkt_content_items', { id: item.id, status: item.status }, { status: 'publishing' });
		if (!locked) fail('busy', say('البوست بيتنشر دلوقتي.', 'The post is being published now.'), 409);
		try {
			return await platformCall(async () => {
				const limit = await meta.instagramLimit(id);
				if (limit && limit.left < 1) fail('limit', say(`وصلت لحد النشر في 24 ساعة (${limit.total}). جرّب بكرة.`, `You reached the 24-hour publishing limit (${limit.total}). Try tomorrow.`), 429);
				const ref = await meta.instagramPublish(id, { imageUrl: item.meta.image_url, caption: item.body });
				await this.store.audit(c.workspace.id, c.userId, 'content.instagram_publish', item.title, null, { mediaId: ref });
				return this.store.update('mkt_content_items', { id: item.id }, { status: 'published', published_at: new Date(), published_ref: ref });
			});
		} catch (error) {
			await this.store.update('mkt_content_items', { id: item.id, status: 'publishing' }, { status: 'approved' });
			throw error;
		}
	}

	/* ---------- Search engines ---------- */
	async seo(c: Ctx, url: string) {
		const target = String(url || c.project.brief?.saleLink || '').trim();
		if (!target) fail('link_required', say('اكتب لينك الصفحة.', 'Write the page link.'));
		const started = Date.now();
		const page = await safeFetch(target).catch(error => fail('page_failed', say(`الصفحة ما فتحتش: ${error?.message || 'مفيش رد'}`, `The page did not open: ${error?.message || 'no response'}`), 422));
		return inspectSeo(page, Date.now() - started);
	}
}
