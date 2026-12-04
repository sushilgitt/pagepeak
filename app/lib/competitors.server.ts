import type { Competitor, Prisma, Shop } from "@prisma/client";
import prisma from "../db.server";
import { AiError, aiConfigured, askJson } from "./ai.server";
import { parsePage } from "./audit/parse";
import { PermanentError, registerJob } from "./jobs.server";
import { AI_COST } from "./plans";
import { stripHtml } from "./resources.server";
import { safeFetch, UnsafeUrlError } from "./safe-fetch.server";
import { languageRule, readSettings } from "./settings";
import { storefrontUrl } from "./shop.server";
import { LimitError, refund, spend } from "./usage.server";

/**
 * Competitor analysis (Premium): the same SEO and AI-search facts read from
 * a competitor's home page and from the merchant's own, side by side, plus
 * optional AI insights. Competitor URLs are typed in by merchants, so every
 * request goes through safeFetch.
 */

export const COMPETITOR_JOB = "competitor.analyze";
export const COMPETITORS_MAX = 5;

export type SiteFacts = {
  url: string;
  reachable: boolean;
  status: number;
  ms: number;
  kb: number;
  title: string | null;
  description: string | null;
  h1: string | null;
  words: number;
  schemaTypes: string[];
  openGraph: boolean;
  canonical: boolean;
  imagesWithoutAlt: number;
  images: number;
  llmsTxt: boolean;
  sitemap: boolean;
  shopify: boolean;
};

export type Insights = { theyDoBetter: string[]; youDoBetter: string[]; actions: string[] };
export type Analysis = { facts: SiteFacts; self: SiteFacts; insights: Insights | null; note: string | null };

async function textFile(url: string) {
  try {
    const r = await safeFetch(url, { maxBytes: 200_000, timeoutMs: 10_000 });
    const type = String(r.headers["content-type"] ?? "");
    return r.status === 200 && !type.includes("html") ? r.body : null;
  } catch {
    return null;
  }
}

/** Reads a site's home page plus llms.txt and the sitemap. */
export async function siteFacts(base: string): Promise<{ facts: SiteFacts; text: string }> {
  const home = new URL("/", base).toString();
  let response;
  try {
    response = await safeFetch(home);
  } catch (error) {
    if (error instanceof UnsafeUrlError) throw new PermanentError(error.message);
    return { facts: emptyFacts(home), text: "" };
  }
  const page = parsePage(response.finalUrl, response.status, response.body, "home");
  const [llms, sitemap] = await Promise.all([textFile(new URL("/llms.txt", response.finalUrl).toString()), textFile(new URL("/sitemap.xml", response.finalUrl).toString())]);
  const facts: SiteFacts = {
    url: response.finalUrl,
    reachable: response.status > 0 && response.status < 400,
    status: response.status,
    ms: response.ms,
    kb: Math.round(response.bytes / 1024),
    title: page.title,
    description: page.description,
    h1: page.h1s[0] ?? null,
    words: page.wordCount,
    schemaTypes: [...new Set(page.jsonLdTypes)].slice(0, 15),
    openGraph: Boolean(page.ogTitle || page.ogImage),
    canonical: Boolean(page.canonical),
    imagesWithoutAlt: page.images.filter((i) => !i.alt?.trim()).length,
    images: page.images.length,
    llmsTxt: Boolean(llms && llms.trim().length > 20),
    sitemap: Boolean(sitemap && /<(urlset|sitemapindex)\b/i.test(sitemap)),
    shopify: /cdn\.shopify\.com|Shopify\.theme|myshopify\.com/i.test(response.body),
  };
  return { facts, text: stripHtml(response.body, 3000) };
}

function emptyFacts(url: string): SiteFacts {
  return { url, reachable: false, status: 0, ms: 0, kb: 0, title: null, description: null, h1: null, words: 0, schemaTypes: [], openGraph: false, canonical: false, imagesWithoutAlt: 0, images: 0, llmsTxt: false, sitemap: false, shopify: false };
}

const INSIGHTS_SCHEMA = {
  type: "object",
  properties: {
    theyDoBetter: { type: "array", items: { type: "string" } },
    youDoBetter: { type: "array", items: { type: "string" } },
    actions: { type: "array", items: { type: "string" } },
  },
  required: ["theyDoBetter", "youDoBetter", "actions"],
  additionalProperties: false,
};

