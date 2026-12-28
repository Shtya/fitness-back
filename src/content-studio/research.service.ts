import { Injectable, OnModuleInit } from '@nestjs/common';
import { z } from 'zod';
import { plain } from './cs.arabic';
import { fail } from './cs.errors';
import { CsStore, Row, SYSTEM } from './cs.store';
import { FlowService } from './flow.service';
import { JobContext, JobsService } from './jobs.service';
import { ClaudeProvider, data } from './providers/ai.provider';
import { call } from './providers/http';
import { QuranService } from './quran.service';
import { SettingsService } from './settings.service';
import { SourcesService } from './sources.service';

const Plan = z.object({
	wiki: z.array(z.string()).describe('1 to 3 short Arabic Wikipedia searches, 1 to 4 words each'),
	science: z.string().describe('one short English search for scientific papers when the idea is about food, health or farming, otherwise empty'),
	ayat: z.array(z.object({ surah: z.number().int(), from: z.number().int(), to: z.number().int() })).describe('up to 2 verse references (numbers only) when the idea is about the Quran, otherwise empty'),
	hadith: z.string().describe('when the idea needs a hadith, a few words that say what to look for, otherwise empty'),
});
const Pick = z.object({ keep: z.array(z.string()).describe('ids of the results that really help explain this idea, best first, at most 3') });
type Found = { id: string; label: string; body: string; make: Row };
const AGENT = { headers: { 'User-Agent': 'content-studio/1.0' } };
const strip = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&(?:amp|lt|gt|quot|#39|nbsp);/g, ' ').replace(/\s+/g, ' ').trim();

/** Looks an idea up in open references. What it finds stays "not reviewed" until the owner approves it. */
@Injectable()
export class ResearchService implements OnModuleInit {
	constructor(private readonly store: CsStore, private readonly flow: FlowService, private readonly settings: SettingsService, private readonly ai: ClaudeProvider, private readonly quran: QuranService, private readonly sources: SourcesService, private readonly jobs: JobsService) {}
	onModuleInit() { this.jobs.register('research', { label: 'البحث', run: (job, ctx) => this.run(job, ctx) }); }

	private async wiki(query: string): Promise<Found[]> {
		const base = this.settings.env('WIKIPEDIA_BASE_URL') || 'https://ar.wikipedia.org';
		const api = async (q: Record<string, string>): Promise<any> => (await call('ويكيبيديا', `${base}/w/api.php?${new URLSearchParams({ action: 'query', format: 'json', formatversion: '2', ...q })}`, AGENT)).json();
		const hits = (await api({ list: 'search', srsearch: query, srlimit: '2', srnamespace: '0' })).query?.search || [];
		const out: Found[] = [];
		for (const h of hits) {
			const page = (await api({ prop: 'extracts', explaintext: '1', exsectionformat: 'plain', pageids: String(h.pageid) })).query?.pages?.[0];
			const body = String(page?.extract || '').replace(/\n{2,}/g, '\n').trim();
			if (body.length > 200) out.push({ id: `w${h.pageid}`, label: `ويكيبيديا: ${page.title}`, body: body.slice(0, 5000), make: { kind: 'link', title: `ويكيبيديا: ${page.title}`.slice(0, 200), body: body.slice(0, 5000), url: `https://ar.wikipedia.org/?curid=${h.pageid}` } });
		}
		return out;
	}

	private async papers(query: string): Promise<Found[]> {
		const base = this.settings.env('EUROPEPMC_BASE_URL') || 'https://www.ebi.ac.uk/europepmc/webservices/rest';
		const r: any = await (await call('Europe PMC', `${base}/search?${new URLSearchParams({ format: 'json', resultType: 'core', pageSize: '3', query: `${query} OPEN_ACCESS:y HAS_ABSTRACT:y` })}`, AGENT)).json();
		return (r.resultList?.result || []).filter((p: any) => p.abstractText && /^[A-Z]{3}$/.test(p.source)).map((p: any): Found => {
			const title = strip(p.title || ''), body = strip(p.abstractText).slice(0, 5000);
			return { id: `p${p.id}`, label: `بحث علمي: ${title}`, body, make: { kind: 'link', title: title.slice(0, 200), body, url: `https://europepmc.org/article/${p.source}/${encodeURIComponent(p.id)}` } };
		});
	}

	private verse(a: { surah: number; from: number; to: number }): Found | null {
		try { const v = this.quran.ayah(a.surah, a.from, Math.max(a.from, a.to)); return { id: `q${v.surah}-${v.from}`, label: v.title, body: this.quran.simple(v.surah, v.from, v.to), make: { kind: 'ayah', surah: v.surah, ayahFrom: v.from, ayahTo: v.to } }; } catch { return null; }
	}

	private async run(job: Row, ctx: JobContext) {
		const { idea } = await this.flow.facts(job.idea_id);
		const note = (way: 'sent' | 'got', service: string, body: string) => this.store.agent(idea.id, 'research', way, service, body);
		const topic = data('الفكرة', { title: idea.title, description: idea.description, notes: idea.notes, hint: idea.source_hint });
		await ctx.progress(10, 'بيفهم الفكرة');
		const { value: plan, demo } = await this.ai.json({ action: 'research.plan', schema: Plan, ideaId: idea.id, system: await this.settings.prompt('research'), prompt: `حدد ندور على إيه عشان نشرح الفكرة دي بأمانة.\n${topic}`, demo: () => ({ wiki: [plain(idea.title).split(' ').slice(0, 4).join(' ')], science: '', ayat: [], hadith: '' }) });

		const found: Found[] = [], broken: string[] = [];
		const add = (list: Found[]) => { for (const f of list) if (!found.some(x => x.id === f.id)) found.push(f); };
		const look = async (service: string, query: string, work: () => Promise<Found[]>) => {
			await note('sent', service, query);
			try { const list = await work(); add(list); await note('got', service, list.length ? list.map(l => l.label).join('\n') : 'مفيش نتايج'); } catch (e: any) { broken.push(e.message); await note('got', service, e.message); }
		};
		await ctx.progress(30, 'بيدور في المراجع');
		const verses = plan.ayat.slice(0, 2).map(a => this.verse(a)).filter((v): v is Found => Boolean(v));
		if (verses.length) await look('المصحف المحفوظ', verses.map(v => v.label).join('، '), async () => verses);
		for (const query of plan.wiki.map(w => w.trim().slice(0, 100)).filter(Boolean).slice(0, 3)) await look('ويكيبيديا', query, () => this.wiki(query));
		if (plan.science.trim()) await look('Europe PMC (أبحاث علمية)', plan.science.trim().slice(0, 150), () => this.papers(plan.science.trim().slice(0, 150)));
		if (await ctx.cancelled()) return;

		await ctx.progress(70, 'بيختار الأنسب');
		let keep = found.slice(0, 2);
		if (!demo && found.length) {
			const { value } = await this.ai.json({ action: 'research.pick', schema: Pick, ideaId: idea.id, system: await this.settings.prompt('research'), prompt: `اختار النتايج اللي فعلًا بتشرح الفكرة. لو الآية مش عن الموضوع سيبها. لو مفيش حاجة مناسبة رجّع قائمة فاضية.\n${topic}\n${found.map(f => data(f.id, { title: f.label, text: f.body.slice(0, 1500) })).join('\n')}`, demo: () => ({ keep: [] }) });
			keep = [...new Set(value.keep)].map(k => found.find(f => f.id === k)).filter((f): f is Found => Boolean(f)).slice(0, 3);
		}
		if (plan.hadith.trim()) await note('got', 'ملاحظة', `ممكن تحتاج حديث عن: ${plan.hadith.trim().slice(0, 200)}. ضيفه بإيدك بنصه ودرجته من موقع موثوق.`);
		if (!keep.length) fail('nothing_found', broken.length && !found.length ? `البحث ماكملش: ${broken[0]}` : 'مالقيناش مرجع مناسب للفكرة دي. اكتبها بكلام أوضح، أو ضيف مصدر بإيدك.', 422);
		for (const f of keep) await this.sources.create(SYSTEM, { ...f.make, ideaId: idea.id });
		await note('got', 'الاختيار', keep.map(k => k.label).join('\n'));
	}
}
