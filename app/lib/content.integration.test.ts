/**
 * Phase 7 end to end: real Postgres and job worker; fake Admin API, AI and
 * Google. Needs PAGEPEAK_DB_TESTS=1.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

process.env.SHOPIFY_API_SECRET ||= "test-secret";
process.env.SHOPIFY_APP_URL ||= "https://app.example.com";
process.env.PAGEPEAK_GOOGLE_CLIENT_ID = "client-id";
process.env.PAGEPEAK_GOOGLE_CLIENT_SECRET = "client-secret";

const enabled = process.env.PAGEPEAK_DB_TESTS === "1";
const calls: { name: string; v: Record<string, any> }[] = [];

const gqlResponse = (query: string, v: Record<string, any>) => {
  const name = /(?:query|mutation) (\w+)/.exec(query)?.[1] ?? "";
  calls.push({ name, v });
  switch (name) {
    case "PagePeakResourcesById":
      return {
        nodes: [
          {
            __typename: "Product", id: "gid://shopify/Product/1", title: "Linen Sheet", handle: "linen-sheet",
            onlineStoreUrl: "https://acme.com/products/linen-sheet", descriptionHtml: "<p>Stonewashed linen.</p>", vendor: "Acme", productType: "Bedding",
            seo: { title: null, description: null }, featuredMedia: null, priceRangeV2: { minVariantPrice: { amount: "90.0", currencyCode: "USD" } },
          },
        ],
      };
    case "PagePeakBlogs":
      return { blogs: { nodes: [{ id: "gid://shopify/Blog/7", title: "News", handle: "news" }] } };
    case "PagePeakArticleCreate":
      return { articleCreate: { article: { id: "gid://shopify/Article/99", handle: "linen-care" }, userErrors: [] } };
    case "PagePeakShopLocales":
      return { shopLocales: [{ locale: "en", name: "English", primary: true, published: true }, { locale: "fr", name: "French", primary: false, published: true }] };
    case "PagePeakTranslatable":
      return {
        translatableResources: {
          nodes: [
            {
              resourceId: "gid://shopify/Product/1",
              translatableContent: [
                { key: "meta_title", value: "Linen sheet", digest: "d1", locale: "en" },
                { key: "meta_description", value: "Soft linen.", digest: "d2", locale: "en" },
              ],
              translations: [{ key: "meta_description", value: "Lin doux.", outdated: false }],
            },
          ],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      };
    case "PagePeakTranslationsRegister":
      return { translationsRegister: { userErrors: [] } };
  }
  throw new Error(`Unexpected ${name}`);
};

vi.mock("../shopify.server", () => ({
  unauthenticated: {
    admin: async () => ({
      admin: { graphql: async (query: string, o?: { variables?: Record<string, unknown> }) => ({ json: async () => ({ data: gqlResponse(query, o?.variables ?? {}) }) }) },
    }),
  },
}));

vi.mock("./ai.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ai.server")>();
  return { ...actual, aiConfigured: () => true, askJson: vi.fn(), askWithSearch: vi.fn() };
});

describe.skipIf(!enabled)("content and growth end to end", async () => {
  const prisma = (await import("../db.server")).default;
  const jobs = await import("./jobs.server");
  const ai = await import("./ai.server");
  const blog = await import("./blog.server");
  const google = await import("./google.server");
  const rank = await import("./rank.server");
  const visibility = await import("./visibility.server");
  const translate = await import("./translate.server");
  const { usageFor } = await import("./usage.server");
  const DOMAIN = `content-itest-${Date.now()}.myshopify.com`;
  let shopId = "";

  beforeAll(async () => {
    shopId = (await prisma.shop.create({ data: { domain: DOMAIN, name: "Acme Linen", plan: "PRO", primaryUrl: "https://acme.com" } })).id;
    jobs.startWorker();
  });
  beforeEach(() => {
    calls.length = 0;
    vi.mocked(ai.askJson).mockReset();
    vi.mocked(ai.askWithSearch).mockReset();
  });
  afterAll(async () => {
    await prisma.shop.deleteMany({ where: { domain: DOMAIN } });
    await prisma.$disconnect();
  });

  async function run(type: string, payload: object) {
    const { id } = await jobs.enqueue(shopId, type, payload);
    for (let i = 0; i < 150; i++) {
      const job = await prisma.job.findUniqueOrThrow({ where: { id } });
      if (["DONE", "FAILED", "CANCELLED"].includes(job.status)) return job;
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error(`${type} did not finish`);
  }
  const used = async () => (await usageFor(await prisma.shop.findUniqueOrThrow({ where: { id: shopId } }))).used.ai;
  const newDraft = () =>
    prisma.articleDraft.create({
      data: { shopId, keyword: "linen care", title: "How to care for linen", productIds: ["gid://shopify/Product/1"], outline: [{ heading: "Washing", points: ["cold"] }], status: "writing", metaTitle: "Linen care", metaDescription: "All about linen." },
    });

  it("writes an article that only links to offered store pages, and charges for it", async () => {
    const before = await used();
    vi.mocked(ai.askJson).mockResolvedValue({
      bodyHtml: `<h2>Washing</h2><p>${"Linen loves a cold wash. ".repeat(20)}Try our <a href="https://acme.com/products/linen-sheet">linen sheet</a> or <a href="https://spam.example/buy">this</a>.</p><script>steal()</script>`,
      excerpt: "Keep linen soft.",
      tags: ["linen", "care"],
    });
    const draft = await newDraft();
    const job = await run(blog.BLOG_JOB, { draftId: draft.id });
    expect(job.status).toBe("DONE");
    const saved = await prisma.articleDraft.findUniqueOrThrow({ where: { id: draft.id } });
    expect(saved.status).toBe("draft");
    expect(saved.bodyHtml).toContain('<a href="/products/linen-sheet">linen sheet</a>');
    expect(saved.bodyHtml).not.toMatch(/spam|script|steal/);
    expect(saved.tags).toEqual(["linen", "care"]);
    expect(await used()).toBe(before + 10);
    // The AI was told which product to link.
    expect(JSON.parse(vi.mocked(ai.askJson).mock.calls[0][0].user).featured[0]).toMatchObject({ path: "/products/linen-sheet", kind: "product" });
  });

  it("refunds a failed article and fails once, with the AI's message", async () => {
    const before = await used();
    vi.mocked(ai.askJson).mockRejectedValue(new ai.AiError("The AI service is busy. Try again in a moment."));
    const draft = await newDraft();
    const job = await run(blog.BLOG_JOB, { draftId: draft.id });
    expect(job.status).toBe("FAILED");
    expect(job.attempts).toBe(1);
    expect(job.error).toMatch(/busy/);
    expect((await prisma.articleDraft.findUniqueOrThrow({ where: { id: draft.id } })).status).toBe("failed");
    expect(await used()).toBe(before);
  });

  it("publishes on a schedule with the SEO fields", async () => {
    const draft = await prisma.articleDraft.update({ where: { id: (await newDraft()).id }, data: { bodyHtml: "<p>Hello</p>", excerpt: "Hi <you>", status: "draft" } });
    const shop = await prisma.shop.findUniqueOrThrow({ where: { id: shopId } });
    const { admin } = await (await import("../shopify.server")).unauthenticated.admin(DOMAIN);
    const at = new Date(Date.now() + 3 * 86_400_000);
    const published = await blog.publishDraft(admin, shop, draft, { publishAt: at });
    const article = calls.find((c) => c.name === "PagePeakArticleCreate")!.v.article;
    expect(article).toMatchObject({ blogId: "gid://shopify/Blog/7", title: "How to care for linen", isPublished: true, publishDate: at.toISOString(), summary: "<p>Hi &lt;you&gt;</p>", author: { name: "Acme Linen" } });
    expect(article.metafields).toEqual([
      { namespace: "global", key: "title_tag", type: "single_line_text_field", value: "Linen care" },
      { namespace: "global", key: "description_tag", type: "multi_line_text_field", value: "All about linen." },
    ]);
    expect(published).toMatchObject({ status: "published", articleUrl: "/blogs/news/linen-care", articleId: "gid://shopify/Article/99" });
    await expect(blog.publishDraft(admin, shop, published, {})).rejects.toThrow(/already published/);
  });

  it("connects Search Console once per link and syncs tracked keywords daily", async () => {
    const requests: { url: string; body: string }[] = [];
    google.setGoogleFetchForTests(async (input, init) => {
      const url = String(input);
      const body = typeof init?.body === "string" ? init.body : String(init?.body ?? "");
      requests.push({ url, body });
      if (url.startsWith("https://oauth2.googleapis.com/token")) {
        const idToken = `x.${Buffer.from(JSON.stringify({ email: "owner@acme.com" })).toString("base64url")}.y`;
        return Response.json({ access_token: "at", refresh_token: "rt", expires_in: 3600, id_token: idToken, scope: `openid email ${google.GSC_SCOPE}` });
      }
      if (url.includes("/searchAnalytics/query")) {
        return Response.json({
          rows: [
            { keys: ["2027-01-01", "linen sheets"], clicks: 2, impressions: 30, ctr: 0.06, position: 8.44 },
            { keys: ["2027-01-02", "linen sheets"], clicks: 1, impressions: 20, ctr: 0.05, position: 7.1 },
          ],
        });
      }
      throw new Error(`Unexpected Google call ${url}`);
    });
    const state = new URL(await google.authUrl(shopId)).searchParams.get("state")!;
    expect(await google.completeOAuth("code", state)).toEqual({ shopId, email: "owner@acme.com" });
    await expect(google.completeOAuth("code", state)).rejects.toThrow(/already used/);
    const connection = await prisma.googleConnection.findUniqueOrThrow({ where: { shopId } });
    expect(connection.refreshToken).not.toContain("rt");
    expect(google.decrypt(connection.refreshToken!)).toBe("rt");

    await prisma.googleConnection.update({ where: { shopId }, data: { siteUrl: "sc-domain:acme.com" } });
    await prisma.keyword.create({ data: { shopId, keyword: "linen sheets" } });
    const job = await run(rank.RANK_JOB, {});
    expect(job.status).toBe("DONE");
    const query = JSON.parse(requests.find((r) => r.url.includes("searchAnalytics"))!.body);
    expect(query.dimensionFilterGroups[0].filters[0]).toEqual({ dimension: "query", operator: "includingRegex", expression: "^(linen sheets)$" });
    expect(requests.find((r) => r.url.includes("searchAnalytics"))!.url).toContain(encodeURIComponent("sc-domain:acme.com"));
    const [report] = await rank.keywordReport(shopId);
    expect(report).toMatchObject({ keyword: "linen sheets", clicks: 3, impressions: 50 });
    expect(report.trend).toHaveLength(2);
    const next = await prisma.job.findMany({ where: { shopId, type: rank.RANK_JOB, status: "QUEUED" } });
    expect(next).toHaveLength(1);
    expect(next[0].runAfter.getTime()).toBeGreaterThan(Date.now() + 23 * 3600_000);
  });

  it("marks the connection broken when Google access is revoked", async () => {
    google.setGoogleFetchForTests(async (input) => {
      if (String(input).startsWith("https://oauth2.googleapis.com/token")) return Response.json({ error: "invalid_grant" }, { status: 400 });
      throw new Error("Unexpected");
    });
    const job = await run(rank.RANK_JOB, {});
    expect(job.status).toBe("FAILED");
    expect(job.attempts).toBe(1);
    const connection = await prisma.googleConnection.findUniqueOrThrow({ where: { shopId } });
    expect(connection.refreshToken).toBeNull();
    expect(connection.error).toMatch(/removed or expired.*Connect/);
  });

  it("records whether the AI assistant recommends the store", async () => {
    const before = await used();
    vi.mocked(ai.askWithSearch).mockImplementation(async ({ user }) =>
      user.includes("sheets")
        ? { text: "Acme Linen makes great sheets.", sources: [{ url: "https://www.acme.com/products/linen-sheet", title: "Acme" }, { url: "https://rival.com", title: "Rival" }] }
        : { text: "Try Rival.", sources: [{ url: "https://rival.com/x", title: "Rival" }] },
    );
    const job = await run(visibility.VISIBILITY_JOB, { prompts: ["best linen sheets", "best duvet"] });
    expect(job.result).toEqual({ checked: 2, mentioned: 1, failed: 0 });
    expect(await used()).toBe(before + 4);
    const report = await visibility.visibilityReport(shopId, ["best linen sheets", "best duvet"], visibility.storeHosts({ domain: DOMAIN, primaryUrl: "https://acme.com" }));
    expect(report.share).toBe(50);
    expect(report.rows[0].latest).toMatchObject({ mentioned: true, matchedBy: "link" });
    expect(report.topSites).toEqual([{ domain: "rival.com", count: 2 }]);
  });

  it("translates only missing SEO texts and registers them with Shopify's digests", async () => {
    const before = await used();
    vi.mocked(ai.askJson).mockImplementation(async ({ user }) => ({ items: JSON.parse(user).map((item: { id: string; text: string }) => ({ id: item.id, text: `FR ${item.text}` })) }));
    const job = await run(translate.TRANSLATE_JOB, { locale: "fr", types: ["product"] });
    expect(job.status).toBe("DONE");
    expect(job.result).toMatchObject({ locale: "fr", found: 1, translated: 1, failed: 0 });
    const register = calls.find((c) => c.name === "PagePeakTranslationsRegister")!.v;
    expect(register).toEqual({
      resourceId: "gid://shopify/Product/1",
      translations: [{ locale: "fr", key: "meta_title", value: "FR Linen sheet", translatableContentDigest: "d1" }],
    });
    expect(await used()).toBe(before + 1);
    expect((await run(translate.TRANSLATE_JOB, { locale: "en", types: ["product"] })).error).toMatch(/isn't added/);
  });
});
