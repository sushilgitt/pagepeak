import { useEffect, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Form, useFetcher, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { adminContext, jsonBody, saveSettings } from "../lib/context.server";
import { hiddenStates, setHidden } from "../lib/indexing.server";
import { embedLink, embedStatus } from "../lib/publish.server";
import { searchResources, type ResourceType } from "../lib/resources.server";
import { storefrontUrl } from "../lib/shop.server";
import { Checkbox } from "../components/fields";

const TYPES: { value: ResourceType; label: string }[] = [
  { value: "product", label: "Products" },
  { value: "collection", label: "Collections" },
  { value: "page", label: "Pages" },
  { value: "article", label: "Blog posts" },
];

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, shop, settings } = await adminContext(request);
  const params = new URL(request.url).searchParams;
  const type = (TYPES.find((t) => t.value === params.get("type"))?.value ?? "product") as ResourceType;
  const q = params.get("q")?.trim() ?? "";
  const [resources, embed] = await Promise.all([searchResources(admin, type, q, 50), embedStatus(admin)]);
  const hidden = await hiddenStates(
    admin,
    resources.map((r) => r.id),
  );
  return {
    type,
    q,
    indexing: settings.indexing,
    embedOn: embed.on,
    embedUrl: embedLink(shop.domain),
    robotsUrl: `${storefrontUrl(shop).replace(/\/$/, "")}/robots.txt`,
    rows: resources.map((r) => ({ id: r.id, title: r.title, url: r.url, hidden: hidden.get(r.id) ?? false })),
  };
};

type Body = { intent: "settings"; search: boolean; filteredCollections: boolean; blogTags: boolean } | { intent: "hide"; id: string; hidden: boolean };

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, shop } = await adminContext(request);
  const body = await jsonBody<Body>(request);
  if (body.intent === "settings") {
    await saveSettings(shop, { indexing: { search: Boolean(body.search), filteredCollections: Boolean(body.filteredCollections), blogTags: Boolean(body.blogTags) } });
    return { ok: true as const, message: "Indexing settings saved" };
  }
  if (body.intent === "hide") {
    if (!/^gid:\/\/shopify\/(Product|Collection|Page|Article)\/\d+$/.test(String(body.id))) return { ok: false as const, message: "Unknown item." };
    await setHidden(admin, body.id, Boolean(body.hidden));
    return { ok: true as const, message: body.hidden ? "Hidden from search engines" : "Visible to search engines again" };
  }
  return { ok: false as const, message: "Unknown action" };
};

export default function Indexing() {
  const d = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const [search, setSearch] = useState(d.indexing.search);
  const [filtered, setFiltered] = useState(d.indexing.filteredCollections);
  const [blogTags, setBlogTags] = useState(d.indexing.blogTags);
  const submit = (body: Body) => fetcher.submit(body, { method: "post", encType: "application/json" });

  useEffect(() => {
    const data = fetcher.data;
    if (data?.ok && "message" in data) shopify.toast.show(data.message);
  }, [fetcher.data]);

  return (
    <s-page heading="Indexing">
      {fetcher.data && !fetcher.data.ok ? <s-banner tone="critical">{fetcher.data.message}</s-banner> : null}

      <s-section heading="Keep low-value pages out of search results">
        <s-stack gap="base">
          {d.embedOn === false ? (
            <s-banner tone="warning">
              These work through the PagePeak SEO app embed, which is off.{" "}
              <s-link href={d.embedUrl} target="_blank">
                Switch it on
              </s-link>
              .
            </s-banner>
          ) : null}
          <s-paragraph>
            Search, filter and sort pages repeat content that's already on your collection pages. Telling search engines not to
            index them ("noindex, follow") focuses Google on the pages that should rank, while still following their links.
          </s-paragraph>
          <Checkbox label="Search results pages" checked={search} onChange={setSearch} />
          <Checkbox label="Filtered and sorted collection pages" details="Collections narrowed by a filter, tag or sort order. The plain collection page stays indexed." checked={filtered} onChange={setFiltered} />
          <Checkbox label="Blog tag pages" details="Blog listings filtered by a tag." checked={blogTags} onChange={setBlogTags} />
          <s-box>
            <s-button onClick={() => submit({ intent: "settings", search, filteredCollections: filtered, blogTags })}>Save</s-button>
          </s-box>
        </s-stack>
      </s-section>

      <s-section heading="Hide individual pages">
        <s-stack gap="base">
          <s-paragraph>
            Hidden items get a noindex tag and leave your sitemap, using Shopify's own setting. Good for thank-you pages, test
            products or thin pages you don't want found.
          </s-paragraph>
          <Form method="get">
            <s-stack direction="inline" gap="small-200" alignItems="end">
              <s-select name="type" label="Type" value={d.type}>
                {TYPES.map((t) => (
                  <s-option key={t.value} value={t.value}>
                    {t.label}
                  </s-option>
                ))}
              </s-select>
              <s-search-field name="q" label="Search" labelAccessibilityVisibility="exclusive" defaultValue={d.q} placeholder="Search by title" />
              <s-button type="submit">Search</s-button>
            </s-stack>
          </Form>
          {d.rows.length ? (
            <s-table>
              <s-table-header-row>
                <s-table-header listSlot="primary">Title</s-table-header>
                <s-table-header>Search engines</s-table-header>
                <s-table-header />
              </s-table-header-row>
              <s-table-body>
                {d.rows.map((row) => (
                  <s-table-row key={row.id}>
                    <s-table-cell>{row.title}</s-table-cell>
                    <s-table-cell>{row.hidden ? <s-badge tone="warning">Hidden</s-badge> : <s-badge tone="success">Indexed</s-badge>}</s-table-cell>
                    <s-table-cell>
                      <s-button variant="tertiary" onClick={() => submit({ intent: "hide", id: row.id, hidden: !row.hidden })}>
                        {row.hidden ? "Show in search" : "Hide from search"}
                      </s-button>
                    </s-table-cell>
                  </s-table-row>
                ))}
              </s-table-body>
            </s-table>
          ) : (
            <s-paragraph>Nothing found.</s-paragraph>
          )}
        </s-stack>
      </s-section>

      <s-section heading="robots.txt">
        <s-paragraph>
          Shopify's default robots.txt already blocks carts, checkout, accounts and duplicate filter URLs.{" "}
          <s-link href={d.robotsUrl} target="_blank">
            View yours
          </s-link>
          . Changing it needs a robots.txt.liquid template in your theme (Online Store → Themes → Edit code). Apps can't edit it, and
          the noindex options above cover the usual reasons to.
        </s-paragraph>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
