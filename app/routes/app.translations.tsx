import { useEffect, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { AI_UNAVAILABLE } from "../lib/messages";
import { aiConfigured } from "../lib/ai.server";
import { adminContext, jsonBody } from "../lib/context.server";
import { activeJob, enqueue, jobView, latestJob } from "../lib/jobs.server";
import { TRANSLATE_BATCH } from "../lib/plans";
import { TRANSLATE_JOB, shopLocales } from "../lib/translate.server";
import { TRANSLATE_TYPES, type TranslateType } from "../lib/translate";
import { usageFor } from "../lib/usage.server";
import { Checkbox, Select } from "../components/fields";
import { JobProgress } from "../components/JobProgress";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, shop } = await adminContext(request);
  const [locales, job, last, usage] = await Promise.all([shopLocales(admin), activeJob(shop.id, TRANSLATE_JOB), latestJob(shop.id, TRANSLATE_JOB), usageFor(shop)]);
  const left = usage.left("ai");
  return {
    aiReady: aiConfigured(),
    aiNotice: AI_UNAVAILABLE,
    primary: locales.find((l) => l.primary)?.name ?? null,
    locales: locales.filter((l) => !l.primary).map((l) => ({ locale: l.locale, name: l.name, published: l.published })),
    job: jobView(job),
    last: last?.status === "DONE" ? (last.result as { locale?: string; found?: number; translated?: number; failed?: number; capped?: boolean }) : null,
    lastAt: last?.finishedAt?.toISOString() ?? null,
    batch: TRANSLATE_BATCH,
    creditsLeft: Number.isFinite(left) ? left : null,
  };
};

type Body = { intent: "start"; locale: string; types: string[]; includeOutdated: boolean };

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, shop } = await adminContext(request);
  const body = await jsonBody<Body>(request);
  if (body.intent !== "start") return { ok: false as const, message: "Unknown action" };
  const locales = await shopLocales(admin);
  if (!locales.some((l) => l.locale === body.locale && !l.primary)) return { ok: false as const, message: "Choose one of the store's languages." };
  const types = (Array.isArray(body.types) ? body.types : []).filter((t): t is TranslateType => (TRANSLATE_TYPES as readonly string[]).includes(t));
  if (!types.length) return { ok: false as const, message: "Choose what to translate." };
  if (await activeJob(shop.id, TRANSLATE_JOB)) return { ok: false as const, message: "A translation run is already going." };
  if ((await usageFor(shop)).left("ai") < 1 && !shop.overage) return { ok: false as const, message: "You've used this period's AI credits. Upgrade for more." };
  return { ok: true as const, job: jobView(await enqueue(shop.id, TRANSLATE_JOB, { locale: body.locale, types, includeOutdated: Boolean(body.includeOutdated) })) };
};

const LABELS: Record<TranslateType, string> = {
  product: "Product meta titles and descriptions",
  collection: "Collection meta titles and descriptions",
  page: "Page meta titles and descriptions",
  article: "Blog post meta titles and descriptions",
  alt: "Product image alt text",
};

export default function Translations() {
  const d = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const job = (fetcher.data && "job" in fetcher.data ? fetcher.data.job : null) ?? d.job;
  const running = Boolean(job && ["QUEUED", "RUNNING"].includes(job.status));
  const [locale, setLocale] = useState(d.locales[0]?.locale ?? "");
  const [types, setTypes] = useState<TranslateType[]>(["product", "collection", "alt"]);
  const [outdated, setOutdated] = useState(false);
  const toggle = (t: TranslateType, on: boolean) => setTypes((current) => (on ? [...new Set([...current, t])] : current.filter((x) => x !== t)));

  useEffect(() => {
    if (fetcher.data?.ok) shopify.toast.show("Translation started");
  }, [fetcher.data]);

  return (
    <s-page heading="Translations">
      {!d.aiReady ? <s-banner tone="warning">{d.aiNotice}</s-banner> : null}
      {fetcher.data && !fetcher.data.ok ? <s-banner tone="critical">{fetcher.data.message}</s-banner> : null}
      <JobProgress job={job} label="Translation" />
      {d.last && !running ? (
        <s-banner tone="success" heading="Last run finished">
          {d.last.translated ?? 0} texts translated into {d.locales.find((l) => l.locale === d.last!.locale)?.name ?? d.last.locale}
          {d.last.failed ? `, ${d.last.failed} skipped` : ""}.{d.last.capped ? " There's more: run it again to continue." : ""}
        </s-banner>
      ) : null}

      <s-section heading="Translate your SEO texts">
        {d.locales.length === 0 ? (
          <s-paragraph>
            Your store has only one language{d.primary ? ` (${d.primary})` : ""}. Add languages in Shopify under Settings → Languages,
            then come back to translate meta tags and alt text.
          </s-paragraph>
        ) : (
          <s-stack gap="base">
            <s-paragraph>
              Shoppers search in their own language. PagePeak translates your search engine titles, descriptions and image alt text
              into your store's other languages. Only missing translations are added, so your own translations stay as they are.
            </s-paragraph>
            <Select
              label="Language"
              value={locale}
              onChange={setLocale}
              options={d.locales.map((l) => ({ value: l.locale, label: `${l.name}${l.published ? "" : " (not published)"}` }))}
            />
            <s-stack gap="small-200">
              {TRANSLATE_TYPES.map((t) => (
                <Checkbox key={t} label={LABELS[t]} checked={types.includes(t)} onChange={(on) => toggle(t, on)} />
              ))}
            </s-stack>
            <Checkbox
              label="Also update outdated translations"
              details="Translations Shopify marks as outdated because the original text changed since."
              checked={outdated}
              onChange={setOutdated}
            />
            <s-stack direction="inline" gap="small-200" alignItems="center">
              <s-button
                variant="primary"
                disabled={!d.aiReady || running || !locale || !types.length || undefined}
                onClick={() => fetcher.submit({ intent: "start", locale, types, includeOutdated: outdated }, { method: "post", encType: "application/json" })}
              >
                Translate
              </s-button>
              <s-text color="subdued">
                1 AI credit per {d.batch} texts{d.creditsLeft !== null ? `, ${d.creditsLeft} left` : ""}. Texts left empty in your main
                language are skipped.
              </s-text>
            </s-stack>
          </s-stack>
        )}
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
