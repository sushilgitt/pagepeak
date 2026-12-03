import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { adminContext } from "../lib/context.server";
import { aiConfigured } from "../lib/ai.server";
import { appHandle } from "../lib/billing.server";
import { METER_LABEL, PLANS, type Meter } from "../lib/plans";
import { usageFor } from "../lib/usage.server";
import { AUDIT_JOB, latestAudits } from "../lib/audit/audit.server";
import { topIssues } from "../lib/audit/rules";
import { activeJob, jobView } from "../lib/jobs.server";
import { embedLink, embedStatus } from "../lib/publish.server";
import { JobProgress, Meter as MeterBar, ScoreRing } from "../components/JobProgress";
import { PlanButton } from "../components/PlanButton";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, shop, settings } = await adminContext(request);
  const [usage, handle, audits, job, embed] = await Promise.all([
    usageFor(shop),
    appHandle(admin),
    latestAudits(shop.id),
    activeJob(shop.id, AUDIT_JOB),
    embedStatus(admin),
  ]);
  const [latest, previous] = audits;
  const summary = (latest?.summary ?? {}) as Record<string, number>;
  const meters = (Object.keys(METER_LABEL) as Meter[]).map((meter) => ({
    meter,
    label: METER_LABEL[meter],
    used: usage.used[meter],
    // Infinity doesn't survive serialization; null means unlimited.
    limit: Number.isFinite(usage.limits[meter]) ? usage.limits[meter] : null,
  }));
  return {
    shopName: shop.name ?? shop.domain,
    score: latest?.score ?? null,
    delta: latest?.score != null && previous?.score != null ? latest.score - previous.score : null,
    auditedPages: latest?.pages ?? 0,
    auditedAt: latest?.finishedAt?.toISOString() ?? null,
    top: topIssues(summary).map(({ rule, count, label, severity }) => ({ rule, count, label, severity })),
    brokenLinks: summary.broken_links ?? 0,
    job: jobView(job),
    plan: shop.plan,
    planName: PLANS[shop.plan].name,
    handle,
    meters,
    resetsAt: usage.resetsAt.toISOString(),
    aiReady: aiConfigured(),
    hasPassword: Boolean(settings.storefrontPassword),
    devStore: shop.devStore,
    embedOn: embed.on,
    embedUrl: embedLink(shop.domain),
  };
};

export default function Dashboard() {
  const d = useLoaderData<typeof loader>();
  return (
    <s-page heading="Dashboard">
      {!d.aiReady ? (
        <s-banner tone="warning" heading="AI isn't configured">
          AI meta tags, alt text and articles need an API key on the server (PAGEPEAK_AI_KEY).
        </s-banner>
      ) : null}

      <JobProgress job={d.job} label="Audit" />

      <s-section heading="SEO score">
        <s-stack direction="inline" gap="large" alignItems="center">
          <ScoreRing score={d.score} />
          <s-stack gap="small-200">
            {d.score === null ? (
              <>
                <s-paragraph>
                  Run an audit to see how search engines and AI assistants see {d.shopName}. It checks every page and
                  internal link.
                </s-paragraph>
                <s-box>
                  <s-button variant="primary" href="/app/audit">
                    Run first audit
                  </s-button>
                </s-box>
              </>
            ) : (
              <>
                <s-heading>
                  {d.score >= 80 ? "Looking good" : d.score >= 50 ? "Room to improve" : "Needs work"}
                  {d.delta ? ` (${d.delta > 0 ? "+" : ""}${d.delta} since last audit)` : ""}
                </s-heading>
                <s-text color="subdued">
                  {d.auditedPages} pages checked on {new Date(d.auditedAt!).toLocaleDateString()}
                  {d.brokenLinks ? ` · ${d.brokenLinks} broken links` : ""}
                </s-text>
                <s-link href="/app/audit">Open audit</s-link>
              </>
            )}
          </s-stack>
        </s-stack>
      </s-section>

      {d.top.length ? (
        <s-section heading="Fix these first">
          <s-stack gap="small-300">
            {d.top.map((item) => (
              <s-stack key={item.rule} direction="inline" gap="base" alignItems="center" justifyContent="space-between">
                <s-stack direction="inline" gap="small-200" alignItems="center">
                  <s-badge tone={item.severity === "error" ? "critical" : item.severity === "warning" ? "warning" : "info"}>
                    {`${item.count} ${item.count === 1 ? "page" : "pages"}`}
                  </s-badge>
                  <s-text>{item.label}</s-text>
                </s-stack>
                <s-link href={`/app/audit?rule=${item.rule}`}>View pages</s-link>
              </s-stack>
            ))}
          </s-stack>
        </s-section>
      ) : null}

      <s-section heading="Get set up">
        <s-stack gap="small-300">
          <Step done={true} label="Install PagePeak" />
          <Step done={d.score !== null} label="Run your first SEO audit" href="/app/audit" />
          <Step done={d.embedOn === true} label="Switch on the PagePeak SEO embed in your theme" href={d.embedUrl} external />
          <Step
            done={!d.devStore || d.hasPassword}
            label="Add your storefront password (password-protected stores only)"
            href="/app/settings"
          />
          <Step done={d.aiReady} label="AI writing available" />
        </s-stack>
      </s-section>

      <s-section heading={`Usage · ${d.planName} plan`}>
        <s-stack gap="small-300">
          {d.meters.map((m) => (
            <MeterBar key={m.meter} label={m.label} used={m.used} limit={m.limit} />
          ))}
          <s-text color="subdued">Resets {new Date(d.resetsAt).toLocaleDateString()}</s-text>
          {d.plan !== "PREMIUM" ? (
            <s-box>
              <PlanButton handle={d.handle}>Upgrade plan</PlanButton>
            </s-box>
          ) : null}
        </s-stack>
      </s-section>
    </s-page>
  );
}

function Step({ done, label, href, external }: { done: boolean; label: string; href?: string; external?: boolean }) {
  return (
    <s-stack direction="inline" gap="small-200" alignItems="center">
      <s-badge tone={done ? "success" : "warning"}>{done ? "Done" : "To do"}</s-badge>
      {href && !done ? (
        <s-link href={href} target={external ? "_blank" : undefined}>
          {label}
        </s-link>
      ) : (
        <s-text>{label}</s-text>
      )}
    </s-stack>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
