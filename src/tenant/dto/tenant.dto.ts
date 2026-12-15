import {
  IsEmail,
  IsOptional,
  IsString,
  IsIn,
  IsInt,
  Min,
  Max,
  MaxLength,
} from 'class-validator';
import { Transform } from 'class-transformer';

export class UpdateDashboardBackgroundDto {
  @IsIn(['default', 'preset', 'gradient', 'image'])
  kind!: 'default' | 'preset' | 'gradient' | 'image';

  @IsOptional()
  @IsString()
  @MaxLength(200)
  value?: string;
}

export class UpdateDashboardOverlayDto {
  @IsIn(['light', 'dark', 'brand'])
  tone!: 'light' | 'dark' | 'brand';

  @IsInt()
  @Min(0)
  @Max(90)
  opacity!: number;
}

export class DiscoverTenantByEmailDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsEmail()
  @MaxLength(320)
  email!: string;
}

export class DiscoverTenantByLicenseDto {
  @IsString()
  @MaxLength(64)
  licenseKey!: string;
}

export { UpdateTenantBrandingDto } from './branding.dto';

export class CreateTenantDto {
  @IsString() @MaxLength(160) name!: string;
  @IsOptional() @IsString() @MaxLength(120) slug?: string;
  @IsOptional() @IsString() @MaxLength(255) primaryDomain?: string;
  @IsOptional() @IsString() ownerUserId?: string;
  @IsOptional() @IsInt() @Min(1) maxDevices?: number;
}

export class LoginWithTenantDto {
  @IsEmail()
  email!: string;

  @IsString()
  password!: string;

  @IsOptional()
  @IsString()
  discoveryToken?: string;

  @IsOptional()
  @IsString()
  tenantId?: string;
}
