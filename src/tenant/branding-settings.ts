/**
 * White-label settings that live in `tenant_branding.settings` (jsonb).
 *
 * Every key has a default here. `null` means "automatic": the mobile app and the
 * dashboard preview derive the value from the main palette. Anything missing or
 * malformed in storage falls back to its default, so old rows keep working.
 */

/** Families bundled inside the mobile app. Adding one here requires shipping the font files. */
export const LATIN_FONTS = ['Inter', 'Space Grotesk', 'Cairo', 'Tajawal', 'Almarai', 'Readex Pro', 'IBM Plex Sans Arabic'] as const;
export const ARABIC_FONTS = ['Cairo', 'Tajawal', 'Almarai', 'Readex Pro', 'IBM Plex Sans Arabic'] as const;

export const EXTRA_COLOR_KEYS = [
  'headerFrom',
  'headerTo',
  'headerText',
  'navBackground',
  'navActive',
  'navInactive',
  'buttonBackground',
  'buttonText',
  'loadingBackground',
  'darkSecondary',
  'darkMutedText',
  'darkHeaderFrom',
  'darkHeaderTo',
  'darkHeaderText',
  'darkNavBackground',
  'darkNavActive',
  'darkNavInactive',
  'darkButtonBackground',
  'darkButtonText',
] as const;

export const BUTTON_STYLES = ['solid', 'gradient', 'outline'] as const;
export const CARD_STYLES = ['raised', 'flat', 'outlined'] as const;
export const SHADOW_LEVELS = ['none', 'soft', 'strong'] as const;

export const TEXT_LIMITS = {
  welcomeTitle: 60,
  welcomeSubtitle: 160,
  loginTitle: 40,
  loginButton: 24,
  loginHelp: 120,
  homeWelcome: 80,
  emptyWorkouts: 80,
  emptyWorkoutsHint: 160,
  emptyMeals: 80,
  emptyRecipes: 80,
  emptyReminders: 80,
  emptyChat: 80,
  emptyNotifications: 80,
} as const;
export const TEXT_KEYS = Object.keys(TEXT_LIMITS) as (keyof typeof TEXT_LIMITS)[];

export const SOCIAL_KEYS = ['facebook', 'instagram', 'x', 'tiktok', 'youtube', 'telegram'] as const;

/** Bottom bar tabs. Keys are the screen keys of the mobile navigator. */
export const NAV_TAB_KEYS = ['MyWorkouts', 'Chat', 'Workspace', 'MyNutrition'] as const;
/** Sections in the round menu. */
export const NAV_MENU_KEYS = [
  'notifications',
  'ChatSettings',
  'calculator',
  'MyProfile',
  'MyStats',
  'WeeklyReport',
  'MyRecipes',
  'MyReminders',
  'MyWallet',
] as const;
/** Profile holds privacy, terms and account deletion, which the stores require to stay reachable. */
export const NAV_ALWAYS_VISIBLE = ['MyProfile'] as const;
export const MIN_VISIBLE_TABS = 2;

type Nullable<K extends string> = Record<K, string | null>;
export type NavEntry = { key: string; visible: boolean };
export type BrandingSettings = {
  colors: Nullable<(typeof EXTRA_COLOR_KEYS)[number]>;
  style: {
    button: (typeof BUTTON_STYLES)[number];
    card: (typeof CARD_STYLES)[number];
    shadow: (typeof SHADOW_LEVELS)[number];
  };
  texts: Record<'ar' | 'en', Nullable<keyof typeof TEXT_LIMITS>>;
  contact: { whatsapp: string | null } & Nullable<(typeof SOCIAL_KEYS)[number]>;
  navigation: { tabs: NavEntry[]; menu: NavEntry[] };
  images: { header: string | null };
};

