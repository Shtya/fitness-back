const MARKS = /[\u0610-\u061a\u064b-\u065f\u0670\u06d6-\u06ed\u0640\u08d3-\u08ff]/g;
/** Letters only: no tashkeel, one shape of alef/yaa/taa. Used for comparing, never for showing. */
export const plain = (text: string) => String(text || '').normalize('NFC').replace(MARKS, '').replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ؤ/g, 'و').replace(/ئ/g, 'ي').replace(/ة/g, 'ه').replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
export const words = (text: string) => plain(text).split(' ').filter(Boolean);
/** Words as the reader sees them (punctuation stays attached to its word). */
export const tokens = (text: string) => String(text || '').trim().split(/\s+/).filter(t => /[\p{L}\p{N}]/u.test(t));
export const wordCount = (text: string) => tokens(text).length;

const STOP = new Set('في من على عن الي مع هو هي ايه يعني ليه اللي ده دي دا ما لا و او ان انه كان بعد قبل كل يا هل ازاي'.split(' '));
const stem = (w: string) => w.replace(/^(وال|بال|فال|كال|لل|ال|و|ب|ل|ف)(?=.{3,})/, '').replace(/(ها|هم|نا|ين|ون|ات|ه|ي)$/u, m => (w.length > 5 ? '' : m));
const bag = (text: string) => new Set(words(text).filter(w => !STOP.has(w)).map(stem));

/** 0..1, how alike two short texts are. */
export function similarity(a: string, b: string) {
	const x = bag(a), y = bag(b);
	if (!x.size || !y.size) return 0;
	let shared = 0;
	for (const w of x) if (y.has(w)) shared++;
	return (2 * shared) / (x.size + y.size);
}
export const SIMILAR = 0.6;
