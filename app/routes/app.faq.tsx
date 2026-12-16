import { useEffect, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Form, useFetcher, useLoaderData, useSearchParams } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { blockLink } from "../lib/publish.server";
import { adminContext, jsonBody } from "../lib/context.server";
import { AiError, aiConfigured } from "../lib/ai.server";
import { ensureFaqDefinitions, FAQ_MAX, generateFaqs, readFaqs, saveFaqs, type Faq } from "../lib/faq.server";
import { getResources } from "../lib/meta.server";
import { AI_COST, hasFeature } from "../lib/plans";
import { searchResources, type ResourceType } from "../lib/resources.server";
import { LimitError } from "../lib/usage.server";
import { TextArea, TextField } from "../components/fields";

const TYPES: { id: ResourceType; label: string }[] = [
  { id: "product", label: "Products" },
  { id: "collection", label: "Collections" },
  { id: "page", label: "Pages" },
  { id: "article", label: "Blog posts" },
];
const typeFrom = (value: unknown): ResourceType => TYPES.find((t) => t.id === value)?.id ?? "product";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, shop, settings } = await adminContext(request);
  const params = new URL(request.url).searchParams;
  const type = typeFrom(params.get("type"));
  const q = params.get("q")?.trim() ?? "";
  const id = params.get("id");
  // Makes FAQs readable by the theme block on stores that saved them before this existed.
  await ensureFaqDefinitions(admin);
  const [items, selected] = await Promise.all([
    searchResources(admin, type, q, 100),
    id ? getResources(admin, [id]).then(async ([r]) => (r ? { id: r.id, title: r.title, faqs: await readFaqs(admin, r.id) } : null)) : null,
  ]);
  return {
    faqBlockUrl: blockLink(shop.domain, "faq"),
    type,
    q,
    items: items.map((r) => ({ id: r.id, title: r.title })),
    selected,
    aiReady: aiConfigured(),
    faqMax: FAQ_MAX,
    // FAQ structured data is a paid type; the FAQ theme block works on every plan.
    schemaOn: hasFeature(shop.plan, "richSchema") && settings.schema.faq,
  };
};

type Body = { intent: "save"; id: string; faqs: Faq[] } | { intent: "generate"; id: string };

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, shop } = await adminContext(request);
  const body = await jsonBody<Body>(request);
  const id = String(body.id ?? "");
  if (!/^gid:\/\/shopify\/(Product|Collection|Page|Article)\/\d+$/.test(id)) return { ok: false as const, message: "Choose an item first." };

  if (body.intent === "save") {
    try {
      const faqs = await saveFaqs(admin, id, body.faqs);
      return { ok: true as const, saved: faqs.length };
    } catch (error) {
      return { ok: false as const, message: (error as Error).message };
    }
  }
  if (body.intent === "generate") {
    const [resource] = await getResources(admin, [id]);
    if (!resource) return { ok: false as const, message: "Item not found." };
    try {
      return { ok: true as const, faqs: await generateFaqs(shop, resource) };
    } catch (error) {
      if (error instanceof LimitError || error instanceof AiError) return { ok: false as const, message: error.message };
      throw error;
    }
  }
  return { ok: false as const, message: "Unknown action" };
};

export default function Faqs() {
  const d = useLoaderData<typeof loader>();
  const [params, setParams] = useSearchParams();

  const go = (changes: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(changes)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    setParams(next);
  };

  return (
    <s-page heading="FAQs">
      <s-stack gap="base">
        <s-paragraph>
          Answer the questions shoppers ask about a product or page. FAQs show on your store through the "FAQ (PagePeak)"
          theme block, and as FAQ structured data that search engines and AI assistants read.
        </s-paragraph>
        <s-banner tone="info" heading="Show FAQs on your product pages">
          <s-stack gap="small-200">
            <s-paragraph>
              Add the "FAQ (PagePeak)" block once and every product shows its own FAQs. The button opens the theme editor with the
              block added to your product page's main section. Drag it where you want it (below the description works well), then
              click Save. Products without FAQs show nothing. For pages, add the block to the page template the same way.
            </s-paragraph>
            <s-box>
              <s-button href={d.faqBlockUrl} target="_blank">
                Add FAQ block to product pages
              </s-button>
            </s-box>
          </s-stack>
        </s-banner>
        {!d.schemaOn ? (
          <s-banner tone="info">
            FAQ structured data is off: it's included in the Pro plan and switched on under{" "}
            <s-link href="/app/schema">Structured data</s-link>. The theme block shows your FAQs on every plan.
          </s-banner>
        ) : null}
        <s-stack direction="inline" gap="small-200">
          {TYPES.map((t) => (
            <s-button key={t.id} variant={d.type === t.id ? "secondary" : "tertiary"} onClick={() => go({ type: t.id, q: null, id: null })}>
              {t.label}
            </s-button>
          ))}
        </s-stack>
      </s-stack>

      {d.selected ? <Editor key={d.selected.id} item={d.selected} aiReady={d.aiReady} max={d.faqMax} onClose={() => go({ id: null })} /> : null}

      <s-section heading={TYPES.find((t) => t.id === d.type)!.label}>
        <s-stack gap="base">
          <Form method="get">
            <input type="hidden" name="type" value={d.type} />
            <s-stack direction="inline" gap="small-200" alignItems="end">
              <s-search-field name="q" label="Search by title" labelAccessibilityVisibility="exclusive" defaultValue={d.q} placeholder="Search by title" />
              <s-button type="submit">Search</s-button>
            </s-stack>
          </Form>
          {d.items.length === 0 ? <s-paragraph>Nothing here.</s-paragraph> : null}
          {d.items.map((item) => (
            <s-stack key={item.id} direction="inline" gap="base" alignItems="center">
              <s-text>{item.title}</s-text>
              <s-button variant="tertiary" onClick={() => go({ id: item.id })}>
                Edit FAQs
              </s-button>
            </s-stack>
          ))}
        </s-stack>
      </s-section>
    </s-page>
  );
}

