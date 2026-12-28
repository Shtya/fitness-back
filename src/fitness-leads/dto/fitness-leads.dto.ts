import {
	IsArray,
	IsBoolean,
	IsInt,
	IsObject,
	IsOptional,
	IsString,
	Max,
	Min,
} from 'class-validator';
import { Type } from 'class-transformer';
import { MAX_PLACES_LIMIT } from '../lead-search';

export class StartFitnessLeadsJobDto {
	@IsString()
	countryKey: string;

	@IsOptional()
	@IsArray()
	@IsString({ each: true })
	cities?: string[];

	/** Search every city of the country; `cities` is then ignored. */
	@IsOptional()
	@IsBoolean()
	allCities?: boolean;

	@IsOptional()
	@IsArray()
	@IsString({ each: true })
	categories?: string[];

	@IsOptional()
	@IsBoolean()
	enrichWebsites?: boolean;

	@IsOptional()
	@IsBoolean()
	useOsm?: boolean;

	@IsOptional()
	@Type(() => Number)
	@IsInt()
	@Min(5)
	@Max(MAX_PLACES_LIMIT)
	maxPlaces?: number;
}

export class SaveFitnessCredentialDto {
	@IsObject()
	fields: Record<string, string>;
}

export class SuggestKeywordsDto {
	@IsString()
	intent: string;

	@IsOptional()
	@IsString()
	locale?: string;

	@IsOptional()
	@IsString()
	countryKey?: string;
}
