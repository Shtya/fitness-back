import { Injectable } from '@nestjs/common';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { fail } from './cs.errors';
import { words } from './cs.arabic';

/** Source runs with ts-node/jest from src/, and compiled from dist/ with the repository as working folder. */
export function assetPath(name: string) {
	const found = [join(__dirname, 'assets', name), join(process.cwd(), 'src', 'content-studio', 'assets', name), join(process.env.CONTENT_STUDIO_ASSETS_DIR || '', name)].find(p => existsSync(p));
	if (!found) throw new Error(`Content studio asset is missing: ${name}`);
	return found;
}

type Surah = { number: number; name: string; ayahs: string[] };
const BASMALA = 'بسم الله الرحمن الرحيم';
/** Everyday phrases that also appear in the Quran and are not a recitation. */
const COMMON = new Set([BASMALA, 'الحمد لله رب العالمين', 'لا اله الا الله', 'لا اله الا هو', 'ان شاء الله من', 'من عند الله ان', 'لا حول ولا قوه'].map(t => words(t).join(' ')));

/** The full text by Tanzil Project (tanzil.net, CC BY 3.0), stored with the code and never edited. */
@Injectable()
export class QuranService {
	private uthmani: Surah[] | null = null;
	private shingles: Map<string, [number, number]> | null = null;

	private read(file: string): Surah[] {
		const xml = readFileSync(assetPath(file), 'utf8');
		return [...xml.matchAll(/<sura index="(\d+)" name="([^"]+)">([\s\S]*?)<\/sura>/g)].map(m => ({ number: Number(m[1]), name: m[2], ayahs: [...m[3].matchAll(/<aya index="\d+" text="([^"]+)"/g)].map(a => a[1]) }));
	}

	surahs() {
		this.uthmani ||= this.read('quran-uthmani.xml');
		return this.uthmani;
	}

	list() {
		return this.surahs().map(s => ({ number: s.number, name: s.name, ayahs: s.ayahs.length }));
	}

	/** The verse itself, exactly as in the file. */
	ayah(surah: number, from: number, to = from) {
		const s = this.surahs()[surah - 1];
		if (!s || from < 1 || to < from || to > s.ayahs.length || to - from > 9) return fail('bad_ayah', s ? `سورة ${s.name} فيها ${s.ayahs.length} آية. راجع الرقم (وبحد أقصى 10 آيات في المصدر الواحد).` : 'رقم السورة من 1 لـ114.', 400);
		const body = s.ayahs.slice(from - 1, to).map((t, i) => (to > from ? `${t} ﴿${(from + i).toLocaleString('ar-EG', { useGrouping: false })}﴾` : t)).join(' ');
		return { surah, from, to, name: s.name, body, title: `سورة ${s.name}، ${to > from ? `الآيات ${from} إلى ${to}` : `الآية ${from}`}`, url: `https://tanzil.net/#${surah}:${from}` };
	}

	/** Runs of four or more words that appear in the Quran, in modern spelling. */
	quotes(text: string, min = 4): { text: string; surah: number; ayah: number }[] {
		if (!this.shingles) {
			this.shingles = new Map();
			for (const s of this.read('quran-simple-clean.xml')) {
				// The surah as one run of words, so several short verses in a row are recognised too.
				const w = s.ayahs.flatMap((body, i) => words(body).map(word => ({ word, ayah: i + 1 })));
				for (let k = 0; k + 4 <= w.length; k++) { const key = w.slice(k, k + 4).map(x => x.word).join(' '); if (!this.shingles.has(key)) this.shingles.set(key, [s.number, w[k].ayah]); }
			}
		}
		const w = words(text);
		const out: { text: string; surah: number; ayah: number }[] = [];
		for (let k = 0; k + min <= w.length; k++) {
			const key = w.slice(k, k + 4).join(' ');
			const hit = COMMON.has(key) ? undefined : this.shingles.get(key);
			if (hit) { out.push({ text: key, surah: hit[0], ayah: hit[1] }); k += 3; }
		}
		return out;
	}

	/** The verse in modern spelling, for comparing only. */
	simple(surah: number, from: number, to = from) {
		this.simpleText ||= this.read('quran-simple-clean.xml');
		return this.simpleText[surah - 1]?.ayahs.slice(from - 1, to).join(' ') || '';
	}
	private simpleText: Surah[] | null = null;
}