function Editor({ item, aiReady, max, onClose }: { item: { id: string; title: string; faqs: Faq[] }; aiReady: boolean; max: number; onClose: () => void }) {
  const [faqs, setFaqs] = useState<Faq[]>(item.faqs.length ? item.faqs : [{ q: "", a: "" }]);
  const save = useFetcher<typeof action>();
  const generate = useFetcher<typeof action>();

  useEffect(() => {
    const drafted = generate.data && "faqs" in generate.data ? generate.data.faqs : undefined;
    // Keep what the merchant already wrote; add the draft after it.
    if (drafted?.length) setFaqs((current) => [...current.filter((f) => f.q.trim() || f.a.trim()), ...drafted].slice(0, max));
  }, [generate.data]);
  useEffect(() => {
    if (save.data && "saved" in save.data) shopify.toast.show(save.data.saved ? `${save.data.saved} questions saved` : "FAQs removed");
  }, [save.data]);

  const update = (index: number, key: keyof Faq, value: string) => setFaqs((list) => list.map((f, i) => (i === index ? { ...f, [key]: value } : f)));
  const move = (index: number, by: number) =>
    setFaqs((list) => {
      const next = [...list];
      const [item] = next.splice(index, 1);
      next.splice(index + by, 0, item);
      return next;
    });
  const message = [save.data, generate.data].map((r) => (r && !r.ok ? r.message : null)).find(Boolean);
  const incomplete = faqs.some((f) => Boolean(f.q.trim()) !== Boolean(f.a.trim()));

  return (
    <s-section heading={`FAQs: ${item.title}`}>
      <s-stack gap="base">
        {message ? <s-banner tone="critical">{message}</s-banner> : null}
        {faqs.map((faq, index) => (
          <s-box key={index} padding="small-200" borderWidth="base" borderRadius="base">
            <s-stack gap="small-200">
              <TextField label={`Question ${index + 1}`} value={faq.q} onChange={(v) => update(index, "q", v)} />
              <TextArea label="Answer" value={faq.a} onChange={(v) => update(index, "a", v)} rows={3} />
              <s-stack direction="inline" gap="small-200">
                <s-button variant="tertiary" disabled={index === 0 || undefined} onClick={() => move(index, -1)}>
                  Move up
                </s-button>
                <s-button variant="tertiary" disabled={index === faqs.length - 1 || undefined} onClick={() => move(index, 1)}>
                  Move down
                </s-button>
                <s-button variant="tertiary" tone="critical" onClick={() => setFaqs((list) => list.filter((_, i) => i !== index))}>
                  Remove
                </s-button>
              </s-stack>
            </s-stack>
          </s-box>
        ))}
        {incomplete ? <s-text color="subdued">Questions without an answer (and answers without a question) aren't saved.</s-text> : null}
        <s-stack direction="inline" gap="small-200">
          <s-button
            variant="primary"
            loading={save.state !== "idle" || undefined}
            onClick={() => save.submit({ intent: "save", id: item.id, faqs }, { method: "post", encType: "application/json" })}
          >
            Save
          </s-button>
          <s-button disabled={faqs.length >= max || undefined} onClick={() => setFaqs((list) => [...list, { q: "", a: "" }])}>
            Add question
          </s-button>
          {aiReady ? (
            <s-button
              loading={generate.state !== "idle" || undefined}
              onClick={() => generate.submit({ intent: "generate", id: item.id }, { method: "post", encType: "application/json" })}
            >
              Draft with AI ({AI_COST.faq} credits)
            </s-button>
          ) : null}
          <s-button variant="tertiary" onClick={onClose}>
            Close
          </s-button>
        </s-stack>
      </s-stack>
    </s-section>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
