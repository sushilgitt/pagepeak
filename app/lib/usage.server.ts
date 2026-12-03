import type { Shop } from "@prisma/client";
import prisma from "../db.server";
import { METER_LABEL, PLANS, type Meter } from "./plans";

export const PERIOD_MS = 30 * 24 * 60 * 60 * 1000;

/** A plan limit was hit; the message is written for the merchant. */
export class LimitError extends Error {}

/** The start of the current period, given the stored one and the time now. */
export function periodStartAt(stored: Date, now: number): Date {
  const elapsed = now - stored.getTime();
  if (elapsed < PERIOD_MS) return stored;
  return new Date(stored.getTime() + Math.floor(elapsed / PERIOD_MS) * PERIOD_MS);
}

async function currentPeriod(shop: Shop): Promise<Date> {
  const start = periodStartAt(shop.periodStart, Date.now());
  if (start !== shop.periodStart) {
    await prisma.shop.update({ where: { id: shop.id }, data: { periodStart: start } });
  }
  return start;
}

export async function usageFor(shop: Shop) {
  const since = await currentPeriod(shop);
  const rows = await prisma.usage.groupBy({
    by: ["meter"],
    where: { shopId: shop.id, createdAt: { gte: since } },
    _sum: { amount: true },
  });
  const used: Record<Meter, number> = { ai: 0, images: 0, auditPages: 0 };
  for (const row of rows) if (row.meter in used) used[row.meter as Meter] = row._sum.amount ?? 0;
  const limits = PLANS[shop.plan].limits;
  return {
    since,
    resetsAt: new Date(since.getTime() + PERIOD_MS),
    used,
    limits,
    left: (meter: Meter) => Math.max(0, limits[meter] - used[meter]),
  };
}
export type UsageView = Awaited<ReturnType<typeof usageFor>>;

/**
 * Takes `amount` from a meter, or throws LimitError when the allowance is
 * spent and overage is off. Charge before the work and refund() if it fails,
 * so two parallel requests can't both spend the last credit.
 */
export async function spend(shop: Shop, meter: Meter, amount: number, reason?: string) {
  if (amount <= 0) return;
  const usage = await usageFor(shop);
  const left = usage.left(meter);
  if (left < amount && !shop.overage) throw new LimitError(limitMessage(meter, left, amount));
  await prisma.usage.create({ data: { shopId: shop.id, meter, amount, reason } });
}

export async function refund(shop: Shop, meter: Meter, amount: number, reason = "refund") {
  if (amount <= 0) return;
  await prisma.usage.create({ data: { shopId: shop.id, meter, amount: -amount, reason } });
}

export function limitMessage(meter: Meter, left: number, wanted: number) {
  const what = METER_LABEL[meter].toLowerCase();
  return left > 0
    ? `This needs ${wanted} ${what} and ${left} are left this period. Upgrade your plan or pick fewer items.`
    : `You've used all your ${what} for this period. Upgrade your plan to continue.`;
}
