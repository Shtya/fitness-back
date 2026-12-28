import { readFileSync } from 'fs';
import { join } from 'path';
import { similarity, SIMILAR, plain } from './cs.arabic';
import { addDays, cairoLocal, cairoToUtc, hijri, occasionsOn, weekStart } from './cs.dates';
import { CS_SCHEMA } from './cs.schema';
import { csvCell, readCsv } from './growth.service';
import { contactOf } from './launch.service';
import { seal, unseal } from './keys';
import { QuranService } from './quran.service';
import { audioHash, check, contentHash, needsScholar, normalize, ownScenes, visualHash } from './script.logic';
import { align, buildTimeline, cutRecording, pronounce, spread } from './timeline';

const quran = new QuranService();
const teen = quran.ayah(95, 1);
const A: any = { id: 'a', kind: 'ayah', title: teen.title, body: teen.body, surah: 95, ayah_from: 1, ayah_to: 1, status: 'reviewed', url: teen.url };
const H: any = { id: 'h', kind: 'hadith', title: 'حديث', body: 'نص تجريبي للاختبار مش حديث حقيقي', narrator: 'راوي', reference: 'كتاب', grade: 'درجة', url: 'https://example.com', status: 'reviewed' };
const say = 'الكلام ده عن معنى بسيط جميل نقف عنده شوية ونفكر فيه بهدوء كل يوم الصبح';
const make = (over: any = {}, scenes?: any[]) => normalize({ hooks: ['سؤال صغير بس مهم؟', 'بداية تانية', 'بداية تالتة'], hook: 0, scenes: scenes || [{ role: 'hook', say: '', show: 'سؤال', query: '' }, { role: 'ayah', say: '', show: '', sourceId: 'a', query: '' }, { role: 'body', say: `${say} ${say} ${say}`, show: 'معنى', query: 'olive' }, { role: 'body', say, show: 'هدوء', query: 'sky' }, { role: 'application', say: 'جرب النهارده تقعد خمس دقايق في هدوء', show: 'خمس دقايق', query: 'sun' }], captions: { tiktok: 'وصف', facebook: 'وصف', instagram: 'وصف' }, hashtags: ['زيتون'], ...over } as any, [A, H]);
const codes = (c: any, s = [A], extra: any = {}) => check(c, s, { quran, ...extra }).map(i => `${i.level}:${i.code}`);

describe('Quran text', () => {
	it('is the whole mushaf and cannot be asked for a verse that is not there', () => {
		expect(quran.surahs()).toHaveLength(114);
		expect(quran.surahs().reduce((n, s) => n + s.ayahs.length, 0)).toBe(6236);
		expect(plain(teen.body)).toContain('والتين');
		expect(() => quran.ayah(95, 9)).toThrow();
		expect(() => quran.ayah(115, 1)).toThrow();
	});
	it('recognises a verse typed inside other words', () => {
		expect(quran.quotes('طيب يكاد زيتها يضيء ولو لم تمسسه نار يا جماعة')).not.toHaveLength(0);
		expect(quran.quotes('الزيت ده حلو وطعمه جميل ونحطه على الفول كل يوم')).toHaveLength(0);
	});
});

