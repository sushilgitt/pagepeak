import { useEffect, useRef, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData, useRevalidator } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import prisma from "../db.server";
import { adminContext, jsonBody } from "../lib/context.server";
import { GoogleError, authUrl, disconnect, googleConfigured, listSites, redirectUri, type Site } from "../lib/google.server";
import { activeJob, jobView } from "../lib/jobs.server";
import { planWith } from "../lib/plans";
import { RANK_JOB, clearTopQueries, isOpportunity, keywordReport, normalizeKeyword, requestRankSync, topQueries, trackLimit } from "../lib/rank.server";
import { Select, TextArea } from "../components/fields";
import { JobProgress } from "../components/JobProgress";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop } = await adminContext(request);
  const configured = googleConfigured();
  const connection = await prisma.googleConnection.findUnique({ where: { shopId: shop.id } });
  const connected = Boolean(connection?.refreshToken);
  let sites: Site[] = [];
  let queries: { query: string; clicks: number; impressions: number; ctr: number; position: number; opportunity: boolean }[] = [];
  let problem = connection?.error ?? null;
  if (configured && connected) {
    try {
      sites = await listSites(shop.id);
      if (connection?.siteUrl) {
        queries = (await topQueries(shop.id, connection.siteUrl)).map((r) => ({
          query: r.keys[0],
          clicks: r.clicks,
          impressions: r.impressions,
          ctr: Math.round(r.ctr * 1000) / 10,
          position: Math.round(r.position * 10) / 10,
          opportunity: isOpportunity(r),
        }));
      }
    } catch (error) {
      problem = error instanceof GoogleError ? error.message : "Search Console couldn't be reached. Try again in a moment.";
      if (!(error instanceof GoogleError)) console.error("Search Console", error);
    }
  }
  const job = await activeJob(shop.id, RANK_JOB);
  return {
    configured,
    redirectUri: configured ? redirectUri() : null,
    connected,
    email: connection?.email ?? null,
    siteUrl: connection?.siteUrl ?? null,
    lastSyncAt: connection?.lastSyncAt?.toISOString() ?? null,
    problem,
    sites: sites.map((s) => s.siteUrl),
    queries,
    keywords: await keywordReport(shop.id),
    limit: trackLimit(shop.plan),
    upgradePlan: planWith("rankTracking"),
    job: job && job.status === "RUNNING" ? jobView(job) : null,
  };
};

type Body =
  | { intent: "connect" }
  | { intent: "disconnect" }
  | { intent: "site"; siteUrl: string }
  | { intent: "track"; keywords: string[] }
  | { intent: "untrack"; id: string }
  | { intent: "sync" };

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop } = await adminContext(request);
  const body = await jsonBody<Body>(request);
  if (!googleConfigured()) return { ok: false as const, message: "Search Console isn't set up on this server." };
  try {
    switch (body.intent) {
      case "connect":
        return { ok: true as const, authUrl: await authUrl(shop.id) };
      case "disconnect":
        await disconnect(shop.id);
        clearTopQueries(shop.id);
        return { ok: true as const, message: "Search Console disconnected" };
      case "site": {
        const sites = await listSites(shop.id);
        if (!sites.some((s) => s.siteUrl === body.siteUrl)) return { ok: false as const, message: "That property isn't available to this Google account." };
        await prisma.googleConnection.update({ where: { shopId: shop.id }, data: { siteUrl: body.siteUrl, error: null } });
        clearTopQueries(shop.id);
        await requestRankSync(shop.id);
        return { ok: true as const, message: "Property saved" };
      }
      case "track": {
        const limit = trackLimit(shop.plan);
        const existing = await prisma.keyword.count({ where: { shopId: shop.id } });
        const wanted = [...new Set((Array.isArray(body.keywords) ? body.keywords : []).map((k) => normalizeKeyword(String(k))).filter(Boolean))];
        if (!wanted.length) return { ok: false as const, message: "Enter at least one keyword." };
        const room = Math.max(0, limit - existing);
        if (!room) return { ok: false as const, message: limit ? `Your plan tracks up to ${limit} keywords. Remove one or upgrade.` : "Rank tracking is part of the paid plans." };
        const result = await prisma.keyword.createMany({ data: wanted.slice(0, room).map((keyword) => ({ shopId: shop.id, keyword })), skipDuplicates: true });
        await requestRankSync(shop.id);
        const skipped = wanted.length > room ? ` ${wanted.length - room} didn't fit your plan's limit.` : "";
        return { ok: true as const, message: `Tracking ${result.count} new keyword${result.count === 1 ? "" : "s"}.${skipped}` };
      }
      case "untrack":
        await prisma.keyword.deleteMany({ where: { id: String(body.id), shopId: shop.id } });
        return { ok: true as const, message: "Keyword removed" };
      case "sync":
        await requestRankSync(shop.id);
        return { ok: true as const, message: "Updating rankings" };
    }
  } catch (error) {
    if (error instanceof GoogleError) return { ok: false as const, message: error.message };
    throw error;
  }
  return { ok: false as const, message: "Unknown action" };
};

