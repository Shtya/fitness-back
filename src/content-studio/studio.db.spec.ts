import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { createServer, Server } from 'http';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { DataSource } from 'typeorm';
import { JwtAuthGuard } from '../auth/guard/jwt-auth.guard';
import { TABLES } from './cs.schema';
import { ContentStudioModule } from './content-studio.module';
import { cairoDay, cairoLocal } from './cs.dates';
import { FilesService } from './files.service';
import { GrowthService } from './growth.service';
import { JobsService } from './jobs.service';
import { ffmpeg, tone } from './providers/ffmpeg';
import { MetaProvider } from './providers/meta.provider';
import { LocalRenderProvider } from './providers/render.provider';
import { PublishService } from './publish.service';
import { SettingsService } from './settings.service';
import { TelegramService } from './telegram.service';
const request = require('supertest');

/** Needs a throwaway Postgres: CONTENT_STUDIO_TEST_DB=postgres://user:pass@127.0.0.1:port/name_test */
const url = process.env.CONTENT_STUDIO_TEST_DB || '';
const safe = /@(127\.0\.0\.1|localhost):\d+\/\w*test\w*$/.test(url);
(safe ? describe : describe.skip)('Content studio on a real database', () => {
	jest.setTimeout(60_000);
	let settings: SettingsService, app: INestApplication, db: DataSource, jobs: JobsService, publish: PublishService, http: any;
	const env: Record<string, string> = {};
	const storage = mkdtempSync(join(tmpdir(), 'cs-spec-'));
	const calls: { path: string; body: any; headers: any }[] = [];
	let mock: Server, base = '', graph: any = null, buffer: any = {}, telegram: any[] = [];
	const get = (p: string, role = 'super_admin') => request(http).get(`/content-studio/${p}`).set('x-role', role);
	const post = (p: string, b: any = {}, role = 'super_admin') => request(http).post(`/content-studio/${p}`).set('x-role', role).send(b);
	const patch = (p: string, b: any = {}) => request(http).patch(`/content-studio/${p}`).set('x-role', 'super_admin').send(b);
	const put = (p: string, b: any = {}) => request(http).put(`/content-studio/${p}`).set('x-role', 'super_admin').send(b);
	const q = (sql: string, p: any[] = []) => db.query(sql, p);
	const later = (min = 60) => cairoLocal(new Date(Date.now() + min * 60_000));
	const checklist = { source: true, pronunciation: true, caption: true, aiLabel: true };
	const stage = async (id: string) => (await get(`ideas/${id}`)).body.idea.stage;

	let gemini: (b: any) => any = () => ({});

	beforeAll(async () => {
		process.env.JWT_SECRET ||= 'studio-spec-secret';
		const speech = (await tone(1.5, 220)).toString('base64');
		mock = createServer((req, res) => {
			const parts: Buffer[] = [];
			req.on('data', c => parts.push(c)).on('end', () => {
				const raw = Buffer.concat(parts);
				let body: any = null; try { body = JSON.parse(raw.toString()); } catch { body = { bytes: raw.length }; }
				calls.push({ path: req.url!, body, headers: req.headers });
				const json = (v: any, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(v)); };
				if (req.url!.includes('/with-timestamps')) { const ch = [...body.text]; return json({ audio_base64: speech, alignment: { characters: ch, character_start_times_seconds: ch.map((_: any, i: number) => (i * 1.5) / ch.length), character_end_times_seconds: ch.map((_: any, i: number) => ((i + 1) * 1.5) / ch.length) } }); }
				if (req.url!.startsWith('/w/api.php')) { const u = new URL(req.url!, 'http://x'); return json(u.searchParams.get('list') ? { query: { search: [{ pageid: 7 }] } } : { query: { pages: [{ title: 'زيت الزيتون', extract: 'زيت يستخرج من ثمار الزيتون. '.repeat(20) }] } }); }
				if (req.url === '/v1beta/interactions') return json({ steps: [{ type: 'model_output', content: [gemini(body)] }] });
				if (req.url === '/upload') return json({ id: 'asset1' });
				if (/^\/(v27\.0|video-upload|ig-api-upload)\//.test(req.url!)) return graph(req.method!, req.url!, body, json, res);
				if (req.url === '/buffer') return buffer.reply(body, json, res);
				if (req.url!.includes('/getUpdates')) return json({ ok: true, result: telegram.splice(0) });
				if (req.url!.includes('/sendMessage')) return json({ ok: true, result: {} });
				json({}, 404);
			});
		});
		await new Promise<void>(r => mock.listen(0, '127.0.0.1', r));
		base = `http://127.0.0.1:${(mock.address() as any).port}`;
		class FakeJwt implements CanActivate { canActivate(c: ExecutionContext) { const r = c.switchToHttp().getRequest(); const role = r.headers['x-role']; if (!role) throw new UnauthorizedException(); r.user = { id: 'u1', name: 'أحمد', role }; return true; } }
		const mod = await Test.createTestingModule({ imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), TypeOrmModule.forRoot({ type: 'postgres', url, entities: [], synchronize: false }), ContentStudioModule] })
			.overrideGuard(JwtAuthGuard).useClass(FakeJwt)
			.overrideProvider(LocalRenderProvider).useValue({ health: () => ({ name: 'render', label: '', live: true }), test: async () => ({ ok: true, message: '' }), still: async () => Buffer.from('x'), slide: async () => Buffer.from('x'), render: async (i: any) => { await i.onProgress(50, 'x'); writeFileSync(i.out, `video ${Date.now()} ${i.width}`); writeFileSync(i.cover, 'c'); return { durationMs: 30000 }; } })
			.compile();
		db = mod.get(DataSource); settings = mod.get(SettingsService);
		await q(`DROP TABLE IF EXISTS ${TABLES.join(', ')} CASCADE`);
		jest.spyOn(mod.get(SettingsService), 'env').mockImplementation(((k: string) => settings.savedKey(k) || env[k] || '') as any);
		Object.assign(env, { CONTENT_STUDIO_STORAGE_DIR: storage, CONTENT_STUDIO_WORKER: 'false' });
		app = mod.createNestApplication();
		app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
		await app.init();
		http = app.getHttpServer(); jobs = mod.get(JobsService); publish = mod.get(PublishService);
		// Only the tests decide when the queue runs.
		jest.spyOn(jobs, 'enabled').mockReturnValue(false);
	});
	afterAll(async () => { await app?.close(); mock?.close(); rmSync(storage, { recursive: true, force: true }); });

	/** Takes a new idea up to an approved text. */
	async function scripted(title: string) {
		const idea = (await post('ideas', { title })).body.idea;
		const s = (await post('sources', { kind: 'link', title: `مرجع ${title}`, body: 'معلومة منقولة من المرجع', url: 'https://example.com/a', ideaId: idea.id })).body;
		await post(`sources/${s.id}/review`, { reviewed: true }).expect(200);
		const script = (await post(`ideas/${idea.id}/script/generate`, { action: 'write' }).expect(200)).body;
		const ack = script.issues.map((i: any) => i.code);
		await post(`ideas/${idea.id}/script/approve`, { versionId: script.version.id, acknowledge: ack }).expect(200);
		return { id: idea.id as string, source: s, script };
	}
	async function filmed(title: string) {
		const s = await scripted(title);
		await post(`ideas/${s.id}/voice/none`).expect(200);
		await post(`ideas/${s.id}/video`).expect(201);
		await post(`ideas/${s.id}/video/render`).expect(200);
		await jobs.drain();
		return s;
	}
	async function approved(title: string) {
		const s = await filmed(title);
		const v = (await get(`ideas/${s.id}/video`)).body.video;
		await post(`ideas/${s.id}/video/approve`, { videoId: v.id }).expect(200);
		return { ...s, videoId: v.id as string };
	}

	it('starts with the ten ideas, none of them with a reviewed source', async () => {
		const ideas = (await get('ideas')).body;
		expect(ideas).toHaveLength(10);
		expect(ideas.every((i: any) => i.stage === 'needs_source' && i.reviewed_count === 0)).toBe(true);
	});

	it('refuses everyone who is not the super admin on every route', async () => {
		const routes = (app.getHttpAdapter().getInstance()._router.stack as any[]).filter(l => l.route?.path.startsWith('/content-studio')).map(l => [Object.keys(l.route.methods)[0], l.route.path.replace(/:\w+/g, '00000000-0000-4000-8000-000000000000')]);
		expect(routes.length).toBeGreaterThan(90);
		for (const [m, p] of routes) {
			await request(http)[m](p).expect(401);
			for (const role of ['admin', 'coach', 'client']) await request(http)[m](p).set('x-role', role).expect(403);
		}
	});

	it('will not approve a script without a reviewed source', async () => {
		const idea = (await post('ideas', { title: 'فكرة من غير مصدر متراجع' })).body.idea;
		await post(`ideas/${idea.id}/script/generate`, {}).expect(422);
		const saved = (await put(`ideas/${idea.id}/script`, { hooks: ['بداية'], scenes: [{ role: 'body', say: 'كلام', show: 'كلام' }], captions: { tiktok: '', facebook: '', instagram: '' } }).expect(200)).body;
		const no = await post(`ideas/${idea.id}/script/approve`, { versionId: saved.version.id, acknowledge: ['no_source'] }).expect(422);
		expect(no.body.code).toBe('needs_source');
		const s = (await post('sources', { kind: 'hadith', title: 'حديث ناقص', body: 'نص', ideaId: idea.id })).body;
		await post(`sources/${s.id}/review`, { reviewed: true }).expect(422);
		await post(`ideas/${idea.id}/script/approve`, { versionId: saved.version.id }).expect(422);
		expect(await stage(idea.id)).toBe('needs_source');
	});

	it('takes the verse from the mushaf, never from the request, and keeps it locked', async () => {
		const s = (await post('sources', { kind: 'ayah', surah: 112, ayahFrom: 1, body: 'نص مزور' })).body;
		expect(s.body).not.toContain('مزور');
		await patch(`sources/${s.id}`, { body: 'x' }).expect(422);
	});

	it('an edit after approval cancels it; so does a changed source', async () => {
		const s = await scripted('تعديل بعد الموافقة');
		expect(await stage(s.id)).toBe('script_approved');
		const c = s.script.content;
		await put(`ideas/${s.id}/script`, { ...c, captions: { ...c.captions, tiktok: 'وصف متغير' } }).expect(200);
		expect(await stage(s.id)).toBe('script_review');
		const now = (await get(`ideas/${s.id}/script`)).body;
		expect(now.versions).toHaveLength(2);
		await post(`ideas/${s.id}/script/approve`, { versionId: s.script.version.id }).expect(409);
		await post(`ideas/${s.id}/script/approve`, { versionId: now.version.id, acknowledge: now.issues.map((i: any) => i.code) }).expect(200);
		await patch(`sources/${s.source.id}`, { body: 'معلومة اتغيرت' }).expect(200);
		expect(await stage(s.id)).toBe('needs_source');
		expect(await q(`SELECT 1 FROM cs_approvals WHERE idea_id = $1 AND status = 'active'`, [s.id])).toHaveLength(0);
	});

	it('dragging a card never stands in for an approval', async () => {
		const s = await filmed('سحب الكارت');
		expect(await stage(s.id)).toBe('video_review');
		for (const to of ['approved', 'scheduled', 'published']) await post(`ideas/${s.id}/move`, { to }).expect(409);
	});

	it('needs both approvals before any kind of publishing', async () => {
		const s = await filmed('نشر من غير موافقة');
		const body = { posts: [{ platform: 'tiktok', scheduledAt: later() }], checklist };
		expect((await post(`ideas/${s.id}/publish`, body).expect(409)).body.code).toBe('video_not_approved');
		// Even a row forced into the database is stopped at send time.
		const v = (await get(`ideas/${s.id}/video`)).body.video;
		const [p] = await q(`INSERT INTO cs_posts (idea_id, video_id, platform, caption, scheduled_at) VALUES ($1, $2, 'tiktok', 'x', now()) RETURNING id`, [s.id, v.id]);
		await publish.due(); await jobs.drain();
		expect((await q('SELECT status FROM cs_posts WHERE id = $1', [p.id]))[0].status).toBe('failed');
		await post(`posts/${p.id}/published`, {}).expect(409);
		expect(await stage(s.id)).toBe('failed');
	});

	it('runs the whole path in demo mode and publishes nothing outside', async () => {
		calls.length = 0;
		const s = await approved('المسار الكامل');
		await post(`ideas/${s.id}/publish`, { posts: [{ platform: 'tiktok', scheduledAt: later() }], checklist: { ...checklist, source: false } }).expect(400);
		await post(`ideas/${s.id}/publish`, { posts: ['tiktok', 'facebook', 'instagram'].map((platform, i) => ({ platform, scheduledAt: later(60 + i) })), checklist }).expect(200);
		expect(await stage(s.id)).toBe('scheduled');
		await q(`UPDATE cs_posts SET scheduled_at = now() - interval '1 minute' WHERE idea_id = $1`, [s.id]);
		await publish.due(); await publish.due(); await jobs.drain();
		expect(await stage(s.id)).toBe('published');
		expect((await q('SELECT demo FROM cs_posts WHERE idea_id = $1', [s.id])).every((r: any) => r.demo)).toBe(true);
		expect(calls).toHaveLength(0);
		await put(`ideas/${s.id}/script`, s.script.content).expect(200); // nothing changed
		await put(`ideas/${s.id}/script`, { ...s.script.content, hashtags: ['جديد'] }).expect(409);
	});

	it('changing a clip after the video was approved cancels the approval', async () => {
		const s = await approved('تبديل لقطة');
		await patch(`ideas/${s.id}/video`, { variant: 2 }).expect(200);
		expect(await stage(s.id)).toBe('video');
		await post(`ideas/${s.id}/publish`, { posts: [{ platform: 'tiktok', scheduledAt: later() }], checklist }).expect(409);
	});

	it('the stop button really stops writing, voice, video and publishing', async () => {
		const s = await approved('زرار الطوارئ');
		await post(`ideas/${s.id}/publish`, { posts: [{ platform: 'tiktok', scheduledAt: later() }], checklist }).expect(200);
		await q(`UPDATE cs_posts SET scheduled_at = now() WHERE idea_id = $1`, [s.id]);
		await post('emergency', { on: true }).expect(200);
		await post(`ideas/${s.id}/script/generate`, { action: 'shorter' }).expect(423);
		await post(`ideas/${s.id}/voice`, { voiceId: 'demo-calm' }).expect(423);
		await post(`ideas/${s.id}/video/preview`).expect(423);
		await post('ideas/suggest').expect(423);
		await publish.due(); await jobs.drain();
		expect((await q('SELECT status FROM cs_posts WHERE idea_id = $1', [s.id]))[0].status).toBe('planned');
		await post('emergency', { on: false }).expect(200);
	});

	it('real voice: buys each sentence once, respects the cap, and never sends a verse', async () => {
		Object.assign(env, { ELEVENLABS_API_KEY: 'secret-key-123', ELEVENLABS_BASE_URL: base });
		calls.length = 0;
		const idea = (await post('ideas', { title: 'صوت حقيقي بآية' })).body.idea;
		const a = (await post('sources', { kind: 'ayah', surah: 95, ayahFrom: 1, ideaId: idea.id })).body;
		await post(`sources/${a.id}/review`, { reviewed: true }).expect(200);
		const sc = (await post(`ideas/${idea.id}/script/generate`, {}).expect(200)).body;
		await post(`ideas/${idea.id}/script/approve`, { versionId: sc.version.id, acknowledge: sc.issues.map((i: any) => i.code) }).expect(200);
		await put('settings/spend', { dailyUsd: 0.0001 }).expect(200);
		await post(`ideas/${idea.id}/voice`, { voiceId: 'v1' }).expect(201); await jobs.drain();
		expect(calls).toHaveLength(0);
		expect((await get(`ideas/${idea.id}`)).body.idea.failure.reason).toContain('حد النهارده');
		await put('settings/spend', { dailyUsd: 2 }).expect(200);
		await post(`ideas/${idea.id}/retry`).expect(200); await jobs.drain();
		const spoken = sc.content.scenes.filter((x: any) => x.role !== 'ayah').length;
		expect(calls).toHaveLength(spoken);
		expect(calls.every(c => !c.body.text.includes('وَٱلتِّينِ'))).toBe(true);
		const est = (await post(`ideas/${idea.id}/voice/estimate`, { voiceId: 'v1' })).body;
		expect(est.freshChars).toBe(0);
		await post(`ideas/${idea.id}/voice`, { voiceId: 'v1' }).expect(201); await jobs.drain();
		expect(calls).toHaveLength(spoken);
		await post(`ideas/${idea.id}/voice/${sc.content.scenes[0].id}/redo`).expect(200); await jobs.drain();
		expect(calls).toHaveLength(spoken + 1);
		expect(Number((await q(`SELECT SUM(usd) AS s FROM cs_costs WHERE service = 'elevenlabs' AND NOT demo AND state = 'final'`))[0].s)).toBeGreaterThan(0);
		expect(JSON.stringify([(await get('settings')).body, (await get('audit')).body, (await get('jobs')).body])).not.toContain('secret-key-123');
		delete env.ELEVENLABS_API_KEY;
	});

	describe('One page: from an idea to a video', () => {
		const answer = (b: any) => {
			if (b.response_format.type === 'audio') return { type: 'audio', data: reading.toString('base64') };
			const keys = Object.keys(b.response_format.schema.properties), t = b.input[0].content[0].text;
			const long = 'الزيت ده بيتعصر من حبة الزيتون نفسها وبيتحفظ بعيد عن النور والحرارة عشان طعمه يفضل زي ما هو فترة أطول';
			const v = keys.includes('wiki') ? { wiki: ['زيت الزيتون'], science: '', ayat: [{ surah: 95, from: 1, to: 1 }, { surah: 300, from: 1, to: 1 }], hadith: '' } : keys.includes('keep') ? { keep: ['w7', 'made-up'] } : keys.includes('notes') ? { notes: [] }
				: { enough: true, missing: '', hooks: ['زيتك بيخسر طعمه فين', 'ب', 'ج'], scenes: [{ role: 'hook', say: 'x', show: 'x', sourceId: '', query: 'olive oil' }, ...[1, 2, 3].map(n => ({ role: 'body', say: `${long} ${n}`, show: 'النور عدو الزيت', sourceId: '', query: 'olive tree' })), { role: 'application', say: 'حط الإزازة النهارده في دولاب ضلمة', show: 'دولاب ضلمة', sourceId: '', query: 'kitchen' }], captions: { tiktok: 'أ', facebook: 'ب', instagram: 'ج' }, hashtags: ['زيت'] };
			prompts.push(t);
			return { type: 'text', text: JSON.stringify(v) };
		};
		let reading: Buffer, prompts: string[] = [];
		beforeAll(async () => { reading = await tone(40, 220); gemini = answer; Object.assign(env, { GEMINI_API_KEY: 'gem-secret', GEMINI_BASE_URL: base, WIKIPEDIA_BASE_URL: base }); });
		beforeEach(() => { calls.length = 0; prompts = []; });
		afterAll(() => { delete env.GEMINI_API_KEY; });
		const start = async (title: string) => { const { idea } = (await post('ideas', { title })).body; await post(`ideas/${idea.id}/run`).expect(200); await jobs.drain(); return idea.id as string; };
		const screen = async (id: string) => { const [d, s] = [(await get(`ideas/${id}`)).body, (await get(`ideas/${id}/script`)).body]; return { d, s, ok: { versionId: s.version?.id, sourceIds: d.sources.map((x: any) => x.id), acknowledge: s.issues.map((i: any) => i.code) } }; };

		it('researches and writes, then waits: nothing is approved and no voice is made', async () => {
			const id = await start('إزاي أحفظ الزيت في البيت');
			const { d, s } = await screen(id);
			expect(d.idea).toMatchObject({ stage: 'script_review', auto: true });
			expect(d.sources).toHaveLength(1); expect(d.sources[0]).toMatchObject({ status: 'pending', title: 'ويكيبيديا: زيت الزيتون' });
			expect(s.approved).toBe(false); expect(s.version.demo).toBe(false);
			expect(calls.some(c => c.body?.response_format?.type === 'audio')).toBe(false);
			await post(`ideas/${id}/run`).expect(200); await jobs.drain();
			expect(await stage(id)).toBe('script_review');
			const log = (await get(`ideas/${id}/log`)).body;
			expect(log.map((l: any) => l.agent)).toEqual(expect.arrayContaining(['research', 'script'])); expect(JSON.stringify(log)).not.toContain('gem-secret');
		});

		it('one approval of the sources and text runs voice, clips and render, then waits for the video', async () => {
			const id = await start('ليه الزيت بيتغير لونه');
			const a = await screen(id);
			await post(`ideas/${id}/go`, { ...a.ok, sourceIds: [] }).expect(409);
			await post(`ideas/${id}/go`, { ...a.ok, versionId: '00000000-0000-4000-8000-000000000000' }).expect(409);
			expect((await screen(id)).d.sources[0].status).toBe('pending');
			await post(`ideas/${id}/go`, a.ok).expect(200); await jobs.drain();
			const { d } = await screen(id);
			expect(d.idea.failure).toBeNull(); expect(d.idea.stage).toBe('video_review');
			// The free voice is asked once for the whole text, not once per sentence.
			const spoken = calls.filter(c => c.body?.response_format?.type === 'audio');
			expect(spoken).toHaveLength(1); expect(spoken[0].body.generation_config.speech_config).toEqual([{ voice: 'Charon' }]);
			expect(d.audio.segments.every((x: any) => x.file && x.durationMs > 0)).toBe(true);
			expect(d.videoApproved).toBe(false); expect(await q('SELECT 1 FROM cs_posts WHERE idea_id = $1', [id])).toHaveLength(0);
			const v = (await get(`ideas/${id}/video`)).body;
			expect(v.scenes.every((x: any) => x.media)).toBe(true);
			expect((await get(`ideas/${id}/log`)).body.map((l: any) => `${l.agent}:${l.way}`)).toEqual(expect.arrayContaining(['voice:sent', 'voice:got', 'video:sent', 'video:got']));
			await post(`ideas/${id}/publish`, { posts: [{ platform: 'tiktok', scheduledAt: later() }], checklist }).expect(409);
		});

		it('with "my own voice" it stops for the file, and goes on once it is uploaded', async () => {
			await put('settings/flow', { voice: 'mine' }).expect(200);
			const id = await start('الفرق بين البكر والعادي');
			await post(`ideas/${id}/go`, (await screen(id)).ok).expect(200); await jobs.drain();
			expect(await stage(id)).toBe('script_approved');
			await request(http).post(`/content-studio/ideas/${id}/voice/upload`).set('x-role', 'super_admin').attach('file', reading, 'eleven.mp3').expect(201); await jobs.drain();
			expect(await stage(id)).toBe('video_review');
			await put('settings/flow', { voice: 'ai' }).expect(200);
		});

		it('says why it stopped, and carries on from there', async () => {
			gemini = b => { const r = answer(b); return r.type === 'text' && r.text.includes('"keep"') ? { type: 'text', text: '{"keep":[]}' } : r; };
			const id = await start('حاجة مالهاش مرجع');
			expect((await screen(id)).d.idea.failure.reason).toContain('مالقيناش مرجع');
			gemini = answer;
			await post(`ideas/${id}/run`).expect(200); await jobs.drain();
			expect(await stage(id)).toBe('script_review');
			await post('emergency', { on: true }).expect(200);
			await post(`ideas/${id}/go`, (await screen(id)).ok).expect(423);
			expect((await screen(id)).s.approved).toBe(false);
			await post('emergency', { on: false }).expect(200);
		});
	});

	describe('Buffer', () => {
		let creates = 0, posts: any[] = [];
		const channels = ['tiktok', 'facebook', 'instagram'].map(s => ({ id: `c-${s}`, name: s, service: s, type: 'x' }));
		const api = (create: (b: any, json: any, res: any) => void) => (b: any, json: any, res: any) => {
			if (b.query.includes('account')) return json({ data: { account: { organizations: [{ id: 'o1', name: 'o' }] } } });
			if (b.query.includes('channels(')) return json({ data: { channels } });
			if (b.query.includes('posts(')) return json({ data: { posts: { edges: posts.map(node => ({ node })) } } });
			if (b.query.includes('deletePost')) return json({ data: { deletePost: { id: b.variables.id } } });
			if (b.query.includes('post(')) return json({ data: { post: { id: b.variables.id, status: 'sent', externalLink: 'https://tiktok.com/x', error: null, metrics: [{ type: 'views', value: 900 }] } } });
			creates++; create(b, json, res);
		};
		beforeAll(() => Object.assign(env, { BUFFER_API_KEY: 'buf-secret', BUFFER_BASE_URL: `${base}/buffer`, BUFFER_UPLOAD_URL: `${base}/upload` }));
		beforeEach(() => { creates = 0; posts = []; calls.length = 0; });
		afterAll(() => { delete env.BUFFER_API_KEY; });
		/** The writer has no key here, so its text is marked demo. This makes it a real one. */
		const real = async (title: string) => { const s = await approved(title); await q('UPDATE cs_script_versions SET demo = false WHERE idea_id = $1', [s.id]); await q('UPDATE cs_videos SET demo = false WHERE idea_id = $1', [s.id]); return s; };
		const schedule = (id: string) => post(`ideas/${id}/publish`, { posts: [{ platform: 'tiktok', scheduledAt: later(5) }], checklist });
		const row = async (id: string) => (await q('SELECT * FROM cs_posts WHERE idea_id = $1', [id]))[0];

		it('refuses to really publish a video with a demo part', async () => { const s = await approved('جزء تجريبي'); expect((await schedule(s.id).expect(422)).body.code).toBe('demo_video'); });
		it('sends once and records the link', async () => {
			buffer.reply = api((_b, json) => json({ data: { createPost: { __typename: 'PostActionSuccess', post: { id: 'r1' } } } }));
			const s = await real('نشر حقيقي مرة واحدة');
			await schedule(s.id).expect(200);
			await Promise.all([publish.due(), publish.due()]); await jobs.drain(); await publish.due(); await jobs.drain();
			expect(creates).toBe(1);
			const sent = calls.find(c => c.body?.query?.includes('createPost'))!.body.variables.input;
			expect(sent).toMatchObject({ channelId: 'c-tiktok', mode: 'customScheduled', assets: [{ video: { id: 'asset1' } }], metadata: { tiktok: { isAiGenerated: false } } });
			expect(sent.text).toContain('المصدر:');
			await publish.sync();
			expect(await row(s.id)).toMatchObject({ status: 'published', url: 'https://tiktok.com/x' });
			expect(await app.get(GrowthService).sync()).toBeGreaterThan(0);
		});
		it('after a cut connection it looks first, and never sends twice', async () => {
			buffer.reply = api((_b, _json, res) => res.destroy());
			const s = await real('اتصال اتقطع');
			await schedule(s.id).expect(200); await publish.due(); await jobs.drain(); await publish.due(); await jobs.drain();
			expect(creates).toBe(1);
			expect((await row(s.id)).status).toBe('unknown');
			await schedule(s.id).expect(409);
			const t = await real('اتصال اتقطع بس وصل');
			buffer.reply = api((b, _json, res) => { posts = [{ id: 'r9', text: b.variables.input.text, createdAt: new Date().toISOString() }]; res.destroy(); });
			await schedule(t.id).expect(200); await publish.due(); await jobs.drain();
			expect(await row(t.id)).toMatchObject({ status: 'remote', remote_id: 'r9' });
		});
		it('an edit takes the waiting post back from Buffer, even during an emergency stop', async () => {
			buffer.reply = api((_b, json) => json({ data: { createPost: { __typename: 'PostActionSuccess', post: { id: 'r2' } } } }));
			const s = await real('سحب من بافر');
			await schedule(s.id).expect(200); await publish.due(); await jobs.drain();
			expect((await row(s.id)).status).toBe('remote');
			const old = buffer.reply; buffer.reply = (b: any, json: any, res: any) => (b.query.includes('query One') ? json({ data: { post: { id: 'r2', status: 'scheduled' } } }) : old(b, json, res));
			await post('emergency', { on: true }).expect(200); await jobs.drain();
			expect(calls.some(c => c.body?.query?.includes('deletePost'))).toBe(true);
			expect((await row(s.id)).status).toBe('planned');
			await post('emergency', { on: false }).expect(200);
			await patch(`ideas/${s.id}/video`, { variant: 1 }).expect(200);
			await q(`UPDATE cs_posts SET scheduled_at = now() WHERE idea_id = $1`, [s.id]);
			calls.length = 0; await publish.due(); await jobs.drain();
			expect((await row(s.id)).status).toBe('failed');
			expect(calls.some(c => c.body?.query?.includes('createPost') && c.body.variables.input.text === '' + s.script.captions.tiktok)).toBe(false);
		});
	});

	describe('What the owner brings, their keys, and the daily queue', () => {
		const clip = join(storage, 'mine.mp4');
		const ownVideo = async (title: string, caption = 'وصف من عندي #زيت') => (await request(http).post('/content-studio/own/video').set('x-role', 'super_admin').field('title', title).field('caption', caption).attach('file', clip).expect(201)).body.id as string;
		const okay = async (id: string) => {
			const s = (await get(`ideas/${id}/script`)).body, v = (await get(`ideas/${id}/video`)).body;
			await post(`ideas/${id}/script/approve`, { versionId: s.version.id, acknowledge: s.issues.filter((i: any) => i.level === 'warn').map((i: any) => i.code) }).expect(200);
			await post(`ideas/${id}/video/approve`, { videoId: v.video.id }).expect(200);
		};
		beforeAll(async () => { await ffmpeg(['-f', 'lavfi', '-i', 'testsrc=s=540x960:d=4:r=10', '-pix_fmt', 'yuv420p', clip]); });

		it('takes a written text as it is, asks for one approval, and never calls an AI', async () => {
			calls.length = 0;
			const words = 'الزيت بيتحفظ في إزازة غامقة.\nحطه بعيد عن البوتاجاز.\nالحرارة والنور بيغيروا طعمه.';
			const { id, stage: at } = (await post('own/text', { text: words, footage: 'olive oil, kitchen' }).expect(201)).body;
			expect(at).toBe('script_review');
			const s = (await get(`ideas/${id}/script`)).body;
			expect(s.content.scenes.map((x: any) => x.say).join('\n')).toBe(words);
			expect(s.issues.map((i: any) => i.level)).toEqual(['warn']);
			await put('settings/flow', { voice: 'none' }).expect(200);
			await post(`ideas/${id}/go`, { versionId: s.version.id, sourceIds: [], acknowledge: ['no_source'] }).expect(200);
			await jobs.drain();
			expect(await stage(id)).toBe('video_review');
			expect(calls.filter(c => /interactions|with-timestamps/.test(c.path))).toHaveLength(0);
			await put('settings/flow', { voice: 'ai' }).expect(200);
			const bad = (await post('own/text', { text: 'قال رسول الله كلمة من غير مصدر' }).expect(201)).body.id;
			const b = (await get(`ideas/${bad}/script`)).body;
			await post(`ideas/${bad}/script/approve`, { versionId: b.version.id, acknowledge: ['no_source'] }).expect(422);
			await post(`ideas/${id}/move`, { to: 'archived' }).expect(200);
		});

		it('takes a finished video, and still will not schedule it before the owner approves', async () => {
			const id = await ownVideo('فيديو من عندي');
			expect(await stage(id)).toBe('video_review');
			const v = (await get(`ideas/${id}/video`)).body;
			expect(v).toMatchObject({ own: true, video: { hasFile: true, hasCover: true } });
			await post(`ideas/${id}/publish`, { posts: [{ platform: 'facebook', scheduledAt: later() }], checklist }).expect(409);
			await post(`ideas/${id}/video/render`).expect(409);
			await okay(id);
			expect(await stage(id)).toBe('approved');
			const c = (await get(`ideas/${id}/script`)).body.content;
			await put(`ideas/${id}/script`, { ...c, captions: { ...c.captions, facebook: 'وصف جديد' } }).expect(200);
			expect(await stage(id)).toBe('video_review'); // A changed caption needs a new yes.
			await request(http).post(`/content-studio/ideas/${id}/own/video`).set('x-role', 'super_admin').attach('file', clip).expect(200);
			expect((await get(`ideas/${id}/video`)).body.approved).toBe(false);
			await request(http).post('/content-studio/own/video').set('x-role', 'super_admin').field('title', 'x').attach('file', Buffer.from('not a video'), 'x.mp4').expect(400);
			await post(`ideas/${id}/move`, { to: 'archived' }).expect(200);
		});

		it('gives each ready video its own day, and changes the order', async () => {
			const ids = [];
			for (const t of ['دور أول', 'دور تاني', 'دور تالت']) { const id = await ownVideo(t); await okay(id); await post(`ideas/${id}/queue`, { platforms: ['facebook', 'instagram'], checklist }).expect(200); ids.push(id); }
			const mine = async () => (await get('queue')).body.items.filter((i: any) => ids.includes(i.ideaId));
			const before = await mine();
			expect(new Set(before.map((i: any) => i.day)).size).toBe(3);
			expect(before.every((i: any) => i.posts.length === 2 && i.movable)).toBe(true);
			await post('queue/order', { ideaIds: [ids[2], ids[0], ids[1]] }).expect(200);
			const after = await mine();
			expect(after.map((i: any) => i.ideaId)).toEqual([ids[2], ids[0], ids[1]]);
			expect(after.map((i: any) => i.day)).toEqual(before.map((i: any) => i.day));
			await post('queue/order', { ideaIds: [ids[0], '00000000-0000-4000-8000-000000000000'] }).expect(409);
			for (const id of ids) for (const p of (await q('SELECT id FROM cs_posts WHERE idea_id = $1', [id]))) await request(http).delete(`/content-studio/posts/${p.id}`).set('x-role', 'super_admin').expect(200);
		});

		it('keeps a key encrypted, uses it, and never gives it back', async () => {
			Object.assign(env, { PEXELS_BASE_URL: `${base}/nothing` });
			const secret = 'pexels-typed-by-owner';
			const saved = await put('keys/pexels', { value: secret }).expect(200);
			expect(saved.body.ok).toBe(false); // This address is not Pexels: the answer says so instead of pretending.
			expect(settings.env('PEXELS_API_KEY')).toBe(secret);
			const [row] = await q('SELECT * FROM cs_keys');
			expect(JSON.stringify(row)).not.toContain(secret);
			for (const p of ['keys', 'settings', 'audit', 'export/json']) expect(JSON.stringify((await get(p)).body)).not.toContain(secret);
			await settings.loadKeys(); expect(settings.env('PEXELS_API_KEY')).toBe(secret);
			await put('keys/pexels', { value: 'two words' }).expect(400);
			await put('keys/constructor', { value: 'xxxxx' }).expect(404);
			await request(http).delete('/content-studio/keys/pexels').set('x-role', 'super_admin').expect(200);
			expect(settings.env('PEXELS_API_KEY')).toBe('');
		});

		it('posts straight to the page once, even when the answer is cut, and asks which page first', async () => {
			Object.assign(env, { META_GRAPH_URL: base, META_UPLOAD_URL: base });
			app.get(MetaProvider).pause = 5;
			let made = 0, finished = 0, cut = true, seen = 0;
			graph = (method: string, url: string, body: any, json: any, res: any) => {
				if (url.includes('/me/accounts')) return json({ data: ['111', '222'].map(id => ({ id, name: `صفحة ${id}`, access_token: `page-token-${id}`, instagram_business_account: id === '222' ? { id: '99', username: 'zeit' } : undefined })) });
				if (url.includes('/222/video_reels') && body.upload_phase === 'start') { made++; return json({ video_id: '700' }); }
				if (url.startsWith('/video-upload/')) return json({ success: true });
				if (url.includes('/222/video_reels') && body.upload_phase === 'finish') { finished++; if (cut) { cut = false; return res.destroy(); } return json({ success: true }); }
				if (url.includes('/700?')) return json({ status: { video_status: 'processing', uploading_phase: { status: 'complete' }, publishing_phase: { status: finished && seen++ > 0 ? 'complete' : finished ? 'in_progress' : 'not_started' } } });
				if (url.includes('/99/media_publish')) return json({ id: '801' });
				if (url.includes('/99/media')) return json({ id: '800' });
				if (url.startsWith('/ig-api-upload/')) return json({ success: true });
				if (url.includes('/800?')) return json({ status_code: 'FINISHED' });
				if (url.includes('/801?')) return json({ permalink: 'https://www.instagram.com/reel/x' });
				return json({ error: { code: 100, message: `${method} ${url}` } }, 400);
			};
			const ask = (await put('keys/meta', { value: 'user-token' }).expect(200)).body;
			expect(ask).toMatchObject({ ok: false, pages: [{ id: '111' }, { id: '222' }] });
			expect(JSON.stringify(ask)).not.toContain('page-token');
			expect((await put('keys/meta', { value: 'user-token', pageId: '222' }).expect(200)).body.ok).toBe(true);
			expect((await get('keys')).body.find((k: any) => k.name === 'meta')).toMatchObject({ from: 'page', account: { page: 'صفحة 222', instagram: 'zeit' } });

			const id = await ownVideo('نشر مباشر'); await okay(id);
			await post(`ideas/${id}/publish`, { posts: [{ platform: 'tiktok', scheduledAt: later() }], checklist }).expect(422); // TikTok has no connection.
			await post(`ideas/${id}/publish`, { posts: [{ platform: 'facebook', scheduledAt: later(5) }, { platform: 'instagram', scheduledAt: later(5) }], checklist }).expect(200);
			calls.length = 0;
			await publish.due(); await jobs.drain();
			expect(calls).toHaveLength(0); // Nothing leaves before its minute.
			await q('UPDATE cs_posts SET scheduled_at = now() WHERE idea_id = $1', [id]);
			await publish.due(); await jobs.drain();
			await q("UPDATE cs_jobs SET run_after = now() WHERE status = 'queued'"); await publish.due(); await jobs.drain();
			const rows = await q('SELECT platform, status, url, via FROM cs_posts WHERE idea_id = $1 ORDER BY platform', [id]);
			expect(rows).toEqual([{ platform: 'facebook', status: 'published', url: 'https://www.facebook.com/reel/700', via: 'meta' }, { platform: 'instagram', status: 'published', url: 'https://www.instagram.com/reel/x', via: 'meta' }]);
			expect(made).toBe(1);
			expect(calls.find(c => c.path.startsWith('/video-upload/'))!.headers.authorization).toBe('OAuth page-token-222');
			expect(calls.filter(c => c.path.includes('media_publish'))).toHaveLength(1);
			expect(await stage(id)).toBe('published');
			await request(http).delete('/content-studio/keys/meta').set('x-role', 'super_admin').expect(200);
			expect((await get(`ideas/${id}/publish`)).body.live).toBe(false);
		});
	});

	it('Telegram: only the owner chat can add ideas', async () => {
		Object.assign(env, { CONTENT_STUDIO_TELEGRAM_BOT_TOKEN: 'tok', CONTENT_STUDIO_TELEGRAM_CHAT_ID: '77', TELEGRAM_API_BASE_URL: base });
		const m = (id: number, chat: number, text: string) => ({ update_id: id, message: { chat: { id: chat, type: 'private' }, text } });
		telegram = [m(1, 99, 'فكرة من غريب'), m(2, 77, 'فكرة من الموبايل\nوتفاصيلها')];
		calls.length = 0;
		await app.get(TelegramService).poll();
		expect(await q(`SELECT title, description FROM cs_ideas WHERE origin = 'telegram'`)).toEqual([{ title: 'فكرة من الموبايل', description: 'وتفاصيلها' }]);
		expect(calls.filter(c => c.path.includes('sendMessage')).map(c => c.body.chat_id)).toEqual(['77']);
		await app.get(TelegramService).morning(cairoDay());
		expect((await q(`SELECT body FROM cs_notifications WHERE kind = 'digest'`))[0].body).toContain('مستني موافقتك');
		delete env.CONTENT_STUDIO_TELEGRAM_BOT_TOKEN;
	});

	it('bank: bulk, near copies, search without tashkeel, suggestions stay out until chosen', async () => {
		const r = (await post('ideas/bulk', { text: '1- فكرة أولى جديدة\n\n- ليه ربنا أقسم بالتين والزيتون' }).expect(201)).body;
		expect(r).toMatchObject({ added: 2 }); expect(r.similar).toHaveLength(1);
		expect((await get(`ideas?q=${encodeURIComponent('اقسم')}`)).body.length).toBeGreaterThanOrEqual(2);
		const before = (await get('ideas')).body.length;
		expect((await post('ideas/suggest').expect(200)).body).toMatchObject({ demo: true });
		expect((await get('ideas')).body).toHaveLength(before);
		expect((await get('ideas/today')).body.idea.id).toBeTruthy();
	});

	it('results: says the numbers are too few, then compares; series, questions and Ramadan', async () => {
		const rep = (await post('reports').expect(201)).body;
		expect(rep.body.enough).toBe(false); expect(rep.body.note).toContain('قليلة'); expect(rep.body.ideas).toEqual([]);
		const perf = (await get('performance')).body;
		const p = perf.posts.find((x: any) => x.title !== 'نشر مباشر');
		await post(`posts/${p.id}/metrics`, { views: 120, saves: 4 }).expect(201);
		const csv = (await get('performance/csv')).text;
		expect((await post('performance/csv', { csv }).expect(200)).body.saved).toBeGreaterThan(0);
		const again = (await post(`ideas/${p.idea_id}/derive`, { kind: 'new_hook' }).expect(201)).body;
		expect(again.stage).toBe('script_review');
		const ram = (await post('series/ramadan').expect(201)).body;
		expect(ram.episodes).toHaveLength(30); expect(ram.episodes[0].missing).toEqual(['فكرة']);
		expect((await post(`series/${ram.id}/fill`).expect(200)).body.used).toBeGreaterThan(5);
		const f = (await post('questions', { body: 'هل يجوز الصيام وأنا تعبان؟' })).body;
		expect(f.status).toBe('scholars'); await post(`questions/${f.id}/idea`).expect(422);
		const g = (await post('questions', { body: 'أحفظ الزيت فين؟' })).body; await post(`questions/${g.id}/idea`).expect(201);
	});

	it('waiting list: consent, spam trap, one row per person, private delete link', async () => {
		const pub = (p: string, b: any) => request(http).post(`/public/olive-waitlist/${p}`).send(b);
		const me = { name: 'سارة', contact: '01012345678', consent: true, elapsedMs: 5000 };
		await pub('join', me).expect(404);
		await put('settings/waitlist', { enabled: true }).expect(200);
		await pub('join', { ...me, consent: false }).expect(400);
		await pub('join', { ...me, website: 'spam' }).expect(200);
		expect(await q('SELECT 1 FROM cs_waitlist')).toHaveLength(0);
		const [i] = await q('SELECT ref_code FROM cs_ideas LIMIT 1');
		await pub('visit', { ref: i.ref_code, platform: 'tiktok' }).expect(200);
		const { token } = (await pub('join', { ...me, ref: i.ref_code, platform: 'tiktok' }).expect(200)).body;
		await pub('join', { ...me, contact: '+20 1012345678' }).expect(200);
		const w = (await get('waitlist')).body;
		expect(w.total).toBe(1); expect(w.from[0]).toMatchObject({ visits: 1, joins: 1, platform: 'tiktok' });
		await pub('leave', { token: 'wrong' }).expect(200); expect(await q('SELECT 1 FROM cs_waitlist')).toHaveLength(1);
		await pub('leave', { token }).expect(200); expect(await q('SELECT 1 FROM cs_waitlist')).toHaveLength(0);
	});

	it('home, calendar, export and unsafe input', async () => {
		const h = (await get('home').expect(200)).body;
		expect(h.stock).toHaveProperty('low'); expect(h.balance).toHaveLength(3);
		const c = (await get('calendar?from=2027-02-01&to=2027-02-28').expect(200)).body;
		expect(c.days).toHaveLength(28); expect(c.days.some((d: any) => d.occasions.some((o: any) => o.key === 'ramadan'))).toBe(true);
		const j = JSON.parse((await get('export/json').buffer(true).parse((r: any, cb: any) => { let s = ''; r.setEncoding('utf8'); r.on('data', (x: string) => (s += x)).on('end', () => cb(null, s)); })).body);
		expect(Object.keys(j.tables)).toHaveLength(TABLES.length - 1); expect(j.tables).not.toHaveProperty('cs_keys');
		await get('calendar?from=x&to=y').expect(400);
		await get('ideas/not-an-id').expect(400);
		await post('ideas', { title: '' }).expect(400);
		await post('sources', { kind: 'link', title: 'x', url: 'javascript:alert(1)' }).expect(400);
		expect(() => app.get(FilesService).path('../../secret')).toThrow();
		const p = (await put('prompts/script', { body: 'تعليمات جديدة للكتابة بشكل مختلف خالص' }).expect(200)).body;
		expect(p[0].versions).toHaveLength(2);
		expect((await put('prompts/script', { reset: true })).body[0].isDefault).toBe(true);
	});
});
