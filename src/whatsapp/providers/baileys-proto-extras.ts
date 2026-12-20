/**
 * Message fields WhatsApp added after the Baileys version we run, read straight from the wire.
 *
 * Sound stickers (Dec 2026): a sticker can carry a short audio clip. WhatsApp sends it as
 * `Message.audioStickerMessage` (field 134, a FutureProofMessage around the real message) and
 * the clip as `StickerMessage.audioMessage` (field 26, an AudioMessage). Our proto bindings do not
 * know these fields, so protobuf decoding skipped them and the sticker never reached the chat.
 *
 * This wraps the generated decoders: after the normal decode, the same bytes are scanned for those
 * field numbers and decoded with the existing types. toObject (used by toJSON, i.e. when the raw
 * message is stored) is wrapped too, so the fields survive being saved and read back.
 * A Baileys version that knows the fields already is left alone.
 */

/** Wire-format reader: the bytes of the first length-delimited `field` at the top level. */
export function protoFieldBytes(bytes: Uint8Array, field: number): Uint8Array | null {
	let pos = 0;
	const varint = (): number => {
		let result = 0;
		let shift = 0;
		for (let i = 0; i < 10; i += 1) {
			if (pos >= bytes.length) throw new Error('truncated');
			const b = bytes[pos++];
			result += (b & 0x7f) * 2 ** shift;
			if (b < 0x80) return result;
			shift += 7;
		}
		throw new Error('varint too long');
	};
	try {
		while (pos < bytes.length) {
			const tag = varint();
			const no = Math.floor(tag / 8);
			const wire = tag & 7;
			if (wire === 0) varint();
			else if (wire === 1) pos += 8;
			else if (wire === 5) pos += 4;
			else if (wire === 2) {
				const len = varint();
				if (pos + len > bytes.length) return null;
				if (no === field) return bytes.subarray(pos, pos + len);
				pos += len;
			} else return null; // groups: not used by these messages
		}
	} catch {
		return null;
	}
	return null;
}

type Decoder = { decode: (...args: any[]) => any; toObject: (...args: any[]) => any; prototype: any };

function wrapDecode(type: Decoder, after: (message: any, bytes: Uint8Array) => void) {
	const original = type.decode;
	type.decode = function decode(reader: any, length?: number, ...rest: any[]) {
		let bytes: Uint8Array | null = null;
		if (reader instanceof Uint8Array) bytes = reader;
		else if (reader?.buf instanceof Uint8Array) {
			const start = reader.pos;
			const end = length === undefined ? reader.len : reader.pos + length;
			bytes = reader.buf.subarray(start, end);
		}
		const message = original.call(this, reader, length, ...rest);
		if (bytes && message) {
			try {
				after(message, bytes);
			} catch {
				/* the message as decoded is still good */
			}
		}
		return message;
	};
}

function wrapToObject(type: Decoder, key: string, inner: Decoder) {
	const original = type.toObject;
	type.toObject = function toObject(message: any, options?: any) {
		const out = original.call(this, message, options);
		if (message?.[key] != null && out && out[key] == null) {
			out[key] = inner.toObject(message[key], options);
		}
		return out;
	};
}

const PATCHED = Symbol.for('so7ba.baileysProtoExtras');

export function patchBaileysProto(proto: any): boolean {
	const M = proto?.Message;
	const S = M?.StickerMessage;
	const A = M?.AudioMessage;
	const F = M?.FutureProofMessage;
	if (!M || !S || !A || !F || M[PATCHED]) return false;
	M[PATCHED] = true;
	if (!('audioMessage' in S.prototype)) {
		wrapDecode(S, (message, bytes) => {
			if (message.audioMessage) return;
			const part = protoFieldBytes(bytes, 26);
			if (part) message.audioMessage = A.decode(part);
		});
		wrapToObject(S, 'audioMessage', A);
	}
	if (!('audioStickerMessage' in M.prototype)) {
		wrapDecode(M, (message, bytes) => {
			if (message.audioStickerMessage) return;
			const part = protoFieldBytes(bytes, 134);
			if (part) message.audioStickerMessage = F.decode(part);
		});
		wrapToObject(M, 'audioStickerMessage', F);
	}
	return true;
}
