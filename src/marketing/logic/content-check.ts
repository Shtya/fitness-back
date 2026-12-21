import { say } from '../lang';
/** Checks before a piece may be approved. Blocks what the rules forbid and warns about the rest. */
export type CheckResult = { level: 'block' | 'warn'; code: string; message: string };

const BLOCK = (): [string, RegExp, string][] => [
	['guarantee', /(مضمون(ة)?\s*(100|١٠٠)|ضمان\s*(100|١٠٠)|(نتيجة|نتايج|نتائج)\s*مضمونة|guaranteed results?|100% guaranteed)/i, say('وعد بنتيجة مضمونة. اكتب اللي تقدر تثبته بس.', 'Promises a guaranteed result. Write only what you can prove.')],
	['personal_attribute', /((هل )?(أنت|انت|إنت) (سمين|تخين|مدين|مديون|مريض|مطلق|مكتئب)|are you (fat|depressed|in debt|overweight))/i, say('الجملة بتلمّح لصفة شخصية في القارئ، وده ممكن يترفض في ميتا.', 'The sentence hints at a personal trait of the reader, which Meta may reject.')],
	['fake_review', /((عميلنا|عميلتنا|رأي (عميل|عميلة))[^\n]{0,40}(قال|قالت|بيقول|بتقول|:)|testimonial)/i, say('شكلها رأي عميل. لو مش رأي حقيقي معاك إثباته، امسحها.', 'This looks like a customer review. If it is not a real one you can prove, delete it.')],
	['placeholder', /(\[[^\]\n]{2,60}\]|xxx+|lorem ipsum)/i, say('في مكان لسه فاضي بين أقواس. املاه الأول.', 'There is a blank left between brackets. Fill it in first.')],
];
const WARN = (): [string, RegExp, string][] => [
	['urgency', /(آخر فرصة|الكمية محدودة|لفترة محدودة|باقي \d+|last chance|limited stock)/i, say('كلام استعجال. سيبه بس لو حقيقي.', 'Urgency wording. Keep it only if it is true.')],
	['superlative', /(رقم ?(1|١)|الأفضل في|أفضل [^\n]{0,20} في مصر|best in the world|#1)/i, say('ادعاء إنك الأفضل. محتاج دليل.', 'Claims to be the best. That needs proof.')],
	['before_after', /(قبل وبعد|before and after|before\/after)/i, say('صور "قبل وبعد" بتترفض كتير في إعلانات الصحة والجسم.', '"Before and after" pictures are often rejected in health and body ads.')],
];

export function checkContent(item: { kind: string; title: string; body: string; meta?: any }): CheckResult[] {
	const body = String(item.body || '');
	const text = [item.title, body, item.meta?.headline, item.meta?.cta].filter(Boolean).join('\n');
	const out: CheckResult[] = [];
	if (!body.trim()) out.push({ level: 'block', code: 'empty', message: say('النص فاضي.', 'The text is empty.') });
	for (const [code, re, message] of BLOCK()) if (re.test(text)) out.push({ level: 'block', code, message });
	for (const [code, re, message] of WARN()) if (re.test(text)) out.push({ level: 'warn', code, message });
	if (item.kind === 'ad_copy' && body.length > 600) out.push({ level: 'warn', code: 'long', message: say('النص طويل. أول سطرين بس اللي بيبانوا قبل "المزيد".', 'The text is long. Only the first two lines show before "See more".') });
	if (['ad_copy', 'post', 'whatsapp', 'email'].includes(item.kind) && !item.meta?.cta) out.push({ level: 'warn', code: 'no_cta', message: say('مفيش خطوة واضحة يعملها القارئ.', 'There is no clear next step for the reader.') });
	return out;
}

/** draft → review → approved → scheduled → published. Editing the text always returns it to draft. */
const NEXT: Record<string, string[]> = {
	draft: ['review'],
	review: ['draft', 'approved'],
	approved: ['draft', 'scheduled', 'published'],
	scheduled: ['approved', 'published'],
	published: [],
};
export const canMove = (from: string, to: string) => (NEXT[from] || []).includes(to);
