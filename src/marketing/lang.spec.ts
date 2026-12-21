import { briefSchema, strategyProblem, strategySchema } from './ai/schemas';
import { templateStrategy } from './ai/template';
import { langFrom, say, withLang } from './lang';
import { checkContent } from './logic/content-check';

describe('marketing language', () => {
	it('speaks Arabic by default and English inside an English request', () => {
		expect(say('أهلاً', 'Hello')).toBe('أهلاً');
		expect(withLang('en', () => say('أهلاً', 'Hello'))).toBe('Hello');
		expect(langFrom('en-GB')).toBe('en');
		expect(langFrom(undefined)).toBe('ar');
	});

	it('keeps the language across awaits and reads it when the check runs, not when the file loads', async () => {
		const message = await withLang('en', async () => {
			await new Promise(r => setTimeout(r, 1));
			return checkContent({ kind: 'post', title: 'x', body: '' })[0].message;
		});
		expect(message).toBe('The text is empty.');
	});

	it.each(['ar', 'en'] as const)('builds a valid 30-day starter plan in %s', lang => {
		const plan = withLang(lang, () => strategySchema.parse(templateStrategy(briefSchema.parse({ product: 'X', saleHappensOn: 'site' }))));
		expect(strategyProblem(plan)).toBeNull();
		expect(plan.plan).toHaveLength(30);
	});
});
