import { useEffect, useRef } from "react";
import { useFetcher, useRevalidator } from "react-router";
import type { JobView } from "../lib/jobs.server";

/**
 * A background job's progress. Polls /app/jobs/:id until the job ends, then
 * revalidates the page so its results show without a reload.
 */
export function JobProgress({ job, label }: { job: JobView | null; label: string }) {
  const fetcher = useFetcher<{ job: JobView | null }>();
  const revalidator = useRevalidator();
  const current = fetcher.data?.job ?? job;
  const running = Boolean(current && (current.status === "QUEUED" || current.status === "RUNNING"));
  const settled = useRef<string | null>(null);

  useEffect(() => {
    if (!running || !current) return;
    const timer = setInterval(() => {
      if (fetcher.state === "idle") fetcher.load(`/app/jobs/${current.id}`);
    }, 2000);
    return () => clearInterval(timer);
  }, [running, current, fetcher]);

  useEffect(() => {
    // Only a job that finished while this page watched it triggers a reload.
    if (!current || running || !fetcher.data?.job || settled.current === current.id) return;
    settled.current = current.id;
    revalidator.revalidate();
  }, [current, running, fetcher.data, revalidator]);

  if (!current) return null;
  if (current.status === "FAILED") {
    return (
      <s-banner tone="critical" heading={`${label} failed`}>
        {current.error ?? "Something went wrong."}
      </s-banner>
    );
  }
  if (!running) return null;

  const pct = current.total ? Math.min(100, Math.round((current.progress / current.total) * 100)) : 0;
  return (
    <s-banner tone="info" heading={current.status === "QUEUED" ? `${label} is queued…` : `${label} in progress…`}>
      <s-stack gap="small-200">
        <Bar pct={pct} />
        <s-stack direction="inline" gap="base" alignItems="center">
          <s-text color="subdued">{current.total ? `${current.progress} of ${current.total}` : "Starting…"}</s-text>
          <fetcher.Form method="post" action={`/app/jobs/${current.id}`}>
            <s-button variant="tertiary" type="submit">
              Cancel
            </s-button>
          </fetcher.Form>
        </s-stack>
      </s-stack>
    </s-banner>
  );
}

const TONES = { critical: "#c70a24", warning: "#b98900", success: "#047b5d" } as const;

export function Bar({ pct, tone }: { pct: number; tone?: keyof typeof TONES }) {
  return (
    <div
      role="progressbar"
      aria-valuenow={pct}
      aria-valuemin={0}
      aria-valuemax={100}
      style={{ height: 8, borderRadius: 4, background: "#e3e3e3", overflow: "hidden" }}
    >
      <div style={{ width: `${pct}%`, height: "100%", background: tone ? TONES[tone] : "#303030", transition: "width .4s" }} />
    </div>
  );
}

export function ScoreRing({ score, size = 96 }: { score: number | null; size?: number }) {
  const value = score ?? 0;
  const color = score === null ? "#8a8a8a" : value >= 80 ? TONES.success : value >= 50 ? TONES.warning : TONES.critical;
  const r = size / 2 - 8;
  const c = 2 * Math.PI * r;
  const mid = size / 2;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label={`SEO score ${score ?? "not measured"}`}>
      <circle cx={mid} cy={mid} r={r} fill="none" stroke="#e3e3e3" strokeWidth="8" />
      <circle
        cx={mid}
        cy={mid}
        r={r}
        fill="none"
        stroke={color}
        strokeWidth="8"
        strokeDasharray={`${(value / 100) * c} ${c}`}
        strokeLinecap="round"
        transform={`rotate(-90 ${mid} ${mid})`}
      />
      <text x="50%" y="50%" dominantBaseline="central" textAnchor="middle" fontSize={size / 3.6} fontWeight="650" fill={color}>
        {score ?? "–"}
      </text>
    </svg>
  );
}

/** "used / limit" with a bar; Infinity (serialized as null) shows "unlimited". */
export function Meter({ label, used, limit }: { label: string; used: number; limit: number | null }) {
  const unlimited = limit === null || !Number.isFinite(limit);
  const pct = unlimited ? 0 : Math.min(100, Math.round((used / Math.max(1, limit)) * 100));
  return (
    <s-stack gap="small-100">
      <s-text>
        {label}: {used} / {unlimited ? "unlimited" : limit}
      </s-text>
      {unlimited ? null : <Bar pct={pct} tone={pct >= 100 ? "critical" : pct >= 80 ? "warning" : undefined} />}
    </s-stack>
  );
}
