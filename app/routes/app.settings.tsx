import { useEffect, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { adminContext, jsonBody, saveSettings } from "../lib/context.server";
import { aiConfigured } from "../lib/ai.server";
import { DEFAULT_SETTINGS, type MetaTemplates } from "../lib/settings";
import { LIMITS, PLACEHOLDERS, renderTemplate } from "../lib/templates";
import { Checkbox, Grid, Select, TextArea, TextField } from "../components/fields";

const LANGUAGES = [
  { value: "auto", label: "Same as each item" },
  { value: "en", label: "English" },
  { value: "es", label: "Spanish" },
  { value: "fr", label: "French" },
  { value: "de", label: "German" },
  { value: "it", label: "Italian" },
  { value: "pt", label: "Portuguese" },
  { value: "nl", label: "Dutch" },
  { value: "ja", label: "Japanese" },
];

const TEMPLATE_FIELDS: { key: keyof MetaTemplates; label: string; kind: "title" | "description" | "alt" }[] = [
  { key: "productTitle", label: "Product SEO title", kind: "title" },
  { key: "productDescription", label: "Product meta description", kind: "description" },
  { key: "collectionTitle", label: "Collection SEO title", kind: "title" },
  { key: "collectionDescription", label: "Collection meta description", kind: "description" },
  { key: "pageTitle", label: "Page SEO title", kind: "title" },
  { key: "pageDescription", label: "Page meta description", kind: "description" },
  { key: "articleTitle", label: "Blog post SEO title", kind: "title" },
  { key: "articleDescription", label: "Blog post meta description", kind: "description" },
  { key: "altText", label: "Image alt text", kind: "alt" },
];

const SAMPLE = {
  title: "Organic Cotton Tee",
  vendor: "Acme",
  type: "T-Shirts",
  price: "$29.00",
  description: "A soft, breathable everyday tee made from 100% organic cotton.",
  variant: "Navy / M",
  blog: "News",
};

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop, settings } = await adminContext(request);
  return {
    privacyUrl: `${(process.env.SHOPIFY_APP_URL ?? "").replace(/\/$/, "")}/privacy`,
    shopName: shop.name ?? shop.domain,
    // Never send the password back; only whether one is set.
    hasPassword: Boolean(settings.storefrontPassword),
    aiLanguage: settings.aiLanguage,
    aiTone: settings.aiTone,
    brandKeywords: settings.brandKeywords,
    templates: settings.templates,
    autoMeta: settings.autoMeta,
    autoAlt: settings.autoAlt,
    autoMode: settings.autoMode,
    aiReady: aiConfigured(),
  };
};

type Body = {
  storefrontPassword?: string;
  clearPassword?: boolean;
  aiLanguage?: string;
  aiTone?: string;
  brandKeywords?: string;
  templates?: Partial<Record<keyof MetaTemplates, string>>;
  autoMeta?: boolean;
  autoAlt?: boolean;
  autoMode?: string;
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop } = await adminContext(request);
  const body = await jsonBody<Body>(request);
  const templates: Partial<MetaTemplates> = {};
  for (const { key } of TEMPLATE_FIELDS) {
    const value = body.templates?.[key];
    // An emptied template falls back to the default rather than writing nothing.
    if (typeof value === "string") templates[key] = value.trim().slice(0, 300) || DEFAULT_SETTINGS.templates[key];
  }
  const patch: Record<string, unknown> = {
    aiLanguage: LANGUAGES.some((l) => l.value === body.aiLanguage) ? body.aiLanguage : "auto",
    aiTone: String(body.aiTone ?? "").slice(0, 200),
    brandKeywords: String(body.brandKeywords ?? "").slice(0, 1000),
    templates,
    autoMeta: Boolean(body.autoMeta),
    autoAlt: Boolean(body.autoAlt),
    autoMode: body.autoMode === "ai" ? "ai" : "template",
  };
  if (body.clearPassword) patch.storefrontPassword = null;
  else if (body.storefrontPassword?.trim()) patch.storefrontPassword = body.storefrontPassword.trim();
  await saveSettings(shop, patch);
  return { ok: true };
};

