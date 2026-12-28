import { Body, Controller, Delete, Get, Header, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put, Query, Req, Res, UploadedFile, UseFilters, UseGuards, UseInterceptors, ArgumentsHost, Catch, ExceptionFilter } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { randomUUID } from 'crypto';
import { mkdirSync } from 'fs';
import { unlink } from 'fs/promises';
import { diskStorage } from 'multer';
import { tmpdir } from 'os';
import { extname, join } from 'path';
import { UserRole } from '../../entities/global.entity';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guard/jwt-auth.guard';
import { RolesGuard } from '../auth/guard/roles.guard';
import { BackupService } from './backup.service';
import { fail } from './cs.errors';
import { Actor, CsStore } from './cs.store';
import { GrowthService } from './growth.service';
import { IdeasService } from './ideas.service';
import { JobsService } from './jobs.service';
import { LaunchService } from './launch.service';
import { MediaService } from './media.service';
import { OwnService } from './own.service';
import { PipelineService } from './pipeline.service';
import { ElevenLabsProvider } from './providers/voice.provider';
import { ProviderError } from './providers/types';
import { PublishService } from './publish.service';
import { QuranService } from './quran.service';
import { ScriptsService } from './scripts.service';
import { SettingsService } from './settings.service';
import { SourcesService } from './sources.service';
import { StudioService } from './studio.service';
import { VideoService } from './video.service';
import { VoiceService } from './voice.service';

/** A failing outside service is a normal answer with a clear message, not a server crash. */
@Catch(ProviderError)
class ProviderErrorFilter implements ExceptionFilter {
	catch(error: ProviderError, host: ArgumentsHost) { host.switchToHttp().getResponse().status(502).json({ statusCode: 502, code: 'service_failed', service: error.service, message: error.message }); }
}
const upload = (mb: number) => FileInterceptor('file', {
	storage: diskStorage({ destination: (_r, _f, cb) => { const dir = join(tmpdir(), 'content-studio-uploads'); mkdirSync(dir, { recursive: true }); cb(null, dir); }, filename: (_r, _f, cb) => cb(null, randomUUID()) }),
	limits: { fileSize: mb * 1024 * 1024, files: 1 },
});
type Up = { path: string; originalname: string };
/** Multer reads names as latin1; Arabic names need turning back. The temporary file never stays behind. */
async function using<T>(file: Up | undefined, work: (f: Up) => Promise<T>): Promise<T> {
	if (!file) return fail('no_file', 'اختار ملف الأول.', 400);
	const name = Buffer.from(file.originalname, 'latin1').toString('utf8');
	try { return await work({ path: file.path, originalname: name.includes('\ufffd') ? file.originalname : name }); } finally { await unlink(file.path).catch(() => undefined); }
}
const id = () => Param('id', new ParseUUIDPipe());
const actor = (req: any): Actor => ({ id: String(req.user.id), name: req.user.name || req.user.email || 'الأدمن', role: req.user.role });
const send = (res: any, path: string, download?: string) => {
	res.setHeader('Cache-Control', 'private, no-cache');
	res.setHeader('X-Content-Type-Options', 'nosniff');
	if (download) res.setHeader('Content-Disposition', `attachment; filename="${download}"`);
	res.sendFile(path, { dotfiles: 'allow', cacheControl: false });
};
const png = (res: any, body: Buffer) => res.setHeader('Content-Type', 'image/png').setHeader('Cache-Control', 'private, no-store').end(body);

/** Super admin only: the guards sit on the whole class, so a new route is closed by default. */
@Controller('content-studio')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.SUPER_ADMIN)
@UseFilters(ProviderErrorFilter)
export class ContentStudioController {
	constructor(
		private readonly store: CsStore, private readonly studio: StudioService, private readonly ideas: IdeasService, private readonly sources: SourcesService, private readonly quran: QuranService, private readonly scripts: ScriptsService, private readonly settings: SettingsService,
		private readonly voice: VoiceService, private readonly voices: ElevenLabsProvider, private readonly media: MediaService, private readonly video: VideoService, private readonly publish: PublishService, private readonly jobs: JobsService, private readonly growth: GrowthService, private readonly launch: LaunchService, private readonly backup: BackupService, private readonly flow: PipelineService, private readonly own: OwnService,
	) {}

