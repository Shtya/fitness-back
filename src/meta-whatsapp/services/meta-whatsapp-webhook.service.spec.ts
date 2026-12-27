import { createHmac } from 'crypto';
import { MetaWhatsAppCryptoService } from './meta-whatsapp-crypto.service';
import { MetaWhatsAppConfigService } from './meta-whatsapp-config.service';
import { MetaWhatsAppWebhookService } from './meta-whatsapp-webhook.service';

const PHONE = '111111111111111';

/** The accounts, in the order the database hands them back for this number. */
function setup(rows: { id: string; enabled: boolean; appSecret: string }[]) {
	const saved: any[] = [];
	const log = jest.fn();
	const verify = MetaWhatsAppCryptoService.prototype.verifyMetaSignature;
	const crypto: any = {
		verifyMetaSignature: verify,
		decryptSecrets: (appSecret: string) => ({ appSecret, accessToken: 't', verifyToken: 'v' }),
	};
	const find = jest.fn(async () =>
		rows.map(r => ({ id: r.id, enabled: r.enabled, encryptedCredentials: r.appSecret })),
	);
	const config = Object.create(MetaWhatsAppConfigService.prototype);
	Object.assign(config, { configRepo: { find }, crypto });
	const service = Object.create(MetaWhatsAppWebhookService.prototype);
	Object.assign(service, {
		logger: { warn: jest.fn(), log: jest.fn(), debug: jest.fn() },
		crypto,
		configService: config,
		activity: { log },
		processStatuses: async () => 0,
		processMessages: async (_m: any, _c: any, configId: string) => {
			saved.push(configId);
			return 1;
		},
	});
	const receive = (secret: string) => {
		const body = {
			entry: [
				{
					changes: [
						{
							field: 'messages',
							value: { metadata: { phone_number_id: PHONE }, messages: [{ id: 'm' }] },
						},
					],
				},
			],
		};
		const raw = Buffer.from(JSON.stringify(body));
		const signature = 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex');
		return service.handleIncoming(raw, signature, body);
	};
	return { receive, saved, log, find };
}

describe('Meta WhatsApp: which account gets an incoming message', () => {
	it('asks for the account in use first', async () => {
		const { receive, find } = setup([{ id: 'a', enabled: true, appSecret: 's' }]);
		await receive('s');
		expect(find).toHaveBeenCalledWith({
			where: { phoneNumberId: PHONE },
			order: { enabled: 'DESC', updatedAt: 'DESC' },
		});
	});

	it('gives the message to one account only', async () => {
		const { receive, saved } = setup([
			{ id: 'in-use', enabled: true, appSecret: 's' },
			{ id: 'old', enabled: false, appSecret: 's' },
		]);
		await expect(receive('s')).resolves.toMatchObject({ inbound: 1 });
		expect(saved).toEqual(['in-use']);
	});

	it('skips an account whose app secret does not match the signature', async () => {
		const { receive, saved } = setup([
			{ id: 'wrong', enabled: true, appSecret: 'other' },
			{ id: 'right', enabled: true, appSecret: 's' },
		]);
		await receive('s');
		expect(saved).toEqual(['right']);
	});

	it('refuses a message no account can vouch for, and records it', async () => {
		const { receive, saved, log } = setup([{ id: 'a', enabled: true, appSecret: 's' }]);
		await expect(receive('forged')).rejects.toThrow('Invalid Meta signature');
		expect(saved).toEqual([]);
		expect(log).toHaveBeenCalledWith('webhook.signature_invalid', null, { hasSignature: true }, 'a');
	});

	it('does not store messages for an account that is switched off', async () => {
		const { receive, saved } = setup([{ id: 'a', enabled: false, appSecret: 's' }]);
		await expect(receive('s')).resolves.toMatchObject({ skipped: true });
		expect(saved).toEqual([]);
	});
});
