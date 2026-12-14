import type { NotFound, Shop } from "@prisma/client";
import prisma from "../db.server";
import { hasFeature } from "./plans";
import { listCollections, listPages, listProducts, type Resource } from "./resources.server";
import { readSettings } from "./settings";
import { assertNoUserErrors, gql, storefrontUrl, type AdminGraphql } from "./shop.server";
import { unlockedStorefront } from "./storefront.server";

/** Shopify URL redirects, the 404 log, and finding a good target for a dead URL. */

export type Redirect = { id: string; path: string; target: string };

/** Rows kept per shop in the 404 log; the least recently seen go first. */
export const NOT_FOUND_MAX = 2000;
/** Automatic redirects per shop per day: a bot spraying random URLs can't flood the store. */
export const AUTO_PER_DAY = 100;

// Shopify system paths and files a 404 there isn't ours to fix.
const SYSTEM_PATH = /^\/(cdn|checkouts?|cart|account|apps|admin|services|password|\.well-known|wpm@|web-pixels)(\/|$)|\.(php|aspx?|env|ini|sql|bak|xml)$/i;

export async function listRedirects(admin: AdminGraphql, opts: { first?: number; after?: string | null; query?: string } = {}) {
  const data = await gql<{ urlRedirects: { nodes: Redirect[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } }>(
    admin,
    `#graphql
      query PagePeakRedirects($first: Int!, $after: String, $query: String) {
        urlRedirects(first: $first, after: $after, query: $query, sortKey: ID, reverse: true) {
          nodes { id path target }
          pageInfo { hasNextPage endCursor }
        }
      }`,
    { first: opts.first ?? 50, after: opts.after ?? null, query: opts.query || null },
  );
  return data.urlRedirects;
}

/** What a merchant types, as a path Shopify accepts: "https://x.com/a?b" → "/a?b", "a" → "/a". */
export function toPath(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return "";
  let path: string;
  try {
    const url = new URL(trimmed);
    path = url.pathname + url.search;
  } catch {
    path = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  }
  try {
    return decodeURI(path);
  } catch {
    return path;
  }
}

/** A target: an absolute URL stays as is (another site), anything else becomes a path. */
export function toTarget(input: string): string {
  const trimmed = input.trim();
  return /^https?:\/\//i.test(trimmed) && !/^https?:\/\/[^/]*\.myshopify\.com/i.test(trimmed) ? trimmed : toPath(trimmed);
}

export async function createRedirect(admin: AdminGraphql, path: string, target: string): Promise<Redirect> {
  const from = toPath(path);
  const to = toTarget(target);
  if (!from || !to) throw new Error("Both the old path and the target are needed.");
  if (from === "/") throw new Error("The home page can't be redirected.");
  if (from === to) throw new Error("A page can't redirect to itself.");
  const data = await gql<{ urlRedirectCreate: { urlRedirect: Redirect | null; userErrors: { message: string }[] } }>(
    admin,
    `#graphql
      mutation PagePeakRedirectCreate($urlRedirect: UrlRedirectInput!) {
        urlRedirectCreate(urlRedirect: $urlRedirect) {
          urlRedirect { id path target }
          userErrors { field message }
        }
      }`,
    { urlRedirect: { path: from, target: to } },
  );
  assertNoUserErrors(data.urlRedirectCreate.userErrors, "Redirect");
  return data.urlRedirectCreate.urlRedirect!;
}

export async function deleteRedirect(admin: AdminGraphql, id: string) {
  const data = await gql<{ urlRedirectDelete: { userErrors: { message: string }[] } }>(
    admin,
    `#graphql
      mutation PagePeakRedirectDelete($id: ID!) {
        urlRedirectDelete(id: $id) { userErrors { field message } }
      }`,
    { id },
  );
  assertNoUserErrors(data.urlRedirectDelete.userErrors, "Redirect");
}

/**
 * After a redirect from `path`, the broken links and 404 rows for it are
 * resolved. Broken links are stored as full URLs, so match on their path.
 */
export async function markResolved(shopId: string, path: string, target: string) {
  const links = await prisma.link.findMany({ where: { shopId, fixed: false }, select: { id: true, url: true } });
  const ids = links.filter((l) => samePath(l.url, path)).map((l) => l.id);
  await prisma.$transaction([
    prisma.link.updateMany({ where: { id: { in: ids } }, data: { fixed: true } }),
    prisma.notFound.updateMany({ where: { shopId, path }, data: { redirectTo: target } }),
  ]);
}

function samePath(url: string, path: string) {
  try {
    const u = new URL(url, "https://x");
    return toPath(u.pathname + u.search) === path || toPath(u.pathname) === path;
  } catch {
    return false;
  }
}

const STOP_WORDS = new Set(["products", "product", "collections", "collection", "pages", "blogs", "the", "and", "for", "all", "new", "old", "copy"]);

/** Words of a URL path or title, for matching a dead URL to a live page. */
export function tokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/\?.*$/, "")
    .replace(/\.(html?|php|aspx?)$/, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length > 1 && !STOP_WORDS.has(t) && !/^\d{1,4}$/.test(t));
}

type Candidate = Pick<Resource, "type" | "handle" | "title" | "url">;

/**
 * The live page most like a dead path: words shared with its handle and title,
 * with a bonus for the same section (a dead product goes to a product). Null
 * when nothing shares at least half the words.
 */