	/* Home */
	@Get('home') home() { return this.studio.home(); }
	@Get('jobs') jobList(@Query('idea') idea?: string) { return this.jobs.active(/^[0-9a-f-]{36}$/i.test(idea || '') ? idea : undefined); }
	@Post('jobs/:id/cancel') @HttpCode(200) cancelJob(@Req() r: any, @id() i: string) { return this.jobs.cancel(actor(r), i); }
	@Get('notifications') notifications() { return this.studio.notifications(); }
	@Get('audit') audit(@Query() q: any) { return this.studio.audit(q); }

	/* Ideas */
	@Get('ideas') listIdeas(@Query() q: any) { return this.ideas.list(q); }
	@Post('ideas') createIdea(@Req() r: any, @Body() b: any) { return this.ideas.create(actor(r), b); }
	@Post('ideas/bulk') bulk(@Req() r: any, @Body() b: any) { return this.ideas.bulk(actor(r), b); }
	@Post('ideas/suggest') @HttpCode(200) suggest(@Req() r: any) { return this.ideas.suggest(actor(r)); }
	@Get('ideas/today') today() { return this.ideas.today(); }
	@Get('ideas/similar') similar(@Query('title') t: string) { return this.ideas.similar(String(t || '').slice(0, 200)); }
	@Get('ideas/:id') oneIdea(@id() i: string) { return this.studio.idea(i); }
	@Patch('ideas/:id') updateIdea(@Req() r: any, @id() i: string, @Body() b: any) { return this.ideas.update(actor(r), i, b); }
	@Post('ideas/:id/move') @HttpCode(200) move(@Req() r: any, @id() i: string, @Body() b: any) { return this.ideas.move(actor(r), i, b); }
	@Post('ideas/:id/retry') @HttpCode(200) retry(@Req() r: any, @id() i: string) { return this.jobs.retry(actor(r), i); }
	@Post('ideas/:id/derive') derive(@Req() r: any, @id() i: string, @Body() b: any) { return this.growth.derive(actor(r), i, b); }

	/* The one-page flow: start or carry on, approve the text, and see what every agent did */
	@Post('ideas/:id/run') @HttpCode(200) run(@Req() r: any, @id() i: string) { return this.flow.run(actor(r), i); }
	@Post('ideas/:id/go') @HttpCode(200) go(@Req() r: any, @id() i: string, @Body() b: any) { return this.flow.approve(actor(r), i, b); }
	@Get('ideas/:id/log') log(@id() i: string) { return this.flow.log(i); }

	/* The owner's own text or finished video, without any AI */
	@Post('own/text') ownText(@Req() r: any, @Body() b: any) { return this.own.text(actor(r), b); }
	@Post('own/video') @UseInterceptors(upload(300)) ownVideo(@Req() r: any, @UploadedFile() f: any, @Body() b: any) { return using(f, x => this.own.video(actor(r), x, b)); }
	@Post('ideas/:id/own/video') @HttpCode(200) @UseInterceptors(upload(300)) replaceVideo(@Req() r: any, @id() i: string, @UploadedFile() f: any, @Body() b: any) { return using(f, x => this.own.replace(actor(r), i, x, b)); }

	/* Sources */
	@Get('quran/surahs') surahs() { return this.quran.list(); }
	@Get('quran/ayah') ayah(@Query() q: any) { return this.quran.ayah(Number(q.surah), Number(q.from), Number(q.to || q.from)); }
	@Get('sources') listSources(@Query() q: any) { return this.sources.list(q); }
	@Post('sources') createSource(@Req() r: any, @Body() b: any) { return this.sources.create(actor(r), b); }
	@Patch('sources/:id') updateSource(@Req() r: any, @id() i: string, @Body() b: any) { return this.sources.update(actor(r), i, b); }
	@Post('sources/:id/review') @HttpCode(200) reviewSource(@Req() r: any, @id() i: string, @Body() b: any) { return this.sources.review(actor(r), i, b); }
	@Delete('sources/:id') @HttpCode(204) removeSource(@Req() r: any, @id() i: string) { return this.sources.remove(actor(r), i); }
	@Post('ideas/:id/sources/:source') @HttpCode(200) link(@Req() r: any, @id() i: string, @Param('source', new ParseUUIDPipe()) s: string) { return this.sources.link(actor(r), i, s); }
	@Delete('ideas/:id/sources/:source') unlink(@Req() r: any, @id() i: string, @Param('source', new ParseUUIDPipe()) s: string) { return this.sources.unlink(actor(r), i, s); }

