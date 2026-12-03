/**
 * PageSpeed Insights (v5) responses reduced to what PagePeak stores, plus
 * Google's Core Web Vitals thresholds for rating each number.
 */

export type Strategy = "mobile" | "desktop";
export type SpeedPage = "home" | "product" | "collection";
export const SPEED_PAGES: SpeedPage[] = ["home", "product", "collection"];
export const STRATEGIES: Strategy[] = ["mobile", "desktop"];

/** Real-visitor numbers from the Chrome UX Report (75th percentile). */
export type FieldData = {
  lcpMs: number | null;
  inpMs: number | null;
  cls: number | null;
  /** FAST | AVERAGE | SLOW */
  category: string | null;
  /** Too little traffic for this URL, so the numbers are for the whole site. */
  origin: boolean;
};

export type PsiResult = {
  finalUrl: string | null;
  score: number | null;
  lcpMs: number | null;
  cls: number | null;
  tbtMs: number | null;
  fcpMs: number | null;
  siMs: number | null;
  field: FieldData | null;
};

const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);
const ms = (value: unknown) => {
  const n = num(value);
  return n === null ? null : Math.round(n);
};

export function parsePsi(body: unknown): PsiResult {
  const root = (body ?? {}) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const lighthouse = root.lighthouseResult ?? {};
  const audit = (id: string) => lighthouse.audits?.[id]?.numericValue;
  const score = num(lighthouse.categories?.performance?.score);
  const cls = num(audit("cumulative-layout-shift"));

  const experience = root.loadingExperience ?? {};
  const metric = (id: string) => num(experience.metrics?.[id]?.percentile);
  const lcpField = metric("LARGEST_CONTENTFUL_PAINT_MS");
  const inpField = metric("INTERACTION_TO_NEXT_PAINT");
  // CrUX gives CLS multiplied by 100.
  const clsField = metric("CUMULATIVE_LAYOUT_SHIFT_SCORE");

  return {
    finalUrl: lighthouse.finalDisplayedUrl ?? lighthouse.finalUrl ?? null,
    score: score === null ? null : Math.round(score * 100),
    lcpMs: ms(audit("largest-contentful-paint")),
    cls: cls === null ? null : Math.round(cls * 1000) / 1000,
    tbtMs: ms(audit("total-blocking-time")),
    fcpMs: ms(audit("first-contentful-paint")),
    siMs: ms(audit("speed-index")),
    field:
      lcpField === null && inpField === null && clsField === null
        ? null
        : {
            lcpMs: ms(lcpField),
            inpMs: ms(inpField),
            cls: clsField === null ? null : clsField / 100,
            category: typeof experience.overall_category === "string" ? experience.overall_category : null,
            origin: Boolean(experience.origin_fallback),
          },
  };
}

/** [good up to, needs improvement up to]; the score is the one where higher is better. */
export const THRESHOLDS = {
  score: [90, 50],
  lcpMs: [2500, 4000],
  inpMs: [200, 500],
  cls: [0.1, 0.25],
  tbtMs: [200, 600],
  fcpMs: [1800, 3000],
  siMs: [3400, 5800],
} as const;

export type Rating = "good" | "average" | "poor";

export function rate(metric: keyof typeof THRESHOLDS, value: number | null | undefined): Rating | null {
  if (value == null) return null;
  const [good, poor] = THRESHOLDS[metric];
  if (metric === "score") return value >= good ? "good" : value >= poor ? "average" : "poor";
  return value <= good ? "good" : value <= poor ? "average" : "poor";
}

/** Locked stores send every page to /password, so Google measures that instead. */
export function isPasswordRedirect(finalUrl: string | null): boolean {
  if (!finalUrl) return false;
  try {
    return new URL(finalUrl).pathname.replace(/\/$/, "") === "/password";
  } catch {
    return false;
  }
}

export function formatMs(value: number | null | undefined): string {
  if (value == null) return "–";
  return value < 1000 ? `${value} ms` : `${(value / 1000).toFixed(1)} s`;
}
