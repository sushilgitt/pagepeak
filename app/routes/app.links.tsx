import { useEffect, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Form, useFetcher, useLoaderData, useSearchParams } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import prisma from "../db.server";
import { adminContext, jsonBody, saveSettings } from "../lib/context.server";
import { hasFeature } from "../lib/plans";
import {
  bestMatch,
  createRedirect,
  deleteRedirect,
  listRedirects,
  markResolved,
  matchCandidates,
  toPath,
  toTarget,
} from "../lib/redirects.server";
import { Checkbox, TextField } from "../components/fields";

type Tab = "broken" | "404" | "redirects";
const TABS: { id: Tab; label: string }[] = [
  { id: "broken", label: "Broken links" },
  { id: "404", label: "404 pages" },
  { id: "redirects", label: "Redirects" },
];
const BULK_MAX = 50;

function pathOf(url: string) {
  try {
    return toPath(new URL(url).pathname);
  } catch {
    return toPath(url);
  }
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, shop, settings } = await adminContext(request);
  const params = new URL(request.url).searchParams;
  const tab = (TABS.find((t) => t.id === params.get("tab"))?.id ?? "broken") as Tab;
  const q = params.get("q")?.trim() ?? "";
  const after = params.get("after");
  const showResolved = params.get("resolved") === "1";
  const auto = hasFeature(shop.plan, "autoRedirect");
  const [brokenCount, notFoundCount] = await Promise.all([
    prisma.link.count({ where: { shopId: shop.id, fixed: false } }),
    prisma.notFound.count({ where: { shopId: shop.id, ignored: false, redirectTo: null } }),
  ]);
  const base = { tab, q, showResolved, auto, brokenCount, notFoundCount, redirects: settings.redirects };
  const suggest = async (paths: string[]) => {
    if (!paths.length) return () => null;
    const candidates = await matchCandidates(shop.domain, admin).catch(() => []);
    return (path: string) => bestMatch(path, candidates);
  };

  if (tab === "broken") {
    const links = await prisma.link.findMany({ where: { shopId: shop.id, fixed: false }, orderBy: { url: "asc" }, take: 500 });
    // One row per dead URL, with the pages that link to it.
    const byPath = new Map<string, { path: string; url: string; status: number; sources: string[] }>();
    for (const link of links) {
      const path = pathOf(link.url);
      const row = byPath.get(path) ?? { path, url: link.url, status: link.status, sources: [] };
      row.sources.push(pathOf(link.sourceUrl));
      byPath.set(path, row);
    }
    const rows = [...byPath.values()];
    const match = await suggest(rows.map((r) => r.path));
    return { ...base, broken: rows.map((r) => ({ ...r, suggestion: r.status === 404 ? match(r.path) : null })), notFound: [], list: null };
  }

  if (tab === "404") {
    const rows = await prisma.notFound.findMany({
      where: { shopId: shop.id, ...(showResolved ? {} : { ignored: false, redirectTo: null }), ...(q ? { path: { contains: q, mode: "insensitive" as const } } : {}) },
      orderBy: [{ hits: "desc" }, { lastSeen: "desc" }],
      take: 200,
    });
    const match = await suggest(rows.filter((r) => !r.redirectTo).map((r) => r.path));
    return {
      ...base,
      broken: [],
      notFound: rows.map((r) => ({
        id: r.id,
        path: r.path,
        hits: r.hits,
        lastSeen: r.lastSeen.toISOString(),
        referrer: r.referrer,
        redirectTo: r.redirectTo,
        ignored: r.ignored,
        auto: Boolean(r.autoAt),
        suggestion: r.redirectTo ? null : match(r.path),
      })),
      list: null,
    };
  }

  const list = await listRedirects(admin, { first: 50, after, query: q ? `path:*${q.replace(/[\\*:"()]/g, " ").trim()}*` : undefined });
  return { ...base, broken: [], notFound: [], list };
};

