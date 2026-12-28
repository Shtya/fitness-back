import { Injectable } from '@nestjs/common';
import { openAsBlob, statSync } from 'fs';
import { basename } from 'path';
import { SettingsService } from '../settings.service';
import { call } from './http';
import { ProviderError, PublishProvider, RemotePost } from './types';

const NAME = 'Buffer';
const b64 = (v: string) => Buffer.from(v).toString('base64');

/** Official GraphQL API (developers.buffer.com), read December 2026. */
@Injectable()
export class BufferProvider implements PublishProvider {
	/** isAiGenerated exists in the TikTok and Instagram metadata only. */
	aiLabel = { tiktok: true, instagram: true, facebook: false };
	constructor(private readonly settings: SettingsService) {}
	private key() { return this.settings.env('BUFFER_API_KEY'); }
	health() { return { name: 'publish', label: 'Buffer (النشر)', live: Boolean(this.key()), keyName: 'BUFFER_API_KEY', note: this.key() ? 'نشر حقيقي بعد الموافقتين' : 'نشر وهمي: مفيش حاجة بتنزل فعلًا' }; }

	private async gql(query: string, variables: any = {}, once = false): Promise<any> {
		const r: any = await (await call(NAME, this.settings.env('BUFFER_BASE_URL') || 'https://api.buffer.com', { method: 'POST', once, timeoutMs: 45_000, headers: { Authorization: `Bearer ${this.key()}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ query, variables }) })).json();
		if (r.errors?.length) {
			const code = r.errors[0]?.extensions?.code;
			if (code === 'UNAUTHORIZED' || code === 'FORBIDDEN') throw new ProviderError(NAME, 'Buffer رفض المفتاح، أو المفتاح ناقصه صلاحية.');
			if (code === 'RATE_LIMIT_EXCEEDED') throw new ProviderError(NAME, 'وصلنا لحد الطلبات على Buffer. استنى شوية.', { retry: true });
			throw new ProviderError(NAME, `Buffer رد بخطأ: ${String(r.errors[0]?.message || '').slice(0, 200)}`, { retry: code === 'UNEXPECTED', uncertain: once && code === 'UNEXPECTED' });
		}
		return r.data;
	}

	async test() {
		if (!this.key()) return { ok: false, message: 'مفيش مفتاح على السيرفر. النشر وهمي، والنشر اليدوي متاح.' };
		const { channels } = await this.channels();
		const names = channels.map(c => c.service);
		const missing = ['tiktok', 'facebook', 'instagram'].filter(p => !names.includes(p));
		return { ok: true, message: missing.length ? `متصل، بس الحسابات دي مش مربوطة على Buffer: ${missing.join('، ')}` : 'متصل، والتلات حسابات موجودين.' };
	}

	async channels() {
		if (!this.key()) return { organizationId: 'demo', channels: ['tiktok', 'facebook', 'instagram'].map(s => ({ id: `demo-${s}`, name: 'حساب تجريبي', service: s, type: 'demo' })) };
		const a = await this.gql(`query { account { organizations { id name } } }`);
		const organizationId = this.settings.env('BUFFER_ORGANIZATION_ID') || a.account?.organizations?.[0]?.id;
		if (!organizationId) throw new ProviderError(NAME, 'مفيش مساحة عمل على حساب Buffer ده.');
		const r = await this.gql(`query Channels($o: OrganizationId!) { channels(input: { organizationId: $o }) { id name service type } }`, { o: organizationId });
		return { organizationId, channels: r.channels || [] };
	}

	async upload({ file, organizationId }: { file: string; organizationId: string }) {
		const size = statSync(file).size;
		if (size > 100 * 1024 * 1024) throw new ProviderError(NAME, 'الفيديو أكبر من 100 ميجا. قلل مدته أو انشره بإيدك.');
		const r: any = await (await call(NAME, this.settings.env('BUFFER_UPLOAD_URL') || 'https://uploads.buffer.com/uploads', {
			method: 'POST', tries: 2, timeoutMs: 180_000, body: await openAsBlob(file),
			headers: { Authorization: `Bearer ${this.key()}`, 'Tus-Resumable': '1.0.0', 'Content-Type': 'application/offset+octet-stream', 'Upload-Length': String(size), 'Upload-Metadata': `filename ${b64(basename(file))},organizationId ${b64(organizationId)}` },
		})).json();
		if (!r?.id) throw new ProviderError(NAME, 'Buffer استلم الفيديو بس ماردّش برقمه. جرّب تاني.', { retry: true });
		return r.id as string;
	}

	async publish(i: { platform: string; channelId: string; caption: string; assetId: string; coverMs: number; dueAt: Date | null; aiLabel: boolean }) {
		const metadata = i.platform === 'tiktok' ? { tiktok: { isAiGenerated: i.aiLabel } } : i.platform === 'instagram' ? { instagram: { type: 'reel', shouldShareToFeed: true, isAiGenerated: i.aiLabel } } : { facebook: { type: 'reel' } };
		const video: any = { id: i.assetId, ...(i.platform === 'facebook' ? {} : { metadata: { thumbnailOffset: i.coverMs } }) };
		const send = () => this.gql(`mutation Create($input: CreatePostInput!) { createPost(input: $input) { __typename ... on PostActionSuccess { post { id } } ... on MutationError { message } } }`, {
			input: { text: i.caption, channelId: i.channelId, schedulingType: 'automatic', aiAssisted: true, assets: [{ video }], metadata, ...(i.dueAt ? { mode: 'customScheduled', dueAt: i.dueAt.toISOString() } : { mode: 'shareNow' }) },
		}, true);
		let r = await send();
		// Buffer's free plan has no chosen cover. A clear refusal about it is sent again without one.
		if (r.createPost?.__typename === 'InvalidInputError' && video.metadata && /thumbnail|cover/i.test(r.createPost.message || '')) { delete video.metadata; r = await send(); }
		const id = r.createPost?.post?.id;
		if (!id) throw new ProviderError(NAME, `Buffer رفض البوست: ${String(r.createPost?.message || 'من غير سبب').slice(0, 250)}`, { uncertain: ['UnexpectedError', 'RestProxyError'].includes(r.createPost?.__typename) });
		return id as string;
	}

	async findSame(i: { organizationId: string; channelId: string; caption: string; since: Date }) {
		const r = await this.gql(`query Same($input: PostsInput!) { posts(first: 50, input: $input) { edges { node { id text createdAt } } } }`, { input: { organizationId: i.organizationId, filter: { channelIds: [i.channelId] }, sort: [{ field: 'createdAt', direction: 'desc' }] } });
		const same = (r.posts?.edges || []).map((e: any) => e.node).find((n: any) => String(n.text || '').trim() === i.caption.trim() && Date.parse(n.createdAt) >= i.since.getTime() - 60_000);
		return same?.id || null;
	}

	async status(remoteId: string): Promise<RemotePost> {
		const { post } = await this.gql(`query One($id: PostId!) { post(input: { id: $id }) { id status externalLink error { message } metrics { type value } } }`, { id: remoteId });
		return { id: post.id, status: ['scheduled', 'sending', 'sent', 'error'].includes(post.status) ? post.status : 'other', url: post.externalLink || null, error: post.error?.message || null, metrics: post.metrics ? Object.fromEntries(post.metrics.map((m: any) => [m.type, Number(m.value)])) : null };
	}

	async cancel(remoteId: string) {
		const r = await this.gql(`mutation Del($id: PostId!) { deletePost(input: { id: $id }) { ... on DeletePostSuccess { id } ... on MutationError { message } } }`, { id: remoteId });
		if (!r.deletePost?.id) throw new ProviderError(NAME, `Buffer ماقدرش يلغي البوست: ${String(r.deletePost?.message || '').slice(0, 200)}. ادخل Buffer وامسحه بإيدك.`);
	}
}
