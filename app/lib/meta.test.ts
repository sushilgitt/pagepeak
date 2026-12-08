import { describe, expect, it, vi } from "vitest";
import { excerpt, formatPrice, renderTemplate, truncate } from "./templates";
import { DEFAULT_SETTINGS, readSettings } from "./settings";
import type { Resource } from "./resources.server";

vi.mock("../db.server", () => ({ default: {} }));
vi.mock("../shopify.server", () => ({ unauthenticated: {} }));
const { templateMeta, fieldsToWrite } = await import("./meta.server");
const { templateAlt, productIdQuery } = await import("./alt.server");

describe("renderTemplate", () => {
  it("fills placeholders, with spaces inside braces allowed", () => {
    expect(renderTemplate("{{title}} | {{ shop }}", { title: "Tee", shop: "Acme" })).toBe("Tee | Acme");
  });

  it("drops empty placeholders and the separators they leave", () => {
    expect(renderTemplate("{{title}} | {{vendor}} | {{shop}}", { title: "Tee", shop: "Acme" })).toBe("Tee | Acme");
    expect(renderTemplate("{{vendor}} - {{title}}", { title: "Tee" })).toBe("Tee");
    expect(renderTemplate("{{title}} · {{type}}", { title: "Tee" })).toBe("Tee");
    expect(renderTemplate("{{unknown}} {{title}}", { title: "Tee" })).toBe("Tee");
    expect(renderTemplate("{{vendor}}", {})).toBe("");
  });

  it("keeps hyphens inside words", () => {
    expect(renderTemplate("{{title}} - {{shop}}", { title: "Crew-neck T-shirt", shop: "Acme" })).toBe("Crew-neck T-shirt - Acme");
  });

  it("drops the alt-text variant separator when there's no variant", () => {
    expect(renderTemplate("{{title}} - {{variant}}", { title: "Tee", variant: "Red" })).toBe("Tee - Red");
    expect(renderTemplate("{{title}} - {{variant}}", { title: "Tee", variant: "" })).toBe("Tee");
  });

  it("truncates to the limit at a word boundary", () => {
    const out = renderTemplate("{{title}} | {{shop}}", { title: "An extremely long product name that keeps going", shop: "Acme Outfitters" }, 60);
    expect(out.length).toBeLessThanOrEqual(60);
    expect(out).toBe("An extremely long product name that keeps going | Acme");
  });
});

describe("truncate and excerpt", () => {
  it("cuts at a space and strips trailing punctuation", () => {
    expect(truncate("Soft cotton tee, made to last", 17)).toBe("Soft cotton tee");
    expect(truncate("short", 10)).toBe("short");
    expect(truncate("Supercalifragilistic", 5)).toBe("Super");
  });
  it("keeps whole sentences", () => {
    expect(excerpt("One. Two is longer. Three.", 20)).toBe("One. Two is longer.");
    expect(excerpt("No sentence end here at all", 10)).toBe("No");
  });
  it("formats prices", () => {
    expect(formatPrice("29", "USD")).toBe("$29.00");
    expect(formatPrice("29", "EUR")).toBe("€29.00");
    expect(formatPrice(null, "USD")).toBe("");
    expect(formatPrice("12", "not a currency")).toBe("12 not a currency");
  });
});

const product: Resource = {
  id: "gid://shopify/Product/1",
  type: "product",
  title: "Organic Tee",
  handle: "organic-tee",
  url: "/products/organic-tee",
  seoTitle: null,
  seoDescription: "Already written",
  text: "A soft organic cotton tee. Made in Portugal. Machine washable.",
  image: null,
  updatedAt: "",
  extra: { vendor: "Acme", productType: "Shirts", price: "29.00", currency: "USD" },
};

describe("templateMeta", () => {
  it("uses the product templates and store name", () => {
    expect(templateMeta(product, DEFAULT_SETTINGS, "Acme Store")).toEqual({
      title: "Organic Tee | Acme Store",
      description: "Shop Organic Tee at Acme Store. A soft organic cotton tee. Made in Portugal. Machine washable.",
    });
  });
  it("supports vendor and price placeholders", () => {
    const settings = readSettings({ templates: { productTitle: "{{vendor}} {{title}} from {{price}}" } });
    expect(templateMeta(product, settings, "Acme").title).toBe("Acme Organic Tee from $29.00");
  });
});

describe("fieldsToWrite", () => {
  it("fills only empty fields unless overwriting", () => {
    expect(fieldsToWrite(product, { fields: ["title", "description"], overwrite: false })).toEqual(["title"]);
    expect(fieldsToWrite(product, { fields: ["description"], overwrite: false })).toEqual([]);
    expect(fieldsToWrite(product, { fields: ["title", "description"], overwrite: true })).toEqual(["title", "description"]);
    expect(fieldsToWrite({ ...product, seoTitle: "   " }, { fields: ["title"], overwrite: false })).toEqual(["title"]);
  });
});

describe("alt text", () => {
  const image = {
    mediaId: "gid://shopify/MediaImage/9",
    productId: "gid://shopify/Product/1",
    productTitle: "Organic Tee",
    vendor: "Acme",
    productType: "Shirts",
    url: "https://cdn.shopify.com/x.jpg",
    alt: null,
    position: 0,
    variants: [] as string[],
    mimeType: "image/jpeg",
    fileSize: 1000,
  };
  it("names the variant, else the view number after the first image", () => {
    expect(templateAlt(image, DEFAULT_SETTINGS, "Acme")).toBe("Organic Tee");
    expect(templateAlt({ ...image, variants: ["Navy / M"] }, DEFAULT_SETTINGS, "Acme")).toBe("Organic Tee - Navy / M");
    expect(templateAlt({ ...image, position: 2 }, DEFAULT_SETTINGS, "Acme")).toBe("Organic Tee - view 3");
  });
  it("builds a product id search query", () => {
    expect(productIdQuery(["gid://shopify/Product/1", "gid://shopify/Product/22"])).toBe("id:1 OR id:22");
  });
});

describe("productUrl (storefront path of a product)", async () => {
  const { productUrl } = await import("./resources.server");
  const p = { handle: "red-shoe", onlineStoreUrl: null, status: "ACTIVE", publishedAt: "2026-12-01T00:00:00Z" };
  it("uses Shopify's online store URL when there is one", () => {
    expect(productUrl({ ...p, onlineStoreUrl: "https://shop.example/products/red-shoe" })).toBe("https://shop.example/products/red-shoe");
  });
  it("falls back to /products/<handle> on password-protected stores, where Shopify leaves it null", () => {
    expect(productUrl(p)).toBe("/products/red-shoe");
  });
  it("has no URL for drafts or products not published to the online store", () => {
    expect(productUrl({ ...p, status: "DRAFT" })).toBeNull();
    expect(productUrl({ ...p, publishedAt: null })).toBeNull();
  });
});
