import { useEffect, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Form, useFetcher, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import prisma from "../db.server";
import { adminContext, jsonBody, saveSettings } from "../lib/context.server";
import { listProductImages } from "../lib/alt.server";
import {
  BACKUP_PREFIX,
  COMPRESS_JOB,
  RENAME_JOB,
  RESTORE_JOB,
  RESTORABLE,
  activeImageJob,
  latestBackups,
  targetFilename,
} from "../lib/images.server";
import { COMPRESSIBLE, QUALITIES, filenameOf, formatBytes, savedRatio, type Quality } from "../lib/images";
import { enqueue, jobView } from "../lib/jobs.server";
import { usageFor } from "../lib/usage.server";
import { Select, TextField } from "../components/fields";
import { JobProgress } from "../components/JobProgress";

const PRODUCTS_SHOWN = 50;

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, shop, settings } = await adminContext(request);
  const q = new URL(request.url).searchParams.get("q")?.trim() ?? "";
  const shopName = shop.name ?? shop.domain;
  const [images, job, usage, totals] = await Promise.all([
    listProductImages(admin, { limit: PRODUCTS_SHOWN, search: q || undefined }),
    activeImageJob(shop.id),
    usageFor(shop),
    prisma.imageBackup.aggregate({ where: { shopId: shop.id, status: "compressed" }, _count: true, _sum: { bytesBefore: true, bytesAfter: true } }),
  ]);
  const backups = await latestBackups(
    shop.id,
    images.map((i) => i.mediaId),
  );
  const left = usage.left("images");
  return {
    q,
    job: jobView(job),
    creditsLeft: Number.isFinite(left) ? left : null,
    settings: settings.images,
    backupPrefix: BACKUP_PREFIX,
    compressedCount: totals._count,
    savedBytes: (totals._sum.bytesBefore ?? 0) - (totals._sum.bytesAfter ?? 0),
    rows: images.map((image) => {
      const last = backups.get(image.mediaId);
      return {
        mediaId: image.mediaId,
        title: image.productTitle,
        position: image.position,
        url: image.url,
        filename: filenameOf(image.url),
        seoName: targetFilename(image, settings, shopName),
        size: image.fileSize,
        compressible: Boolean(image.mimeType && COMPRESSIBLE.includes(image.mimeType)),
        status: last?.status ?? null,
        before: last?.bytesBefore ?? null,
        after: last?.bytesAfter ?? null,
        restorable: Boolean(last && RESTORABLE.includes(last.status) && last.backupFileId),
      };
    }),
  };
};

type Body =
  | { intent: "compress"; mediaIds: string[] }
  | { intent: "restore"; mediaIds: string[] }
  | { intent: "rename" }
  | { intent: "settings"; quality: string; maxSize: string; filenameTemplate: string };

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop } = await adminContext(request);
  const body = await jsonBody<Body>(request);
  if (body.intent === "settings") {
    const size = Math.round(Number(body.maxSize));
    await saveSettings(shop, {
      images: {
        quality: QUALITIES.includes(body.quality as Quality) ? body.quality : "balanced",
        maxSize: Number.isFinite(size) && size >= 0 ? Math.min(size, 5000) : 2048,
        filenameTemplate: String(body.filenameTemplate ?? "").trim().slice(0, 200) || "{{title}} {{variant}}",
      },
    });
    return { ok: true as const, message: "Settings saved" };
  }
  if (await activeImageJob(shop.id)) return { ok: false as const, message: "An image job is already running. Wait for it to finish." };
  const ids = (v: unknown) => (Array.isArray(v) ? v.map(String).filter((id) => /^gid:\/\/shopify\/MediaImage\/\d+$/.test(id)).slice(0, 5000) : []);
  if (body.intent === "compress") {
    if ((await usageFor(shop)).left("images") < 1) return { ok: false as const, message: "You've used this period's image compressions. Upgrade for more." };
    return { ok: true as const, job: jobView(await enqueue(shop.id, COMPRESS_JOB, { mediaIds: ids(body.mediaIds) })) };
  }
  if (body.intent === "restore") return { ok: true as const, job: jobView(await enqueue(shop.id, RESTORE_JOB, { mediaIds: ids(body.mediaIds) })) };
  if (body.intent === "rename") return { ok: true as const, job: jobView(await enqueue(shop.id, RENAME_JOB, {})) };
  return { ok: false as const, message: "Unknown action" };
};