	/* Script */
	@Get('ideas/:id/script') script(@id() i: string) { return this.scripts.detail(i); }
	@Post('ideas/:id/script/generate') @HttpCode(200) generate(@Req() r: any, @id() i: string, @Body() b: any) { return this.scripts.generate(actor(r), i, b); }
	@Put('ideas/:id/script') editScript(@Req() r: any, @id() i: string, @Body() b: any) { return this.scripts.edit(actor(r), i, b); }
	@Post('ideas/:id/script/restore/:version') @HttpCode(200) restore(@Req() r: any, @id() i: string, @Param('version', new ParseUUIDPipe()) v: string) { return this.scripts.restore(actor(r), i, v); }
	@Post('ideas/:id/script/review') @HttpCode(200) aiReview(@Req() r: any, @id() i: string) { return this.scripts.aiReview(actor(r), i); }
	@Post('ideas/:id/script/approve') @HttpCode(200) approveScript(@Req() r: any, @id() i: string, @Body() b: any) { return this.scripts.approve(actor(r), i, b); }
	@Post('ideas/:id/script/unapprove') @HttpCode(200) unapproveScript(@Req() r: any, @id() i: string) { return this.scripts.unapprove(actor(r), i, 'script'); }

	/* Voice */
	@Get('voice/options') async voiceOptions() { const [voices, models, settings] = await Promise.all([this.voices.voices(), this.voices.models(), this.settings.get('voice')]); return { voices, models, settings }; }
	@Post('voice/sample') @HttpCode(200) async sample(@Body() b: any, @Res() res: any) { send(res, await this.voice.sample(b)); }
	@Get('pronunciations') dictionary() { return this.voice.dictionary(); }
	@Post('pronunciations') saveWord(@Req() r: any, @Body() b: any) { return this.voice.saveWord(actor(r), b); }
	@Delete('pronunciations/:id') @HttpCode(204) removeWord(@id() i: string) { return this.store.remove('cs_pronunciations', i); }
	@Post('ideas/:id/voice/estimate') @HttpCode(200) estimate(@id() i: string, @Body() b: any) { return this.voice.estimate(i, b); }
	@Post('ideas/:id/voice') speak(@Req() r: any, @id() i: string, @Body() b: any) { return this.voice.generate(actor(r), i, b); }
	@Post('ideas/:id/voice/none') @HttpCode(200) async silent(@Req() r: any, @id() i: string) { const v = await this.voice.silent(actor(r), i); await this.flow.next(i); return v; }
	@Post('ideas/:id/voice/upload') @UseInterceptors(upload(40)) async uploadVoice(@Req() r: any, @id() i: string, @UploadedFile() f: any, @Body('sceneId') scene?: string, @Body('ai') ai?: string) { const v = await using(f, x => this.voice.upload(actor(r), i, x, scene || undefined, ai === 'true')); await this.flow.next(i); return v; }
	@Post('ideas/:id/voice/:scene/redo') @HttpCode(200) redo(@Req() r: any, @id() i: string, @Param('scene') s: string) { return this.voice.redo(actor(r), i, s); }
	@Get('ideas/:id/voice/:scene') async sound(@id() i: string, @Param('scene') s: string, @Res() res: any) { send(res, await this.voice.sound(i, s)); }

