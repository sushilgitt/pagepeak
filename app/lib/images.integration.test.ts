/**
 * Image compression, restore and speed tests end to end: real Postgres, job
 * worker and sharp; a fake Admin API and network. Needs PAGEPEAK_DB_TESTS=1.
 */
import sharp from "sharp";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const enabled = process.env.PAGEPEAK_DB_TESTS === "1";
const calls: string[] = [];
let failReplace = false;
let files: Record<string, { url: string; status: string }> = {};

const gqlResponse = (query: string, v: Record<string, any>) => {
  const name = /(?:query|mutation) (\w+)/.exec(query)?.[1] ?? "";
  calls.push(name);
  const page = (nodes: unknown[]) => ({ nodes, pageInfo: { hasNextPage: false, endCursor: null } });
  switch (name) {
    case "PagePeakProductImages":
      return {
        products: page([
          {
            id: "gid://shopify/Product/1", title: "Organic Tee", vendor: "Acme", productType: "Shirts",
            media: { nodes: [
              { id: "gid://shopify/MediaImage/10", alt: null, mediaContentType: "IMAGE", image: { url: "https://cdn.shopify.com/files/IMG_1.jpg" }, mimeType: "image/jpeg", originalSource: { fileSize: 1 } },
              { id: "gid://shopify/MediaImage/11", alt: null, mediaContentType: "IMAGE", image: { url: "https://cdn.shopify.com/files/anim.gif" }, mimeType: "image/gif", originalSource: { fileSize: 1 } },
            ] },
            variants: { nodes: [] },
          },
        ]),
      };
    case "PagePeakMediaImage": {
      const f = files[v.id] ?? { url: "https://cdn.shopify.com/files/IMG_1.jpg", status: "READY" };
      return { node: { id: v.id, fileStatus: f.status, mimeType: "image/jpeg", image: { url: f.url }, originalSource: { url: f.url, fileSize: 1 }, fileErrors: [] } };
    }
    case "PagePeakStagedUpload":
      return { stagedUploadsCreate: { stagedTargets: [{ url: "https://upload.example/bucket", resourceUrl: `https://upload.example/tmp/${calls.length}`, parameters: [{ name: "key", value: "k" }] }], userErrors: [] } };
    case "PagePeakBackupCreate":
      files["gid://shopify/MediaImage/900"] = { url: "https://cdn.shopify.com/files/pagepeak-original-IMG_1.jpg", status: "READY" };
      return { fileCreate: { files: [{ id: "gid://shopify/MediaImage/900", fileStatus: "UPLOADED" }], userErrors: [] } };
    case "PagePeakFileUpdate":
      if (failReplace) return { fileUpdate: { files: [], userErrors: [{ field: ["files"], message: "Media is processing", code: null }] } };
      calls.push(`replace:${v.files[0].id}<-${v.files[0].originalSource ?? v.files[0].filename}`);
      return { fileUpdate: { files: [{ id: v.files[0].id, fileStatus: "READY" }], userErrors: [] } };
    case "PagePeakProducts":
      return { products: page([{ id: "gid://shopify/Product/1", title: "Tee", handle: "tee", onlineStoreUrl: "https://acme.com/products/tee", descriptionHtml: "", vendor: "", productType: "", updatedAt: "", seo: { title: null, description: null }, featuredMedia: null, priceRangeV2: { minVariantPrice: { amount: "1", currencyCode: "USD" } } }]) };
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

describe.skipIf(!enabled)("images and speed end to end", async () => {
  const prisma = (await import("../db.server")).default;
  const jobs = await import("./jobs.server");
  const images = await import("./images.server");
  const speed = await import("./speed.server");
  const { usageFor } = await import("./usage.server");
  const DOMAIN = `images-itest-${Date.now()}.myshopify.com`;
  let shopId = "";
  let photo: Buffer;

  beforeAll(async () => {
    const raw = Buffer.alloc(800 * 600 * 3);
    for (let i = 0; i < raw.length; i++) raw[i] = (i * 7919 + (i >> 5) * 31) % 256;
    photo = await sharp(raw, { raw: { width: 800, height: 600, channels: 3 } }).jpeg({ quality: 100 }).toBuffer();
    images.setSleepForTests(async () => {});
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (String(url).startsWith("https://upload.example/")) {
        calls.push("upload");
        return new Response(null, { status: 204 });
      }
      if (String(url).startsWith("https://cdn.shopify.com/")) return new Response(new Uint8Array(photo), { headers: { "content-type": "image/jpeg" } });
      throw new Error(`Unexpected fetch ${url} ${init?.method ?? ""}`);
    });
    shopId = (await prisma.shop.create({ data: { domain: DOMAIN, name: "Acme", plan: "PRO", primaryUrl: "https://acme.com" } })).id;
    jobs.startWorker();
  });
  beforeEach(() => {
    calls.length = 0;
    failReplace = false;
    files = {};
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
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
  const used = async () => (await usageFor(await prisma.shop.findUniqueOrThrow({ where: { id: shopId } }))).used.images;

  it("a failed replace keeps the original, removes the record and refunds", async () => {
    failReplace = true;
    const before = await used();
    const job = await run(images.COMPRESS_JOB, { mediaIds: [] });
    expect(job.status).toBe("DONE");
    expect(job.result).toMatchObject({ compressed: 0, failed: 1 });
    expect(calls.some((c) => c.startsWith("replace:"))).toBe(false);
    expect(await prisma.imageBackup.count({ where: { shopId } })).toBe(0);
    expect(await used()).toBe(before);
  });

  it("backs up first, then replaces; skips GIFs; charges one credit", async () => {
    const before = await used();
    const job = await run(images.COMPRESS_JOB, { mediaIds: [] });
    expect(job.status).toBe("DONE");
    expect(job.result).toMatchObject({ compressed: 1, failed: 0 });
    // The backup is created and READY before the product image is touched.
    const backup = calls.indexOf("PagePeakBackupCreate");
    const replace = calls.findIndex((c) => c.startsWith("replace:gid://shopify/MediaImage/10"));
    expect(backup).toBeGreaterThan(-1);
    expect(replace).toBeGreaterThan(backup);
    expect(calls.slice(backup, replace)).toContain("PagePeakMediaImage");
    expect(calls.some((c) => c.includes("MediaImage/11"))).toBe(false);
    const [row] = await prisma.imageBackup.findMany({ where: { shopId } });
    expect(row).toMatchObject({ status: "compressed", backupFileId: "gid://shopify/MediaImage/900", filename: "IMG_1.jpg", bytesBefore: photo.length });
    expect(row.bytesAfter!).toBeLessThan(photo.length);
    expect(await used()).toBe(before + 1);
  });

  it("doesn't compress the same image twice", async () => {
    const job = await run(images.COMPRESS_JOB, { mediaIds: [] });
    expect(job.result).toMatchObject({ compressed: 0 });
    expect(calls).not.toContain("PagePeakBackupCreate");
  });

  it("restores the original from the backup in Files", async () => {
    files["gid://shopify/MediaImage/900"] = { url: "https://cdn.shopify.com/files/pagepeak-original-IMG_1.jpg", status: "READY" };
    const job = await run(images.RESTORE_JOB, {});
    expect(job.result).toMatchObject({ restored: 1, failed: 0 });
    expect(calls).toContain("replace:gid://shopify/MediaImage/10<-https://cdn.shopify.com/files/pagepeak-original-IMG_1.jpg");
    expect((await images.latestBackups(shopId)).get("gid://shopify/MediaImage/10")?.status).toBe("restored");
  });

  it("an interrupted compression can be restored but isn't compressed again", async () => {
    await prisma.imageBackup.create({
      data: { shopId, productId: "gid://shopify/Product/1", mediaId: "gid://shopify/MediaImage/10", backupFileId: "gid://shopify/MediaImage/900", filename: "IMG_1.jpg", bytesBefore: 1, status: "pending" },
    });
    const compress = await run(images.COMPRESS_JOB, { mediaIds: [] });
    expect(compress.result).toMatchObject({ compressed: 0 });
    expect(calls).not.toContain("PagePeakBackupCreate");
    files["gid://shopify/MediaImage/900"] = { url: "https://cdn.shopify.com/files/pagepeak-original-IMG_1.jpg", status: "READY" };
    expect((await run(images.RESTORE_JOB, {})).result).toMatchObject({ restored: 1 });
  });

  it("renames to the SEO file name", async () => {
    const job = await run(images.RENAME_JOB, {});
    expect(job.result).toMatchObject({ renamed: 2 });
    expect(calls).toContain("replace:gid://shopify/MediaImage/10<-organic-tee.jpg");
    expect(calls).toContain("replace:gid://shopify/MediaImage/11<-organic-tee-view-2.gif");
  });

  it("records a speed test for mobile and desktop", async () => {
    speed.setPsiFetchForTests(async (url) => {
      const strategy = new URL(url).searchParams.get("strategy");
      return Response.json({ lighthouseResult: { finalDisplayedUrl: "https://acme.com/products/tee", categories: { performance: { score: strategy === "mobile" ? 0.5 : 0.9 } }, audits: {} } });
    });
    const job = await run(speed.SPEED_JOB, { page: "product" });
    expect(job.status).toBe("DONE");
    expect(job.result).toMatchObject({ url: "https://acme.com/products/tee", scores: { mobile: 50, desktop: 90 } });
    const report = await speed.speedReport(shopId);
    expect(report.map((r) => [r.strategy, r.before.score, r.after])).toEqual([
      ["mobile", 50, null],
      ["desktop", 90, null],
    ]);
  });

  it("measures in the lab when PageSpeed has no quota left", async () => {
    speed.setPsiFetchForTests(async () => Response.json({ error: { message: "Quota exceeded" } }, { status: 429 }));
    const labRuns: string[] = [];
    speed.setLabForTests(async (url, strategy, cookie) => {
      labRuns.push(`${strategy}:${cookie}`);
      return { finalUrl: url, score: 70, lcpMs: 2000, cls: 0, tbtMs: 100, fcpMs: 900, siMs: 1500, field: null };
    });
    const job = await run(speed.SPEED_JOB, { page: "home" });
    expect(job.status).toBe("DONE");
    expect(job.result).toMatchObject({ scores: { mobile: 70, desktop: 70 } });
    // No store cookie on an open store; desktop goes straight to the lab.
    expect(labRuns).toEqual(["mobile:", "desktop:"]);
  });

  it("shows the PageSpeed message when the lab fails too", async () => {
    speed.setPsiFetchForTests(async () => Response.json({ error: { message: "Quota exceeded" } }, { status: 429 }));
    speed.setLabForTests(async () => {
      throw new Error("no browser");
    });
    const job = await run(speed.SPEED_JOB, { page: "home" });
    expect(job.status).toBe("FAILED");
    expect(job.error).toMatch(/PageSpeed service is busy/);
  });

  it("stops with a clear message on a locked store", async () => {
    speed.setPsiFetchForTests(async () => Response.json({ lighthouseResult: { finalDisplayedUrl: "https://acme.com/password", categories: { performance: { score: 1 } } } }));
    const job = await run(speed.SPEED_JOB, { page: "home" });
    expect(job.status).toBe("FAILED");
    expect(job.error).toMatch(/password protected/);
    expect(job.attempts).toBe(1);
  });
});
