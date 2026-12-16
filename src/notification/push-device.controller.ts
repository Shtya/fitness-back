import { Body, Controller, Post } from '@nestjs/common';
import { PushDeliveryService } from './push-delivery.service';

@Controller('notifications/device')
export class PushDeviceController {
	constructor(private readonly pushDelivery: PushDeliveryService) {}

	/**
	 * Signing out without network: by the time the phone is online again it has no session, and the
	 * push token is the only thing it can show. Knowing the token is enough to stop its pushes.
	 */
	@Post('forget')
	async forget(@Body() body: { token?: string }) {
		const token = String(body?.token || '');
		if (/^Expo(nent)?PushToken\[[^\]]{10,200}\]$/.test(token)) await this.pushDelivery.dropTokens([token]);
		return { ok: true };
	}
}
