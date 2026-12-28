import { expandMapLink, isMapUrl } from './map-link';

const redirects = (map: Record<string, string>) =>
	jest.fn(async (url: any) => ({ headers: new Headers(map[url] ? { location: map[url] } : {}), body: null })) as any;

describe('map links', () => {
	it('knows map sites and refuses look-alikes and inside addresses', () => {
		for (const url of ['https://maps.app.goo.gl/x', 'https://www.google.com.eg/maps', 'https://maps.apple.com/?ll=1,2', 'https://waze.com/ul']) expect(isMapUrl(url)).toBe(true);
		for (const url of ['https://google.com.evil.net/', 'https://evilgoogle.com/', 'http://maps.google.com/', 'https://127.0.0.1/', 'https://maps.google.com:8443/', 'https://a@maps.google.com/', 'file:///etc/passwd']) expect(isMapUrl(url)).toBe(false);
	});

	it('returns every address on the way', async () => {
		const get = redirects({ 'https://maps.app.goo.gl/x': 'http://maps.google.com/?q=30.06,30.93' });
		expect(await expandMapLink('https://maps.app.goo.gl/x', get)).toEqual(['https://maps.app.goo.gl/x', 'https://maps.google.com/?q=30.06,30.93']);
	});

	it('never opens an address outside the list, and stops on a loop', async () => {
		const away = redirects({ 'https://maps.app.goo.gl/x': 'https://169.254.169.254/latest' });
		expect(await expandMapLink('https://maps.app.goo.gl/x', away)).toHaveLength(1);
		expect(away).toHaveBeenCalledTimes(1);
		const loop = redirects({ 'https://goo.gl/a': 'https://goo.gl/a' });
		expect(await expandMapLink('https://goo.gl/a', loop)).toHaveLength(7);
		await expect(expandMapLink('https://example.com/', loop)).rejects.toThrow('not a supported');
	});
});
