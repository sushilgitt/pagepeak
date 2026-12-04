import type { Shop } from "@prisma/client";
import { AiError, askJson } from "./ai.server";
import { AI_COST } from "./plans";
import type { Resource } from "./resources.server";
import { languageRule, readSettings } from "./settings";
import { assertNoUserErrors, gql, type AdminGraphql } from "./shop.server";
import { refund, spend } from "./usage.server";

/**
 * FAQs per product, collection, page or blog post, kept in the `pagepeak.faq`
 * JSON metafield. The app embed turns them into FAQPage structured data, and
 * the FAQ theme block shows them on the page.
 */

// A type alias, not an interface, so it counts as JSON for fetcher.submit.
export type Faq = {
  q: string;
  a: string;
};

export const FAQ_MAX = 20;

export function cleanFaqs(input: unknown): Faq[] {
  if (!Array.isArray(input)) return [];
  return input
    .map((item) => ({
      q: String((item as Partial<Faq>)?.q ?? "").trim().slice(0, 300),
      a: String((item as Partial<Faq>)?.a ?? "").trim().slice(0, 2000),
    }))
    .filter((item) => item.q && item.a)
    .slice(0, FAQ_MAX);
}

export async function readFaqs(admin: AdminGraphql, ownerId: string): Promise<Faq[]> {
  const data = await gql<{ node: { metafield?: { value: string } | null } | null }>(
    admin,
    `#graphql
      query PagePeakFaq($id: ID!) {
        node(id: $id) {
          ... on HasMetafields { metafield(namespace: "pagepeak", key: "faq") { value } }
        }
      }`,
    { id: ownerId },
  );
  try {
    return cleanFaqs(JSON.parse(data.node?.metafield?.value ?? "[]"));
  } catch {
    return [];
  }
}

/** Saves the list; an empty list deletes the metafield. */
export async function saveFaqs(admin: AdminGraphql, ownerId: string, faqs: unknown): Promise<Faq[]> {
  const clean = cleanFaqs(faqs);
  if (!clean.length) {
    const data = await gql<{ metafieldsDelete: { userErrors: { message: string }[] } }>(
      admin,
      `#graphql
        mutation PagePeakFaqDelete($metafields: [MetafieldIdentifierInput!]!) {
          metafieldsDelete(metafields: $metafields) { userErrors { field message } }
        }`,
      { metafields: [{ ownerId, namespace: "pagepeak", key: "faq" }] },
    );
    assertNoUserErrors(data.metafieldsDelete.userErrors, "FAQ");
    return clean;
  }
  const data = await gql<{ metafieldsSet: { userErrors: { message: string }[] } }>(
    admin,
    `#graphql
      mutation PagePeakFaqSet($metafields: [MetafieldsSetInput!]!) {
        metafieldsSet(metafields: $metafields) { userErrors { field message } }
      }`,
    { metafields: [{ ownerId, namespace: "pagepeak", key: "faq", type: "json", value: JSON.stringify(clean) }] },
  );
  assertNoUserErrors(data.metafieldsSet.userErrors, "FAQ");
  return clean;
}

const FAQ_SCHEMA = {
  type: "object",
  properties: {
    faqs: {
      type: "array",
      items: {
        type: "object",
        properties: { q: { type: "string" }, a: { type: "string" } },
        required: ["q", "a"],
        additionalProperties: false,
      },
    },
  },
  required: ["faqs"],
  additionalProperties: false,
};

/** An AI draft of 5 questions; the merchant reviews it before saving. */
export async function generateFaqs(shop: Shop, resource: Resource): Promise<Faq[]> {
  const settings = readSettings(shop.settings);
  await spend(shop, "ai", AI_COST.faq, "faq");
  try {
    const answer = await askJson<{ faqs: Faq[] }>({
      plan: shop.plan,
      system: [
        `You write FAQ sections for the online store "${shop.name ?? shop.domain}".`,
        "Write 5 questions shoppers really search for or ask AI assistants about this item, each with a short, direct answer of 1-3 sentences.",
        "Only state facts found in the details given. Never invent sizing, materials, shipping times, guarantees or prices. If a common question can't be answered from the text, pick another.",
        settings.aiTone ? `Tone: ${settings.aiTone}.` : "",
        languageRule(settings),
      ]
        .filter(Boolean)
        .join("\n"),
      user: JSON.stringify({ type: resource.type, name: resource.title, details: resource.extra ?? {}, text: resource.text.slice(0, 4000) }),
      schema: FAQ_SCHEMA,
    });
    const faqs = cleanFaqs(answer.faqs);
    if (!faqs.length) throw new AiError("The AI didn't return any questions. Try again.");
    return faqs;
  } catch (error) {
    await refund(shop, "ai", AI_COST.faq);
    throw error;
  }
}