async function insights(shop: Shop, competitor: { domain: string; facts: SiteFacts; text: string }, self: { facts: SiteFacts; text: string }): Promise<Insights> {
  const settings = readSettings(shop.settings);
  const answer = await askJson<Insights>({
    plan: shop.plan,
    size: "big",
    system: [
      `You are an e-commerce SEO consultant comparing the online store "${shop.name ?? shop.domain}" with a competitor.`,
      "From the measured facts and the home page text of both sites, list up to 4 things the competitor does better for search engines and AI search, up to 3 things the store does better, and 3 specific, practical actions for the store, most valuable first.",
      "Base every point on the data given (titles, descriptions, headings, structured data, llms.txt, page size and speed, content, messaging). Don't guess at things you can't see, such as backlinks or traffic.",
      "Keep each point to one sentence.",
      languageRule(settings),
    ].join("\n"),
    user: JSON.stringify({ store: { facts: self.facts, homeText: self.text }, competitor: { domain: competitor.domain, facts: competitor.facts, homeText: competitor.text } }),
    schema: INSIGHTS_SCHEMA,
  });
  const clean = (list: unknown, max: number) => (Array.isArray(list) ? list : []).map((s) => String(s).trim()).filter(Boolean).slice(0, max);
  return { theyDoBetter: clean(answer.theyDoBetter, 4), youDoBetter: clean(answer.youDoBetter, 3), actions: clean(answer.actions, 3) };
}

export async function analyze(shop: Shop, competitor: Competitor, self: { facts: SiteFacts; text: string }): Promise<Analysis> {
  const theirs = await siteFacts(`https://${competitor.domain}`);
  if (!theirs.facts.reachable) return { facts: theirs.facts, self: self.facts, insights: null, note: `${competitor.domain} couldn't be loaded.` };
  if (!aiConfigured()) return { facts: theirs.facts, self: self.facts, insights: null, note: null };
  try {
    await spend(shop, "ai", AI_COST.competitor, "competitor");
  } catch (error) {
    if (error instanceof LimitError) return { facts: theirs.facts, self: self.facts, insights: null, note: "No AI credits left for insights; the facts are still up to date." };
    throw error;
  }
  try {
    return { facts: theirs.facts, self: self.facts, insights: await insights(shop, { domain: competitor.domain, ...theirs }, self), note: null };
  } catch (error) {
    await refund(shop, "ai", AI_COST.competitor);
    if (!(error instanceof AiError)) console.error("Competitor insights failed", error);
    return { facts: theirs.facts, self: self.facts, insights: null, note: error instanceof AiError ? error.message : "AI insights failed this time." };
  }
}

export type CompetitorPayload = { competitorId?: string };

registerJob(COMPETITOR_JOB, async (ctx) => {
  const { competitorId } = ctx.job.payload as unknown as CompetitorPayload;
  const competitors = await prisma.competitor.findMany({ where: { shopId: ctx.shop.id, ...(competitorId ? { id: competitorId } : {}) }, orderBy: { createdAt: "asc" } });
  if (!competitors.length) throw new PermanentError("Add a competitor first.");
  await ctx.progress(0, competitors.length + 1);
  const self = await siteFacts(storefrontUrl(ctx.shop));
  await ctx.progress(1);
  for (let i = 0; i < competitors.length; i++) {
    if (await ctx.cancelled()) break;
    const competitor = competitors[i];
    try {
      const shop = await prisma.shop.findUniqueOrThrow({ where: { id: ctx.shop.id } });
      const analysis = await analyze(shop, competitor, self);
      await prisma.competitor.update({
        where: { id: competitor.id },
        data: { analysis: analysis as unknown as Prisma.InputJsonValue, analyzedAt: new Date(), error: analysis.facts.reachable ? null : analysis.note },
      });
    } catch (error) {
      const message = error instanceof PermanentError ? error.message : "The analysis failed. Try again later.";
      if (!(error instanceof PermanentError)) console.error("Competitor analysis failed", error);
      await prisma.competitor.update({ where: { id: competitor.id }, data: { error: message, analyzedAt: new Date() } });
    }
    await ctx.progress(i + 2);
  }
  return { analyzed: competitors.length };
});