type Body =
  | { intent: "redirect"; path: string; target: string }
  | { intent: "bulk"; items: { path: string; target: string }[] }
  | { intent: "ignore"; id: string; ignored: boolean }
  | { intent: "forget"; id: string }
  | { intent: "delete"; id: string }
  | { intent: "settings"; auto404: boolean; fallback: string };

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, shop } = await adminContext(request);
  const body = await jsonBody<Body>(request);

  switch (body.intent) {
    case "redirect": {
      try {
        const redirect = await createRedirect(admin, String(body.path ?? ""), String(body.target ?? ""));
        await markResolved(shop.id, redirect.path, redirect.target);
        return { ok: true as const, message: `${redirect.path} now redirects to ${redirect.target}` };
      } catch (error) {
        return { ok: false as const, message: (error as Error).message };
      }
    }
    case "bulk": {
      if (!hasFeature(shop.plan, "autoRedirect")) return { ok: false as const, message: "Redirecting in bulk is included in the Pro plan and up." };
      const items = (Array.isArray(body.items) ? body.items : []).slice(0, BULK_MAX);
      let done = 0;
      const failed: string[] = [];
      for (const item of items) {
        try {
          const redirect = await createRedirect(admin, String(item.path), String(item.target));
          await markResolved(shop.id, redirect.path, redirect.target);
          done++;
        } catch (error) {
          failed.push(`${item.path}: ${(error as Error).message}`);
        }
      }
      return failed.length
        ? { ok: false as const, message: `${done} redirected; ${failed.length} failed. ${failed.slice(0, 3).join(" · ")}` }
        : { ok: true as const, message: `${done} redirects created` };
    }
    case "ignore":
      await prisma.notFound.updateMany({ where: { id: String(body.id), shopId: shop.id }, data: { ignored: Boolean(body.ignored) } });
      return { ok: true as const, message: body.ignored ? "Ignored" : "Back on the list" };
    case "forget":
      await prisma.notFound.deleteMany({ where: { id: String(body.id), shopId: shop.id } });
      return { ok: true as const, message: "Removed from the log" };
    case "delete":
      try {
        if (!/^gid:\/\/shopify\/UrlRedirect\/\d+$/.test(String(body.id))) throw new Error("Unknown redirect.");
        await deleteRedirect(admin, body.id);
        return { ok: true as const, message: "Redirect deleted" };
      } catch (error) {
        return { ok: false as const, message: (error as Error).message };
      }
    case "settings": {
      const fallback = String(body.fallback ?? "").trim().slice(0, 500);
      await saveSettings(shop, { redirects: { auto404: Boolean(body.auto404), fallback: fallback ? toTarget(fallback) : "" } });
      return { ok: true as const, message: "Settings saved" };
    }
  }
  return { ok: false as const, message: "Unknown action" };
};

type Data = ReturnType<typeof useLoaderData<typeof loader>>;

export default function Links() {
  const d = useLoaderData<typeof loader>();
  const [params, setParams] = useSearchParams();
  const fetcher = useFetcher<typeof action>();
  const busy = fetcher.state !== "idle";
  const submit = (body: Body) => fetcher.submit(body, { method: "post", encType: "application/json" });

  useEffect(() => {
    if (fetcher.data?.ok) shopify.toast.show(fetcher.data.message);
  }, [fetcher.data]);

  const go = (changes: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(changes)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    setParams(next);
  };
  const counts: Record<Tab, number | null> = { broken: d.brokenCount, "404": d.notFoundCount, redirects: null };

  return (
    <s-page heading="Links & redirects">
      <s-stack direction="inline" gap="small-200">
        {TABS.map((t) => (
          <s-button key={t.id} variant={d.tab === t.id ? "secondary" : "tertiary"} onClick={() => go({ tab: t.id, q: null, after: null, resolved: null })}>
            {t.label}
            {counts[t.id] ? ` (${counts[t.id]})` : ""}
          </s-button>
        ))}
      </s-stack>
      {fetcher.data && !fetcher.data.ok ? <s-banner tone="critical">{fetcher.data.message}</s-banner> : null}

      {d.tab === "broken" ? <Broken d={d} busy={busy} submit={submit} /> : null}
      {d.tab === "404" ? <NotFoundLog d={d} busy={busy} submit={submit} go={go} /> : null}
      {d.tab === "redirects" ? <Redirects d={d} busy={busy} submit={submit} go={go} /> : null}
    </s-page>
  );
}

type Props = { d: Data; busy: boolean; submit: (body: Body) => void };

