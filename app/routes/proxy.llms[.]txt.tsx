import type { LoaderFunctionArgs } from "react-router";
import prisma from "../db.server";
import { authenticate } from "../shopify.server";
import { buildLlmsTxt } from "../lib/llms.server";
import { hasFeature } from "../lib/plans";
import { readSettings } from "../lib/settings";

const TEXT = "text/plain; charset=utf-8";

/** GET /apps/pagepeak/llms.txt on the storefront, through the app proxy. */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  // Verifies Shopify's signature on the proxied request.
  const { admin, session } = await authenticate.public.appProxy(request);
  const shop = session ? await prisma.shop.findUnique({ where: { domain: session.shop } }) : null;
  if (!admin || !shop || shop.uninstalledAt || !hasFeature(shop.plan, "llmsTxt") || !readSettings(shop.settings).llms.enabled) {
    return new Response("Not found", { status: 404, headers: { "Content-Type": TEXT } });
  }
  try {
    return new Response(await buildLlmsTxt(admin, shop), {
      headers: { "Content-Type": TEXT, "Cache-Control": "public, max-age=3600" },
    });
  } catch (error) {
    console.error(`llms.txt failed for ${shop.domain}`, error);
    return new Response("Temporarily unavailable", { status: 503, headers: { "Content-Type": TEXT, "Retry-After": "300" } });
  }
};
