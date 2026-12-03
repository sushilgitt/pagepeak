import type { ActionFunctionArgs } from "react-router";
import { authenticateWebhook } from "../shopify.server";
import { markUninstalled } from "../lib/shop.server";

/**
 * Sessions go and queued work is cancelled; the Shop row stays (plan, usage,
 * settings) so a quick reinstall picks up where it left off. shop/redact,
 * 48 hours later, deletes it for good.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop } = await authenticateWebhook(request);
  if (shop) await markUninstalled(shop);
  return new Response();
};
