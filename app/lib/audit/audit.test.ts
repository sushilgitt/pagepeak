import { afterEach, describe, expect, it, vi } from "vitest";
import { parsePage } from "./parse";
import { checkDuplicates, checkPage, pageScore, siteScore, summarize, topIssues, type Issue, type PageFacts } from "./rules";
import { checkStorefrontPassword, isPasswordPage, mapLimit, retryAfterMs, Storefront, unlockedStorefront } from "../storefront.server";
import type { Resource } from "../resources.server";

vi.mock("../../db.server", () => ({ default: {} }));
vi.mock("../../shopify.server", () => ({ unauthenticated: {} }));
const { pickTargets, linksToCheck } = await import("./audit.server");

const html = (head: string, body: string, lang = ' lang="en"') =>
  `<!doctype html><html${lang}><head>${head}</head><body>${body}</body></html>`;
const goodHead = [
  "<title>Organic Cotton Tee – Soft Everyday Shirt | Acme</title>",
  '<meta name="description" content="A soft organic cotton tee cut for everyday wear. Breathable, pre-shrunk and made to last. Free returns.">',
  '<meta name="viewport" content="width=device-width,initial-scale=1">',
  '<link rel="canonical" href="https://acme.com/products/tee">',
  '<meta property="og:title" content="Tee"><meta property="og:image" content="https://cdn/x.jpg">',
  '<script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Tee"}</script>',
].join("");
const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(" ");

describe("parsePage", () => {
  it("reads the rendered head", () => {
    const f = parsePage("https://acme.com/products/tee", 200, html(goodHead, "<main><h1>Tee</h1></main>"), "product");
    expect(f.title).toBe("Organic Cotton Tee – Soft Everyday Shirt | Acme");
    expect(f.jsonLdTypes).toEqual(["Product"]);
    expect([f.viewport, f.lang, f.canonical]).toEqual([true, "en", "https://acme.com/products/tee"]);
  });

  it("counts a header H1, and words only in main content", () => {
    const body = `<header><h1>Acme</h1><nav>${words(50)}</nav></header><main><h1>Tee</h1><p>${words(20)}</p></main><footer>${words(80)}</footer>`;
    const f = parsePage("https://acme.com/products/tee", 200, html(goodHead, body), "product");
    expect(f.h1s).toEqual(["Acme", "Tee"]);
    expect(f.wordCount).toBe(21);
  });

  it("doesn't glue adjacent blocks into one word", () => {
    const f = parsePage("https://acme.com/", 200, html("", "<main><div>Soft</div><div>Tee</div></main>"), "page");
    expect(f.wordCount).toBe(2);
  });

  it("skips decorative and noscript images, reads lazy data-src", () => {
    const body = '<main><img src="/a.jpg" alt="A"><img data-src="/b.jpg"><img src="/c.jpg" role="presentation"><noscript><img src="/a.jpg"></noscript></main>';
    expect(parsePage("https://acme.com/", 200, html(goodHead, body), "home").images).toEqual([
      { src: "/a.jpg", alt: "A" },
      { src: "/b.jpg", alt: null },
    ]);
  });

  it("collects absolute links without fragments, mailto or javascript", () => {
    const body = '<a href="/collections/all#top">x</a><a href="mailto:a@b.c">m</a><a href="javascript:void(0)">j</a><a href="https://other.com/x">o</a>';
    expect(parsePage("https://acme.com/", 200, html(goodHead, body), "home").links).toEqual([
      "https://acme.com/collections/all",
      "https://other.com/x",
    ]);
  });

  it("finds @graph and array types, and counts broken JSON-LD", () => {
    const head = `${goodHead}<script type="application/ld+json">{"@graph":[{"@type":"Organization"},{"@type":["WebSite"]}]}</script><script type="application/ld+json">{oops</script>`;
    const f = parsePage("https://acme.com/", 200, html(head, ""), "home");
    expect(f.jsonLdTypes).toEqual(["Product", "Organization", "WebSite"]);
    expect(f.jsonLdErrors).toBe(1);
  });

  it("survives empty HTML from an unreachable page", () => {
    const f = parsePage("https://acme.com/x", 0, "", "page");
    expect(f.title).toBeNull();
    expect(checkPage(f)).toEqual([{ rule: "http_error", severity: "error", detail: "Unreachable" }]);
  });
});

function facts(overrides: Partial<PageFacts> = {}): PageFacts {
  return {
    url: "https://acme.com/products/tee",
    status: 200,
    resourceType: "product",
    title: "Organic Cotton Tee – Soft Everyday Shirt | Acme",
    description: "A soft organic cotton tee cut for everyday wear. Breathable, pre-shrunk and made to last. Free returns.",
    h1s: ["Tee"],
    canonical: "https://acme.com/products/tee",
    robots: null,
    lang: "en",
    viewport: true,
    ogTitle: "Tee",
    ogImage: "https://cdn/x.jpg",
    images: [{ src: "/a.jpg", alt: "Tee" }],
    links: [],
    jsonLdTypes: ["Product"],
    jsonLdErrors: 0,
    wordCount: 300,
    htmlBytes: 100_000,
    ...overrides,
  };
}
const rules = (f: PageFacts) => checkPage(f).map((i) => i.rule);

