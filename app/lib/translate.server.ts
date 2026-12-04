import type { Plan } from "@prisma/client";
import prisma from "../db.server";
import { AiError, askJson } from "./ai.server";
import { PermanentError, registerJob } from "./jobs.server";
import { AI_COST, TRANSLATE_BATCH } from "./plans";
import { paginate } from "./resources.server";
import { assertNoUserErrors, gql, type AdminGraphql } from "./shop.server";
import { LIMITS, truncate } from "./templates";
import { TRANSLATE_TYPES, type TranslateType } from "./translate";
import { LimitError, refund, spend } from "./usage.server";

/**
 * AI translations of SEO texts (meta titles, meta descriptions, image alt
 * text) into the store's other languages, through Shopify's translations
 * API. Only missing translations are written, plus outdated ones on request,
 * so the merchant's own translations are never replaced.
 */

export const TRANSLATE_JOB = "translate.bulk";
export const MAX_STRINGS = 3000;

export { TRANSLATE_TYPES, type TranslateType } from "./translate";

const RESOURCE: Record<TranslateType, { type: string; keys: string[] }> = {
  product: { type: "PRODUCT", keys: ["meta_title", "meta_description"] },
  collection: { type: "COLLECTION", keys: ["meta_title", "meta_description"] },
  page: { type: "PAGE", keys: ["meta_title", "meta_description"] },
  article: { type: "ARTICLE", keys: ["meta_title", "meta_description"] },
  alt: { type: "MEDIA_IMAGE", keys: ["alt"] },
};

const MAX_LENGTH: Record<string, number> = { meta_title: LIMITS.title, meta_description: LIMITS.description, alt: LIMITS.alt };

export type ShopLocale = { locale: string; name: string; primary: boolean; published: boolean };

export async function shopLocales(admin: AdminGraphql): Promise<ShopLocale[]> {
  const data = await gql<{ shopLocales: ShopLocale[] }>(
    admin,
    `#graphql
      query PagePeakShopLocales {
        shopLocales { locale name primary published }
      }`,
  );
  return data.shopLocales;
}

type Content = { key: string; value: string | null; digest: string | null; locale: string };
type Node = { resourceId: string; translatableContent: Content[]; translations: { key: string; value: string | null; outdated: boolean }[] };

export type Todo = { resourceId: string; key: string; text: string; digest: string };

/** The texts of one resource that need a translation. */
export function todosFor(node: Node, keys: string[], includeOutdated: boolean): Todo[] {
  return node.translatableContent.flatMap((c) => {
    if (!keys.includes(c.key) || !c.value?.trim() || !c.digest) return [];
    const existing = node.translations.find((t) => t.key === c.key && t.value?.trim());
    if (existing && !(includeOutdated && existing.outdated)) return [];
    return [{ resourceId: node.resourceId, key: c.key, text: c.value.trim(), digest: c.digest }];
  });
}

