import { MetaWhatsAppCloudApiService } from './meta-whatsapp-cloud-api.service';
import { MetaWhatsAppConversationsService } from './meta-whatsapp-conversations.service';
import { MetaWhatsAppWebhookService } from './meta-whatsapp-webhook.service';

describe('Meta WhatsApp: how far our message got', () => {
	async function after(...updates: string[]) {
		const message: any = { status: 'sent' };
		const service: any = Object.create(MetaWhatsAppWebhookService.prototype);
		service.messageRepo = { findOne: async () => message, save: async () => message };
		for (const status of updates) await service.processStatuses([{ id: 'wamid', status }]);
		return message.status;
	}

	it.each([
		['delivered then read', ['delivered', 'read'], 'read'],
		['a late "delivered" does not undo "read"', ['read', 'delivered'], 'read'],
		['a voice note that was played counts as read', ['played'], 'read'],
		['a late "sent" does not hide a failure', ['failed', 'sent'], 'failed'],
		['an unknown status changes nothing', ['something'], 'sent'],
	])('%s', async (_name, updates, expected) => {
		await expect(after(...updates)).resolves.toBe(expected);
	});
});

describe('Meta WhatsApp: chat extras', () => {
	const realFetch = global.fetch;
	afterEach(() => {
		global.fetch = realFetch;
	});

	it('asks Meta for the typing indicator on the received message', async () => {
		const fetchMock = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ success: true }) }));
		global.fetch = fetchMock as any;
		const api = new MetaWhatsAppCloudApiService({ get: () => undefined } as any);
		await api.showTyping('token', '111', 'wamid.x');
		const [url, init] = fetchMock.mock.calls[0] as any;
		expect(url).toMatch(/\/111\/messages$/);
		expect(JSON.parse(init.body)).toEqual({
			messaging_product: 'whatsapp',
			status: 'read',
			message_id: 'wamid.x',
			typing_indicator: { type: 'text' },
		});
	});

	it.each([[0, 1], [4, 4]])('marking unread with %i unread leaves %i', async (before, expected) => {
		const update = jest.fn();
		const service: any = Object.create(MetaWhatsAppConversationsService.prototype);
		Object.assign(service, {
			ownerConfigId: async () => 'cfg',
			findEntity: async () => ({ id: 'c', unreadCount: before }),
			toConversationDto: async (c: any) => c,
			conversationRepo: { update },
		});
		await service.markUnread('u', 'c');
		expect(update).toHaveBeenCalledWith({ id: 'c' }, { unreadCount: expected });
	});
});
