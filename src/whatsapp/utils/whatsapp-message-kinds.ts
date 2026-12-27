/**
 * Message kinds the main reader does not know, turned into plain text and pictures so the chat shows
 * them like any other message. The first of them is Meta AI's reply (richResponseMessage): parts of
 * text, code, tables and pictures.
 */
export interface WhatsAppRichImage {
	url: string;
	mimeType: string | null;
}

const words = (...parts: any[]) =>
	parts
		.map((part) => String(part ?? '').trim())
		.filter(Boolean)
		.join('\n');

// ------------------------------------------------------------------ Meta AI

/** Bytes live, base64 text once stored. */
function unifiedReply(rich: any): any {
	const data = rich?.unifiedResponse?.data;
	if (!data) return null;
	try {
		return JSON.parse((typeof data === 'string' ? Buffer.from(data, 'base64') : Buffer.from(data)).toString('utf8'));
	} catch {
		return null; // a format WhatsApp changed: the parts of the message still hold the text
	}
}

/** Every piece that holds text or a picture, however deep the layout around it is. */
function primitivesOf(value: any, depth = 0): any[] {
	if (!value || typeof value !== 'object' || depth > 14) return [];
	if (Array.isArray(value)) return value.flatMap((item) => primitivesOf(item, depth + 1));
	if (typeof value.text === 'string' || value.full_image || value.preview_image) return [value];
	return Object.values(value).flatMap((item) => primitivesOf(item, depth + 1));
}

function tableText({ title, rows = [] }: any): string {
	const line = (items: any[]) =>
		`| ${(items || []).map((item) => String(item).replace(/\s*\n\s*/g, ' ').replace(/\|/g, '\\|')).join(' | ')} |`;
	if (!rows.length) return title || '';
	const [head, ...rest] = rows;
	const lines = [line(head.items), `|${' --- |'.repeat((head.items || []).length)}`, ...rest.map((row: any) => line(row.items))];
	return `${title ? `**${title}**\n\n` : ''}${lines.join('\n')}`;
}

function partText(part: any): string {
	if (part.codeMetadata?.codeBlocks?.length) {
		const code = part.codeMetadata.codeBlocks.map((block: any) => block.codeContent || '').join('');
		return `\`\`\`${part.codeMetadata.codeLanguage || ''}\n${code}\n\`\`\``;
	}
	if (part.tableMetadata?.rows?.length) return tableText(part.tableMetadata);
	if (part.latexMetadata) {
		return (
			part.latexMetadata.text ||
			(part.latexMetadata.expressions || [])
				.map((item: any) => item.latexExpression)
				.filter(Boolean)
				.join('\n')
		);
	}
	if (part.mapMetadata) {
		return (part.mapMetadata.annotations || [])
			.map((place: any) => `- ${[place.title, place.body].filter(Boolean).join(': ')}`)
			.join('\n');
	}
	if (part.contentItemsMetadata) {
		return (part.contentItemsMetadata.itemsMetadata || [])
			.map(({ reelItem: reel }: any) => reel && [reel.title, reel.videoUrl].filter(Boolean).join('\n'))
			.filter(Boolean)
			.join('\n\n');
	}
	return part.messageText || part.imageMetadata?.imageText || '';
}

function richText(rich: any): string {
	const text = (rich.submessages || [])
		.map((part: any) => partText(part).trim())
		.filter(Boolean)
		.join('\n\n');
	if (text) return text;
	return primitivesOf(unifiedReply(rich)?.sections)
		.map((item) => (typeof item.text === 'string' ? item.text.trim() : ''))
		.filter(Boolean)
		.join('\n\n');
}

/** Only WhatsApp's own media servers: the link comes from a message, so it is not to be trusted. */
function isWhatsAppMediaUrl(value: string): boolean {
	try {
		const url = new URL(value);
		return (
			url.protocol === 'https:' &&
			!url.port &&
			!url.username &&
			/(^|\.)(whatsapp\.net|fbcdn\.net|fbsbx\.com)$/.test(url.hostname)
		);
	} catch {
		return false;
	}
}

