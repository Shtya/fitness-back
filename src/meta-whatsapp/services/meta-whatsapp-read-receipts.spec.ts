import { MetaWhatsAppConversationsService } from './meta-whatsapp-conversations.service';
import { MetaWhatsAppMessagingService } from './meta-whatsapp-messaging.service';

const flush = () => new Promise(resolve => setImmediate(resolve));

describe('blue ticks', () => {
	function messaging(send: () => Promise<any>, wamid: string | null = 'wamid.in') {
		const cloud = { sendText: jest.fn(send), markAsRead: jest.fn().mockRejectedValue(new Error('Meta is down')) };
		const conversations = {
			findEntity: async () => ({ id: 'c1', waId: '201000000000' }),
			syncLastInboundAt: async () => null,
			resolveCustomerCareWindow: async () => ({ lastInboundAt: new Date() }),
			touchConversation: async () => null,
			serializeMessage: (m: any) => m,
			lastInboundWamid: async () => wamid,
		};
		const repo = { create: (m: any) => m, save: async (m: any) => m };
		const config = {
			getOrCreate: async () => ({ id: 'cfg' }),
			requireRuntime: async () => ({ secrets: { accessToken: 't' }, config: { phoneNumberId: '1' } }),
		};
		const service = new MetaWhatsAppMessagingService(
			repo as any, {} as any, config as any, cloud as any, conversations as any, { log: async () => null } as any, {} as any,
		);
		return { service, cloud };
	}

	it('marks the customer message as read once an answer is sent, and a failure there does not matter', async () => {
		const { service, cloud } = messaging(async () => ({ wamid: 'wamid.out', raw: {} }));
		const message: any = await service.sendText('u', { conversationId: 'c1', text: 'Hi' } as any);
		await flush();
		expect(message.status).toBe('sent');
		expect(cloud.markAsRead).toHaveBeenCalledWith('t', '1', 'wamid.in');
	});

	it('leaves it unread when the answer did not go out', async () => {
		const { service, cloud } = messaging(async () => { throw new Error('no'); });
		await expect(service.sendText('u', { conversationId: 'c1', text: 'Hi' } as any)).rejects.toThrow('no');
		await flush();
		expect(cloud.markAsRead).not.toHaveBeenCalled();
	});

	it('allows "typing" only after their last message was answered', async () => {
		const ask = (newest: string) => {
			const service: any = Object.create(MetaWhatsAppConversationsService.prototype);
			service.findEntity = async () => ({});
			service.ownerConfigId = async () => 'cfg';
			service.messageRepo = {
				findOne: async ({ where }: any) => (where.direction ? { wamid: 'wamid.in' } : { direction: newest }),
			};
			return service.answeredInboundWamid('u', 'c1');
		};
		expect(await ask('inbound')).toBeNull();
		expect(await ask('outbound')).toBe('wamid.in');
	});
});
