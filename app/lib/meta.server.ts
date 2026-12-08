import type { Plan } from "@prisma/client";
import type { Shop } from "@prisma/client";
import { AiError, askJson } from "./ai.server";
import { PermanentError, registerJob } from "./jobs.server";
import { AI_COST } from "./plans";
import { listResources, productUrl, stripHtml, type Resource, type ResourceType } from "./resources.server";
import { languageRule, readSettings, type Settings } from "./settings";
import { assertNoUserErrors, gql, type AdminGraphql } from "./shop.server";
import { LIMITS, excerpt, formatPrice, renderTemplate, truncate } from "./templates";
import { LimitError, refund, spend } from "./usage.server";

/** SEO titles and descriptions: loading, templating, AI writing and saving. */

export const META_JOB = "meta.bulk";

/** Hard caps when saving; the LIMITS are what search engines show. */
const SAVE_MAX = { title: 70, description: 320 };

export interface MetaChange {
  id: string;
  type: ResourceType;
  /** undefined = leave as is; "" = clear. */
  title?: string;
  description?: string;
}

type UserErrors = { userErrors: { message: string }[] };

export async function saveMeta(admin: AdminGraphql, change: MetaChange) {
  const title = change.title === undefined ? undefined : truncate(change.title.replace(/\s+/g, " ").trim(), SAVE_MAX.title);
  const description =
    change.description === undefined ? undefined : truncate(change.description.replace(/\s+/g, " ").trim(), SAVE_MAX.description);
  if (title === undefined && description === undefined) return;
  const seo = { ...(title !== undefined ? { title } : {}), ...(description !== undefined ? { description } : {}) };

  if (change.type === "product") {
    const data = await gql<{ productUpdate: UserErrors }>(
      admin,
      `#graphql
        mutation PagePeakProductSeo($product: ProductUpdateInput!) {
          productUpdate(product: $product) { userErrors { field message } }
        }`,
      { product: { id: change.id, seo } },
    );
    assertNoUserErrors(data.productUpdate.userErrors, "Product SEO");
    return;
  }
  if (change.type === "collection") {
    const data = await gql<{ collectionUpdate: UserErrors }>(
      admin,
      `#graphql
        mutation PagePeakCollectionSeo($collection: CollectionUpdateInput!) {
          collectionUpdate(collection: $collection) { userErrors { field message } }
        }`,
      { collection: { id: change.id, seo } },
    );
    assertNoUserErrors(data.collectionUpdate.userErrors, "Collection SEO");
    return;
  }

  // Pages and articles keep SEO fields in the global title_tag and
  // description_tag metafields, which the theme's page_title reads.
  const fields = [
    ...(title !== undefined ? [{ key: "title_tag", value: title, type: "single_line_text_field" }] : []),
    ...(description !== undefined ? [{ key: "description_tag", value: description, type: "multi_line_text_field" }] : []),
  ];
  const set = fields.filter((f) => f.value);
  const clear = fields.filter((f) => !f.value);
  if (set.length) {
    const data = await gql<{ metafieldsSet: UserErrors }>(
      admin,
      `#graphql
        mutation PagePeakSeoMetafields($metafields: [MetafieldsSetInput!]!) {
          metafieldsSet(metafields: $metafields) { userErrors { field message } }
        }`,
      { metafields: set.map((f) => ({ ownerId: change.id, namespace: "global", key: f.key, type: f.type, value: f.value })) },
    );
    assertNoUserErrors(data.metafieldsSet.userErrors, "SEO fields");
  }
  if (clear.length) {
    const data = await gql<{ metafieldsDelete: UserErrors }>(
      admin,
      `#graphql
        mutation PagePeakSeoMetafieldsDelete($metafields: [MetafieldIdentifierInput!]!) {
          metafieldsDelete(metafields: $metafields) { userErrors { field message } }
        }`,
      { metafields: clear.map((f) => ({ ownerId: change.id, namespace: "global", key: f.key })) },
    );
    assertNoUserErrors(data.metafieldsDelete.userErrors, "Clearing SEO fields");
  }
}

