import { readFileSync } from 'fs';
import { assetPath } from '../quran.service';
import type { RenderLook, RenderScene } from './types';

export const TEMPLATES = {
	quran_word: { title: 'كلمة من القرآن', category: 'deen', variants: 3 },
	sunnah_minute: { title: 'سنة في دقيقة', category: 'deen', variants: 3 },
	story: { title: 'قصة', category: 'olive_quran', variants: 3 },
	olive_fact: { title: 'معلومة عن الزيت', category: 'olive_oil', variants: 3 },
} as const;

let fonts = '';
function fontCss() {
	if (fonts) return fonts;
	const face = (family: string, weight: number, file: string, range = '') => `@font-face{font-family:"${family}";font-weight:${weight};src:url(data:font/woff2;base64,${readFileSync(assetPath(`fonts/${file}.woff2`)).toString('base64')}) format("woff2");${range}}`;
	const latin = 'unicode-range:U+0000-00FF,U+2010-2027;';
	fonts = [face('CsQuran', 400, 'amiri-quran-arabic-400-normal'), face('amiri', 400, 'amiri-arabic-400-normal'), face('amiri', 700, 'amiri-arabic-700-normal'), face('tajawal', 500, 'tajawal-arabic-500-normal'), face('tajawal', 700, 'tajawal-arabic-700-normal'), face('messiri', 500, 'el-messiri-arabic-500-normal'), face('messiri', 700, 'el-messiri-arabic-700-normal'), face('CsLatin', 500, 'tajawal-latin-500-normal', latin), face('CsLatin', 700, 'tajawal-latin-700-normal', latin)].join('');
	return fonts;
}
export const esc = (t: string) => String(t || '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

/** Words on screen come in small groups, broken at punctuation. */
export function chunks<T extends { text: string }>(words: T[], size = 5): T[][] {
	const out: T[][] = [];
	let now: T[] = [];
	for (const w of words) { now.push(w); if (now.length >= size || (now.length >= 3 && /[.،؟!:]$/.test(w.text))) { out.push(now); now = []; } }
	if (now.length === 1 && out.length && out[out.length - 1].length <= size) out[out.length - 1].push(...now);
	else if (now.length) out.push(now);
	return out;
}

const star = (c: string, w = 1.2) => `<svg viewBox="-50 -50 100 100"><g fill="none" stroke="${c}" stroke-width="${w}"><rect x="-32" y="-32" width="64" height="64"/><rect x="-32" y="-32" width="64" height="64" transform="rotate(45)"/><circle r="22"/></g></svg>`;
const branch = (c: string) => `<svg viewBox="0 0 200 60"><path d="M4 40C60 18 130 16 196 30" fill="none" stroke="${c}" stroke-width="2"/>${[24, 54, 84, 114, 144, 172].map((x, i) => `<ellipse cx="${x}" cy="${i % 2 ? 14 : 44}" rx="14" ry="5" transform="rotate(${i % 2 ? -32 : 28} ${x} ${i % 2 ? 14 : 44})" fill="${c}"/>`).join('')}</svg>`;

/** The picture behind the text when a scene has no clip. */
export function backdrop(look: RenderLook) {
	const { olive, cream, gold, ink } = look.colors;
	const sets: Record<string, string[]> = {
		quran_word: [`radial-gradient(120% 70% at 50% 35%,${olive},${ink})`, `linear-gradient(170deg,${ink},${olive} 85%)`, `radial-gradient(90% 60% at 50% 100%,${gold}55,${ink})`],
		sunnah_minute: [`linear-gradient(180deg,${cream},#dfd2b3)`, `linear-gradient(200deg,#efe5cc,${gold}88)`, `linear-gradient(180deg,${olive},#3c4620)`],
		story: [`linear-gradient(180deg,#e8dab9,#b8a274)`, `linear-gradient(160deg,${ink},#5b4c2c)`, `linear-gradient(200deg,#c9b485,${olive})`],
		olive_fact: [`linear-gradient(155deg,${olive} 50%,${gold} 50.2%)`, `radial-gradient(80% 50% at 50% 70%,${gold},${olive})`, `linear-gradient(180deg,${gold},#8d6f24)`],
	};
	return (sets[look.template] || sets.story)[look.variant % 3];
}

/**
 * One frame, 1080x1920. Text stays between y=250 and y=1430 and 150px from the sides,
 * clear of the buttons and captions that TikTok, Reels and Facebook draw over a video.
 */
export function frameHtml(scene: RenderScene, look: RenderLook, o: { index: number; total: number; chunk: number; background?: string | null }) {
	const { olive, cream, gold, ink } = look.colors;
	const v = look.variant % 3;
	const group = chunks(scene.words)[o.chunk] || [];
	const place = { quran_word: ['center', 'center', 'end'], sunnah_minute: ['end', 'center', 'start'], story: ['end', 'start', 'center'], olive_fact: ['start', 'end', 'center'] }[look.template]?.[v] || 'center';
	const card = look.template === 'sunnah_minute' || (['olive_fact', 'quran_word'].includes(look.template) && v === 1);
	const fg = card ? ink : cream;
	const size = scene.show ? 58 : 82;
	const wordsHtml = group.map((w, i) => `<span class="w" data-i="${i}">${esc(w.text)}</span>`).join(' ');
	const showSize = scene.show.length > 60 ? 68 : scene.show.length > 28 ? 84 : 108;
	const ayahSize = scene.ayah ? (scene.ayah.body.length > 420 ? 44 : scene.ayah.body.length > 240 ? 51 : scene.ayah.body.length > 120 ? 68 : 84) : 0;
	const head = look.template === 'sunnah_minute' ? `<div class="bar"><i style="width:${Math.round(((o.index + 1) / o.total) * 100)}%"></i></div>` : look.template === 'story' ? `<div class="deco branch">${branch(gold)}</div>` : look.template === 'quran_word' ? `<div class="deco star">${star(gold)}</div>` : `<div class="deco drop"><svg viewBox="0 0 60 80"><path d="M30 4C44 28 54 40 54 54a24 24 0 0 1-48 0C6 40 16 28 30 4Z" fill="${v === 2 ? cream : gold}"/></svg></div>`;
	return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><style>${fontCss()}
*{box-sizing:border-box;margin:0}html,body{width:1080px;height:1920px;overflow:hidden;background:transparent}
body{font-family:"${look.font}","CsLatin",sans-serif;color:${fg};position:relative;${o.background ? `background:${o.background};background-size:cover;background-position:center` : ''}}
.scrim{position:absolute;inset:0;background:${card ? `linear-gradient(180deg,${ink}66,transparent 25%,transparent 60%,${ink}88)` : `linear-gradient(180deg,${ink}c4,${ink}9e 30%,${ink}a8 70%,${ink}d6)`}}
.brand{position:absolute;top:170px;inset-inline:150px;text-align:center;font-size:34px;font-weight:700;color:${cream};text-shadow:0 2px 10px ${ink}}
.brand img{height:64px;vertical-align:middle;margin-inline-end:16px}
.box{position:absolute;top:250px;bottom:490px;left:150px;right:150px;display:flex;flex-direction:column;align-items:center;justify-content:${place};text-align:center;gap:38px}
.inner{display:flex;flex-direction:column;align-items:center;gap:36px;width:100%;${card ? `background:${cream}f2;border-radius:${v === 1 ? '56px' : '20px'};padding:56px 48px;box-shadow:0 20px 60px ${ink}66` : ''}}
.deco svg{display:block}.star svg{width:150px}.branch svg{width:330px}.drop svg{width:86px}
.bar{width:100%;height:12px;border-radius:9px;background:${ink}22;overflow:hidden}.bar i{display:block;height:100%;background:${card ? olive : gold}}
.show{font-weight:700;font-size:${showSize}px;line-height:1.45;color:${card ? olive : gold};text-wrap:balance;${card ? '' : `text-shadow:0 3px 18px ${ink}`}}
.say{font-size:${size}px;font-weight:700;line-height:1.75;min-height:3.5em;text-wrap:balance;${card ? '' : `text-shadow:0 3px 14px ${ink},0 0 3px ${ink}`}}
.w.on{color:${card ? '#8d6f24' : gold}}
.ayah{font-family:"CsQuran","amiri",serif;font-size:${ayahSize}px;line-height:2.25;color:${card ? ink : cream};padding:36px 30px;border-block:3px solid ${gold};width:100%}
.ref{font-size:36px;font-weight:700;color:${card ? olive : gold}}
.src{font-size:29px;font-weight:500;line-height:1.6;color:${card ? `${ink}c0` : `${cream}e0`};${card ? '' : `text-shadow:0 2px 8px ${ink}`}}
/* Clear, and never on top of a verse. */
.demo{position:absolute;top:248px;left:50%;transform:translateX(-50%);font-size:40px;font-weight:700;line-height:1;color:${ink};background:${gold};padding:14px 40px 20px;border-radius:99px}.box.d{top:350px}
</style></head><body><div class="scrim"></div><div class="brand">${look.logo ? `<img src="${look.logo}">` : ''}${esc(look.brand)}</div>
<div class="box${look.watermark ? ' d' : ''}"><div class="inner">${head}${scene.show ? `<div class="show">${esc(scene.show)}</div>` : ''}${scene.ayah ? `<div class="ayah">${esc(scene.ayah.body)}</div><div class="ref">${esc(scene.ayah.label)}</div>` : ''}${group.length ? `<div class="say">${wordsHtml}</div>` : ''}${scene.label && !scene.ayah ? `<div class="src">المصدر: ${esc(scene.label)}</div>` : ''}</div></div>
${look.watermark ? `<div class="demo">${esc(look.watermark)}</div>` : ''}</body></html>`;
}

/** Still pages made from the same text: a single picture or the slides of a carousel (1080x1350). */
export function slideHtml(slide: { title?: string; body?: string; ayah?: { body: string; label: string } | null; foot?: string; index: number; total: number }, look: RenderLook) {
	const { olive, cream, gold, ink } = look.colors;
	const dark = slide.index % 2 === 1;
	const n = (slide.body || '').length;
	return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><style>${fontCss()}
*{box-sizing:border-box;margin:0}body{width:1080px;height:1350px;font-family:"${look.font}","CsLatin",sans-serif;background:${dark ? olive : cream};color:${dark ? cream : ink};display:flex;flex-direction:column;padding:96px 90px 80px;overflow:hidden;position:relative}
.top{display:flex;justify-content:space-between;align-items:center;font-size:32px;font-weight:700;color:${dark ? gold : olive}}.top svg{width:170px;display:block}
.mid{flex:1;display:flex;flex-direction:column;justify-content:center;gap:40px}h1{font-size:${(slide.title || '').length > 40 ? 74 : 96}px;line-height:1.4;text-wrap:balance;color:${dark ? gold : olive}}p{font-size:${n > 200 ? 46 : 56}px;line-height:1.8;font-weight:500}
.ayah{font-family:"CsQuran",serif;font-size:${(slide.ayah?.body || '').length > 200 ? 52 : 72}px;line-height:2.2;text-align:center;border-block:3px solid ${gold};padding:40px 10px}.ref{text-align:center;font-weight:700;font-size:36px;color:${dark ? gold : olive}}
.foot{font-size:28px;opacity:.85;line-height:1.6;display:flex;justify-content:space-between;gap:30px}.demo{position:absolute;top:84px;left:50%;transform:translateX(-50%);font-size:36px;font-weight:700;line-height:1;color:${ink};background:${gold};padding:12px 34px 18px;border-radius:99px}</style></head><body>
<div class="top"><span>${esc(look.brand)}</span>${branch(gold)}</div><div class="mid">${slide.title ? `<h1>${esc(slide.title)}</h1>` : ''}${slide.ayah ? `<div class="ayah">${esc(slide.ayah.body)}</div><div class="ref">${esc(slide.ayah.label)}</div>` : ''}${slide.body ? `<p>${esc(slide.body)}</p>` : ''}</div>
<div class="foot"><span>${esc(slide.foot || '')}</span>${slide.total > 1 ? `<span>${(slide.index + 1).toLocaleString('ar-EG')} من ${slide.total.toLocaleString('ar-EG')}</span>` : ''}</div>${look.watermark ? `<div class="demo">${esc(look.watermark)}</div>` : ''}</body></html>`;
}
