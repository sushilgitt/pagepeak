import { useEffect, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Form, useFetcher, useLoaderData, useSearchParams } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { AI_UNAVAILABLE } from "../lib/messages";
import { adminContext, jsonBody } from "../lib/context.server";
import { AiError, aiConfigured } from "../lib/ai.server";
import { ALT_JOB, listProductImages, saveAlt, suggestAlt, templateAlt, type BulkAltPayload } from "../lib/alt.server";
import { activeJob, enqueue, jobView } from "../lib/jobs.server";
import { AI_COST, hasFeature } from "../lib/plans";
import { LIMITS } from "../lib/templates";
import { LimitError } from "../lib/usage.server";
import { Checkbox, Select, TextField } from "../components/fields";
import { JobProgress } from "../components/JobProgress";

const PRODUCTS_SHOWN = 50;

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, shop, settings } = await adminContext(request);
  const params = new URL(request.url).searchParams;
  const q = params.get("q")?.trim() ?? "";
  const missingOnly = params.get("missing") === "1";
  const shopName = shop.name ?? shop.domain;
  const [images, job] = await Promise.all([listProductImages(admin, { limit: PRODUCTS_SHOWN, search: q || undefined }), activeJob(shop.id, ALT_JOB)]);
  const rows = images.map((image) => ({
    mediaId: image.mediaId,
    productId: image.productId,
    productTitle: image.productTitle,
    url: image.url,
    alt: image.alt ?? "",
    variant: image.variants[0] ?? null,
    position: image.position,
    template: templateAlt(image, settings, shopName),
  }));
  return {
    q,
    missingOnly,
    bulkAllowed: hasFeature(shop.plan, "bulkMeta"),
    aiReady: aiConfigured(),
    job: jobView(job),
    missingCount: rows.filter((r) => !r.alt.trim()).length,
    total: rows.length,
    rows: missingOnly ? rows.filter((r) => !r.alt.trim()) : rows,
  };
};

type ActionBody =
  | { intent: "save"; mediaId: string; alt: string }
  | { intent: "suggest"; mediaId: string; productId: string }
  | ({ intent: "bulk" } & BulkAltPayload);

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, shop } = await adminContext(request);
  const body = await jsonBody<ActionBody>(request);

  if (body.intent === "save") {
    try {
      await saveAlt(admin, [{ mediaId: String(body.mediaId), alt: String(body.alt ?? "") }]);
      return { ok: true as const, saved: String(body.mediaId) };
    } catch (error) {
      return { ok: false as const, message: (error as Error).message };
    }
  }

  if (body.intent === "suggest") {
    const images = await listProductImages(admin, { productIds: [String(body.productId)] });
    const image = images.find((i) => i.mediaId === body.mediaId);
    if (!image) return { ok: false as const, message: "Image not found." };
    try {
      return { ok: true as const, alt: await suggestAlt(shop, image) };
    } catch (error) {
      if (error instanceof LimitError || error instanceof AiError) return { ok: false as const, message: error.message };
      throw error;
    }
  }

  if (body.intent === "bulk") {
    if (!hasFeature(shop.plan, "bulkMeta")) return { ok: false as const, message: "Bulk alt text is included in the Pro plan and up." };
    if (await activeJob(shop.id, ALT_JOB)) return { ok: false as const, message: "A bulk update is already running." };
    if (body.mode === "ai" && !aiConfigured()) return { ok: false as const, message: AI_UNAVAILABLE };
    const payload: BulkAltPayload = {
      mode: body.mode === "ai" ? "ai" : "template",
      overwrite: Boolean(body.overwrite),
      productIds: Array.isArray(body.productIds) ? body.productIds.map(String).slice(0, 250) : [],
    };
    return { ok: true as const, job: jobView(await enqueue(shop.id, ALT_JOB, payload)) };
  }
  return { ok: false as const, message: "Unknown action" };
};

type Row = ReturnType<typeof useLoaderData<typeof loader>>["rows"][number];

