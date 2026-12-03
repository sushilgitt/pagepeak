import { useEffect, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import prisma from "../db.server";
import { adminContext, jsonBody, saveSettings } from "../lib/context.server";
import { activeJob, enqueue, jobView } from "../lib/jobs.server";
import { PLANS } from "../lib/plans";
import { SPEED_PAGES, formatMs, rate, type FieldData, type Rating, type SpeedPage } from "../lib/psi";
import { embedLink, embedStatus } from "../lib/publish.server";
import { SPEED_JOB, speedReport } from "../lib/speed.server";
import { Checkbox } from "../components/fields";
import { JobProgress } from "../components/JobProgress";

const PAGE_LABEL: Record<SpeedPage, string> = { home: "Home page", product: "Product page", collection: "Collection page" };
const LEVEL_LABEL = { basic: "Basic: loads the next page when a link is pressed", boost: "Boost: loads it while the mouse hovers a link", max: "Max: the browser prerenders likely next pages" };

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, shop, settings } = await adminContext(request);
  const [rows, job, embed] = await Promise.all([speedReport(shop.id), activeJob(shop.id, SPEED_JOB), embedStatus(admin)]);
  const view = (t: (typeof rows)[number]["before"]) => ({
    score: t.score,
    lcpMs: t.lcpMs,
    cls: t.cls,
    tbtMs: t.tbtMs,
    field: (t.field ?? null) as FieldData | null,
    at: t.createdAt.toISOString(),
    url: t.url,
  });
  return {
    job: jobView(job),
    speed: settings.speed,
    level: PLANS[shop.plan].features.speed,
    embedOn: embed.on,
    embedUrl: embedLink(shop.domain),
    rows: rows.map((r) => ({ page: r.page, strategy: r.strategy, runs: r.runs, before: view(r.before), after: r.after ? view(r.after) : null })),
  };
};

type Body = { intent: "test"; page: SpeedPage } | { intent: "settings"; prefetch: boolean; preconnect: boolean } | { intent: "clear" };

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop } = await adminContext(request);
  const body = await jsonBody<Body>(request);
  if (body.intent === "settings") {
    await saveSettings(shop, { speed: { prefetch: Boolean(body.prefetch), preconnect: Boolean(body.preconnect) } });
    return { ok: true as const, message: "Speed settings saved" };
  }
  if (body.intent === "clear") {
    await prisma.speedTest.deleteMany({ where: { shopId: shop.id } });
    return { ok: true as const, message: "History cleared: the next test is the new baseline" };
  }
  if (body.intent === "test") {
    if (!SPEED_PAGES.includes(body.page)) return { ok: false as const, message: "Unknown page." };
    if (await activeJob(shop.id, SPEED_JOB)) return { ok: false as const, message: "A speed test is already running." };
    return { ok: true as const, job: jobView(await enqueue(shop.id, SPEED_JOB, { page: body.page })) };
  }
  return { ok: false as const, message: "Unknown action" };
};

const TONE: Record<Rating, "success" | "warning" | "critical"> = { good: "success", average: "warning", poor: "critical" };

function Metric({ metric, value, text }: { metric: "score" | "lcpMs" | "cls" | "tbtMs" | "inpMs"; value: number | null; text: string }) {
  const rating = rate(metric, value);
  return rating ? <s-badge tone={TONE[rating]}>{text}</s-badge> : <s-text color="subdued">–</s-text>;
}

