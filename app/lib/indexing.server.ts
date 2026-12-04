import { assertNoUserErrors, gql, type AdminGraphql } from "./shop.server";

/**
 * Hiding single pages from search engines with Shopify's own seo.hidden
 * metafield: with it set to 1, Shopify adds a noindex tag and drops the page
 * from the sitemap. Works for products, collections, pages and articles.
 */

const HIDDEN = { namespace: "seo", key: "hidden" } as const;

export async function hiddenStates(admin: AdminGraphql, ids: string[]): Promise<Map<string, boolean>> {
  const out = new Map<string, boolean>();
  if (!ids.length) return out;
  const data = await gql<{ nodes: ({ id: string; hidden: { value: string } | null } | null)[] }>(
    admin,
    `#graphql
      query PagePeakSeoHidden($ids: [ID!]!) {
        nodes(ids: $ids) {
          ... on HasMetafields { hidden: metafield(namespace: "seo", key: "hidden") { value } }
          ... on Node { id }
        }
      }`,
    { ids: ids.slice(0, 250) },
  );
  for (const node of data.nodes) if (node?.id) out.set(node.id, node.hidden?.value === "1");
  return out;
}

export async function setHidden(admin: AdminGraphql, ownerId: string, hidden: boolean) {
  if (hidden) {
    const data = await gql<{ metafieldsSet: { userErrors: { message: string }[] } }>(
      admin,
      `#graphql
        mutation PagePeakSeoHiddenSet($metafields: [MetafieldsSetInput!]!) {
          metafieldsSet(metafields: $metafields) { userErrors { field message } }
        }`,
      { metafields: [{ ownerId, ...HIDDEN, type: "number_integer", value: "1" }] },
    );
    assertNoUserErrors(data.metafieldsSet.userErrors, "Hiding from search engines");
    return;
  }
  const data = await gql<{ metafieldsDelete: { userErrors: { message: string }[] } }>(
    admin,
    `#graphql
      mutation PagePeakSeoHiddenDelete($metafields: [MetafieldIdentifierInput!]!) {
        metafieldsDelete(metafields: $metafields) { userErrors { field message } }
      }`,
    { metafields: [{ ownerId, ...HIDDEN }] },
  );
  assertNoUserErrors(data.metafieldsDelete.userErrors, "Showing in search engines");
}
