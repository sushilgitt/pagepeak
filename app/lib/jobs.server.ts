import type { Job, Shop } from "@prisma/client";
import prisma from "../db.server";
import { unauthenticated } from "../shopify.server";
import type { AdminGraphql } from "./shop.server";

/**
 * Postgres-backed job queue. Worker loops run inside the web process and
 * claim jobs with FOR UPDATE SKIP LOCKED, so several containers are safe.
 * A job whose process died is reclaimed once its lock is older than
 * LOCK_TIMEOUT_MS; handlers refresh the lock each time they report progress.
 */

export interface JobContext {
  job: Job;
  shop: Shop;
  admin: AdminGraphql;
  progress: (done: number, total?: number) => Promise<void>;
  /** True once the merchant cancelled; long handlers check between items. */
  cancelled: () => Promise<boolean>;
}

export type JobHandler = (ctx: JobContext) => Promise<unknown>;

/** A failure a retry won't fix (bad input, plan limit). The message is shown to the merchant. */
export class PermanentError extends Error {}

const handlers = new Map<string, JobHandler>();
const POLL_MS = 1500;
const LOCK_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 3;
const CONCURRENCY = Math.max(1, Number(process.env.PAGEPEAK_WORKERS || 3));

export function registerJob(type: string, handler: JobHandler) {
  handlers.set(type, handler);
}

export function enqueue(shopId: string, type: string, payload: object = {}, runAfter = new Date()) {
  return prisma.job.create({ data: { shopId, type, payload, runAfter } });
}

/** The newest job of a type that is still queued or running. */
export function activeJob(shopId: string, type: string) {
  return prisma.job.findFirst({
    where: { shopId, type, status: { in: ["QUEUED", "RUNNING"] } },
    orderBy: { createdAt: "desc" },
  });
}

export function latestJob(shopId: string, type: string) {
  return prisma.job.findFirst({ where: { shopId, type }, orderBy: { createdAt: "desc" } });
}

/** Queues a job unless one of the same type is already waiting or running. */
export async function enqueueOnce(shopId: string, type: string, payload: object = {}) {
  return (await activeJob(shopId, type)) ?? enqueue(shopId, type, payload);
}

export async function cancelJob(shopId: string, id: string) {
  await prisma.job.updateMany({
    where: { id, shopId, status: { in: ["QUEUED", "RUNNING"] } },
    data: { status: "CANCELLED", finishedAt: new Date(), lockedAt: null },
  });
}

async function claim(): Promise<Job | null> {
  const stale = new Date(Date.now() - LOCK_TIMEOUT_MS);
  // Only types this process can run: during a rolling deploy an older
  // process must leave a newer job type for a newer one.
  const types = [...handlers.keys()];
  if (!types.length) return null;
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    UPDATE "Job"
       SET status = 'RUNNING', "lockedAt" = now(), "startedAt" = COALESCE("startedAt", now()), attempts = attempts + 1
     WHERE id = (
       SELECT id FROM "Job"
        WHERE type = ANY(${types})
          AND ((status = 'QUEUED' AND "runAfter" <= now())
            OR (status = 'RUNNING' AND "lockedAt" < ${stale}))
        ORDER BY "runAfter"
        LIMIT 1
        FOR UPDATE SKIP LOCKED
     )
    RETURNING id`;
  if (!rows.length) return null;
  return prisma.job.findUnique({ where: { id: rows[0].id } });
}

async function run(job: Job) {
  const shop = await prisma.shop.findUnique({ where: { id: job.shopId } });
  const handler = handlers.get(job.type);
  if (!shop || shop.uninstalledAt || !handler) {
    await prisma.job.update({
      where: { id: job.id },
      data: { status: "FAILED", error: handler ? "Store unavailable" : `No handler for ${job.type}`, finishedAt: new Date() },
    });
    return;
  }

  try {
    const { admin } = await unauthenticated.admin(shop.domain);
    const result = await handler({
      job,
      shop,
      admin,
      progress: async (done, total) => {
        await prisma.job.update({
          where: { id: job.id },
          data: { progress: done, ...(total !== undefined ? { total } : {}), lockedAt: new Date() },
        });
      },
      cancelled: async () =>
        (await prisma.job.findUnique({ where: { id: job.id }, select: { status: true } }))?.status === "CANCELLED",
    });
    // updateMany on RUNNING: a cancelled job keeps its CANCELLED status.
    await prisma.job.updateMany({
      where: { id: job.id, status: "RUNNING" },
      data: { status: "DONE", result: (result ?? {}) as object, finishedAt: new Date(), lockedAt: null },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Job ${job.type} ${job.id} failed`, error);
    const retry = job.attempts < MAX_ATTEMPTS && !(error instanceof PermanentError);
    await prisma.job.updateMany({
      where: { id: job.id, status: "RUNNING" },
      data: retry
        ? { status: "QUEUED", error: message, lockedAt: null, runAfter: new Date(Date.now() + job.attempts * 60_000) }
        : { status: "FAILED", error: message, finishedAt: new Date(), lockedAt: null },
    });
  }
}

declare global {
  // eslint-disable-next-line no-var
  var pagepeakWorker: boolean | undefined;
}

/** Starts the worker loops once per process. */
export function startWorker() {
  if (global.pagepeakWorker || process.env.PAGEPEAK_WORKER === "off") return;
  global.pagepeakWorker = true;
  for (let i = 0; i < CONCURRENCY; i++) void loop();
}

async function loop() {
  for (;;) {
    try {
      const job = await claim();
      if (job) {
        await run(job);
        continue;
      }
    } catch (error) {
      console.error("Job worker error", error);
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

/** The shape the admin polls for a progress bar. */
export function jobView(job: Job | null) {
  if (!job) return null;
  return {
    id: job.id,
    type: job.type,
    status: job.status,
    progress: job.progress,
    total: job.total,
    error: job.error,
    result: job.result,
    createdAt: job.createdAt.toISOString(),
    finishedAt: job.finishedAt?.toISOString() ?? null,
  };
}
export type JobView = NonNullable<ReturnType<typeof jobView>>;
