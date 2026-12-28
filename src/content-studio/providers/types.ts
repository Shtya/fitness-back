import type { z } from 'zod';

/** Every outside service sits behind one of these, so any of them can be swapped on its own. */
export type Health = { name: string; label: string; live: boolean; keyName: string; note: string };
export type Test = { ok: boolean; message: string };

export interface AIProvider {
	health(): Health;
	test(): Promise<Test>;
	json<T extends z.ZodType>(input: { action: string; schema: T; system: string; prompt: string; demo: () => z.infer<T>; ideaId?: string | null }): Promise<{ value: z.infer<T>; model: string; demo: boolean }>;
}
export type VoiceSettings = { stability: number; similarity: number; style: number; speed: number };
export type Alignment = { characters: string[]; starts: number[]; ends: number[] };
export interface VoiceProvider {
	health(): Health;
	test(): Promise<Test>;
	voices(): Promise<{ id: string; name: string; labels: Record<string, string>; previewUrl: string | null; demo: boolean }[]>;
	models(): Promise<{ id: string; name: string; arabic: boolean }[]>;
	price(chars: number, model: string): number;
	speak(input: { text: string; voiceId: string; model: string; settings: VoiceSettings; ideaId?: string | null }): Promise<{ audio: Buffer; ext: string; alignment: Alignment | null; demo: boolean }>;
}
export type MediaHit = { provider: string; externalId: string; kind: 'video' | 'image'; title: string; preview: string; width: number; height: number; durationMs: number | null; author: string; pageUrl: string; license: string; downloadUrl: string; demo: boolean };
export interface MediaProvider {
	health(): Health;
	test(): Promise<Test>;
	search(input: { query: string; kind: 'video' | 'image'; page: number }): Promise<MediaHit[]>;
	/** Looks the item up again on the provider: a download address is never taken from the browser. */
	find(externalId: string, kind: 'video' | 'image'): Promise<MediaHit>;
	download(hit: MediaHit): Promise<Buffer>;
}
export type RenderInput = { width: number; height: number; scenes: RenderScene[]; audio: string | null; out: string; cover: string; coverMs: number; onProgress: (percent: number, message: string) => Promise<void>; cancelled: () => Promise<boolean>; look: RenderLook };
export type RenderLook = { template: string; variant: number; colors: { olive: string; cream: string; gold: string; ink: string }; font: string; brand: string; logo: string | null; watermark: string | null };
export type RenderScene = { id: string; role: string; start: number; end: number; show: string; words: { text: string; start: number; end: number }[]; ayah: { body: string; label: string } | null; label: string; media: { kind: 'video' | 'image'; file: string; durationMs: number | null } | null };
export interface RenderProvider {
	health(): Health;
	test(): Promise<Test>;
	still(input: { scene: RenderScene; look: RenderLook; index: number; total: number }): Promise<Buffer>;
	render(input: RenderInput): Promise<{ durationMs: number }>;
}
export type Channel = { id: string; name: string; service: string; type: string };
export type RemotePost = { id: string; status: 'scheduled' | 'sending' | 'sent' | 'error' | 'other'; url: string | null; error: string | null; metrics: Record<string, number> | null };
export interface PublishProvider {
	health(): Health;
	test(): Promise<Test>;
	/** Which platforms can carry the "made with AI" mark through the API. */
	aiLabel: Record<string, boolean>;
	channels(): Promise<{ organizationId: string; channels: Channel[] }>;
	upload(input: { file: string; organizationId: string }): Promise<string>;
	publish(input: { platform: string; channelId: string; caption: string; assetId: string; coverMs: number; dueAt: Date | null; aiLabel: boolean }): Promise<string>;
	/** Looks for a post that an interrupted request may already have made. */
	findSame(input: { organizationId: string; channelId: string; caption: string; since: Date }): Promise<string | null>;
	status(remoteId: string): Promise<RemotePost>;
	cancel(remoteId: string): Promise<void>;
}

/** uncertain: the request may have gone through, so it must not simply be sent again. */
export class ProviderError extends Error {
	constructor(readonly service: string, message: string, readonly opts: { retry?: boolean; uncertain?: boolean; status?: number } = {}) { super(message); }
	get retry() { return Boolean(this.opts.retry); }
	get uncertain() { return Boolean(this.opts.uncertain); }
}
