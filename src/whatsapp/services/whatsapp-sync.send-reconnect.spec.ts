import { BadRequestException } from '@nestjs/common';
import { WhatsAppSyncService } from './whatsapp-sync.service';

function createService(providers: Record<string, unknown>) {
	const none = {} as any;
	return new WhatsAppSyncService(none, none, none, none, none, none, none, none, none, none, providers as any, { emitAccountEvent: jest.fn() } as any, none, none, none, none, none);
}

describe('a send during a reconnect', () => {
	it('waits for the session to come back instead of failing with "not connected"', async () => {
		const provider = { state: 'reconnecting', getState() { return this.state; } };
		const providers = {
			getProvider: jest.fn(() => provider),
			waitUntilConnected: jest.fn(async () => {
				provider.state = 'connected';
				return true;
			}),
		};
		const service = createService(providers);
		await expect((service as any).providerForSend('account-1')).resolves.toBe(provider);
		expect(providers.waitUntilConnected).toHaveBeenCalledWith('account-1', 15_000);
	});

	it('does not wait when the session is already connected', async () => {
		const provider = { getState: () => 'connected' };
		const providers = { getProvider: () => provider, waitUntilConnected: jest.fn() };
		await expect((createService(providers) as any).providerForSend('account-1')).resolves.toBe(provider);
		expect(providers.waitUntilConnected).not.toHaveBeenCalled();
	});

	it('fails at once when the account needs a new link (no reconnect is coming)', async () => {
		const providers = { getProvider: () => ({ getState: () => 'qr_pending' }), waitUntilConnected: jest.fn() };
		await expect((createService(providers) as any).providerForSend('account-1')).rejects.toBeInstanceOf(BadRequestException);
		expect(providers.waitUntilConnected).not.toHaveBeenCalled();
	});

	it('still fails with "not connected" when the reconnect does not come back in time', async () => {
		const providers = { getProvider: () => ({ getState: () => 'connecting' }), waitUntilConnected: jest.fn(async () => false) };
		await expect((createService(providers) as any).providerForSend('account-1')).rejects.toThrow('WhatsApp account is not connected');
	});
});
