import { HttpException } from '@nestjs/common';
import { z } from 'zod';

/** What happened and what to do, in Arabic, ready for the screen. */
export class CsError extends HttpException {
	constructor(readonly code: string, message: string, status = 409, details?: any) {
		super({ code, message, ...(details ? { details } : {}) }, status);
	}
}
export const fail = (code: string, message: string, status = 409, details?: any): never => {
	throw new CsError(code, message, status, details);
};

const NAMES: Record<string, string> = { title: 'العنوان', body: 'النص', url: 'الرابط', narrator: 'الراوي', reference: 'المصدر', grade: 'الدرجة', name: 'الاسم', contact: 'وسيلة التواصل', scheduledAt: 'الميعاد', caption: 'الوصف', surah: 'السورة', ayahFrom: 'رقم الآية', text: 'النص', word: 'الكلمة', spoken: 'النطق' };

/** Every body from outside goes through here before anything is stored. */
export function parse<T extends z.ZodType>(schema: T, body: unknown): z.infer<T> {
	const result = schema.safeParse(body ?? {});
	if (result.success) return result.data as z.infer<T>;
	const issue = result.error.issues[0];
	const field = String(issue?.path?.[issue.path.length - 1] ?? '');
	return fail('bad_input', `راجع خانة ${NAMES[field] || `"${field || 'البيانات'}"`}: القيمة ناقصة أو مش مظبوطة.`, 400, result.error.issues.slice(0, 5).map(i => ({ path: i.path.join('.'), message: i.message })));
}

export const text = (max: number) => z.string().trim().min(1).max(max);
export const maybe = (max: number) => z.string().trim().max(max).nullish().transform(v => v || null);
export const httpUrl = z.string().trim().max(1000).refine(v => /^https?:\/\/[^\s<>"]+$/i.test(v));
export const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(v => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)));
