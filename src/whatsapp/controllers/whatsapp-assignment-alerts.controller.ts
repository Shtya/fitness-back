import { Body, Controller, Delete, Get, Param, Put, Req, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../../auth/guard/jwt-auth.guard';
import { RolesGuard } from '../../auth/guard/roles.guard';
import { SaveWhatsAppAssignmentAlertDto } from '../dto/whatsapp-assignment-alerts.dto';
import { WhatsAppAssignmentAlertsService } from '../services/whatsapp-assignment-alerts.service';

@Controller('whatsapp')
@UseGuards(JwtAuthGuard, RolesGuard)
export class WhatsAppAssignmentAlertsController {
	constructor(private readonly alerts: WhatsAppAssignmentAlertsService) {}

	@Get('accounts/:accountId/assignment-alerts')
	list(@Req() req: any, @Param('accountId') accountId: string) {
		return this.alerts.listForAccount(req.user, accountId);
	}

	@Put('accounts/:accountId/assignment-alerts')
	save(
		@Req() req: any,
		@Param('accountId') accountId: string,
		@Body() body: SaveWhatsAppAssignmentAlertDto,
	) {
		return this.alerts.save(req.user, accountId, body);
	}

	@Delete('assignment-alerts/:ruleId')
	remove(@Req() req: any, @Param('ruleId') ruleId: string) {
		return this.alerts.remove(req.user, ruleId);
	}
}
