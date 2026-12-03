import type { Prisma } from "@prisma/client";
import prisma from "../../db.server";
import { PermanentError, registerJob, type JobContext } from "../jobs.server";
import { absolute, listArticles, listCollections, listPages, listProducts, type Resource } from "../resources.server";
import { readSettings } from "../settings";
import { storefrontUrl } from "../shop.server";
import { isPasswordPage, mapLimit, sameHost, Storefront } from "../storefront.server";
import { LimitError, refund, spend, usageFor } from "../usage.server";
import { parsePage } from "./parse";
import { checkDuplicates, checkPage, pageScore, siteScore, summarize, type Issue } from "./rules";

/**
 * The full-site audit job: list every published resource through the Admin
 * API, fetch each storefront page, run the rules on the rendered HTML, then
 * check every internal link those pages contain.
 *
 * Audit pages are charged before the crawl and refunded if it is cancelled or
 * fails, so a cancelled audit costs nothing and leaves no half-saved results.
 */

export const AUDIT_JOB = "audit";
const PAGE_CONCURRENCY = 4;
const LINK_CONCURRENCY = 8;
const MAX_LINKS = 2000;
const KEEP_AUDITS = 10;

/** Storefront paths that aren't content: carts, checkout, customer accounts. */
const SKIP_LINK = /^\/(cart|checkout|checkouts|account|password|challenge)(\/|$)|^\/[a-z]{2}(-[a-z]{2})?\/(cart|checkout|account)(\/|$)/i;

export interface Target {
  url: string;
  resourceType: string;
  resourceId: string | null;
}

/**
 * Home first, then products, collections, pages and articles interleaved, so
 * a plan limit cuts a mix rather than only products.
 */
export function pickTargets(base: string, lists: Resource[][], limit: number): Target[] {
  const typed = lists.map((list) =>
    list
      .filter((r) => r.url)
      .map((r) => ({ url: absolute(r.url!, base), resourceType: r.type, resourceId: r.id })),
  );
  const all: Target[] = [{ url: absolute("/", base), resourceType: "home", resourceId: null }];
  const seen = new Set(all.map((t) => t.url));
  for (let i = 0; typed.some((list) => i < list.length); i++) {
    for (const list of typed) {
      const target = list[i];
      if (target && !seen.has(target.url)) {
        seen.add(target.url);
        all.push(target);
      }
    }
  }
  return Number.isFinite(limit) ? all.slice(0, limit) : all;
}

/** Internal links worth checking: same store, not cart/checkout/account, not already audited. */
export function linksToCheck(sources: Map<string, string>, audited: Set<string>, base: string, max = MAX_LINKS) {
  return [...sources.keys()]
    .filter((link) => sameHost(link, base) && !audited.has(link) && !SKIP_LINK.test(new URL(link).pathname))
    .slice(0, max);
}

interface PageResult extends Target {
  status: number;
  title: string | null;
  description: string | null;
  issues: Issue[];
  links: string[];
}

async function runAudit(ctx: JobContext) {
  const { shop, job, admin } = ctx;
  const settings = readSettings(shop.settings);
  const base = storefrontUrl(shop);
  const allowance = (await usageFor(shop)).left("auditPages");
  if (allowance <= 0 && !shop.overage) {
    throw new PermanentError("No audit pages left this period. Upgrade your plan to audit more pages.");
  }

  const storefront = new Storefront(base, settings.storefrontPassword);
  const home = await storefront.get(base);
  if (home.status === 0) throw new Error(`Couldn't reach ${base}.`);
  if (isPasswordPage(home.html, home.finalUrl) && !(await storefront.unlock())) {
    throw new PermanentError(
      settings.storefrontPassword
        ? "The storefront password in Settings didn't open the store. Check it and try again."
        : "Your store is password protected. Add the storefront password in Settings so the audit can read your pages.",
    );
  }

  // With overage on, the plan allowance doesn't cap the crawl.
  const limit = shop.overage ? Infinity : allowance;
  // A fair share per type, so a big catalog still leaves room for pages and posts.
  const per = Number.isFinite(limit) ? Math.max(5, Math.ceil(limit / 2)) : Infinity;
  const lists = await Promise.all([
    listProducts(admin, per),
    listCollections(admin, per),
    listPages(admin, per),
    listArticles(admin, per),
  ]);
  const targets = pickTargets(base, lists, limit);

  try {
    await spend(shop, "auditPages", targets.length, `audit job ${job.id}`);
  } catch (error) {
    if (error instanceof LimitError) throw new PermanentError(error.message);
    throw error;
  }
  const giveBack = () => refund(shop, "auditPages", targets.length, `audit job ${job.id} not completed`);

  try {
    const result = await crawl(ctx, storefront, base, targets);
    if (!result) {
      await giveBack();
      return { cancelled: true };
    }
    return result;
  } catch (error) {
    await giveBack();
    throw error;
  }
}

