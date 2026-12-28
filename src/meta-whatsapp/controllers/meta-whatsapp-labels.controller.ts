import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Post, Put, Req, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../../auth/guard/jwt-auth.guard';
import { RolesGuard } from '../../auth/guard/roles.guard';
import { Roles } from '../../auth/decorators/roles.decorator';
import { UserRole } from '../../../entities/global.entity';
import { SaveMetaLabelDto, SetMetaConversationLabelsDto } from '../dto/meta-whatsapp-label.dto';
import { MetaWhatsAppLabelsService } from '../services/meta-whatsapp-labels.service';

@Controller('meta-whatsapp')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN, UserRole.COACH, UserRole.SUPER_ADMIN)
export class MetaWhatsAppLabelsController {
	constructor(private readonly labels: MetaWhatsAppLabelsService) {}

	@Get('labels')
	list(@Req() req: any) {
		return this.labels.list(req.user.id);
	}

	@Post('labels')
	create(@Req() req: any, @Body() dto: SaveMetaLabelDto) {
		return this.labels.create(req.user.id, dto);
	}

	@Put('labels/:id')
	update(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SaveMetaLabelDto) {
		return this.labels.update(req.user.id, id, dto);
	}

	@Delete('labels/:id')
	remove(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
		return this.labels.remove(req.user.id, id);
	}

	@Put('conversations/:id/labels')
	setForConversation(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SetMetaConversationLabelsDto) {
		return this.labels.setForConversation(req.user.id, id, dto.labelIds);
	}
}
