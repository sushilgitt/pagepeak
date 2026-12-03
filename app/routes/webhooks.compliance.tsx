import type { ActionFunctionArgs } from "react-router";
import prisma from "../db.server";
import { authenticateWebhook } from "../shopify.server";

/**
 * Mandatory privacy webhooks. PagePeak stores no customer personal data, so
 * customers/data_request and customers/redact have nothing to return or
 * erase. shop/redact (48h after uninstall) deletes everything about the store;
 * every model cascades from Shop.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { topic, shop } = await authenticateWebhook(request);
  switch (topic) {
    case "SHOP_REDACT":
      await prisma.session.deleteMany({ where: { shop } });
      await prisma.shop.deleteMany({ where: { domain: shop } });
      break;
    case "CUSTOMERS_DATA_REQUEST":
    case "CUSTOMERS_REDACT":
      break;
    default:
      console.warn(`Unexpected compliance topic ${topic} for ${shop}`);
  }
  return new Response();
};