export default function Speed() {
  const d = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const job = (fetcher.data && "job" in fetcher.data ? fetcher.data.job : null) ?? d.job;
  const running = Boolean(job && ["QUEUED", "RUNNING"].includes(job.status));
  const [prefetch, setPrefetch] = useState(d.speed.prefetch);
  const [preconnect, setPreconnect] = useState(d.speed.preconnect);
  const submit = (body: Body) => fetcher.submit(body, { method: "post", encType: "application/json" });

  useEffect(() => {
    const note = fetcher.data?.ok && "message" in fetcher.data ? fetcher.data.message : undefined;
    if (note) shopify.toast.show(note);
  }, [fetcher.data]);

  return (
    <s-page heading="Speed">
      {fetcher.data && !fetcher.data.ok ? <s-banner tone="critical">{fetcher.data.message}</s-banner> : null}
      <JobProgress job={job} label="Speed test" />

      <s-section heading="Core Web Vitals">
        <s-stack gap="base">
          <s-paragraph>
            Google measures how fast your pages load (LCP), how stable they are (CLS) and how quickly they respond. Test a
            page to get a baseline, make changes (compress images, remove unused apps), then test again to compare.
          </s-paragraph>
          <s-stack direction="inline" gap="small-200">
            {SPEED_PAGES.map((page) => (
              <s-button key={page} disabled={running || undefined} onClick={() => submit({ intent: "test", page })}>
                Test {PAGE_LABEL[page].toLowerCase()}
              </s-button>
            ))}
          </s-stack>
          <s-text color="subdued">Each test checks mobile and desktop and takes about a minute.</s-text>

          {d.rows.length ? (
            <s-table>
              <s-table-header-row>
                <s-table-header listSlot="primary">Page</s-table-header>
                <s-table-header>Score (before → now)</s-table-header>
                <s-table-header>Largest paint</s-table-header>
                <s-table-header>Layout shift</s-table-header>
                <s-table-header>Real visitors</s-table-header>
              </s-table-header-row>
              <s-table-body>
                {d.rows.map((row) => {
                  const now = row.after ?? row.before;
                  return (
                    <s-table-row key={`${row.page}-${row.strategy}`}>
                      <s-table-cell>
                        {PAGE_LABEL[row.page]} · {row.strategy}
                      </s-table-cell>
                      <s-table-cell>
                        <s-stack direction="inline" gap="small-100" alignItems="center">
                          <Metric metric="score" value={row.before.score} text={String(row.before.score ?? "–")} />
                          {row.after ? (
                            <>
                              <s-text>→</s-text>
                              <Metric metric="score" value={row.after.score} text={String(row.after.score ?? "–")} />
                            </>
                          ) : null}
                        </s-stack>
                      </s-table-cell>
                      <s-table-cell>
                        <Metric metric="lcpMs" value={now.lcpMs} text={formatMs(now.lcpMs)} />
                      </s-table-cell>
                      <s-table-cell>
                        <Metric metric="cls" value={now.cls} text={now.cls == null ? "–" : String(now.cls)} />
                      </s-table-cell>
                      <s-table-cell>
                        {now.field ? (
                          <s-text>
                            {now.field.category ?? "–"}
                            {now.field.origin ? " (whole site)" : ""}
                          </s-text>
                        ) : (
                          <s-text color="subdued">Not enough traffic</s-text>
                        )}
                      </s-table-cell>
                    </s-table-row>
                  );
                })}
              </s-table-body>
            </s-table>
          ) : (
            <s-paragraph>No tests yet.</s-paragraph>
          )}
          {d.rows.length ? (
            <s-box>
              <s-button variant="tertiary" tone="critical" onClick={() => submit({ intent: "clear" })}>
                Clear history and start a new baseline
              </s-button>
            </s-box>
          ) : null}
        </s-stack>
      </s-section>

      <s-section heading="Faster page loads">
        <s-stack gap="base">
          {d.embedOn === false ? (
            <s-banner tone="warning">
              These work through the PagePeak SEO app embed, which is off.{" "}
              <s-link href={d.embedUrl} target="_blank">
                Switch it on
              </s-link>
              .
            </s-banner>
          ) : null}
          <Checkbox
            label="Load the next page early"
            details={`Your plan: ${LEVEL_LABEL[d.level]}. Skipped on data-saver and slow connections, and never for cart, checkout or account pages.`}
            checked={prefetch}
            onChange={setPrefetch}
          />
          <Checkbox label="Connect to Shopify's image server early" details="Saves a round trip before the first image loads." checked={preconnect} onChange={setPreconnect} />
          <s-box>
            <s-button onClick={() => submit({ intent: "settings", prefetch, preconnect })}>Save</s-button>
          </s-box>
        </s-stack>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
