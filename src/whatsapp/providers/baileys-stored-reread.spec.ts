import { BaileysProvider, rereadUnsupportedRaw, unreadableContentForStorage } from './baileys.provider';

const key = { remoteJid: '966597695007@s.whatsapp.net', id: 'MSGT', fromMe: false };
const normalize = (message: any) =>
	(new BaileysProvider('account-test') as any).normalizeWaMessage({ key, message, messageTimestamp: 1766230000 });
/** What a database row holds: JSON, so Buffers become { type, data }. */
const throughDb = (value: any) => JSON.parse(JSON.stringify(value));

describe('business messages from a sales bot', () => {
	it('buttons message with a text body and reply buttons', () => {
		const out = normalize({
			buttonsMessage: {
				contentText: 'بعد اطلاعك على الملف، يمكنك اختيار الخطوة المناسبة لك',
				footerText: 'Elite Gate',
				headerType: 1,
				buttons: [
					{ buttonId: 'a', buttonText: { displayText: 'حجز موعد المبيعات' }, type: 1 },
					{ buttonId: 'b', buttonText: { displayText: 'الوسيط المعتمد' }, type: 1 },
				],
			},
			messageContextInfo: { messageSecret: Buffer.alloc(32, 1) },
		});
		expect(out.type).toBe('text');
		expect(out.text).toContain('▸ حجز موعد المبيعات');
	});

	it('buttons message with a document on top', () => {
		const out = normalize({
			buttonsMessage: {
				documentMessage: { url: 'https://mmg.whatsapp.net/d', mimetype: 'application/pdf', fileName: 'brochure.pdf', mediaKey: Buffer.alloc(32, 2) },
				contentText: 'تفاصيل المشروع',
				buttons: [{ buttonText: { displayText: 'أرسل لي التفاصيل' } }],
				headerType: 3,
			},
		});
		expect(out.type).toBe('document');
		expect(out.attachments).toHaveLength(1);
	});

	it('hydrated template with url and reply buttons', () => {
		const out = normalize({
			templateMessage: {
				hydratedTemplate: {
					hydratedContentText: 'السلام عليكم ahmed، استلمنا طلبك',
					hydratedFooterText: 'TEJAN JEDDAH',
					hydratedButtons: [
						{ index: 0, quickReplyButton: { displayText: 'أرسل لي التفاصيل', id: 'x' } },
						{ index: 1, urlButton: { displayText: 'تفاصيل المشروع', url: 'https://example.com' } },
					],
					templateId: '1',
				},
				templateId: '1',
			},
		});
		expect(out.type).toBe('text');
		expect(out.text).toContain('▸ تفاصيل المشروع');
	});
});

describe('a message this server cannot read is kept whole and read again later', () => {
	it('stores the content and reads it once the code knows the kind', () => {
		// a kind no code reads: kept as "not supported" with its content
		const unknown = normalize({ someFutureMessage: { text: 'x' } });
		expect(unknown.type).toBe('unsupported');
		const stored = throughDb(unreadableContentForStorage(unknown));
		expect(stored.unsupportedContent.someFutureMessage.text).toBe('x');
		expect(rereadUnsupportedRaw(stored)).toBeNull();

		// a template saved by an older server: the stored content reads as text now
		const template = {
			templateMessage: { hydratedTemplate: { hydratedContentText: 'Hello', hydratedButtons: [{ quickReplyButton: { displayText: 'Yes' } }] } },
			messageContextInfo: { messageSecret: Buffer.alloc(32, 3) },
		};
		const old = throughDb({ key, messageTimestamp: 1766230000, unsupportedContent: template });
		const reread = rereadUnsupportedRaw(old);
		expect(reread?.type).toBe('text');
		expect(reread?.text).toContain('▸ Yes');
	});

	it('brings media bytes back as Buffers', () => {
		const stored = throughDb({
			key,
			messageTimestamp: 1766230000,
			unsupportedContent: { buttonsMessage: { imageMessage: { url: 'https://mmg.whatsapp.net/i', mimetype: 'image/jpeg', mediaKey: Buffer.alloc(32, 4) }, contentText: 'Hi' } },
		});
		const reread = rereadUnsupportedRaw(stored);
		expect(reread?.type).toBe('image');
		expect(Buffer.isBuffer(reread?.raw?.message?.buttonsMessage?.imageMessage?.mediaKey)).toBe(true);
	});
});