export function bestMatch(path: string, candidates: Candidate[]): string | null {
  // A locale prefix (/fr/, /en-ca/) is not part of what the page was about.
  const bare = path.replace(/^\/[a-z]{2}(?:-[a-z]{2})?(?=\/)/i, "");
  const wanted = new Set(tokens(bare));
  if (!wanted.size) return null;
  const section = /^\/(products|collections|pages|blogs)\//i.exec(bare)?.[1]?.toLowerCase();
  let best: { url: string; score: number } | null = null;
  for (const candidate of candidates) {
    if (!candidate.url) continue;
    const words = new Set([...tokens(candidate.handle), ...tokens(candidate.title)]);
    let overlap = 0;
    for (const word of wanted) if (words.has(word)) overlap++;
    // Shared words over the larger set: "tee" alone shouldn't win "organic-cotton-tee".
    const ratio = overlap / Math.max(wanted.size, words.size);
    if (ratio < 0.5) continue;
    // The same section only breaks ties between good matches.
    const score = ratio + (section && `${candidate.type}s` === section ? 0.25 : 0);
    if (!best || score > best.score) best = { url: new URL(candidate.url, "https://x").pathname, score };
  }
  return best?.url ?? null;
}

const candidateCache = new Map<string, { at: number; list: Candidate[] }>();

/** Live pages to match dead URLs against; cached per process for 10 minutes. */
export async function matchCandidates(shopDomain: string, admin: AdminGraphql): Promise<Candidate[]> {
  const cached = candidateCache.get(shopDomain);
  if (cached && Date.now() - cached.at < 10 * 60_000) return cached.list;
  const [products, collections, pages] = await Promise.all([
    listProducts(admin, 2000, "status:active"),
    listCollections(admin, 500),
    listPages(admin, 200),
  ]);
  const list = [...products, ...collections, ...pages].map(({ type, handle, title, url }) => ({ type, handle, title, url }));
  if (candidateCache.size > 500) candidateCache.clear();
  candidateCache.set(shopDomain, { at: Date.now(), list });
  return list;
}

/** Path of a reported 404, or null for paths that aren't worth logging. Query strings are dropped. */
export function notFoundPath(raw: string): string | null {
  const path = toPath(String(raw).split(/[?#]/)[0]).slice(0, 500);
  if (!path || path === "/" || SYSTEM_PATH.test(path)) return null;
  return path;
}

/**
 * Where a broken link was clicked: the referring page without its query string
 * or fragment, which on other sites can carry search terms or personal tokens.
 */
export function referrerPage(referrer: string | null | undefined): string | null {
  if (!referrer) return null;
  try {
    const url = new URL(referrer);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return `${url.origin}${url.pathname}`.slice(0, 500);
  } catch {
    return null;
  }
}

/** Records a 404 from the storefront; keeps the log at NOT_FOUND_MAX rows. */
export async function recordNotFound(shopId: string, rawPath: string, referrer: string | null): Promise<NotFound | null> {
  const path = notFoundPath(rawPath);
  if (!path) return null;
  const ref = referrerPage(referrer);
  const row = await prisma.notFound.upsert({
    where: { shopId_path: { shopId, path } },
    create: { shopId, path, referrer: ref },
    update: { hits: { increment: 1 }, lastSeen: new Date(), ...(ref ? { referrer: ref } : {}) },
  });
  if (row.hits === 1) {
    const extra = (await prisma.notFound.count({ where: { shopId } })) - NOT_FOUND_MAX;
    if (extra > 0) {
      const oldest = await prisma.notFound.findMany({ where: { shopId }, orderBy: { lastSeen: "asc" }, take: extra, select: { id: true } });
      await prisma.notFound.deleteMany({ where: { id: { in: oldest.map((o) => o.id) } } });
    }
  }
  return row;
}

/**
 * Handles a 404 the embed reported. Returns where to send this visitor, if
 * anywhere. With auto-redirect on (Pro), a close live match becomes a
 * permanent Shopify redirect after re-checking that the path really is a 404.
 * The fallback target only redirects the visitor: making it permanent would
 * let anyone fill the store with redirects by requesting random URLs.
 */
export async function handleNotFound(
  admin: AdminGraphql | undefined,
  shop: Shop,
  report: { path?: unknown; referrer?: unknown },
  verify: (url: string) => Promise<number> = async (url) =>
    (await unlockedStorefront(storefrontUrl(shop), readSettings(shop.settings).storefrontPassword)).status(url),
): Promise<string | null> {
  if (typeof report.path !== "string") return null;
  const row = await recordNotFound(shop.id, report.path, typeof report.referrer === "string" ? report.referrer : null);
  if (!row || row.ignored) return null;
  if (row.redirectTo) return row.redirectTo;

  const { redirects } = readSettings(shop.settings);
  if (!admin || !redirects.auto404 || !hasFeature(shop.plan, "autoRedirect")) return null;
  const fallback = redirects.fallback ? toTarget(redirects.fallback) : null;

  let target: string | null = null;
  try {
    target = bestMatch(row.path, await matchCandidates(shop.domain, admin));
  } catch (error) {
    console.error(`Matching ${row.path} failed for ${shop.domain}`, error);
  }
  if (!target || target === row.path) return fallback && fallback !== row.path ? fallback : null;

  const today = await prisma.notFound.count({ where: { shopId: shop.id, autoAt: { gte: new Date(Date.now() - 86_400_000) } } });
  if (today >= AUTO_PER_DAY) return target;
  if ((await verify(new URL(row.path, storefrontUrl(shop)).toString())) !== 404) return null;
  try {
    await createRedirect(admin, row.path, target);
    await prisma.notFound.update({ where: { id: row.id }, data: { redirectTo: target, autoAt: new Date() } });
    await markResolved(shop.id, row.path, target);
  } catch (error) {
    // Usually "path already taken": a redirect exists, which is fine.
    console.error(`Auto redirect ${row.path} → ${target} failed for ${shop.domain}`, error);
  }
  return target;
}
