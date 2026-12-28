import { CITY_AREAS } from './fitness-cities';
import { placeKey } from './fitness-leads.utils';

/** "As many as there are": far above what a country's cities can return. */
export const MAX_PLACES_LIMIT = 20000;

/** Google stops at three pages of 20 for one question. */
export const PAGES_PER_QUERY = 3;

export type SearchStep = { keyword: string; city: string; place: string };

/**
 * What to ask, in order. A keyword goes round all the cities before the next one starts, so a small
 * limit is still spread over the country. Districts come last: a search that is already full never pays for them.
 */
export function searchPlan(keywords: string[], cities: string[]): SearchStep[] {
	const areas = cities.flatMap(city => (CITY_AREAS[city] || []).map(area => ({ city, place: `${area}, ${city}` })));
	const whole = cities.map(city => ({ city, place: city }));
	return [whole, areas].flatMap(places => keywords.flatMap(keyword => places.map(place => ({ keyword, ...place }))));
}

const phoneDigits = (place: any) =>
	String(place?.internationalPhoneNumber || place?.nationalPhoneNumber || '').replace(/\D/g, '');

const nameAt = (name: any, address: any) => (name && address ? `at:${String(name).slice(0, 512)}|${String(address).trim().slice(0, 1024)}` : '');

/** Keeps each business once: by its Google id, and by phone, as one number listed twice is still one person to message. */
export class PlaceCollector {
	private readonly seen = new Set<string>();
	private readonly saved = new Set<string>();
	count = 0;

	constructor(readonly limit: number) {}

	get full() {
		return this.count >= this.limit;
	}

	/** Businesses saved before the search was interrupted. Their Google id was not kept, so they are known by phone, address or map link. */
	remember(leads: { phone?: string | null; businessName?: string; address?: string | null; sourceUrl?: string | null }[]) {
		for (const lead of leads) {
			const digits = String(lead.phone || '').replace(/\D/g, '');
			if (digits.length >= 8) this.seen.add(`tel:${digits}`);
			const at = nameAt(lead.businessName, lead.address);
			if (at) this.saved.add(at);
			if (lead.sourceUrl) this.saved.add(lead.sourceUrl);
			this.count += 1;
		}
	}

	private wasSaved(place: any) {
		return (
			this.saved.has(nameAt(place?.displayName?.text, place?.formattedAddress || place?.shortFormattedAddress)) ||
			this.saved.has(place?.googleMapsUri)
		);
	}

	/** The new ones, never more than the limit allows. */
	take(places: any[]): any[] {
		return places.filter(place => {
			if (this.full) return false;
			const key = placeKey(place);
			const digits = phoneDigits(place);
			const phone = digits.length >= 8 ? `tel:${digits}` : '';
			if (!key || this.seen.has(key) || (phone && this.seen.has(phone)) || this.wasSaved(place)) return false;
			this.seen.add(key);
			if (phone) this.seen.add(phone);
			this.count += 1;
			return true;
		});
	}
}

/** Runs `work` over the items, a few at a time; `work` returning false ends the run. */
export async function inParallel<T>(items: T[], size: number, work: (item: T) => Promise<boolean>) {
	let next = 0;
	let go = true;
	await Promise.all(
		Array.from({ length: Math.min(size, items.length) }, async () => {
			while (go && next < items.length) {
				const item = items[next++];
				if (!(await work(item))) go = false;
			}
		}),
	);
	return go;
}