describe('Checks before approval', () => {
	it('passes a clean script', () => expect(codes(make()).filter(c => c.startsWith('block'))).toEqual([]));
	it.each([
		['no source', make(), [], 'block:no_source'],
		['a source that is not reviewed', make(), [{ ...A, status: 'pending' }], 'block:source_pending'],
		['a hadith without a grade', make(), [A, { ...H, grade: null }], 'block:source_pending'],
	])('refuses %s', (_n, c, s, code) => expect(codes(c, s as any)).toContain(code));
	const body = (t: string, show = 'x') => make({}, [{ role: 'body', say: t, show, query: '' }]);
	it.each([
		['a verse in the spoken words', body('ربنا قال والتين والزيتون وطور سينين وهذا البلد'), 'block:quran_in_voice'],
		['a whole two-word verse', body('اسمع معايا والتين والزيتون وفكر'), 'block:quran_in_voice'],
		['a verse retyped on the screen', body('كلام عادي', 'يكاد زيتها يضيء ولو لم تمسسه نار'), 'block:quran_retyped'],
		['words given to the Prophet with no hadith', body('قال رسول الله كلام كذا'), 'block:hadith_unsourced'],
		['a quote that no source has', body('العالم قال "كلام طويل مش موجود في المصدر"'), 'block:quote_unsourced'],
		['a health claim', body('الزيت بيعالج السكر'), 'warn:health'],
		['a ruling', body('ده حرام طبعا'), 'warn:fatwa'],
		['pressure to share', body('انشرها ولو بتحب ربنا'), 'warn:pressure'],
		['religion as a product guarantee', body('زيتنا مبارك ومذكور'), 'warn:guarantee'],
	])('catches %s', (_n, c, code) => expect(codes(c)).toContain(code));
	it('keeps ayah text out of the script and hadith text equal to its source', () => {
		const c = make({}, [{ role: 'ayah', say: 'حاجة مكتوبة', show: 'x', sourceId: 'a', query: '' }, { role: 'hadith', say: 'كلام متغير', show: '', sourceId: 'h', query: '' }]);
		expect(c.scenes.find(s => s.role === 'ayah')!.say).toBe('');
		expect(c.scenes.find(s => s.role === 'hadith')!.say).toBe(H.body);
	});
	it('a caption edit cancels the approval but keeps the voice and picture', () => {
		const a = make(), b = make({ captions: { tiktok: 'جديد', facebook: 'وصف', instagram: 'وصف' } });
		expect(contentHash(a, [A])).not.toBe(contentHash(b, [A]));
		expect(audioHash(a)).toBe(audioHash(b));
		expect(visualHash(a, [A])).toBe(visualHash(b, [A]));
	});
	it('sends ruling questions to scholars', () => { expect(needsScholar('هل يجوز أصوم وأنا مسافر؟')).toBe(true); expect(needsScholar('بتجيبوا الزيت منين؟')).toBe(false); });
	it('sees near copies', () => { expect(similarity('ليه ربنا أقسم بالتين والزيتون؟', 'ربنا أقسم بالتين والزيتون ليه')).toBeGreaterThanOrEqual(SIMILAR); expect(similarity('معنى الصمد', 'غلطة في تخزين الزيت')).toBeLessThan(SIMILAR); });
});

describe('Cairo time and Hijri dates', () => {
	it('follows summer time', () => {
		expect(cairoToUtc('2027-01-10T20:00').toISOString()).toBe('2027-01-10T18:00:00.000Z');
		expect(cairoToUtc('2027-07-10T20:00').toISOString()).toBe('2027-07-10T17:00:00.000Z');
		for (const t of ['2027-01-10T00:00', '2027-07-10T23:59']) expect(cairoLocal(cairoToUtc(t))).toBe(t);
	});
	it('knows the occasions and moves them with the correction', () => {
		expect(hijri('2026-02-18')).toMatchObject({ month: 9, day: 1, year: 1447 });
		expect(hijri('2026-02-18', -1).month).toBe(8);
		expect(occasionsOn('2026-02-18').map(o => o.key)).toContain('ramadan');
		expect(occasionsOn('2026-10-16').map(o => o.key)).toEqual(expect.arrayContaining(['friday', 'olive_season']));
		expect(weekStart('2026-12-28')).toBe('2026-12-26');
		expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
	});
});

