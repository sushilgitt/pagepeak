import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import prisma from "../db.server";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { adminContext, jsonBody, saveSettings } from "../lib/context.server";
import { googleConfigured } from "../lib/google.server";
import { AI_UNAVAILABLE } from "../lib/messages";
import { aiConfigured } from "../lib/ai.server";
import { appHandle } from "../lib/billing.server";
import { METER_LABEL, PLANS, type Meter } from "../lib/plans";
import { usageFor } from "../lib/usage.server";
import { AUDIT_JOB, latestAudits } from "../lib/audit/audit.server";
import { topIssues } from "../lib/audit/rules";
import { activeJob, jobView } from "../lib/jobs.server";
import { blockLink, embedLink, embedStatus } from "../lib/publish.server";
import { JobProgress, Meter as MeterBar, ScoreRing } from "../components/JobProgress";
import { PlanButton } from "../components/PlanButton";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, shop, settings } = await adminContext(request);
  const [usage, handle, audits, job, embed, speedTests, google] = await Promise.all([
    usageFor(shop),
    appHandle(admin),
    latestAudits(shop.id),
    activeJob(shop.id, AUDIT_JOB),
    embedStatus(admin),
    prisma.speedTest.count({ where: { shopId: shop.id } }),
    prisma.googleConnection.findUnique({ where: { shopId: shop.id }, select: { refreshToken: true } }),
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
    embedTheme: embed.theme,
    embedUrl: embedLink(shop.domain),
    faqBlockUrl: blockLink(shop.domain, "faq"),
    speedTested: speedTests > 0,
    googleAvailable: googleConfigured(),
    googleConnected: Boolean(google?.refreshToken),
    onboardingDismissed: settings.dismissed.includes("onboarding"),
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, settings } = await adminContext(request);
  const body = await jsonBody<{ intent?: string }>(request);
  if (body.intent === "dismiss-onboarding" || body.intent === "show-onboarding") {
    const rest = settings.dismissed.filter((d) => d !== "onboarding");
    await saveSettings(shop, { dismissed: body.intent === "dismiss-onboarding" ? [...rest, "onboarding"] : rest });
    return { ok: true };
  }
  return { ok: false };
};

export default function Dashboard() {
  const d = useLoaderData<typeof loader>();
  return (
    <s-page heading="Dashboard">
      {!d.aiReady ? (
        <s-banner tone="warning">{AI_UNAVAILABLE}</s-banner>
      ) : null}

      <JobProgress job={d.job} label="Audit" />
      <Onboarding d={d} />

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

      <s-section heading={`Usage · ${d.planName} plan`}>
        <s-stack gap="small-300">
          {d.meters.map((m) => (
            <MeterBar key={m.meter} label={m.label} used={m.used} limit={m.limit} />
          ))}
          <s-text color="subdued">Resets {new Date(d.resetsAt).toLocaleDateString()}</s-text>
          {d.onboardingDismissed ? (
            <s-box>
              <ShowGuide />
            </s-box>
          ) : null}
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

type Data = ReturnType<typeof useLoaderData<typeof loader>>;

type StepDef = { id: string; done: boolean; title: string; body: string; action?: { label: string; href: string; external?: boolean }; optional?: boolean };

/**
 * First-run guide. Each step says what to do and why, with a link that goes
 * straight there (the theme editor deep links switch on the embed or add the
 * FAQ block for the merchant to save). Dismissible; it comes back from the
 * link under the usage card.
 */
function Onboarding({ d }: { d: Data }) {
  const fetcher = useFetcher();
  const dismissing = fetcher.formData?.get("intent") === "dismiss-onboarding";
  const steps: StepDef[] = [
    {
      id: "embed",
      done: d.embedOn === true,
      title: "Switch on PagePeak in your theme",
      body: `PagePeak adds structured data, noindex rules, faster page loads and 404 tracking through an app embed, without editing theme code. The button opens the theme editor${d.embedTheme ? ` for "${d.embedTheme}"` : ""} with PagePeak SEO switched on under App embeds: check it, then click Save.`,
      action: { label: "Open theme editor", href: d.embedUrl, external: true },
    },
    {
      id: "audit",
      done: d.score !== null,
      title: "Run your first SEO audit",
      body: "PagePeak checks every page and internal link the way search engines and AI assistants see them, and lists what to fix first.",
      action: { label: "Run audit", href: "/app/audit" },
    },
    ...(d.devStore
      ? [
          {
            id: "password",
            done: d.hasPassword,
            title: "Add your storefront password",
            body: "Your store is password protected, so PagePeak needs the storefront password to read your pages.",
            action: { label: "Open settings", href: "/app/settings" },
          },
        ]
      : []),
    {
      id: "speed",
      done: d.speedTested,
      title: "Measure your speed",
      body: "Test your home, product and collection pages with Google PageSpeed to get a baseline you can compare against later.",
      action: { label: "Test speed", href: "/app/speed" },
    },
    ...(d.googleAvailable
      ? [
          {
            id: "google",
            done: d.googleConnected,
            title: "Connect Google Search Console",
            body: "See which searches bring shoppers to your store and track your Google positions over time.",
            action: { label: "Connect", href: "/app/rankings" },
          },
        ]
      : []),
    {
      id: "faq",
      done: false,
      optional: true,
      title: "Show FAQs on product pages (optional)",
      body: "Write FAQs on the FAQs page, then add the FAQ (PagePeak) block to your product template: the button opens the theme editor with the block added to the main product section. Move it where you like and click Save.",
      action: { label: "Add FAQ block", href: d.faqBlockUrl, external: true },
    },
  ];
  const required = steps.filter((s) => !s.optional);
  const done = required.filter((s) => s.done).length;
  if (d.onboardingDismissed || dismissing) return null;
  const next = steps.find((s) => !s.done);

  return (
    <s-section heading="Get started with PagePeak">
      <s-stack gap="base">
        <s-stack direction="inline" gap="small-200" alignItems="center">
          <s-badge tone={done === required.length ? "success" : "info"}>{`${done} of ${required.length} done`}</s-badge>
          {done === required.length ? <s-text>You're all set. New features show up in the menu as they arrive.</s-text> : null}
        </s-stack>
        {steps.map((step) => (
          <s-box key={step.id} padding="base" border="base" borderRadius="base" background={step === next ? "subdued" : undefined}>
            <s-stack gap="small-200">
              <s-stack direction="inline" gap="small-200" alignItems="center">
                {step.optional ? <s-badge>Optional</s-badge> : <s-badge tone={step.done ? "success" : "warning"}>{step.done ? "Done" : "To do"}</s-badge>}
                <s-text type="strong">{step.title}</s-text>
              </s-stack>
              {!step.done ? <s-paragraph>{step.body}</s-paragraph> : null}
              {!step.done && step.action ? (
                <s-box>
                  <s-button variant={step === next ? "primary" : "secondary"} href={step.action.href} target={step.action.external ? "_blank" : undefined}>
                    {step.action.label}
                  </s-button>
                </s-box>
              ) : null}
            </s-stack>
          </s-box>
        ))}
        <s-box>
          <s-button variant="tertiary" onClick={() => fetcher.submit({ intent: "dismiss-onboarding" }, { method: "post", encType: "application/json" })}>
            Hide this guide
          </s-button>
        </s-box>
      </s-stack>
    </s-section>
  );
}

function ShowGuide() {
  const fetcher = useFetcher();
  return (
    <s-button variant="tertiary" onClick={() => fetcher.submit({ intent: "show-onboarding" }, { method: "post", encType: "application/json" })}>
      Show the setup guide
    </s-button>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
