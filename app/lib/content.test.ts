import { describe, expect, it, vi } from "vitest";
import { cleanOutline, formatOutline, parseLocalDateTime, parseOutline, wordCount } from "./blog";

vi.mock("../db.server", () => ({ default: {} }));
vi.mock("../shopify.server", () => ({ unauthenticated: {} }));
process.env.SHOPIFY_API_SECRET = "test-secret";
process.env.SHOPIFY_APP_URL = "https://app.example.com";

const { anyWebLink, sanitizeHtml, storeLinks } = await import("./blog.server");
const { checkUrl, isPublicAddress, normalizeDomain, safeFetch, UnsafeUrlError } = await import("./safe-fetch.server");
const google = await import("./google.server");
const rank = await import("./rank.server");
const { cleanPrompts, findMention, storeHosts } = await import("./visibility.server");
const { collectAnswer } = await import("./ai.server");
const { todosFor, languageName } = await import("./translate.server");

describe("outlines", () => {
  it("round-trips through the editor text", () => {
    const outline = [
      { heading: "Why linen", points: ["Breathable", "Lasts years"] },
      { heading: "Washing", points: [] },
    ];
    expect(parseOutline(formatOutline(outline))).toEqual(outline);
    expect(parseOutline("Intro\n* first\n• second\n\n## Care\n- cold wash")).toEqual([
      { heading: "Intro", points: ["first", "second"] },
      { heading: "Care", points: ["cold wash"] },
    ]);
    // A point before any heading becomes a heading of its own rather than being lost.
    expect(parseOutline(["- orphan point", "Real heading"].join("\n")).map((x) => x.heading)).toEqual(["- orphan point", "Real heading"]);
    expect(cleanOutline("nope")).toEqual([]);
    expect(cleanOutline(Array.from({ length: 20 }, (_, i) => ({ heading: `H${i}`, points: [] })))).toHaveLength(12);
  });
  it("reads a local date and time with the browser's offset", () => {
    // UTC+5:30 → getTimezoneOffset() = -330
    expect(parseLocalDateTime("2027-01-10T09:00", -330)?.toISOString()).toBe("2027-01-10T03:30:00.000Z");
    expect(parseLocalDateTime("2027-01-10", 0)).toBeNull();
    expect(wordCount("<p>Hello <b>big</b> world</p>")).toBe(3);
  });
});

describe("article HTML", () => {
  const allow = storeLinks(["/products/linen-sheet", "/collections/bedding"], "https://acme.com");
  it("keeps formatting and store links, drops everything else", () => {
    const html = sanitizeHtml(
      `<h1>T</h1><h2 style="color:red" onclick="x()">Care</h2><div><p>Use <a href="/products/linen-sheet?ref=1" target="_blank">our sheet</a>,
       <a href="https://acme.com/collections/bedding/">bedding</a>, <a href="https://evil.example/x">this</a>,
       <a href="/products/made-up">a fake</a> and <a href="javascript:alert(1)">js</a>.</p></div>
       <script>alert(1)</script><style>p{}</style><p><script>nested()</script><!-- inner --></p><iframe src="x"></iframe><img src=x onerror=alert(1)><!-- <script> -->`,
      allow,
    );
    expect(html).toContain("<h2>Care</h2>");
    expect(html).toContain('<a href="/products/linen-sheet">our sheet</a>');
    expect(html).toContain('<a href="/collections/bedding">bedding</a>');
    expect(html).not.toMatch(/evil|made-up|javascript|script|nested|<style|iframe|<img|onerror|onclick|style=|<div|<h1|<!--|inner/);
    expect(html).toContain("this");
    expect(html).toContain("T");
  });
  it("lets merchants link anywhere on the web, but nothing else", () => {
    expect(anyWebLink("https://brand.com/a")).toBe("https://brand.com/a");
    expect(anyWebLink("/pages/about")).toBe("/pages/about");
    expect(anyWebLink("//evil.com")).toBeNull();
    expect(anyWebLink("javascript:alert(1)")).toBeNull();
    expect(anyWebLink("data:text/html,x")).toBeNull();
  });
});

