import type { Plan } from "@prisma/client";
import type { Shop } from "@prisma/client";
import { AiError, askJson, type AskImage } from "./ai.server";
import { PermanentError, registerJob } from "./jobs.server";
import { AI_COST } from "./plans";
import { paginate } from "./resources.server";
import { languageRule, readSettings, type Settings } from "./settings";
import { assertNoUserErrors, gql, type AdminGraphql } from "./shop.server";
import { LIMITS, renderTemplate, truncate, type TemplateVars } from "./templates";
import { LimitError, refund, spend } from "./usage.server";

/** Product image alt text: listing, templating, AI (vision) and saving. */

export const ALT_JOB = "alt.bulk";

export interface ProductImage {
  mediaId: string;
  productId: string;
  productTitle: string;
  vendor: string;
  productType: string;
  url: string;
  alt: string | null;
  /** 0-based position in the product's media. */
  position: number;
  /** Variant titles that use this image, e.g. "Red / M". */
  variants: string[];
  mimeType: string | null;
  /** Bytes of the original upload. */
  fileSize: number | null;
}

/** Product ids → a products search query ("id:1 OR id:2"). */
export function productIdQuery(ids: string[]) {
  return ids.map((id) => `id:${id.split("/").pop()}`).join(" OR ");
}

export async function listProductImages(
  admin: AdminGraphql,
  opts: { limit?: number; productIds?: string[]; search?: string } = {},
): Promise<ProductImage[]> {
  type Node = {
    id: string;
    title: string;
    vendor: string;
    productType: string;
    media: {
      nodes: {
        id: string;
        alt: string | null;
        mediaContentType: string;
        image?: { url: string } | null;
        mimeType?: string | null;
        originalSource?: { fileSize: number | null } | null;
      }[];
    };
    variants: { nodes: { title: string; media: { nodes: { id: string }[] } }[] };
  };
  const query = opts.productIds?.length
    ? productIdQuery(opts.productIds)
    : opts.search
      ? `title:*${opts.search.replace(/["\\*:()]/g, " ").trim()}*`
      : null;
  const products = await paginate<Node>(async (after, first) => {
    const data = await gql<{ products: { nodes: Node[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } }>(
      admin,
      `#graphql
        query PagePeakProductImages($first: Int!, $after: String, $query: String) {
          products(first: $first, after: $after, query: $query, sortKey: UPDATED_AT, reverse: true) {
            nodes {
              id title vendor productType
              media(first: 50) {
                nodes { id alt mediaContentType ... on MediaImage { image { url } mimeType originalSource { fileSize } } }
              }
              variants(first: 100) { nodes { title media(first: 1) { nodes { id } } } }
            }
            pageInfo { hasNextPage endCursor }
          }
        }`,
      { first: Math.min(first, 50), after, query },
    );
    return data.products;
  }, opts.limit ?? Infinity);

  const images: ProductImage[] = [];
  for (const product of products) {
    product.media.nodes.forEach((media, position) => {
      if (media.mediaContentType !== "IMAGE" || !media.image) return;
      images.push({
        mediaId: media.id,
        productId: product.id,
        productTitle: product.title,
        vendor: product.vendor,
        productType: product.productType,
        url: media.image.url,
        alt: media.alt,
        position,
        variants: product.variants.nodes
          .filter((v) => v.title !== "Default Title" && v.media.nodes.some((m) => m.id === media.id))
          .map((v) => v.title),
        mimeType: media.mimeType ?? null,
        fileSize: media.originalSource?.fileSize ?? null,
      });
    });
  }
  return images;
}

export async function saveAlt(admin: AdminGraphql, items: { mediaId: string; alt: string }[]) {
  for (let i = 0; i < items.length; i += 25) {
    const data = await gql<{ fileUpdate: { userErrors: { message: string }[] } }>(
      admin,
      `#graphql
        mutation PagePeakAlt($files: [FileUpdateInput!]!) {
          fileUpdate(files: $files) { userErrors { field message } }
        }`,
      { files: items.slice(i, i + 25).map((item) => ({ id: item.mediaId, alt: truncate(item.alt.trim(), 512) })) },
    );
    assertNoUserErrors(data.fileUpdate.userErrors, "Alt text");
  }
}

/** Placeholders for the alt-text template. */
export function imageVars(image: ProductImage, shopName: string): TemplateVars {
  return {
    title: image.productTitle,
    shop: shopName,
    vendor: image.vendor,
    type: image.productType,
    // "{{title}} - {{variant}}" reads "Tee - Red", and just "Tee" when empty.
    variant: image.variants[0] ?? (image.position ? `view ${image.position + 1}` : ""),
  };
}

export function templateAlt(image: ProductImage, settings: Settings, shopName: string) {
  return renderTemplate(settings.templates.altText, imageVars(image, shopName), LIMITS.alt);
}

const VISION_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

/** A small rendition from Shopify's CDN for the vision model. */
async function thumbnail(url: string): Promise<AskImage | null> {
  try {
    const small = new URL(url);
    small.searchParams.set("width", "512");
    const response = await fetch(small, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) return null;
    const media = (response.headers.get("content-type") || "").split(";")[0].trim();
    if (!VISION_TYPES.has(media)) return null;
    return { media: media as AskImage["media"], base64: Buffer.from(await response.arrayBuffer()).toString("base64") };
  } catch {
    return null;
  }
}

const ALT_SCHEMA = {
  type: "object",
  properties: { alt: { type: "string" } },
  required: ["alt"],
  additionalProperties: false,
};

/** AI alt text for one image: it looks at the picture and knows the product. */
export async function aiAlt(image: ProductImage, settings: Settings, plan: Plan): Promise<string> {
  const picture = await thumbnail(image.url);
  const answer = await askJson<{ alt: string }>({
    plan: plan,
    system: [
      "You write image alt text for an online store, for screen readers and image search.",
      "In one phrase of at most 125 characters, describe what is visible: the product, its colour, material or angle, and any context.",
      "Include the product name once. Don't start with 'image of' or 'picture of'. No quotes or emoji.",
      picture ? "" : "The picture couldn't be loaded; describe the product from its details only.",
      languageRule(settings),
    ]
      .filter(Boolean)
      .join("\n"),
    user: JSON.stringify({
      product: image.productTitle,
      vendor: image.vendor,
      type: image.productType,
      variant: image.variants[0] ?? null,
      imageNumber: image.position + 1,
    }),
    images: picture ? [picture] : undefined,
    schema: ALT_SCHEMA,
    timeout: 60,
  });
  return truncate((answer.alt ?? "").replace(/^["'\s]+|["'\s]+$/g, ""), LIMITS.alt);
}

export async function suggestAlt(shop: Shop, image: ProductImage): Promise<string> {
  await spend(shop, "ai", AI_COST.alt, "alt.suggest");
  try {
    const alt = await aiAlt(image, readSettings(shop.settings), shop.plan);
    if (!alt) throw new AiError("The AI didn't return alt text. Try again.");
    return alt;
  } catch (error) {
    await refund(shop, "ai", AI_COST.alt);
    throw error;
  }
}

export interface BulkAltPayload {
  mode: "template" | "ai";
  /** false = only images without alt text. */
  overwrite: boolean;
  /** Specific products; empty = the whole catalog. */
  productIds: string[];
}

registerJob(ALT_JOB, async (ctx) => {
  const payload = ctx.job.payload as unknown as BulkAltPayload;
  const settings = readSettings(ctx.shop.settings);
  const shopName = ctx.shop.name ?? ctx.shop.domain;
  const images = await listProductImages(ctx.admin, { productIds: payload.productIds });
  const todo = payload.overwrite ? images : images.filter((image) => !image.alt?.trim());
  await ctx.progress(0, todo.length);

  let saved = 0;
  const pending: { mediaId: string; alt: string }[] = [];
  const flush = async () => {
    const batch = pending.splice(0);
    await saveAlt(ctx.admin, batch);
    saved += batch.length;
  };

  for (let i = 0; i < todo.length; i++) {
    if (await ctx.cancelled()) break;
    const image = todo[i];
    let alt: string;
    if (payload.mode === "ai") {
      try {
        await spend(ctx.shop, "ai", AI_COST.alt, ALT_JOB);
      } catch (error) {
        await flush();
        if (error instanceof LimitError) throw new PermanentError(`${error.message} ${saved} images were updated before the limit.`);
        throw error;
      }
      try {
        alt = await aiAlt(image, settings, ctx.shop.plan);
      } catch (error) {
        await refund(ctx.shop, "ai", AI_COST.alt);
        await flush();
        if (error instanceof AiError) throw new PermanentError(`${error.message} ${saved} images were updated first.`);
        throw error;
      }
    } else {
      alt = templateAlt(image, settings, shopName);
    }
    if (alt) pending.push({ mediaId: image.mediaId, alt });
    if (pending.length >= 25) await flush();
    if (i % 5 === 4) await ctx.progress(i + 1);
  }
  await flush();
  await ctx.progress(todo.length);
  return { saved };
});
