import { BaileysProvider } from './baileys.provider';

const key = { remoteJid: '120363000000000001@g.us', participant: '201000000001@s.whatsapp.net', id: 'MSG1', fromMe: false };
const normalize = (message: any) => (new BaileysProvider('account-test') as any).normalizeWaMessage({ key, message, messageTimestamp: 1766000000 });

describe('album announcement and hidden messages', () => {
	it('does not show the album announcement: the pictures come on their own', () => {
		expect(normalize({ albumMessage: { expectedImageCount: 3 }, messageContextInfo: {} })).toBeNull();
		expect(normalize({ associatedChildMessage: { message: { imageMessage: { mimetype: 'image/jpeg' } } } }).type).toBe('image');
	});

	it('shows a card for a message WhatsApp hides from linked devices, instead of dropping it', () => {
		expect(normalize({ placeholderMessage: { type: 0 } })).toMatchObject({ type: 'unsupported', text: 'placeholderMessage' });
	});
});
