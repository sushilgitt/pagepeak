import { useEffect, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Form, useFetcher, useLoaderData, useSearchParams } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { adminContext, jsonBody } from "../lib/context.server";
import { AiError, aiConfigured } from "../lib/ai.server";
import { activeJob, enqueue, jobView } from "../lib/jobs.server";
import { META_JOB, getResources, saveMeta, suggestMeta, templateMeta, type BulkMetaPayload } from "../lib/meta.server";
import { AI_COST, hasFeature } from "../lib/plans";
import { listArticles, listCollections, listPages, listProducts, type ResourceType } from "../lib/resources.server";
import { LIMITS } from "../lib/templates";
import { LimitError } from "../lib/usage.server";
import { Checkbox, Select, TextArea, TextField } from "../components/fields";
import { JobProgress } from "../components/JobProgress";

const TYPES: { id: ResourceType; label: string }[] = [
  { id: "product", label: "Products" },
  { id: "collection", label: "Collections" },
  { id: "page", label: "Pages" },
  { id: "article", label: "Blog posts" },
];
const LIST_LIMIT = 250;

function typeFrom(value: unknown): ResourceType {
  return TYPES.find((t) => t.id === value)?.id ?? "product";
}

type Admin = Parameters<typeof listProducts>[0];

async function list(admin: Admin, type: ResourceType, q: string) {
  if (type === "product") {
    const term = q.replace(/["\\*:()]/g, " ").trim();
    return listProducts(admin, LIST_LIMIT, term ? `title:*${term}*` : undefined);
  }
  const all = await (type === "collection" ? listCollections(admin, 1000) : type === "page" ? listPages(admin, 1000) : listArticles(admin, 1000));
  const needle = q.toLowerCase();
  return (needle ? all.filter((r) => r.title.toLowerCase().includes(needle)) : all).slice(0, LIST_LIMIT);
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, shop, settings } = await adminContext(request);
  const params = new URL(request.url).searchParams;
  const type = typeFrom(params.get("type"));
  const q = params.get("q")?.trim() ?? "";
  const missingOnly = params.get("missing") === "1";
  const shopName = shop.name ?? shop.domain;
  const [resources, job] = await Promise.all([list(admin, type, q), activeJob(shop.id, META_JOB)]);
  const items = resources.map((r) => ({
    id: r.id,
    type: r.type,
    title: r.title,
    url: r.url,
    seoTitle: r.seoTitle ?? "",
    seoDescription: r.seoDescription ?? "",
    template: templateMeta(r, settings, shopName),
  }));
  return {
    type,
    q,
    missingOnly,
    host: new URL(shop.primaryUrl || `https://${shop.domain}`).host,
    bulkAllowed: hasFeature(shop.plan, "bulkMeta"),
    aiReady: aiConfigured(),
    job: jobView(job),
    truncated: resources.length >= LIST_LIMIT,
    missingCount: items.filter((i) => !i.seoTitle || !i.seoDescription).length,
    items: missingOnly ? items.filter((i) => !i.seoTitle || !i.seoDescription) : items,
  };
};

type ActionBody =
  | { intent: "save"; id: string; type: ResourceType; title: string; description: string }
  | { intent: "suggest"; id: string }
  | ({ intent: "bulk" } & BulkMetaPayload);

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, shop } = await adminContext(request);
  const body = await jsonBody<ActionBody>(request);

  if (body.intent === "save") {
    try {
      await saveMeta(admin, { id: String(body.id), type: typeFrom(body.type), title: String(body.title ?? ""), description: String(body.description ?? "") });
      return { ok: true as const, message: "Meta tags saved" };
    } catch (error) {
      return { ok: false as const, message: (error as Error).message };
    }
  }

  if (body.intent === "suggest") {
    const [resource] = await getResources(admin, [String(body.id)]);
    if (!resource) return { ok: false as const, message: "Item not found." };
    try {
      return { ok: true as const, suggestion: await suggestMeta(shop, resource) };
    } catch (error) {
      if (error instanceof LimitError || error instanceof AiError) return { ok: false as const, message: error.message };
      throw error;
    }
  }

  if (body.intent === "bulk") {
    if (!hasFeature(shop.plan, "bulkMeta")) return { ok: false as const, message: "Bulk editing is included in the Pro plan and up." };
    if (await activeJob(shop.id, META_JOB)) return { ok: false as const, message: "A bulk update is already running." };
    const payload: BulkMetaPayload = {
      type: typeFrom(body.type),
      ids: Array.isArray(body.ids) ? body.ids.map(String).slice(0, 5000) : [],
      mode: body.mode === "ai" ? "ai" : "template",
      fields: (Array.isArray(body.fields) ? body.fields : []).filter((f): f is "title" | "description" => f === "title" || f === "description"),
      overwrite: Boolean(body.overwrite),
    };
    if (!payload.fields.length) return { ok: false as const, message: "Choose title, description or both." };
    if (payload.mode === "ai" && !aiConfigured()) return { ok: false as const, message: "AI isn't configured on the server." };
    const job = await enqueue(shop.id, META_JOB, payload);
    return { ok: true as const, job: jobView(job) };
  }
  return { ok: false as const, message: "Unknown action" };
};

