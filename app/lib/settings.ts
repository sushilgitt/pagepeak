/**
 * Shop.settings, typed. Stored as JSON and read through readSettings(), which
 * fills in defaults so an older row never misses a newer option.
 * Later phases add their sections here.
 */

export const BUSINESS_TYPES = [
  "Store",
  "ClothingStore",
  "ElectronicsStore",
  "FurnitureStore",
  "HomeGoodsStore",
  "JewelryStore",
  "ShoeStore",
  "SportingGoodsStore",
  "BookStore",
  "GroceryStore",
  "LocalBusiness",
] as const;

/** Which JSON-LD the app embed outputs. */
export type SchemaSettings = {
  organization: boolean;
  website: boolean;
  breadcrumbs: boolean;
  /** Pro and up (richSchema): */
  product: boolean;
  collection: boolean;
  article: boolean;
  faq: boolean;
  localBusiness: boolean;
  /** Empty = the logo from the store's brand settings. */
  logo: string;
  sameAs: string[];
  business: {
    type: string;
    phone: string;
    street: string;
    city: string;
    region: string;
    postalCode: string;
    country: string;
    priceRange: string;
    openingHours: string[];
  };
};

export type LlmsSettings = {
  enabled: boolean;
  /** One paragraph about the store; empty = the store description. */
  summary: string;
  includeProducts: boolean;
  includeCollections: boolean;
  includePages: boolean;
  includeArticles: boolean;
  maxProducts: number;
};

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
  schema: SchemaSettings;
  llms: LlmsSettings;
  redirects: {
    /** Pro: turn a 404 with a close live match into a permanent redirect. */
    auto404: boolean;
    /** Where other 404 visitors go ("" = stay on the 404 page). Never made permanent. */
    fallback: string;
  };
  images: {
    /** light ≈ visually lossless, balanced = the usual web setting, strong = smallest files. */
    quality: "light" | "balanced" | "strong";
    /** Longest edge in px; larger originals are scaled down. 0 keeps the size. */
    maxSize: number;
    /** SEO file names, from the template placeholders. */
    filenameTemplate: string;
  };
  speed: {
    /** Load the next page early when a shopper is about to click (strength depends on plan). */
    prefetch: boolean;
    /** Open the connection to Shopify's CDN early. */
    preconnect: boolean;
  };
  blog: {
    /** Blog articles are published to; "" = the store's first blog. */
    blogId: string;
    /** Shown as the article author; "" = the store name. */
    author: string;
    /** Words per article, roughly. */
    length: number;
  };
  /** Shopper questions to ask an AI assistant with web search. */
  visibility: { prompts: string[] };
  /** <meta name="robots" content="noindex, follow"> on low-value page types. */
  indexing: {
    search: boolean;
    /** Collection pages narrowed by a filter, tag or sort order. */
    filteredCollections: boolean;
    /** Blog pages filtered by a tag. */
    blogTags: boolean;
  };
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
  schema: {
    organization: true,
    website: true,
    breadcrumbs: true,
    product: true,
    collection: true,
    article: true,
    faq: true,
    localBusiness: false,
    logo: "",
    sameAs: [],
    business: {
      type: "Store",
      phone: "",
      street: "",
      city: "",
      region: "",
      postalCode: "",
      country: "",
      priceRange: "",
      openingHours: [],
    },
  },
  llms: {
    enabled: true,
    summary: "",
    includeProducts: true,
    includeCollections: true,
    includePages: true,
    includeArticles: true,
    maxProducts: 200,
  },
  redirects: {
    auto404: false,
    fallback: "",
  },
  images: {
    quality: "balanced",
    maxSize: 2048,
    filenameTemplate: "{{title}} {{variant}}",
  },
  speed: {
    prefetch: true,
    preconnect: true,
  },
  blog: { blogId: "", author: "", length: 1200 },
  visibility: { prompts: [] },
  indexing: { search: true, filteredCollections: true, blogTags: false },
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

function lines(value: unknown, max: number) {
  return (Array.isArray(value) ? value : [])
    .map((v) => String(v).trim())
    .filter(Boolean)
    .slice(0, max);
}

/** Structured-data settings from a form: only known keys and sane values reach the storefront. */
export function cleanSchema(input: Partial<SchemaSettings> | undefined): SchemaSettings {
  const s = input ?? {};
  const b: Partial<SchemaSettings["business"]> = s.business ?? {};
  const text = (v: unknown, max = 200) => String(v ?? "").trim().slice(0, max);
  const logo = text(s.logo, 500);
  return {
    organization: Boolean(s.organization),
    website: Boolean(s.website),
    breadcrumbs: Boolean(s.breadcrumbs),
    product: Boolean(s.product),
    collection: Boolean(s.collection),
    article: Boolean(s.article),
    faq: Boolean(s.faq),
    localBusiness: Boolean(s.localBusiness),
    logo: /^https:\/\/\S+$/.test(logo) ? logo : "",
    sameAs: lines(s.sameAs, 20).filter((url) => /^https?:\/\/\S+$/.test(url)),
    business: {
      type: (BUSINESS_TYPES as readonly string[]).includes(String(b.type)) ? String(b.type) : "Store",
      phone: text(b.phone, 40),
      street: text(b.street),
      city: text(b.city, 100),
      region: text(b.region, 100),
      postalCode: text(b.postalCode, 20),
      country: text(b.country, 2).toUpperCase(),
      priceRange: text(b.priceRange, 20),
      openingHours: lines(b.openingHours, 14).map((h) => h.slice(0, 60)),
    },
  };
}
