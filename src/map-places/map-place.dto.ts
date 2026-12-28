import { PartialType } from '@nestjs/mapped-types';
import { Transform, Type } from 'class-transformer';
import {
	ArrayMaxSize,
	ArrayUnique,
	IsArray,
	IsBoolean,
	IsIn,
	IsNotEmpty,
	IsNumber,
	IsOptional,
	IsString,
	IsUUID,
	Max,
	MaxLength,
	Min,
	ValidateNested,
} from 'class-validator';
import { PLACE_COLORS, PLACE_ICONS, RIDE_MODES } from './map-place.entity';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class PlaceRideDto {
	@IsIn(RIDE_MODES)
	mode: (typeof RIDE_MODES)[number];

	@Transform(trim)
	@IsString()
	@MaxLength(300)
	text: string;
}

export class CreatePlaceDto {
	@Transform(trim)
	@IsString()
	@IsNotEmpty()
	@MaxLength(120)
	name: string;

	@IsNumber()
	@Min(-90)
	@Max(90)
	lat: number;

	@IsNumber()
	@Min(-180)
	@Max(180)
	lng: number;

	@IsOptional()
	@IsIn(PLACE_ICONS)
	icon?: string;

	@IsOptional()
	@IsIn(PLACE_COLORS)
	color?: string;

	@IsOptional()
	@IsBoolean()
	favorite?: boolean;

	@IsOptional()
	@Transform(trim)
	@IsString()
	@MaxLength(4000)
	notes?: string;

	@IsOptional()
	@IsArray()
	@ArrayMaxSize(12)
	@ValidateNested({ each: true })
	@Type(() => PlaceRideDto)
	rides?: PlaceRideDto[];
}

export class UpdatePlaceDto extends PartialType(CreatePlaceDto) {}

export class SetTripDto {
	@IsArray()
	@ArrayMaxSize(50)
	@ArrayUnique()
	@IsUUID('4', { each: true })
	ids: string[];
}

export class ExpandLinkDto {
	@IsString()
	@MaxLength(2000)
	url: string;
}

export class SetDoneDto {
	@IsBoolean()
	done: boolean;
}
