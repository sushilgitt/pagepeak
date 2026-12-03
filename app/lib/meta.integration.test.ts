/**
 * Bulk meta, bulk alt and auto-optimise jobs end to end: real Postgres and
 * job worker, fake Admin API that records mutations, mocked AI.
 * Skipped unless PAGEPEAK_DB_TESTS=1.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const enabled = process.env.PAGEPEAK_DB_TESTS === "1";

const products = [
  { id: "gid://shopify/Product/1", title: "Organic Tee", seo: { title: null, description: null }, media: ["gid://shopify/MediaImage/11", "gid://shopify/MediaImage/12"] },
  { id: "gid://shopify/Product/2", title: "Wool Hat", seo: { title: "Hand-written title", description: null }, media: [] },
  { id: "gid://shopify/Product/3", title: "Linen Shirt", seo: { title: "Done", description: "Done too" }, media: [] },
];
const mutations: { name: string; variables: Record<string, unknown> }[] = [];

function productNode(p: (typeof products)[number]) {
  return {
    __typename: "Product",
    id: p.id,
    title: p.title,
    handle: p.title.toLowerCase().replace(/ /g, "-"),
    onlineStoreUrl: null,
    descriptionHtml: `<p>${p.title} is great. Made well.</p>`,
    vendor: "Acme",
    productType: "Apparel",
    updatedAt: "",
    seo: p.seo,
    featuredMedia: null,
    priceRangeV2: { minVariantPrice: { amount: "20.0", currencyCode: "USD" } },
  };
}

function respond(query: string, variables: Record<string, unknown> = {}) {
  const name = /(?:query|mutation) (\w+)/.exec(query)?.[1] ?? "";
  const page = (nodes: unknown[]) => ({ nodes, pageInfo: { hasNextPage: false, endCursor: null } });
  if (query.trimStart().startsWith("mutation") || /^\s*#graphql\s*mutation/.test(query)) {
    mutations.push({ name, variables });
    const key = { PagePeakProductSeo: "productUpdate", PagePeakAlt: "fileUpdate", PagePeakCollectionSeo: "collectionUpdate", PagePeakSeoMetafields: "metafieldsSet" }[name] ?? "x";
    return { [key]: { userErrors: [] } };
  }
  switch (name) {
    case "PagePeakProducts":
      return { products: page(products.map(productNode)) };
    case "PagePeakResourcesById":
      return { nodes: (variables.ids as string[]).map((id) => products.find((p) => p.id === id)).map((p) => (p ? productNode(p) : null)) };
    case "PagePeakProductImages": {
      const q = String(variables.query ?? "");
      return {
        products: page(
          products
            .filter((p) => !q || q.split(" OR ").includes(`id:${p.id.split("/").pop()}`))
            .map((p) => ({
              id: p.id,
              title: p.title,
              vendor: "Acme",
              productType: "Apparel",
              media: { nodes: p.media.map((id, i) => ({ id, alt: i === 1 ? "Existing alt" : null, mediaContentType: "IMAGE", image: { url: `https://cdn.shopify.com/${i}.jpg` } })) },
              variants: { nodes: [{ title: "Default Title", media: { nodes: [] } }] },
            })),
        ),
      };
    }
  }
  throw new Error(`Unexpected operation ${name}`);
}

vi.mock("../shopify.server", () => ({
  unauthenticated: {
    admin: async () => ({
      admin: {
        graphql: async (query: string, options?: { variables?: Record<string, unknown> }) => ({
          json: async () => ({ data: respond(query, options?.variables) }),
        }),
      },
    }),
  },
}));

const askJson = vi.fn();
vi.mock("./ai.server", async (original) => ({
  ...(await original<typeof import("./ai.server")>()),
  aiConfigured: () => true,
  askJson: (...args: unknown[]) => askJson(...args),
}));

describe.skipIf(!enabled)("meta & alt jobs end to end", async () => {
  const prisma = (await import("../db.server")).default;
  const jobs = await import("./jobs.server");
  await import("./meta.server");
  await import("./alt.server");
  await import("./auto.server");
  const { AiError } = await import("./ai.server");
  const { usageFor } = await import("./usage.server");
  const DOMAIN = `meta-itest-${Date.now()}.myshopify.com`;
  let shopId = "";

  beforeAll(async () => {
    shopId = (await prisma.shop.create({ data: { domain: DOMAIN, name: "Acme", plan: "PRO" } })).id;
    jobs.startWorker();
  });
  beforeEach(() => {
    mutations.length = 0;
    askJson.mockReset();
  });
  afterAll(async () => {
    await prisma.shop.deleteMany({ where: { domain: DOMAIN } });
    await prisma.$disconnect();
  });

  async function run(type: string, payload: object) {
    const { id } = await jobs.enqueue(shopId, type, payload);
    for (let i = 0; i < 100; i++) {
      const job = await prisma.job.findUniqueOrThrow({ where: { id } });
      if (["DONE", "FAILED", "CANCELLED"].includes(job.status)) return job;
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error(`${type} did not finish`);
  }

  it("template bulk fills only empty fields", async () => {
    const job = await run("meta.bulk", { type: "product", ids: [], mode: "template", fields: ["title", "description"], overwrite: false });
    expect(job.status).toBe("DONE");
    expect(job.result).toMatchObject({ saved: 2, failedCount: 0 });
    const writes = mutations.map((m) => (m.variables.product as { id: string; seo: object }));
    expect(writes).toEqual([
      { id: "gid://shopify/Product/1", seo: { title: "Organic Tee | Acme", description: "Shop Organic Tee at Acme. Organic Tee is great. Made well." } },
      // The hand-written title is kept; only the empty description is filled.
      { id: "gid://shopify/Product/2", seo: { description: "Shop Wool Hat at Acme. Wool Hat is great. Made well." } },
    ]);
  });

  it("AI bulk charges one credit per item and refunds items the model skipped", async () => {
    askJson.mockResolvedValueOnce({
      items: [
        { id: "gid://shopify/Product/1", title: "AI title one", description: "AI description one" },
        { id: "gid://shopify/Product/2", title: "", description: "" },
      ],
    });
    const before = (await usageFor((await prisma.shop.findUniqueOrThrow({ where: { id: shopId } })))).used.ai;
    const job = await run("meta.bulk", { type: "product", ids: ["gid://shopify/Product/1", "gid://shopify/Product/2"], mode: "ai", fields: ["title", "description"], overwrite: true });
    expect(job.status).toBe("DONE");
    expect(mutations).toHaveLength(1);
    expect(mutations[0].variables.product).toEqual({ id: "gid://shopify/Product/1", seo: { title: "AI title one", description: "AI description one" } });
    const after = (await usageFor((await prisma.shop.findUniqueOrThrow({ where: { id: shopId } })))).used.ai;
    expect(after - before).toBe(1);
  });

  it("an AI failure refunds the batch and fails the job with the reason", async () => {
    askJson.mockRejectedValueOnce(new AiError("The AI service is busy. Try again in a moment."));
    const shop = await prisma.shop.findUniqueOrThrow({ where: { id: shopId } });
    const before = (await usageFor(shop)).used.ai;
    const job = await run("meta.bulk", { type: "product", ids: [], mode: "ai", fields: ["title"], overwrite: true });
    expect(job.status).toBe("FAILED");
    expect(job.error).toMatch(/busy.*0 items were updated/);
    expect(job.attempts).toBe(1);
    expect((await usageFor(shop)).used.ai).toBe(before);
    expect(mutations).toHaveLength(0);
  });

  it("template alt bulk fills only images without alt text", async () => {
    const job = await run("alt.bulk", { mode: "template", overwrite: false, productIds: [] });
    expect(job.status).toBe("DONE");
    expect(job.result).toEqual({ saved: 1 });
    expect(mutations).toEqual([{ name: "PagePeakAlt", variables: { files: [{ id: "gid://shopify/MediaImage/11", alt: "Organic Tee" }] } }]);
  });

  it("auto-optimises a new product without touching what's written", async () => {
    await prisma.shop.update({ where: { id: shopId }, data: { settings: { autoMeta: true, autoAlt: true, autoMode: "template" } } });
    const job = await run("auto.product", { productId: "gid://shopify/Product/2" });
    expect(job.status).toBe("DONE");
    expect(mutations.map((m) => m.name)).toEqual(["PagePeakProductSeo"]);
    expect(mutations[0].variables.product).toEqual({ id: "gid://shopify/Product/2", seo: { description: "Shop Wool Hat at Acme. Wool Hat is great. Made well." } });
    expect(job.result).toEqual({ done: ["meta"] });
  });
});
