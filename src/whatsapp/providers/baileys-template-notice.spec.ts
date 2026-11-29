import { flattenTemplateMessage, noticeText, unsupportedContentKinds } from './baileys.provider';

describe('business template messages', () => {
	it('become text: title, body, footer and the button labels', () => {
		const flat = flattenTemplateMessage({
			hydratedTemplate: {
				hydratedTitleText: 'Order #1042',
				hydratedContentText: 'Your order is on its way.',
				hydratedFooterText: 'Thanks for shopping',
				hydratedButtons: [
					{ index: 0, urlButton: { displayText: 'Track order', url: 'https://example.com' } },
					{ index: 1, quickReplyButton: { displayText: 'Talk to us', id: 'help' } },
					{ index: 2, callButton: { displayText: 'Call', phoneNumber: '+201000000000' } },
				],
			},
		});
		expect(flat.extendedTextMessage.text).toBe(
			'Order #1042\n\nYour order is on its way.\n\nThanks for shopping\n\n▸ Track order\n▸ Talk to us\n▸ Call',
		);
	});

	it('keep a picture header as the attachment, with the words as its caption', () => {
		const image = { url: 'https://mmg.whatsapp.net/x', mediaKey: Buffer.from('k'), mimetype: 'image/jpeg' };
		const flat = flattenTemplateMessage({
			hydratedFourRowTemplate: { imageMessage: image, hydratedContentText: 'New menu is out' },
		});
		expect(flat.imageMessage.url).toBe(image.url);
		expect(flat.imageMessage.caption).toBe('New menu is out');
	});

	it('is not unsupported any more', () => {
		const flat = flattenTemplateMessage({ hydratedTemplate: { hydratedContentText: 'hi' } });
		expect(unsupportedContentKinds(flat)).toEqual([]);
	});

	it('returns null for an empty template', () => {
		expect(flattenTemplateMessage({})).toBeNull();
	});
});

describe('WhatsApp notices', () => {
	it('message history shared, with the count when WhatsApp gives it', () => {
		expect(noticeText({ messageHistoryNotice: { messageHistoryMetadata: { messageCount: 24 } } })).toBe('history_shared:24');
		expect(noticeText({ messageHistoryNotice: {} })).toBe('history_shared');
		expect(noticeText({ conversation: 'hi' })).toBe('');
	});
});
