import prisma from "../db.server";

/** The slice of the Admin API client every module needs; jobs get one too. */
export interface AdminGraphql {
  graphql: (query: string, options?: { variables?: Record<string, unknown> }) => Promise<{ json: () => Promise<unknown> }>;
}

/** Runs an Admin GraphQL operation and throws on top-level errors. */
export async function gql<T = unknown>(admin: AdminGraphql, query: string, variables?: Record<string, unknown>): Promise<T> {
  const response = await admin.graphql(query, variables ? { variables } : undefined);
  const body = (await response.json()) as { data?: T; errors?: unknown };
  if (body.errors) throw new Error(`GraphQL error: ${JSON.stringify(body.errors)}`);
  return body.data as T;
}

/** Throws when a mutation answered with userErrors. */
export function assertNoUserErrors(errors: { message: string }[] | null | undefined, what: string) {
  if (errors?.length) throw new Error(`${what}: ${errors.map((e) => e.message).join("; ")}`);
}

/**
 * Creates the Shop row on first sight, or revives it after a reinstall.
 * Safe under concurrency: two parallel loaders may both try to create it.
 */
export async function ensureShop(domain: string) {
  let existing = await prisma.shop.findUnique({ where: { domain } });
  if (!existing) {
    try {
      return await prisma.shop.create({ data: { domain } });
    } catch (error) {
      if ((error as { code?: string }).code !== "P2002") throw error;
      existing = await prisma.shop.findUniqueOrThrow({ where: { domain } });
    }
  }
  if (existing.uninstalledAt) {
    return prisma.shop.update({ where: { id: existing.id }, data: { uninstalledAt: null, installedAt: new Date() } });
  }
  return existing;
}

/** Copies the store's profile (name, primary domain, …) onto the Shop row. */
export async function syncShopProfile(admin: AdminGraphql, domain: string) {
  try {
    const data = await gql<{
      shop: {
        name: string;
        contactEmail: string | null;
        currencyCode: string;
        ianaTimezone: string;
        primaryDomain: { url: string };
        plan: { partnerDevelopment: boolean };
      };
    }>(
      admin,
      `#graphql
        query PagePeakShopProfile {
          shop {
            name
            contactEmail
            currencyCode
            ianaTimezone
            primaryDomain { url }
            plan { partnerDevelopment }
          }
        }`,
    );
    await prisma.shop.update({
      where: { domain },
      data: {
        name: data.shop.name,
        email: data.shop.contactEmail,
        currencyCode: data.shop.currencyCode,
        timezone: data.shop.ianaTimezone,
        primaryUrl: data.shop.primaryDomain.url.replace(/\/$/, ""),
        devStore: Boolean(data.shop.plan?.partnerDevelopment),
      },
    });
  } catch (error) {
    // Cosmetic: never block the admin on it.
    console.error(`Shop profile sync failed for ${domain}`, error);
  }
}

export async function markUninstalled(domain: string) {
  await prisma.session.deleteMany({ where: { shop: domain } });
  await prisma.shop.updateMany({ where: { domain }, data: { uninstalledAt: new Date() } });
  // Queued work can't run without a token.
  await prisma.job.updateMany({
    where: { shop: { domain }, status: { in: ["QUEUED", "RUNNING"] } },
    data: { status: "CANCELLED", finishedAt: new Date() },
  });
}

/** The storefront base URL: the primary domain once known, else myshopify.com. */
export function storefrontUrl(shop: { domain: string; primaryUrl: string | null }) {
  return shop.primaryUrl || `https://${shop.domain}`;
}