async function scan(admin: AdminGraphql, type: TranslateType, locale: string, includeOutdated: boolean, limit: number): Promise<Todo[]> {
  const { type: resourceType, keys } = RESOURCE[type];
  const todos: Todo[] = [];
  await paginate<Node>(async (after, first) => {
    const data = await gql<{ translatableResources: { nodes: Node[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } }>(
      admin,
      `#graphql
        query PagePeakTranslatable($type: TranslatableResourceType!, $first: Int!, $after: String, $locale: String!) {
          translatableResources(resourceType: $type, first: $first, after: $after) {
            nodes {
              resourceId
              translatableContent { key value digest locale }
              translations(locale: $locale) { key value outdated }
            }
            pageInfo { hasNextPage endCursor }
          }
        }`,
      { type: resourceType, first, after, locale },
    );
    for (const node of data.translatableResources.nodes) todos.push(...todosFor(node, keys, includeOutdated));
    // Stop paging once there's enough work for this run.
    return todos.length >= limit ? { ...data.translatableResources, pageInfo: { hasNextPage: false, endCursor: null } } : data.translatableResources;
  });
  return todos.slice(0, limit);
}

const TRANSLATE_SCHEMA = {
  type: "object",
  properties: {
    items: {
      type: "array",
      items: { type: "object", properties: { id: { type: "string" }, text: { type: "string" } }, required: ["id", "text"], additionalProperties: false },
    },
  },
  required: ["items"],
  additionalProperties: false,
};

export function languageName(locale: string) {
  try {
    return new Intl.DisplayNames(["en"], { type: "language" }).of(locale) ?? locale;
  } catch {
    return locale;
  }
}

/** Translates one batch; returns the texts by their index in the batch. */
export async function translateBatch(batch: Todo[], locale: string, shopName: string, plan: Plan): Promise<Map<number, string>> {
  const answer = await askJson<{ items: { id: string; text: string }[] }>({
    plan: plan,
    system: [
      `You translate SEO texts for the online store "${shopName}" into ${languageName(locale)} (${locale}).`,
      "Translate each item naturally for shoppers searching in that language, not word for word. Keep brand names, product names, model numbers and units as they are.",
      "Stay within each item's maxLength in characters. Return every item with the same id, and only the translation as text.",
    ].join("\n"),
    user: JSON.stringify(batch.map((t, i) => ({ id: String(i), kind: t.key, maxLength: MAX_LENGTH[t.key] ?? 160, text: t.text }))),
    schema: TRANSLATE_SCHEMA,
  });
  const out = new Map<number, string>();
  for (const item of answer.items ?? []) {
    const index = Number(item.id);
    const text = item.text?.replace(/\s+/g, " ").trim();
    if (Number.isInteger(index) && batch[index] && text) out.set(index, truncate(text, (MAX_LENGTH[batch[index].key] ?? 160) + 20));
  }
  return out;
}

export async function registerTranslations(admin: AdminGraphql, resourceId: string, locale: string, items: { key: string; value: string; digest: string }[]) {
  const data = await gql<{ translationsRegister: { userErrors: { message: string }[] } }>(
    admin,
    `#graphql
      mutation PagePeakTranslationsRegister($resourceId: ID!, $translations: [TranslationInput!]!) {
        translationsRegister(resourceId: $resourceId, translations: $translations) {
          userErrors { field message }
        }
      }`,
    { resourceId, translations: items.map((t) => ({ locale, key: t.key, value: t.value, translatableContentDigest: t.digest })) },
  );
  assertNoUserErrors(data.translationsRegister.userErrors, "Saving translations");
}

export type TranslatePayload = { locale: string; types: TranslateType[]; includeOutdated?: boolean };

registerJob(TRANSLATE_JOB, async (ctx) => {
  const payload = ctx.job.payload as unknown as TranslatePayload;
  const locales = await shopLocales(ctx.admin);
  const target = locales.find((l) => l.locale === payload.locale && !l.primary);
  if (!target) throw new PermanentError("That language isn't added to the store.");
  const types = (payload.types ?? []).filter((t): t is TranslateType => TRANSLATE_TYPES.includes(t));
  if (!types.length) throw new PermanentError("Choose what to translate.");

  const todos: Todo[] = [];
  for (const type of types) todos.push(...(await scan(ctx.admin, type, target.locale, Boolean(payload.includeOutdated), MAX_STRINGS - todos.length)));
  const batches = Math.ceil(todos.length / TRANSLATE_BATCH);
  await ctx.progress(0, batches);

  let translated = 0;
  let failed = 0;
  const shopName = ctx.shop.name ?? ctx.shop.domain;
  for (let b = 0; b < batches; b++) {
    if (await ctx.cancelled()) break;
    const batch = todos.slice(b * TRANSLATE_BATCH, (b + 1) * TRANSLATE_BATCH);
    const shop = await prisma.shop.findUniqueOrThrow({ where: { id: ctx.shop.id } });
    try {
      await spend(shop, "ai", AI_COST.translate, "translate");
    } catch (error) {
      if (error instanceof LimitError) throw new PermanentError(`Stopped after ${translated} translations: ${error.message}`);
      throw error;
    }
    let texts: Map<number, string>;
    try {
      texts = await translateBatch(batch, target.locale, shopName, shop.plan);
    } catch (error) {
      await refund(shop, "ai", AI_COST.translate);
      if (!(error instanceof AiError)) throw error;
      failed += batch.length;
      await ctx.progress(b + 1);
      continue;
    }
    const byResource = new Map<string, { key: string; value: string; digest: string }[]>();
    batch.forEach((todo, i) => {
      const value = texts.get(i);
      if (!value) return void failed++;
      byResource.set(todo.resourceId, [...(byResource.get(todo.resourceId) ?? []), { key: todo.key, value, digest: todo.digest }]);
    });
    for (const [resourceId, items] of byResource) {
      try {
        await registerTranslations(ctx.admin, resourceId, target.locale, items);
        translated += items.length;
      } catch (error) {
        // A text changed since the scan (stale digest) or the resource is gone: skip it.
        console.warn("Translation not saved", resourceId, error instanceof Error ? error.message : error);
        failed += items.length;
      }
    }
    await ctx.progress(b + 1);
  }
  return { locale: target.locale, found: todos.length, translated, failed, capped: todos.length >= MAX_STRINGS };
});