export default function AltText() {
  const d = useLoaderData<typeof loader>();
  const [params, setParams] = useSearchParams();
  const bulk = useFetcher<typeof action>();
  const job = (bulk.data && "job" in bulk.data ? bulk.data.job : null) ?? d.job;
  const [mode, setMode] = useState<"template" | "ai">("template");
  const [overwrite, setOverwrite] = useState(false);
  const running = Boolean(job && ["QUEUED", "RUNNING"].includes(job.status));

  const toggleMissing = () => {
    const next = new URLSearchParams(params);
    if (d.missingOnly) next.delete("missing");
    else next.set("missing", "1");
    setParams(next);
  };

  return (
    <s-page heading="Image alt text">
      <s-paragraph>
        Alt text describes an image for screen readers and image search. Good alt text names the product and what the
        picture shows.
      </s-paragraph>
      {bulk.data && !bulk.data.ok ? <s-banner tone="warning">{bulk.data.message}</s-banner> : null}
      <JobProgress job={job} label="Bulk alt text" />

      <s-section heading="Bulk update (whole catalog)">
        {d.bulkAllowed ? (
          <s-stack direction="inline" gap="base" alignItems="end">
            <Select
              label="Write with"
              value={mode}
              onChange={(v) => setMode(v === "ai" ? "ai" : "template")}
              options={[
                { value: "template", label: "Template (free)" },
                { value: "ai", label: `AI vision (${AI_COST.alt} credit per image)` },
              ]}
            />
            <Checkbox label="Replace existing alt text" checked={overwrite} onChange={setOverwrite} />
            <s-button
              variant="primary"
              disabled={running || (mode === "ai" && !d.aiReady) || undefined}
              onClick={() => bulk.submit({ intent: "bulk", mode, overwrite, productIds: [] }, { method: "post", encType: "application/json" })}
            >
              {overwrite ? "Rewrite all alt text" : "Fill missing alt text"}
            </s-button>
            <s-link href="/app/settings#templates">Edit template</s-link>
          </s-stack>
        ) : (
          <s-paragraph>
            Fill alt text for every product image at once on the Pro plan. <s-link href="/app/plans">See plans</s-link>
          </s-paragraph>
        )}
      </s-section>

      <s-section heading={`Images (${d.missingCount} of ${d.total} missing alt text)`}>
        <s-stack gap="base">
          <Form method="get">
            <s-stack direction="inline" gap="small-200" alignItems="end">
              <s-search-field name="q" label="Search products" labelAccessibilityVisibility="exclusive" defaultValue={d.q} placeholder="Search products" />
              <s-button type="submit">Search</s-button>
              <s-button variant="tertiary" onClick={toggleMissing}>
                {d.missingOnly ? "Show all" : "Only missing"}
              </s-button>
            </s-stack>
          </Form>
          <s-text color="subdued">Images of the {PRODUCTS_SHOWN} most recently updated products{d.q ? " matching your search" : ""}.</s-text>
          {d.rows.length === 0 ? <s-paragraph>No images here.</s-paragraph> : null}
          {d.rows.map((row) => (
            <ImageRow key={row.mediaId} row={row} aiReady={d.aiReady} />
          ))}
        </s-stack>
      </s-section>
    </s-page>
  );
}

function ImageRow({ row, aiReady }: { row: Row; aiReady: boolean }) {
  const save = useFetcher<typeof action>();
  const suggest = useFetcher<typeof action>();
  const [alt, setAlt] = useState(row.alt);
  const dirty = alt !== row.alt;

  useEffect(() => {
    const next = suggest.data && "alt" in suggest.data ? suggest.data.alt : undefined;
    if (next) setAlt(next);
  }, [suggest.data]);
  useEffect(() => {
    if (save.data?.ok) shopify.toast.show("Alt text saved");
  }, [save.data]);

  const message = (save.data && !save.data.ok ? save.data.message : null) ?? (suggest.data && !suggest.data.ok ? suggest.data.message : null);
  const thumb = (() => {
    try {
      const u = new URL(row.url);
      u.searchParams.set("width", "120");
      return u.toString();
    } catch {
      return row.url;
    }
  })();

  return (
    <s-box padding="small-200" borderWidth="base" borderRadius="base">
      <s-stack direction="inline" gap="base" alignItems="start">
        <img src={thumb} alt={alt || ""} width={80} height={80} style={{ objectFit: "cover", borderRadius: 6, flexShrink: 0 }} loading="lazy" />
        <div style={{ flex: 1, minWidth: 240 }}>
          <s-stack gap="small-200">
            <s-text>
              {row.productTitle}
              {row.variant ? ` · ${row.variant}` : ""} · image {row.position + 1}
            </s-text>
            {message ? <s-text tone="critical">{message}</s-text> : null}
            <TextField
              label="Alt text"
              value={alt}
              onChange={setAlt}
              placeholder={row.template}
              details={`${alt.length}/${LIMITS.alt} characters${alt.trim() ? "" : " · missing"}`}
            />
            <s-stack direction="inline" gap="small-200">
              <s-button
                variant="primary"
                disabled={!dirty || undefined}
                loading={save.state !== "idle" || undefined}
                onClick={() => save.submit({ intent: "save", mediaId: row.mediaId, alt }, { method: "post", encType: "application/json" })}
              >
                Save
              </s-button>
              <s-button variant="tertiary" onClick={() => setAlt(row.template)}>
                Use template
              </s-button>
              {aiReady ? (
                <s-button
                  variant="tertiary"
                  loading={suggest.state !== "idle" || undefined}
                  onClick={() => suggest.submit({ intent: "suggest", mediaId: row.mediaId, productId: row.productId }, { method: "post", encType: "application/json" })}
                >
                  Describe with AI ({AI_COST.alt} credit)
                </s-button>
              ) : null}
            </s-stack>
          </s-stack>
        </div>
      </s-stack>
    </s-box>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