export default function Settings() {
  const data = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const [password, setPassword] = useState("");
  const [aiLanguage, setAiLanguage] = useState(data.aiLanguage);
  const [aiTone, setAiTone] = useState(data.aiTone);
  const [brandKeywords, setBrandKeywords] = useState(data.brandKeywords);
  const [templates, setTemplates] = useState<MetaTemplates>(data.templates);
  const [autoMeta, setAutoMeta] = useState(data.autoMeta);
  const [autoAlt, setAutoAlt] = useState(data.autoAlt);
  const [autoMode, setAutoMode] = useState(data.autoMode);
  const saving = fetcher.state !== "idle";

  useEffect(() => {
    if (fetcher.data?.ok) {
      shopify.toast.show("Settings saved");
      setPassword("");
    }
  }, [fetcher.data]);

  const save = (extra: Partial<Body> = {}) =>
    fetcher.submit(
      { storefrontPassword: password, aiLanguage, aiTone, brandKeywords, templates, autoMeta, autoAlt, autoMode, ...extra },
      { method: "post", encType: "application/json" },
    );

  return (
    <s-page heading="Settings">
      <s-button slot="primary-action" variant="primary" onClick={() => save()} loading={saving || undefined}>
        Save
      </s-button>

      <s-section heading="Storefront access">
        <s-stack gap="base">
          <s-paragraph>
            Audits read your live storefront. If your store is password protected (development stores, pre-launch), enter
            the storefront password so PagePeak can read your pages.
          </s-paragraph>
          <TextField
            label="Storefront password"
            type="password"
            value={password}
            onChange={setPassword}
            details={data.hasPassword ? "A password is saved. Enter a new one to replace it." : undefined}
          />
          {data.hasPassword ? (
            <s-box>
              <s-button variant="tertiary" tone="critical" onClick={() => save({ clearPassword: true })}>
                Remove saved password
              </s-button>
            </s-box>
          ) : null}
        </s-stack>
      </s-section>

      <div id="templates">
        <s-section heading="Meta templates">
          <s-stack gap="base">
            <s-paragraph>
              Templates fill SEO titles, descriptions and alt text without AI. Placeholders:{" "}
              {PLACEHOLDERS.map((p) => `{{${p.key}}}`).join(" ")}. Empty placeholders and their separators are dropped.
            </s-paragraph>
            {TEMPLATE_FIELDS.map((field) => {
              const preview = renderTemplate(templates[field.key], { ...SAMPLE, shop: data.shopName }, LIMITS[field.kind]);
              return (
                <TextField
                  key={field.key}
                  label={field.label}
                  value={templates[field.key]}
                  onChange={(value) => setTemplates((t) => ({ ...t, [field.key]: value }))}
                  details={`Example: ${preview || "(empty)"}`}
                />
              );
            })}
          </s-stack>
        </s-section>
      </div>

      <s-section heading="Automation">
        <s-stack gap="base">
          <s-paragraph>When you add a new product, PagePeak can fill in what's missing. It never replaces text you wrote.</s-paragraph>
          <Checkbox label="Fill SEO title and meta description of new products" checked={autoMeta} onChange={setAutoMeta} />
          <Checkbox label="Fill alt text of new product images" checked={autoAlt} onChange={setAutoAlt} />
          <Select
            label="Write with"
            value={autoMode}
            onChange={(v) => setAutoMode(v === "ai" ? "ai" : "template")}
            options={[
              { value: "template", label: "Templates (free)" },
              { value: "ai", label: "AI (uses credits; falls back to templates when they run out)" },
            ]}
            details={autoMode === "ai" && !data.aiReady ? "AI writing isn't available right now, so templates will be used." : undefined}
          />
        </s-stack>
      </s-section>

      <s-section heading="AI writing">
        <s-stack gap="base">
          <Grid>
            <Select label="Language" value={aiLanguage} onChange={setAiLanguage} options={LANGUAGES} />
            <TextField label="Tone of voice" value={aiTone} onChange={setAiTone} placeholder="clear, friendly and persuasive" />
          </Grid>
          <TextArea
            label="Brand keywords"
            value={brandKeywords}
            onChange={setBrandKeywords}
            details="Terms the AI should work in where they fit naturally, comma separated."
            rows={3}
          />
        </s-stack>
      </s-section>

      <s-section heading="Privacy">
        <s-paragraph>
          PagePeak doesn't access your customers or orders. Read what it stores and how to have it deleted in the{" "}
          <s-link href={data.privacyUrl} target="_blank">
            privacy policy
          </s-link>
          .
        </s-paragraph>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