function Change({ position, previous }: { position: number | null; previous: number | null }) {
  if (position === null || previous === null) return null;
  const diff = Math.round((previous - position) * 10) / 10; // lower position = better
  if (Math.abs(diff) < 0.5) return <s-text color="subdued">±0</s-text>;
  return <s-badge tone={diff > 0 ? "success" : "critical"}>{diff > 0 ? `▲ ${diff}` : `▼ ${-diff}`}</s-badge>;
}

/** Position over time; up is better, so the axis is flipped. */
function Sparkline({ points }: { points: { position: number }[] }) {
  if (points.length < 2) return null;
  const values = points.map((p) => p.position);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const w = 96;
  const h = 24;
  const path = values
    .map((v, i) => `${i ? "L" : "M"}${((i / (values.length - 1)) * w).toFixed(1)},${(max === min ? h / 2 : ((v - min) / (max - min)) * (h - 4) + 2).toFixed(1)}`)
    .join(" ");
  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} role="img" aria-label={`Position from ${values[0]} to ${values.at(-1)}`}>
      <path d={path} fill="none" stroke="#005bd3" strokeWidth={1.5} strokeLinejoin="round" />
    </svg>
  );
}

export default function Rankings() {
  const d = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const revalidator = useRevalidator();
  const popup = useRef<Window | null>(null);
  const [fallbackUrl, setFallbackUrl] = useState<string | null>(null);
  const [newKeywords, setNewKeywords] = useState("");
  const submit = (body: Body) => fetcher.submit(body, { method: "post", encType: "application/json" });

  useEffect(() => {
    const data = fetcher.data;
    if (!data) return;
    if (data.ok && "authUrl" in data && data.authUrl) {
      if (popup.current && !popup.current.closed) popup.current.location.href = data.authUrl;
      else setFallbackUrl(data.authUrl);
    }
    if (!data.ok) popup.current?.close();
    if (data.ok && "message" in data && data.message) shopify.toast.show(data.message);
  }, [fetcher.data]);

  // Coming back from the Google tab: show the new connection.
  useEffect(() => {
    const onFocus = () => revalidator.state === "idle" && revalidator.revalidate();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [revalidator]);

  const connect = () => {
    // Opened during the click, so browsers allow it; pointed at Google once the signed URL arrives.
    popup.current = window.open("about:blank", "_blank");
    setFallbackUrl(null);
    submit({ intent: "connect" });
  };

  const error = fetcher.data && !fetcher.data.ok ? fetcher.data.message : null;
  const tracked = new Set(d.keywords.map((k) => k.keyword));
  const room = d.limit - d.keywords.length;

  return (
    <s-page heading="Rankings">
      {error ? <s-banner tone="critical">{error}</s-banner> : null}
      {d.problem ? <s-banner tone="warning">{d.problem}</s-banner> : null}
      <JobProgress job={d.job} label="Rank update" />

      <s-section heading="Google Search Console">
        {!d.configured ? (
          <s-paragraph>
            Search Console isn't set up on this server yet. The app owner needs a Google OAuth client (PAGEPEAK_GOOGLE_CLIENT_ID and
            PAGEPEAK_GOOGLE_CLIENT_SECRET).
          </s-paragraph>
        ) : !d.connected ? (
          <s-stack gap="base">
            <s-paragraph>
              Connect Search Console to see what people search to find your store, where you rank, and how that changes. PagePeak
              only asks for read access.
            </s-paragraph>
            <s-box>
              <s-button variant="primary" onClick={connect}>
                Connect Google Search Console
              </s-button>
            </s-box>
            {fallbackUrl ? (
              <s-paragraph>
                Your browser blocked the sign-in tab.{" "}
                <s-link href={fallbackUrl} target="_blank">
                  Open Google sign-in
                </s-link>
                .
              </s-paragraph>
            ) : null}
          </s-stack>
        ) : (
          <s-stack gap="base">
            <s-text>Connected as {d.email ?? "a Google account"}.</s-text>
            {d.sites.length ? (
              <Select
                label="Search Console property"
                value={d.siteUrl ?? ""}
                onChange={(siteUrl) => siteUrl && submit({ intent: "site", siteUrl })}
                options={[...(d.siteUrl ? [] : [{ value: "", label: "Choose a property" }]), ...d.sites.map((s) => ({ value: s, label: s }))]}
              />
            ) : (
              <s-banner tone="warning">
                This Google account has no verified Search Console properties. Add your store in Search Console (a domain property is
                best), then come back.
              </s-banner>
            )}
            <s-stack direction="inline" gap="small-200" alignItems="center">
              <s-button variant="tertiary" tone="critical" onClick={() => submit({ intent: "disconnect" })}>
                Disconnect
              </s-button>
              {d.lastSyncAt ? <s-text color="subdued">Rankings updated {new Date(d.lastSyncAt).toLocaleString()}</s-text> : null}
            </s-stack>
          </s-stack>
        )}
      </s-section>

      {d.connected && d.siteUrl ? (
        <>
          <s-section heading={`Tracked keywords (${d.keywords.length} of ${d.limit})`}>
            <s-stack gap="base">
              {d.limit === 0 ? (
                <s-banner tone="info">
                  Track keyword positions day by day on the {d.upgradePlan === "PRO" ? "Pro" : "Premium"} plan. <s-link href="/app/plans">See plans</s-link>
                </s-banner>
              ) : null}
              {d.keywords.length ? (
                <s-table>
                  <s-table-header-row>
                    <s-table-header listSlot="primary">Keyword</s-table-header>
                    <s-table-header>Position</s-table-header>
                    <s-table-header>Last 7 days vs before</s-table-header>
                    <s-table-header>Trend</s-table-header>
                    <s-table-header>Clicks · impressions (28 days)</s-table-header>
                    <s-table-header />
                  </s-table-header-row>
                  <s-table-body>
                    {d.keywords.map((k) => (
                      <s-table-row key={k.id}>
                        <s-table-cell>{k.keyword}</s-table-cell>
                        <s-table-cell>{k.position ?? <s-text color="subdued">Not ranking yet</s-text>}</s-table-cell>
                        <s-table-cell>
                          <Change position={k.position} previous={k.previous} />
                        </s-table-cell>
                        <s-table-cell>
                          <Sparkline points={k.trend} />
                        </s-table-cell>
                        <s-table-cell>
                          {k.clicks} · {k.impressions}
                        </s-table-cell>
                        <s-table-cell>
                          <s-stack direction="inline" gap="small-200">
                            <s-link href={`/app/blog?keyword=${encodeURIComponent(k.keyword)}`}>Write article</s-link>
                            <s-button variant="tertiary" onClick={() => submit({ intent: "untrack", id: k.id })}>
                              Remove
                            </s-button>
                          </s-stack>
                        </s-table-cell>
                      </s-table-row>
                    ))}
                  </s-table-body>
                </s-table>
              ) : d.limit ? (
                <s-paragraph>Add the searches you want to rank for, or track one from the queries below.</s-paragraph>
              ) : null}
              {d.limit > 0 ? (
                <s-stack gap="small-200">
                  <TextArea label="Keywords to track" value={newKeywords} onChange={setNewKeywords} rows={2} details="One per line or separated by commas. Positions come from Search Console (average Google position per day)." />
                  <s-stack direction="inline" gap="small-200">
                    <s-button
                      disabled={!newKeywords.trim() || room <= 0 || undefined}
                      onClick={() => {
                        submit({ intent: "track", keywords: newKeywords.split(/[\n,]/) });
                        setNewKeywords("");
                      }}
                    >
                      Track
                    </s-button>
                    {d.keywords.length ? (
                      <s-button variant="tertiary" onClick={() => submit({ intent: "sync" })}>
                        Update now
                      </s-button>
                    ) : null}
                  </s-stack>
                </s-stack>
              ) : null}
            </s-stack>
          </s-section>

          <s-section heading="What people search to find you (last 30 days)">
            {d.queries.length ? (
              <s-table>
                <s-table-header-row>
                  <s-table-header listSlot="primary">Search</s-table-header>
                  <s-table-header>Clicks</s-table-header>
                  <s-table-header>Impressions</s-table-header>
                  <s-table-header>CTR</s-table-header>
                  <s-table-header>Position</s-table-header>
                  <s-table-header />
                </s-table-header-row>
                <s-table-body>
                  {d.queries.slice(0, 100).map((q) => (
                    <s-table-row key={q.query}>
                      <s-table-cell>
                        <s-stack direction="inline" gap="small-200" alignItems="center">
                          <s-text>{q.query}</s-text>
                          {q.opportunity ? <s-badge tone="info">Opportunity</s-badge> : null}
                        </s-stack>
                      </s-table-cell>
                      <s-table-cell>{q.clicks}</s-table-cell>
                      <s-table-cell>{q.impressions}</s-table-cell>
                      <s-table-cell>{q.ctr}%</s-table-cell>
                      <s-table-cell>{q.position}</s-table-cell>
                      <s-table-cell>
                        <s-stack direction="inline" gap="small-200">
                          {d.limit > 0 && !tracked.has(q.query) && room > 0 ? (
                            <s-button variant="tertiary" onClick={() => submit({ intent: "track", keywords: [q.query] })}>
                              Track
                            </s-button>
                          ) : null}
                          <s-link href={`/app/blog?keyword=${encodeURIComponent(q.query)}`}>Write article</s-link>
                        </s-stack>
                      </s-table-cell>
                    </s-table-row>
                  ))}
                </s-table-body>
              </s-table>
            ) : (
              <s-paragraph>No search data yet. New properties take a few days to fill in.</s-paragraph>
            )}
            <s-text color="subdued">"Opportunity": on page 1-2 with real impressions, so a better page or an article could move it up.</s-text>
          </s-section>
        </>
      ) : null}
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
