import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { FacebookPlatform, facebookProblem } from './platforms/facebook.platform';
import { isLostPost, markAnswered, postsIn, retryAt } from './social.rules';

const at = (minute: number) => new Date(Date.UTC(2027, 0, 1, 7, minute));
const comment = (externalId: string, parentExternalId: string | null, mine: boolean, minute: number) => ({ externalId, parentExternalId, mine, writtenAt: at(minute), answered: false });

describe('social rules', () => {
	it('knows which comments the Page answered', () => {
		const list = [comment('a', null, false, 0), comment('a1', 'a', true, 5), comment('a2', 'a', false, 9), comment('b', null, false, 1), comment('p', null, true, 20)];
		markAnswered(list);
		expect(list.map(c => c.answered)).toEqual([true, false, false, false, false]);
	});

	it('recognises a post whose answer was lost, and only that one', () => {
		const post = { text: 'Hello  \n there', claimedAt: at(0) };
		expect(isLostPost(post, { text: 'Hello there', publishedAt: at(1) })).toBe(true);
		expect(isLostPost(post, { text: 'Hello there', publishedAt: at(40) })).toBe(false);
		expect(isLostPost(post, { text: 'Another', publishedAt: at(1) })).toBe(false);
	});

	it('finds the posts in what the model wrote', () => {
		expect(postsIn('Here:\n```json\n["أول \\"بوست\\"\\nسطر", "تاني", "تاني", ""]\n```', 5)).toEqual(['أول "بوست"\nسطر', 'تاني']);
		expect(postsIn('[{"text":"a"},{"text":"b"},{"text":"c"}]', 2)).toEqual(['a', 'b']);
		expect(postsIn('["whole", "also \\n whole", "cut sh', 5)).toEqual(['whole', 'also \n whole']);
		expect(postsIn('Sorry, I cannot.', 5)).toEqual([]);
	});

	it('waits longer after each try', () => {
		expect([1, 2, 3].map(n => +retryAt(n, 0) / 60_000)).toEqual([2, 4, 8]);
	});

	it('never retries by itself a request that may have posted', () => {
		expect(facebookProblem(500, null, true).outcome).toBe('unsure');
		expect(facebookProblem(500, null, false).outcome).toBe('retry');
		expect(facebookProblem(400, { code: 190 }, true)).toMatchObject({ problem: 'token', outcome: 'final' });
		expect(facebookProblem(403, { code: 200 }, true).problem).toBe('permission');
		expect(facebookProblem(400, { code: 32 }, true).outcome).toBe('retry');
		expect(facebookProblem(400, { code: 100, error_user_msg: 'Bad link' }, true)).toMatchObject({ problem: 'rejected', message: 'Bad link' });
	});
});

describe('Facebook', () => {
	const account = { externalId: '10', token: 'secret' };
	const facebook = new FacebookPlatform({ get: () => undefined } as any);
	const real = global.fetch;
	const calls: { method: string; path: string; body: Record<string, any>; auth: string; url: string }[] = [];
	let answer: (path: string) => any;
	const folder = mkdtempSync(join(tmpdir(), 'social-'));
	const image = (name: string) => { writeFileSync(join(folder, name), name); return { kind: 'image' as const, path: join(folder, name) }; };

	beforeEach(() => {
		calls.length = 0;
		global.fetch = (async (url: URL, init: any) => {
			const path = url.pathname.replace(/^\/v[\d.]+\//, '');
			calls.push({ method: init.method, path, body: init.body ? Object.fromEntries(init.body.entries()) : Object.fromEntries(url.searchParams), auth: init.headers.authorization, url: String(url) });
			const result = answer(path);
			if (result instanceof Error) throw result;
			return new Response(JSON.stringify(result), { status: result.error ? 400 : 200 });
		}) as any;
	});
	afterAll(() => { global.fetch = real; });

	it('uploads photos unpublished, then makes one post, and goes on from where it stopped', async () => {
		let n = 0;
		answer = path => (path === '10/photos' ? { id: `photo${++n}` } : { id: '10_99' });
		const saved: any[] = [];
		const post = { text: 'Hi', link: 'https://x.test', media: [image('a.jpg'), image('b.jpg')], progress: { photoIds: ['photo0'] } };
		expect(await facebook.publish(account, post, async p => void saved.push(p))).toMatchObject({ externalId: '10_99' });
		expect(calls.map(c => c.path)).toEqual(['10/photos', '10/feed']);
		expect(calls[0].body.published).toBe('false');
		expect(calls[1].body).toEqual({ message: 'Hi', 'attached_media[0]': '{"media_fbid":"photo0"}', 'attached_media[1]': '{"media_fbid":"photo1"}' });
		expect(saved).toEqual([{ photoIds: ['photo0', 'photo1'] }]);
	});

	it('keeps the key out of every address', async () => {
		answer = () => ({ data: [] });
		await facebook.posts(account, 5);
		expect(calls[0].auth).toBe('Bearer secret');
		expect(calls[0].url).not.toContain('secret');
	});

	it('is unsure when the answer to the post itself is lost, and tries again when it never left', async () => {
		const post = { text: 'Hi', link: null, media: [], progress: {} };
		answer = () => new Error('timeout');
		await expect(facebook.publish(account, post, async () => undefined)).rejects.toMatchObject({ outcome: 'unsure' });
		answer = () => Object.assign(new Error('x'), { cause: { code: 'ENOTFOUND' } });
		await expect(facebook.publish(account, post, async () => undefined)).rejects.toMatchObject({ outcome: 'retry' });
	});

	it('reads every page of comments and knows its own', async () => {
		let page = 0;
		answer = () => (++page === 1 ? { data: [{ id: '1', message: 'hey', created_time: '2027-01-01T07:00:00+0000', from: { id: '5', name: 'Sara' } }], paging: { next: 'x', cursors: { after: 'c' } } } : { data: [{ id: '2', created_time: '2027-01-01T07:01:00+0000', parent: { id: '1' }, from: { id: '10' } }] });
		const { items, complete } = await facebook.comments(account, '10_99');
		expect(complete).toBe(true);
		expect(items.map(i => [i.externalId, i.parentExternalId, i.mine, i.authorName])).toEqual([['1', null, false, 'Sara'], ['2', '1', true, null]]);
		expect(calls[1].body.after).toBe('c');
	});
});
