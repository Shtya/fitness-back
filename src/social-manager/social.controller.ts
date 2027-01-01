import { Body, Controller, Delete, Get, Header, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put, Query, Req, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { UserRole } from '../../entities/global.entity';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guard/jwt-auth.guard';
import { RolesGuard } from '../auth/guard/roles.guard';
import { ConnectDto, DoneDto, NewLoginDto, NotOutDto, ProfileDto, SaveLoginDto, SavePostDto, SwitchDto, TextDto, WritePostDto, WritePostsDto } from './social.dto';
import { SocialLogins } from './social.logins';
import { SocialService } from './social.service';
import { SocialWorker } from './social.worker';

const MAX_FILE = 48 * 1024 * 1024;
const date = (value?: string) => (value && !Number.isNaN(Date.parse(value)) ? value : undefined);

@Controller('social')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
export class SocialController {
	constructor(private readonly social: SocialService, private readonly worker: SocialWorker, private readonly logins: SocialLogins) {}

	@Get()
	overview(@Req() req: any) {
		return this.social.overview(req.user.id);
	}

	@Get('waiting')
	waiting(@Req() req: any) {
		return this.social.waiting(req.user.id);
	}

	@Get('login-url')
	loginUrl(@Req() req: any, @Query('lang') lang = 'ar', @Query('origin') origin?: string) {
		return this.social.loginUrl(req.user.id, lang, origin);
	}

	@Post('links')
	connect(@Req() req: any, @Body() dto: ConnectDto) {
		return this.social.connect(req.user.id, dto.token);
	}

	@Delete('links/:id')
	disconnect(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
		return this.social.disconnect(req.user.id, id);
	}

	@Put('profile')
	saveProfile(@Req() req: any, @Body() dto: ProfileDto) {
		return this.social.saveProfile(req.user.id, dto.name, dto.url ?? null);
	}

	@Delete('profile')
	removeProfile(@Req() req: any) {
		return this.social.removeProfile(req.user.id);
	}

	@Get('logins')
	listLogins(@Req() req: any) {
		return this.logins.list(req.user.id);
	}

	@Post('logins')
	addLogin(@Req() req: any, @Body() dto: NewLoginDto) {
		return this.logins.add(req.user.id, dto);
	}

	@Patch('logins/:id')
	changeLogin(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SaveLoginDto) {
		return this.logins.change(req.user.id, id, dto);
	}

	/** A POST, so that no browser or proxy keeps the answer. */
	@Post('logins/:id/password')
	@HttpCode(200)
	@Header('Cache-Control', 'no-store')
	loginPassword(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
		return this.logins.password(req.user.id, id);
	}

	@Delete('logins/:id')
	removeLogin(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
		return this.logins.remove(req.user.id, id);
	}

	@Post('refresh')
	@HttpCode(200)
	async refresh(@Req() req: any) {
		await this.worker.refresh(req.user.id);
		return this.social.overview(req.user.id);
	}

	@Post('files')
	@UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: MAX_FILE, files: 1 } }))
	addFile(@UploadedFile() file?: { buffer: Buffer }) {
		return this.social.addFile(file?.buffer);
	}

	@Get('posts')
	list(@Req() req: any, @Query('before') before?: string) {
		return this.social.list(req.user.id, date(before));
	}

	@Post('posts')
	async create(@Req() req: any, @Body() dto: SavePostDto) {
		const post = await this.social.create(req.user.id, dto);
		return dto.when === 'now' ? this.sendNow(req.user.id, post.id) : post;
	}

	@Patch('posts/:id')
	async update(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SavePostDto) {
		const post = await this.social.update(req.user.id, id, dto);
		return dto.when === 'now' ? this.sendNow(req.user.id, post.id) : post;
	}

	/** Starts at once; the page follows it. A video can take longer than a request may. */
	private async sendNow(userId: string, id: string) {
		const work = this.worker.publishOne(await this.social.post(userId, id), true).catch(() => undefined);
		await Promise.race([work, new Promise(done => setTimeout(done, 8000))]);
		return this.social.post(userId, id);
	}

	@Delete('posts/:id')
	remove(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
		return this.social.remove(req.user.id, id);
	}

	@Post('posts/:id/take')
	@HttpCode(200)
	take(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
		return this.social.take(req.user.id, id);
	}

	@Put('posts/:id/not-out')
	notOut(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body() dto: NotOutDto) {
		return this.social.notOut(req.user.id, id, dto.problem, dto.detail || null);
	}

	@Put('posts/:id/done')
	done(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DoneDto) {
		return this.social.done(req.user.id, id, dto.link ?? null);
	}

	@Put('posts/:id/seen')
	seen(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
		return this.social.seen(req.user.id, id);
	}

	@Get('posts/:id/reactions')
	reactions(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
		return this.social.reactions(req.user.id, id);
	}

	@Get('posts/:id/comments')
	postComments(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
		return this.social.postComments(req.user.id, id);
	}

	@Post('posts/:id/comments')
	commentOn(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body() dto: TextDto) {
		return this.social.commentOn(req.user.id, id, dto.text);
	}

	@Get('comments')
	inbox(@Req() req: any, @Query('all') all?: string, @Query('before') before?: string) {
		return this.social.inbox(req.user.id, all === '1', date(before));
	}

	@Post('comments/:id/reply')
	reply(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body() dto: TextDto) {
		return this.social.reply(req.user.id, id, dto.text);
	}

	@Put('comments/:id/like')
	like(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SwitchDto) {
		return this.social.like(req.user.id, id, dto.on);
	}

	@Put('comments/:id/hidden')
	hide(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SwitchDto) {
		return this.social.hide(req.user.id, id, dto.on);
	}

	@Put('comments/:id/dismissed')
	dismiss(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SwitchDto) {
		return this.social.dismiss(req.user.id, id, dto.on);
	}

	@Post('write/post')
	writePost(@Req() req: any, @Body() dto: WritePostDto, @Query('lang') lang = 'ar') {
		return this.social.writePost(req.user, dto.idea, lang);
	}

	@Post('write/posts')
	writePosts(@Req() req: any, @Body() dto: WritePostsDto, @Query('lang') lang = 'ar') {
		return this.social.writePosts(req.user, dto.idea, dto.count, lang);
	}

	@Post('write/reply/:id')
	writeReply(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
		return this.social.writeReply(req.user, id);
	}
}
