import { z } from 'zod';

/** Shapes the AI must answer in. Numbers about results never come from here: code computes them. */
export const TABS = ['home', 'project', 'plan', 'content', 'campaigns', 'results', 'leads', 'connect', 'learn'] as const;

export const briefSchema = z.object({
	product: z.string().max(200).default(''),
	what: z.string().max(1500).default(''),
	buyer: z.string().max(1500).default(''),
	priceMinor: z.number().int().min(0).max(1e11).nullable().default(null),
	costMinor: z.number().int().min(0).max(1e11).nullable().default(null),
	country: z.string().max(200).default(''),
	countryCodes: z.array(z.string().regex(/^[A-Z]{2}$/)).max(10).default([]),
	monthlyBudgetMinor: z.number().int().min(0).max(1e11).nullable().default(null),
	saleHappensOn: z.enum(['site', 'chat', 'call', 'meeting']).nullable().default(null),
	saleLink: z.string().max(500).default(''),
	assets: z.array(z.enum(['facebook', 'instagram', 'site', 'ads', 'none'])).default([]),
	proof: z.string().max(1500).default(''),
	tone: z.enum(['egyptian', 'fusha']).default('egyptian'),
});
export type Brief = z.infer<typeof briefSchema>;

export const researchSchema = z.object({
	items: z.array(
		z.object({
			kind: z.enum(['competitor', 'pain', 'objection']),
			title: z.string(),
			body: z.string(),
			source_url: z.string().nullable(),
		}),
	),
});

export const adAnalysisSchema = z.object({
	hook: z.string(),
	promise: z.string(),
	proof: z.string(),
	weakness: z.string(),
	idea_for_us: z.string(),
});

const reason = z.object({ name: z.string(), why: z.string() });
export const strategySchema = z.object({
	summary: z.string(),
	persona: z.object({ label: z.string(), who: z.string(), pains: z.array(z.string()), wants: z.array(z.string()), objections: z.array(z.string()) }),
	promise: z.string(),
	offer: z.object({ headline: z.string(), includes: z.array(z.string()), next_step: z.string() }),
	channels: z.object({ chosen: z.array(reason), later: z.array(reason) }),
	funnel: z.array(z.object({ stage: z.string(), what: z.string(), metric: z.string() })),
	budget: z.object({ note: z.string(), split: z.array(z.object({ name: z.string(), pct: z.number(), why: z.string() })) }),
	target: z.object({ metric: z.string(), value: z.string(), assumption: z.string() }),
	plan: z.array(z.object({ day: z.number(), title: z.string(), detail: z.string(), tab: z.enum(TABS) })),
});
export type Strategy = z.infer<typeof strategySchema>;
export const STRATEGY_PARTS = ['summary', 'persona', 'promise', 'offer', 'channels', 'funnel', 'budget', 'target', 'plan'] as const;
export type StrategyPart = (typeof STRATEGY_PARTS)[number];

export const CONTENT_KINDS = ['ad_copy', 'post', 'video_script', 'image_brief', 'landing', 'whatsapp', 'email'] as const;
export const contentSchema = z.object({
	items: z.array(
		z.object({
			kind: z.enum(CONTENT_KINDS),
			angle: z.string(),
			title: z.string(),
			body: z.string(),
			headline: z.string().nullable(),
			cta: z.string().nullable(),
			scenes: z.array(z.object({ seconds: z.string(), visual: z.string(), voice: z.string() })).nullable(),
		}),
	),
});
export type ContentDraft = z.infer<typeof contentSchema>['items'][number];

export const answerSchema = z.object({ answer: z.string(), next_step: z.string().nullable(), tab: z.enum(TABS).nullable() });
export const replySchema = z.object({ replies: z.array(z.object({ label: z.string(), text: z.string() })) });
export const reportSchema = z.object({ headline: z.string(), what_happened: z.array(z.string()), why: z.array(z.string()), next_week: z.array(z.string()), lesson: z.string() });

/** What the model must respect beyond the JSON shape. Returns the problem, or null. */
export function strategyProblem(s: Partial<Strategy>): string | null {
	if (s.channels && (s.channels.chosen.length < 1 || s.channels.chosen.length > 2)) return 'choose 1 or 2 channels';
	if (s.budget && Math.abs(s.budget.split.reduce((sum, part) => sum + part.pct, 0) - 100) > 1) return 'the budget split must add up to 100';
	if (s.plan) {
		const days = new Set(s.plan.map(p => p.day));
		if (s.plan.some(p => !Number.isInteger(p.day) || p.day < 1 || p.day > 30)) return 'plan days must be whole numbers from 1 to 30';
		if (days.size < 30) return 'the plan must have a task for each of the 30 days';
	}
	return null;
}
