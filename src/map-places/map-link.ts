import { BadRequestException } from '@nestjs/common';

/** Only these hosts are ever contacted, at every hop, so a link cannot steer the server anywhere else. */
const HOSTS = [
	/^(maps\.app\.)?goo\.gl$/,
	/^([a-z0-9-]+\.)*google\.(com|[a-z]{2}|com?\.[a-z]{2})$/,
	/^g\.co$/,
	/^maps\.apple(\.com)?$/,
	/^(www\.|ul\.)?waze\.com$/,
	/^osm\.org$/,
	/^(www\.)?openstreetmap\.org$/,
];
const MAX_HOPS = 6;

export function isMapUrl(value: string): boolean {
	try {
		const url = new URL(value);
		return url.protocol === 'https:' && !url.port && !url.username && HOSTS.some((host) => host.test(url.hostname));
	} catch {
		return false;
	}
}

/**
 * Follows a short map link and returns every address on the way. The page reads the point out of
 * them, so all the link formats are understood in one place. No page body is read.
 */
export async function expandMapLink(start: string, get: typeof fetch = fetch): Promise<string[]> {
	let url = start.trim().replace(/^http:/i, 'https:');
	if (!isMapUrl(url)) throw new BadRequestException('This is not a supported map link');
	const urls = [url];
	for (let hop = 0; hop < MAX_HOPS; hop += 1) {
		let next: string | null;
		try {
			const response = await get(url, { redirect: 'manual', headers: { 'user-agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(8000) });
			next = response.headers.get('location');
			void response.body?.cancel().catch(() => undefined);
		} catch {
			if (urls.length > 1) break;
			throw new BadRequestException('The link could not be opened');
		}
		if (!next) break;
		url = new URL(next, url).href.replace(/^http:/i, 'https:');
		if (!isMapUrl(url)) break;
		urls.push(url);
	}
	return urls;
}