/** The pictures of a Meta AI reply. They are plain links that stop working after about a month. */
export function richImagesOf(content: any): WhatsAppRichImage[] {
	const rich = content?.richResponseMessage;
	if (!rich) return [];
	let found: any[] = primitivesOf(unifiedReply(rich)?.sections).map((item) => {
		const image = item.full_image || item.preview_image;
		const expires = Number(image?.expiration_timestamp_ms);
		return image?.url && !(expires > 0 && expires < Date.now()) && { url: image.url, mimeType: image.mime_type || null };
	});
	if (!found.some(Boolean)) {
		found = (rich.submessages || [])
			.flatMap((part: any) => [part.imageMetadata?.imageUrl, ...(part.gridImageMetadata?.imageUrls || [])])
			.map((image: any) => image && { url: image.imageHighResUrl || image.imagePreviewUrl, mimeType: null });
	}
	const seen = new Set<string>();
	return found
		.filter((image) => image?.url && isWhatsAppMediaUrl(image.url) && !seen.has(image.url) && seen.add(image.url))
		.slice(0, 12);
}

// ------------------------------------------------------------- the others

const plainText = (message: any) => message?.conversation || message?.extendedTextMessage?.text || '';

const READERS: Record<string, (message: any) => any> = {
	richResponseMessage: richText,
	pollCreationMessageV2: (m) => m.name,
	pollCreationMessageV5: (m) => m.name,
	pollResultSnapshotMessage: (m) =>
		words(m.name, ...(m.pollVotes || []).map((vote: any) => `▸ ${vote.optionName}: ${Number(vote.optionVoteCount) || 0}`)),
	groupInviteMessage: (m) => words(m.groupName, m.caption, m.inviteCode && `https://chat.whatsapp.com/${m.inviteCode}`),
	newsletterAdminInviteMessage: (m) => words(m.newsletterName, m.caption),
	productMessage: (m) => words(m.product?.title, m.product?.description, m.body, m.footer, m.product?.url),
	orderMessage: (m) => words(m.orderTitle, m.message),
	stickerPackMessage: (m) => words(m.name, m.caption),
	interactiveResponseMessage: (m) => m.body?.text,
	requestPaymentMessage: (m) => plainText(m.noteMessage),
	sendPaymentMessage: (m) => plainText(m.noteMessage),
	invoiceMessage: (m) => m.note,
	scheduledCallCreationMessage: (m) => m.title,
	commentMessage: (m) => plainText(m.message),
};

/** The words of a message kind listed above; '' for anything else. */
export function extraMessageText(content: any): string {
	for (const kind of Object.keys(READERS)) {
		if (!content?.[kind]) continue;
		const text = String(READERS[kind](content[kind]) || '').trim();
		if (text) return text;
	}
	return '';
}

/** Wrappers around a whole message that the reader does not open by itself. */
export const extraWrappedMessage = (message: any): any =>
	message.botForwardedMessage?.message || message.questionMessage?.message || message.pollCreationMessageV4?.message || null;

// ---------------------------------------------------------------- pictures

/** Id of the nth picture of a reply: the message id with this ending. */
const IMAGE_ID = /^(.+):rich-(\d+)$/;
export const richImageAttachments = (messageId: string, images: WhatsAppRichImage[]) =>
	images.map((image, i) => ({
		type: 'image',
		mimeType: image.mimeType,
		fileName: null,
		fileSizeBytes: null,
		providerMediaId: `${messageId}:rich-${i}`,
	}));

const MAX_BYTES = 25 * 1024 * 1024;

/** The picture with this id, or null when the id is not one of a Meta AI reply. */
export async function downloadRichImage(mediaId: string, raw: any): Promise<{ data: Buffer } | null> {
	const match = IMAGE_ID.exec(String(mediaId || ''));
	if (!match) return null;
	const image = raw?.richImages?.[Number(match[2])];
	if (!image?.url || !isWhatsAppMediaUrl(image.url)) throw new Error('No valid media link for this picture');
	const response = await fetch(image.url, { redirect: 'error', signal: AbortSignal.timeout(30_000) });
	// "No valid media" is final (whatsapp-media-download-policy): an expired link is not tried again.
	if ([401, 403, 404, 410].includes(response.status)) {
		throw new Error('No valid media: WhatsApp no longer keeps this picture');
	}
	if (!response.ok) throw new Error(`Picture download failed (${response.status})`);
	if (Number(response.headers.get('content-length')) > MAX_BYTES) throw new Error('File exceeds the size limit');
	const chunks: Uint8Array[] = [];
	let size = 0;
	for await (const chunk of response.body as any) {
		size += chunk.length;
		if (size > MAX_BYTES) throw new Error('File exceeds the size limit');
		chunks.push(chunk);
	}
	return { data: Buffer.concat(chunks) };
}
