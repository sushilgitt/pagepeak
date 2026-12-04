/**
 * Phase 4 storefront pieces: the config the theme embed reads, embed detection,
 * llms.txt rendering, FAQ cleaning, and the JSON-LD snippet itself, rendered
 * with liquidjs against mock pages so every <script> must parse as JSON.
 */
import { fileURLToPath } from "node:url";
import { Liquid, Tag, type TagToken, type TopLevelToken, type Liquid as LiquidT } from "liquidjs";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, cleanSchema, readSettings } from "./settings";
import type { Resource } from "./resources.server";

vi.mock("../db.server", () => ({ default: {} }));
vi.mock("../shopify.server", () => ({ unauthenticated: {} }));
const { storefrontConfig, configHash, embedEnabled } = await import("./publish.server");
const { renderLlms } = await import("./llms.server");
const { cleanFaqs } = await import("./faq.server");

describe("storefrontConfig", () => {
  it("switches paid types off on the Free plan", () => {
    const { schema } = storefrontConfig({ plan: "FREE", settings: {} });
    expect(schema).toMatchObject({ organization: true, website: true, breadcrumbs: true, product: false, collection: false, article: false, faq: false, localBusiness: false });
    expect(storefrontConfig({ plan: "PRO", settings: {} }).schema).toMatchObject({ product: true, collection: true, article: true, faq: true });
  });

  it("only adds local business data with a street address", () => {
    const on = { schema: { localBusiness: true, business: { street: "" } } };
    expect(storefrontConfig({ plan: "PRO", settings: on }).schema.localBusiness).toBe(false);
    on.schema.business.street = "1 Main St";
    expect(storefrontConfig({ plan: "PRO", settings: on }).schema.localBusiness).toBe(true);
  });

  it("hashes stably and changes with the plan", () => {
    const free = configHash(storefrontConfig({ plan: "FREE", settings: {} }));
    expect(configHash(storefrontConfig({ plan: "FREE", settings: {} }))).toBe(free);
    expect(configHash(storefrontConfig({ plan: "PRO", settings: {} }))).not.toBe(free);
  });
});

describe("embedEnabled", () => {
  const data = (blocks: Record<string, unknown>, prefix = "") => `${prefix}${JSON.stringify({ current: { blocks } })}`;
  const ours = { type: "shopify://apps/pagepeak/blocks/pagepeak-seo/0a1b2c", settings: {} };
  it("finds our embed, even after Shopify's comment header", () => {
    expect(embedEnabled(data({ a: ours }))).toBe(true);
    expect(embedEnabled(data({ a: ours }, "/*\n * auto-generated\n */\n"))).toBe(true);
  });
  it("is off when disabled, absent, or the file is odd", () => {
    expect(embedEnabled(data({ a: { ...ours, disabled: true } }))).toBe(false);
    expect(embedEnabled(data({ a: { type: "shopify://apps/other/blocks/pagepeak-seo-x/1" } }))).toBe(false);
    expect(embedEnabled(JSON.stringify({ current: "Default" }))).toBe(false);
    expect(embedEnabled("not json")).toBe(false);
    expect(embedEnabled("")).toBe(false);
  });
});

describe("cleanSchema", () => {
  it("keeps only safe values", () => {
    const s = cleanSchema({
      product: "yes" as unknown as boolean,
      logo: "javascript:alert(1)",
      sameAs: ["https://instagram.com/acme", "  ", "ftp://x", "https://bad url"],
      business: { ...DEFAULT_SETTINGS.schema.business, type: "Castle", country: "us ", openingHours: ["Mo-Fr 09:00-18:00", ""] },
    });
    expect(s.product).toBe(true);
    expect(s.logo).toBe("");
    expect(s.sameAs).toEqual(["https://instagram.com/acme"]);
    expect(s.business.type).toBe("Store");
    expect(s.business.country).toBe("US");
    expect(s.business.openingHours).toEqual(["Mo-Fr 09:00-18:00"]);
    expect(cleanSchema(undefined).organization).toBe(false);
  });
});

describe("cleanFaqs", () => {
  it("drops half-filled items and caps the list", () => {
    expect(cleanFaqs([{ q: " Q? ", a: " A. " }, { q: "No answer", a: "" }, { a: "no question" }, null])).toEqual([{ q: "Q?", a: "A." }]);
    expect(cleanFaqs(Array.from({ length: 30 }, (_, i) => ({ q: `q${i}`, a: "a" })))).toHaveLength(20);
    expect(cleanFaqs("nope")).toEqual([]);
  });
});

