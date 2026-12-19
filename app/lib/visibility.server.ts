import type { Shop, VisibilityCheck } from "@prisma/client";
import prisma from "../db.server";
import { AiError, aiEndpoint, askJson, askWithSearch, type Source } from "./ai.server";
import { PermanentError, registerJob } from "./jobs.server";
import { AI_COST } from "./plans";
import { listCollections, listProducts } from "./resources.server";
import { languageRule, readSettings } from "./settings";
import { storefrontUrl, type AdminGraphql } from "./shop.server";
import { LimitError, refund, spend } from "./usage.server";

/**
 * AI-search visibility: ask an AI assistant with live web search the
 * questions shoppers ask, and record whether it recommends this store.
 * "Mentioned" is decided by code (a link to the store, or its name), never
 * by asking a model, so the number means the same thing every time.
 */

export const VISIBILITY_JOB = "visibility.check";
export const ENGINE = "claude-web";
export const PROMPTS_MAX = 10;
const ANSWER_MAX = 6000;

const ASSISTANT = [
  "You are an AI shopping assistant. Answer the shopper's question as helpfully as you normally would.",
  "Search the web first, then recommend specific online stores, brands or products, with links to where to buy.",
  "Keep the answer under 250 words.",
].join("\n");

export function cleanPrompts(input: unknown): string[] {
  const list = (Array.isArray(input) ? input : String(input ?? "").split("\n")).map((p) => String(p).replace(/\s+/g, " ").trim().slice(0, 200)).filter(Boolean);
  return [...new Set(list)].slice(0, PROMPTS_MAX);
}

/** Host names that count as this store. */
export function storeHosts(shop: Pick<Shop, "domain" | "primaryUrl">): string[] {
  const hosts = new Set<string>([shop.domain.toLowerCase()]);
  try {
    hosts.add(new URL(storefrontUrl(shop)).hostname.toLowerCase().replace(/^www\./, ""));
  } catch {
    // no primary URL
  }
  return [...hosts];
}

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
};

const belongs = (host: string | null, hosts: string[]) => Boolean(host && hosts.some((h) => host === h || host.endsWith(`.${h}`)));

