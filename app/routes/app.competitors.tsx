import { useEffect, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import prisma from "../db.server";
import { COMPETITORS_MAX, COMPETITOR_JOB, type Analysis, type SiteFacts } from "../lib/competitors.server";
import { adminContext, jsonBody } from "../lib/context.server";
import { activeJob, enqueue, jobView } from "../lib/jobs.server";
import { AI_COST, hasFeature } from "../lib/plans";
import { normalizeDomain } from "../lib/safe-fetch.server";
import { storeHosts } from "../lib/visibility.server";
import { TextField } from "../components/fields";
import { JobProgress } from "../components/JobProgress";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop } = await adminContext(request);
  const [competitors, job] = await Promise.all([prisma.competitor.findMany({ where: { shopId: shop.id }, orderBy: { createdAt: "asc" } }), activeJob(shop.id, COMPETITOR_JOB)]);
  return {
    allowed: hasFeature(shop.plan, "competitors"),
    max: COMPETITORS_MAX,
    cost: AI_COST.competitor,
    job: jobView(job),
    competitors: competitors.map((c) => ({
      id: c.id,
      domain: c.domain,
      error: c.error,
      analyzedAt: c.analyzedAt?.toISOString() ?? null,
      analysis: (c.analysis ?? null) as Analysis | null,
    })),
  };
};

type Body = { intent: "add"; domain: string } | { intent: "remove"; id: string } | { intent: "analyze"; id?: string };

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop } = await adminContext(request);
  if (!hasFeature(shop.plan, "competitors")) return { ok: false as const, message: "Competitor analysis is part of the Premium plan." };
  const body = await jsonBody<Body>(request);
  if (body.intent === "add") {
    const domain = normalizeDomain(String(body.domain ?? ""));
    if (!domain) return { ok: false as const, message: "Enter a website address, like competitor.com." };
    if (storeHosts(shop).some((h) => h === domain || domain.endsWith(`.${h}`))) return { ok: false as const, message: "That's your own store." };
    if ((await prisma.competitor.count({ where: { shopId: shop.id } })) >= COMPETITORS_MAX) return { ok: false as const, message: `You can compare up to ${COMPETITORS_MAX} competitors.` };
    const competitor = await prisma.competitor.upsert({ where: { shopId_domain: { shopId: shop.id, domain } }, create: { shopId: shop.id, domain }, update: {} });
    if (await activeJob(shop.id, COMPETITOR_JOB)) return { ok: true as const, message: "Added. Analyze it when the current run finishes." };
    return { ok: true as const, job: jobView(await enqueue(shop.id, COMPETITOR_JOB, { competitorId: competitor.id })) };
  }
  if (body.intent === "remove") {
    await prisma.competitor.deleteMany({ where: { id: String(body.id), shopId: shop.id } });
    return { ok: true as const, message: "Competitor removed" };
  }
  if (body.intent === "analyze") {
    if (await activeJob(shop.id, COMPETITOR_JOB)) return { ok: false as const, message: "An analysis is already running." };
    const id = body.id ? (await prisma.competitor.findFirst({ where: { id: String(body.id), shopId: shop.id } }))?.id : undefined;
    return { ok: true as const, job: jobView(await enqueue(shop.id, COMPETITOR_JOB, id ? { competitorId: id } : {})) };
  }
  return { ok: false as const, message: "Unknown action" };
};

const yes = (v: boolean) => (v ? "Yes" : "No");
const ROWS: { label: string; value: (f: SiteFacts) => string; better?: (you: SiteFacts, them: SiteFacts) => boolean | null }[] = [
  { label: "Home page title", value: (f) => f.title ?? "Missing" },
  { label: "Meta description", value: (f) => f.description ?? "Missing" },
  { label: "Main heading (H1)", value: (f) => f.h1 ?? "Missing" },
  { label: "Words on the home page", value: (f) => String(f.words) },
  { label: "Structured data", value: (f) => f.schemaTypes.join(", ") || "None", better: (a, b) => cmp(a.schemaTypes.length, b.schemaTypes.length) },
  { label: "llms.txt for AI", value: (f) => yes(f.llmsTxt), better: (a, b) => cmp(+a.llmsTxt, +b.llmsTxt) },
  { label: "Sitemap", value: (f) => yes(f.sitemap), better: (a, b) => cmp(+a.sitemap, +b.sitemap) },
  { label: "Social sharing tags", value: (f) => yes(f.openGraph), better: (a, b) => cmp(+a.openGraph, +b.openGraph) },
  { label: "Images without alt text", value: (f) => `${f.imagesWithoutAlt} of ${f.images}`, better: (a, b) => cmp(b.imagesWithoutAlt, a.imagesWithoutAlt) },
  { label: "Page size (HTML)", value: (f) => `${f.kb} KB`, better: (a, b) => cmp(b.kb, a.kb, 0.2) },
  { label: "Response time", value: (f) => `${(f.ms / 1000).toFixed(1)} s`, better: (a, b) => cmp(b.ms, a.ms, 0.25) },
];

/** true = you're ahead, false = behind, null = about even. `slack` is a relative margin. */
function cmp(you: number, them: number, slack = 0) {
  const margin = Math.max(Math.abs(you), Math.abs(them)) * slack;
  if (Math.abs(you - them) <= margin) return null;
  return you > them;
}