describe('Voice and timing', () => {
	it('applies the dictionary to whole words and keeps the written word on the screen', () => {
		const p = pronounce('زيت بكر، ممتاز', [{ word: 'بكر', spoken: 'بِكْر' }]);
		expect(p.spoken).toBe('زيت بِكْر، ممتاز');
		const chars = [...p.spoken];
		const w = align('زيت بكر، ممتاز', p.parts, { characters: chars, starts: chars.map((_, i) => i / 10), ends: chars.map((_, i) => (i + 1) / 10) }, 9);
		expect(w.map(x => x.text)).toEqual(['زيت', 'بكر،', 'ممتاز']);
		expect(w[1].start).toBeCloseTo(0.4);
		expect(w[2].end).toBeCloseTo(chars.length / 10);
	});
	it('gives a verse its own silent time', () => {
		const c = make();
		const segments = c.scenes.filter(s => s.role !== 'ayah').map(s => ({ sceneId: s.id, text: s.say, file: 'x.mp3', durationMs: 3000, words: spread(s.say, 3) }));
		const t = buildTimeline(c, [A], { mode: 'ai', segments }, { media: {}, recitation: {} });
		const k = c.scenes.findIndex(s => s.role === 'ayah');
		expect(t.sound[k].file).toBeNull();
		expect(t.scenes[k].ayah!.body).toBe(teen.body);
		expect(t.sound.reduce((n, s) => n + s.total, 0)).toBeCloseTo(t.seconds, 3);
		t.scenes.slice(1).forEach((s, i) => expect(s.start).toBeCloseTo(t.scenes[i].end));
	});
	it('cuts one recording at the real pauses', () => {
		const r = cutRecording([{ sceneId: 's1', text: 'أ'.repeat(10) }, { sceneId: 's2', text: 'ب'.repeat(10) }], 10, [{ start: 5.8, end: 6.2 }]);
		expect(r.segments[1].from).toBeCloseTo(6);
		expect(r.guessed).toBe(0);
	});
});

describe('The owner\'s own text', () => {
	it('is cut into scenes without changing a word, and never more than 14', () => {
		const long = Array.from({ length: 40 }, (_, i) => `جملة رقم ${i} فيها كلام عادي.`).join('\n');
		const r = ownScenes(long);
		expect(r.scenes.length).toBeLessThanOrEqual(14);
		expect(r.scenes.map(s => s.say).join(' ').split(/\s+/)).toEqual(long.split(/\s+/));
		const one = ownScenes('كلمة '.repeat(120).trim());
		expect(one.scenes.map(s => s.say).join(' ')).toBe('كلمة '.repeat(120).trim());
		expect(ownScenes('أهلا', ['olive oil']).scenes).toEqual([{ role: 'hook', say: 'أهلا', show: '', query: 'olive oil' }]);
	});
	it('locks a key so that only the same server opens it', () => { const s = seal('abc-123', 'one'); expect(s).not.toContain('abc-123'); expect(unseal(s, 'one')).toBe('abc-123'); expect(unseal(s, 'two')).toBeNull(); });
});

describe('Small tools', () => {
	it('reads one shape of contact', () => { expect(contactOf('٠١٠١٢٣٤٥٦٧٨')!.value).toBe('+201012345678'); expect(contactOf('+20 101 234 5678')!.value).toBe('+201012345678'); expect(contactOf('A@B.com')!.value).toBe('a@b.com'); expect(contactOf('123')).toBeNull(); expect(contactOf('<script>')).toBeNull(); });
	it('reads and writes CSV safely', () => { expect(readCsv('\ufeffa;b\r\n"x;1";"قال ""كذا"""\r\n')).toEqual([{ a: 'x;1', b: 'قال "كذا"' }]); expect(csvCell('=HYPERLINK()')).toBe(`"'=HYPERLINK()"`); });
	it('the migration file is the same as the schema in code, and only adds', () => {
		const sql = readFileSync(join(__dirname, '../../migrations/20261228_content_studio.sql'), 'utf8').replace(/\r\n/g, '\n');
		for (const s of CS_SCHEMA) expect(sql).toContain(`${s};`);
		// Adding a column to one of our own tables is the only change allowed.
		expect(sql.replace(/ALTER TABLE cs_\w+ ADD COLUMN IF NOT EXISTS/g, '')).not.toMatch(/\b(DROP|TRUNCATE|ALTER|DELETE FROM)\b/);
	});
});