	/* Media */
	@Get('media') listMedia(@Query() q: any) { return this.media.list(q); }
	@Get('media/search') searchMedia(@Query() q: any) { return this.media.search(q); }
	@Post('media/take') take(@Req() r: any, @Body() b: any) { return this.media.take(actor(r), b); }
	@Post('media/upload') @UseInterceptors(upload(300)) uploadMedia(@Req() r: any, @UploadedFile() f: any, @Body() b: any) { return using(f, x => this.media.upload(actor(r), x, b)); }
	@Patch('media/:id') updateMedia(@id() i: string, @Body() b: any) { return this.media.update(i, b); }
	@Delete('media/:id') @HttpCode(204) archiveMedia(@Req() r: any, @id() i: string) { return this.media.archive(actor(r), i); }
	@Get('media/:id/:part') async mediaFile(@id() i: string, @Param('part') part: string, @Res() res: any) { send(res, await this.media.file(i, part === 'thumb')); }

	/* Video */
	@Get('ideas/:id/video') videoDetail(@id() i: string) { return this.video.detail(i); }
	@Post('ideas/:id/video') openVideo(@Req() r: any, @id() i: string) { return this.video.open(actor(r), i); }
	@Patch('ideas/:id/video') editVideo(@Req() r: any, @id() i: string, @Body() b: any) { return this.video.edit(actor(r), i, b); }
	@Post('ideas/:id/video/render') @HttpCode(200) render(@Req() r: any, @id() i: string) { return this.video.start(actor(r), i, 'render'); }
	@Post('ideas/:id/video/preview') @HttpCode(200) preview(@Req() r: any, @id() i: string) { return this.video.start(actor(r), i, 'preview'); }
	@Post('ideas/:id/video/auto-media') @HttpCode(200) autoMedia(@Req() r: any, @id() i: string) { return this.video.start(actor(r), i, 'automedia'); }
	@Post('ideas/:id/video/approve') @HttpCode(200) approveVideo(@Req() r: any, @id() i: string, @Body() b: any) { return this.video.approve(actor(r), i, b); }
	@Post('ideas/:id/video/unapprove') @HttpCode(200) unapproveVideo(@Req() r: any, @id() i: string) { return this.scripts.unapprove(actor(r), i, 'video'); }
	@Get('ideas/:id/video/still/:scene') async still(@id() i: string, @Param('scene') s: string, @Res() res: any) { png(res, await this.video.still(i, s)); }
	@Get('ideas/:id/video/:kind') async videoFile(@id() i: string, @Param('kind') k: string, @Query('download') d: string, @Res() res: any) { const kind = k === 'preview' || k === 'cover' ? k : 'file'; const path = await this.video.file(i, kind); send(res, path, d ? `video-${i.slice(0, 8)}${extname(path)}` : undefined); }
	@Get('ideas/:id/slides') slides(@id() i: string) { return this.video.slides(i); }
	@Get('ideas/:id/slides/:index') async slide(@id() i: string, @Param('index') n: string, @Query('single') one: string, @Res() res: any) { png(res, await this.video.slide(i, Number(n) || 0, one === '1')); }

	/* Publishing */
	@Get('ideas/:id/publish') prepare(@id() i: string) { return this.publish.prepare(i); }
	@Post('ideas/:id/publish') @HttpCode(200) schedule(@Req() r: any, @id() i: string, @Body() b: any) { return this.publish.schedule(actor(r), i, b); }
	@Post('ideas/:id/queue') @HttpCode(200) enqueue(@Req() r: any, @id() i: string, @Body() b: any) { return this.publish.enqueue(actor(r), i, b); }
	@Get('queue') queue() { return this.publish.queue(); }
	@Post('queue/order') @HttpCode(200) order(@Req() r: any, @Body() b: any) { return this.publish.reorder(actor(r), b); }
	@Get('channels') async channels() { return (await this.publish.channels()); }
	@Patch('posts/:id') movePost(@Req() r: any, @id() i: string, @Body() b: any) { return this.publish.move(actor(r), i, b); }
	@Delete('posts/:id') cancelPost(@Req() r: any, @id() i: string) { return this.publish.cancel(actor(r), i); }
	@Post('posts/:id/published') @HttpCode(200) published(@Req() r: any, @id() i: string, @Body() b: any) { return this.publish.published(actor(r), i, b); }
	@Post('posts/:id/not-published') @HttpCode(200) notPublished(@Req() r: any, @id() i: string) { return this.publish.notPublished(actor(r), i); }
	@Post('posts/:id/metrics') metrics(@Req() r: any, @id() i: string, @Body() b: any) { return this.growth.addMetrics(actor(r), i, b); }