type Item = ReturnType<typeof useLoaderData<typeof loader>>["items"][number];

export default function MetaTags() {
  const d = useLoaderData<typeof loader>();
  const [params, setParams] = useSearchParams();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState<string | null>(null);
  const bulk = useFetcher<typeof action>();
  const job = (bulk.data && "job" in bulk.data ? bulk.data.job : null) ?? d.job;
  const [mode, setMode] = useState<"template" | "ai">("template");
  const [overwrite, setOverwrite] = useState(false);
  const [fieldTitle, setFieldTitle] = useState(true);
  const [fieldDescription, setFieldDescription] = useState(true);

  useEffect(() => {
    setSelected(new Set());
    setEditing(null);
  }, [d.type, d.q]);

  const setParam = (key: string, value: string | null) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    if (key === "type") next.delete("q");
    setParams(next);
  };

  const typeLabel = TYPES.find((t) => t.id === d.type)!.label.toLowerCase();
  const scope = selected.size ? `${selected.size} selected` : `all ${typeLabel}${d.q ? " (whole store, not just the search)" : ""}`;
  const runBulk = () =>
    bulk.submit(
      {
        intent: "bulk",
        type: d.type,
        ids: [...selected],
        mode,
        overwrite,
        fields: [...(fieldTitle ? ["title"] : []), ...(fieldDescription ? ["description"] : [])],
      },
      { method: "post", encType: "application/json" },
    );
  const editItem = d.items.find((i) => i.id === editing) ?? null;
  const allSelected = d.items.length > 0 && d.items.every((i) => selected.has(i.id));

  return (
    <s-page heading="Meta tags">
      <s-stack direction="inline" gap="small-200">
        {TYPES.map((t) => (
          <s-button key={t.id} variant={d.type === t.id ? "secondary" : "tertiary"} onClick={() => setParam("type", t.id)}>
            {t.label}
          </s-button>
        ))}
      </s-stack>

      {bulk.data && !bulk.data.ok ? <s-banner tone="warning">{bulk.data.message}</s-banner> : null}
      <JobProgress job={job} label="Bulk meta update" />

      {editItem ? <Editor key={editItem.id} item={editItem} host={d.host} aiReady={d.aiReady} onClose={() => setEditing(null)} /> : null}

      <s-section heading="Bulk update">
        {d.bulkAllowed ? (
          <s-stack gap="base">
            <s-stack direction="inline" gap="base" alignItems="end">
              <Select
                label="Write with"
                value={mode}
                onChange={(v) => setMode(v === "ai" ? "ai" : "template")}
                options={[
                  { value: "template", label: "Templates (free)" },
                  { value: "ai", label: `AI (${AI_COST.meta} credit per item)` },
                ]}
              />
              <Checkbox label="SEO title" checked={fieldTitle} onChange={setFieldTitle} />
              <Checkbox label="Meta description" checked={fieldDescription} onChange={setFieldDescription} />
              <Checkbox label="Replace existing text" checked={overwrite} onChange={setOverwrite} />
            </s-stack>
            <s-stack direction="inline" gap="base" alignItems="center">
              <s-button
                variant="primary"
                onClick={runBulk}
                disabled={(mode === "ai" && !d.aiReady) || (!fieldTitle && !fieldDescription) || Boolean(job && ["QUEUED", "RUNNING"].includes(job.status)) || undefined}
              >
                {overwrite ? "Rewrite" : "Fill empty fields for"} {scope}
              </s-button>
              <s-link href="/app/settings#templates">Edit templates</s-link>
            </s-stack>
          </s-stack>
        ) : (
          <s-paragraph>
            Fill or rewrite meta tags for your whole catalog at once with templates or AI on the Pro plan.{" "}
            <s-link href="/app/plans">See plans</s-link>
          </s-paragraph>
        )}
      </s-section>

      <s-section heading={`${TYPES.find((t) => t.id === d.type)!.label} (${d.missingCount} missing a title or description)`}>
        <s-stack gap="base">
          <Form method="get">
            <input type="hidden" name="type" value={d.type} />
            <s-stack direction="inline" gap="small-200" alignItems="end">
              <s-search-field name="q" label="Search by title" labelAccessibilityVisibility="exclusive" defaultValue={d.q} placeholder="Search by title" />
              <s-button type="submit">Search</s-button>
              <s-button variant="tertiary" onClick={() => setParam("missing", d.missingOnly ? null : "1")}>
                {d.missingOnly ? "Show all" : "Only missing"}
              </s-button>
            </s-stack>
          </Form>
          {d.truncated ? <s-text color="subdued">Showing the {d.items.length} most recently updated. Search to find others.</s-text> : null}
          {d.items.length === 0 ? (
            <s-paragraph>Nothing here.</s-paragraph>
          ) : (
            <s-table>
              <s-table-header-row>
                <s-table-header>
                  <input
                    type="checkbox"
                    aria-label="Select all"
                    checked={allSelected}
                    onChange={() => setSelected(allSelected ? new Set() : new Set(d.items.map((i) => i.id)))}
                  />
                </s-table-header>
                <s-table-header listSlot="primary">Item</s-table-header>
                <s-table-header>SEO title</s-table-header>
                <s-table-header>Meta description</s-table-header>
                <s-table-header />
              </s-table-header-row>
              <s-table-body>
                {d.items.map((item) => (
                  <s-table-row key={item.id}>
                    <s-table-cell>
                      <input
                        type="checkbox"
                        aria-label={`Select ${item.title}`}
                        checked={selected.has(item.id)}
                        onChange={() => {
                          const next = new Set(selected);
                          if (next.has(item.id)) next.delete(item.id);
                          else next.add(item.id);
                          setSelected(next);
                        }}
                      />
                    </s-table-cell>
                    <s-table-cell>{item.title}</s-table-cell>
                    <s-table-cell>
                      <Cell value={item.seoTitle} limit={LIMITS.title} />
                    </s-table-cell>
                    <s-table-cell>
                      <Cell value={item.seoDescription} limit={LIMITS.description} />
                    </s-table-cell>
                    <s-table-cell>
                      <s-button variant="tertiary" onClick={() => setEditing(item.id)}>
                        Edit
                      </s-button>
                    </s-table-cell>
                  </s-table-row>
                ))}
              </s-table-body>
            </s-table>
          )}
        </s-stack>
      </s-section>
    </s-page>
  );
}

