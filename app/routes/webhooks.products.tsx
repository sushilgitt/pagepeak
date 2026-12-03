import type { ActionFunctionArgs } from "react-router";
import prisma from "../db.server";
import { authenticateWebhook } from "../shopify.server";
import { enqueue } from "../lib/jobs.server";
import { AUTO_JOB } from "../lib/auto.server";
import { readSettings } from "../lib/settings";

/**
 * products/create → queue auto-optimisation if the merchant turned it on.
 * Shopify wants a quick 200, so the work runs in the job worker. Media is
 * often attached a moment after the product is created, hence the delay.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop: domain, payload } = await authenticateWebhook(request);
  const shop = await prisma.shop.findUnique({ where: { domain } });
  if (!shop || shop.uninstalledAt) return new Response();

  const settings = readSettings(shop.settings);
  const id = (payload as { admin_graphql_api_id?: unknown }).admin_graphql_api_id;
  if (typeof id === "string" && id.startsWith("gid://shopify/Product/") && (settings.autoMeta || settings.autoAlt)) {
    await enqueue(shop.id, AUTO_JOB, { productId: id }, new Date(Date.now() + 60_000));
  }
  return new Response();
};
