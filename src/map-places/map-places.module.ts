import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { MapPlace } from './map-place.entity';
import { MapPlacesController } from './map-places.controller';
import { MapPlacesService } from './map-places.service';

@Module({
	imports: [TypeOrmModule.forFeature([MapPlace])],
	controllers: [MapPlacesController],
	providers: [MapPlacesService],
})
export class MapPlacesModule {}
