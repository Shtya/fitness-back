/**
 * Types a browser would run as a page or script if the file were opened from our domain. They can
 * be sent and received like any document, but must only ever leave our server as a download.
 */
const BROWSER_ACTIVE_TYPES = new Set([
	'text/html',
	'application/xhtml+xml',
	'image/svg+xml',
	'text/xml',
	'application/xml',
	'text/javascript',
	'application/javascript',
	'application/x-javascript',
	'application/ecmascript',
	'text/ecmascript',
]);

export function isBrowserActiveType(mimeType: string | null | undefined): boolean {
	const base = String(mimeType || '')
		.toLowerCase()
		.split(';')[0]
		.trim();
	return BROWSER_ACTIVE_TYPES.has(base);
}
