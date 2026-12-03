/** syncStorefront publishes only when the config changed. Needs PAGEPEAK_DB_TESTS=1. */
import { afterAll, describe, expect, it, vi } from "vitest";

const enabled = process.env.PAGEPEAK_DB_TESTS === "1";
vi.mock("../shopify.server", () => ({ unauthenticated: {} }));

describe.skipIf(!enabled)("syncStorefront", async () => {
  const prisma = (await import("../db.server")).default;
  const { syncStorefront } = await import("./publish.server");
  const DOMAIN = `publish-itest-${Date.now()}.myshopify.com`;
  const published: Record<string, unknown>[] = [];
  let fail = false;
  const admin = {
    graphql: async (query: string, options?: { variables?: Record<string, unknown> }) => ({
      json: async () => {
        if (query.includes("PagePeakInstallation")) return { data: { currentAppInstallation: { id: "gid://shopify/AppInstallation/1" } } };
        if (fail) throw new Error("Shopify is down");
        const [metafield] = options!.variables!.metafields as { ownerId: string; value: string }[];
        published.push({ ownerId: metafield.ownerId, ...JSON.parse(metafield.value) });
        return { data: { metafieldsSet: { userErrors: [] } } };
      },
    }),
  };
  afterAll(async () => {
    await prisma.shop.deleteMany({ where: { domain: DOMAIN } });
    await prisma.$disconnect();
  });

  it("publishes on first load, skips when unchanged, republishes after a plan change, retries after a failure", async () => {
    let shop = await prisma.shop.create({ data: { domain: DOMAIN, plan: "FREE" } });
    expect(await syncStorefront(admin, shop)).toBe(true);
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({ ownerId: "gid://shopify/AppInstallation/1", schema: { product: false } });

    shop = await prisma.shop.findUniqueOrThrow({ where: { id: shop.id } });
    await syncStorefront(admin, shop);
    expect(published).toHaveLength(1);

    shop = await prisma.shop.update({ where: { id: shop.id }, data: { plan: "PRO" } });
    fail = true;
    expect(await syncStorefront(admin, shop)).toBe(false);
    expect((await prisma.shop.findUniqueOrThrow({ where: { id: shop.id } })).configHash).toBe(shop.configHash);

    fail = false;
    expect(await syncStorefront(admin, shop)).toBe(true);
    expect(published).toHaveLength(2);
    expect(published[1]).toMatchObject({ schema: { product: true } });
  });
});
