/** The 404 flow against real Postgres with a fake Admin API. Needs PAGEPEAK_DB_TESTS=1. */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const enabled = process.env.PAGEPEAK_DB_TESTS === "1";
vi.mock("../shopify.server", () => ({ unauthenticated: {} }));

const created: { path: string; target: string }[] = [];
const admin = {
  graphql: async (query: string, options?: { variables?: Record<string, unknown> }) => ({
    json: async () => {
      if (query.includes("PagePeakRedirectCreate")) {
        const r = options!.variables!.urlRedirect as { path: string; target: string };
        created.push(r);
        return { data: { urlRedirectCreate: { urlRedirect: { id: `gid://shopify/UrlRedirect/${created.length}`, ...r }, userErrors: [] } } };
      }
      const page = (nodes: unknown[]) => ({ nodes, pageInfo: { hasNextPage: false, endCursor: null } });
      const node = (type: string, handle: string, title: string) => ({
        id: `gid://shopify/${type}/1`, title, handle, onlineStoreUrl: `https://acme.com/${type.toLowerCase()}s/${handle}`,
        descriptionHtml: "", body: "", vendor: "", productType: "", updatedAt: "", isPublished: true,
        seo: { title: null, description: null }, seoTitle: null, seoDescription: null, featuredMedia: null, image: null,
        priceRangeV2: { minVariantPrice: { amount: "1", currencyCode: "USD" } },
      });
      if (query.includes("PagePeakProducts")) return { data: { products: page([node("Product", "organic-cotton-tee", "Organic Cotton Tee")]) } };
      if (query.includes("PagePeakCollections")) return { data: { collections: page([]) } };
      if (query.includes("PagePeakPages")) return { data: { pages: page([]) } };
      throw new Error(`Unexpected query: ${query.slice(0, 80)}`);
    },
  }),
};

describe.skipIf(!enabled)("404 handling", async () => {
  const prisma = (await import("../db.server")).default;
  const r = await import("./redirects.server");
  const DOMAIN = `redirects-itest-${Date.now()}.myshopify.com`;
  const shop = await prisma.shop.create({
    data: { domain: DOMAIN, plan: "PRO", primaryUrl: "https://acme.com", settings: { redirects: { auto404: true, fallback: "/collections/all" } } },
  });
  const still404 = async () => 404;

  beforeEach(async () => {
    created.length = 0;
    await prisma.notFound.deleteMany({ where: { shopId: shop.id } });
  });
  afterAll(async () => {
    await prisma.shop.deleteMany({ where: { domain: DOMAIN } });
    await prisma.$disconnect();
  });

  it("redirects a close match permanently and resolves the broken link", async () => {
    await prisma.link.create({ data: { shopId: shop.id, url: "https://acme.com/products/organic-cotton-tee-old", sourceUrl: "https://acme.com/", status: 404 } });
    expect(await r.handleNotFound(admin, shop, { path: "/products/organic-cotton-tee-old", referrer: "https://google.com/" }, still404)).toBe("/products/organic-cotton-tee");
    expect(created).toEqual([{ path: "/products/organic-cotton-tee-old", target: "/products/organic-cotton-tee" }]);
    const row = await prisma.notFound.findFirstOrThrow({ where: { shopId: shop.id } });
    expect(row).toMatchObject({ redirectTo: "/products/organic-cotton-tee", referrer: "https://google.com/" });
    expect(row.autoAt).not.toBeNull();
    expect(await prisma.link.count({ where: { shopId: shop.id, fixed: false } })).toBe(0);

    // The next visitor gets the known answer without another redirect being made.
    expect(await r.handleNotFound(admin, shop, { path: "/products/organic-cotton-tee-old" }, still404)).toBe("/products/organic-cotton-tee");
    expect(created).toHaveLength(1);
    expect((await prisma.notFound.findFirstOrThrow({ where: { shopId: shop.id } })).hits).toBe(2);
  });

  it("doesn't redirect a path that isn't really a 404", async () => {
    expect(await r.handleNotFound(admin, shop, { path: "/products/organic-cotton-tee-x" }, async () => 200)).toBeNull();
    expect(created).toHaveLength(0);
  });

  it("sends unmatched visitors to the fallback without a permanent redirect", async () => {
    expect(await r.handleNotFound(admin, shop, { path: "/products/leather-wallet" }, still404)).toBe("/collections/all");
    expect(created).toHaveLength(0);
    expect((await prisma.notFound.findFirstOrThrow({ where: { shopId: shop.id } })).redirectTo).toBeNull();
  });

  it("only logs on Free, and ignores system paths and junk", async () => {
    const free = { ...shop, plan: "FREE" as const };
    expect(await r.handleNotFound(admin, free, { path: "/products/organic-cotton-tee-old" }, still404)).toBeNull();
    expect(await r.handleNotFound(admin, free, { path: "/cart/add" }, still404)).toBeNull();
    expect(await r.handleNotFound(admin, free, { path: 42 }, still404)).toBeNull();
    expect(await prisma.notFound.count({ where: { shopId: shop.id } })).toBe(1);
    expect(created).toHaveLength(0);
  });

  it("stops making permanent redirects after the daily cap", async () => {
    await prisma.notFound.createMany({
      data: Array.from({ length: r.AUTO_PER_DAY }, (_, i) => ({ shopId: shop.id, path: `/old-${i}`, redirectTo: "/", autoAt: new Date() })),
    });
    expect(await r.handleNotFound(admin, shop, { path: "/products/organic-cotton-tee-2019" }, still404)).toBe("/products/organic-cotton-tee");
    expect(created).toHaveLength(0);
  });

  it("keeps the log at its maximum size, dropping the oldest", async () => {
    const old = new Date(Date.now() - 86_400_000);
    await prisma.notFound.createMany({
      data: Array.from({ length: r.NOT_FOUND_MAX }, (_, i) => ({ shopId: shop.id, path: `/gone-${i}`, lastSeen: i === 0 ? new Date(0) : old })),
    });
    await r.recordNotFound(shop.id, "/brand-new", null);
    expect(await prisma.notFound.count({ where: { shopId: shop.id } })).toBe(r.NOT_FOUND_MAX);
    expect(await prisma.notFound.count({ where: { shopId: shop.id, path: "/gone-0" } })).toBe(0);
  });
});
