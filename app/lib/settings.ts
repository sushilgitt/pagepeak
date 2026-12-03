/**
 * Shop.settings, typed. Stored as JSON and read through readSettings(), which
 * fills in defaults so an older row never misses a newer option.
 * Later phases add their sections here (schema, llms, speed, images…).
 */

export type MetaTemplates = {
  /** Placeholders: {{title}} {{shop}} {{vendor}} {{type}} {{price}} {{description}} {{variant}} */
  productTitle: string;
  productDescription: string;
  collectionTitle: string;
  collectionDescription: string;
  pageTitle: string;
  pageDescription: string;
  articleTitle: string;
  articleDescription: string;
  altText: string;
};

export type Settings = {
  /** Lets the crawler read a password-protected storefront. */
  storefrontPassword: string | null;
  templates: MetaTemplates;
  autoMeta: boolean;
  autoAlt: boolean;
  /** "template" fills placeholders; "ai" writes the text (spends credits). */
  autoMode: "template" | "ai";
  /** ISO language for AI output; "auto" = the store's primary language. */
  aiLanguage: string;
  aiTone: string;
  brandKeywords: string;
  /** Dashboard checklist items the merchant dismissed. */
  dismissed: string[];
};

export const DEFAULT_SETTINGS: Settings = {
  storefrontPassword: null,
  templates: {
    productTitle: "{{title}} | {{shop}}",
    productDescription: "Shop {{title}} at {{shop}}. {{description}}",
    collectionTitle: "{{title}} | {{shop}}",
    collectionDescription: "Browse the {{title}} collection at {{shop}}. {{description}}",
    pageTitle: "{{title}} | {{shop}}",
    pageDescription: "{{description}}",
    articleTitle: "{{title}} | {{shop}} Blog",
    articleDescription: "{{description}}",
    altText: "{{title}} - {{variant}}",
  },
  autoMeta: false,
  autoAlt: false,
  autoMode: "template",
  aiLanguage: "auto",
  aiTone: "clear, friendly and persuasive",
  brandKeywords: "",
  dismissed: [],
};

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Lays `stored` over `defaults`, keeping only keys the defaults know and only
 * values of the same kind (a string where a string belongs, and so on).
 */
function overlay<T>(defaults: T, stored: unknown): T {
  if (isObject(defaults)) {
    if (!isObject(stored)) return defaults;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(defaults)) out[key] = overlay(defaults[key], stored[key]);
    return out as T;
  }
  if (Array.isArray(defaults)) return (Array.isArray(stored) ? stored : defaults) as T;
  if (defaults === null) return (stored === undefined ? null : stored) as T;
  return (typeof stored === typeof defaults ? stored : defaults) as T;
}

export function readSettings(stored: unknown): Settings {
  return overlay(DEFAULT_SETTINGS, stored);
}

/** Applies a partial change (one settings form) over the stored settings. */
export function patchSettings(stored: unknown, patch: unknown): Settings {
  // Validate against the defaults, not the current values: a nullable field
  // holding a string must still accept null.
  return readSettings(deepAssign(readSettings(stored), patch));
}

function deepAssign(base: unknown, patch: unknown): unknown {
  if (!isObject(base) || !isObject(patch)) return patch === undefined ? base : patch;
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) out[key] = deepAssign(base[key], value);
  return out;
}

/** The language instruction for AI prompts. */
export function languageRule(settings: Pick<Settings, "aiLanguage">) {
  return settings.aiLanguage === "auto"
    ? "Write in the same language as the item's own title and text."
    : `Write in this language (ISO code): ${settings.aiLanguage}.`;
}
