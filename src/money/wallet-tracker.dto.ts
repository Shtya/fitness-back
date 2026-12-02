import { Type } from 'class-transformer';
import { IsBoolean, IsIn, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';

const YMD = /^\d{4}-\d{2}-\d{2}$/;

export class TrackerBalanceDto {
	@IsIn(['set', 'add', 'subtract'])
	mode!: 'set' | 'add' | 'subtract';

	@Type(() => Number)
	@IsNumber({ maxDecimalPlaces: 2 })
	@Min(0)
	@Max(1_000_000_000)
	amount!: number;

	/** Which pocket to change; without it the total changes (the money lands in cash). */
	@IsOptional()
	@IsIn(['bank', 'wallet', 'cash'])
	pocket?: 'bank' | 'wallet' | 'cash';
}

export class CreateTrackerItemDto {
	@IsString()
	@MinLength(1)
	@MaxLength(180)
	name!: string;

	@Type(() => Number)
	@IsNumber({ maxDecimalPlaces: 2 })
	@Min(0.01)
	@Max(100_000_000)
	amount!: number;

	@IsOptional()
	@IsIn(['EGP', 'USD', 'egp', 'usd'])
	currency?: string;

	@IsOptional()
	@Matches(YMD)
	date?: string;

	@IsOptional()
	@IsBoolean()
	received?: boolean;

	/** Expect this amount again next month (salary, etc.). */
	@IsOptional()
	@IsBoolean()
	recurring?: boolean;

	/** Which pocket the money lands in: cash (default), mobile wallet or bank. */
	@IsOptional()
	@IsIn(['cash', 'wallet', 'bank'])
	pocket?: 'cash' | 'wallet' | 'bank';

	@IsOptional()
	@IsString()
	@MaxLength(500)
	notes?: string;
}

export class CreateGoldHoldingDto {
	@IsOptional()
	@IsString()
	@MaxLength(120)
	name?: string;

	@Type(() => Number)
	@IsNumber({ maxDecimalPlaces: 3 })
	@Min(0.001)
	@Max(1_000_000)
	grams!: number;

	@Type(() => Number)
	@IsIn([24, 22, 21, 18])
	karat!: number;
}

export class UpdateGoldHoldingDto {
	@IsOptional()
	@IsString()
	@MaxLength(120)
	name?: string;

	@IsOptional()
	@Type(() => Number)
	@IsNumber({ maxDecimalPlaces: 3 })
	@Min(0.001)
	@Max(1_000_000)
	grams?: number;

	@IsOptional()
	@Type(() => Number)
	@IsIn([24, 22, 21, 18])
	karat?: number;
}

export class CreateLentLoanDto {
	@IsString()
	@MinLength(1)
	@MaxLength(120)
	person!: string;

	@Type(() => Number)
	@IsNumber({ maxDecimalPlaces: 2 })
	@Min(0.01)
	@Max(100_000_000)
	amount!: number;

	@IsOptional()
	@Matches(YMD)
	date?: string;

	/** Deduct from available balance (UI default: true). */
	@IsOptional()
	@IsBoolean()
	affectsBalance?: boolean;

	@IsOptional()
	@IsString()
	@MaxLength(500)
	notes?: string;
}

export class UpdateLentLoanDto {
	@IsOptional()
	@IsString()
	@MinLength(1)
	@MaxLength(120)
	person?: string;

	@IsOptional()
	@Type(() => Number)
	@IsNumber({ maxDecimalPlaces: 2 })
	@Min(0.01)
	@Max(100_000_000)
	amount?: number;

	@IsOptional()
	@Matches(YMD)
	date?: string;

	@IsOptional()
	@IsBoolean()
	affectsBalance?: boolean;

	@IsOptional()
	@IsString()
	@MaxLength(500)
	notes?: string;
}

export class CreateWalletExpenseDto {
	@IsString()
	@MinLength(1)
	@MaxLength(180)
	name!: string;

	@Type(() => Number)
	@IsNumber({ maxDecimalPlaces: 2 })
	@Min(0.01)
	@Max(100_000_000)
	amount!: number;

	@IsOptional()
	@Matches(YMD)
	date?: string;

	/** Deduct from available balance (default true when omitted). */
	@IsOptional()
	@IsBoolean()
	affectsBalance?: boolean;

	/** Expect this spend again next month (rent, salary paid out, etc.). */
	@IsOptional()
	@IsBoolean()
	recurring?: boolean;

	/** Which pocket pays: cash (default), mobile wallet or bank. */
	@IsOptional()
	@IsIn(['cash', 'wallet', 'bank'])
	pocket?: 'cash' | 'wallet' | 'bank';

	@IsOptional()
	@IsString()
	@MaxLength(500)
	notes?: string;
}

export class UpdateWalletExpenseDto {
	@IsOptional()
	@IsString()
	@MinLength(1)
	@MaxLength(180)
	name?: string;

	@IsOptional()
	@Type(() => Number)
	@IsNumber({ maxDecimalPlaces: 2 })
	@Min(0.01)
	@Max(100_000_000)
	amount?: number;

	@IsOptional()
	@Matches(YMD)
	date?: string;

	@IsOptional()
	@IsBoolean()
	affectsBalance?: boolean;

	@IsOptional()
	@IsBoolean()
	recurring?: boolean;

	@IsOptional()
	@IsIn(['cash', 'wallet', 'bank'])
	pocket?: 'cash' | 'wallet' | 'bank';

	@IsOptional()
	@IsString()
	@MaxLength(500)
	notes?: string;
}

export class UpdateTrackerItemDto {
	@IsOptional()
	@IsString()
	@MinLength(1)
	@MaxLength(180)
	name?: string;

	@IsOptional()
	@Type(() => Number)
	@IsNumber({ maxDecimalPlaces: 2 })
	@Min(0.01)
	@Max(100_000_000)
	amount?: number;

	@IsOptional()
	@IsIn(['EGP', 'USD', 'egp', 'usd'])
	currency?: string;

	@IsOptional()
	@Matches(YMD)
	date?: string;

	@IsOptional()
	@IsBoolean()
	recurring?: boolean;

	/** Which pocket the money lands in: cash (default), mobile wallet or bank. */
	@IsOptional()
	@IsIn(['cash', 'wallet', 'bank'])
	pocket?: 'cash' | 'wallet' | 'bank';

	@IsOptional()
	@IsString()
	@MaxLength(500)
	notes?: string;
}