describe("safe fetching", () => {
  it("tells public from private addresses", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:a00:1", "::"]) {
      expect(isPublicAddress(ip), ip).toBe(false);
    }
    for (const ip of ["8.8.8.8", "23.227.38.65", "2606:4700::1111", "::ffff:8.8.8.8"]) expect(isPublicAddress(ip), ip).toBe(true);
    expect(isPublicAddress("not-an-ip")).toBe(false);
  });
  it("refuses URLs that could reach internal services", () => {
    for (const url of ["http://127.0.0.1/", "http://[::1]/", "http://169.254.169.254/latest", "ftp://example.com", "https://user:pw@example.com", "https://example.com:8080/", "http://localhost/", "http://db/", "https://printer.local/"]) {
      expect(() => checkUrl(url), url).toThrow(UnsafeUrlError);
    }
    expect(checkUrl("https://example.com/").host).toBe("example.com");
  });
  it("blocks host names that resolve to private addresses at connect time", async () => {
    await expect(safeFetch("http://localtest.me/")).rejects.toThrow(UnsafeUrlError);
  });
  it("normalizes competitor domains", () => {
    expect(normalizeDomain("https://www.Example.com/shop?x=1")).toBe("example.com");
    expect(normalizeDomain("shop.example.co.uk")).toBe("shop.example.co.uk");
    expect(normalizeDomain("127.0.0.1")).toBeNull();
    expect(normalizeDomain("intranet")).toBeNull();
    expect(normalizeDomain("nas.local")).toBeNull();
    expect(normalizeDomain("")).toBeNull();
  });
});

describe("Google connection", () => {
  it("signs OAuth state and rejects tampering or expiry", () => {
    const now = Date.now();
    const state = google.makeState("shop1", "nonce1", now);
    expect(google.readState(state, now)).toEqual({ shopId: "shop1", nonce: "nonce1" });
    expect(google.readState(state, now + 11 * 60_000)).toBeNull();
    const [payload, mac] = state.split(".");
    const forged = Buffer.from(JSON.stringify({ s: "victim", n: "nonce1", e: now + 60_000 })).toString("base64url");
    expect(google.readState(`${forged}.${mac}`, now)).toBeNull();
    expect(google.readState(`${payload}.${mac.slice(0, -2)}xx`, now)).toBeNull();
    expect(google.readState("garbage", now)).toBeNull();
  });
  it("encrypts refresh tokens", () => {
    const sealed = google.encrypt("1//refresh-token");
    expect(sealed).not.toContain("refresh");
    expect(google.decrypt(sealed)).toBe("1//refresh-token");
    const parts = sealed.split(".");
    parts[3] = Buffer.from("tampered").toString("base64url");
    expect(google.decrypt(parts.join("."))).toBeNull();
    expect(google.decrypt("plain")).toBeNull();
  });
  it("picks the property for the storefront", () => {
    const sites = [
      { siteUrl: "https://other.com/", permissionLevel: "siteOwner" },
      { siteUrl: "https://www.acme.com/", permissionLevel: "siteFullUser" },
    ];
    expect(google.matchSite(sites, "https://www.acme.com")).toBe("https://www.acme.com/");
    expect(google.matchSite([...sites, { siteUrl: "sc-domain:acme.com", permissionLevel: "siteOwner" }], "https://www.acme.com")).toBe("sc-domain:acme.com");
    expect(google.matchSite(sites, "https://nope.com")).toBeNull();
  });
  it("reads the email from an ID token", () => {
    const token = `x.${Buffer.from(JSON.stringify({ email: "a@b.co" })).toString("base64url")}.y`;
    expect(google.emailFromIdToken(token)).toBe("a@b.co");
    expect(google.emailFromIdToken(undefined)).toBeNull();
    expect(google.isoDay(1, Date.UTC(2027, 0, 2, 12))).toBe("2027-01-01");
  });
});

describe("rank tracking", () => {
  it("escapes keywords for Search Console regex filters", () => {
    expect(rank.escapeRegex("c++ (2027) shirts?")).toBe("c\\+\\+ \\(2027\\) shirts\\?");
    expect(rank.normalizeKeyword("  Linen   SHEETS ")).toBe("linen sheets");
  });
  it("maps rows to tracked keywords", () => {
    const ids = new Map([["linen sheets", "k1"]]);
    expect(
      rank.snapshotsFrom(
        [
          { keys: ["2027-01-01", "linen sheets"], clicks: 3, impressions: 40, ctr: 0.07, position: 7.26 },
          { keys: ["2027-01-01", "other"], clicks: 1, impressions: 2, ctr: 0.5, position: 3 },
        ],
        ids,
      ),
    ).toEqual([{ keywordId: "k1", date: new Date("2027-01-01T00:00:00Z"), position: 7.3, clicks: 3, impressions: 40 }]);
  });
  it("compares the latest week with the one before, weighted by impressions", () => {
    const day = (n: number, position: number, impressions = 10, clicks = 1) => ({ date: new Date(Date.UTC(2027, 0, n)), position, impressions, clicks });
    const s = rank.summarize([day(1, 20), day(5, 18), day(10, 9, 30), day(12, 5, 10)]);
    expect(s.position).toBe(8); // (9*30 + 5*10) / 40
    expect(s.previous).toBe(19); // days 1 and 5: the week before the latest one
    expect(s.clicks).toBe(4);
    expect(s.trend.map((t) => t.position)).toEqual([20, 18, 9, 5]);
    expect(rank.summarize([])).toMatchObject({ position: null, previous: null, clicks: 0 });
    expect(rank.isOpportunity({ keys: ["x"], clicks: 0, impressions: 50, ctr: 0, position: 8 })).toBe(true);
    expect(rank.isOpportunity({ keys: ["x"], clicks: 0, impressions: 50, ctr: 0, position: 2 })).toBe(false);
  });
});

