import { MetaWhatsAppBulkService } from './meta-whatsapp-bulk.service';

/** One queued customer; Meta itself is replaced, nothing is sent. */
function setup(labelId: string | null, addToConversation = jest.fn().mockResolvedValue(undefined)) {
	const job: any = { id: 'job', status: 'queued', configId: 'cfg', createdBy: 'me', rateLimitPerMinute: 60, templateName: 't', templateLanguage: 'ar', templateComponents: { labelId } };
	const item: any = { id: 'i', jobId: 'job', waId: '201000000011', status: 'queued', attemptCount: 0 };
	const update: any = { update: () => update, set: () => update, where: () => update, andWhere: () => update, execute: async () => ({}) };
	const jobRepo = {
		findOne: async ({ where }: any) => (where.id || ['queued', 'running'].includes(job.status) ? job : null),
		save: async (row: any) => row,
		increment: jest.fn(),
	};
	const itemRepo = {
		createQueryBuilder: () => update,
		findOne: async () => (item.status === 'queued' ? item : null),
		save: async (row: any) => row,
	};
	const sendTemplate = jest.fn().mockResolvedValue({ id: 'm', wamid: 'w', conversationId: 'conv' });
	const service: any = new MetaWhatsAppBulkService(
		jobRepo as any, itemRepo as any, {} as any, {} as any, {} as any, {} as any,
		{ sendTemplate } as any, { log: jest.fn() } as any, { addToConversation } as any,
	);
	service.previouslySentWaIds = async () => new Set();
	service.resolveComponentsForItem = async () => [];
	service.logger = { warn: jest.fn(), error: jest.fn(), log: jest.fn() };
	return { service, item, sendTemplate, addToConversation };
}

describe('MetaWhatsAppBulkService campaign category', () => {
	it('puts the customer in the category once the message is out', async () => {
		const { service, item, addToConversation } = setup('label');
		await service.processQueue();
		expect(item.status).toBe('sent');
		expect(addToConversation).toHaveBeenCalledWith('cfg', 'conv', 'label');
	});

	it('does not touch categories for a campaign without one', async () => {
		const { service, addToConversation } = setup(null);
		await service.processQueue();
		expect(addToConversation).not.toHaveBeenCalled();
	});

	it('still counts the message as sent, and sends it once, when the category fails', async () => {
		const { service, item, sendTemplate } = setup('label', jest.fn().mockRejectedValue(new Error('db')));
		await service.processQueue();
		expect(item.status).toBe('sent');
		expect(sendTemplate).toHaveBeenCalledTimes(1);
	});
});