/** Loads specific resources by id, whatever their type (up to 250 per call). */
export async function getResources(admin: AdminGraphql, ids: string[]): Promise<Resource[]> {
  type Mf = { value: string } | null;
  type Node =
    | { __typename: "Product"; id: string; title: string; handle: string; onlineStoreUrl: string | null; status: string; publishedAt: string | null; descriptionHtml: string; vendor: string; productType: string; seo: { title: string | null; description: string | null }; featuredMedia: { preview: { image: { url: string } | null } | null } | null; priceRangeV2: { minVariantPrice: { amount: string; currencyCode: string } } }
    | { __typename: "Collection"; id: string; title: string; handle: string; descriptionHtml: string; seo: { title: string | null; description: string | null }; image: { url: string } | null }
    | { __typename: "Page"; id: string; title: string; handle: string; body: string; isPublished: boolean; seoTitle: Mf; seoDescription: Mf }
    | { __typename: "Article"; id: string; title: string; handle: string; body: string; isPublished: boolean; blog: { handle: string; title: string }; image: { url: string } | null; seoTitle: Mf; seoDescription: Mf }
    | null;
  const out: Resource[] = [];
  for (let i = 0; i < ids.length; i += 250) {
    const data = await gql<{ nodes: Node[] }>(
      admin,
      `#graphql
        query PagePeakResourcesById($ids: [ID!]!) {
          nodes(ids: $ids) {
            __typename
            ... on Product {
              id title handle onlineStoreUrl status publishedAt descriptionHtml vendor productType
              seo { title description }
              featuredMedia { preview { image { url } } }
              priceRangeV2 { minVariantPrice { amount currencyCode } }
            }
            ... on Collection { id title handle descriptionHtml seo { title description } image { url } }
            ... on Page {
              id title handle body isPublished
              seoTitle: metafield(namespace: "global", key: "title_tag") { value }
              seoDescription: metafield(namespace: "global", key: "description_tag") { value }
            }
            ... on Article {
              id title handle body isPublished
              blog { handle title }
              image { url }
              seoTitle: metafield(namespace: "global", key: "title_tag") { value }
              seoDescription: metafield(namespace: "global", key: "description_tag") { value }
            }
          }
        }`,
      { ids: ids.slice(i, i + 250) },
    );
    for (const n of data.nodes) {
      if (!n) continue;
      const common = { id: n.id, title: n.title, handle: n.handle, updatedAt: "" };
      switch (n.__typename) {
        case "Product":
          out.push({
            ...common,
            type: "product",
            url: productUrl(n),
            seoTitle: n.seo.title,
            seoDescription: n.seo.description,
            text: stripHtml(n.descriptionHtml),
            image: n.featuredMedia?.preview?.image?.url ?? null,
            extra: { vendor: n.vendor, productType: n.productType, price: n.priceRangeV2.minVariantPrice.amount, currency: n.priceRangeV2.minVariantPrice.currencyCode },
          });
          break;
        case "Collection":
          out.push({ ...common, type: "collection", url: `/collections/${n.handle}`, seoTitle: n.seo.title, seoDescription: n.seo.description, text: stripHtml(n.descriptionHtml), image: n.image?.url ?? null });
          break;
        case "Page":
          out.push({ ...common, type: "page", url: n.isPublished ? `/pages/${n.handle}` : null, seoTitle: n.seoTitle?.value ?? null, seoDescription: n.seoDescription?.value ?? null, text: stripHtml(n.body), image: null });
          break;
        case "Article":
          out.push({ ...common, type: "article", url: n.isPublished ? `/blogs/${n.blog.handle}/${n.handle}` : null, seoTitle: n.seoTitle?.value ?? null, seoDescription: n.seoDescription?.value ?? null, text: stripHtml(n.body), image: n.image?.url ?? null, extra: { blog: n.blog.title } });
          break;
      }
    }
  }
  return out;
}

const TEMPLATE_KEYS: Record<ResourceType, { title: keyof Settings["templates"]; description: keyof Settings["templates"] }> = {
  product: { title: "productTitle", description: "productDescription" },
  collection: { title: "collectionTitle", description: "collectionDescription" },
  page: { title: "pageTitle", description: "pageDescription" },
  article: { title: "articleTitle", description: "articleDescription" },
};

export function templateMeta(resource: Resource, settings: Settings, shopName: string) {
  const keys = TEMPLATE_KEYS[resource.type];
  const extra = resource.extra ?? {};
  const vars = {
    title: resource.title,
    shop: shopName,
    vendor: String(extra.vendor ?? ""),
    type: String(extra.productType ?? ""),
    price: formatPrice(extra.price as string | undefined, extra.currency as string | undefined),
    blog: String(extra.blog ?? ""),
    description: excerpt(resource.text, 120),
  };
  return {
    title: renderTemplate(settings.templates[keys.title], vars, LIMITS.title),
    description: renderTemplate(settings.templates[keys.description], vars, LIMITS.description),
  };
}

const META_SCHEMA = {
  type: "object",
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        properties: { id: { type: "string" }, title: { type: "string" }, description: { type: "string" } },
        required: ["id", "title", "description"],
        additionalProperties: false,
      },
    },
  },
  required: ["items"],
  additionalProperties: false,
};

export interface MetaSuggestion {
  id: string;
  title: string | null;
  description: string | null;
}

