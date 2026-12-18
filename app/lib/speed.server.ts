import type { Prisma, SpeedTest } from "@prisma/client";
import prisma from "../db.server";
import { PermanentError, registerJob } from "./jobs.server";
import { runLab } from "./lab.server";
import { SPEED_PAGES, STRATEGIES, isPasswordRedirect, parsePsi, type PsiResult, type SpeedPage, type Strategy } from "./psi";
import { absolute, listCollections, listProducts } from "./resources.server";
import { storefrontSession } from "./storefront.server";
import { readSettings } from "./settings";
import { storefrontUrl, type AdminGraphql } from "./shop.server";

/**
 * Core Web Vitals from Google's PageSpeed Insights API. It works without a key
 * on Google's shared quota; PAGEPEAK_PSI_KEY (a Google Cloud API key with the
 * PageSpeed Insights API on) gives the app a quota of its own.
 */

export const SPEED_JOB = "speed.test";
const PSI_URL = "https://www.googleapis.com/pagespeedonline/v5/runPagespeed";
/** Tests kept per shop; the oldest go first (the very first of each page stays as "before"). */
const KEEP = 60;

let fetchPsi: (url: string) => Promise<Response> = (url) => fetch(url, { signal: AbortSignal.timeout(150_000) });
/** Tests replace the network call. */
export function setPsiFetchForTests(fn: typeof fetchPsi) {
  fetchPsi = fn;
}

let lab: typeof runLab = runLab;
/** Tests replace the browser run. */
export function setLabForTests(fn: typeof runLab) {
  lab = fn;
}

/**
 * PageSpeed first; when Google refuses (no quota left, bad key, an outage) the
 * page is measured in our own browser instead, so a test never depends on
 * Google's quota. If that fails too, the PageSpeed error is the one shown.
 */
export async function measurePublic(url: string, strategy: Strategy): Promise<{ result: PsiResult; viaLab: boolean }> {
  try {
    return { result: await runPsi(url, strategy), viaLab: false };
  } catch (psiError) {
    console.warn(`PageSpeed failed for ${url}; measuring in the lab instead`, psiError instanceof Error ? psiError.message : psiError);
    try {
      return { result: await lab(url, strategy, ""), viaLab: true };
    } catch (labError) {
      console.error(`Lab speed test failed for ${url}`, labError);
      throw psiError;
    }
  }
}

export async function runPsi(url: string, strategy: Strategy): Promise<PsiResult> {
  const query = new URLSearchParams({ url, strategy, category: "performance" });
  if (process.env.PAGEPEAK_PSI_KEY) query.set("key", process.env.PAGEPEAK_PSI_KEY);
  const response = await fetchPsi(`${PSI_URL}?${query}`);
  const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
  if (response.status === 429) throw new PermanentError("Google's PageSpeed service is busy. Try again in a few minutes.");
  if (!response.ok || !body || body.error) {
    const message = body?.error?.message ?? `HTTP ${response.status}`;
    // A page that won't load won't load on a retry either; Google's 5xx might.
    if (response.status >= 400 && response.status < 500) throw new PermanentError(`PageSpeed couldn't test ${url}: ${message}`);
    throw new Error(`PageSpeed couldn't test ${url}: ${message}`);
  }
  return parsePsi(body);
}

/** The URL tested for a page type: the home page, a recent published product, or a collection. */
export async function pageUrl(admin: AdminGraphql, shop: { domain: string; primaryUrl: string | null }, page: SpeedPage) {
  const base = storefrontUrl(shop);
  if (page === "home") return `${base.replace(/\/$/, "")}/`;
  if (page === "product") {
    const url = (await listProducts(admin, 25, "status:active")).find((p) => p.url)?.url;
    if (!url) throw new PermanentError("No product is published to the online store yet.");
    return absolute(new URL(url, base).pathname, base);
  }
  const url = (await listCollections(admin, 5)).find((c) => c.url)?.url;
  if (!url) throw new PermanentError("The store has no published collections yet.");
  return absolute(new URL(url, base).pathname, base);
}

