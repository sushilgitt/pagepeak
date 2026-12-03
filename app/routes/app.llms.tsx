import { useEffect, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { adminContext, jsonBody, saveSettings } from "../lib/context.server";
import { LLMS_PATH, PROXY_PATH, buildLlmsTxt, clearLlmsCache, createLlmsRedirect, llmsRedirect } from "../lib/llms.server";
import { hasFeature } from "../lib/plans";
import type { LlmsSettings } from "../lib/settings";
import { storefrontUrl } from "../lib/shop.server";
import { Checkbox, TextArea, TextField } from "../components/fields";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, shop, settings } = await adminContext(request);
  const base = storefrontUrl(shop).replace(/\/$/, "");
  const [preview, redirect] = await Promise.all([
    buildLlmsTxt(admin, shop).catch((error: Error) => `Couldn't build the preview: ${error.message}`),
    llmsRedirect(admin).catch(() => null),
  ]);
  return {
    llms: settings.llms,
    allowed: hasFeature(shop.plan, "llmsTxt"),
    preview,
    redirectOk: redirect?.target === PROXY_PATH,
    redirectElsewhere: redirect && redirect.target !== PROXY_PATH ? redirect.target : null,
    llmsPath: LLMS_PATH,
    publicUrl: `${base}${LLMS_PATH}`,
    proxyUrl: `${base}${PROXY_PATH}`,
  };
};

type Body = { intent: "save"; llms: Partial<LlmsSettings> } | { intent: "redirect" };

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, shop } = await adminContext(request);
  const body = await jsonBody<Body>(request);
  if (body.intent === "redirect") {
    if (!hasFeature(shop.plan, "llmsTxt")) return { ok: false as const, message: "llms.txt is included in the Pro plan and up." };
    try {
      await createLlmsRedirect(admin);
      return { ok: true as const, message: `${LLMS_PATH} now opens your llms.txt` };
    } catch (error) {
      return { ok: false as const, message: (error as Error).message };
    }
  }
  const l = body.intent === "save" ? body.llms ?? {} : {};
  const max = Math.round(Number(l.maxProducts));
  await saveSettings(shop, {
    llms: {
      enabled: Boolean(l.enabled),
      summary: String(l.summary ?? "").trim().slice(0, 1000),
      includeProducts: Boolean(l.includeProducts),
      includeCollections: Boolean(l.includeCollections),
      includePages: Boolean(l.includePages),
      includeArticles: Boolean(l.includeArticles),
      maxProducts: Number.isFinite(max) ? Math.min(Math.max(max, 1), 1000) : 200,
    } satisfies LlmsSettings,
  });
  clearLlmsCache(shop.domain);
  return { ok: true as const, message: "llms.txt saved" };
};

export default function Llms() {
  const d = useLoaderData<typeof loader>();
  const [llms, setLlms] = useState<LlmsSettings>(d.llms);
  const [max, setMax] = useState(String(d.llms.maxProducts));
  const save = useFetcher<typeof action>();
  const redirect = useFetcher<typeof action>();
  const set = <K extends keyof LlmsSettings>(key: K, value: LlmsSettings[K]) => setLlms((l) => ({ ...l, [key]: value }));

  useEffect(() => {
    if (save.data?.ok) shopify.toast.show(save.data.message);
  }, [save.data]);
  useEffect(() => {
    if (redirect.data?.ok) shopify.toast.show(redirect.data.message);
  }, [redirect.data]);
  const error = [save.data, redirect.data].find((r) => r && !r.ok)?.message;

  return (
    <s-page heading="llms.txt">
      <s-button
        slot="primary-action"
        variant="primary"
        loading={save.state !== "idle" || undefined}
        onClick={() => save.submit({ intent: "save", llms: { ...llms, maxProducts: Number(max) } }, { method: "post", encType: "application/json" })}
      >
        Save
      </s-button>

      {error ? <s-banner tone="critical">{error}</s-banner> : null}
      {!d.allowed ? (
        <s-banner tone="info" heading="llms.txt is included in the Pro plan">
          You can set it up and preview it here; it goes live on your store once you upgrade. <s-link href="/app/plans">See plans</s-link>
        </s-banner>
      ) : null}

      <s-section heading="What it is">
        <s-paragraph>
          llms.txt is a short, readable map of your store for AI assistants such as ChatGPT, Claude and Perplexity: what
          you sell, with links to your key pages. PagePeak builds it from your catalog and keeps it up to date.
        </s-paragraph>
      </s-section>

      <s-section heading="Address">
        <s-stack gap="base">
          {d.redirectOk ? (
            <s-paragraph>
              Live at <s-link href={d.publicUrl} target="_blank">{d.publicUrl}</s-link>.
            </s-paragraph>
          ) : (
            <>
              <s-paragraph>
                It's served at <s-link href={d.proxyUrl} target="_blank">{d.proxyUrl}</s-link>. AI crawlers look for it at{" "}
                {d.publicUrl}, so add a redirect from there.
                {d.redirectElsewhere ? ` ${d.llmsPath} currently redirects to ${d.redirectElsewhere}; this replaces it.` : ""}
              </s-paragraph>
              <s-box>
                <s-button
                  disabled={!d.allowed || undefined}
                  loading={redirect.state !== "idle" || undefined}
                  onClick={() => redirect.submit({ intent: "redirect" }, { method: "post", encType: "application/json" })}
                >
                  Add the {d.llmsPath} redirect
                </s-button>
              </s-box>
            </>
          )}
        </s-stack>
      </s-section>

      <s-section heading="Content">
        <s-stack gap="base">
          <Checkbox label="Publish llms.txt" checked={llms.enabled} onChange={(v) => set("enabled", v)} />
          <TextArea
            label="About your store"
            value={llms.summary}
            onChange={(v) => set("summary", v)}
            rows={3}
            details="One paragraph: what you sell and for whom. Empty uses your store description."
          />
          <Checkbox label="Collections" checked={llms.includeCollections} onChange={(v) => set("includeCollections", v)} />
          <Checkbox label="Products" checked={llms.includeProducts} onChange={(v) => set("includeProducts", v)} />
          {llms.includeProducts ? (
            <TextField label="Most products to list" value={max} onChange={setMax} details="The most recently updated active products, up to 1000." />
          ) : null}
          <Checkbox label="Pages" checked={llms.includePages} onChange={(v) => set("includePages", v)} />
          <Checkbox label="Blog posts" checked={llms.includeArticles} onChange={(v) => set("includeArticles", v)} />
        </s-stack>
      </s-section>

      <s-section heading="Preview">
        <s-stack gap="small-200">
          <s-text color="subdued">As last saved. Changes to your catalog show within an hour.</s-text>
          <pre style={{ whiteSpace: "pre-wrap", maxHeight: 480, overflow: "auto", background: "#f7f7f7", padding: 12, borderRadius: 8, fontSize: 12 }}>
            {d.preview}
          </pre>
        </s-stack>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
