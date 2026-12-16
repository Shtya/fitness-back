import { IsString, IsOptional, IsArray, IsBoolean, ValidateNested, IsNumber, Min, Max, IsDateString, IsIn, ValidateIf, Matches, MaxLength } from 'class-validator';
import { Type } from 'class-transformer';

export class MealLogItemDto {
	@IsString()
	name!: string;

	/** The plan item's id, so items with the same name are ticked apart. */
	@IsOptional()
	@IsString()
	@MaxLength(64)
	itemId?: string;

	@IsBoolean()
	taken!: boolean;

	@IsOptional()
	@IsNumber()
	qty?: number;

	@IsOptional()
	@IsIn(['g', 'count', 'mg', 'ml'])
	unit?: string;
}

export class ExtraFoodDto {
	@IsString()
	name!: string;

	@IsOptional()
	@IsNumber()
	quantity?: number;

	@IsOptional()
	@IsNumber()
	calories?: number;

	@IsOptional()
	@IsNumber()
	protein?: number;

	@IsOptional()
	@IsNumber()
	carbs?: number;

	@IsOptional()
	@IsNumber()
	fat?: number;

		@IsOptional()
	@IsIn(['g', 'count', 'mg', 'ml'])
	unit?: string;
}

export class SupplementTakenDto {
	@IsString()
	name!: string;

	@IsBoolean()
	taken!: boolean;
}

export class Time12Dto {
	@IsNumber()
	@Min(1)
	@Max(12)
	hour!: number;

	@IsNumber()
	@Min(0)
	@Max(59)
	minute!: number;

	@IsString()
	ampm!: 'AM' | 'PM';
}

export class LogMealDto {
	@IsString()
	planId!: string;

	@IsString()
	day!: string;

	/** null: the supplements of the whole day. */
	@ValidateIf((_, value) => value !== null)
	@IsNumber()
	mealIndex!: number | null;

	@IsDateString()
	eatenAt!: string;

	/** The day being marked, in the person's own calendar. Older apps leave it out: it then comes from eatenAt. */
	@IsOptional()
	@Matches(/^\d{4}-\d{2}-\d{2}$/)
	date?: string;

	@IsNumber()
	@Min(1)
	@Max(5)
	adherence!: number;

	@IsOptional()
	@IsString()
	notes?: string;

	@IsString()
	mealTitle: string;

	@IsBoolean()
	notifyCoach!: boolean;

	@IsArray()
	@ValidateNested({ each: true })
	@Type(() => MealLogItemDto)
	items!: MealLogItemDto[];

	@IsArray()
	@ValidateNested({ each: true })
	@Type(() => ExtraFoodDto)
	extraFoods!: ExtraFoodDto[];

	@IsArray()
	@ValidateNested({ each: true })
	@Type(() => SupplementTakenDto)
	supplementsTaken!: SupplementTakenDto[];
}
