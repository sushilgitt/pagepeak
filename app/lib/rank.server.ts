import prisma from "../db.server";
import { GoogleError, isoDay, searchAnalytics, type Row } from "./google.server";
import { PermanentError, enqueue, registerJob } from "./jobs.server";
import { PLANS } from "./plans";

/**
 * Rank tracking from Search Console: the average Google position of each
 * tracked keyword per day. One sync a day keeps the last weeks filled in
 * (Search Console data arrives 2-3 days late), and backfills new keywords.
 */

export const RANK_JOB = "rank.sync";
const DAYS = 35;
const CHUNK = 25;
const DAY_MS = 86_400_000;

export function normalizeKeyword(text: string) {
  return text.replace(/\s+/g, " ").trim().toLowerCase().slice(0, 100);
}

/** RE2 (Search Console's regex engine) escaping. */
export function escapeRegex(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function trackLimit(plan: keyof typeof PLANS) {
  return PLANS[plan].features.rankTracking;
}

/** Runs a sync soon: brings the queued daily run forward, or queues one. */
export async function requestRankSync(shopId: string) {
  const queued = await prisma.job.findFirst({ where: { shopId, type: RANK_JOB, status: "QUEUED" }, orderBy: { runAfter: "asc" } });
  if (queued) {
    await prisma.job.update({ where: { id: queued.id }, data: { runAfter: new Date() } });
    return queued;
  }
  const running = await prisma.job.findFirst({ where: { shopId, type: RANK_JOB, status: "RUNNING" } });
  return running ?? enqueue(shopId, RANK_JOB, {});
}

/** Rows of one day's query data → snapshot rows for tracked keywords. */
export function snapshotsFrom(rows: Row[], ids: Map<string, string>) {
  return rows.flatMap((row) => {
    const [date, query] = row.keys;
    const keywordId = ids.get(query?.toLowerCase());
    return keywordId && date
      ? [{ keywordId, date: new Date(`${date}T00:00:00Z`), position: Math.round(row.position * 10) / 10, clicks: row.clicks, impressions: row.impressions }]
      : [];
  });
}

registerJob(RANK_JOB, async (ctx) => {
  const shopId = ctx.shop.id;
  const connection = await prisma.googleConnection.findUnique({ where: { shopId } });
  const keywords = await prisma.keyword.findMany({ where: { shopId }, orderBy: { createdAt: "asc" }, take: trackLimit(ctx.shop.plan) });
  if (!connection?.refreshToken || !connection.siteUrl) return { skipped: "not connected" };

  let saved = 0;
  try {
    await ctx.progress(0, Math.ceil(keywords.length / CHUNK));
    for (let i = 0; i < keywords.length; i += CHUNK) {
      const chunk = keywords.slice(i, i + CHUNK);
      const rows = await searchAnalytics(shopId, connection.siteUrl, {
        startDate: isoDay(DAYS),
        endDate: isoDay(0),
        dimensions: ["date", "query"],
        rowLimit: 25000,
        dataState: "all",
        dimensionFilterGroups: [{ filters: [{ dimension: "query", operator: "includingRegex", expression: `^(${chunk.map((k) => escapeRegex(k.keyword)).join("|")})$` }] }],
      });
      const snapshots = snapshotsFrom(rows, new Map(chunk.map((k) => [k.keyword, k.id])));
      for (const s of snapshots) {
        await prisma.rankSnapshot.upsert({
          where: { keywordId_date: { keywordId: s.keywordId, date: s.date } },
          create: s,
          update: { position: s.position, clicks: s.clicks, impressions: s.impressions },
        });
      }
      saved += snapshots.length;
      await ctx.progress(i / CHUNK + 1);
    }
    await prisma.googleConnection.update({ where: { shopId }, data: { lastSyncAt: new Date(), error: null } });
  } catch (error) {
    if (error instanceof GoogleError) {
      await prisma.googleConnection.updateMany({ where: { shopId }, data: { error: error.message } });
      throw new PermanentError(error.message);
    }
    throw error;
  } finally {
    await scheduleNext(shopId, ctx.job.id);
  }
  return { keywords: keywords.length, saved };
});

/** Keeps exactly one future daily run while the shop is connected. */
async function scheduleNext(shopId: string, currentJobId: string) {
  const connection = await prisma.googleConnection.findUnique({ where: { shopId } });
  if (!connection?.refreshToken) return;
  const other = await prisma.job.findFirst({ where: { shopId, type: RANK_JOB, status: "QUEUED", id: { not: currentJobId } } });
  if (!other) await enqueue(shopId, RANK_JOB, {}, new Date(Date.now() + DAY_MS));
}

export type KeywordReport = {
  id: string;
  keyword: string;
  /** Average position over the last 7 days with data (impression-weighted). */
  position: number | null;
  /** The same for the 7 days before; null when unknown. */
  previous: number | null;
  clicks: number;
  impressions: number;
  /** Daily positions, oldest first, for a sparkline. */
  trend: { date: string; position: number }[];
};

type Snap = { date: Date; position: number; clicks: number; impressions: number };

function weighted(snaps: Snap[]) {
  const impressions = snaps.reduce((n, s) => n + s.impressions, 0);
  if (!snaps.length) return null;
  const value = impressions ? snaps.reduce((n, s) => n + s.position * s.impressions, 0) / impressions : snaps.reduce((n, s) => n + s.position, 0) / snaps.length;
  return Math.round(value * 10) / 10;
}

/** Splits a keyword's snapshots into the latest week with data and the week before it. */
export function summarize(snaps: Snap[]): Pick<KeywordReport, "position" | "previous" | "clicks" | "impressions" | "trend"> {
  const sorted = [...snaps].sort((a, b) => a.date.getTime() - b.date.getTime());
  const last = sorted.at(-1)?.date.getTime() ?? 0;
  const recent = sorted.filter((s) => s.date.getTime() > last - 7 * DAY_MS);
  const before = sorted.filter((s) => s.date.getTime() <= last - 7 * DAY_MS && s.date.getTime() > last - 14 * DAY_MS);
  const month = sorted.filter((s) => s.date.getTime() > last - 28 * DAY_MS);
  return {
    position: weighted(recent),
    previous: weighted(before),
    clicks: month.reduce((n, s) => n + s.clicks, 0),
    impressions: month.reduce((n, s) => n + s.impressions, 0),
    trend: sorted.map((s) => ({ date: s.date.toISOString().slice(0, 10), position: s.position })),
  };
}

export async function keywordReport(shopId: string): Promise<KeywordReport[]> {
  const keywords = await prisma.keyword.findMany({
    where: { shopId },
    orderBy: { createdAt: "asc" },
    include: { ranks: { where: { date: { gte: new Date(Date.now() - 40 * DAY_MS) } } } },
  });
  return keywords.map((k) => ({ id: k.id, keyword: k.keyword, ...summarize(k.ranks) }));
}

// Top queries are read live, cached briefly so moving around the admin stays quick.
const cache = new Map<string, { at: number; rows: Row[] }>();
export async function topQueries(shopId: string, siteUrl: string): Promise<Row[]> {
  const key = `${shopId}|${siteUrl}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.rows;
  const rows = await searchAnalytics(shopId, siteUrl, { startDate: isoDay(30), endDate: isoDay(2), dimensions: ["query"], rowLimit: 250 });
  cache.set(key, { at: Date.now(), rows });
  return rows;
}
export function clearTopQueries(shopId: string) {
  for (const key of cache.keys()) if (key.startsWith(`${shopId}|`)) cache.delete(key);
}

/** Queries on page 1-2 with real impressions: a little work could move them up. */
export function isOpportunity(row: Row) {
  return row.position >= 4 && row.position <= 20 && row.impressions >= 20;
}
