import { createHash } from "node:crypto";
import type { Shop } from "@prisma/client";
import prisma from "../db.server";
import { PLANS, hasFeature } from "./plans";
import { readSettings } from "./settings";
import { assertNoUserErrors, gql, type AdminGraphql } from "./shop.server";

/**
 * The theme app embed reads everything from one app-data metafield,
 * `app.metafields.pagepeak.config` in Liquid. Changing a setting never edits
 * the theme, and the metafield goes away with the app on uninstall.
 */

export const EMBED_HANDLE = "pagepeak-seo";
export const CONFIG_VERSION = 1;

/** What the storefront gets: settings with paid parts switched off by plan. */
export function storefrontConfig(shop: Pick<Shop, "plan" | "settings">) {
  const { schema, speed, indexing } = readSettings(shop.settings);
  const rich = hasFeature(shop.plan, "richSchema");
  const business = schema.business;
  return {
    v: CONFIG_VERSION,
    schema: {
      organization: schema.organization,
      website: schema.website,
      breadcrumbs: schema.breadcrumbs,
      product: rich && schema.product,
      collection: rich && schema.collection,
      article: rich && schema.article,
      faq: rich && schema.faq,
      // Without a street address a LocalBusiness item is invalid, so it stays off.
      localBusiness: rich && schema.localBusiness && Boolean(business.street.trim()),
      logo: schema.logo.trim(),
      sameAs: schema.sameAs,
      business,
    },
    // The embed reports 404s to the app proxy on every plan (the log is free;
    // automatic redirects are Pro and decided on the server).
    notFound: true,
    indexing: { search: indexing.search, filteredCollections: indexing.filteredCollections, blogTags: indexing.blogTags },
    speed: {
      prefetch: speed.prefetch,
      preconnect: speed.preconnect,
      /** basic: on press · boost: on hover · max: prerender likely pages (Speculation Rules). */
      level: PLANS[shop.plan].features.speed,
    },
  };
}

export type StorefrontConfig = ReturnType<typeof storefrontConfig>;

export function configHash(config: StorefrontConfig) {
  return createHash("sha256").update(JSON.stringify(config)).digest("hex").slice(0, 32);
}

async function installationId(admin: AdminGraphql) {
  const data = await gql<{ currentAppInstallation: { id: string } }>(
    admin,
    `#graphql
      query PagePeakInstallation { currentAppInstallation { id } }`,
  );
  return data.currentAppInstallation.id;
}

export async function publishConfig(admin: AdminGraphql, config: StorefrontConfig) {
  const data = await gql<{ metafieldsSet: { userErrors: { message: string }[] } }>(
    admin,
    `#graphql
      mutation PagePeakPublishConfig($metafields: [MetafieldsSetInput!]!) {
        metafieldsSet(metafields: $metafields) { userErrors { field message } }
      }`,
    {
      metafields: [
        { ownerId: await installationId(admin), namespace: "pagepeak", key: "config", type: "json", value: JSON.stringify(config) },
      ],
    },
  );
  assertNoUserErrors(data.metafieldsSet.userErrors, "Publishing storefront settings");
}

/**
 * Publishes the config when it differs from what was last published: after a
 * settings change, a plan change (a downgrade switches paid types off) or on
 * first load. Called on every admin load, so it is one hash compare when
 * nothing changed. Never throws; a failure is retried on the next load.
 */
export async function syncStorefront(admin: AdminGraphql, shop: Shop): Promise<boolean> {
  const config = storefrontConfig(shop);
  const hash = configHash(config);
  if (hash === shop.configHash) return true;
  try {
    await publishConfig(admin, config);
    await prisma.shop.update({ where: { id: shop.id }, data: { configHash: hash } });
    return true;
  } catch (error) {
    console.error(`Publishing the storefront config failed for ${shop.domain}`, error);
    return false;
  }
}

/** Whether our app embed is switched on in the live theme; null when unknown. */
export async function embedStatus(admin: AdminGraphql): Promise<{ on: boolean | null; theme: string | null }> {
  try {
    const data = await gql<{
      themes: { nodes: { name: string; files: { nodes: { body: { content?: string } | null }[] } }[] };
    }>(
      admin,
      `#graphql
        query PagePeakEmbedStatus {
          themes(first: 1, roles: [MAIN]) {
            nodes {
              name
              files(filenames: ["config/settings_data.json"], first: 1) {
                nodes { body { ... on OnlineStoreThemeFileBodyText { content } } }
              }
            }
          }
        }`,
    );
    const theme = data.themes.nodes[0];
    if (!theme) return { on: null, theme: null };
    return { on: embedEnabled(theme.files.nodes[0]?.body?.content ?? ""), theme: theme.name };
  } catch (error) {
    console.error("Embed status check failed", error);
    return { on: null, theme: null };
  }
}

/** Reads settings_data.json: is a block of our embed present and not disabled? */
export function embedEnabled(settingsData: string): boolean {
  let json: { current?: unknown };
  try {
    // The file may start with a /* … */ comment that Shopify adds.
    json = JSON.parse(settingsData.replace(/^\s*\/\*[\s\S]*?\*\//, "") || "{}");
  } catch {
    return false;
  }
  // `current` is normally an object; a theme on a preset can hold its name instead.
  const current = typeof json.current === "object" && json.current ? (json.current as { blocks?: Record<string, { type?: string; disabled?: boolean }> }) : {};
  return Object.values(current.blocks ?? {}).some((block) => (block.type ?? "").includes(`/blocks/${EMBED_HANDLE}/`) && !block.disabled);
}

/** Opens the theme editor with our embed selected, ready to switch on. */
export function embedLink(shopDomain: string) {
  const store = shopDomain.replace(/\.myshopify\.com$/, "");
  return `https://admin.shopify.com/store/${store}/themes/current/editor?context=apps&activateAppId=${process.env.SHOPIFY_API_KEY ?? ""}/${EMBED_HANDLE}`;
}

/** Opens the theme editor on a template with one of our app blocks added to its main section, ready to place and save. */
export function blockLink(shopDomain: string, block: "faq", template = "product") {
  const store = shopDomain.replace(/\.myshopify\.com$/, "");
  const query = new URLSearchParams({ template, addAppBlockId: `${process.env.SHOPIFY_API_KEY ?? ""}/${block}`, target: "mainSection" });
  return `https://admin.shopify.com/store/${store}/themes/current/editor?${query}`;
}
