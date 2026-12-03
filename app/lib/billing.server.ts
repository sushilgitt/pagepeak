import type { Plan } from "@prisma/client";
import prisma from "../db.server";
import { gql, type AdminGraphql } from "./shop.server";

/**
 * Shopify managed pricing: plans, prices, trials and annual options live in
 * the Partner dashboard and Shopify hosts the plan picker. PagePeak only
 * links there and reads the active subscription back on each admin load.
 */

const RANK: Record<Plan, number> = { FREE: 0, PRO: 1, PREMIUM: 2 };

/** Maps a plan handle or subscription name onto a Plan. */
export function planFor(identifier?: string | null): Plan | null {
  const key = identifier?.trim().toLowerCase();
  if (!key) return null;
  if (key.startsWith("premium")) return "PREMIUM";
  if (key.startsWith("pro")) return "PRO";
  return null;
}

interface Subscription {
  name: string;
  status: string;
  lineItems?: { plan?: { pricingDetails?: { planHandle?: string | null } | null } | null }[];
}

/** The best plan among active subscriptions; FREE when none. */
export function planFromSubscriptions(subs: Subscription[]): Plan {
  return (
    subs
      .filter((s) => s.status?.toUpperCase() === "ACTIVE")
      .map((s) => planFor(s.lineItems?.map((l) => l.plan?.pricingDetails?.planHandle).find(Boolean)) ?? planFor(s.name))
      .filter((p): p is Plan => p !== null)
      .sort((a, b) => RANK[b] - RANK[a])[0] ?? "FREE"
  );
}

/**
 * Brings the stored plan in line with the real subscription. Returns null
 * when Shopify can't be reached; the stored plan stays then.
 */
export async function syncPlan(admin: AdminGraphql, domain: string): Promise<Plan | null> {
  let subs: Subscription[];
  try {
    const data = await gql<{ currentAppInstallation: { activeSubscriptions: Subscription[] } }>(
      admin,
      `#graphql
        query PagePeakSubscriptions {
          currentAppInstallation {
            activeSubscriptions {
              name
              status
              lineItems { plan { pricingDetails { ... on AppRecurringPricing { planHandle } } } }
            }
          }
        }`,
    );
    subs = data.currentAppInstallation.activeSubscriptions ?? [];
  } catch (error) {
    console.error(`Could not read subscriptions for ${domain}`, error);
    return null;
  }
  const plan = planFromSubscriptions(subs);
  // A plan change starts a fresh period so an upgrade is usable at once.
  await prisma.shop.updateMany({ where: { domain, NOT: { plan } }, data: { plan, periodStart: new Date() } });
  return plan;
}

let cachedHandle: string | null = null;

/** The app's handle, for the managed-pricing plan page URL. */
export async function appHandle(admin: AdminGraphql): Promise<string> {
  if (cachedHandle) return cachedHandle;
  try {
    const data = await gql<{ currentAppInstallation: { app: { handle: string | null } } }>(
      admin,
      `#graphql
        query PagePeakAppHandle { currentAppInstallation { app { handle } } }`,
    );
    cachedHandle = data.currentAppInstallation.app.handle;
  } catch (error) {
    console.error("Could not read app handle", error);
  }
  return cachedHandle || process.env.SHOPIFY_APP_HANDLE || "pagepeak";
}