/** Crawls, scores and saves. Returns null when the merchant cancelled. */
async function crawl(ctx: JobContext, storefront: Storefront, base: string, targets: Target[]) {
  const { shop, job } = ctx;
  await ctx.progress(0, targets.length);

  const results: PageResult[] = [];
  let done = 0;
  let cancelled = false;
  await mapLimit(targets, PAGE_CONCURRENCY, async (target) => {
    if (cancelled || (done % 10 === 0 && (cancelled = await ctx.cancelled()))) return;
    const page = await storefront.get(target.url);
    const facts = parsePage(page.finalUrl || target.url, page.status, page.html, target.resourceType);
    results.push({
      ...target,
      status: page.status,
      title: facts.title,
      description: facts.description,
      issues: checkPage(facts),
      links: facts.links,
    });
    done++;
    if (done % 5 === 0) await ctx.progress(done);
  });
  if (cancelled || (await ctx.cancelled())) return null;

  // Only pages that loaded take part in duplicate checks.
  checkDuplicates(results.filter((r) => r.status > 0 && r.status < 400));
  const scored = results.map((page) => ({ ...page, score: pageScore(page.issues) }));

  // Each internal link once, remembering one page it appears on.
  const sources = new Map<string, string>();
  for (const page of scored) for (const link of page.links) if (!sources.has(link)) sources.set(link, page.url);
  const audited = new Map(scored.map((page) => [page.url, page.status]));
  const toCheck = linksToCheck(sources, new Set(audited.keys()), base);
  await ctx.progress(done, targets.length + toCheck.length);

  const broken: { url: string; sourceUrl: string; status: number }[] = [];
  for (const [url, status] of audited) {
    if ((status >= 400 || status === 0) && sources.has(url)) broken.push({ url, sourceUrl: sources.get(url)!, status });
  }
  let checked = 0;
  await mapLimit(toCheck, LINK_CONCURRENCY, async (url) => {
    if (cancelled || (checked % 25 === 0 && (cancelled = await ctx.cancelled()))) return;
    const status = await storefront.status(url);
    if (status >= 400 || status === 0) broken.push({ url, sourceUrl: sources.get(url)!, status });
    checked++;
    if (checked % 20 === 0) await ctx.progress(done + checked);
  });
  if (cancelled) return null;

  const score = siteScore(scored);
  const summary = { ...summarize(scored), broken_links: broken.length };

  const auditId = await prisma.$transaction(async (tx) => {
    const audit = await tx.audit.create({
      data: { shopId: shop.id, jobId: job.id, score, pages: scored.length, summary, finishedAt: new Date() },
    });
    await tx.auditPage.createMany({
      data: scored.map((page) => ({
        auditId: audit.id,
        url: page.url,
        resourceType: page.resourceType,
        resourceId: page.resourceId,
        status: page.status,
        title: page.title,
        description: page.description,
        score: page.score,
        issues: page.issues as unknown as Prisma.InputJsonValue,
      })),
    });
    // This scan's broken links replace the previous scan's open ones.
    await tx.link.deleteMany({ where: { shopId: shop.id, fixed: false } });
    if (broken.length) {
      await tx.link.createMany({ data: broken.map((link) => ({ shopId: shop.id, ...link })), skipDuplicates: true });
    }
    return audit.id;
  }, { timeout: 60_000 });

  await pruneAudits(shop.id);
  await ctx.progress(targets.length + toCheck.length);
  return { auditId, score, pages: scored.length, brokenLinks: broken.length };
}

/** Keeps the newest KEEP_AUDITS audits per shop. */
async function pruneAudits(shopId: string) {
  const old = await prisma.audit.findMany({
    where: { shopId },
    orderBy: { createdAt: "desc" },
    skip: KEEP_AUDITS,
    select: { id: true },
  });
  if (old.length) await prisma.audit.deleteMany({ where: { id: { in: old.map((a) => a.id) } } });
}

registerJob(AUDIT_JOB, runAudit);

/** The latest finished audit and the one before it, for the trend. */
export function latestAudits(shopId: string) {
  return prisma.audit.findMany({
    where: { shopId, finishedAt: { not: null } },
    orderBy: { createdAt: "desc" },
    take: 2,
  });
}