describe("checkPage", () => {
  it("passes a healthy page", () => {
    expect(checkPage(facts())).toEqual([]);
    expect(pageScore([])).toBe(100);
  });

  it("flags title, description and heading problems", () => {
    expect(rules(facts({ title: null }))).toContain("title_missing");
    expect(rules(facts({ title: "Tee" }))).toContain("title_short");
    expect(rules(facts({ title: "x".repeat(61) }))).toContain("title_long");
    expect(rules(facts({ description: "  " }))).toContain("description_missing");
    expect(rules(facts({ description: "short" }))).toContain("description_short");
    expect(rules(facts({ h1s: [] }))).toContain("h1_missing");
    expect(rules(facts({ h1s: ["A", "B"] }))).toContain("h1_multiple");
  });

  it("flags images, content, indexing and markup problems", () => {
    expect(rules(facts({ images: [{ src: "/a", alt: "" }] }))).toContain("alt_missing");
    expect(rules(facts({ wordCount: 20 }))).toContain("thin_content");
    expect(rules(facts({ resourceType: "home", wordCount: 20, jsonLdTypes: ["WebSite"] }))).not.toContain("thin_content");
    expect(rules(facts({ robots: "noindex,follow" }))).toContain("noindex");
    expect(rules(facts({ canonical: "https://acme.com/products/other" }))).toContain("canonical_other");
    expect(rules(facts({ canonical: "https://www.acme.com/products/tee/" }))).not.toContain("canonical_other");
    expect(rules(facts({ jsonLdTypes: [] }))).toContain("schema_missing");
    expect(rules(facts({ viewport: false, lang: null, ogImage: null }))).toEqual(
      expect.arrayContaining(["viewport_missing", "lang_missing", "og_missing"]),
    );
  });

  it("reports only the HTTP error for a broken page", () => {
    expect(checkPage(facts({ status: 404, title: null }))).toEqual([{ rule: "http_error", severity: "error", detail: "HTTP 404" }]);
  });
});

describe("scoring", () => {
  it("costs each rule once per page", () => {
    const twice: Issue[] = [
      { rule: "alt_missing", severity: "warning" },
      { rule: "alt_missing", severity: "warning" },
    ];
    expect(pageScore(twice)).toBe(92);
    expect(pageScore([{ rule: "http_error", severity: "error" }, { rule: "title_missing", severity: "error" }, { rule: "description_missing", severity: "error" }, { rule: "h1_missing", severity: "error" }, { rule: "viewport_missing", severity: "error" }, { rule: "alt_missing", severity: "warning" }, { rule: "schema_missing", severity: "warning" }, { rule: "thin_content", severity: "warning" }])).toBe(0);
  });

  it("weights the home page three times", () => {
    expect(siteScore([{ resourceType: "home", score: 100 }, { resourceType: "product", score: 60 }])).toBe(90);
    expect(siteScore([])).toBe(0);
  });

  it("marks duplicates across pages, case-insensitively", () => {
    const pages = [
      { title: "Tee | Acme", description: "Same", issues: [] as Issue[] },
      { title: "tee | acme", description: "Other", issues: [] as Issue[] },
      { title: "Hat | Acme", description: "Same", issues: [] as Issue[] },
    ];
    checkDuplicates(pages);
    expect(pages.map((p) => p.issues.map((i) => i.rule))).toEqual([
      ["title_duplicate", "description_duplicate"],
      ["title_duplicate"],
      ["description_duplicate"],
    ]);
    expect(summarize(pages)).toEqual({ title_duplicate: 2, description_duplicate: 2 });
  });

  it("ranks issues by weight × pages and drops zero-weight ones", () => {
    const top = topIssues({ noindex: 50, alt_missing: 2, title_missing: 2, lang_missing: 1, broken_links: 9 });
    expect(top.map((t) => t.rule)).toEqual(["title_missing", "alt_missing", "lang_missing"]);
  });
});

describe("audit targets", () => {
  const res = (type: Resource["type"], n: number, url: (i: number) => string | null): Resource[] =>
    Array.from({ length: n }, (_, i) => ({ id: `gid://shopify/${type}/${i}`, type, title: `${type}${i}`, handle: `${type}-${i}`, url: url(i), seoTitle: null, seoDescription: null, text: "", image: null, updatedAt: "" }));

  it("starts with home, interleaves types, skips unpublished and respects the limit", () => {
    const targets = pickTargets(
      "https://acme.com",
      [res("product", 5, (i) => `https://acme.com/products/p${i}`), res("collection", 1, () => "/collections/all"), res("page", 2, (i) => (i ? null : "/pages/about"))],
      5,
    );
    expect(targets.map((t) => t.url)).toEqual([
      "https://acme.com/",
      "https://acme.com/products/p0",
      "https://acme.com/collections/all",
      "https://acme.com/pages/about",
      "https://acme.com/products/p1",
    ]);
  });

  it("checks only internal content links not already audited", () => {
    const sources = new Map(
      ["https://acme.com/products/a", "https://acme.com/cart", "https://acme.com/fr/account/login", "https://www.acme.com/pages/x", "https://other.com/y", "https://acme.com/products/b"].map((u) => [u, "https://acme.com/"]),
    );
    expect(linksToCheck(sources, new Set(["https://acme.com/products/b"]), "https://acme.com")).toEqual([
      "https://acme.com/products/a",
      "https://www.acme.com/pages/x",
    ]);
  });
});

