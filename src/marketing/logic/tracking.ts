import { createHash } from 'crypto';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');

export function normalizeEmail(email: any): string | null {
	const value = String(email || '').trim().toLowerCase();
	return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) ? value : null;
}

/** Digits with the country code, no plus and no leading zeros, as Meta asks before hashing. */
export function normalizePhone(phone: any, countryCode = '20'): string | null {
	const text = String(phone || '').replace(/[٠-٩]/g, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).trim();
	const international = text.startsWith('+') || text.startsWith('00');
	let digits = text.replace(/\D/g, '');
	if (text.startsWith('00')) digits = digits.slice(2);
	if (!digits) return null;
	if (!international && digits.startsWith('0')) digits = countryCode + digits.replace(/^0+/, '');
	return digits.length >= 8 && digits.length <= 15 ? digits : null;
}

export type TrackInput = {
	eventName: string;
	eventId: string;
	eventTime?: number;
	url?: string;
	email?: string;
	phone?: string;
	fbp?: string;
	fbc?: string;
	ip?: string;
	userAgent?: string;
	valueMinor?: number | null;
	currency?: string | null;
	consent: boolean;
	countryCode?: string;
};

/** One website event for Meta's Conversions API. Identity goes only with consent; email and phone only hashed. */
export function websiteEvent(input: TrackInput) {
	const user: any = {};
	if (input.consent) {
		const email = normalizeEmail(input.email);
		const phone = normalizePhone(input.phone, input.countryCode);
		if (email) user.em = [sha(email)];
		if (phone) user.ph = [sha(phone)];
		if (input.fbp) user.fbp = input.fbp;
		if (input.fbc) user.fbc = input.fbc;
		if (input.ip) user.client_ip_address = input.ip;
		if (input.userAgent) user.client_user_agent = input.userAgent;
	}
	const event: any = {
		event_name: input.eventName,
		event_id: input.eventId,
		event_time: input.eventTime || Math.floor(Date.now() / 1000),
		action_source: 'website',
		user_data: user,
	};
	if (input.url) event.event_source_url = input.url;
	if (input.valueMinor != null && input.currency) event.custom_data = { value: input.valueMinor / 100, currency: input.currency };
	return event;
}

/** A sale that closed in WhatsApp after a click-to-WhatsApp ad. */
export function whatsappPurchaseEvent(input: { ctwaClid: string; wabaId: string; valueMinor: number; currency: string; eventId: string; eventTime?: number }) {
	return {
		event_name: 'Purchase',
		event_id: input.eventId,
		event_time: input.eventTime || Math.floor(Date.now() / 1000),
		action_source: 'business_messaging',
		messaging_channel: 'whatsapp',
		user_data: { whatsapp_business_account_id: input.wabaId, ctwa_clid: input.ctwaClid },
		custom_data: { value: input.valueMinor / 100, currency: input.currency },
	};
}

/** Adds campaign tags to a link and keeps whatever the link already had. */
export function withUtm(link: string, tags: { source: string; medium: string; campaign: string; content?: string }): string {
	const url = new URL(link);
	if (!/^https?:$/.test(url.protocol)) throw new Error('bad link');
	const slug = (v: string) => v.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 80);
	for (const [key, value] of Object.entries(tags)) if (value && !url.searchParams.has(`utm_${key}`)) url.searchParams.set(`utm_${key}`, slug(value));
	return url.toString();
}

/** Browser and server copies of one event count once: same name and id within 48 hours. */
export function dedupeEvents<T extends { event_name: string; event_id: string; created_at: any }>(rows: T[]): T[] {
	const seen = new Map<string, number>();
	const counted: T[] = [];
	for (const row of [...rows].sort((a, b) => +new Date(a.created_at) - +new Date(b.created_at))) {
		const key = `${row.event_name}|${row.event_id}`;
		const at = +new Date(row.created_at);
		const first = seen.get(key);
		if (first !== undefined && at - first <= 48 * 3_600_000) continue;
		seen.set(key, at);
		counted.push(row);
	}
	return counted;
}
