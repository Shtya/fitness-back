import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsISO8601, IsNotEmpty, IsOptional, IsString, IsUrl, IsUUID, Matches, Max, MaxLength, Min, MinLength, ValidateNested } from 'class-validator';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class MediaDto {
	@Matches(/^[0-9a-f-]{36}\.(jpg|mp4|mov)$/)
	file: string;
}

export class SavePostDto {
	@IsUUID()
	channelId: string;

	@Transform(trim)
	@IsString()
	@MaxLength(20000)
	text: string;

	@IsOptional()
	@Transform(({ value }) => (typeof value === 'string' ? value.trim() || null : value))
	@IsUrl({ protocols: ['http', 'https'], require_protocol: true })
	@MaxLength(2000)
	link?: string | null;

	@IsArray()
	@ArrayMaxSize(10)
	@ValidateNested({ each: true })
	@Type(() => MediaDto)
	media: MediaDto[];

	/** draft: keep it. schedule: at `scheduledAt`. now: straight away. */
	@IsIn(['draft', 'schedule', 'now'])
	when: 'draft' | 'schedule' | 'now';

	@IsOptional()
	@IsISO8601()
	scheduledAt?: string | null;
}

export class TextDto {
	@Transform(trim)
	@IsString()
	@IsNotEmpty()
	@MaxLength(8000)
	text: string;
}

export class SwitchDto {
	@IsBoolean()
	on: boolean;
}

/** Only Facebook's own addresses: the page shows them as links. */
const FACEBOOK = /^https:\/\/([a-z0-9-]+\.)?(facebook\.com|fb\.com|fb\.watch)\/\S*$/i;
const facebookUrl = ({ value }: { value: unknown }) => {
	const url = typeof value === 'string' ? value.trim() : value;
	if (!url || typeof url !== 'string') return null;
	return /^https?:\/\//i.test(url) ? url.replace(/^http:/i, 'https:') : `https://${url}`;
};

export class ProfileDto {
	@Transform(trim)
	@IsString()
	@IsNotEmpty()
	@MaxLength(120)
	name: string;

	@Transform(facebookUrl)
	@IsOptional()
	@Matches(FACEBOOK)
	@MaxLength(500)
	url?: string | null;
}

export class DoneDto {
	@Transform(facebookUrl)
	@IsOptional()
	@Matches(FACEBOOK)
	@MaxLength(1000)
	link?: string | null;
}

/** Why the owner's own browser did not post it. `unsure`: it pressed Post and Facebook did not confirm. */
export class NotOutDto {
	@IsIn(['login', 'account', 'draft_open', 'changed', 'media', 'busy', 'unsure'])
	problem: 'login' | 'account' | 'draft_open' | 'changed' | 'media' | 'busy' | 'unsure';

	@Transform(trim)
	@IsOptional()
	@IsString()
	@MaxLength(200)
	detail?: string;
}

export class ConnectDto {
	@Transform(trim)
	@IsString()
	@MinLength(20)
	@MaxLength(4096)
	token: string;
}

class LoginDto {
	@Transform(trim)
	@IsOptional()
	@IsString()
	@MaxLength(120)
	name?: string;

	/** An email or a phone number. */
	@Transform(trim)
	@IsString()
	@IsNotEmpty()
	@MaxLength(200)
	login: string;
}

// Apart from each other: @IsOptional is inherited, and a new one must come with its password.
/** The password is kept exactly as typed, spaces too. */
export class SaveLoginDto extends LoginDto {
	@IsOptional()
	@IsString()
	@MaxLength(500)
	password?: string;
}

export class NewLoginDto extends LoginDto {
	@IsString()
	@IsNotEmpty()
	@MaxLength(500)
	password: string;
}

export class WritePostDto {
	@Transform(trim)
	@IsString()
	@IsNotEmpty()
	@MaxLength(2000)
	idea: string;
}

export class WritePostsDto extends WritePostDto {
	@IsInt()
	@Min(2)
	@Max(14)
	count: number;
}
