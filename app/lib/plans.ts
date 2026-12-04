import type { Plan } from "@prisma/client";

/**
 * What each plan includes per 30-day period. `Infinity` = no limit.
 * The managed-pricing plans in the Partner dashboard must use the handles
 * `pro` and `premium` (annual variants may add a suffix, e.g. `pro-annual`);
 * billing.server.ts maps the active subscription back onto a Plan.
 */
export type Meter = "ai" | "images" | "auditPages";

export const METER_LABEL: Record<Meter, string> = {
  ai: "AI credits",
  images: "Image compressions",
  auditPages: "Audit pages",
};

export interface PlanDef {
  name: string;
  monthly: number;
  annual: number;
  blurb: string;
  limits: Record<Meter, number>;
  features: {
    richSchema: boolean;
    llmsTxt: boolean;
    bulkMeta: boolean;
    autoRedirect: boolean;
    speed: "basic" | "boost" | "max";
    competitors: boolean;
    internalLinks: boolean;
    rankTracking: number;
    /**
     * Which AI model writes for this plan (ai.server.ts modelFor):
     * standard = the fast model for everything; mixed = the advanced model
     * for long content (articles, competitor insights); advanced = the
     * advanced model for everything.
     */
    aiModel: "standard" | "mixed" | "advanced";
  };
}

export const PLANS: Record<Plan, PlanDef> = {
  FREE: {
    name: "Free",
    monthly: 0,
    annual: 0,
    blurb: "Audit your store and fix the basics.",
    limits: { ai: 30, images: 50, auditPages: 25 },
    features: {
      richSchema: false,
      llmsTxt: false,
      bulkMeta: false,
      autoRedirect: false,
      speed: "basic",
      competitors: false,
      internalLinks: false,
      rankTracking: 0,
      aiModel: "standard",
    },
  },
  PRO: {
    name: "Pro",
    monthly: 24.99,
    annual: 239.9,
    blurb: "Everything a growing store needs to rank.",
    limits: { ai: 250, images: 2500, auditPages: 1000 },
    features: {
      richSchema: true,
      llmsTxt: true,
      bulkMeta: true,
      autoRedirect: true,
      speed: "boost",
      competitors: false,
      internalLinks: false,
      rankTracking: 25,
      aiModel: "mixed",
    },
  },
  PREMIUM: {
    name: "Premium",
    monthly: 49.99,
    annual: 479.9,
    blurb: "Unlimited audits, competitor insights and AI at scale.",
    limits: { ai: 750, images: 7500, auditPages: Infinity },
    features: {
      richSchema: true,
      llmsTxt: true,
      bulkMeta: true,
      autoRedirect: true,
      speed: "max",
      competitors: true,
      internalLinks: true,
      rankTracking: 100,
      aiModel: "advanced",
    },
  },
};

export const PLAN_ORDER: Plan[] = ["FREE", "PRO", "PREMIUM"];

export type Feature = keyof PlanDef["features"];

export function hasFeature(plan: Plan, feature: Feature): boolean {
  return Boolean(PLANS[plan].features[feature]);
}

/** The cheapest plan with a feature, for "Upgrade to …" prompts. */
export function planWith(feature: Feature): Plan {
  return PLAN_ORDER.find((p) => hasFeature(p, feature)) ?? "PREMIUM";
}

/** AI credits per action. */
export const AI_COST = {
  meta: 1,
  alt: 1,
  faq: 2,
  rewrite: 3,
  outline: 2,
  article: 10,
  /** One shopper question answered with live web search. */
  visibility: 2,
  /** Five prompt or keyword ideas. */
  ideas: 1,
  /** AI insights on one competitor. */
  competitor: 2,
  /** Per started batch of TRANSLATE_BATCH strings. */
  translate: 1,
} as const;

/** Strings translated per AI call (and per credit). */
export const TRANSLATE_BATCH = 10;
