import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { HttpException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { z } from 'zod';
import { MarketingStore } from '../marketing.store';
import { mergeSettings } from '../logic/settings';
import { SYSTEM } from './prompts';
import { lang, say } from '../lang';

/** USD per million tokens (platform.claude.com pricing page, read 21 Dec 2026). */
const PRICES: Record<string, { input: number; output: number; cacheRead: number }> = {
	'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2 },
	'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1 },
};
/** An unlisted model is counted at the highest known price, so the monthly cap stays safe. */
const FALLBACK_PRICE = { input: 10, output: 50, cacheRead: 1 };
const SEARCH_USD = 0.01;
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

export function usageCost(model: string, usage: any): number {
	const p = PRICES[model] || FALLBACK_PRICE;
	const searches = usage?.server_tool_use?.web_search_requests || 0;
	return (
		((usage?.input_tokens || 0) * p.input +
			(usage?.cache_creation_input_tokens || 0) * p.input * 1.25 +
			(usage?.cache_read_input_tokens || 0) * p.cacheRead +
			(usage?.output_tokens || 0) * p.output) /
			1e6 +
		searches * SEARCH_USD
	);
}

/** What happened + why + what to do, ready for the screen. */
export class MarketingAiError extends HttpException {
	constructor(code: string, message: string, status = 503) {
		super({ code, message }, status);
	}
}

export type AiTask = 'strategy' | 'task';

@Injectable()
export class MarketingAiService {
	private readonly logger = new Logger(MarketingAiService.name);
	private client: Anthropic | null = null;

	constructor(private readonly store: MarketingStore, private readonly config: ConfigService) {}

	configured() {
		return Boolean(this.config.get('ANTHROPIC_API_KEY') || this.config.get('ANTHROPIC_AUTH_TOKEN'));
	}

	model(task: AiTask) {
		return task === 'strategy'
			? this.config.get<string>('MARKETING_AI_STRATEGY_MODEL') || 'claude-opus-5-5'
			: this.config.get<string>('MARKETING_AI_TASK_MODEL') || 'claude-sonnet-5-5';
	}

	async usage(workspaceId: string) {
		const [row] = await this.store.sql(
			`SELECT COALESCE(SUM(cost_usd), 0)::float AS cost_usd, COUNT(*)::int AS calls, COALESCE(SUM(input_tokens + output_tokens + cache_read_tokens), 0)::int AS tokens
			 FROM mkt_ai_usage WHERE workspace_id = $1 AND created_at >= date_trunc('month', now())`,
			[workspaceId],
		);
		const byPurpose = await this.store.sql(
			`SELECT purpose, COUNT(*)::int AS calls, SUM(cost_usd)::float AS cost_usd FROM mkt_ai_usage
			 WHERE workspace_id = $1 AND created_at >= date_trunc('month', now()) GROUP BY purpose ORDER BY 3 DESC`,
			[workspaceId],
		);
		return { costUsd: Number(row.cost_usd), calls: row.calls, tokens: row.tokens, byPurpose };
	}

	private async assertReady(workspace: any) {
		if (!this.configured()) throw new MarketingAiError('ai_not_configured', say('المساعد مش متوصل، لأن مفتاح Claude مش موجود على السيرفر. ضيف ANTHROPIC_API_KEY في ملف .env وشغّل السيرفر تاني، أو جرّب المشروع التجريبي.', 'The assistant is not connected because the Claude key is not on the server. Add ANTHROPIC_API_KEY to the .env file and restart the server, or try the practice project.'));
		const cap = mergeSettings(workspace.settings).aiMonthlyCapUsd;
		const { costUsd } = await this.usage(workspace.id);
		if (costUsd >= cap) throw new MarketingAiError('ai_cap_reached', say(`وصلت لسقف المساعد الشهري (${cap}$). زوّد السقف من الإعدادات أو استنى أول الشهر.`, `You reached the assistant's monthly cap ($${cap}). Raise it in settings or wait for the new month.`), 402);
	}

	private async request(workspace: any, purpose: string, params: any) {
		this.client ||= new Anthropic({ timeout: 10 * 60_000 });
		let message: any;
		try {
			message = await this.client.beta.messages
				.stream({ ...params, system: [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } }, ...(lang() === 'en' ? [{ type: 'text', text: 'The owner reads this page in English. Write every value in plain, simple English instead of Arabic, and start any forecast with "Estimate:".' }] : [])], betas: [FALLBACK_BETA], fallbacks: 'default' } as any)
				.finalMessage();
		} catch (error) {
			throw this.explain(error);
		}
		await this.store.insert('mkt_ai_usage', {
			workspace_id: workspace.id,
			purpose,
			model: String(message.model || params.model).slice(0, 60),
			input_tokens: (message.usage?.input_tokens || 0) + (message.usage?.cache_creation_input_tokens || 0),
			output_tokens: message.usage?.output_tokens || 0,
			cache_read_tokens: message.usage?.cache_read_input_tokens || 0,
			searches: message.usage?.server_tool_use?.web_search_requests || 0,
			cost_usd: usageCost(message.model || params.model, message.usage).toFixed(6),
		});
		if (message.stop_reason === 'refusal') throw new MarketingAiError('ai_refused', say('المساعد رفض يكتب الجزء ده. غيّر صياغة الطلب وجرّب تاني.', 'The assistant declined to write this part. Rephrase the request and try again.'), 422);
		if (message.stop_reason === 'max_tokens') throw new MarketingAiError('ai_too_long', say('الرد كان أطول من المسموح واتقطع. جرّب تاني بطلب أصغر.', 'The answer was too long and got cut off. Try again with a smaller request.'), 502);
		return message;
	}

	private explain(error: any) {
		if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError)
			return new MarketingAiError('ai_key_rejected', say('Claude رفض المفتاح. راجع ANTHROPIC_API_KEY في ملف .env.', 'Claude refused the key. Check ANTHROPIC_API_KEY in the .env file.'));
		if (error instanceof Anthropic.RateLimitError) return new MarketingAiError('ai_busy', say('في طلبات كتير على المساعد دلوقتي. استنى دقيقة وجرّب تاني.', 'The assistant is busy right now. Wait a minute and try again.'), 429);
		if (error instanceof Anthropic.APIError) {
			this.logger.warn(`Claude request failed: ${error.status} ${error.message}`);
			if (/credit balance/i.test(error.message)) return new MarketingAiError('ai_no_credit', say('رصيد Claude خلص. اشحن الرصيد من Claude Console وجرّب تاني.', 'The Claude credit ran out. Top it up in the Claude Console and try again.'), 402);
			return new MarketingAiError('ai_failed', say('المساعد ما ردش. جرّب تاني بعد شوية.', 'The assistant did not answer. Try again shortly.'), 502);
		}
		this.logger.error(`Claude request failed: ${error?.message}`);
		return new MarketingAiError('ai_failed', say('المساعد ما ردش. جرّب تاني بعد شوية.', 'The assistant did not answer. Try again shortly.'), 502);
	}

	/** Only the JSON shape. Answers are validated below, so a bad one can be asked again. */
	private format(schema: z.ZodType) {
		const { type, schema: shape } = betaZodOutputFormat(schema as any) as any;
		return { type, schema: shape };
	}

	private text(message: any) {
		return (message.content || []).filter((b: any) => b.type === 'text').map((b: any) => b.text).join('');
	}

	/** One answer in a fixed shape. Asks once more, naming the mistake, when the answer breaks a rule. */
	async json<T extends z.ZodType>(
		workspace: any,
		input: { purpose: string; task: AiTask; schema: T; prompt: string; maxTokens?: number; effort?: 'low' | 'medium' | 'high'; check?: (value: any) => string | null },
	): Promise<z.infer<T>> {
		await this.assertReady(workspace);
		let correction = '';
		for (let attempt = 0; attempt < 2; attempt++) {
			const message = await this.request(workspace, input.purpose, {
				model: this.model(input.task),
				max_tokens: input.maxTokens || 16000,
				output_config: { effort: input.effort || 'medium', format: this.format(input.schema) },
				messages: [{ role: 'user', content: input.prompt + correction }],
			});
			let problem: string | null;
			try {
				const parsed = input.schema.safeParse(JSON.parse(this.text(message)));
				if (parsed.success) {
					problem = input.check?.(parsed.data) || null;
					if (!problem) return parsed.data as z.infer<T>;
				} else problem = parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ').slice(0, 500);
			} catch {
				problem = 'the answer was not valid JSON';
			}
			this.logger.warn(`Claude answer for ${input.purpose} was rejected: ${problem}`);
			correction = `\n\nYour previous answer was rejected because: ${problem}. Answer again and fix that.`;
		}
		throw new MarketingAiError('ai_bad_answer', say('رد المساعد طلع ناقص مرتين. جرّب تاني.', 'The assistant\'s answer was incomplete twice. Try again.'), 502);
	}

	/** Web research. Returns notes plus only the links the search really returned. */
	async search(workspace: any, purpose: string, prompt: string, maxUses = 8) {
		await this.assertReady(workspace);
		const messages: any[] = [{ role: 'user', content: prompt }];
		const urls = new Map<string, string>();
		let notes = '';
		for (let turn = 0; turn < 5; turn++) {
			const message = await this.request(workspace, purpose, {
				model: this.model('strategy'),
				max_tokens: 16000,
				output_config: { effort: 'medium' },
				tools: [{ type: 'web_search_20260318', name: 'web_search', max_uses: maxUses }],
				messages,
			});
			for (const block of message.content || []) {
				if (block.type === 'web_search_tool_result' && Array.isArray(block.content)) for (const r of block.content) if (r.url) urls.set(r.url, r.title || r.url);
				if (block.type === 'text') for (const c of block.citations || []) if (c.url) urls.set(c.url, c.title || c.url);
			}
			notes += this.text(message);
			if (message.stop_reason !== 'pause_turn') break;
			messages.push({ role: 'assistant', content: message.content });
		}
		return { notes, urls: [...urls].map(([url, title]) => ({ url, title })) };
	}
}
