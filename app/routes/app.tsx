import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Outlet, useLoaderData, useRouteError } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { AppProvider } from "@shopify/shopify-app-react-router/react";
import { authenticate } from "../shopify.server";
import { ensureShop, syncShopProfile } from "../lib/shop.server";
import { syncPlan } from "../lib/billing.server";
import { syncStorefront } from "../lib/publish.server";
import prisma from "../db.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const shop = await ensureShop(session.shop);
  // Profile once (or after a reinstall); plan on every load, so a plan
  // change in Shopify's hosted pricing page shows up immediately.
  const [, plan] = await Promise.all([shop.primaryUrl ? null : syncShopProfile(admin, session.shop), syncPlan(admin, session.shop)]);
  // Keep the theme embed's config in step with settings and plan. This also
  // runs after every settings save, since actions revalidate this loader.
  await syncStorefront(admin, plan && plan !== shop.plan ? await prisma.shop.findUniqueOrThrow({ where: { id: shop.id } }) : shop);
  return { apiKey: process.env.SHOPIFY_API_KEY || "" };
};

export default function App() {
  const { apiKey } = useLoaderData<typeof loader>();
  return (
    <AppProvider embedded apiKey={apiKey}>
      <s-app-nav>
        <s-link href="/app">Dashboard</s-link>
        <s-link href="/app/audit">SEO audit</s-link>
        <s-link href="/app/meta">Meta tags</s-link>
        <s-link href="/app/alt">Alt text</s-link>
        <s-link href="/app/schema">Structured data</s-link>
        <s-link href="/app/faq">FAQs</s-link>
        <s-link href="/app/llms">llms.txt</s-link>
        <s-link href="/app/links">Links & redirects</s-link>
        <s-link href="/app/images">Images</s-link>
        <s-link href="/app/speed">Speed</s-link>
        <s-link href="/app/blog">Blog</s-link>
        <s-link href="/app/rankings">Rankings</s-link>
        <s-link href="/app/visibility">AI visibility</s-link>
        <s-link href="/app/competitors">Competitors</s-link>
        <s-link href="/app/translations">Translations</s-link>
        <s-link href="/app/indexing">Indexing</s-link>
        <s-link href="/app/settings">Settings</s-link>
        <s-link href="/app/plans">Plans</s-link>
      </s-app-nav>
      <Outlet />
    </AppProvider>
  );
}

// Shopify needs React Router to catch some thrown responses so their headers reach the browser.
export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
