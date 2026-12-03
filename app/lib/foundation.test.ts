import { describe, expect, it, vi } from "vitest";

// billing/usage import the Prisma client at module load; these tests only
// exercise their pure functions.
vi.mock("../db.server", () => ({ default: {} }));

const { DEFAULT_SETTINGS, patchSettings, readSettings } = await import("./settings");
const { PERIOD_MS, periodStartAt, limitMessage } = await import("./usage.server");
const { planFor, planFromSubscriptions } = await import("./billing.server");
const { hasFeature, planWith } = await import("./plans");
const { parseJson, AiError } = await import("./ai.server");

describe("settings", () => {
  it("fills defaults for an empty or broken row", () => {
    expect(readSettings({})).toEqual(DEFAULT_SETTINGS);
    expect(readSettings(null)).toEqual(DEFAULT_SETTINGS);
    expect(readSettings("garbage")).toEqual(DEFAULT_SETTINGS);
  });

  it("keeps stored values, drops unknown keys and wrong types", () => {
    const s = readSettings({ aiTone: "bold", autoMeta: "yes", junk: 1, templates: { productTitle: "{{title}}" } });
    expect(s.aiTone).toBe("bold");
    expect(s.autoMeta).toBe(false);
    expect("junk" in s).toBe(false);
    expect(s.templates.productTitle).toBe("{{title}}");
    expect(s.templates.pageTitle).toBe(DEFAULT_SETTINGS.templates.pageTitle);
  });

  it("allows a nullable field to be set and cleared", () => {
    const set = patchSettings({}, { storefrontPassword: "secret" });
    expect(set.storefrontPassword).toBe("secret");
    expect(patchSettings(set, { storefrontPassword: null }).storefrontPassword).toBeNull();
  });

  it("patches deeply without losing siblings", () => {
    const s = patchSettings({ templates: { productTitle: "A" } }, { templates: { pageTitle: "B" } });
    expect(s.templates.productTitle).toBe("A");
    expect(s.templates.pageTitle).toBe("B");
  });
});

describe("usage periods", () => {
  const start = new Date("2026-01-01T00:00:00Z");
  it("keeps the period until 30 days pass", () => {
    expect(periodStartAt(start, start.getTime() + PERIOD_MS - 1)).toBe(start);
  });
  it("rolls forward by whole periods", () => {
    const next = periodStartAt(start, start.getTime() + 2 * PERIOD_MS + 5);
    expect(next.getTime()).toBe(start.getTime() + 2 * PERIOD_MS);
  });
  it("explains a limit", () => {
    expect(limitMessage("ai", 0, 3)).toMatch(/used all your ai credits/);
    expect(limitMessage("ai", 2, 3)).toMatch(/needs 3 ai credits and 2 are left/);
  });
});

describe("billing", () => {
  it("maps handles and names onto plans", () => {
    expect(planFor("pro")).toBe("PRO");
    expect(planFor("Premium-Annual")).toBe("PREMIUM");
    expect(planFor("enterprise")).toBeNull();
    expect(planFor(undefined)).toBeNull();
  });

  it("picks the best active subscription", () => {
    expect(planFromSubscriptions([])).toBe("FREE");
    expect(
      planFromSubscriptions([
        { name: "Pro", status: "ACTIVE" },
        { name: "x", status: "ACTIVE", lineItems: [{ plan: { pricingDetails: { planHandle: "premium" } } }] },
        { name: "Premium", status: "CANCELLED" },
      ]),
    ).toBe("PREMIUM");
    expect(planFromSubscriptions([{ name: "Premium", status: "FROZEN" }])).toBe("FREE");
  });
});

describe("plans", () => {
  it("gates features", () => {
    expect(hasFeature("FREE", "richSchema")).toBe(false);
    expect(hasFeature("PRO", "richSchema")).toBe(true);
    expect(planWith("competitors")).toBe("PREMIUM");
    expect(planWith("llmsTxt")).toBe("PRO");
  });
});

describe("parseJson", () => {
  it("reads plain and fenced JSON", () => {
    expect(parseJson('{"a":1}')).toEqual({ a: 1 });
    expect(parseJson('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(parseJson('Here you go: {"a":1} done')).toEqual({ a: 1 });
  });
  it("throws a merchant-readable error", () => {
    expect(() => parseJson("nope")).toThrow(AiError);
  });
});
