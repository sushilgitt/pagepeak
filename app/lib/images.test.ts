import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { extensionOf, filenameOf, formatBytes, savedRatio, seoFilename, slugify, withSuffix } from "./images";
import { compressImage } from "./compress.server";
import { formatMs, isPasswordRedirect, parsePsi, rate } from "./psi";

vi.mock("../db.server", () => ({ default: {} }));
vi.mock("../shopify.server", () => ({ unauthenticated: {} }));
const { storefrontConfig } = await import("./publish.server");

describe("file names", () => {
  it("reads the file name from a CDN URL", () => {
    expect(filenameOf("https://cdn.shopify.com/s/files/1/0/files/Blue%20Tee.jpg?v=12")).toBe("Blue Tee.jpg");
    expect(filenameOf("not a url")).toBe("");
    expect(extensionOf("a.b.JPEG")).toBe("jpeg");
  });
  it("makes ASCII slugs from any title, cut at a word", () => {
    expect(slugify("Crème Brûlée & Co. — 50% off!")).toBe("creme-brulee-and-co-50-off");
    expect(slugify("one two three four", 12)).toBe("one-two");
    expect(slugify("日本語")).toBe("");
  });
  it("keeps the extension, and gives up without a usable name", () => {
    expect(seoFilename("Organic Tee - Navy", "IMG_0042.JPG")).toBe("organic-tee-navy.jpg");
    expect(seoFilename("日本語", "a.jpg")).toBeNull();
    expect(seoFilename("Tee", "noextension")).toBeNull();
    expect(withSuffix("tee.jpg", "a1b2")).toBe("tee-a1b2.jpg");
  });
  it("reports savings and sizes", () => {
    expect(savedRatio(1000, 600)).toBe(0.4);
    expect(savedRatio(1000, 1200)).toBe(0);
    expect(savedRatio(0, 0)).toBe(0);
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2 KB");
    expect(formatBytes(3 * 1024 * 1024)).toBe("3.0 MB");
  });
});

/** A photo-like test image: noise doesn't compress away to nothing. */
async function photo(width: number, height: number, format: "jpeg" | "png") {
  const raw = Buffer.alloc(width * height * 3);
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 7919 + (i >> 5) * 31) % 256;
  const image = sharp(raw, { raw: { width, height, channels: 3 } });
  return format === "jpeg" ? image.jpeg({ quality: 100 }).toBuffer() : image.png({ compressionLevel: 0 }).toBuffer();
}

describe("compressImage", () => {
  it("shrinks a JPEG and keeps it a JPEG", async () => {
    const input = await photo(600, 400, "jpeg");
    const output = await compressImage(input, "image/jpeg", { quality: 80, maxSize: 0 });
    expect(output.length).toBeLessThan(input.length * 0.8);
    expect((await sharp(output).metadata()).format).toBe("jpeg");
  });
  it("scales down to the largest side, never up", async () => {
    const input = await photo(600, 400, "jpeg");
    expect(await sharp(await compressImage(input, "image/jpeg", { quality: 80, maxSize: 300 })).metadata()).toMatchObject({ width: 300, height: 200 });
    expect(await sharp(await compressImage(input, "image/jpeg", { quality: 80, maxSize: 2000 })).metadata()).toMatchObject({ width: 600, height: 400 });
  });
  it("keeps PNG as PNG", async () => {
    const output = await compressImage(await photo(200, 200, "png"), "image/png", { quality: 80, maxSize: 0 });
    expect((await sharp(output).metadata()).format).toBe("png");
  });
  it("refuses formats it doesn't re-encode, and broken files", async () => {
    await expect(compressImage(await photo(10, 10, "png"), "image/gif", { quality: 80, maxSize: 0 })).rejects.toThrow(/Can't compress/);
    await expect(compressImage(Buffer.from("not an image"), "image/jpeg", { quality: 80, maxSize: 0 })).rejects.toThrow();
  });
});

describe("PageSpeed Insights", () => {
  const body = {
    lighthouseResult: {
      finalDisplayedUrl: "https://acme.com/",
      categories: { performance: { score: 0.734 } },
      audits: {
        "largest-contentful-paint": { numericValue: 2612.4 },
        "cumulative-layout-shift": { numericValue: 0.04567 },
        "total-blocking-time": { numericValue: 150 },
        "first-contentful-paint": { numericValue: 900 },
        "speed-index": { numericValue: 3000 },
      },
    },
    loadingExperience: {
      overall_category: "AVERAGE",
      origin_fallback: true,
      metrics: { LARGEST_CONTENTFUL_PAINT_MS: { percentile: 2300 }, CUMULATIVE_LAYOUT_SHIFT_SCORE: { percentile: 12 } },
    },
  };
  it("parses lab and field numbers", () => {
    expect(parsePsi(body)).toEqual({
      finalUrl: "https://acme.com/",
      score: 73,
      lcpMs: 2612,
      cls: 0.046,
      tbtMs: 150,
      fcpMs: 900,
      siMs: 3000,
      field: { lcpMs: 2300, inpMs: null, cls: 0.12, category: "AVERAGE", origin: true },
    });
    expect(parsePsi({}).field).toBeNull();
    expect(parsePsi(null).score).toBeNull();
  });
  it("rates with Google's thresholds", () => {
    expect(rate("score", 95)).toBe("good");
    expect(rate("score", 49)).toBe("poor");
    expect(rate("lcpMs", 2500)).toBe("good");
    expect(rate("lcpMs", 4001)).toBe("poor");
    expect(rate("cls", 0.2)).toBe("average");
    expect(rate("cls", null)).toBeNull();
    expect(formatMs(850)).toBe("850 ms");
    expect(formatMs(2612)).toBe("2.6 s");
  });
  it("spots a locked store", () => {
    expect(isPasswordRedirect("https://acme.com/password")).toBe(true);
    expect(isPasswordRedirect("https://acme.com/")).toBe(false);
  });
});

describe("speed in the storefront config", () => {
  it("follows the plan and the switches", () => {
    expect(storefrontConfig({ plan: "FREE", settings: {} }).speed).toEqual({ prefetch: true, preconnect: true, level: "basic" });
    expect(storefrontConfig({ plan: "PRO", settings: {} }).speed.level).toBe("boost");
    expect(storefrontConfig({ plan: "PREMIUM", settings: { speed: { prefetch: false } } }).speed).toMatchObject({ prefetch: false, level: "max" });
  });
});