describe("renderLlms", () => {
  const r = (type: Resource["type"], title: string, url: string | null, text = ""): Resource => ({
    id: `gid://shopify/X/${title}`,
    type,
    title,
    handle: title,
    url,
    seoTitle: null,
    seoDescription: null,
    text,
    image: null,
    updatedAt: "",
  });
  it("renders the llmstxt.org layout and skips unpublished items", () => {
    const text = renderLlms({
      name: "Acme",
      description: "Organic basics.\nMade well.",
      base: "https://acme.com",
      settings: DEFAULT_SETTINGS.llms,
      products: [r("product", "Tee [Organic]", "https://acme.com/products/tee", "Soft tee. Very soft."), r("product", "Draft", null)],
      collections: [r("collection", "Shirts", "/collections/shirts")],
      pages: [],
      articles: [],
      policies: [{ title: "Refund policy", url: "https://acme.com/policies/refund-policy" }],
    });
    expect(text).toBe(
      [
        "# Acme",
        "",
        "> Organic basics. Made well.",
        "",
        "Online store: https://acme.com",
        "",
        "## Collections",
        "",
        "- [Shirts](https://acme.com/collections/shirts)",
        "",
        "## Products",
        "",
        "- [Tee Organic](https://acme.com/products/tee): Soft tee. Very soft.",
        "",
        "## Policies",
        "",
        "- [Refund policy](https://acme.com/policies/refund-policy)",
        "",
        "## Optional",
        "",
        "- [Sitemap](https://acme.com/sitemap.xml)",
        "",
      ].join("\n"),
    );
  });
  it("prefers the merchant's own summary", () => {
    const settings = readSettings({ llms: { summary: "We sell tees." } }).llms;
    const text = renderLlms({ name: "Acme", description: "Other", base: "https://acme.com", settings, products: [], collections: [], pages: [], articles: [], policies: [] });
    expect(text).toContain("> We sell tees.");
    expect(text).not.toContain("Other");
  });
});

// ---- The Liquid snippet -------------------------------------------------

const extension = fileURLToPath(new URL("../../extensions/pagepeak-seo/", import.meta.url));

/** `globals` are Shopify's global objects, which snippets loaded with {% render %} still see. */
function engine(globals: Record<string, unknown> = {}): LiquidT {
  const liquid = new Liquid({ root: [`${extension}snippets`], extname: ".liquid", strictFilters: true, globals });
  // Shopify's json escapes <, > and & (as <…), which is what keeps a
  // "</script>" in a product title inside the script tag. Mirror that.
  liquid.registerFilter("json", (value: unknown) =>
    JSON.stringify(value ?? null).replace(/[<>&]/g, (c) => String.fromCharCode(92) + "u" + c.charCodeAt(0).toString(16).padStart(4, "0")),
  );
  // Shopify-only filters, close enough for JSON-shape tests.
  liquid.registerFilter("image_url", (image: { src?: string } | string) => `//cdn.shopify.com/${typeof image === "string" ? image : image?.src}`);
  liquid.registerFilter("date", (value: string) => new Date(value).toISOString());
  liquid.registerFilter("asset_url", (name: string) => `//cdn.shopify.com/extensions/pagepeak/${name}`);
  liquid.registerFilter("newline_to_br", (value: string) => String(value).replace(/\n/g, "<br>"));
  // {% schema %} blocks are theme metadata, not output.
  liquid.registerTag(
    "schema",
    class extends Tag {
      constructor(token: TagToken, remain: TopLevelToken[], engine: Liquid) {
        super(token, remain, engine);
        while (remain.length) {
          const next = remain.shift() as TagToken;
          if (next.name === "endschema") return;
        }
      }
      *render() {}
    },
  );
  return liquid;
}

const shop = { name: 'Acme "Quotes" & Co', brand: { logo: { src: "logo.png" }, slogan: "Made </script> well" } };
const base = { request: { origin: "https://acme.com", page_type: "index" }, shop, routes: { search_url: "/search" }, cart: { currency: { iso_code: "USD" } } };
const product = {
  title: 'Tee "Classic" </script>',
  url: "/products/tee",
  description: "<p>Soft\ncotton</p>",
  vendor: "Acme",
  images: [{ src: "1.jpg" }, { src: "2.jpg" }],
  selected_or_first_available_variant: { sku: "TEE-1", barcode: "0123456789012" },
  variants: [
    { title: "S", sku: "TEE-1", url: "/products/tee?variant=1", price: 2900, available: true },
    { title: "M", sku: "", url: "/products/tee?variant=2", price: 3150, available: false },
  ],
  metafields: {
    reviews: { rating: { value: { rating: 4.5, scale_max: 5, scale_min: 1 } }, rating_count: { value: 12 } },
    pagepeak: { faq: { value: [{ q: "Is it soft?", a: 'Very "soft".' }] } },
  },
};
const allOn = { organization: true, website: true, breadcrumbs: true, product: true, collection: true, article: true, faq: true, localBusiness: true, logo: "", sameAs: ["https://instagram.com/acme"], business: { ...DEFAULT_SETTINGS.schema.business, street: "1 Main St", city: "Town", openingHours: ["Mo-Fr 09:00-18:00"] } };

