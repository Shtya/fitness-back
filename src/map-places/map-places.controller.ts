import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Put, Req, UseGuards } from '@nestjs/common';
import { UserRole } from '../../entities/global.entity';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guard/jwt-auth.guard';
import { RolesGuard } from '../auth/guard/roles.guard';
import { expandMapLink } from './map-link';
import { CreatePlaceDto, ExpandLinkDto, SetDoneDto, SetTripDto, UpdatePlaceDto } from './map-place.dto';
import { MapPlacesService } from './map-places.service';

@Controller('map-places')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.SUPER_ADMIN)
export class MapPlacesController {
	constructor(private readonly places: MapPlacesService) {}

	@Get()
	list(@Req() req: any) {
		return this.places.list(req.user.id);
	}

	@Post()
	create(@Req() req: any, @Body() dto: CreatePlaceDto) {
		return this.places.create(req.user.id, dto);
	}

	@Post('expand')
	async expand(@Body() dto: ExpandLinkDto) {
		return { urls: await expandMapLink(dto.url) };
	}

	@Put('trip')
	setTrip(@Req() req: any, @Body() dto: SetTripDto) {
		return this.places.setTrip(req.user.id, dto.ids);
	}

	@Patch(':id')
	update(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdatePlaceDto) {
		return this.places.update(req.user.id, id, dto);
	}

	@Put(':id/done')
	setDone(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SetDoneDto) {
		return this.places.setDone(req.user.id, id, dto.done);
	}

	@Delete(':id')
	remove(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
		return this.places.remove(req.user.id, id);
	}
}