export default function Images() {
  const d = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const job = (fetcher.data && "job" in fetcher.data ? fetcher.data.job : null) ?? d.job;
  const running = Boolean(job && ["QUEUED", "RUNNING"].includes(job.status));
  const [quality, setQuality] = useState<string>(d.settings.quality);
  const [maxSize, setMaxSize] = useState(String(d.settings.maxSize));
  const [template, setTemplate] = useState(d.settings.filenameTemplate);
  const submit = (body: Body) => fetcher.submit(body, { method: "post", encType: "application/json" });

  useEffect(() => {
    const note = fetcher.data?.ok && "message" in fetcher.data ? fetcher.data.message : undefined;
    if (note) shopify.toast.show(note);
  }, [fetcher.data]);
  const error = fetcher.data && !fetcher.data.ok ? fetcher.data.message : null;
  const anyRestorable = d.rows.some((r) => r.restorable) || d.compressedCount > 0;
  const toRename = d.rows.filter((r) => r.seoName && r.seoName !== r.filename).length;

  return (
    <s-page heading="Images">
      {error ? <s-banner tone="critical">{error}</s-banner> : null}
      <JobProgress job={job} label="Image job" />

      <s-section heading="Compression">
        <s-stack gap="base">
          <s-paragraph>
            Smaller images load faster, which helps both shoppers and rankings. PagePeak re-encodes JPEG, PNG and WebP
            product images in their own format and keeps each original in your Files (named {d.backupPrefix}…), so you can
            restore it at any time.
          </s-paragraph>
          <s-text>
            {d.compressedCount} images compressed, {formatBytes(d.savedBytes)} saved.
            {d.creditsLeft !== null ? ` ${d.creditsLeft} compressions left this period.` : ""}
          </s-text>
          <s-stack direction="inline" gap="small-200">
            <s-button variant="primary" disabled={running || undefined} onClick={() => submit({ intent: "compress", mediaIds: [] })}>
              Compress all product images
            </s-button>
            <s-button disabled={running || !anyRestorable || undefined} onClick={() => submit({ intent: "restore", mediaIds: [] })}>
              Restore all originals
            </s-button>
          </s-stack>
        </s-stack>
      </s-section>

      <s-section heading="Settings">
        <s-stack gap="base">
          <s-stack direction="inline" gap="base" alignItems="end">
            <Select
              label="Quality"
              value={quality}
              onChange={setQuality}
              options={[
                { value: "light", label: "Light: looks identical" },
                { value: "balanced", label: "Balanced (recommended)" },
                { value: "strong", label: "Strong: smallest files" },
              ]}
            />
            <TextField label="Largest side (px)" value={maxSize} onChange={setMaxSize} details="Bigger images are scaled down. 0 keeps the size." />
          </s-stack>
          <TextField
            label="SEO file name template"
            value={template}
            onChange={setTemplate}
            details="Placeholders: {{title}} {{variant}} {{vendor}} {{type}} {{shop}}. Names become lowercase-with-hyphens and keep their extension."
          />
          <s-stack direction="inline" gap="small-200">
            <s-button onClick={() => submit({ intent: "settings", quality, maxSize, filenameTemplate: template })}>Save settings</s-button>
            <s-button disabled={running || !toRename || undefined} onClick={() => submit({ intent: "rename" })}>
              Rename all images to SEO file names
            </s-button>
          </s-stack>
          <s-text color="subdued">Renaming uses the saved template.</s-text>
        </s-stack>
      </s-section>

      <s-section heading="Product images">
        <s-stack gap="base">
          <Form method="get">
            <s-stack direction="inline" gap="small-200" alignItems="end">
              <s-search-field name="q" label="Search products" labelAccessibilityVisibility="exclusive" defaultValue={d.q} placeholder="Search products" />
              <s-button type="submit">Search</s-button>
            </s-stack>
          </Form>
          <s-text color="subdued">Images of the {PRODUCTS_SHOWN} most recently updated products{d.q ? " matching your search" : ""}.</s-text>
          {d.rows.length === 0 ? <s-paragraph>No images here.</s-paragraph> : null}
          {d.rows.length ? (
            <s-table>
              <s-table-header-row>
                <s-table-header listSlot="primary">Image</s-table-header>
                <s-table-header>Size</s-table-header>
                <s-table-header>Status</s-table-header>
                <s-table-header />
              </s-table-header-row>
              <s-table-body>
                {d.rows.map((row) => (
                  <s-table-row key={row.mediaId}>
                    <s-table-cell>
                      <s-stack direction="inline" gap="small-200" alignItems="center">
                        <img src={thumb(row.url)} alt="" width={40} height={40} style={{ objectFit: "cover", borderRadius: 4 }} loading="lazy" />
                        <s-stack gap="small-100">
                          <s-text>
                            {row.title} · image {row.position + 1}
                          </s-text>
                          <s-text color="subdued">
                            {row.filename}
                            {row.seoName && row.seoName !== row.filename ? ` → ${row.seoName}` : ""}
                          </s-text>
                        </s-stack>
                      </s-stack>
                    </s-table-cell>
                    <s-table-cell>
                      {row.status === "compressed" && row.before && row.after
                        ? `${formatBytes(row.before)} → ${formatBytes(row.after)} (−${Math.round(savedRatio(row.before, row.after) * 100)}%)`
                        : formatBytes(row.size)}
                    </s-table-cell>
                    <s-table-cell>
                      <StatusBadge status={row.status} compressible={row.compressible} />
                    </s-table-cell>
                    <s-table-cell>
                      {row.restorable ? (
                        <s-button variant="tertiary" disabled={running || undefined} onClick={() => submit({ intent: "restore", mediaIds: [row.mediaId] })}>
                          Restore
                        </s-button>
                      ) : row.compressible && row.status !== "skipped" ? (
                        <s-button variant="tertiary" disabled={running || undefined} onClick={() => submit({ intent: "compress", mediaIds: [row.mediaId] })}>
                          Compress
                        </s-button>
                      ) : null}
                    </s-table-cell>
                  </s-table-row>
                ))}
              </s-table-body>
            </s-table>
          ) : null}
        </s-stack>
      </s-section>
    </s-page>
  );
}

function StatusBadge({ status, compressible }: { status: string | null; compressible: boolean }) {
  if (!compressible) return <s-badge>Format left as is</s-badge>;
  if (status === "compressed") return <s-badge tone="success">Compressed</s-badge>;
  if (status === "pending") return <s-badge tone="warning">Interrupted: restore it</s-badge>;
  if (status === "restored") return <s-badge>Original restored</s-badge>;
  if (status === "skipped") return <s-badge>Already optimized</s-badge>;
  return <s-badge tone="info">Not compressed</s-badge>;
}

function thumb(url: string) {
  try {
    const u = new URL(url);
    u.searchParams.set("width", "80");
    return u.toString();
  } catch {
    return url;
  }
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
