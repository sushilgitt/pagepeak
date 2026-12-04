import { describe, expect, it, vi } from "vitest";

vi.mock("../db.server", () => ({ default: {} }));
vi.mock("../shopify.server", () => ({ unauthenticated: {} }));
const { bestMatch, notFoundPath, toPath, toTarget, tokens } = await import("./redirects.server");

const live = [
  { type: "product" as const, handle: "organic-cotton-tee", title: "Organic Cotton Tee", url: "https://acme.com/products/organic-cotton-tee" },
  { type: "product" as const, handle: "wool-socks", title: "Wool Socks", url: "https://acme.com/products/wool-socks" },
  { type: "collection" as const, handle: "tees", title: "Tees", url: "/collections/tees" },
  { type: "collection" as const, handle: "socks", title: "Socks", url: "/collections/socks" },
  { type: "page" as const, handle: "draft", title: "Draft", url: null },
];

describe("paths", () => {
  it("normalises what a merchant types", () => {
    expect(toPath("https://acme.com/products/x?y=1")).toBe("/products/x?y=1");
    expect(toPath("products/x")).toBe("/products/x");
    expect(toPath("/caf%C3%A9")).toBe("/café");
    expect(toPath("/bad%E0%A4%A")).toBe("/bad%E0%A4%A");
    expect(toPath("  ")).toBe("");
  });
  it("keeps other sites as full URLs, but not the store's own myshopify address", () => {
    expect(toTarget("https://blog.acme.com/post")).toBe("https://blog.acme.com/post");
    expect(toTarget("https://acme.myshopify.com/products/x")).toBe("/products/x");
    expect(toTarget("collections/all")).toBe("/collections/all");
  });
  it("logs real 404 paths only, without the query string", () => {
    expect(notFoundPath("/products/old?utm_source=x")).toBe("/products/old");
    expect(notFoundPath("/")).toBeNull();
    for (const system of ["/cart/add", "/checkouts/abc", "/apps/pagepeak/404", "/wp-login.php", "/.env", "/sitemap_products_1.xml", "/account/login"]) {
      expect(notFoundPath(system)).toBeNull();
    }
  });
});

describe("matching a dead URL to a live page", () => {
  it("tokenises without section words, years or extensions", () => {
    expect(tokens("/products/Organic-Cotton-Tee-2023.html")).toEqual(["organic", "cotton", "tee"]);
  });
  it("finds the closest live product, across locale prefixes", () => {
    expect(bestMatch("/products/organic-cotton-tee-2023", live)).toBe("/products/organic-cotton-tee");
    expect(bestMatch("/fr/products/wool-socks-old", live)).toBe("/products/wool-socks");
  });
  it("prefers the same section when words tie", () => {
    expect(bestMatch("/collections/socks", live)).toBe("/collections/socks");
  });
  it("doesn't send a page to a weak partial match", () => {
    expect(bestMatch("/products/leather-wallet", live)).toBeNull();
    // One shared word out of four isn't enough.
    expect(bestMatch("/products/red-leather-tee-wallet", live)).toBeNull();
    expect(bestMatch("/products/2023", live)).toBeNull();
  });
});

describe("referrerPage", async () => {
  const { referrerPage } = await import("./redirects.server");
  it("keeps the page, drops queries, fragments and non-web values", () => {
    expect(referrerPage("https://www.google.com/search?q=jane+doe+address&token=abc#x")).toBe("https://www.google.com/search");
    expect(referrerPage("https://acme.com/collections/sale")).toBe("https://acme.com/collections/sale");
    expect(referrerPage("android-app://com.google")).toBeNull();
    expect(referrerPage("not a url")).toBeNull();
    expect(referrerPage(null)).toBeNull();
  });
});
