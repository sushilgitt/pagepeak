import "@shopify/shopify-app-react-router/adapters/node";
import { ApiVersion, AppDistribution, shopifyApp } from "@shopify/shopify-app-react-router/server";
import { PrismaSessionStorage } from "@shopify/shopify-app-session-storage-prisma";
import prisma from "./db.server";
import { ensureShop } from "./lib/shop.server";

/** Keep in step with [webhooks] api_version in shopify.app.toml. */
export const apiVersion = ApiVersion.July26;

const shopify = shopifyApp({
  apiKey: process.env.SHOPIFY_API_KEY,
  apiSecretKey: process.env.SHOPIFY_API_SECRET || "",
  apiVersion,
  scopes: process.env.SCOPES?.split(","),
  appUrl: process.env.SHOPIFY_APP_URL || "",
  authPathPrefix: "/auth",
  sessionStorage: new PrismaSessionStorage(prisma),
  distribution: AppDistribution.AppStore,
  hooks: {
    // Provision the shop row inside authentication, before any loader reads it:
    // React Router runs the layout and page loaders in parallel.
    afterAuth: async ({ session }) => {
      await ensureShop(session.shop);
    },
  },
  future: {
    expiringOfflineAccessTokens: true,
  },
  ...(process.env.SHOP_CUSTOM_DOMAIN ? { customShopDomains: [process.env.SHOP_CUSTOM_DOMAIN] } : {}),
});

export default shopify;
export const addDocumentResponseHeaders = shopify.addDocumentResponseHeaders;
export const unauthenticated = shopify.unauthenticated;
export const login = shopify.login;
export const sessionStorage = shopify.sessionStorage;

const authenticateAdmin: typeof shopify.authenticate.admin = async (request) => {
  try {
    return await shopify.authenticate.admin(request);
  } catch (error) {
    // A malformed `host` parameter makes the library's URL parsing throw:
    // that is a bad request, not a server error.
    if ((error as { code?: string }).code === "ERR_INVALID_URL") {
      throw new Response("Bad request", { status: 400 });
    }
    throw error;
  }
};

export const authenticate = { ...shopify.authenticate, admin: authenticateAdmin };

/**
 * authenticate.webhook that still delivers a correctly signed webhook when the
 * store's offline session can't be loaded (typically a token refresh for a
 * store that just uninstalled). Without this, app/uninstalled and the
 * compliance webhooks would answer 500 exactly when they matter.
 * Signature failures (401) and bad requests are still thrown.
 */
export async function authenticateWebhook(request: Request) {
  const copy = request.clone();
  try {
    return await shopify.authenticate.webhook(request);
  } catch (error) {
    if (error instanceof Response && error.status < 500) throw error;
    console.error("Webhook session unavailable; handling without it", error);
    const topic = (copy.headers.get("x-shopify-topic") ?? "").toUpperCase().replace(/[/.]/g, "_");
    return {
      topic,
      shop: copy.headers.get("x-shopify-shop-domain") ?? "",
      payload: JSON.parse(await copy.text()) as Record<string, unknown>,
      session: undefined,
      admin: undefined,
    };
  }
}
