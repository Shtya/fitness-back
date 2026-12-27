import { BadRequestException } from '@nestjs/common';
import { MetaWhatsAppCloudApiService } from './meta-whatsapp-cloud-api.service';

const PHONE = '111111111111111';
const WABA = '222222222222222';

describe('Meta WhatsApp: verify connection', () => {
	const realFetch = global.fetch;
	let paths: string[];
	let numbers: any;
	let waba: any;
	let refuseSubscribe: boolean;
	const service = new MetaWhatsAppCloudApiService({ get: () => undefined } as any);
	const verify = (wabaId: string | null = WABA) =>
		service.validateCredentials({ accessToken: 't', phoneNumberId: PHONE, wabaId });

	beforeEach(() => {
		paths = [];
		refuseSubscribe = false;
		numbers = { data: [{ id: PHONE }] };
		waba = { id: WABA, name: 'Gym' };
		// Answers the way Graph does: a field the node does not have is error #100.
		global.fetch = jest.fn(async (url: string) => {
			const path = String(url).replace(/^.*\/v[\d.]+/, '');
			paths.push(path);
			let body: any = {};
			if (path.includes('whatsapp_business_account')) {
				body = {
					error: {
						code: 100,
						message: '(#100) Tried accessing nonexisting field (whatsapp_business_account)',
					},
				};
			} else if (path.startsWith(`/${PHONE}?`)) {
				body = { id: PHONE, display_phone_number: '+20 100', verified_name: 'Gym' };
			} else if (path.startsWith(`/${WABA}/phone_numbers`)) body = numbers;
			else if (path.startsWith(`/${WABA}/message_templates`)) body = { data: [] };
			else if (path.startsWith(`/${WABA}?`)) body = waba;
			else if (path.endsWith('/subscribed_apps')) {
				body = refuseSubscribe
					? { error: { code: 200, message: 'Permissions error' } }
					: { success: true };
			}
			return { ok: !body.error, status: body.error ? 400 : 200, json: async () => body };
		}) as any;
	});
	afterAll(() => {
		global.fetch = realFetch;
	});

	it('passes when the number is listed under the WABA', async () => {
		await expect(verify()).resolves.toMatchObject({
			phoneNumberId: PHONE,
			displayPhoneNumber: '+20 100',
			wabaId: WABA,
			wabaName: 'Gym',
		});
		expect(paths.some(p => p.startsWith(`/${WABA}/message_templates`))).toBe(true);
	});

	it('says so when the number belongs to another WABA', async () => {
		numbers = { data: [{ id: '999' }] };
		await expect(verify()).rejects.toThrow(/does not belong to WABA ID/);
	});

	it('does not reject a number that may be on a later page', async () => {
		numbers = { data: [{ id: '999' }], paging: { next: 'https://graph.facebook.com/next' } };
		await expect(verify()).resolves.toMatchObject({ wabaId: WABA });
	});

	it('shows the error Meta gives for the WABA', async () => {
		waba = { error: { code: 190, message: 'Invalid OAuth access token' } };
		await expect(verify()).rejects.toThrow(/Invalid OAuth access token/);
	});

	it('subscribes the app to the WABA, and shows why when Meta refuses', async () => {
		await service.subscribeAppToWaba('t', WABA);
		expect(global.fetch).toHaveBeenCalledWith(
			expect.stringContaining(`/${WABA}/subscribed_apps`),
			expect.objectContaining({ method: 'POST' }),
		);
		refuseSubscribe = true;
		await expect(service.subscribeAppToWaba('t', WABA)).rejects.toThrow(/Permissions error/);
	});

	it.each([null, '', PHONE])('asks for the WABA ID when it is %p', async value => {
		await expect(verify(value)).rejects.toThrow(BadRequestException);
	});
});