function Cell({ value, limit }: { value: string; limit: number }) {
  if (!value) return <s-badge tone="warning">Missing</s-badge>;
  return (
    <s-stack gap="small-100">
      <s-text>{value.length > 80 ? `${value.slice(0, 80)}…` : value}</s-text>
      {value.length > limit ? <s-text color="subdued">{value.length} characters, may be cut off</s-text> : null}
    </s-stack>
  );
}

function Editor({ item, host, aiReady, onClose }: { item: Item; host: string; aiReady: boolean; onClose: () => void }) {
  const save = useFetcher<typeof action>();
  const suggest = useFetcher<typeof action>();
  const [title, setTitle] = useState(item.seoTitle);
  const [description, setDescription] = useState(item.seoDescription);

  useEffect(() => {
    const suggestion = suggest.data && "suggestion" in suggest.data ? suggest.data.suggestion : undefined;
    if (suggestion?.title) setTitle(suggestion.title);
    if (suggestion?.description) setDescription(suggestion.description);
  }, [suggest.data]);
  useEffect(() => {
    if (save.data?.ok) {
      shopify.toast.show("Meta tags saved");
      onClose();
    }
  }, [save.data, onClose]);

  const message = (save.data && !save.data.ok ? save.data.message : null) ?? (suggest.data && !suggest.data.ok ? suggest.data.message : null);
  return (
    <s-section heading={`Edit: ${item.title}`}>
      <s-stack gap="base">
        {message ? <s-banner tone="critical">{message}</s-banner> : null}
        <TextField
          label="SEO title"
          value={title}
          onChange={setTitle}
          placeholder={item.title}
          details={`${title.length}/${LIMITS.title} characters${title.length > LIMITS.title ? ", search results will cut it off" : ""}. Empty uses the item's title.`}
        />
        <TextArea
          label="Meta description"
          value={description}
          onChange={setDescription}
          rows={3}
          details={`${description.length}/${LIMITS.description} characters${description.length > LIMITS.description ? ", search results will cut it off" : ""}.`}
        />
        <SerpPreview host={host} path={item.url} title={title || item.title} description={description} />
        <s-stack direction="inline" gap="small-200">
          <s-button
            variant="primary"
            loading={save.state !== "idle" || undefined}
            onClick={() => save.submit({ intent: "save", id: item.id, type: item.type, title, description }, { method: "post", encType: "application/json" })}
          >
            Save
          </s-button>
          <s-button
            onClick={() => {
              setTitle(item.template.title);
              setDescription(item.template.description);
            }}
          >
            Use template
          </s-button>
          {aiReady ? (
            <s-button
              loading={suggest.state !== "idle" || undefined}
              onClick={() => suggest.submit({ intent: "suggest", id: item.id }, { method: "post", encType: "application/json" })}
            >
              Write with AI ({AI_COST.meta} credit)
            </s-button>
          ) : null}
          <s-button variant="tertiary" onClick={onClose}>
            Cancel
          </s-button>
        </s-stack>
      </s-stack>
    </s-section>
  );
}

/** Roughly how Google shows the result. */
function SerpPreview({ host, path, title, description }: { host: string; path: string | null; title: string; description: string }) {
  let display = host;
  try {
    if (path) display += new URL(path, `https://${host}`).pathname.replace(/\//g, " › ").replace(/ › $/, "");
  } catch {
    // keep the host
  }
  const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max).trimEnd()}…` : text);
  return (
    <div style={{ border: "1px solid #e3e3e3", borderRadius: 8, padding: 12, fontFamily: "arial, sans-serif", maxWidth: 600 }}>
      <div style={{ fontSize: 12, color: "#4d5156" }}>{display}</div>
      <div style={{ fontSize: 18, color: "#1a0dab", lineHeight: 1.3, margin: "2px 0" }}>{cut(title, LIMITS.title)}</div>
      <div style={{ fontSize: 13, color: "#4d5156", lineHeight: 1.5 }}>{description ? cut(description, LIMITS.description) : "Search engines will pick text from the page."}</div>
    </div>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
