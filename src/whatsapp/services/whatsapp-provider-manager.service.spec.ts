import { WhatsAppProviderManagerService } from './whatsapp-provider-manager.service';
import { WhatsAppAccountStatus } from '../entities/whatsapp.entity';

describe('WhatsAppProviderManagerService event isolation', () => {
	function createService() {
		const accountRepo = {
			update: jest.fn().mockResolvedValue(undefined),
			find: jest.fn().mockResolvedValue([]),
			findOne: jest.fn().mockResolvedValue({
				status: WhatsAppAccountStatus.DISCONNECTED,
			}),
			findOneBy: jest.fn().mockResolvedValue({
				status: WhatsAppAccountStatus.DISCONNECTED,
			}),
			findOneByOrFail: jest.fn().mockResolvedValue({
				id: 'account-1',
				status: WhatsAppAccountStatus.DISCONNECTED,
				providerName: 'wppconnect',
			}),
		};
		const logRepo = {
			create: jest.fn(value => value),
			save: jest.fn().mockResolvedValue(undefined),
		};
		const accessRepo = {
			find: jest.fn().mockResolvedValue([]),
		};
		const messageRepo = {
			findOne: jest.fn().mockResolvedValue(null),
			save: jest.fn(),
		};
		const gateway = {
			emitAccountEvent: jest.fn(),
		};
		const notifications = {
			create: jest.fn(),
		};
		const sessions = {
			clear: jest.fn().mockResolvedValue(true),
			remove: jest.fn().mockResolvedValue(true),
		};
		const redisClient = {
			set: jest.fn().mockResolvedValue('OK'),
			get: jest.fn().mockResolvedValue(null),
			del: jest.fn().mockResolvedValue(1),
			expire: jest.fn().mockResolvedValue(true),
		};
		const redis = {
			getClient: jest.fn().mockReturnValue(redisClient),
			isReady: jest.fn().mockReturnValue(true),
			isAvailable: jest.fn().mockResolvedValue(true),
		};
		const service = new WhatsAppProviderManagerService(
			accountRepo as any,
			logRepo as any,
			accessRepo as any,
			messageRepo as any,
			sessions as any,
			gateway as any,
			notifications as any,
			redis as any,
		);
		return {
			service,
			accountRepo,
			accessRepo,
			logRepo,
			messageRepo,
			gateway,
			sessions,
			redis,
			redisClient,
			notifications,
		};
	}

	it('leaves message_status persistence to the sync service (single write, A5)', async () => {
		const { service, messageRepo, gateway } = createService();
		const listener = jest.fn();
		service.onProviderEvent(listener);
		const event = { type: 'message_status', providerMessageId: 'P1', status: 'read' };

		await (service as any).handleEvent('account-1', event);

		expect(messageRepo.findOne).not.toHaveBeenCalled();
		expect(messageRepo.save).not.toHaveBeenCalled();
		expect(gateway.emitAccountEvent).not.toHaveBeenCalled();
		expect(listener).toHaveBeenCalledWith('account-1', event);
	});

	it('gives Baileys a retry lookup limited to outbound rows of the same account', async () => {
		const { service, messageRepo } = createService();
		const provider = (service as any).createProvider({ id: 'account-1', providerName: 'baileys' });
		messageRepo.findOne.mockResolvedValue({ id: 'm1', text: 'hi', raw: null });

		await expect(provider.getMessageForRetry({ id: 'P1' })).resolves.toEqual({ conversation: 'hi' });
		const query = messageRepo.findOne.mock.calls[0][0];
		expect(query.where).toEqual({ accountId: 'account-1', providerMessageId: 'P1', direction: 'outbound' });
		expect(query.select).toEqual({ id: true, text: true, raw: true });
	});

	it('never broadcasts message content to the account room', async () => {
		const { service, gateway } = createService();

		await (service as any).handleEvent('account-1', {
			type: 'message',
			message: {
				providerMessageId: 'provider-1',
				chatId: '201000000000@c.us',
				text: 'private message',
				raw: { secret: 'must-not-leak' },
			},
		});

		expect(gateway.emitAccountEvent).not.toHaveBeenCalled();
	});

	it('never broadcasts pairing QR codes to canView account rooms', async () => {
		const { service, gateway, accountRepo } = createService();

		await (service as any).handleEvent('account-1', {
			type: 'qr',
			qr: 'data:image/png;base64,secret-pairing-code',
		});

		expect(accountRepo.update).toHaveBeenCalledWith('account-1', {
			status: WhatsAppAccountStatus.QR_PENDING,
		});
		expect(gateway.emitAccountEvent).not.toHaveBeenCalled();
	});

	it('ignores stale QR events while the account is already connected', async () => {
		const { service, gateway, accountRepo } = createService();
		accountRepo.findOne.mockResolvedValue({
			status: WhatsAppAccountStatus.CONNECTED,
		});
		accountRepo.findOneBy.mockResolvedValue({
			status: WhatsAppAccountStatus.CONNECTED,
		});
		(service as any).providers.set('account-1', {
			getState: jest.fn().mockReturnValue('connected'),
		});

		await (service as any).handleEvent('account-1', {
			type: 'qr',
			qr: 'data:image/png;base64,secret-pairing-code',
		});

		expect(accountRepo.update).not.toHaveBeenCalled();
		expect(gateway.emitAccountEvent).not.toHaveBeenCalled();
	});

	it('accepts QR events when the in-memory provider is actually waiting for pairing', async () => {
		const { service, accountRepo } = createService();
		accountRepo.findOne.mockResolvedValue({
			status: WhatsAppAccountStatus.CONNECTED,
		});
		accountRepo.findOneBy.mockResolvedValue({
			status: WhatsAppAccountStatus.CONNECTED,
		});
		(service as any).providers.set('account-1', {
			getState: jest.fn().mockReturnValue('qr_pending'),
		});

		await (service as any).handleEvent('account-1', {
			type: 'qr',
			qr: 'data:image/png;base64,new-pairing-code',
		});

		expect(accountRepo.update).toHaveBeenCalledWith('account-1', {
			status: WhatsAppAccountStatus.QR_PENDING,
		});
	});

	it('broadcasts only sanitized connection state', async () => {
		const { service, gateway, logRepo } = createService();

		await (service as any).handleEvent('account-1', {
			type: 'connection',
			status: WhatsAppAccountStatus.CONNECTED,
			phoneNumber: '201000000000',
			token: 'provider-secret',
		});

		expect(gateway.emitAccountEvent).toHaveBeenCalledWith(
			'account-1',
			'connection',
			expect.objectContaining({
				status: WhatsAppAccountStatus.CONNECTED,
			}),
		);
		expect(gateway.emitAccountEvent.mock.calls[0][2]).not.toHaveProperty('token');
		expect(gateway.emitAccountEvent.mock.calls[0][2]).not.toHaveProperty('phoneNumber');
		expect(logRepo.create).toHaveBeenCalledWith(
			expect.objectContaining({
				metadata: { status: WhatsAppAccountStatus.CONNECTED },
			}),
		);
	});

	it('reuses an already connected provider instead of connecting twice', async () => {
		const { service, accountRepo } = createService();
		const provider = {
			getState: jest.fn().mockReturnValue('connected'),
		};
		(service as any).providers.set('account-1', provider);

		await expect(service.connect('account-1')).resolves.toBe(provider);
		expect(accountRepo.update).not.toHaveBeenCalled();
	});

	it('reuses a disconnected Baileys provider instead of opening a second socket', async () => {
		const { service, accountRepo } = createService();
		const provider = {
			name: 'baileys',
			getState: jest.fn().mockReturnValue('disconnected'),
			connect: jest.fn().mockResolvedValue(undefined),
			disconnect: jest.fn(),
		};
		(service as any).providers.set('account-1', provider);

		await expect(service.connect('account-1')).resolves.toBe(provider);
		expect(provider.connect).toHaveBeenCalledTimes(1);
		expect(provider.disconnect).not.toHaveBeenCalled();
		expect(accountRepo.findOneByOrFail).not.toHaveBeenCalled();
	});

	it('stores lastError and drops a timed-out connecting provider', async () => {
		const { service, accountRepo } = createService();
		const provider = {
			getState: jest.fn().mockReturnValue('error'),
			disconnect: jest.fn().mockResolvedValue(undefined),
		};
		(service as any).providers.set('account-1', provider);
		(service as any).connectStartedAt.set('account-1', Date.now() - 1000);

		await (service as any).handleEvent('account-1', {
			type: 'connection',
			status: WhatsAppAccountStatus.ERROR,
			error: 'WhatsApp connection timed out',
		});

		expect(accountRepo.update).toHaveBeenCalledWith(
			'account-1',
			expect.objectContaining({
				status: WhatsAppAccountStatus.ERROR,
				lastError: 'WhatsApp connection timed out',
			}),
		);
		expect((service as any).providers.has('account-1')).toBe(false);
		expect((service as any).connectStartedAt.has('account-1')).toBe(false);
	});

	it('restarts a stuck connecting provider instead of reusing it forever', async () => {
		const { service, accountRepo, redisClient } = createService();
		accountRepo.findOneByOrFail.mockResolvedValue({
			id: 'account-1',
			status: WhatsAppAccountStatus.CONNECTING,
			providerName: 'wppconnect',
		});
		const stale = {
			getState: jest.fn().mockReturnValue('connecting'),
			disconnect: jest.fn().mockResolvedValue(undefined),
			onEvent: jest.fn(),
			connect: jest.fn().mockResolvedValue(undefined),
		};
		(service as any).providers.set('account-1', stale);
		(service as any).connectStartedAt.set('account-1', Date.now() - 120_000);
		const fresh = {
			getState: jest.fn().mockReturnValue('connecting'),
			onEvent: jest.fn(),
			connect: jest.fn().mockResolvedValue(undefined),
			disconnect: jest.fn().mockResolvedValue(undefined),
			getQr: jest.fn().mockReturnValue('data:image/png;base64,qr'),
		};
		jest
			.spyOn(service as any, 'createProvider')
			.mockReturnValue(fresh);

		await expect(service.connect('account-1')).resolves.toBe(fresh);
		expect(stale.disconnect).toHaveBeenCalledTimes(1);
		expect(fresh.connect).toHaveBeenCalledTimes(1);
		expect(redisClient.set).toHaveBeenCalled();
	});

	it('disconnects the provider and removes it from the active map', async () => {
		const { service, accountRepo } = createService();
		const provider = {
			disconnect: jest.fn().mockResolvedValue(undefined),
			logout: jest.fn().mockResolvedValue(undefined),
		};
		(service as any).providers.set('account-1', provider);

		await expect(service.disconnect('account-1', false)).resolves.toEqual({ ok: true });
		expect(provider.disconnect).toHaveBeenCalledTimes(1);
		expect((service as any).providers.has('account-1')).toBe(false);
		expect(accountRepo.update).toHaveBeenCalledWith(
			'account-1',
			expect.objectContaining({ status: WhatsAppAccountStatus.DISCONNECTED }),
		);
	});

	it('clears the saved session even when provider logout fails', async () => {
		const { service, sessions } = createService();
		const provider = {
			logout: jest.fn().mockRejectedValue(new Error('provider unavailable')),
		};
		(service as any).providers.set('account-1', provider);

		await expect(service.destroySession('account-1', 'wppconnect')).resolves.toEqual({
			ok: true,
		});
		expect(sessions.remove).toHaveBeenCalledWith('account-1', 'wppconnect');
		expect((service as any).providers.has('account-1')).toBe(false);
	});

	it('skips Redis lock commands when Redis is unavailable', async () => {
		const { service, redis, redisClient, accountRepo } = createService();
		redis.isAvailable.mockResolvedValue(false);
		accountRepo.findOneByOrFail.mockResolvedValue({
			id: 'account-1',
			status: WhatsAppAccountStatus.DISCONNECTED,
			providerName: 'wppconnect',
		});
		const fresh = {
			getState: jest.fn().mockReturnValue('connecting'),
			onEvent: jest.fn(),
			connect: jest.fn().mockResolvedValue(undefined),
			disconnect: jest.fn().mockResolvedValue(undefined),
			getQr: jest.fn().mockReturnValue('data:image/png;base64,qr'),
		};
		jest.spyOn(service as any, 'createProvider').mockReturnValue(fresh);

		await expect(service.connect('account-1')).resolves.toBe(fresh);
		expect(redisClient.set).not.toHaveBeenCalled();
		expect(redis.getClient).not.toHaveBeenCalled();

		await expect(service.disconnect('account-1', false)).resolves.toEqual({ ok: true });
		expect(redisClient.del).not.toHaveBeenCalled();
	});

	it('never sends a notification about the link going up or down', async () => {
		const { service, accountRepo, notifications } = createService();
		accountRepo.findOne.mockResolvedValue({
			id: 'account-1',
			status: WhatsAppAccountStatus.CONNECTED,
			lastConnectedAt: new Date(),
			phoneNumber: '201000000000',
		});
		for (const status of [
			WhatsAppAccountStatus.DISCONNECTED,
			WhatsAppAccountStatus.QR_PENDING,
			WhatsAppAccountStatus.ERROR,
			WhatsAppAccountStatus.CONNECTED,
		]) {
			await (service as any).handleEvent('account-1', { type: 'connection', status, error: 'boom' });
		}
		expect(notifications.create).not.toHaveBeenCalled();
	});

	describe('linking a number whose lock another server holds', () => {
		const previous = process.env.WHATSAPP_SESSIONS_ENABLED;
		afterEach(() => {
			if (previous === undefined) delete process.env.WHATSAPP_SESSIONS_ENABLED;
			else process.env.WHATSAPP_SESSIONS_ENABLED = previous;
		});

		function lockedElsewhere(account: Record<string, unknown>) {
			const created = createService();
			const lock = { value: 'other-server' };
			created.redisClient.get.mockImplementation(async () => lock.value);
			created.redisClient.set.mockImplementation(async (_key: string, value: string, options: any) => {
				if (options?.NX) return null;
				lock.value = value;
				return 'OK';
			});
			created.accountRepo.findOneByOrFail.mockResolvedValue({ id: 'account-1', ...account } as any);
			let listener: any;
			const provider = {
				name: 'baileys',
				capabilities: {},
				onEvent: jest.fn((fn: any) => (listener = fn)),
				connect: jest.fn().mockResolvedValue(undefined),
				disconnect: jest.fn(async () => listener({ type: 'connection', status: 'disconnected' })),
				getState: () => 'qr_pending',
				getQr: () => 'data:qr',
				getPairingCode: (): string | null => null,
			};
			jest.spyOn(created.service as any, 'createProvider').mockReturnValue(provider);
			return { ...created, provider, lock };
		}

		it.each(['true', 'false'])('shows the QR of a number never linked (sessions enabled: %s)', async enabled => {
			process.env.WHATSAPP_SESSIONS_ENABLED = enabled;
			const t = lockedElsewhere({ status: 'disconnected', phoneNumber: null, lastConnectedAt: null });
			const provider = await t.service.connect('account-1', undefined, { connectionMethod: 'qr' });
			expect(provider.getQr()).toBe('data:qr');
			expect(t.lock.value).toBe((t.service as any).instanceId);
			(t.service as any).stopLockRenewal('account-1');
		});

		it.each([
			{ status: 'connected', phoneNumber: null, lastConnectedAt: null },
			{ status: 'disconnected', phoneNumber: '201000000000', lastConnectedAt: new Date() },
		])('never takes a linked number from the server running it (%o)', async account => {
			process.env.WHATSAPP_SESSIONS_ENABLED = 'false';
			const t = lockedElsewhere(account);
			await expect(
				t.service.connect('account-1', undefined, { connectionMethod: 'qr' }),
			).rejects.toThrow(/live site/);
			expect(t.provider.connect).not.toHaveBeenCalled();
			expect(t.lock.value).toBe('other-server');
		});

		it('the server that lost the number closes quietly, without marking it offline', async () => {
			process.env.WHATSAPP_SESSIONS_ENABLED = 'true';
			const t = lockedElsewhere({ status: 'disconnected', phoneNumber: null, lastConnectedAt: null });
			await t.service.connect('account-1', undefined, { connectionMethod: 'qr' });
			t.accountRepo.update.mockClear();
			await (t.service as any).yieldToOtherOwner('account-1');
			expect(t.provider.disconnect).toHaveBeenCalled();
			expect(t.accountRepo.update).not.toHaveBeenCalled();
		});
	});

	describe('WHATSAPP_SESSIONS_ENABLED=false', () => {
		const previous = process.env.WHATSAPP_SESSIONS_ENABLED;
		beforeEach(() => {
			process.env.WHATSAPP_SESSIONS_ENABLED = 'false';
		});
		afterEach(() => {
			if (previous === undefined) delete process.env.WHATSAPP_SESSIONS_ENABLED;
			else process.env.WHATSAPP_SESSIONS_ENABLED = previous;
		});

		it('refuses to open a session and writes no account status', async () => {
			const { service, accountRepo, redisClient } = createService();
			await expect(service.connect('account-1')).rejects.toThrow(/disabled/);
			expect(accountRepo.update).not.toHaveBeenCalled();
			expect(redisClient.set).not.toHaveBeenCalled();
		});

		it('refuses logout so the shared session and lock stay intact', async () => {
			const { service, sessions, redisClient } = createService();
			await expect(service.disconnect('account-1', true)).rejects.toThrow(/disabled/);
			expect(sessions.remove).not.toHaveBeenCalled();
			expect(redisClient.del).not.toHaveBeenCalled();
		});

		it('skips session restore on boot', async () => {
			const { service, accountRepo } = createService();
			await service.onApplicationBootstrap();
			expect(accountRepo.find).not.toHaveBeenCalled();
			expect(accountRepo.update).not.toHaveBeenCalled();
		});
	});
});
