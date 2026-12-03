/**
 * Runs against a real Postgres (npm run db:up). Skipped unless
 * PAGEPEAK_DB_TESTS=1, so `npm test` stays database-free.
 *   PAGEPEAK_DB_TESTS=1 npx vitest run app/lib/db.integration.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../shopify.server", () => ({
  unauthenticated: { admin: async () => ({ admin: { graphql: async () => ({ json: async () => ({}) }) } }) },
}));

const enabled = process.env.PAGEPEAK_DB_TESTS === "1";
const DOMAIN = `itest-${Date.now()}.myshopify.com`;

describe.skipIf(!enabled)("database integration", async () => {
  const prisma = (await import("../db.server")).default;
  const { ensureShop, markUninstalled } = await import("./shop.server");
  const { spend, refund, usageFor, LimitError } = await import("./usage.server");
  const jobs = await import("./jobs.server");

  beforeAll(() => {
    process.env.PAGEPEAK_WORKERS = "2";
  });
  afterAll(async () => {
    await prisma.shop.deleteMany({ where: { domain: DOMAIN } });
    await prisma.$disconnect();
  });

  async function waitFor(id: string, statuses: string[], ms = 15000) {
    const until = Date.now() + ms;
    for (;;) {
      const job = await prisma.job.findUniqueOrThrow({ where: { id } });
      if (statuses.includes(job.status)) return job;
      if (Date.now() > until) throw new Error(`Job stuck in ${job.status}`);
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  it("creates the shop once under concurrent calls", async () => {
    const shops = await Promise.all(Array.from({ length: 5 }, () => ensureShop(DOMAIN)));
    expect(new Set(shops.map((s) => s.id)).size).toBe(1);
  });

  it("spends, refunds and enforces limits", async () => {
    const shop = await ensureShop(DOMAIN);
    await spend(shop, "ai", 25, "test");
    await expect(spend(shop, "ai", 10)).rejects.toBeInstanceOf(LimitError);
    await refund(shop, "ai", 5);
    expect((await usageFor(shop)).used.ai).toBe(20);
    await spend(shop, "ai", 10);
    expect((await usageFor(shop)).left("ai")).toBe(0);
  });

  it("runs, retries, fails permanently and cancels jobs", async () => {
    const shop = await ensureShop(DOMAIN);
    let flaky = 0;
    jobs.registerJob("itest-ok", async (ctx) => {
      await ctx.progress(1, 2);
      await ctx.progress(2);
      return { echoed: (ctx.job.payload as { value: number }).value };
    });
    jobs.registerJob("itest-flaky", async () => {
      if (++flaky < 2) throw new Error("transient");
      return { flaky };
    });
    jobs.registerJob("itest-bad", async () => {
      throw new jobs.PermanentError("bad input");
    });
    jobs.registerJob("itest-slow", async (ctx) => {
      for (let i = 0; i < 100; i++) {
        if (await ctx.cancelled()) return { stoppedAt: i };
        await new Promise((r) => setTimeout(r, 50));
      }
    });
    jobs.startWorker();

    const ok = await jobs.enqueue(shop.id, "itest-ok", { value: 7 });
    const done = await waitFor(ok.id, ["DONE", "FAILED"]);
    expect(done.status).toBe("DONE");
    expect(done.result).toEqual({ echoed: 7 });
    expect([done.progress, done.total]).toEqual([2, 2]);

    // A transient failure is retried after a delay; skip the wait.
    const flakyJob = await jobs.enqueue(shop.id, "itest-flaky");
    for (let i = 0; i < 50; i++) {
      const row = await prisma.job.findUniqueOrThrow({ where: { id: flakyJob.id } });
      if (row.attempts === 1 && row.status === "QUEUED") {
        expect(row.error).toBe("transient");
        expect(row.runAfter.getTime()).toBeGreaterThan(Date.now());
        await prisma.job.update({ where: { id: flakyJob.id }, data: { runAfter: new Date() } });
        break;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    const retried = await waitFor(flakyJob.id, ["DONE", "FAILED"]);
    expect(retried.status).toBe("DONE");
    expect(retried.attempts).toBe(2);

    const bad = await jobs.enqueue(shop.id, "itest-bad");
    const failed = await waitFor(bad.id, ["FAILED", "DONE"]);
    expect(failed.status).toBe("FAILED");
    expect(failed.error).toBe("bad input");
    expect(failed.attempts).toBe(1);

    const slow = await jobs.enqueue(shop.id, "itest-slow");
    await waitFor(slow.id, ["RUNNING"]);
    // enqueueOnce returns the running job instead of queuing a second one.
    expect((await jobs.enqueueOnce(shop.id, "itest-slow")).id).toBe(slow.id);
    await jobs.cancelJob(shop.id, slow.id);
    await new Promise((r) => setTimeout(r, 400));
    expect((await prisma.job.findUniqueOrThrow({ where: { id: slow.id } })).status).toBe("CANCELLED");
  }, 60000);

  it("uninstall cancels queued work and revives on reinstall", async () => {
    const shop = await ensureShop(DOMAIN);
    const queued = await jobs.enqueue(shop.id, "itest-ok", {}, new Date(Date.now() + 3600_000));
    await markUninstalled(DOMAIN);
    expect((await prisma.job.findUniqueOrThrow({ where: { id: queued.id } })).status).toBe("CANCELLED");
    const back = await ensureShop(DOMAIN);
    expect(back.id).toBe(shop.id);
    expect(back.uninstalledAt).toBeNull();
  });
});