describe("AI visibility", () => {
  const hosts = storeHosts({ domain: "acme-store.myshopify.com", primaryUrl: "https://www.acme.com" });
  it("knows the store's hosts", () => expect(hosts).toEqual(["acme-store.myshopify.com", "acme.com"]));
  it("detects links, citations and names, not look-alikes", () => {
    expect(findMention({ text: "Try them.", sources: [{ url: "https://shop.acme.com/p", title: "" }] }, hosts, "Acme")).toBe("link");
    expect(findMention({ text: "Buy at https://acme.com/products/x today", sources: [] }, hosts, null)).toBe("link");
    expect(findMention({ text: "Acme Linen is great.", sources: [] }, hosts, "Acme Linen")).toBe("name");
    expect(findMention({ text: "Notacme.com and acmexyz", sources: [{ url: "https://notacme.com", title: "" }] }, hosts, "Acme")).toBeNull();
    expect(findMention({ text: "Visit any shop.", sources: [] }, hosts, "Shop")).toBeNull();
  });
  it("collects the answer and its sources, cited first, once each", () => {
    const answer = collectAnswer([
      { type: "web_search_tool_result", tool_use_id: "t", content: [{ type: "web_search_result", url: "https://a.com", title: "A", encrypted_content: "", page_age: null }, { type: "web_search_result", url: "https://b.com", title: "B", encrypted_content: "", page_age: null }] },
      { type: "text", text: "Go to B.", citations: [{ type: "web_search_result_location", url: "https://b.com", title: "B", cited_text: "", encrypted_index: "" }] },
    ] as never);
    expect(answer).toEqual({ text: "Go to B.", sources: [{ url: "https://b.com", title: "B" }, { url: "https://a.com", title: "A" }] });
  });
  it("cleans the question list", () => {
    expect(cleanPrompts("  a  \n\nb\na\n" + "x\n".repeat(20))).toEqual(["a", "b", "x"]);
  });
});

describe("translations", () => {
  const node = {
    resourceId: "gid://shopify/Product/1",
    translatableContent: [
      { key: "title", value: "Tee", digest: "d0", locale: "en" },
      { key: "meta_title", value: "Organic tee", digest: "d1", locale: "en" },
      { key: "meta_description", value: "Soft tee.", digest: "d2", locale: "en" },
    ],
    translations: [{ key: "meta_description", value: "T-shirt doux.", outdated: true }],
  };
  it("only picks missing (and, on request, outdated) SEO texts", () => {
    expect(todosFor(node, ["meta_title", "meta_description"], false).map((t) => t.key)).toEqual(["meta_title"]);
    expect(todosFor(node, ["meta_title", "meta_description"], true).map((t) => [t.key, t.digest])).toEqual([["meta_title", "d1"], ["meta_description", "d2"]]);
    expect(todosFor({ ...node, translatableContent: [{ key: "alt", value: "  ", digest: "x", locale: "en" }] }, ["alt"], true)).toEqual([]);
    expect(languageName("fr")).toBe("French");
  });
});

describe("theme editor deep links", async () => {
  process.env.SHOPIFY_API_KEY = "abc123";
  const { blockLink, embedLink } = await import("./publish.server");
  it("adds the FAQ block to the product template's main section", () => {
    const url = new URL(blockLink("acme-store.myshopify.com", "faq"));
    expect(url.origin + url.pathname).toBe("https://admin.shopify.com/store/acme-store/themes/current/editor");
    expect(Object.fromEntries(url.searchParams)).toEqual({ template: "product", addAppBlockId: "abc123/faq", target: "mainSection" });
  });
  it("switches on the app embed", () => {
    expect(embedLink("acme-store.myshopify.com")).toBe("https://admin.shopify.com/store/acme-store/themes/current/editor?context=apps&activateAppId=abc123/pagepeak-seo");
  });
});