/** A path → target row with an editable target. */
function RedirectRow({ path, suggestion, busy, submit, children }: { path: string; suggestion: string | null; children?: React.ReactNode } & Omit<Props, "d">) {
  const [target, setTarget] = useState(suggestion ?? "");
  return (
    <s-box padding="small-200" borderWidth="base" borderRadius="base">
      <s-stack gap="small-200">
        <s-text type="strong">{path}</s-text>
        {children}
        <s-stack direction="inline" gap="small-200" alignItems="end">
          <TextField
            label="Redirect to"
            value={target}
            onChange={setTarget}
            placeholder="/collections/all"
            details={suggestion ? "Suggested: the closest live page" : undefined}
          />
          <s-button disabled={!target.trim() || busy || undefined} onClick={() => submit({ intent: "redirect", path, target })}>
            Redirect
          </s-button>
        </s-stack>
      </s-stack>
    </s-box>
  );
}

function BulkButton({ items, auto, busy, submit }: { items: { path: string; suggestion: string | null }[]; auto: boolean } & Omit<Props, "d">) {
  const ready = items.filter((i): i is { path: string; suggestion: string } => Boolean(i.suggestion)).slice(0, BULK_MAX);
  if (!ready.length) return null;
  return auto ? (
    <s-box>
      <s-button variant="primary" disabled={busy || undefined} onClick={() => submit({ intent: "bulk", items: ready.map((i) => ({ path: i.path, target: i.suggestion })) })}>
        Redirect {ready.length} to their suggested pages
      </s-button>
    </s-box>
  ) : (
    <s-paragraph>
      {ready.length} have a suggested page. Redirect them all at once on the Pro plan. <s-link href="/app/plans">See plans</s-link>
    </s-paragraph>
  );
}

function Broken({ d, busy, submit }: Props) {
  return (
    <s-section heading="Broken internal links">
      <s-stack gap="base">
        <s-paragraph>
          Links on your store that lead to a missing page, found by the last <s-link href="/app/audit">SEO audit</s-link>. A
          redirect sends visitors and search engines from the dead address to a live page. Editing the links themselves is
          better where you can: they're listed under each address.
        </s-paragraph>
        {d.broken.length === 0 ? <s-paragraph>No broken links. Run an audit to check again.</s-paragraph> : null}
        <BulkButton items={d.broken} auto={d.auto} busy={busy} submit={submit} />
        {d.broken.map((row) => (
          <RedirectRow key={row.path} path={row.path} suggestion={row.suggestion} busy={busy} submit={submit}>
            <s-text color="subdued">
              {row.status ? `HTTP ${row.status}` : "Unreachable"} · linked from {row.sources.length} page{row.sources.length === 1 ? "" : "s"}:{" "}
              {row.sources.slice(0, 3).join(", ")}
              {row.sources.length > 3 ? "…" : ""}
            </s-text>
          </RedirectRow>
        ))}
      </s-stack>
    </s-section>
  );
}

