import type { ActionFunctionArgs } from "react-router";
import prisma from "../db.server";
import { authenticate } from "../shopify.server";
import { handleNotFound } from "../lib/redirects.server";

/**
 * POST /apps/pagepeak/404 (app proxy): the storefront embed reports a page that
 * rendered the 404 template. Answers { redirect } when the visitor should go
 * somewhere else. Always 200 with JSON; the storefront ignores failures.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.public.appProxy(request);
  const shop = session ? await prisma.shop.findUnique({ where: { domain: session.shop } }) : null;
  if (!shop || shop.uninstalledAt) return Response.json({});
  const body = (await request.json().catch(() => ({}))) as { path?: unknown; referrer?: unknown };
  try {
    const redirect = await handleNotFound(admin, shop, body);
    return Response.json(redirect ? { redirect } : {});
  } catch (error) {
    console.error(`404 report failed for ${shop.domain}`, error);
    return Response.json({});
  }
};

export const loader = () => new Response("Method not allowed", { status: 405 });
