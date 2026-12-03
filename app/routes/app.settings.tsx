import { useEffect, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { adminContext, jsonBody, saveSettings } from "../lib/context.server";
import { Grid, Select, TextArea, TextField } from "../components/fields";

const LANGUAGES = [
  { value: "auto", label: "Store's primary language" },
  { value: "en", label: "English" },
  { value: "es", label: "Spanish" },
  { value: "fr", label: "French" },
  { value: "de", label: "German" },
  { value: "it", label: "Italian" },
  { value: "pt", label: "Portuguese" },
  { value: "nl", label: "Dutch" },
  { value: "ja", label: "Japanese" },
];

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { settings } = await adminContext(request);
  return {
    // Never send the password back to the browser; only whether one is set.
    hasPassword: Boolean(settings.storefrontPassword),
    aiLanguage: settings.aiLanguage,
    aiTone: settings.aiTone,
    brandKeywords: settings.brandKeywords,
  };
};

type Body = { storefrontPassword?: string; clearPassword?: boolean; aiLanguage?: string; aiTone?: string; brandKeywords?: string };

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop } = await adminContext(request);
  const body = await jsonBody<Body>(request);
  const patch: Record<string, unknown> = {
    aiLanguage: LANGUAGES.some((l) => l.value === body.aiLanguage) ? body.aiLanguage : "auto",
    aiTone: String(body.aiTone ?? "").slice(0, 200),
    brandKeywords: String(body.brandKeywords ?? "").slice(0, 1000),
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
  const saving = fetcher.state !== "idle";

  useEffect(() => {
    if (fetcher.data?.ok) {
      shopify.toast.show("Settings saved");
      setPassword("");
    }
  }, [fetcher.data]);

  const save = (extra: Partial<Body> = {}) =>
    fetcher.submit({ storefrontPassword: password, aiLanguage, aiTone, brandKeywords, ...extra }, { method: "post", encType: "application/json" });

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
            details="Terms AI should work in naturally where they fit, comma separated."
            rows={3}
          />
        </s-stack>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
