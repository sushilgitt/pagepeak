import { load } from "cheerio";
import type { PageFacts } from "./rules";

/** Reads the SEO-relevant facts out of a rendered storefront page. */
export function parsePage(url: string, status: number, html: string, resourceType: string): PageFacts {
  const $ = load(html);
  const meta = (selector: string) => $(selector).first().attr("content")?.trim() || null;

  const jsonLdTypes: string[] = [];
  let jsonLdErrors = 0;
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      collectTypes(JSON.parse($(el).text()), jsonLdTypes);
    } catch {
      jsonLdErrors++;
    }
  });

  let base: URL;
  try {
    base = new URL(url);
  } catch {
    base = new URL("https://invalid.local/");
  }
  const links = new Set<string>();
  $("a[href]").each((_, el) => {
    const href = $(el).attr("href")?.trim();
    if (!href || /^(#|mailto:|tel:|javascript:|sms:|data:)/i.test(href)) return;
    try {
      const link = new URL(href, base);
      if (!/^https?:$/.test(link.protocol)) return;
      link.hash = "";
      links.add(link.toString());
    } catch {
      // unparseable href
    }
  });

  // <noscript> copies of lazy images would be counted twice.
  $("noscript").remove();
  const images = $("img")
    .toArray()
    // Decorative images (role=presentation, aria-hidden) need no alt text.
    .filter((el) => $(el).attr("role") !== "presentation" && $(el).attr("aria-hidden") !== "true")
    .map((el) => ({ src: $(el).attr("src") || $(el).attr("data-src") || "", alt: $(el).attr("alt") ?? null }))
    .filter((image) => image.src);

  // Before header/nav are stripped: an H1 in the header still counts.
  const h1s = $("h1")
    .toArray()
    .map((el) => $(el).text().replace(/\s+/g, " ").trim());

  // Words in the main content only; header, footer and menus repeat everywhere.
  $("script, style, template, header, footer, nav").remove();
  const content = $("main").length ? $("main") : $("body");
  // .text() glues adjacent blocks together ("Tee" + "Soft" = "TeeSoft").
  content.find("*").append(" ");
  const wordCount = content
    .text()
    .split(/\s+/)
    .filter((word) => /\p{L}/u.test(word)).length;

  return {
    url,
    status,
    resourceType,
    title: $("head title").first().text().replace(/\s+/g, " ").trim() || null,
    description: meta('meta[name="description"]'),
    h1s,
    canonical: $('link[rel="canonical"]').first().attr("href")?.trim() || null,
    robots: meta('meta[name="robots"]'),
    lang: $("html").attr("lang")?.trim() || null,
    viewport: $('meta[name="viewport"]').length > 0,
    ogTitle: meta('meta[property="og:title"]'),
    ogImage: meta('meta[property="og:image"]'),
    images,
    links: [...links],
    jsonLdTypes,
    jsonLdErrors,
    wordCount,
    htmlBytes: Buffer.byteLength(html),
  };
}

function collectTypes(node: unknown, out: string[]) {
  if (Array.isArray(node)) {
    for (const item of node) collectTypes(item, out);
    return;
  }
  if (!node || typeof node !== "object") return;
  const record = node as Record<string, unknown>;
  const type = record["@type"];
  if (typeof type === "string") out.push(type);
  else if (Array.isArray(type)) out.push(...type.filter((t): t is string => typeof t === "string"));
  if (record["@graph"]) collectTypes(record["@graph"], out);
}
