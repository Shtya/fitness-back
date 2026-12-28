import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';

/** What the owner can connect from the page. `test` is the service that proves the key works. */
export const KEYS = {
	gemini: { env: 'CONTENT_STUDIO_GEMINI_API_KEY', also: 'GEMINI_API_KEY', test: 'gemini' },
	pexels: { env: 'PEXELS_API_KEY', test: 'pexels' },
	pixabay: { env: 'PIXABAY_API_KEY', test: 'pixabay' },
	meta: { env: 'CONTENT_STUDIO_META_TOKEN', test: 'meta' },
	buffer: { env: 'BUFFER_API_KEY', test: 'publish' },
	elevenlabs: { env: 'ELEVENLABS_API_KEY', test: 'voice' },
	claude: { env: 'CONTENT_STUDIO_ANTHROPIC_API_KEY', test: 'ai' },
	telegram: { env: 'CONTENT_STUDIO_TELEGRAM_BOT_TOKEN', test: 'telegram' },
	telegram_chat: { env: 'CONTENT_STUDIO_TELEGRAM_CHAT_ID', test: '' },
} as Record<string, { env: string; also?: string; test: string }>;

const keyOf = (secret: string) => createHash('sha256').update(`so7bafit:content-studio-keys:${secret}`).digest();
export function seal(value: string, secret: string) {
	const iv = randomBytes(12);
	const c = createCipheriv('aes-256-gcm', keyOf(secret), iv);
	const body = Buffer.concat([c.update(value, 'utf8'), c.final()]);
	return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
}
/** Null when it was locked with another server secret or was changed. */
export function unseal(sealed: string, secret: string): string | null {
	try {
		const raw = Buffer.from(sealed, 'base64');
		const d = createDecipheriv('aes-256-gcm', keyOf(secret), raw.subarray(0, 12));
		d.setAuthTag(raw.subarray(12, 28));
		return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
	} catch { return null; }
}