async function jsonLd(vars: Record<string, unknown>) {
  const html = await engine().renderFile("pagepeak-schema", { ...base, ...vars, s: allOn });
  const scripts = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  return scripts.map((json) => JSON.parse(json) as Record<string, unknown> & { "@type": string });
}

describe("pagepeak-schema.liquid", () => {
  it("home page: Organization, WebSite and LocalBusiness, all valid JSON", async () => {
    const items = await jsonLd({});
    expect(items.map((i) => i["@type"])).toEqual(["Organization", "WebSite", "Store"]);
    expect(items[0]).toMatchObject({ name: 'Acme "Quotes" & Co', logo: "https://cdn.shopify.com/logo.png", sameAs: ["https://instagram.com/acme"] });
  });

  it("WebSite search action keeps the {search_term_string} placeholder", async () => {
    const [, website] = await jsonLd({});
    const target = (website.potentialAction as { target: { urlTemplate: string } }).target;
    expect(target.urlTemplate).toMatch(/\/search\?q=\{search_term_string\}$/);
  });

  it("product page: Product with offers, GTIN and rating; breadcrumbs; FAQ", async () => {
    const items = await jsonLd({ request: { ...base.request, page_type: "product" }, product, collection: { title: "Shirts", url: "/collections/shirts" } });
    expect(items.map((i) => i["@type"])).toEqual(["Product", "BreadcrumbList", "FAQPage"]);
    const p = items[0] as unknown as Record<string, unknown> & { offers: Record<string, unknown>[] };
    expect(p.name).toBe('Tee "Classic" </script>');
    expect(p.gtin13).toBe("0123456789012");
    expect(p.image).toEqual(["https://cdn.shopify.com/1.jpg", "https://cdn.shopify.com/2.jpg"]);
    expect(p.offers.map((o) => [o.price, o.availability])).toEqual([
      [29, "https://schema.org/InStock"],
      [31.5, "https://schema.org/OutOfStock"],
    ]);
    expect(p.aggregateRating).toMatchObject({ ratingValue: 4.5, reviewCount: 12 });
    expect((items[1].itemListElement as { position: number; name: string }[]).map((c) => [c.position, c.name])).toEqual([
      [1, 'Acme "Quotes" & Co'],
      [2, "Shirts"],
      [3, 'Tee "Classic" </script>'],
    ]);
  });

  it("a product with one image, no barcode or reviews still parses", async () => {
    const bare = { ...product, images: [], selected_or_first_available_variant: { sku: "", barcode: "" }, metafields: {} };
    const [p] = await jsonLd({ request: { ...base.request, page_type: "product" }, product: bare });
    expect(p).not.toHaveProperty("image");
    expect(p).not.toHaveProperty("aggregateRating");
  });

  it("collection and article pages", async () => {
    const collection = { title: "Shirts", url: "/collections/shirts", description: "", products: [product, product], metafields: {} };
    const c = await jsonLd({ request: { ...base.request, page_type: "collection" }, collection });
    expect(c.map((i) => i["@type"])).toEqual(["CollectionPage", "BreadcrumbList"]);

    const article = { title: "News", url: "/blogs/news/hi", author: "Sam", excerpt_or_content: "Hi", published_at: "2026-01-01", updated_at: "2026-01-02", metafields: {} };
    const a = await jsonLd({ request: { ...base.request, page_type: "article" }, article, blog: { title: "News", url: "/blogs/news" } });
    expect(a.map((i) => i["@type"])).toEqual(["BlogPosting", "BreadcrumbList"]);
  });

  it("FAQ block escapes the questions", async () => {
    const html = await engine().parseAndRender(await import("node:fs").then((fs) => fs.readFileSync(`${extension}blocks/faq.liquid`, "utf8")), {
      ...base,
      request: { page_type: "product" },
      product: { ...product, metafields: { pagepeak: { faq: { value: [{ q: "<b>Q</b>", a: "line1\nline2" }] } } } },
      block: { settings: { heading: "FAQ", open_first: true }, shopify_attributes: "" },
    });
    expect(html).toContain("&lt;b&gt;Q&lt;/b&gt;");
    expect(html).toContain("line1<br>line2");
    expect(html).toContain(" open>");
  });
});