/** AI-written SEO titles and descriptions, several items per call. */
export async function aiMeta(resources: Resource[], settings: Settings, shopName: string, plan: Plan): Promise<MetaSuggestion[]> {
  const items = resources.map((r) => ({
    id: r.id,
    kind: r.type,
    name: r.title,
    details: [r.extra?.vendor, r.extra?.productType, r.extra?.blog].filter(Boolean).join(" · "),
    text: r.text.slice(0, 1200),
  }));
  const answer = await askJson<{ items: { id: string; title: string; description: string }[] }>({
    plan: plan,
    system: [
      `You are an e-commerce SEO copywriter for the online store "${shopName}".`,
      "For each item write an SEO title of 50-60 characters and a meta description of 130-155 characters.",
      "Put the main search phrase near the start of the title. Make the description specific to the item and end with a reason to click.",
      "Never invent facts (materials, prices, shipping, discounts) that the item's text doesn't state. No quotes, emoji or ALL CAPS.",
      `Tone: ${settings.aiTone}.`,
      settings.brandKeywords ? `Where they fit naturally, use these keywords: ${settings.brandKeywords}.` : "",
      languageRule(settings),
      "Return one entry per item with the same id.",
    ]
      .filter(Boolean)
      .join("\n"),
    user: JSON.stringify(items),
    schema: META_SCHEMA,
  });
  const byId = new Map((answer.items ?? []).map((item) => [item.id, item]));
  return resources.map((r) => {
    const item = byId.get(r.id);
    return {
      id: r.id,
      title: item?.title?.trim() ? truncate(item.title.trim(), SAVE_MAX.title) : null,
      description: item?.description?.trim() ? truncate(item.description.trim(), SAVE_MAX.description) : null,
    };
  });
}

/** One AI suggestion for the editor, charged before and refunded on failure. */
export async function suggestMeta(shop: Shop, resource: Resource): Promise<MetaSuggestion> {
  await spend(shop, "ai", AI_COST.meta, "meta.suggest");
  try {
    const [suggestion] = await aiMeta([resource], readSettings(shop.settings), shop.name ?? shop.domain, shop.plan);
    if (!suggestion.title && !suggestion.description) throw new AiError("The AI didn't return a suggestion. Try again.");
    return suggestion;
  } catch (error) {
    await refund(shop, "ai", AI_COST.meta);
    throw error;
  }
}

export interface BulkMetaPayload {
  type: ResourceType;
  /** Specific resources; empty = every resource of the type. */
  ids: string[];
  mode: "template" | "ai";
  fields: ("title" | "description")[];
  /** false = only fill empty fields. */
  overwrite: boolean;
}

/** Which fields of a resource a bulk run would write. */
export function fieldsToWrite(resource: Resource, payload: Pick<BulkMetaPayload, "fields" | "overwrite">) {
  return payload.fields.filter(
    (field) => payload.overwrite || !(field === "title" ? resource.seoTitle?.trim() : resource.seoDescription?.trim()),
  );
}

const AI_BATCH = 10;

registerJob(META_JOB, async (ctx) => {
  const payload = ctx.job.payload as unknown as BulkMetaPayload;
  const settings = readSettings(ctx.shop.settings);
  const shopName = ctx.shop.name ?? ctx.shop.domain;
  const resources = payload.ids.length ? await getResources(ctx.admin, payload.ids) : await listResources(ctx.admin, payload.type);
  const todo = resources.filter((r) => fieldsToWrite(r, payload).length);

  await ctx.progress(0, todo.length);
  let done = 0;
  let saved = 0;
  const failed: string[] = [];

  for (let i = 0; i < todo.length; i += AI_BATCH) {
    if (await ctx.cancelled()) break;
    const batch = todo.slice(i, i + AI_BATCH);
    let generated: MetaSuggestion[];
    if (payload.mode === "ai") {
      const cost = batch.length * AI_COST.meta;
      try {
        await spend(ctx.shop, "ai", cost, META_JOB);
      } catch (error) {
        if (error instanceof LimitError) throw new PermanentError(`${error.message} ${saved} items were updated before the limit.`);
        throw error;
      }
      try {
        generated = await aiMeta(batch, settings, shopName, ctx.shop.plan);
      } catch (error) {
        await refund(ctx.shop, "ai", cost);
        if (error instanceof AiError) throw new PermanentError(`${error.message} ${saved} items were updated first.`);
        throw error;
      }
      // Items the model skipped don't cost a credit.
      const missing = generated.filter((g) => !g.title && !g.description).length;
      if (missing) await refund(ctx.shop, "ai", missing * AI_COST.meta);
    } else {
      generated = batch.map((r) => ({ id: r.id, ...templateMeta(r, settings, shopName) }));
    }

    for (const resource of batch) {
      const next = generated.find((g) => g.id === resource.id);
      const change: MetaChange = { id: resource.id, type: resource.type };
      for (const field of fieldsToWrite(resource, payload)) {
        const value = next?.[field];
        if (value) change[field] = value;
      }
      try {
        if (change.title !== undefined || change.description !== undefined) {
          await saveMeta(ctx.admin, change);
          saved++;
        }
      } catch (error) {
        console.error("Meta save failed", resource.id, error);
        failed.push(resource.title);
      }
      done++;
    }
    await ctx.progress(done);
  }
  return { saved, failedCount: failed.length, failed: failed.slice(0, 20) };
});
