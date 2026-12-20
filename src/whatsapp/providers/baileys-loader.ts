import { patchBaileysProto } from './baileys-proto-extras';

type BaileysModule = typeof import('@whiskeysockets/baileys');

let modulePromise: Promise<BaileysModule> | null = null;

/** Baileys is ESM-only — keep a native dynamic import under Nest CJS. */
const nativeImport = new Function(
	'specifier',
	'return import(specifier);',
) as (specifier: string) => Promise<BaileysModule>;

export const loadBaileysModule = async (): Promise<BaileysModule> => {
	if (!modulePromise) {
		modulePromise = nativeImport('@whiskeysockets/baileys').then((mod) => {
			// read message fields newer than this Baileys (sound stickers); see baileys-proto-extras
			patchBaileysProto((mod as any).proto);
			return mod;
		});
	}
	return modulePromise;
};