describe("pagepeak-seo.liquid embed", () => {
  const embed = async (template: string, notFound = true) =>
    engine(base).parseAndRender((await import("node:fs")).readFileSync(`${extension}blocks/pagepeak-seo.liquid`, "utf8"), {
      template: { name: template },
      app: { metafields: { pagepeak: { config: { value: { schema: { ...allOn, localBusiness: false }, notFound } } } } },
    });
  it("reports 404s only on the 404 template, when switched on", async () => {
    expect(await embed("404")).toContain('fetch("/apps/pagepeak/404"');
    expect(await embed("index")).not.toContain("/apps/pagepeak/404");
    expect(await embed("404", false)).not.toContain("/apps/pagepeak/404");
  });
  it("outputs the structured data through the snippet", async () => {
    expect(await embed("index")).toContain('"@type": "Organization"');
  });
});

describe("speed in the embed", () => {
  const render = async (speed: Record<string, unknown>, design_mode = false) =>
    engine({ ...base, request: { ...base.request, design_mode } }).parseAndRender(
      (await import("node:fs")).readFileSync(`${extension}blocks/pagepeak-seo.liquid`, "utf8"),
      { template: { name: "index" }, app: { metafields: { pagepeak: { config: { value: { schema: {}, notFound: true, speed } } } } } },
    );
  it("loads the script with the plan's level, not in the theme editor", async () => {
    const html = await render({ prefetch: true, preconnect: true, level: "boost" });
    expect(html).toContain('src="//cdn.shopify.com/extensions/pagepeak/pagepeak-speed.js" data-level="boost" defer');
    expect(html).toContain('rel="preconnect" href="https://cdn.shopify.com"');
    expect(await render({ prefetch: true, preconnect: false, level: "boost" }, true)).not.toContain("pagepeak-speed.js");
    expect(await render({ prefetch: false, preconnect: false, level: "max" })).not.toMatch(/pagepeak-speed|preconnect/);
  });
});

describe("noindex in the embed", () => {
  const indexing = { search: true, filteredCollections: true, blogTags: true };
  const render = async (vars: Record<string, unknown>, settings: Record<string, boolean> = indexing) =>
    engine(base).parseAndRender((await import("node:fs")).readFileSync(`${extension}blocks/pagepeak-seo.liquid`, "utf8"), {
      app: { metafields: { pagepeak: { config: { value: { indexing: settings } } } } },
      ...vars,
    });
  const NOINDEX = '<meta name="robots" content="noindex, follow">';
  it("marks search, filtered collections and tagged blogs", async () => {
    expect(await render({ template: { name: "search" } })).toContain(NOINDEX);
    expect(await render({ template: { name: "collection" }, collection: { sort_by: "price-ascending", filters: [] } })).toContain(NOINDEX);
    expect(await render({ template: { name: "collection" }, collection: { filters: [{ active_values: [{ value: "red" }] }] } })).toContain(NOINDEX);
    expect(await render({ template: { name: "collection" }, current_tags: ["sale"], collection: { filters: [] } })).toContain(NOINDEX);
    expect(await render({ template: { name: "blog" }, current_tags: ["news"] })).toContain(NOINDEX);
  });
  it("leaves normal pages and switched-off types alone", async () => {
    expect(await render({ template: { name: "collection" }, collection: { filters: [{ active_values: [], min_value: {}, max_value: {} }] } })).not.toContain("noindex");
    expect(await render({ template: { name: "product" } })).not.toContain("noindex");
    expect(await render({ template: { name: "blog" }, current_tags: [] })).not.toContain("noindex");
    expect(await render({ template: { name: "search" } }, { search: false, filteredCollections: true, blogTags: true })).not.toContain("noindex");
  });
});

describe("Liquid that Shopify's parser accepts", () => {
  // Shopify ends an output tag at the first "}}"-looking brace even inside a
  // quoted string; liquidjs and theme check don't, so catch it here.
  it("has no braces inside quoted strings in output tags", async () => {
    const fs = await import("node:fs");
    const files = ["blocks", "snippets"].flatMap((dir) => fs.readdirSync(`${extension}${dir}`).map((f) => `${extension}${dir}/${f}`));
    for (const file of files) {
      const outputs = fs.readFileSync(file, "utf8").match(/\{\{[\s\S]*?\}\}/g) ?? [];
      const bad = outputs.filter((tag) => /'[^']*[{}][^']*'|"[^"]*[{}][^"]*"/.test(tag.slice(2, -2)));
      expect(bad, file).toEqual([]);
    }
  });
});
