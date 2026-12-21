import {
	BadRequestException,
	Body,
	Controller,
	Delete,
	Get,
	Param,
	Post,
	Put,
	Query,
	Req,
	Res,
	UploadedFile,
	UseGuards,
	UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { diskStorage } from 'multer';
import * as fs from 'fs';
import * as path from 'path';
import { JwtAuthGuard } from '../../auth/guard/jwt-auth.guard';
import { RolesGuard } from '../../auth/guard/roles.guard';
import {
	assertSendRateLimit,
	assertVoicePreviewRateLimit,
} from '../utils/whatsapp-send-rate-limit';
import {
	CreateWhatsAppConversationNoteDto,
	CreateWhatsAppMessageGroupDto,
	DeleteWhatsAppMessageDto,
	DeleteWhatsAppPendingUploadDto,
	EditWhatsAppMessageDto,
	ForwardWhatsAppMessageDto,
	OpenWhatsAppConversationDto,
	ReactWhatsAppMessageDto,
	RenameWhatsAppMessageGroupDto,
	SendWhatsAppMessageDto,
	SendWhatsAppPresenceDto,
	SetWhatsAppConversationArchivedDto,
	SetWhatsAppConversationFavoriteDto,
	SetWhatsAppConversationKeepInTouchDto,
	SetWhatsAppConversationMutedDto,
	SetWhatsAppConversationPinnedDto,
	ShareWhatsAppMessagesAsOriginalDto,
	ToggleWhatsAppMessageDto,
	WhatsAppMessageGroupMessagesDto,
	WhatsAppVoiceEditDto,
} from '../dto/whatsapp.dto';
import { WhatsAppAccessService } from '../services/whatsapp-access.service';
import { WhatsAppMessageGroupsService } from '../services/whatsapp-message-groups.service';
import { WhatsAppSyncService } from '../services/whatsapp-sync.service';
import { WhatsAppVoiceEditorService } from '../services/whatsapp-voice-editor.service';
import {
	commitConvertedVoiceOgg,
	ensureWhatsAppVoiceOgg,
	looksLikeOutgoingVoiceUpload,
} from '../utils/whatsapp-voice-ogg';
import { signMediaToken, signedMediaPath } from '../utils/whatsapp-media-signed-url';
import { sanitizeDisplayFileName } from '../utils/whatsapp-display-file-name';

const mediaRoot = () =>
	path.resolve(
		process.env.WHATSAPP_MEDIA_ROOT ||
			path.join(process.cwd(), 'storage', 'whatsapp-media'),
	);

const allowedMediaTypes = new Set([
	'image/jpeg',
	'image/png',
	'image/webp',
	'image/gif',
	'image/bmp',
	'image/x-ms-bmp',
	'image/heic',
	'image/heif',
	'image/tiff',
	'image/x-tiff',
	'video/mp4',
	'video/webm',
	'video/quicktime',
	'video/x-msvideo',
	'video/3gpp',
	'audio/mpeg',
	'audio/ogg',
	'audio/ogg;codecs=opus',
	'audio/mp4',
	'audio/webm',
	'audio/webm;codecs=opus',
	'audio/wav',
	'audio/aac',
	'application/pdf',
	'application/msword',
	'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
	'application/vnd.ms-excel',
	'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
]);

/**
 * Types a browser would run as a page or script if the file were opened from our domain. Files
 * are sent back with their stored type, so these stay out even as documents.
 */
const BROWSER_ACTIVE_TYPES = new Set([
	'text/html',
	'application/xhtml+xml',
	'image/svg+xml',
	'text/xml',
	'application/xml',
	'text/javascript',
	'application/javascript',
	'application/x-javascript',
	'application/ecmascript',
	'text/ecmascript',
]);

/** One name per format: Windows/Chrome report zip as x-zip-compressed, others as x-zip. */
const MIME_ALIASES: Record<string, string> = {
	'application/x-zip-compressed': 'application/zip',
	'application/x-zip': 'application/zip',
	'multipart/x-zip': 'application/zip',
	'application/x-rar': 'application/vnd.rar',
	'application/x-rar-compressed': 'application/vnd.rar',
	// Audio: Windows / Chrome name .m4a files audio/x-m4a (Sound Recorder, iPhone voice memos),
	// and other systems use their own old names for the same formats.
	'audio/x-m4a': 'audio/mp4',
	'audio/m4a': 'audio/mp4',
	'audio/mp4a-latm': 'audio/mp4',
	'audio/x-mp4': 'audio/mp4',
	'audio/mp3': 'audio/mpeg',
	'audio/x-mp3': 'audio/mpeg',
	'audio/x-mpeg': 'audio/mpeg',
	'audio/mpeg3': 'audio/mpeg',
	'audio/x-mpeg-3': 'audio/mpeg',
	'audio/x-wav': 'audio/wav',
	'audio/wave': 'audio/wav',
	'audio/vnd.wave': 'audio/wav',
	'audio/x-aac': 'audio/aac',
	'audio/opus': 'audio/ogg',
	'audio/x-opus+ogg': 'audio/ogg',
};

/** Extension → type for documents the browser sent without a useful type. */
const DOCUMENT_EXTENSION_TYPES: Record<string, string> = {
	zip: 'application/zip',
	rar: 'application/vnd.rar',
	'7z': 'application/x-7z-compressed',
	gz: 'application/gzip',
	tar: 'application/x-tar',
	txt: 'text/plain',
	csv: 'text/csv',
	json: 'application/json',
	doc: 'application/msword',
	docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
	xls: 'application/vnd.ms-excel',
	xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
	ppt: 'application/vnd.ms-powerpoint',
	pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
	apk: 'application/vnd.android.package-archive',
	rtf: 'application/rtf',
	odt: 'application/vnd.oasis.opendocument.text',
	ods: 'application/vnd.oasis.opendocument.spreadsheet',
};

/**
 * The type an outgoing upload is stored and sent with, or null to refuse it. WhatsApp sends any
 * file as a document (zip, rar, apk, txt…), so beyond the image/video/audio list every
 * application/* type and plain text/csv is accepted, except types a browser would run.
 */
export function resolveOutgoingUploadMime(rawMime: string, originalName: string): string | null {
	let mime = String(rawMime || '')
		.toLowerCase()
		.replace(/\s+/g, '');
	mime = MIME_ALIASES[mime] || mime;
	const extension = path.extname(String(originalName || '')).slice(1).toLowerCase();
	if (!mime || mime === 'application/octet-stream') {
		mime = inferOutgoingMediaMime(originalName) || DOCUMENT_EXTENSION_TYPES[extension] || 'application/octet-stream';
	}
	const base = mime.split(';')[0];
	if (BROWSER_ACTIVE_TYPES.has(base)) return null;
	if (/^(html?|xhtml|svgz?|xml|js|mjs)$/.test(extension)) return null;
	if (
		allowedMediaTypes.has(mime) ||
		[...allowedMediaTypes].some(type => mime === type.replace(/\s+/g, '') || mime.startsWith(`${type};`))
	) {
		return mime;
	}
	if (base.startsWith('application/') || base === 'text/plain' || base === 'text/csv') return base;
	return null;
}

function inferOutgoingMediaMime(originalName: string): string | null {
	const lower = String(originalName || '').toLowerCase();
	if (/\.jpe?g$/i.test(lower)) return 'image/jpeg';
	if (/\.png$/i.test(lower)) return 'image/png';
	if (/\.webp$/i.test(lower)) return 'image/webp';
	if (/\.gif$/i.test(lower)) return 'image/gif';
	if (/\.bmp$/i.test(lower)) return 'image/bmp';
	if (/\.heic$/i.test(lower)) return 'image/heic';
	if (/\.heif$/i.test(lower)) return 'image/heif';
	if (/\.tiff?$/i.test(lower)) return 'image/tiff';
	if (/\.mp4$/i.test(lower)) return 'video/mp4';
	if (/\.webm$/i.test(lower)) return 'video/webm';
	if (/\.mov$/i.test(lower)) return 'video/quicktime';
	if (/\.m4v$/i.test(lower)) return 'video/mp4';
	if (/\.3gp$/i.test(lower)) return 'video/3gpp';
	if (/\.avi$/i.test(lower)) return 'video/x-msvideo';
	if (/\.pdf$/i.test(lower)) return 'application/pdf';
	if (/\.m4a$/i.test(lower)) return 'audio/mp4';
	if (/\.mp3$/i.test(lower)) return 'audio/mpeg';
	if (/\.(ogg|opus|oga)$/i.test(lower)) return 'audio/ogg';
	if (/\.wav$/i.test(lower)) return 'audio/wav';
	if (/\.aac$/i.test(lower)) return 'audio/aac';
	return null;
}

@Controller('whatsapp')
@UseGuards(JwtAuthGuard, RolesGuard)
export class WhatsAppConversationsController {
	constructor(
		private readonly sync: WhatsAppSyncService,
		private readonly access: WhatsAppAccessService,
		private readonly messageGroups: WhatsAppMessageGroupsService,
		private readonly voiceEditor: WhatsAppVoiceEditorService,
	) {}

	@Get('unread')
	unreadTotal(@Req() req: any) {
		return this.access.getUnreadTotal(req.user);
	}

	/**
	 * Every chat's name, number and photo, small enough to keep on the device so chat search
	 * finds anyone at once (not only the chats loaded in the list). `updatedSince` returns only
	 * what changed, deleted chats included, so the copy on the device stays current.
	 */
	@Get('accounts/:accountId/conversations/directory')
	conversationDirectory(
		@Req() req: any,
		@Param('accountId') accountId: string,
		@Query('updatedSince') updatedSince = '',
	) {
		return this.sync.conversationDirectory(req.user, accountId, updatedSince);
	}

	@Get('accounts/:accountId/conversations')
	listConversations(
		@Req() req: any,
		@Param('accountId') accountId: string,
		@Query('page') page = '1',
		@Query('limit') limit = '50',
		@Query('search') search = '',
		@Query('filter') filter = 'all',
		@Query('assignedUserId') assignedUserId = '',
		@Query('kind') kind = '',
		@Query('updatedSince') updatedSince = '',
	) {
		return this.sync.listConversations(
			req.user,
			accountId,
			Number(page),
			Number(limit),
			search,
			filter,
			assignedUserId,
			kind,
			updatedSince,
		);
	}

	/** "Check connection": is this person reachable right now (online, ticks on your last message). */
	@Get('conversations/:conversationId/reachability')
	checkReachability(@Req() req: any, @Param('conversationId') conversationId: string) {
		return this.sync.checkConversationReachability(req.user, conversationId);
	}

	/** One person's card for the side panel (a group member): name, photo, number, their chat. */
	@Get('accounts/:accountId/people/:waId')
	getPersonCard(
		@Req() req: any,
		@Param('accountId') accountId: string,
		@Param('waId') waId: string,
	) {
		return this.sync.getPersonCard(req.user, accountId, waId);
	}

	@Post('accounts/:accountId/conversations/open')
	openConversation(
		@Req() req: any,
		@Param('accountId') accountId: string,
		@Body() body: OpenWhatsAppConversationDto,
	) {
		const chatId = String(body?.chatId || '').trim();
		if (!chatId) {
			throw new BadRequestException('chatId is required');
		}
		return this.sync.openConversationByChatId(req.user, accountId, chatId, {
			title: body?.title || null,
		});
	}

	@Put('conversations/:conversationId/favorite')
	setFavorite(
		@Req() req: any,
		@Param('conversationId') conversationId: string,
		@Body() body: SetWhatsAppConversationFavoriteDto,
	) {
		return this.sync.setConversationFavorite(
			req.user,
			conversationId,
			Boolean(body.isFavorite),
		);
	}

	/** "Keep in touch": remind me to reach out to this person every `days` days (null/0 = stop). */
	@Put('conversations/:conversationId/keep-in-touch')
	setKeepInTouch(
		@Req() req: any,
		@Param('conversationId') conversationId: string,
		@Body() body: SetWhatsAppConversationKeepInTouchDto,
	) {
		return this.sync.setConversationKeepInTouch(req.user, conversationId, body?.days ?? null, body?.group);
	}

	@Put('conversations/:conversationId/pin')
	setPinned(
		@Req() req: any,
		@Param('conversationId') conversationId: string,
		@Body() body: SetWhatsAppConversationPinnedDto,
	) {
		return this.sync.setConversationPinned(
			req.user,
			conversationId,
			Boolean(body.isPinned),
		);
	}

	@Put('conversations/:conversationId/archive')
	setArchived(
		@Req() req: any,
		@Param('conversationId') conversationId: string,
		@Body() body: SetWhatsAppConversationArchivedDto,
	) {
		return this.sync.setConversationArchived(
			req.user,
			conversationId,
			Boolean(body.isArchived),
		);
	}

	@Delete('conversations/:conversationId')
	deleteConversation(
		@Req() req: any,
		@Param('conversationId') conversationId: string,
	) {
		return this.sync.deleteConversation(req.user, conversationId);
	}

	@Get('conversations/:conversationId/notify-state')
	notifyState(@Req() req: any, @Param('conversationId') conversationId: string) {
		return this.sync.getConversationNotifyState(req.user, conversationId);
	}

	@Put('conversations/:conversationId/mute')
	setMuted(
		@Req() req: any,
		@Param('conversationId') conversationId: string,
		@Body() body: SetWhatsAppConversationMutedDto,
	) {
		let mutedUntil: string | Date | null | undefined = body.mutedUntil;
		if (body.isMuted && body.durationMinutes != null && !mutedUntil) {
			const minutes = Number(body.durationMinutes);
			if (Number.isFinite(minutes) && minutes > 0) {
				mutedUntil = new Date(Date.now() + minutes * 60_000);
			}
		}
		return this.sync.setConversationMuted(
			req.user,
			conversationId,
			Boolean(body.isMuted),
			mutedUntil,
		);
	}

	@Post('accounts/:accountId/sync/contacts')
	syncContacts(@Req() req: any, @Param('accountId') accountId: string) {
		return this.sync.syncContacts(req.user, accountId);
	}

	@Post('accounts/:accountId/sync/chats')
	syncChats(
		@Req() req: any,
		@Param('accountId') accountId: string,
		@Query('limit') limit = '500',
	) {
		return this.sync.syncChats(
			req.user,
			accountId,
			Math.min(Math.max(Number(limit) || 500, 1), 2000),
		);
	}

	@Get('accounts/:accountId/groups')
	listGroups(@Req() req: any, @Param('accountId') accountId: string) {
		return this.sync.listGroups(req.user, accountId);
	}

	@Get('accounts/:accountId/groups/:groupId')
	groupDetails(
		@Req() req: any,
		@Param('accountId') accountId: string,
		@Param('groupId') groupId: string,
		@Query('refresh') refresh?: string,
	) {
		return this.sync.getGroupDetails(
			req.user,
			accountId,
			groupId,
			refresh === 'true',
		);
	}

	@Get('conversations/:conversationId/messages')
	listMessages(
		@Req() req: any,
		@Param('conversationId') conversationId: string,
		@Query('before') before?: string,
		@Query('limit') limit = '100',
		@Query('live') live?: string,
		@Query('starredOnly') starredOnly?: string,
		@Query('importantOnly') importantOnly?: string,
		@Query('pinnedOnly') pinnedOnly?: string,
		@Query('q') q?: string,
	) {
		// Opt-in only. Omitting `live` used to default ON and hit the phone on GET.
		const allowLivePull = ['1', 'true', 'yes'].includes(String(live || '').toLowerCase());
		const onlyImportant = ['1', 'true', 'yes'].includes(
			String(starredOnly || importantOnly || '').toLowerCase(),
		);
		const onlyPinned = ['1', 'true', 'yes'].includes(String(pinnedOnly || '').toLowerCase());
		return this.sync.listMessages(req.user, conversationId, before, Math.min(Math.max(Number(limit) || 100, 1), 500), {
			allowLivePull: allowLivePull && !onlyImportant && !onlyPinned && !String(q || '').trim(),
			starredOnly: onlyImportant,
			pinnedOnly: onlyPinned,
			search: String(q || '').trim() || undefined,
		});
	}

	@Put('conversations/:conversationId/messages/:messageId/reaction')
	reactToMessage(
		@Req() req: any,
		@Param('conversationId') conversationId: string,
		@Param('messageId') messageId: string,
		@Body() body: ReactWhatsAppMessageDto,
	) {
		return this.sync.reactToMessage(
			req.user,
			conversationId,
			messageId,
			body.emoji,
		);
	}

	/** Ask the phone again for a message saved as "not supported", and store it if it reads now. */
	@Post('conversations/:conversationId/messages/:messageId/refetch')
	refetchMessage(
		@Req() req: any,
		@Param('conversationId') conversationId: string,
		@Param('messageId') messageId: string,
	) {
		return this.sync.refetchUnsupportedMessage(req.user, conversationId, messageId);
	}

	@Post('conversations/:conversationId/messages/:messageId/forward')
	forwardMessage(
		@Req() req: any,
		@Param('conversationId') conversationId: string,
		@Param('messageId') messageId: string,
		@Body() body: ForwardWhatsAppMessageDto,
	) {
		return this.sync.forwardMessage(
			req.user,
			conversationId,
			messageId,
			body.targetConversationId,
		);
	}

	/** Send selected messages as new outbound messages (images/text) — not WhatsApp forward. */
	@Post('conversations/:conversationId/messages/share-as-original')
	shareMessagesAsOriginal(
		@Req() req: any,
		@Param('conversationId') conversationId: string,
		@Body() body: ShareWhatsAppMessagesAsOriginalDto,
	) {
		return this.sync.shareMessagesAsOriginal(
			req.user,
			conversationId,
			body.messageIds,
			body.targetConversationId,
		);
	}

	@Put('conversations/:conversationId/messages/:messageId/star')
	starMessage(
		@Req() req: any,
		@Param('conversationId') conversationId: string,
		@Param('messageId') messageId: string,
		@Body() body: ToggleWhatsAppMessageDto,
	) {
		return this.sync.starMessage(req.user, conversationId, messageId, body.enabled);
	}

	@Put('conversations/:conversationId/messages/:messageId/pin')
	pinMessage(
		@Req() req: any,
		@Param('conversationId') conversationId: string,
		@Param('messageId') messageId: string,
		@Body() body: ToggleWhatsAppMessageDto,
	) {
		return this.sync.pinMessage(req.user, conversationId, messageId, body.enabled);
	}

	@Delete('conversations/:conversationId/messages/:messageId')
	deleteMessage(
		@Req() req: any,
		@Param('conversationId') conversationId: string,
		@Param('messageId') messageId: string,
		@Body() body: DeleteWhatsAppMessageDto,
	) {
		return this.sync.deleteMessage(req.user, conversationId, messageId, body.mode);
	}

	@Get('conversations/:conversationId/messages/:messageId/location')
	messageLocation(
		@Req() req: any,
		@Param('conversationId') conversationId: string,
		@Param('messageId') messageId: string,
	) {
		return this.sync.getMessageLocation(req.user, conversationId, messageId);
	}

	@Get('conversations/:conversationId/messages/:messageId/info')
	messageInfo(
		@Req() req: any,
		@Param('conversationId') conversationId: string,
		@Param('messageId') messageId: string,
	) {
		return this.sync.getMessageInfo(req.user, conversationId, messageId);
	}

	@Post('conversations/:conversationId/sync/latest')
	syncLatest(
		@Req() req: any,
		@Param('conversationId') conversationId: string,
		@Query('limit') limit = '100',
		@Query('force') force?: string,
	) {
		const forceSync = ['1', 'true', 'yes'].includes(String(force || '').toLowerCase());
		return this.sync.syncConversation(req.user, conversationId, 'latest', Number(limit), {
			force: forceSync,
		});
	}

	@Post('conversations/:conversationId/sync/older')
	syncOlder(
		@Req() req: any,
		@Param('conversationId') conversationId: string,
		@Query('limit') limit = '100',
		@Query('force') force?: string,
	) {
		const forceSync = ['1', 'true', 'yes'].includes(String(force || '').toLowerCase());
		return this.sync.syncConversation(req.user, conversationId, 'older', Number(limit), {
			force: forceSync,
		});
	}

	@Post('conversations/:conversationId/read')
	markRead(
		@Req() req: any,
		@Param('conversationId') conversationId: string,
		@Query('manual') manual?: string,
	) {
		return this.sync.markConversationRead(req.user, conversationId, manual === 'true');
	}

	@Post('conversations/:conversationId/unread')
	markUnread(@Req() req: any, @Param('conversationId') conversationId: string) {
		return this.sync.markConversationUnread(req.user, conversationId);
	}

	/**
	 * Re-fetch profile picture from WhatsApp.
	 * Body/query `quality=full` → Baileys profilePictureUrl(jid, 'image')
	 * (WA IQ xmlns w:profile:picture, type image) for the large CDN URL.
	 * Default is preview (small thumb used in the inbox).
	 */
	@Post('conversations/:conversationId/avatar/refresh')
	refreshAvatar(
		@Req() req: any,
		@Param('conversationId') conversationId: string,
		@Body() body?: { quality?: string },
	) {
		const raw = String(body?.quality || req.query?.quality || '')
			.toLowerCase()
			.trim();
		const quality = raw === 'full' || raw === 'image' ? 'full' : 'preview';
		return this.sync.refreshConversationAvatar(req.user, conversationId, {
			quality,
		});
	}

	@Post('conversations/:conversationId/presence')
	sendPresence(
		@Req() req: any,
		@Param('conversationId') conversationId: string,
		@Body() body: SendWhatsAppPresenceDto,
	) {
		return this.sync.sendConversationPresence(
			req.user,
			conversationId,
			body?.state || 'composing',
		);
	}

	@Get('conversations/:conversationId/notes')
	listNotes(@Req() req: any, @Param('conversationId') conversationId: string) {
		return this.sync.listConversationNotes(req.user, conversationId);
	}

	@Post('conversations/:conversationId/notes')
	createNote(
		@Req() req: any,
		@Param('conversationId') conversationId: string,
		@Body() body: CreateWhatsAppConversationNoteDto,
	) {
		return this.sync.createConversationNote(req.user, conversationId, body.text);
	}

	@Get('conversations/:conversationId/message-groups')
	listMessageGroups(@Req() req: any, @Param('conversationId') conversationId: string) {
		return this.messageGroups.list(req.user, conversationId);
	}

	@Get('conversations/:conversationId/message-groups/membership')
	messageGroupMembership(@Req() req: any, @Param('conversationId') conversationId: string) {
		return this.messageGroups.membershipMap(req.user, conversationId);
	}

	@Post('conversations/:conversationId/message-groups')
	createMessageGroup(
		@Req() req: any,
		@Param('conversationId') conversationId: string,
		@Body() body: CreateWhatsAppMessageGroupDto,
	) {
		return this.messageGroups.create(req.user, conversationId, body.name);
	}

	@Put('conversations/:conversationId/message-groups/:groupId')
	renameMessageGroup(
		@Req() req: any,
		@Param('conversationId') conversationId: string,
		@Param('groupId') groupId: string,
		@Body() body: RenameWhatsAppMessageGroupDto,
	) {
		return this.messageGroups.rename(req.user, conversationId, groupId, body.name);
	}

	@Delete('conversations/:conversationId/message-groups/:groupId')
	deleteMessageGroup(
		@Req() req: any,
		@Param('conversationId') conversationId: string,
		@Param('groupId') groupId: string,
	) {
		return this.messageGroups.remove(req.user, conversationId, groupId);
	}

	@Get('conversations/:conversationId/message-groups/:groupId/messages')
	listMessageGroupMessages(
		@Req() req: any,
		@Param('conversationId') conversationId: string,
		@Param('groupId') groupId: string,
	) {
		return this.messageGroups.listGroupMessages(req.user, conversationId, groupId);
	}

	@Post('conversations/:conversationId/message-groups/:groupId/messages')
	addMessagesToGroup(
		@Req() req: any,
		@Param('conversationId') conversationId: string,
		@Param('groupId') groupId: string,
		@Body() body: WhatsAppMessageGroupMessagesDto,
	) {
		return this.messageGroups.addMessages(req.user, conversationId, groupId, body.messageIds);
	}

	@Post('conversations/:conversationId/message-groups/:groupId/messages/remove')
	removeMessagesFromGroup(
		@Req() req: any,
		@Param('conversationId') conversationId: string,
		@Param('groupId') groupId: string,
		@Body() body: WhatsAppMessageGroupMessagesDto,
	) {
		return this.messageGroups.removeMessages(
			req.user,
			conversationId,
			groupId,
			body.messageIds,
		);
	}

	@Post('conversations/:conversationId/messages')
	send(
		@Req() req: any,
		@Param('conversationId') conversationId: string,
		@Body() body: SendWhatsAppMessageDto,
	) {
		assertSendRateLimit(String(req.user?.id || ''));
		if (body.type === 'text') {
			if (!body.text?.trim()) throw new BadRequestException('Message text is required');
			return this.sync.sendText(
				req.user,
				conversationId,
				body.text.trim(),
				body.quotedProviderMessageId,
				body.clientMessageId,
				undefined,
				body.mentions,
			);
		}
		if (body.type === 'contact') {
			return this.sync.sendContact(req.user, conversationId, {
				displayName: body.contact?.displayName || body.text || 'Contact',
				phoneNumber: body.contact?.phoneNumber || '',
				waId: body.contact?.waId,
			});
		}
		if (!body.fileId) throw new BadRequestException('Media fileId is required');
		return this.sync.sendMedia(req.user, conversationId, {
			type: body.type,
			fileId: body.fileId,
			fileName: body.fileName,
			caption: body.caption,
			quotedProviderMessageId: body.quotedProviderMessageId,
			clientMessageId: body.clientMessageId,
		});
	}

	@Put('conversations/:conversationId/messages/:messageId')
	editMessage(
		@Req() req: any,
		@Param('conversationId') conversationId: string,
		@Param('messageId') messageId: string,
		@Body() body: EditWhatsAppMessageDto,
	) {
		return this.sync.editMessageText(req.user, conversationId, messageId, body.text);
	}

	@Post('accounts/:accountId/media')
	@UseInterceptors(
		FileInterceptor('file', {
			storage: diskStorage({
				destination: (req: any, _file, callback) => {
					const destination = path.join(
						mediaRoot(),
						'outgoing',
						String(req.params?.accountId || 'invalid'),
						String(req.user?.id || 'invalid'),
					);
					fs.mkdirSync(destination, { recursive: true });
					callback(null, destination);
				},
				filename: (_req, file, callback) => {
					const extension = path.extname(file.originalname).slice(0, 12);
					const voiceMatch = String(file.originalname || '').match(/voice-(\d+)s/i);
					const voiceTag = voiceMatch ? `-voice-${voiceMatch[1]}s` : '';
					callback(
						null,
						`${Date.now()}-${Math.random().toString(36).slice(2, 10)}${voiceTag}${extension}`,
					);
				},
			}),
			limits: { fileSize: 64 * 1024 * 1024 },
			fileFilter: (_req, file, callback) => {
				const resolved = resolveOutgoingUploadMime(file.mimetype, String(file.originalname || ''));
				if (!resolved) {
					return callback(
						new BadRequestException(
							`Unsupported WhatsApp media type (${file.mimetype || 'unknown'})`,
						),
						false,
					);
				}
				file.mimetype = resolved;
				callback(null, true);
			},
		}),
	)
	async upload(
		@Req() req: any,
		@Param('accountId') accountId: string,
		@UploadedFile() file: any,
	) {
		assertSendRateLimit(String(req.user?.id || ''));
		await this.access.assertAccountPermission(req.user, accountId, 'canUse');
		if (!file) throw new BadRequestException('File is required');
		// Prefer an explicit UTF-8 name from the client; Multer's originalname is often latin1 mojibake.
		const displayName =
			sanitizeDisplayFileName(req?.body?.fileName) ||
			sanitizeDisplayFileName(file.originalname) ||
			file.originalname ||
			'document';
		let storedPath = file.path;
		let storedName = displayName;
		let mimeType = file.mimetype;
		if (looksLikeOutgoingVoiceUpload(displayName, file.mimetype)) {
			try {
				const converted = await ensureWhatsAppVoiceOgg(file.path, {
					mimeType: file.mimetype,
					fileName: displayName,
				});
				const committed = await commitConvertedVoiceOgg(converted.filePath, file.path);
				await converted.cleanup?.();
				storedPath = committed.sendPath;
				storedName = committed.fileName;
				mimeType = converted.mimeType;
			} catch (error) {
				await fs.promises.rm(file.path, { force: true }).catch(() => undefined);
				const detail = error instanceof Error ? error.message : String(error);
				throw new BadRequestException(
					`Could not prepare voice upload for WhatsApp (${detail}). Ensure FFmpeg is installed on the server.`,
				);
			}
		}
		const stat = await fs.promises.stat(storedPath);
		return {
			fileId: path.relative(mediaRoot(), storedPath).replace(/\\/g, '/'),
			fileName: storedName,
			mimeType,
			size: stat.size,
		};
	}

	@Delete('accounts/:accountId/media')
	async deletePendingUpload(
		@Req() req: any,
		@Param('accountId') accountId: string,
		@Body() body: DeleteWhatsAppPendingUploadDto,
	) {
		await this.access.assertAccountPermission(req.user, accountId, 'canUse');
		const fileId = String(body.fileId || '').trim().replace(/\\/g, '/');
		if (!fileId) throw new BadRequestException('Media fileId is required');
		if (fileId.includes('..') || path.isAbsolute(fileId) || fileId.startsWith('/')) {
			throw new BadRequestException('Invalid media fileId');
		}
		const userRoot = path.resolve(
			mediaRoot(),
			'outgoing',
			String(accountId),
			String(req.user?.id || 'invalid'),
		);
		const filePath = path.resolve(mediaRoot(), fileId);
		// Must be a file *inside* the user outgoing folder — never the folder itself.
		if (!filePath.startsWith(`${userRoot}${path.sep}`)) {
			throw new BadRequestException('Invalid media fileId');
		}
		await fs.promises.rm(filePath, { force: true });
		return { deleted: true };
	}

	@Post('attachments/:attachmentId/download')
	downloadAttachment(@Req() req: any, @Param('attachmentId') attachmentId: string) {
		return this.sync.downloadAttachment(req.user, attachmentId);
	}

	/** Duration + available options, so the voice editor can open without guessing. */
	@Get('attachments/:attachmentId/voice-edit')
	voiceEditSource(@Req() req: any, @Param('attachmentId') attachmentId: string) {
		return this.voiceEditor.describeSource(req.user, attachmentId);
	}

	/** Renders the edit and streams it back as mp3 so the user can hear it before sending. */
	@Post('attachments/:attachmentId/voice-edit/preview')
	async voiceEditPreview(
		@Req() req: any,
		@Res() res: Response,
		@Param('attachmentId') attachmentId: string,
		@Body() body: WhatsAppVoiceEditDto,
	) {
		assertVoicePreviewRateLimit(String(req.user?.id || ''));
		const prepared = await this.voiceEditor.render(req.user, attachmentId, body, 'mp3');
		try {
			const audio = await fs.promises.readFile(prepared.filePath);
			res.setHeader('Content-Type', prepared.mimeType);
			res.setHeader('Content-Length', String(audio.length));
			res.setHeader('Cache-Control', 'no-store');
			res.end(audio);
		} finally {
			await prepared.cleanup();
		}
	}

	@Post('conversations/:conversationId/attachments/:attachmentId/send-as-voice')
	sendAttachmentAsVoice(
		@Req() req: any,
		@Param('conversationId') conversationId: string,
		@Param('attachmentId') attachmentId: string,
		@Body() body: WhatsAppVoiceEditDto,
	) {
		assertSendRateLimit(String(req.user?.id || ''));
		return this.voiceEditor.send(
			req.user,
			conversationId,
			attachmentId,
			body,
			body?.clientMessageId,
		);
	}

	@Get('attachments/:attachmentId/signed-url')
	async signedAttachmentUrl(@Req() req: any, @Param('attachmentId') attachmentId: string) {
		// Signing does not depend on the bytes being on disk, and the content route
		// pulls from WhatsApp on demand. Awaiting the full download here meant the
		// <video> element could not even mount until the whole file had landed.
		const attachment = await this.sync.assertAttachmentVisible(req.user, attachmentId);
		this.sync.warmAttachment(req.user, attachmentId, attachment);
		const signed = signMediaToken(attachmentId, String(req.user?.id || ''));
		return {
			url: signedMediaPath(attachmentId, signed.token),
			expiresAt: signed.expiresAt,
		};
	}

	/** One round trip for a screenful of media instead of one per bubble. */
	@Post('attachments/signed-urls')
	async signedAttachmentUrls(@Req() req: any, @Body() body: { attachmentIds?: string[] }) {
		const ids = [
			...new Set(
				(Array.isArray(body?.attachmentIds) ? body.attachmentIds : [])
					.map((id) => String(id || '').trim())
					.filter(Boolean),
			),
		].slice(0, 60);
		const userId = String(req.user?.id || '');
		const visible = await this.sync.visibleAttachmentsById(req.user, ids);
		const items = ids
			.filter((attachmentId) => visible.has(attachmentId))
			.map((attachmentId) => {
				this.sync.warmAttachment(req.user, attachmentId, visible.get(attachmentId));
				const signed = signMediaToken(attachmentId, userId);
				return {
					attachmentId,
					url: signedMediaPath(attachmentId, signed.token),
					expiresAt: signed.expiresAt,
				};
			});
		return { items };
	}
}
