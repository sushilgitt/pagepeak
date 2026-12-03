import type { Shop } from "@prisma/client";
import { absolute, listArticles, listCollections, listPages, listProducts, type Resource } from "./resources.server";
import { readSettings, type LlmsSettings } from "./settings";
import { assertNoUserErrors, gql, storefrontUrl, type AdminGraphql } from "./shop.server";
import { excerpt } from "./templates";

/**
 * llms.txt (llmstxt.org): a Markdown map of the store for AI assistants. It
 * says what the store is, then links its key pages with a line each. Served by
 * the app proxy at /apps/pagepeak/llms.txt and reached from /llms.txt through
 * a Shopify URL redirect.
 */

export const PROXY_PATH = "/apps/pagepeak/llms.txt";
export const LLMS_PATH = "/llms.txt";

const TTL = 60 * 60 * 1000;
const cache = new Map<string, { at: number; text: string }>();

export function clearLlmsCache(domain: string) {
  cache.delete(domain);
}

export interface LlmsInput {
  name: string;
  description: string | null;
  base: string;
  settings: LlmsSettings;
  products: Resource[];
  collections: Resource[];
  pages: Resource[];
  articles: Resource[];
  policies: { title: string; url: string }[];
}

/** Markdown link text can't hold brackets; descriptions stay on one line. */
function line(resource: Resource, base: string) {
  const title = resource.title.replace(/[[\]]/g, "").trim();
  const description = excerpt((resource.seoDescription || resource.text || "").replace(/\s+/g, " "), 160);
  return `- [${title}](${absolute(resource.url!, base)})${description ? `: ${description}` : ""}`;
}

export function renderLlms(input: LlmsInput): string {
  const { base, settings } = input;
  const parts = [`# ${input.name}`, ""];
  const summary = (settings.summary.trim() || input.description?.trim() || "").replace(/\s+/g, " ");
  if (summary) parts.push(`> ${summary}`, "");
  parts.push(`Online store: ${base}`, "");

  const section = (title: string, list: Resource[]) => {
    const live = list.filter((r) => r.url);
    if (live.length) parts.push(`## ${title}`, "", ...live.map((r) => line(r, base)), "");
  };
  section("Collections", input.collections);
  section("Products", input.products);
  section("Pages", input.pages);
  section("Blog", input.articles);
  if (input.policies.length) parts.push("## Policies", "", ...input.policies.map((p) => `- [${p.title}](${p.url})`), "");
  parts.push("## Optional", "", `- [Sitemap](${absolute("/sitemap.xml", base)})`, "");
  return parts.join("\n");
}

export async function buildLlmsTxt(admin: AdminGraphql, shop: Shop): Promise<string> {
  const cached = cache.get(shop.domain);
  if (cached && Date.now() - cached.at < TTL) return cached.text;

  const settings = readSettings(shop.settings).llms;
  const info = await gql<{ shop: { name: string; description: string | null; shopPolicies: { title: string; url: string; body: string }[] } }>(
    admin,
    `#graphql
      query PagePeakLlmsShop { shop { name description shopPolicies { title url body } } }`,
  );
  const [products, collections, pages, articles] = await Promise.all([
    settings.includeProducts ? listProducts(admin, Math.min(Math.max(settings.maxProducts, 1), 1000), "status:active") : [],
    settings.includeCollections ? listCollections(admin, 100) : [],
    settings.includePages ? listPages(admin, 100) : [],
    settings.includeArticles ? listArticles(admin, 50) : [],
  ]);
  const text = renderLlms({
    name: info.shop.name,
    description: info.shop.description,
    base: storefrontUrl(shop),
    settings,
    products,
    collections,
    pages,
    articles,
    // A policy with no text is a page that says nothing.
    policies: info.shop.shopPolicies.filter((p) => p.body?.trim()).map(({ title, url }) => ({ title, url })),
  });
  if (cache.size > 1000) cache.clear();
  cache.set(shop.domain, { at: Date.now(), text });
  return text;
}

/** The store's /llms.txt redirect, if there is one. */
export async function llmsRedirect(admin: AdminGraphql): Promise<{ id: string; target: string } | null> {
  const data = await gql<{ urlRedirects: { nodes: { id: string; path: string; target: string }[] } }>(
    admin,
    `#graphql
      query PagePeakLlmsRedirect($query: String!) {
        urlRedirects(first: 5, query: $query) { nodes { id path target } }
      }`,
    { query: `path:${LLMS_PATH}` },
  );
  return data.urlRedirects.nodes.find((r) => r.path === LLMS_PATH) ?? null;
}

/** Points /llms.txt at the app proxy, replacing a redirect that goes elsewhere. */
export async function createLlmsRedirect(admin: AdminGraphql) {
  const existing = await llmsRedirect(admin);
  if (existing?.target === PROXY_PATH) return;
  if (existing) {
    const data = await gql<{ urlRedirectUpdate: { userErrors: { message: string }[] } }>(
      admin,
      `#graphql
        mutation PagePeakLlmsRedirectUpdate($id: ID!, $urlRedirect: UrlRedirectInput!) {
          urlRedirectUpdate(id: $id, urlRedirect: $urlRedirect) { userErrors { field message } }
        }`,
      { id: existing.id, urlRedirect: { path: LLMS_PATH, target: PROXY_PATH } },
    );
    assertNoUserErrors(data.urlRedirectUpdate.userErrors, "Redirect");
    return;
  }
  const data = await gql<{ urlRedirectCreate: { userErrors: { message: string }[] } }>(
    admin,
    `#graphql
      mutation PagePeakLlmsRedirectCreate($urlRedirect: UrlRedirectInput!) {
        urlRedirectCreate(urlRedirect: $urlRedirect) { userErrors { field message } }
      }`,
    { urlRedirect: { path: LLMS_PATH, target: PROXY_PATH } },
  );
  assertNoUserErrors(data.urlRedirectCreate.userErrors, "Redirect");
}
