
// notification/notification.controller.ts (updated)
import { Controller, Get, Patch, Param, Query, Post, Put, Request, UseGuards, Req, Body, Delete } from '@nestjs/common';
import { NotificationService } from './notification.service';
import { PushDeliveryService } from './push-delivery.service';
import { JwtAuthGuard } from 'src/auth/guard/jwt-auth.guard';
import { RolesGuard } from 'common/guards/roles.guard';
import { UserRole } from 'entities/global.entity';
import { Roles } from 'common/decorators/roles.decorator';

@Controller('notifications')
@UseGuards(JwtAuthGuard, RolesGuard)
export class NotificationController {
	constructor(private readonly svc: NotificationService, private readonly pushDelivery: PushDeliveryService) { }

	@Get('admin')
	@Roles(UserRole.ADMIN)
	async listAdmin(
		@Query('page') page = '1',
		@Query('limit') limit = '20',
		@Query('isRead') isRead?: string
	) {
		const isReadBool = typeof isRead === 'string' ?
			(isRead.toLowerCase() === 'true' ? true : isRead.toLowerCase() === 'false' ? false : undefined) :
			undefined;

		return this.svc.listAdmin(Number(page), Number(limit), isReadBool);
	}


	@Post('register-token')
	@UseGuards(JwtAuthGuard)
	async registerToken(@Req() req: any, @Body() body: { token: string; platform?: string; locale?: string; channelVariants?: boolean }) {
		return this.svc.registerExpoPushToken(req.user.id, body.token, body);
	}





	/** The alarms the phone set by itself; the server does not push those to it. */
	@Put('local-alarms')
	async localAlarms(@Req() req: any, @Body() body: { token: string; reminders?: Record<string, number[]>; calendar?: Record<string, number[]> }) {
		return this.pushDelivery.setLocalAlarms(req.user.id, String(body?.token || ''), body?.reminders, body?.calendar);
	}

	@Delete('register-token')
	@UseGuards(JwtAuthGuard)
	async unregisterToken(@Req() req: any, @Body() body: { token: string }) {
		return this.svc.unregisterExpoPushToken(req.user.id, body.token);
	}

	@Get()
	async list(
		@Request() req,
		@Query('page') page?: string,
		@Query('limit') limit?: string,
		@Query('isRead') isRead?: string
	) {
		const isReadBool =
			typeof isRead === 'string'
				? isRead.toLowerCase() === 'true'
					? true
					: isRead.toLowerCase() === 'false'
						? false
						: undefined
				: undefined;

		return this.svc.listForUser(req.user, page, limit, isReadBool);
	}

	@Get('unread-count')
	async unreadCount(@Request() req) {
		return this.svc.unreadCountForUser(req.user);
	}

	@Patch('read-all')
	async markAllRead(@Request() req, @Body() body?: { before?: string }) {
		return this.svc.markAllRead(req.user.id, body?.before);
	}

	@Patch(':id/read')
	async markRead(@Param('id') id: string, @Request() req) {
		return this.svc.markRead(+id, req.user.id);
	}

}