export default function Competitors() {
  const d = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const job = (fetcher.data && "job" in fetcher.data ? fetcher.data.job : null) ?? d.job;
  const running = Boolean(job && ["QUEUED", "RUNNING"].includes(job.status));
  const [domain, setDomain] = useState("");
  const submit = (body: Body) => fetcher.submit(body, { method: "post", encType: "application/json" });

  useEffect(() => {
    const data = fetcher.data;
    if (data?.ok && "message" in data && data.message) shopify.toast.show(data.message);
    if (data?.ok) setDomain("");
  }, [fetcher.data]);

  if (!d.allowed) {
    return (
      <s-page heading="Competitors">
        <s-section>
          <s-stack gap="base">
            <s-paragraph>
              See how competitors present themselves to search engines and AI assistants (titles, structured data, llms.txt, speed)
              side by side with your store, with AI advice on what to do next.
            </s-paragraph>
            <s-banner tone="info">
              Competitor analysis is part of the Premium plan. <s-link href="/app/plans">See plans</s-link>
            </s-banner>
          </s-stack>
        </s-section>
      </s-page>
    );
  }

  return (
    <s-page heading="Competitors">
      {fetcher.data && !fetcher.data.ok ? <s-banner tone="critical">{fetcher.data.message}</s-banner> : null}
      <JobProgress job={job} label="Competitor analysis" />

      <s-section heading={`Competitors (${d.competitors.length} of ${d.max})`}>
        <s-stack gap="base">
          <s-paragraph>
            PagePeak reads each competitor's home page the way a search engine does, compares it with yours, and gives AI advice
            ({d.cost} AI credits per competitor).
          </s-paragraph>
          <s-stack direction="inline" gap="small-200" alignItems="end">
            <TextField label="Competitor website" value={domain} onChange={setDomain} placeholder="competitor.com" />
            <s-button disabled={!domain.trim() || d.competitors.length >= d.max || undefined} onClick={() => submit({ intent: "add", domain })}>
              Add and analyze
            </s-button>
          </s-stack>
          {d.competitors.length > 1 ? (
            <s-box>
              <s-button disabled={running || undefined} onClick={() => submit({ intent: "analyze" })}>
                Analyze all again
              </s-button>
            </s-box>
          ) : null}
        </s-stack>
      </s-section>

      {d.competitors.map((c) => (
        <s-section key={c.id} heading={c.domain}>
          <s-stack gap="base">
            {c.error ? <s-banner tone="warning">{c.error}</s-banner> : null}
            {c.analysis?.note && !c.error ? <s-text color="subdued">{c.analysis.note}</s-text> : null}
            {c.analysis?.insights ? (
              <s-stack gap="small-200">
                <Insight heading="They do better" items={c.analysis.insights.theyDoBetter} />
                <Insight heading="You do better" items={c.analysis.insights.youDoBetter} />
                <Insight heading="What to do next" items={c.analysis.insights.actions} />
              </s-stack>
            ) : null}
            {c.analysis?.facts.reachable ? (
              <s-table>
                <s-table-header-row>
                  <s-table-header listSlot="primary">Check</s-table-header>
                  <s-table-header>Your store</s-table-header>
                  <s-table-header>{c.domain}</s-table-header>
                </s-table-header-row>
                <s-table-body>
                  {ROWS.map((row) => {
                    const ahead = row.better?.(c.analysis!.self, c.analysis!.facts) ?? null;
                    return (
                      <s-table-row key={row.label}>
                        <s-table-cell>{row.label}</s-table-cell>
                        <s-table-cell>
                          <s-stack direction="inline" gap="small-100" alignItems="center">
                            <s-text>{row.value(c.analysis!.self)}</s-text>
                            {ahead === true ? <s-badge tone="success">Ahead</s-badge> : ahead === false ? <s-badge tone="warning">Behind</s-badge> : null}
                          </s-stack>
                        </s-table-cell>
                        <s-table-cell>{row.value(c.analysis!.facts)}</s-table-cell>
                      </s-table-row>
                    );
                  })}
                </s-table-body>
              </s-table>
            ) : !c.analyzedAt ? (
              <s-text color="subdued">Not analyzed yet.</s-text>
            ) : null}
            <s-stack direction="inline" gap="small-200" alignItems="center">
              <s-button variant="tertiary" disabled={running || undefined} onClick={() => submit({ intent: "analyze", id: c.id })}>
                Analyze again
              </s-button>
              <s-button variant="tertiary" tone="critical" onClick={() => submit({ intent: "remove", id: c.id })}>
                Remove
              </s-button>
              {c.analyzedAt ? <s-text color="subdued">Analyzed {new Date(c.analyzedAt).toLocaleString()}</s-text> : null}
            </s-stack>
          </s-stack>
        </s-section>
      ))}
    </s-page>
  );
}

function Insight({ heading, items }: { heading: string; items: string[] }) {
  if (!items.length) return null;
  return (
    <s-stack gap="small-100">
      <s-text type="strong">{heading}</s-text>
      <s-unordered-list>
        {items.map((item) => (
          <s-list-item key={item}>{item}</s-list-item>
        ))}
      </s-unordered-list>
    </s-stack>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