	/* Calendar */
	@Get('calendar') calendar(@Query() q: any) { return this.studio.calendar(q); }
	@Post('occasions') addOccasion(@Req() r: any, @Body() b: any) { return this.studio.addOccasion(actor(r), b); }
	@Delete('occasions/:id') @HttpCode(204) removeOccasion(@id() i: string) { return this.store.remove('cs_occasions', i); }

	/* Results, series, openings, questions */
	@Get('performance') performance() { return this.growth.performance(); }
	@Post('performance/sync') @HttpCode(200) async sync() { return { saved: await this.growth.sync() }; }
	@Get('performance/csv') @Header('Content-Type', 'text/csv; charset=utf-8') csv() { return this.growth.csvTemplate(); }
	@Post('performance/csv') @HttpCode(200) importCsv(@Req() r: any, @Body() b: any) { return this.growth.importCsv(actor(r), b); }
	@Get('reports') reports() { return this.growth.reports(); }
	@Post('reports') makeReport(@Req() r: any) { return this.growth.report(actor(r)); }
	@Get('series') series() { return this.growth.series(); }
	@Post('series') createSeries(@Req() r: any, @Body() b: any) { return this.growth.saveSeries(actor(r), b); }
	@Post('series/ramadan') ramadan(@Req() r: any) { return this.growth.ramadan(actor(r)); }
	@Get('series/:id') oneSeries(@id() i: string) { return this.growth.oneSeries(i); }
	@Put('series/:id') updateSeries(@Req() r: any, @id() i: string, @Body() b: any) { return this.growth.saveSeries(actor(r), b, i); }
	@Delete('series/:id') @HttpCode(204) archiveSeries(@Req() r: any, @id() i: string) { return this.growth.archiveSeries(actor(r), i); }
	@Post('series/:id/episode') @HttpCode(200) episode(@Req() r: any, @id() i: string, @Body() b: any) { return this.growth.setEpisode(actor(r), i, b); }
	@Post('series/:id/fill') @HttpCode(200) fill(@Req() r: any, @id() i: string) { return this.growth.fillSeries(actor(r), i); }
	@Get('hooks') hooks() { return this.growth.hooks(); }
	@Post('hooks') addHook(@Body() b: any) { return this.growth.addHook(b); }
	@Delete('hooks/:id') @HttpCode(204) removeHook(@id() i: string) { return this.growth.removeHook(i); }
	@Get('questions') questions() { return this.growth.questions(); }
	@Post('questions') addQuestion(@Req() r: any, @Body() b: any) { return this.growth.addQuestion(actor(r), b); }
	@Patch('questions/:id') setQuestion(@Req() r: any, @id() i: string, @Body() b: any) { return this.growth.setQuestion(actor(r), i, b); }
	@Post('questions/:id/idea') questionToIdea(@Req() r: any, @id() i: string) { return this.growth.questionToIdea(actor(r), i); }

