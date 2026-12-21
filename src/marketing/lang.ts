import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * The marketing page speaks the dashboard's language. Every request carries ?lang=ar|en (the web app
 * adds it), and everything the server writes during that request, background jobs included, uses it.
 * Without a request (cron, tests) the text is Arabic, as before.
 */
export type Lang = 'ar' | 'en';
const store = new AsyncLocalStorage<Lang>();

export const langFrom = (value: unknown): Lang => (String(value || '').toLowerCase().startsWith('en') ? 'en' : 'ar');
export const withLang = <T>(lang: Lang, run: () => T): T => store.run(lang, run);
export const lang = (): Lang => store.getStore() || 'ar';
export const say = (ar: string, en: string): string => (lang() === 'en' ? en : ar);
/** List separator in the current language. */
export const comma = () => say('، ', ', ');
