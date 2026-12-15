import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import {
  ARABIC_FONTS,
  BUTTON_STYLES,
  CARD_STYLES,
  EXTRA_COLOR_KEYS,
  LATIN_FONTS,
  NAV_MENU_KEYS,
  NAV_TAB_KEYS,
  SHADOW_LEVELS,
  SOCIAL_KEYS,
  TEXT_KEYS,
  TEXT_LIMITS,
} from '../branding-settings';

const HEX = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

/** Empty input means "cleared"; the saved value becomes null and the default shows. */
const emptyToNull = ({ value }: { value: unknown }) => {
  if (typeof value !== 'string') return value;
  return value.trim() || null;
};
const toUrl = ({ value }: { value: unknown }) => {
  if (typeof value !== 'string') return value;
  const v = value.trim();
  if (!v) return null;
  return /^[a-z][a-z0-9+.-]*:/i.test(v) ? v : `https://${v}`;
};

const Text = (max: number) => (target: object, key: string) => {
  Transform(emptyToNull)(target, key);
  IsOptional()(target, key);
  IsString()(target, key);
  MaxLength(max)(target, key);
};
const Color = () => (target: object, key: string) => {
  IsOptional()(target, key);
  Matches(HEX, { message: `${key} must be a hex color such as #2563eb` })(target, key);
};
const Link = (max: number, pattern: RegExp) => (target: object, key: string) => {
  Transform(toUrl)(target, key);
  IsOptional()(target, key);
  MaxLength(max)(target, key);
  Matches(pattern, { message: `${key} must be a valid link` })(target, key);
};

/** A nested DTO whose properties all share one rule, built from the list that defines them. */
function dtoFrom(keys: readonly string[], rule: (key: string) => (target: object, key: string) => void) {
  class Dto {}
  for (const key of keys) rule(key)(Dto.prototype, key);
  return Dto as new () => Record<string, string | null>;
}

const BrandingColorsDto = dtoFrom(EXTRA_COLOR_KEYS, Color);
const BrandingTextsLocaleDto = dtoFrom(TEXT_KEYS, (key) => Text(TEXT_LIMITS[key as keyof typeof TEXT_LIMITS]));
const SocialDto = dtoFrom(SOCIAL_KEYS, () => Link(300, /^https:\/\/[^\s<>"']+\.[^\s<>"']+$/i));

class BrandingContactDto extends SocialDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.replace(/[\s()-]/g, '') || null : value))
  @IsOptional()
  @Matches(/^\+?[0-9]{7,15}$/, { message: 'whatsapp must be a phone number with country code' })
  whatsapp?: string | null;
}

class BrandingStyleDto {
  @IsOptional() @IsIn(BUTTON_STYLES) button?: string;
  @IsOptional() @IsIn(CARD_STYLES) card?: string;
  @IsOptional() @IsIn(SHADOW_LEVELS) shadow?: string;
}

class BrandingTextsDto {
  @IsOptional() @IsObject() @ValidateNested() @Type(() => BrandingTextsLocaleDto) ar?: Record<string, string | null>;
  @IsOptional() @IsObject() @ValidateNested() @Type(() => BrandingTextsLocaleDto) en?: Record<string, string | null>;
}

class NavTabDto {
  @IsIn(NAV_TAB_KEYS) key!: string;
  @IsBoolean() visible!: boolean;
}
class NavMenuDto {
  @IsIn(NAV_MENU_KEYS) key!: string;
  @IsBoolean() visible!: boolean;
}
class BrandingNavigationDto {
  @IsOptional() @IsArray() @ArrayMaxSize(NAV_TAB_KEYS.length) @ValidateNested({ each: true }) @Type(() => NavTabDto) tabs?: NavTabDto[];
  @IsOptional() @IsArray() @ArrayMaxSize(NAV_MENU_KEYS.length) @ValidateNested({ each: true }) @Type(() => NavMenuDto) menu?: NavMenuDto[];
}

export class UpdateBrandingSettingsDto {
  @IsOptional() @IsObject() @ValidateNested() @Type(() => BrandingColorsDto) colors?: Record<string, string | null>;
  @IsOptional() @IsObject() @ValidateNested() @Type(() => BrandingStyleDto) style?: BrandingStyleDto;
  @IsOptional() @IsObject() @ValidateNested() @Type(() => BrandingTextsDto) texts?: BrandingTextsDto;
  @IsOptional() @IsObject() @ValidateNested() @Type(() => BrandingContactDto) contact?: BrandingContactDto;
  @IsOptional() @IsObject() @ValidateNested() @Type(() => BrandingNavigationDto) navigation?: BrandingNavigationDto;
}

export class UpdateTenantBrandingDto {
  @Text(160) appName?: string | null;
  @Text(80) shortName?: string | null;
  @Text(240) tagline?: string | null;
  @Text(160) companyName?: string | null;
  @Text(240) @IsEmail() supportEmail?: string | null;
  @Text(64) @Matches(/^\+?[0-9 ()-]{5,64}$/, { message: 'supportPhone must be a phone number' }) supportPhone?: string | null;
  @Link(400, /^https?:\/\/[^\s<>"']+\.[^\s<>"']+$/i) websiteUrl?: string | null;

  @Color() primaryColor?: string;
  @Color() primaryForegroundColor?: string;
  @Color() secondaryColor?: string;
  @Color() secondaryForegroundColor?: string;
  @Color() accentColor?: string;
  @Color() accentForegroundColor?: string;
  @Color() backgroundColor?: string;
  @Color() surfaceColor?: string;
  @Color() cardColor?: string;
  @Color() textPrimaryColor?: string;
  @Color() textSecondaryColor?: string;
  @Color() mutedTextColor?: string;
  @Color() borderColor?: string;
  @Color() dividerColor?: string;
  @Color() successColor?: string;
  @Color() warningColor?: string;
  @Color() dangerColor?: string;
  @Color() infoColor?: string;

  @Color() darkPrimaryColor?: string;
  @Color() darkBackgroundColor?: string;
  @Color() darkSurfaceColor?: string;
  @Color() darkCardColor?: string;
  @Color() darkTextPrimaryColor?: string;
  @Color() darkTextSecondaryColor?: string;
  @Color() darkBorderColor?: string;

  @IsOptional() @IsIn(LATIN_FONTS) fontFamily?: string;
  @IsOptional() @IsIn(ARABIC_FONTS) arabicFontFamily?: string;
  @IsOptional() @IsInt() @Min(0) @Max(48) borderRadius?: number;
  @IsOptional() @IsInt() @Min(0) @Max(48) buttonRadius?: number;
  @IsOptional() @IsInt() @Min(0) @Max(48) cardRadius?: number;
  @IsOptional() @IsIn(['light', 'dark', 'system']) themeMode?: 'light' | 'dark' | 'system';
  @IsOptional() @IsString() @MaxLength(40) paletteKey?: string;

  @IsOptional() @IsObject() @ValidateNested() @Type(() => UpdateBrandingSettingsDto) settings?: UpdateBrandingSettingsDto;
}
