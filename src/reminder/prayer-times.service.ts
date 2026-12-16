import { Injectable, Logger } from '@nestjs/common';

type Day = Record<string, string>;
const RETRY_MS = 10 * 60_000;

/**
 * Prayer times by city: the same source and method (Egyptian General Authority) as the web page.
 * Only the city and the country are sent.
 */
@Injectable()
export class PrayerTimesService {
	private readonly logger = new Logger(PrayerTimesService.name);
	private readonly months = new Map<string, { at: number; days: Promise<Day[]> }>();

	/** The times of this month and the next one, by day. */
	async table(city: string, country: string, now: Date): Promise<Record<string, Day>> {
		const year = now.getUTCFullYear();
		const month = now.getUTCMonth();
		const found: Record<string, Day> = {};
		for (const d of [new Date(Date.UTC(year, month, 1)), new Date(Date.UTC(year, month + 1, 1))]) {
			const key = d.toISOString().slice(0, 7);
			const days = await this.month(city || 'Cairo', country || 'Egypt', key);
			days.forEach((day, i) => (found[`${key}-${String(i + 1).padStart(2, '0')}`] = day));
		}
		return found;
	}

	async around(city: string, country: string, now: Date) {
		const days = await this.table(city, country, now);
		return (dateKey: string, prayer: string) => days[dateKey]?.[prayer] ?? null;
	}

	private month(city: string, country: string, key: string): Promise<Day[]> {
		const id = `${city}|${country}|${key}`.toLowerCase();
		const known = this.months.get(id);
		if (known && (known.at === 0 || Date.now() - known.at < RETRY_MS)) return known.days;
		if (this.months.size > 2000) this.months.clear();
		const entry = { at: 0, days: this.fetchMonth(city, country, key) };
		this.months.set(id, entry);
		void entry.days.then(days => {
			if (!days.length) entry.at = Date.now();
		});
		return entry.days;
	}

	private async fetchMonth(city: string, country: string, key: string): Promise<Day[]> {
		try {
			const [year, month] = key.split('-').map(Number);
			const query = new URLSearchParams({ city, country, method: '5' });
			const res = await fetch(`https://api.aladhan.com/v1/calendarByCity/${year}/${month}?${query}`, { signal: AbortSignal.timeout(10_000) });
			const json: any = await res.json();
			return Array.isArray(json?.data) ? json.data.map((d: any) => d?.timings ?? {}) : [];
		} catch (error: any) {
			this.logger.warn(`Prayer times are not available: ${error?.message}`);
			return [];
		}
	}
}
