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
	add('status', page.status === 200, 'الصفحة بتفتح', 'ردت بنجاح.', `ردت بحالة ${page.status}.`);
	add('https', page.url.startsWith('https://'), 'اتصال آمن', 'شغالة على https.', 'من غير https، المتصفح هيحذر الزائر.');
	add('index', !blocked, 'مسموح لجوجل يعرضها', 'مفيش منع.', 'الصفحة نفسها طالبة من جوجل ما يعرضهاش (noindex).');
	add('title', title.length >= 15 && title.length <= 65, 'عنوان الصفحة', title, title ? `طوله ${title.length} حرف. خليه من 15 إلى 65: "${title.slice(0, 100)}"` : 'مفيش عنوان.');
	add('description', description.length >= 50 && description.length <= 170, 'وصف الصفحة', description, description ? `طوله ${description.length} حرف. خليه من 50 إلى 170.` : 'مفيش وصف. اكتب جملتين بيشرحوا العرض.');
	add('h1', h1.length === 1, 'عنوان رئيسي واحد', h1[0] || '', h1.length ? `فيها ${h1.length} عناوين رئيسية. سيب واحد.` : 'مفيش عنوان رئيسي (H1).');
	add('viewport', Boolean(meta('viewport')), 'جاهزة للموبايل', 'فيها إعداد الموبايل.', 'ناقصها إعداد viewport، فهتبان صغيرة على الموبايل.');
	add('alt', noAlt === 0, 'وصف الصور', images.length ? 'كل الصور ليها وصف.' : 'مفيش صور في الكود.', `${noAlt} صورة من ${images.length} من غير وصف.`);
	add('share', Boolean(meta('og:title') && meta('og:image')), 'شكلها لما تتشارك', 'فيها عنوان وصورة للمشاركة.', 'ناقصها عنوان أو صورة المشاركة (Open Graph).');
	add('text', words >= 150, 'كلام كفاية', `${words} كلمة تقريباً.`, `${words} كلمة بس في كود الصفحة. لو الكلام بيظهر بعد التحميل، جوجل ممكن يتأخر في قرايته.`);
	add('speed', ms < 3000, 'سرعة الرد', `${(ms / 1000).toFixed(1)} ثانية من السيرفر بتاعنا.`, `${(ms / 1000).toFixed(1)} ثانية من السيرفر بتاعنا. ده بطيء.`);
	return { url: page.url, passed: checks.filter(x => x.ok).length, total: checks.length, checks };
}