const HEX = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
/** Only https links are accepted, so a saved link can never run script or open another app scheme. */
const HTTPS_URL = /^https:\/\/[^\s<>"']+$/i;
const UPLOAD_PATH = /^\/uploads\/branding\/[A-Za-z0-9._-]+$/;
const WHATSAPP = /^\+?[0-9]{7,15}$/;

const nulls = <K extends string>(keys: readonly K[]) =>
  Object.fromEntries(keys.map((k) => [k, null])) as Record<K, null>;

export function defaultBrandingSettings(): BrandingSettings {
  return {
    colors: nulls(EXTRA_COLOR_KEYS),
    style: { button: 'gradient', card: 'raised', shadow: 'soft' },
    texts: { ar: nulls(TEXT_KEYS), en: nulls(TEXT_KEYS) },
    contact: { whatsapp: null, ...nulls(SOCIAL_KEYS) },
    navigation: {
      tabs: NAV_TAB_KEYS.map((key) => ({ key, visible: true })),
      menu: NAV_MENU_KEYS.map((key) => ({ key, visible: true })),
    },
    images: { header: null },
  };
}

const obj = (v: unknown): Record<string, any> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as any) : {});
const oneOf = <T extends string>(v: unknown, allowed: readonly T[], fallback: T): T =>
  allowed.includes(v as T) ? (v as T) : fallback;
const matching = (v: unknown, re: RegExp, max = 400) =>
  typeof v === 'string' && v.length <= max && re.test(v.trim()) ? v.trim() : null;

/**
 * Known keys only, each once, in the saved order. Keys missing from the saved list
 * (for example added by a later release) are appended as visible.
 */
function cleanNav(value: unknown, allowed: readonly string[], minVisible: number): NavEntry[] {
  const seen = new Set<string>();
  const out: NavEntry[] = [];
  for (const raw of Array.isArray(value) ? value : []) {
    const key = obj(raw).key;
    if (!allowed.includes(key) || seen.has(key)) continue;
    seen.add(key);
    const locked = (NAV_ALWAYS_VISIBLE as readonly string[]).includes(key);
    out.push({ key, visible: locked || obj(raw).visible !== false });
  }
  for (const key of allowed) if (!seen.has(key)) out.push({ key, visible: true });
  for (const entry of out) {
    if (out.filter((e) => e.visible).length >= minVisible) break;
    entry.visible = true;
  }
  return out;
}

/** Full settings object from anything: a saved row, a merged patch, or null. */
export function sanitizeBrandingSettings(value: unknown): BrandingSettings {
  const src = obj(value);
  const d = defaultBrandingSettings();
  const [colors, style, texts, contact, nav, images] = ['colors', 'style', 'texts', 'contact', 'navigation', 'images'].map((k) =>
    obj(src[k]),
  );

  for (const k of EXTRA_COLOR_KEYS) d.colors[k] = matching(colors[k], HEX);
  d.style = {
    button: oneOf(style.button, BUTTON_STYLES, d.style.button),
    card: oneOf(style.card, CARD_STYLES, d.style.card),
    shadow: oneOf(style.shadow, SHADOW_LEVELS, d.style.shadow),
  };
  for (const lang of ['ar', 'en'] as const) {
    const dict = obj(texts[lang]);
    for (const k of TEXT_KEYS) {
      const text = typeof dict[k] === 'string' ? dict[k].trim().slice(0, TEXT_LIMITS[k]) : '';
      d.texts[lang][k] = text || null;
    }
  }
  d.contact.whatsapp = matching(String(contact.whatsapp ?? '').replace(/[\s()-]/g, ''), WHATSAPP);
  for (const k of SOCIAL_KEYS) d.contact[k] = matching(contact[k], HTTPS_URL, 300);
  d.navigation = {
    tabs: cleanNav(nav.tabs, NAV_TAB_KEYS, MIN_VISIBLE_TABS),
    menu: cleanNav(nav.menu, NAV_MENU_KEYS, 1),
  };
  d.images.header = matching(images.header, UPLOAD_PATH, 600) ?? matching(images.header, HTTPS_URL, 600);
  return d;
}

/** Applies a partial patch (only the keys that were sent) on top of the saved settings. */
export function mergeBrandingSettings(saved: unknown, patch: unknown): BrandingSettings {
  const base = sanitizeBrandingSettings(saved);
  const p = obj(patch);
  const defined = (v: unknown) => Object.fromEntries(Object.entries(obj(v)).filter(([, x]) => x !== undefined));
  return sanitizeBrandingSettings({
    colors: { ...base.colors, ...defined(p.colors) },
    style: { ...base.style, ...defined(p.style) },
    texts: {
      ar: { ...base.texts.ar, ...defined(obj(p.texts).ar) },
      en: { ...base.texts.en, ...defined(obj(p.texts).en) },
    },
    contact: { ...base.contact, ...defined(p.contact) },
    navigation: { ...base.navigation, ...defined(p.navigation) },
    // Image addresses only change through the upload endpoint.
    images: base.images,
  });
}
