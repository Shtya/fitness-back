import { ProviderError } from './types';

type Options = { method?: string; headers?: Record<string, string>; body?: any; timeoutMs?: number; tries?: number; /** A repeated send could act twice. */ once?: boolean; max?: number };

/** One place for timeouts, a small number of retries, and plain Arabic errors. Keys never reach a message or a log. */
export async function call(service: string, url: string, o: Options = {}): Promise<Response> {
	const tries = o.once ? 1 : o.tries ?? 3;
	for (let attempt = 1; ; attempt++) {
		let response: Response;
		try {
			response = await fetch(url, { method: o.method || 'GET', headers: o.headers, body: o.body, signal: AbortSignal.timeout(o.timeoutMs ?? 20_000), redirect: 'follow' } as any);
		} catch (error: any) {
			if (attempt < tries) { await wait(attempt); continue; }
			const refused = /ECONNREFUSED|ENOTFOUND|EAI_AGAIN/.test(String(error?.cause?.code || ''));
			throw new ProviderError(service, error?.name === 'TimeoutError' ? `${service} اتأخر في الرد. جرّب تاني بعد شوية.` : `مش قادرين نوصل لـ${service}. اتأكد إن السيرفر عليه إنترنت وجرّب تاني.`, { retry: true, uncertain: !refused });
		}
		if (response.ok) return response;
		const again = response.status === 429 || response.status >= 500;
		const pause = Number(response.headers.get('retry-after')) || 0;
		if (again && attempt < tries && pause <= 15) { await wait(attempt, pause); continue; }
		const body = (await response.text().catch(() => '')).slice(0, 2000);
		throw new ProviderError(service, explain(service, response.status, body), { retry: again, uncertain: Boolean(o.once) && response.status >= 500, status: response.status });
	}
}
const wait = (attempt: number, seconds = 0) => new Promise(done => setTimeout(done, seconds ? seconds * 1000 : attempt * 700));

function explain(service: string, status: number, body: string) {
	if (/quota_exceeded|insufficient_credits|credit/i.test(body)) return `رصيد ${service} خلص. اشحنه من حسابك وجرّب تاني.`;
	// Meta answers 400 for almost everything and puts the reason inside.
	const meta = /^(Facebook|Instagram)$/.test(service) ? (() => { try { return JSON.parse(body).error; } catch { return null; } })() : null;
	if (meta?.code === 190) return 'التوكن بتاع Facebook انتهى أو اتلغى. اعمل واحد جديد وحطه من المفاتيح.';
	if ([10, 200, 283].includes(meta?.code)) return `التوكن ناقصه صلاحية النشر على ${service}. اعمله تاني واختار كل الصلاحيات المكتوبة جنب الخانة.`;
	if (meta && status < 500 && status !== 429) return `${service} رفض الطلب: ${String(meta.error_user_msg || meta.message || status).slice(0, 220)}`;
	if (status === 401 || status === 403) return `${service} رفض المفتاح، أو المفتاح ناقصه صلاحية. راجعه من المفاتيح.`;
	if (status === 402) return `${service} محتاج اشتراك أو رصيد عشان ينفذ الطلب ده.`;
	if (status === 404) return `العنصر المطلوب مش موجود على ${service}.`;
	if (status === 429) return `وصلنا لحد الطلبات على ${service}. استنى شوية وجرّب تاني.`;
	if (status >= 500) return `${service} عنده مشكلة دلوقتي. جرّب تاني بعد شوية.`;
	return `${service} رفض الطلب (${status}). راجع البيانات وجرّب تاني.`;
}
