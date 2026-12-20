import {
	BaileysProvider,
	flattenButtonsMessage,
	flattenInteractiveMessage,
	flattenListMessage,
	flattenTemplateMessage,
	STICKER_AUDIO_SUFFIX,
	stickerAudioOf,
} from './baileys.provider';
import { protoFieldBytes } from './baileys-proto-extras';
import { reviveBaileysWaMessage, sanitizeBaileysWaMessage } from '../utils/baileys-media-raw';

const key = { remoteJid: '201000000001@s.whatsapp.net', id: 'MSG1', fromMe: false };
const normalize = (message: any) => (new BaileysProvider('account-test') as any).normalizeWaMessage({ key, message, messageTimestamp: 1766000000 });

describe('business templates in the interactive format', () => {
	const interactive = {
		body: { text: 'السلام عليكم ahmed، استلمنا طلبك.' },
		footer: { text: 'TEJAN JEDDAH' },
		nativeFlowMessage: {
			buttons: [
				{ name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: 'أرسل لي التفاصيل', id: 'a' }) },
				{ name: 'cta_url', buttonParamsJson: JSON.stringify({ display_text: 'تحديد وقت للتواصل', url: 'https://example.com' }) },
				{ name: 'broken', buttonParamsJson: '{not json' },
			],
		},
	};

	it('become text with the buttons as lines the chat draws as buttons', () => {
		const flat = flattenTemplateMessage({ interactiveMessageTemplate: interactive });
		expect(flat.extendedTextMessage.text).toBe(
			'السلام عليكم ahmed، استلمنا طلبك.\n\nTEJAN JEDDAH\n\n▸ أرسل لي التفاصيل\n▸ تحديد وقت للتواصل',
		);
	});

	it('show in the chat as text, not as "not supported"', () => {
		const out = normalize({ templateMessage: { interactiveMessageTemplate: interactive, templateId: '1' } });
		expect(out.type).toBe('text');
		expect(out.text).toContain('▸ أرسل لي التفاصيل');
	});

	it('also when the chat has disappearing messages on', () => {
		const out = normalize({ ephemeralMessage: { message: { templateMessage: { interactiveMessageTemplate: interactive } } } });
		expect(out.type).toBe('text');
		expect(out.text).toContain('TEJAN JEDDAH');
	});

	it('keep a picture header as the picture', () => {
		const image = { url: 'https://mmg.whatsapp.net/x', mimetype: 'image/jpeg' };
		const flat = flattenInteractiveMessage({ header: { imageMessage: image, hasMediaAttachment: true }, body: { text: 'Menu' } });
		expect(flat.imageMessage.caption).toBe('Menu');
		expect(normalize({ interactiveMessage: { header: { imageMessage: image }, body: { text: 'Menu' } } }).type).toBe('image');
	});

	it('read a carousel card by card', () => {
		const flat = flattenInteractiveMessage({ body: { text: 'Offers' }, carouselMessage: { cards: [{ body: { text: 'One' } }, { header: { title: 'Two' }, body: { text: 'second' } }] } });
		expect(flat.extendedTextMessage.text).toBe('Offers\n\nOne\n\nTwo\nsecond');
	});
});

describe('older business messages', () => {
	it('buttons message', () => {
		const flat = flattenButtonsMessage({ contentText: 'Pick one', footerText: 'Shop', buttons: [{ buttonText: { displayText: 'Yes' } }, { buttonText: { displayText: 'No' } }] });
		expect(flat.extendedTextMessage.text).toBe('Pick one\n\nShop\n\n▸ Yes\n▸ No');
	});

	it('list message', () => {
		const flat = flattenListMessage({ title: 'Menu', description: 'Choose', buttonText: 'Open', sections: [{ rows: [{ title: 'Tea' }, { title: 'Coffee' }] }] });
		expect(flat.extendedTextMessage.text).toBe('Menu\n\nChoose\n\n▸ Tea\n▸ Coffee');
	});
});

describe('stickers with sound', () => {
	const sound = { url: 'https://mmg.whatsapp.net/a', directPath: '/a', mediaKey: Buffer.from('ak'), mimetype: 'audio/ogg; codecs=opus', seconds: 4, fileLength: 9000 };
	const sticker = { url: 'https://mmg.whatsapp.net/s', directPath: '/s', mediaKey: Buffer.from('sk'), mimetype: 'image/webp', isAnimated: true };

	it('show as a sticker with its sound as a second attachment', () => {
		const out = normalize({ audioStickerMessage: { message: { stickerMessage: { ...sticker, audioMessage: sound } } } });
		expect(out.type).toBe('sticker');
		expect(out.attachments.map((a: any) => [a.type, a.providerMediaId])).toEqual([
			['sticker', 'MSG1'],
			['audio', `MSG1${STICKER_AUDIO_SUFFIX}`],
		]);
		expect(out.attachments[1].mimeType).toBe('audio/ogg; codecs=opus');
	});

	it('a sound next to the sticker counts too, and a plain sticker has none', () => {
		expect(stickerAudioOf({ stickerMessage: sticker, audioMessage: sound })).toBe(sound);
		expect(normalize({ stickerMessage: sticker }).attachments).toHaveLength(1);
	});

	it('keep the sound when stored and read back (download after a restart)', () => {
		const stored = JSON.parse(
			JSON.stringify(sanitizeBaileysWaMessage({ key, messageTimestamp: 1, message: { audioStickerMessage: { message: { stickerMessage: { ...sticker, audioMessage: sound } } } } })),
		);
		expect(stored.message.stickerMessage.audioMessage.mediaKey).toBe(Buffer.from('ak').toString('base64'));
		const revived: any = reviveBaileysWaMessage(stored);
		expect(Buffer.isBuffer(revived.message.stickerMessage.audioMessage.mediaKey)).toBe(true);
		expect(stickerAudioOf(revived.message).directPath).toBe('/a');
	});
});

describe('protoFieldBytes', () => {
	it('finds a length-delimited field past varints, fixed and multi-byte tags', () => {
		// field 1 varint 300, field 2 fixed64, field 134 bytes "hi", field 26 bytes "x"
		const bytes = Uint8Array.from([0x08, 0xac, 0x02, 0x11, 1, 2, 3, 4, 5, 6, 7, 8, 0xb2, 0x08, 2, 0x68, 0x69, 0xd2, 0x01, 1, 0x78]);
		expect(Buffer.from(protoFieldBytes(bytes, 134)!).toString()).toBe('hi');
		expect(Buffer.from(protoFieldBytes(bytes, 26)!).toString()).toBe('x');
		expect(protoFieldBytes(bytes, 5)).toBeNull();
	});

	it('gives up on broken bytes instead of throwing', () => {
		expect(protoFieldBytes(Uint8Array.from([0xb2, 0x08, 50, 1]), 134)).toBeNull();
	});
});
