/**
 * Runs the real audit job against a fake storefront (local HTTP server) and a
 * fake Admin API, with a real Postgres. Skipped unless PAGEPEAK_DB_TESTS=1.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const enabled = process.env.PAGEPEAK_DB_TESTS === "1";
let base = "";
let delayMs = 0;

const head = (title: string, extra = "") =>
  `<title>${title}</title><meta name="viewport" content="width=device-width"><meta name="description" content="A long enough description for this page so that it passes the seventy character minimum check.">${extra}`;
const PAGES: Record<string, () => [number, string]> = {
  "/": () => [200, `<html lang="en"><head>${head("Acme Store – Organic Everyday Clothing Shop")}</head><body><main><h1>Acme</h1><a href="/products/tee">Tee</a><a href="/products/gone">Gone</a><a href="/pages/missing">Missing</a><a href="/cart">Cart</a></main></body></html>`],
  "/products/tee": () => [200, `<html lang="en"><head>${head("Tee")}</head><body><main><h1>Tee</h1><img src="/t.jpg"></main></body></html>`],
  "/products/gone": () => [404, "<html><body>Not found</body></html>"],
  "/pages/about": () => [200, `<html lang="en"><head>${head("About Acme – Our Story and Organic Cotton Values")}</head><body><main><h1>About</h1><h1>Again</h1></main></body></html>`],
};

const products = [
  { id: "gid://shopify/Product/1", title: "Tee", handle: "tee", path: "/products/tee" },
  { id: "gid://shopify/Product/2", title: "Gone", handle: "gone", path: "/products/gone" },
];

function fakeAdminResponse(query: string) {
  const page = (nodes: unknown[]) => ({ nodes, pageInfo: { hasNextPage: false, endCursor: null } });
  const seo = { title: null, description: null };
  if (query.includes("PagePeakProducts")) {
    return { products: page(products.map((p) => ({ id: p.id, title: p.title, handle: p.handle, onlineStoreUrl: `${base}${p.path}`, descriptionHtml: "", vendor: "", productType: "", updatedAt: "", seo, featuredMedia: null, priceRangeV2: { minVariantPrice: { amount: "10.0", currencyCode: "USD" } } }))) };
  }
  if (query.includes("PagePeakCollections")) return { collections: page([]) };
  if (query.includes("PagePeakPages")) {
    return { pages: page([{ id: "gid://shopify/Page/1", title: "About", handle: "about", body: "", isPublished: true, updatedAt: "", seoTitle: null, seoDescription: null }]) };
  }
  if (query.includes("PagePeakArticles")) return { articles: page([]) };
  throw new Error(`Unexpected query: ${query.slice(0, 60)}`);
}

vi.mock("../../shopify.server", () => ({
  unauthenticated: {
    admin: async () => ({
      admin: { graphql: async (query: string) => ({ json: async () => ({ data: fakeAdminResponse(query) }) }) },
    }),
  },
}));

describe.skipIf(!enabled)("audit job end to end", async () => {
  const prisma = (await import("../../db.server")).default;
  const jobs = await import("../jobs.server");
  await import("./audit.server");
  const { usageFor } = await import("../usage.server");
  const DOMAIN = `audit-itest-${Date.now()}.myshopify.com`;
  let server: Server;

  beforeAll(async () => {
    server = createServer(async (req, res) => {
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      const [status, body] = (PAGES[new URL(req.url!, "http://x").pathname] ?? (() => [404, "nope"]))();
      res.writeHead(status, { "content-type": "text/html" }).end(req.method === "HEAD" ? undefined : body);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    jobs.startWorker();
  });
  afterAll(async () => {
    await prisma.shop.deleteMany({ where: { domain: DOMAIN } });
    server.close();
    await prisma.$disconnect();
  });

  async function finish(id: string) {
    for (let i = 0; i < 150; i++) {
      const job = await prisma.job.findUniqueOrThrow({ where: { id } });
      if (["DONE", "FAILED", "CANCELLED"].includes(job.status)) return job;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error("audit did not finish");
  }

  it("crawls, scores, finds broken links and charges the pages", async () => {
    const shop = await prisma.shop.create({ data: { domain: DOMAIN, primaryUrl: base } });
    const job = await finish((await jobs.enqueue(shop.id, "audit")).id);
    expect(job.error).toBeNull();
    expect(job.status).toBe("DONE");

    const audit = await prisma.audit.findFirstOrThrow({ where: { shopId: shop.id }, include: { results: true } });
    expect(audit.pages).toBe(4);
    const byPath = Object.fromEntries(audit.results.map((r) => [new URL(r.url).pathname, r]));
    expect(Object.keys(byPath).sort()).toEqual(["/", "/pages/about", "/products/gone", "/products/tee"]);
    const rulesOf = (path: string) => (byPath[path].issues as { rule: string }[]).map((i) => i.rule);
    expect(rulesOf("/products/gone")).toEqual(["http_error"]);
    expect(rulesOf("/products/tee")).toEqual(expect.arrayContaining(["title_short", "alt_missing", "thin_content", "schema_missing"]));
    expect(rulesOf("/pages/about")).toContain("h1_multiple");
    expect(byPath["/products/tee"].resourceId).toBe("gid://shopify/Product/1");
    expect(audit.score).toBeGreaterThan(0);

    // Broken: the 404 product (linked from home) and the missing page. /cart is never checked.
    const links = await prisma.link.findMany({ where: { shopId: shop.id }, orderBy: { url: "asc" } });
    expect(links.map((l) => [new URL(l.url).pathname, l.status])).toEqual([
      ["/pages/missing", 404],
      ["/products/gone", 404],
    ]);
    expect((audit.summary as Record<string, number>).broken_links).toBe(2);
    expect((await usageFor(shop)).used.auditPages).toBe(4);
  }, 60_000);

  it("refunds and saves nothing when the store is locked", async () => {
    const shop = await prisma.shop.findUniqueOrThrow({ where: { domain: DOMAIN } });
    PAGES["/"] = () => [200, '<html><body class="template-password">Opening soon</body></html>'];
    const job = await finish((await jobs.enqueue(shop.id, "audit")).id);
    expect(job.status).toBe("FAILED");
    expect(job.error).toMatch(/password protected/);
    expect(job.attempts).toBe(1);
    expect(await prisma.audit.count({ where: { shopId: shop.id } })).toBe(1);
    expect((await usageFor(shop)).used.auditPages).toBe(4);
  }, 60_000);

  it("cancelling mid-crawl refunds the pages and saves nothing", async () => {
    const shop = await prisma.shop.findUniqueOrThrow({ where: { domain: DOMAIN } });
    PAGES["/"] = () => [200, `<html lang="en"><head>${head("Acme")}</head><body><main><h1>Acme</h1></main></body></html>`];
    delayMs = 400;
    const queued = await jobs.enqueue(shop.id, "audit");
    for (let i = 0; i < 100; i++) {
      const row = await prisma.job.findUniqueOrThrow({ where: { id: queued.id } });
      if (row.status === "RUNNING" && row.total > 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect((await usageFor(shop)).used.auditPages).toBe(8);
    await jobs.cancelJob(shop.id, queued.id);
    // The handler notices between pages, then refunds.
    for (let i = 0; i < 60 && (await usageFor(shop)).used.auditPages !== 4; i++) await new Promise((r) => setTimeout(r, 100));
    delayMs = 0;
    expect((await usageFor(shop)).used.auditPages).toBe(4);
    expect(await prisma.audit.count({ where: { shopId: shop.id } })).toBe(1);
    expect((await prisma.job.findUniqueOrThrow({ where: { id: queued.id } })).status).toBe("CANCELLED");
  }, 60_000);
});
