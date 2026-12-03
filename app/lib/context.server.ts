import type { Prisma, Shop } from "@prisma/client";
import prisma from "../db.server";
import { authenticate } from "../shopify.server";
import { patchSettings, readSettings } from "./settings";

/** What every admin loader and action starts with. */
export async function adminContext(request: Request) {
  const { admin, session, redirect } = await authenticate.admin(request);
  const shop = await prisma.shop.findUniqueOrThrow({ where: { domain: session.shop } });
  return { admin, session, redirect, shop, settings: readSettings(shop.settings) };
}

/**
 * Saves part of the settings. Later phases hook storefront republishing in
 * here, so every settings form stays a single call.
 */
export async function saveSettings(shop: Shop, patch: unknown): Promise<Shop> {
  const settings = patchSettings(shop.settings, patch);
  return prisma.shop.update({
    where: { id: shop.id },
    data: { settings: settings as unknown as Prisma.InputJsonValue },
  });
}

/** Body of fetcher.submit(…, { encType: "application/json" }); {} when unreadable. */
export async function jsonBody<T = Record<string, unknown>>(request: Request): Promise<T> {
  try {
    return (await request.json()) as T;
  } catch {
    return {} as T;
  }
}