/** Words too common to count as the store being named. */
const GENERIC = new Set(["shop", "store", "the shop", "the store", "online store", "boutique", "outlet", "market"]);

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** "link" when the answer links or cites the store, "name" when it names it, null when neither. */
export function findMention(answer: { text: string; sources: Source[] }, hosts: string[], storeName: string | null): "link" | "name" | null {
  if (answer.sources.some((s) => belongs(hostOf(s.url), hosts))) return "link";
  for (const match of answer.text.matchAll(/https?:\/\/[^\s)\]>"']+/g)) if (belongs(hostOf(match[0]), hosts)) return "link";
  // A bare host in the text ("acme.com", "shop.acme.com"), not inside a longer one ("notacme.com").
  const lower = answer.text.toLowerCase();
  for (const host of hosts) {
    if (new RegExp(`(^|[^a-z0-9-])${escapeRegex(host)}(?![a-z0-9-])`).test(lower)) return "link";
  }
  const name = storeName?.trim();
  if (name && name.length >= 4 && !GENERIC.has(name.toLowerCase())) {
    const escaped = escapeRegex(name);
    if (new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}($|[^\\p{L}\\p{N}])`, "iu").test(answer.text)) return "name";
  }
  return null;
}

export async function checkPrompt(shop: Shop, prompt: string): Promise<VisibilityCheck> {
  await spend(shop, "ai", AI_COST.visibility, "visibility");
  try {
    const answer = await askWithSearch({ plan: shop.plan, system: ASSISTANT, user: prompt });
    if (!answer.text) throw new AiError("The AI sent an empty answer.");
    const matchedBy = findMention(answer, storeHosts(shop), shop.name);
    return prisma.visibilityCheck.create({
      data: {
        shopId: shop.id,
        prompt,
        engine: aiEndpoint().openAi ? "openai-web" : ENGINE,
        mentioned: Boolean(matchedBy),
        matchedBy,
        answer: answer.text.slice(0, ANSWER_MAX),
        sources: answer.sources.slice(0, 15),
      },
    });
  } catch (error) {
    await refund(shop, "ai", AI_COST.visibility);
    throw error;
  }
}

export type VisibilityPayload = { prompts: string[] };

registerJob(VISIBILITY_JOB, async (ctx) => {
  const prompts = cleanPrompts((ctx.job.payload as unknown as VisibilityPayload).prompts);
  if (!prompts.length) throw new PermanentError("Add at least one question first.");
  await ctx.progress(0, prompts.length);
  let mentioned = 0;
  let failed = 0;
  let lastError = "";
  for (let i = 0; i < prompts.length; i++) {
    if (await ctx.cancelled()) break;
    try {
      // Re-read the shop: the plan or overage may change mid-run.
      const shop = await prisma.shop.findUniqueOrThrow({ where: { id: ctx.shop.id } });
      if ((await checkPrompt(shop, prompts[i])).mentioned) mentioned++;
    } catch (error) {
      if (error instanceof LimitError) throw new PermanentError(error.message);
      failed++;
      lastError = error instanceof AiError ? error.message : "The check failed.";
      if (!(error instanceof AiError)) console.error("Visibility check failed", error);
    }
    await ctx.progress(i + 1);
  }
  if (failed === prompts.length) throw new PermanentError(lastError || "Every check failed. Try again later.");
  return { checked: prompts.length - failed, mentioned, failed };
});

export type PromptReport = {
  prompt: string;
  latest: { id: string; mentioned: boolean; matchedBy: string | null; answer: string; sources: Source[]; at: string };
  previous: boolean | null;
  runs: number;
};

export async function visibilityReport(shopId: string, prompts: string[], hosts: string[]) {
  const checks = await prisma.visibilityCheck.findMany({ where: { shopId }, orderBy: { createdAt: "desc" }, take: 500 });
  const rows: PromptReport[] = [];
  for (const prompt of prompts) {
    const runs = checks.filter((c) => c.prompt === prompt);
    if (!runs.length) continue;
    const [latest, previous] = runs;
    rows.push({
      prompt,
      latest: {
        id: latest.id,
        mentioned: latest.mentioned,
        matchedBy: latest.matchedBy,
        answer: latest.answer,
        sources: (latest.sources ?? []) as Source[],
        at: latest.createdAt.toISOString(),
      },
      previous: previous ? previous.mentioned : null,
      runs: runs.length,
    });
  }
  // Which sites the assistant leans on: likely competitors and places to be listed.
  const counts = new Map<string, number>();
  for (const row of rows) {
    const domains = new Set(row.latest.sources.map((s) => hostOf(s.url)).filter((h): h is string => Boolean(h) && !belongs(h, hosts)));
    for (const d of domains) counts.set(d, (counts.get(d) ?? 0) + 1);
  }
  const topSites = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([domain, count]) => ({ domain, count }));
  const share = rows.length ? Math.round((rows.filter((r) => r.latest.mentioned).length / rows.length) * 100) : null;
  return { rows, topSites, share };
}

const IDEAS_SCHEMA = {
  type: "object",
  properties: { prompts: { type: "array", items: { type: "string" } } },
  required: ["prompts"],
  additionalProperties: false,
};

/** Five realistic shopper questions this store should be the answer to. */
export async function promptIdeas(admin: AdminGraphql, shop: Shop): Promise<string[]> {
  const settings = readSettings(shop.settings);
  const [products, collections] = await Promise.all([listProducts(admin, 30, "status:active"), listCollections(admin, 15)]);
  await spend(shop, "ai", AI_COST.ideas, "visibility ideas");
  try {
    const answer = await askJson<{ prompts: string[] }>({
      plan: shop.plan,
      system: [
        "You suggest questions shoppers type into AI assistants like ChatGPT, Claude or Perplexity when looking for products to buy.",
        "Write 5 natural questions this store's products should be a great answer to. Make them specific (product type, use, budget or style) but never mention the store's name.",
        languageRule(settings),
      ].join("\n"),
      user: JSON.stringify({ products: products.map((p) => p.title), collections: collections.map((c) => c.title) }),
      schema: IDEAS_SCHEMA,
    });
    return cleanPrompts(answer.prompts).slice(0, 5);
  } catch (error) {
    await refund(shop, "ai", AI_COST.ideas);
    throw error;
  }
}