	/* Oil brand */
	@Get('suppliers') suppliers() { return this.launch.suppliers(); }
	@Post('suppliers') createSupplier(@Req() r: any, @Body() b: any) { return this.launch.saveSupplier(actor(r), b); }
	@Put('suppliers/:id') updateSupplier(@Req() r: any, @id() i: string, @Body() b: any) { return this.launch.saveSupplier(actor(r), b, i); }
	@Delete('suppliers/:id') @HttpCode(204) archiveSupplier(@Req() r: any, @id() i: string) { return this.launch.archiveSupplier(actor(r), i); }
	@Post('samples') createSample(@Req() r: any, @Body() b: any) { return this.launch.saveSample(actor(r), b); }
	@Put('samples/:id') updateSample(@Req() r: any, @id() i: string, @Body() b: any) { return this.launch.saveSample(actor(r), b, i); }
	@Delete('samples/:id') @HttpCode(204) removeSample(@Req() r: any, @id() i: string) { return this.launch.removeSample(actor(r), i); }
	@Post('samples/:id/files') @UseInterceptors(upload(20)) addSampleFile(@Req() r: any, @id() i: string, @UploadedFile() f: any) { return using(f, x => this.launch.addSampleFile(actor(r), i, x)); }
	@Get('samples/:id/files/:file') async sampleFile(@id() i: string, @Param('file') f: string, @Res() res: any) { send(res, await this.launch.sampleFile(i, f)); }
	@Get('launch-tasks') tasks() { return this.launch.tasks(); }
	@Post('launch-tasks') createTask(@Req() r: any, @Body() b: any) { return this.launch.saveTask(actor(r), b); }
	@Patch('launch-tasks/:id') updateTask(@Req() r: any, @id() i: string, @Body() b: any) { return this.launch.saveTask(actor(r), b, i); }
	@Delete('launch-tasks/:id') @HttpCode(204) removeTask(@Req() r: any, @id() i: string) { return this.launch.removeTask(actor(r), i); }
	@Get('waitlist') waitlist() { return this.launch.waitlist(); }
	@Get('waitlist/csv') @Header('Content-Type', 'text/csv; charset=utf-8') waitlistCsv(@Req() r: any) { return this.launch.waitlistCsv(actor(r)); }
	@Delete('waitlist/:id') @HttpCode(204) removePerson(@Req() r: any, @id() i: string) { return this.launch.removePerson(actor(r), i); }

	/* Settings and backup */
	@Get('settings') async allSettings() { return { settings: await this.settings.all(), prompts: await this.settings.prompts(), services: this.studio.health(), spending: await this.settings.spending(), costs: await this.studio.costs(), backups: await this.backup.saved() }; }
	@Put('settings/:key') saveSettings(@Req() r: any, @Param('key') k: string, @Body() b: any) { return this.settings.save(actor(r), k, b); }
	@Put('prompts/:key') savePrompt(@Req() r: any, @Param('key') k: string, @Body() b: any) { return this.settings.savePrompt(actor(r), k, b); }
	@Get('keys') keys() { return this.studio.keys(); }
	@Put('keys/:name') saveKey(@Req() r: any, @Param('name') n: string, @Body() b: any) { return this.studio.saveKey(actor(r), n, b); }
	@Delete('keys/:name') @HttpCode(200) removeKey(@Req() r: any, @Param('name') n: string) { return this.studio.removeKey(actor(r), n); }
	@Post('services/:name/test') @HttpCode(200) test(@Req() r: any, @Param('name') n: string) { return this.studio.test(actor(r), n); }
	@Post('emergency') @HttpCode(200) emergency(@Req() r: any, @Body() b: any) { return this.studio.setEmergency(actor(r), b); }
	@Get('export/json') async exportJson(@Req() r: any, @Res() res: any) { await this.store.audit(actor(r), 'backup.json'); res.setHeader('Content-Type', 'application/json; charset=utf-8'); this.backup.stream().on('error', () => res.destroy()).pipe(res); }
	@Get('export/ideas') @Header('Content-Type', 'text/csv; charset=utf-8') exportIdeas() { return this.backup.ideasCsv(); }
	@Get('export/zip') async exportZip(@Req() r: any, @Res() res: any) { res.setHeader('Content-Type', 'application/zip'); await this.backup.zip(actor(r), res); }
}

/** The only open part: the olive oil waiting list. It can add or remove one person and nothing else. */
@Controller('public/olive-waitlist')
export class OliveWaitlistController {
	constructor(private readonly launch: LaunchService) {}
	@Get() info() { return this.launch.publicInfo(); }
	@Post('visit') @HttpCode(200) visit(@Req() r: any, @Body() b: any) { return this.launch.visit(r.ip, b); }
	@Post('join') @HttpCode(200) join(@Req() r: any, @Body() b: any) { return this.launch.join(r.ip, b); }
	@Post('leave') @HttpCode(200) leave(@Req() r: any, @Body() b: any) { return this.launch.leave(r.ip, b); }
	@Post('forget') @HttpCode(200) forget(@Req() r: any, @Body() b: any) { return this.launch.forget(r.ip, b); }
}
