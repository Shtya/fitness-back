import { tokens } from './cs.arabic';
import type { Alignment, RenderScene } from './providers/types';
import { ayahSeconds, Content, sourceLabel } from './script.logic';
import type { Row } from './cs.store';

export type Word = { text: string; start: number; end: number };
/** A piece of sound for one scene. from/length cut it out of a longer recording. */
export type Segment = { sceneId: string; text: string; hash?: string; file: string | null; durationMs: number; words: Word[]; from?: number; demo?: boolean; status?: string };

/** Spreads words over a length of time by how long each word is. */
export function spread(text: string, seconds: number): Word[] {
	const list = tokens(text);
	const weight = (w: string) => w.replace(/[\u064b-\u0652\u0670]/g, '').length + 2 + (/[.،؟!:]$/.test(w) ? 3 : 0);
	const total = list.reduce((s, w) => s + weight(w), 0) || 1;
	let at = 0;
	return list.map(w => { const start = at; at += (weight(w) / total) * seconds; return { text: w, start: +start.toFixed(3), end: +at.toFixed(3) }; });
}

/** Replaces whole words with the owner's pronunciation and remembers which spoken part belongs to which written word. */
export function pronounce(text: string, dictionary: { word: string; spoken: string }[]) {
	const bare = (t: string) => t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}\u064b-\u0652]+$/gu, '');
	const map = new Map(dictionary.map(d => [bare(d.word), d.spoken]));
	const parts = tokens(text).map(t => { const core = bare(t); const to = map.get(core); return to === undefined ? t : t.replace(core, to); });
	return { spoken: parts.join(' '), parts };
}

/** Exact word times from the character times that ElevenLabs returns. */
export function align(text: string, parts: string[], a: Alignment | null, seconds: number): Word[] {
	const written = tokens(text);
	if (!a?.characters?.length || a.characters.join('').length !== parts.join(' ').length || written.length !== parts.length) return spread(text, seconds);
	const starts: number[] = [], ends: number[] = [];
	a.characters.forEach((c, i) => { for (let k = 0; k < c.length; k++) { starts.push(a.starts[i]); ends.push(a.ends[i]); } });
	let at = 0;
	return parts.map((p, i) => { const w = { text: written[i], start: starts[at], end: ends[at + p.length - 1] }; at += p.length + 1; return w; });
}

const LEAD = 0.25, GAP = 0.3, TAIL = 1.1;
export type Timeline = { scenes: RenderScene[]; sound: { file: string | null; from: number; length: number; total: number }[]; seconds: number };

export function buildTimeline(content: Content, sources: Row[], audio: { mode: string; segments: Segment[] }, extras: { media: Record<string, RenderScene['media']>; recitation: Record<string, { file: string; seconds: number }> }): Timeline {
	let at = 0;
	const scenes: RenderScene[] = [];
	const sound: Timeline['sound'] = [];
	const reference = sources.map(sourceLabel).join(' | ');
	content.scenes.forEach((s, i) => {
		const seg = audio.segments.find(x => x.sceneId === s.id);
		const source = sources.find(x => x.id === s.sourceId);
		const recitation = s.role === 'ayah' ? extras.recitation[s.id] : undefined;
		const lead = i ? 0.1 : LEAD;
		const speech = s.role === 'ayah' ? recitation?.seconds || ayahSeconds(source?.body || '') : (seg?.durationMs || 0) / 1000 || Math.max(1.6, tokens(s.say || s.show).length / 2.35);
		const total = lead + speech + (i === content.scenes.length - 1 ? TAIL : GAP);
		const words = s.role === 'ayah' ? [] : (seg?.words?.length ? seg.words : spread(s.say, speech)).map(w => ({ text: w.text, start: at + lead + w.start, end: at + lead + w.end }));
		if (words.length) words[0].start = at;
		scenes.push({ id: s.id, role: s.role, start: at, end: at + total, show: s.show, words, ayah: s.role === 'ayah' && source ? { body: source.body, label: source.title } : null, label: s.role === 'hadith' && source ? sourceLabel(source) : i === content.scenes.length - 1 ? reference : '', media: extras.media[s.id] || null });
		sound.push({ file: recitation?.file || (s.role === 'ayah' ? null : seg?.file || null), from: recitation ? 0 : seg?.from || 0, length: speech, total: +total.toFixed(4) });
		// The lead silence is part of the previous slot's tail in the mix below.
		sound[sound.length - 1].total = total;
		at += total;
	});
	return { scenes, sound, seconds: at };
}
export const leadOf = (i: number) => (i ? 0.1 : LEAD);

/** Cuts one long recording into scenes, moving each cut to the nearest real pause. */
export function cutRecording(says: { sceneId: string; text: string }[], seconds: number, pauses: { start: number; end: number }[]) {
	const total = says.reduce((n, s) => n + s.text.length, 0) || 1;
	const cuts = [0];
	let at = 0, guessed = 0;
	for (const s of says.slice(0, -1)) {
		at += (s.text.length / total) * seconds;
		const last = cuts[cuts.length - 1];
		const near = pauses.map(p => (p.start + p.end) / 2).filter(t => t > last + 0.4 && Math.abs(t - at) < 2.5).sort((a, b) => Math.abs(a - at) - Math.abs(b - at))[0];
		if (near === undefined) guessed++;
		cuts.push(Math.min(seconds, Math.max(last + 0.3, near ?? at)));
	}
	cuts.push(seconds);
	return { guessed, segments: says.map((s, i): Segment => ({ sceneId: s.sceneId, text: s.text, file: null, from: cuts[i], durationMs: Math.round((cuts[i + 1] - cuts[i]) * 1000), words: spread(s.text, cuts[i + 1] - cuts[i]) })) };
}
