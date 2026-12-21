import { say } from '../lang';
export type SeoCheck = { code: string; ok: boolean; title: string; detail: string };

const decode = (s: string) => s.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const attr = (tag: string, name: string) => decode(tag.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'))?.slice(1).find(x => x !== undefined) || '');

/** Plain checks on the HTML the server returned. It does not run the page's scripts. */
export function inspectSeo(page: { url: string; status: number; body: string; headers: Record<string, string>; bytes: number }, ms: number) {
	const html = page.body.replace(/<!--[\s\S]*?-->/g, '');
	const metas = html.match(/<meta\b[^>]*>/gi) || [];
	const meta = (name: string) => attr(metas.find(m => [attr(m, 'name'), attr(m, 'property')].some(v => v.toLowerCase() === name)) || '', 'content');
	const title = decode(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '');
	const description = meta('description');
	const h1 = (html.match(/<h1\b[^>]*>[\s\S]*?<\/h1>/gi) || []).map(decode).filter(Boolean);
	const images = html.match(/<img\b[^>]*>/gi) || [];
	const noAlt = images.filter(i => !/\balt\s*=/i.test(i)).length;
	const blocked = /noindex/i.test(`${meta('robots')} ${page.headers['x-robots-tag'] || ''}`);
	const words = decode(html.replace(/<(script|style|noscript)\b[\s\S]*?<\/\1>/gi, ' ')).split(' ').filter(Boolean).length;
	const checks: SeoCheck[] = [];
	const add = (code: string, ok: boolean, name: string, good: string, bad: string) => checks.push({ code, ok, title: name, detail: ok ? good : bad });
	add('status', page.status === 200, say('الصفحة بتفتح', 'The page opens'), say('ردت بنجاح.', 'It responded successfully.'), say(`ردت بحالة ${page.status}.`, `It responded with status ${page.status}.`));
	add('https', page.url.startsWith('https://'), say('اتصال آمن', 'Secure connection'), say('شغالة على https.', 'It runs on https.'), say('من غير https، المتصفح هيحذر الزائر.', 'Without https, the browser warns the visitor.'));
	add('index', !blocked, say('مسموح لجوجل يعرضها', 'Google may show it'), say('مفيش منع.', 'Nothing blocks it.'), say('الصفحة نفسها طالبة من جوجل ما يعرضهاش (noindex).', 'The page itself asks Google not to show it (noindex).'));
	add('title', title.length >= 15 && title.length <= 65, say('عنوان الصفحة', 'Page title'), title, title ? say(`طوله ${title.length} حرف. خليه من 15 إلى 65: "${title.slice(0, 100)}"`, `It is ${title.length} characters. Keep it between 15 and 65: "${title.slice(0, 100)}"`) : say('مفيش عنوان.', 'No title.'));
	add('description', description.length >= 50 && description.length <= 170, say('وصف الصفحة', 'Page description'), description, description ? say(`طوله ${description.length} حرف. خليه من 50 إلى 170.`, `It is ${description.length} characters. Keep it between 50 and 170.`) : say('مفيش وصف. اكتب جملتين بيشرحوا العرض.', 'No description. Write two sentences explaining the offer.'));
	add('h1', h1.length === 1, say('عنوان رئيسي واحد', 'One main heading'), h1[0] || '', h1.length ? say(`فيها ${h1.length} عناوين رئيسية. سيب واحد.`, `It has ${h1.length} main headings. Keep one.`) : say('مفيش عنوان رئيسي (H1).', 'No main heading (H1).'));
	add('viewport', Boolean(meta('viewport')), say('جاهزة للموبايل', 'Ready for phones'), say('فيها إعداد الموبايل.', 'It has the phone setting.'), say('ناقصها إعداد viewport، فهتبان صغيرة على الموبايل.', 'It is missing the viewport setting, so it looks tiny on phones.'));
	add('alt', noAlt === 0, say('وصف الصور', 'Picture descriptions'), images.length ? say('كل الصور ليها وصف.', 'Every picture has a description.') : say('مفيش صور في الكود.', 'No pictures in the code.'), say(`${noAlt} صورة من ${images.length} من غير وصف.`, `${noAlt} of ${images.length} pictures have no description.`));
	add('share', Boolean(meta('og:title') && meta('og:image')), say('شكلها لما تتشارك', 'How it looks when shared'), say('فيها عنوان وصورة للمشاركة.', 'It has a share title and picture.'), say('ناقصها عنوان أو صورة المشاركة (Open Graph).', 'It is missing a share title or picture (Open Graph).'));
	add('text', words >= 150, say('كلام كفاية', 'Enough text'), say(`${words} كلمة تقريباً.`, `About ${words} words.`), say(`${words} كلمة بس في كود الصفحة. لو الكلام بيظهر بعد التحميل، جوجل ممكن يتأخر في قرايته.`, `Only ${words} words in the page code. If the text appears after loading, Google may be slow to read it.`));
	add('speed', ms < 3000, say('سرعة الرد', 'Response speed'), say(`${(ms / 1000).toFixed(1)} ثانية من السيرفر بتاعنا.`, `${(ms / 1000).toFixed(1)} seconds from our server.`), say(`${(ms / 1000).toFixed(1)} ثانية من السيرفر بتاعنا. ده بطيء.`, `${(ms / 1000).toFixed(1)} seconds from our server. That is slow.`));
	return { url: page.url, passed: checks.filter(x => x.ok).length, total: checks.length, checks };
}
