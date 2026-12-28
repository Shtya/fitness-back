import { ArrayMaxSize, IsArray, IsIn, IsString, IsUUID, MaxLength, MinLength } from 'class-validator';

/** Names, not hex values: the page picks a shade of each for light and dark mode. */
export const META_LABEL_COLORS = ['green', 'blue', 'violet', 'pink', 'red', 'orange', 'yellow', 'gray'];

export class SaveMetaLabelDto {
	@IsString()
	@MinLength(1)
	@MaxLength(40)
	name: string;

	@IsIn(META_LABEL_COLORS)
	color: string;
}

export class SetMetaConversationLabelsDto {
	@IsArray()
	@ArrayMaxSize(50)
	@IsUUID('all', { each: true })
	labelIds: string[];
}