function NotFoundLog({ d, busy, submit, go }: Props & { go: (c: Record<string, string | null>) => void }) {
  const [auto404, setAuto404] = useState(d.redirects.auto404);
  const [fallback, setFallback] = useState(d.redirects.fallback);
  return (
    <>
      <s-section heading="Automatic redirects">
        <s-stack gap="base">
          <s-paragraph>
            With the PagePeak SEO embed on, every visit to a missing page is logged here. PagePeak can also send those
            visitors somewhere useful.
          </s-paragraph>
          <Checkbox
            label={`Redirect missing pages to the closest live page${d.auto ? "" : " (Pro)"}`}
            details="Creates a permanent redirect when a live product, collection or page clearly matches the old address. At most 100 a day."
            checked={auto404 && d.auto}
            disabled={!d.auto}
            onChange={setAuto404}
          />
          <TextField
            label="Otherwise, send visitors to"
            value={fallback}
            onChange={setFallback}
            placeholder="/collections/all"
            disabled={!d.auto}
            details="Optional. Only this visit is redirected; no permanent redirect is made. Empty keeps your 404 page."
          />
          <s-box>
            <s-button disabled={!d.auto || busy || undefined} onClick={() => submit({ intent: "settings", auto404, fallback })}>
              Save
            </s-button>
          </s-box>
        </s-stack>
      </s-section>

      <s-section heading="Missing pages visitors hit">
        <s-stack gap="base">
          <Form method="get">
            <input type="hidden" name="tab" value="404" />
            <s-stack direction="inline" gap="small-200" alignItems="end">
              <s-search-field name="q" label="Search paths" labelAccessibilityVisibility="exclusive" defaultValue={d.q} placeholder="Search paths" />
              <s-button type="submit">Search</s-button>
              <s-button variant="tertiary" onClick={() => go({ resolved: d.showResolved ? null : "1" })}>
                {d.showResolved ? "Hide resolved and ignored" : "Show resolved and ignored"}
              </s-button>
            </s-stack>
          </Form>
          {d.notFound.length === 0 ? <s-paragraph>No missing pages logged{d.q ? " for this search" : " yet"}.</s-paragraph> : null}
          {d.showResolved ? null : <BulkButton items={d.notFound} auto={d.auto} busy={busy} submit={submit} />}
          {d.notFound.map((row) =>
            row.redirectTo || row.ignored ? (
              <s-stack key={row.id} direction="inline" gap="small-200" alignItems="center">
                <s-text>{row.path}</s-text>
                {row.redirectTo ? (
                  <s-badge tone="success">{`${row.auto ? "Auto-redirected" : "Redirected"} to ${row.redirectTo}`}</s-badge>
                ) : (
                  <s-badge>Ignored</s-badge>
                )}
                {row.ignored ? (
                  <s-button variant="tertiary" onClick={() => submit({ intent: "ignore", id: row.id, ignored: false })}>
                    Restore
                  </s-button>
                ) : null}
                <s-button variant="tertiary" onClick={() => submit({ intent: "forget", id: row.id })}>
                  Remove
                </s-button>
              </s-stack>
            ) : (
              <RedirectRow key={row.id} path={row.path} suggestion={row.suggestion} busy={busy} submit={submit}>
                <s-stack direction="inline" gap="small-200" alignItems="center">
                  <s-text color="subdued">
                    {row.hits} visit{row.hits === 1 ? "" : "s"} · last {new Date(row.lastSeen).toLocaleDateString()}
                    {row.referrer ? ` · from ${row.referrer}` : ""}
                  </s-text>
                  <s-button variant="tertiary" onClick={() => submit({ intent: "ignore", id: row.id, ignored: true })}>
                    Ignore
                  </s-button>
                </s-stack>
              </RedirectRow>
            ),
          )}
        </s-stack>
      </s-section>
    </>
  );
}

function Redirects({ d, busy, submit, go }: Props & { go: (c: Record<string, string | null>) => void }) {
  const [path, setPath] = useState("");
  const [target, setTarget] = useState("");
  return (
    <>
      <s-section heading="Add a redirect">
        <s-stack direction="inline" gap="small-200" alignItems="end">
          <TextField label="Old address" value={path} onChange={setPath} placeholder="/products/old-name" />
          <TextField label="Redirect to" value={target} onChange={setTarget} placeholder="/products/new-name" />
          <s-button
            variant="primary"
            disabled={!path.trim() || !target.trim() || busy || undefined}
            onClick={() => {
              submit({ intent: "redirect", path, target });
              setPath("");
              setTarget("");
            }}
          >
            Add
          </s-button>
        </s-stack>
      </s-section>

      <s-section heading="Your store's redirects">
        <s-stack gap="base">
          <Form method="get">
            <input type="hidden" name="tab" value="redirects" />
            <s-stack direction="inline" gap="small-200" alignItems="end">
              <s-search-field name="q" label="Search old addresses" labelAccessibilityVisibility="exclusive" defaultValue={d.q} placeholder="Search old addresses" />
              <s-button type="submit">Search</s-button>
            </s-stack>
          </Form>
          {d.list && d.list.nodes.length === 0 ? <s-paragraph>No redirects{d.q ? " match" : " yet"}.</s-paragraph> : null}
          {d.list && d.list.nodes.length ? (
            <s-table>
              <s-table-header-row>
                <s-table-header listSlot="primary">Old address</s-table-header>
                <s-table-header>Redirects to</s-table-header>
                <s-table-header />
              </s-table-header-row>
              <s-table-body>
                {d.list.nodes.map((r) => (
                  <s-table-row key={r.id}>
                    <s-table-cell>{r.path}</s-table-cell>
                    <s-table-cell>{r.target}</s-table-cell>
                    <s-table-cell>
                      <s-button variant="tertiary" tone="critical" disabled={busy || undefined} onClick={() => submit({ intent: "delete", id: r.id })}>
                        Delete
                      </s-button>
                    </s-table-cell>
                  </s-table-row>
                ))}
              </s-table-body>
            </s-table>
          ) : null}
          {d.list?.pageInfo.hasNextPage ? (
            <s-box>
              <s-button onClick={() => go({ after: d.list!.pageInfo.endCursor })}>Next page</s-button>
            </s-box>
          ) : null}
        </s-stack>
      </s-section>
    </>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
