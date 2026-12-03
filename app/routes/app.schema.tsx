import { useEffect, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { adminContext, jsonBody, saveSettings } from "../lib/context.server";
import { embedLink, embedStatus } from "../lib/publish.server";
import { hasFeature } from "../lib/plans";
import { BUSINESS_TYPES, cleanSchema, type SchemaSettings } from "../lib/settings";
import { storefrontUrl } from "../lib/shop.server";
import { Checkbox, Grid, Select, TextArea, TextField } from "../components/fields";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, shop, settings } = await adminContext(request);
  const embed = await embedStatus(admin);
  return {
    schema: settings.schema,
    rich: hasFeature(shop.plan, "richSchema"),
    embedOn: embed.on,
    theme: embed.theme,
    embedUrl: embedLink(shop.domain),
    testUrl: `https://search.google.com/test/rich-results?url=${encodeURIComponent(storefrontUrl(shop))}`,
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop } = await adminContext(request);
  const body = await jsonBody<{ schema?: Partial<SchemaSettings> }>(request);
  // The layout loader republishes the storefront config after this action.
  await saveSettings(shop, { schema: cleanSchema(body.schema) });
  return { ok: true };
};

const TYPES: { key: keyof SchemaSettings; label: string; details: string; rich?: boolean }[] = [
  { key: "organization", label: "Organization", details: "Your brand name, logo and social profiles, on the home page." },
  { key: "website", label: "Website search", details: "Lets search engines offer a search box for your store." },
  { key: "breadcrumbs", label: "Breadcrumbs", details: "The page path shown under your result in Google." },
  { key: "product", label: "Product", details: "Price, availability, brand, SKU/GTIN and review stars.", rich: true },
  { key: "collection", label: "Collection", details: "The products listed on collection pages.", rich: true },
  { key: "article", label: "Blog post", details: "Headline, author, dates and image of blog posts.", rich: true },
  { key: "faq", label: "FAQ", details: "The questions you write on the FAQs page.", rich: true },
  { key: "localBusiness", label: "Local business", details: "Address, phone and opening hours of a physical store.", rich: true },
];

export default function StructuredData() {
  const d = useLoaderData<typeof loader>();
  const [schema, setSchema] = useState<SchemaSettings>(d.schema);
  const fetcher = useFetcher<typeof action>();
  useEffect(() => {
    if (fetcher.data?.ok) shopify.toast.show("Structured data saved");
  }, [fetcher.data]);

  const set = <K extends keyof SchemaSettings>(key: K, value: SchemaSettings[K]) => setSchema((s) => ({ ...s, [key]: value }));
  const setBusiness = <K extends keyof SchemaSettings["business"]>(key: K, value: SchemaSettings["business"][K]) =>
    setSchema((s) => ({ ...s, business: { ...s.business, [key]: value } }));

  return (
    <s-page heading="Structured data">
      <s-button
        slot="primary-action"
        variant="primary"
        loading={fetcher.state !== "idle" || undefined}
        onClick={() => fetcher.submit({ schema }, { method: "post", encType: "application/json" })}
      >
        Save
      </s-button>

      {d.embedOn === false ? (
        <s-banner tone="warning" heading="Switch on the PagePeak embed">
          <s-stack gap="small-200">
            <s-paragraph>
              Structured data is added to your store by the PagePeak SEO app embed{d.theme ? ` in your theme "${d.theme}"` : ""}. It's off
              right now, so search engines don't see any of it.
            </s-paragraph>
            <s-box>
              <s-button href={d.embedUrl} target="_blank">
                Open theme editor
              </s-button>
            </s-box>
          </s-stack>
        </s-banner>
      ) : d.embedOn ? (
        <s-banner tone="success">
          The embed is on. <s-link href={d.testUrl} target="_blank">Test your store with Google's Rich Results Test</s-link>.
        </s-banner>
      ) : (
        <s-banner tone="info">
          We couldn't check your theme. Make sure the PagePeak SEO embed is on in{" "}
          <s-link href={d.embedUrl} target="_blank">
            the theme editor
          </s-link>
          .
        </s-banner>
      )}

      <s-section heading="What to add">
        <s-stack gap="base">
          <s-paragraph>
            Structured data (JSON-LD) tells search engines and AI assistants exactly what a page is about: a product with
            a price, a blog post with an author. It can earn rich results such as stars and prices in Google.
          </s-paragraph>
          {TYPES.map((type) => {
            const locked = Boolean(type.rich && !d.rich);
            return (
              <Checkbox
                key={type.key}
                label={`${type.label}${locked ? " (Pro)" : ""}`}
                details={type.details}
                checked={Boolean(schema[type.key]) && !locked}
                disabled={locked}
                onChange={(value) => set(type.key, value as never)}
              />
            );
          })}
          {!d.rich ? <s-link href="/app/plans">Upgrade to add Product, Collection, Blog post, FAQ and Local business data</s-link> : null}
        </s-stack>
      </s-section>

      <s-section heading="Brand">
        <s-stack gap="base">
          <TextField
            label="Logo URL"
            value={schema.logo}
            onChange={(v) => set("logo", v)}
            placeholder="https://"
            details="Leave empty to use the logo from your store's brand settings. At least 112px wide."
          />
          <TextArea
            label="Social profiles"
            value={schema.sameAs.join("\n")}
            onChange={(v) => set("sameAs", v.split("\n"))}
            rows={4}
            details="One URL per line: Instagram, Facebook, TikTok, YouTube…"
          />
        </s-stack>
      </s-section>

      {schema.localBusiness && d.rich ? (
        <s-section heading="Local business">
          <s-stack gap="base">
            <Grid>
              <Select
                label="Business type"
                value={schema.business.type}
                onChange={(v) => setBusiness("type", v)}
                options={BUSINESS_TYPES.map((v) => ({ value: v, label: v.replace(/([a-z])([A-Z])/g, "$1 $2") }))}
              />
              <TextField label="Phone" value={schema.business.phone} onChange={(v) => setBusiness("phone", v)} />
              <TextField
                label="Street address"
                value={schema.business.street}
                onChange={(v) => setBusiness("street", v)}
                details={schema.business.street.trim() ? undefined : "Required: without it, local business data isn't added."}
              />
              <TextField label="City" value={schema.business.city} onChange={(v) => setBusiness("city", v)} />
              <TextField label="State or region" value={schema.business.region} onChange={(v) => setBusiness("region", v)} />
              <TextField label="Postal code" value={schema.business.postalCode} onChange={(v) => setBusiness("postalCode", v)} />
              <TextField label="Country code" value={schema.business.country} onChange={(v) => setBusiness("country", v)} placeholder="US" />
              <TextField label="Price range" value={schema.business.priceRange} onChange={(v) => setBusiness("priceRange", v)} placeholder="$$" />
            </Grid>
            <TextArea
              label="Opening hours"
              value={schema.business.openingHours.join("\n")}
              onChange={(v) => setBusiness("openingHours", v.split("\n"))}
              rows={3}
              details="One per line, e.g. Mo-Fr 09:00-18:00"
            />
          </s-stack>
        </s-section>
      ) : null}

      <s-section heading="If your theme adds product data too">
        <s-paragraph>
          Many themes already output basic Product data. Search engines read both; PagePeak's is more complete (an offer
          per variant, GTIN, review stars). If the Rich Results Test shows two Product items, turn off Product here or
          remove the theme's own structured data.
        </s-paragraph>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