describe("storefront fetching", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reads Retry-After in seconds, falls back to backoff, and caps the wait", () => {
    expect(retryAfterMs("3", 0)).toBe(3000);
    expect(retryAfterMs(null, 2)).toBe(8000);
    expect(retryAfterMs("999", 0)).toBe(30_000);
  });

  it("retries a 429 and returns the page", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("slow down", { status: 429, headers: { "retry-after": "1" } }))
      .mockResolvedValueOnce(new Response("<html>ok</html>", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const waits: number[] = [];
    const page = await new Storefront("https://acme.com", null, async (ms) => void waits.push(ms)).get("https://acme.com/");
    expect(page.status).toBe(200);
    expect(page.html).toBe("<html>ok</html>");
    expect(waits).toEqual([1000]);
  });

  it("treats a network failure as status 0", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("ENOTFOUND")));
    expect((await new Storefront("https://acme.com").get("https://acme.com/")).status).toBe(0);
  });

  it("falls back to GET when HEAD is refused", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      new Response(null, { status: init?.method === "HEAD" ? 405 : 404 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    expect(await new Storefront("https://acme.com").status("https://acme.com/x")).toBe(404);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("unlocks a password store and sends the cookie only to the store", async () => {
    const seen: { url: string; cookie: string | null }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: URL | string, init?: RequestInit) => {
        const url = String(input);
        const cookie = new Headers(init?.headers).get("cookie");
        seen.push({ url, cookie });
        if (init?.method === "POST") return new Response(null, { status: 302, headers: { "set-cookie": "storefront_digest=abc; path=/" } });
        return new Response(cookie ? "<body>home</body>" : '<body class="template-password">', { status: 200 });
      }),
    );
    const sf = new Storefront("https://acme.com", "secret");
    expect(await sf.unlock()).toBe(true);
    await sf.get("https://other.com/");
    expect(seen.at(-2)?.cookie).toBe("storefront_digest=abc");
    expect(seen.at(-1)?.cookie).toBeNull();
  });

  it("tells a right, wrong, missing or unneeded password apart", async () => {
    const locked = (cookie: string | null) => (cookie ? "<body>home</body>" : '<body class="template-password">');
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: URL | string, init?: RequestInit) => {
        if (init?.method === "POST") {
          const body = String(init.body);
          return body.includes("password=right")
            ? new Response(null, { status: 302, headers: { "set-cookie": "storefront_digest=abc; path=/" } })
            : new Response(null, { status: 302, headers: { location: "/password" } });
        }
        const cookie = new Headers(init?.headers).get("cookie");
        return new Response(String(input).includes("open") ? "<body>home</body>" : locked(cookie), { status: 200 });
      }),
    );
    expect(await checkStorefrontPassword("https://acme.com", "right")).toBe("unlocked");
    expect(await checkStorefrontPassword("https://acme.com", "wrong")).toBe("locked");
    expect(await checkStorefrontPassword("https://acme.com", null)).toBe("locked");
    expect(await checkStorefrontPassword("https://open.example")).toBe("open");
  });

  it("checks 404s against the real pages of a password store", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: URL | string, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === "POST") return new Response(null, { status: 302, headers: { "set-cookie": "storefront_digest=abc; path=/" } });
        const cookie = new Headers(init?.headers).get("cookie");
        if (!cookie) return new Response('<body class="template-password">', { status: 200 });
        return new Response("gone", { status: url.endsWith("/missing") ? 404 : 200 });
      }),
    );
    const sf = await unlockedStorefront("https://acme.com", "secret");
    expect(await sf.status("https://acme.com/missing")).toBe(404);
    // Without the unlock, the password page would answer 200 here.
    expect(await new Storefront("https://acme.com", "secret").status("https://acme.com/missing")).toBe(200);
  });

  it("recognises Shopify's password page", () => {
    expect(isPasswordPage("<html>", "https://acme.com/password")).toBe(true);
    expect(isPasswordPage('<body class="template-password">', "https://acme.com/")).toBe(true);
    expect(isPasswordPage("<body>", "https://acme.com/")).toBe(false);
  });

  it("mapLimit keeps order and bounds concurrency", async () => {
    let active = 0;
    let peak = 0;
    const out = await mapLimit([1, 2, 3, 4, 5], 2, async (n) => {
      peak = Math.max(peak, ++active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return n * 2;
    });
    expect(out).toEqual([2, 4, 6, 8, 10]);
    expect(peak).toBe(2);
  });
});
