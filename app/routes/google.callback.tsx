import type { LoaderFunctionArgs } from "react-router";
import prisma from "../db.server";
import { GoogleError, completeOAuth, listSites, matchSite } from "../lib/google.server";
import { requestRankSync } from "../lib/rank.server";
import { storefrontUrl } from "../lib/shop.server";

/**
 * Google sends the merchant back here (a browser tab outside the Shopify
 * admin). The signed, single-use `state` names the shop; nothing else from
 * the request is trusted.
 */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const params = new URL(request.url).searchParams;
  const code = params.get("code");
  const state = params.get("state");
  if (params.get("error")) return page("Not connected", "Google sign-in was cancelled. You can close this tab and try again from PagePeak.", 400);
  if (!code || !state) return page("Not connected", "This page is only reached from Google sign-in.", 400);

  try {
    const { shopId, email } = await completeOAuth(code, state);
    const shop = await prisma.shop.findUniqueOrThrow({ where: { id: shopId } });
    // Pick the property for the storefront when there's an obvious one.
    const site = matchSite(await listSites(shopId).catch(() => []), storefrontUrl(shop));
    if (site) {
      await prisma.googleConnection.update({ where: { shopId }, data: { siteUrl: site } });
      await requestRankSync(shopId);
    }
    return page(
      "Search Console connected",
      `${email ?? "Your Google account"} is now connected to ${shop.name ?? shop.domain}.${site ? "" : " Choose the Search Console property in PagePeak."} You can close this tab and return to PagePeak.`,
    );
  } catch (error) {
    if (error instanceof GoogleError) return page("Not connected", error.message, 400);
    console.error("Google OAuth failed", error);
    return page("Not connected", "Something went wrong connecting Google. Close this tab and try again from PagePeak.", 500);
  }
};

function page(title: string, message: string, status = 200) {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)} · PagePeak</title>
<style>body{font:16px/1.5 system-ui,sans-serif;color:#303030;background:#f1f1f1;display:grid;place-items:center;min-height:100vh;margin:0}main{background:#fff;border-radius:12px;padding:32px;max-width:460px;box-shadow:0 1px 3px rgba(0,0,0,.1)}h1{font-size:20px;margin:0 0 8px}</style></head>
<body><main><h1>${esc(title)}</h1><p>${esc(message)}</p></main></body></html>`;
  return new Response(html, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY" },
  });
}