export type SpeedPayload = { page: SpeedPage };

registerJob(SPEED_JOB, async (ctx) => {
  const { page } = ctx.job.payload as unknown as SpeedPayload;
  if (!SPEED_PAGES.includes(page)) throw new PermanentError("Unknown page type.");
  const url = await pageUrl(ctx.admin, ctx.shop, page);
  // A password store can't be measured by PageSpeed (it only sees the password
  // page), so it is measured in our own browser with the stored password.
  const { storefrontPassword } = readSettings(ctx.shop.settings);
  const session = await storefrontSession(storefrontUrl(ctx.shop), storefrontPassword);
  if (session.state === "locked") {
    throw new PermanentError(
      storefrontPassword
        ? "The storefront password in Settings didn't open the store. Check it and try again."
        : "Your store is password protected. Add the storefront password in Settings so the speed test can measure your pages.",
    );
  }
  // Once one device was measured in the lab, the other is too: the two engines' scores don't compare.
  let useLab = session.state === "unlocked";
  await ctx.progress(0, STRATEGIES.length);
  const scores: Partial<Record<Strategy, number | null>> = {};
  for (let i = 0; i < STRATEGIES.length; i++) {
    if (await ctx.cancelled()) break;
    const strategy = STRATEGIES[i];
    let result: PsiResult;
    if (useLab) result = await lab(url, strategy, session.cookie);
    else {
      const measured = await measurePublic(url, strategy);
      result = measured.result;
      useLab = measured.viaLab;
    }
    if (session.state !== "unlocked" && isPasswordRedirect(result.finalUrl)) {
      throw new PermanentError(
        "Your store is password protected, so Google only sees the password page. Remove the password (Online Store → Preferences) to measure real pages.",
      );
    }
    await prisma.speedTest.create({
      data: {
        shopId: ctx.shop.id,
        url,
        page,
        strategy,
        score: result.score,
        lcpMs: result.lcpMs,
        cls: result.cls,
        tbtMs: result.tbtMs,
        fcpMs: result.fcpMs,
        siMs: result.siMs,
        field: (result.field ?? undefined) as Prisma.InputJsonValue | undefined,
      },
    });
    scores[strategy] = result.score;
    await ctx.progress(i + 1);
  }
  await pruneSpeedTests(ctx.shop.id);
  return { page, url, scores };
});

/** Keeps the newest KEEP tests, plus the first ("before") of every page and device. */
export async function pruneSpeedTests(shopId: string) {
  const tests = await prisma.speedTest.findMany({ where: { shopId }, orderBy: { createdAt: "asc" }, select: { id: true, page: true, strategy: true } });
  if (tests.length <= KEEP) return;
  const firsts = new Set<string>();
  const seen = new Set<string>();
  for (const t of tests) {
    const key = `${t.page}:${t.strategy}`;
    if (!seen.has(key)) {
      seen.add(key);
      firsts.add(t.id);
    }
  }
  const removable = tests.filter((t) => !firsts.has(t.id));
  const drop = removable.slice(0, tests.length - KEEP).map((t) => t.id);
  await prisma.speedTest.deleteMany({ where: { id: { in: drop } } });
}

export type SpeedRow = { page: SpeedPage; strategy: Strategy; before: SpeedTest; after: SpeedTest | null; runs: number };

/** Before/after per page and device: the first test since the history was cleared, and the newest. */
export async function speedReport(shopId: string): Promise<SpeedRow[]> {
  const tests = await prisma.speedTest.findMany({ where: { shopId }, orderBy: { createdAt: "asc" } });
  const rows: SpeedRow[] = [];
  for (const page of SPEED_PAGES) {
    for (const strategy of STRATEGIES) {
      const runs = tests.filter((t) => t.page === page && t.strategy === strategy);
      if (runs.length) rows.push({ page, strategy, before: runs[0], after: runs.length > 1 ? runs[runs.length - 1] : null, runs: runs.length });
    }
  }
  return rows;
}
