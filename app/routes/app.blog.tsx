import { useEffect, useMemo, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData, useNavigate } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { AI_UNAVAILABLE } from "../lib/messages";
import prisma from "../db.server";
import { AiError, aiConfigured } from "../lib/ai.server";
import { PRODUCTS_MAX, formatOutline, parseLocalDateTime, parseOutline, wordCount, type DraftStatus, type OutlineSection } from "../lib/blog";
import { BLOG_JOB, generateOutline, listBlogs, publishDraft, updateDraft } from "../lib/blog.server";
import { adminContext, jsonBody, saveSettings } from "../lib/context.server";
import { activeJob, enqueue, jobView, PermanentError } from "../lib/jobs.server";
import { getResources } from "../lib/meta.server";
import { AI_COST } from "../lib/plans";
import { storefrontUrl } from "../lib/shop.server";
import { LimitError, usageFor } from "../lib/usage.server";
import { Select, TextArea, TextField } from "../components/fields";
import { JobProgress } from "../components/JobProgress";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, shop, settings } = await adminContext(request);
  const params = new URL(request.url).searchParams;
  const id = params.get("id");
  const [drafts, blogs, usage] = await Promise.all([
    prisma.articleDraft.findMany({
      where: { shopId: shop.id },
      orderBy: { updatedAt: "desc" },
      take: 100,
      select: { id: true, title: true, keyword: true, status: true, updatedAt: true, publishAt: true },
    }),
    listBlogs(admin),
    usageFor(shop),
  ]);
  const draft = id ? await prisma.articleDraft.findFirst({ where: { id, shopId: shop.id } }) : null;
  const job = draft ? await activeJob(shop.id, BLOG_JOB) : null;
  const products = draft?.productIds.length ? await getResources(admin, draft.productIds) : [];
  const left = usage.left("ai");
  return {
    aiReady: aiConfigured(),
    aiNotice: AI_UNAVAILABLE,
    creditsLeft: Number.isFinite(left) ? left : null,
    cost: { outline: AI_COST.outline, article: AI_COST.article },
    keyword: params.get("keyword") ?? "",
    settings: settings.blog,
    blogs,
    storefront: storefrontUrl(shop),
    drafts: drafts.map((d) => ({ ...d, updatedAt: d.updatedAt.toISOString(), publishAt: d.publishAt?.toISOString() ?? null })),
    job: job && (job.payload as { draftId?: string }).draftId === draft?.id ? jobView(job) : null,
    draft: draft
      ? {
          id: draft.id,
          keyword: draft.keyword,
          title: draft.title,
          status: draft.status as DraftStatus,
          error: draft.error,
          outline: formatOutline((draft.outline ?? []) as OutlineSection[]),
          bodyHtml: draft.bodyHtml ?? "",
          excerpt: draft.excerpt ?? "",
          tags: draft.tags.join(", "),
          metaTitle: draft.metaTitle ?? "",
          metaDescription: draft.metaDescription ?? "",
          articleId: draft.articleId,
          articleUrl: draft.articleUrl,
          publishAt: draft.publishAt?.toISOString() ?? null,
          products: products.map((p) => ({ id: p.id, title: p.title })),
        }
      : null,
  };
};

type Edits = { title: string; keyword: string; outline?: string; bodyHtml?: string; excerpt?: string; tags?: string; metaTitle?: string; metaDescription?: string };
type Body =
  | { intent: "outline"; keyword: string; productIds: string[] }
  | ({ intent: "save"; id: string } & Edits)
  | { intent: "write"; id: string; title: string; outline: string }
  | ({ intent: "publish"; id: string; blogId: string; when: string; offset: number } & Edits)
  | { intent: "delete"; id: string }
  | { intent: "settings"; blogId: string; author: string; length: string };

const productIds = (v: unknown) =>
  (Array.isArray(v) ? v : [])
    .map(String)
    .filter((id) => /^gid:\/\/shopify\/Product\/\d+$/.test(id))
    .slice(0, PRODUCTS_MAX);

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, shop } = await adminContext(request);
  const body = await jsonBody<Body>(request);
  try {
    if (body.intent === "settings") {
      const length = Math.round(Number(body.length));
      await saveSettings(shop, {
        blog: { blogId: String(body.blogId ?? ""), author: String(body.author ?? "").trim().slice(0, 100), length: Number.isFinite(length) ? Math.min(3000, Math.max(400, length)) : 1200 },
      });
      return { ok: true as const, message: "Blog settings saved" };
    }
    if (body.intent === "outline") {
      const keyword = String(body.keyword ?? "").replace(/\s+/g, " ").trim().slice(0, 100);
      if (!keyword) return { ok: false as const, message: "Enter a keyword or topic." };
      const ids = productIds(body.productIds);
      const products = ids.length ? await getResources(admin, ids) : [];
      const plan = await generateOutline(shop, keyword, products);
      const draft = await prisma.articleDraft.create({
        data: { shopId: shop.id, keyword, productIds: ids, title: plan.title, metaTitle: plan.metaTitle, metaDescription: plan.metaDescription, outline: plan.outline, status: "outlined" },
      });
      return { ok: true as const, created: draft.id };
    }

    const draft = await prisma.articleDraft.findFirst({ where: { id: String(body.id ?? ""), shopId: shop.id } });
    if (!draft) return { ok: false as const, message: "That draft no longer exists." };

    if (body.intent === "delete") {
      await prisma.articleDraft.delete({ where: { id: draft.id } });
      return { ok: true as const, deleted: true, message: "Draft deleted" };
    }
    const applyEdits = (edits: Edits) =>
      updateDraft(draft, {
        title: edits.title,
        keyword: edits.keyword,
        outline: edits.outline === undefined ? undefined : parseOutline(edits.outline),
        bodyHtml: edits.bodyHtml,
        excerpt: edits.excerpt,
        tags: edits.tags === undefined ? undefined : edits.tags.split(","),
        metaTitle: edits.metaTitle,
        metaDescription: edits.metaDescription,
      });
    if (draft.status === "published" && (body.intent === "save" || body.intent === "publish")) {
      return { ok: false as const, message: "This article is already published. Edit it in Shopify." };
    }
    if (body.intent === "save") {
      await applyEdits(body);
      return { ok: true as const, message: "Saved" };
    }
    if (body.intent === "write") {
      if (draft.status === "published") return { ok: false as const, message: "This article is already published." };
      if (await activeJob(shop.id, BLOG_JOB)) return { ok: false as const, message: "An article is already being written. Wait for it to finish." };
      const outline = parseOutline(String(body.outline ?? ""));
      if (!outline.length) return { ok: false as const, message: "The outline is empty." };
      if ((await usageFor(shop)).left("ai") < AI_COST.article && !shop.overage) {
        return { ok: false as const, message: `Writing an article needs ${AI_COST.article} AI credits. Upgrade your plan for more.` };
      }
      await updateDraft(draft, { title: body.title, outline });
      await prisma.articleDraft.update({ where: { id: draft.id }, data: { status: "writing", error: null } });
      return { ok: true as const, job: jobView(await enqueue(shop.id, BLOG_JOB, { draftId: draft.id })) };
    }
    if (body.intent === "publish") {
      const publishAt = body.when ? parseLocalDateTime(body.when, Number(body.offset)) : null;
      if (body.when && !publishAt) return { ok: false as const, message: "Pick a valid date and time." };
      if (draft.status === "writing") return { ok: false as const, message: "Wait for the article to finish writing." };
      const published = await publishDraft(admin, shop, await applyEdits(body), { blogId: body.blogId, publishAt });
      const scheduled = published.publishAt && published.publishAt.getTime() > Date.now() + 60_000;
      return { ok: true as const, message: scheduled ? "Article scheduled" : "Article published" };
    }
  } catch (error) {
    if (error instanceof LimitError || error instanceof AiError || error instanceof PermanentError) return { ok: false as const, message: error.message };
    throw error;
  }
  return { ok: false as const, message: "Unknown action" };
};

type Data = ReturnType<typeof useLoaderData<typeof loader>>;

const STATUS: Record<DraftStatus, { label: string; tone?: "success" | "info" | "warning" | "critical" }> = {
  outlined: { label: "Outline", tone: "info" },
  writing: { label: "Writing…", tone: "info" },
  draft: { label: "Draft", tone: "warning" },
  published: { label: "Published", tone: "success" },
  failed: { label: "Failed", tone: "critical" },
};

function useAction() {
  const fetcher = useFetcher<typeof action>();
  const navigate = useNavigate();
  useEffect(() => {
    const data = fetcher.data;
    if (!data?.ok) return;
    if ("created" in data && data.created) navigate(`/app/blog?id=${data.created}`);
    else if ("deleted" in data && data.deleted) navigate("/app/blog");
    if ("message" in data && data.message) shopify.toast.show(data.message);
  }, [fetcher.data, navigate]);
  const submit = (body: Body) => fetcher.submit(body, { method: "post", encType: "application/json" });
  const error = fetcher.data && !fetcher.data.ok ? fetcher.data.message : null;
  return { fetcher, submit, error, busy: fetcher.state !== "idle" };
}

export default function BlogPage() {
  const d = useLoaderData<typeof loader>();
  return d.draft ? <Editor d={d} draft={d.draft} /> : <List d={d} />;
}

function List({ d }: { d: Data }) {
  const { submit, error, busy } = useAction();
  const [keyword, setKeyword] = useState(d.keyword);
  const [products, setProducts] = useState<{ id: string; title: string }[]>([]);
  const [blogId, setBlogId] = useState(d.settings.blogId);
  const [author, setAuthor] = useState(d.settings.author);
  const [length, setLength] = useState(String(d.settings.length));

  const pick = async () => {
    const selected = await shopify.resourcePicker({ type: "product", multiple: PRODUCTS_MAX, selectionIds: products.map((p) => ({ id: p.id })) });
    if (selected) setProducts(selected.map((p) => ({ id: p.id, title: (p as { title?: string }).title ?? p.id })));
  };

  return (
    <s-page heading="Blog">
      {!d.aiReady ? <s-banner tone="warning">{d.aiNotice}</s-banner> : null}
      {error ? <s-banner tone="critical">{error}</s-banner> : null}

      <s-section heading="New article">
        <s-stack gap="base">
          <s-paragraph>
            Articles that answer what shoppers search for bring visitors who don't know your store yet, and give AI assistants
            something to quote. Start with a keyword, review the outline, then let PagePeak write it.
          </s-paragraph>
          <TextField label="Keyword or topic" value={keyword} onChange={setKeyword} placeholder="how to care for linen sheets" />
          <s-stack direction="inline" gap="small-200" alignItems="center">
            <s-button onClick={pick}>{products.length ? "Change products" : "Feature products (optional)"}</s-button>
            {products.map((p) => (
              <s-badge key={p.id}>{p.title}</s-badge>
            ))}
          </s-stack>
          <s-stack direction="inline" gap="small-200" alignItems="center">
            <s-button variant="primary" loading={busy || undefined} disabled={!d.aiReady || !keyword.trim() || undefined} onClick={() => submit({ intent: "outline", keyword, productIds: products.map((p) => p.id) })}>
              Create outline
            </s-button>
            <s-text color="subdued">
              Outline {d.cost.outline} AI credits, article {d.cost.article}.{d.creditsLeft !== null ? ` ${d.creditsLeft} credits left.` : ""}
            </s-text>
          </s-stack>
        </s-stack>
      </s-section>

      <s-section heading="Articles">
        {d.drafts.length ? (
          <s-table>
            <s-table-header-row>
              <s-table-header listSlot="primary">Title</s-table-header>
              <s-table-header>Keyword</s-table-header>
              <s-table-header>Status</s-table-header>
              <s-table-header>Updated</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {d.drafts.map((draft) => {
                const status = STATUS[draft.status as DraftStatus] ?? STATUS.draft;
                const scheduled = draft.status === "published" && draft.publishAt && new Date(draft.publishAt).getTime() > Date.now();
                return (
                  <s-table-row key={draft.id}>
                    <s-table-cell>
                      <s-link href={`/app/blog?id=${draft.id}`}>{draft.title}</s-link>
                    </s-table-cell>
                    <s-table-cell>{draft.keyword}</s-table-cell>
                    <s-table-cell>
                      <s-badge tone={status.tone}>{scheduled ? `Scheduled ${new Date(draft.publishAt!).toLocaleDateString()}` : status.label}</s-badge>
                    </s-table-cell>
                    <s-table-cell>{new Date(draft.updatedAt).toLocaleDateString()}</s-table-cell>
                  </s-table-row>
                );
              })}
            </s-table-body>
          </s-table>
        ) : (
          <s-paragraph>No articles yet.</s-paragraph>
        )}
      </s-section>

      <s-section heading="Settings">
        <s-stack gap="base">
          <Select
            label="Publish to"
            value={blogId}
            onChange={setBlogId}
            options={[{ value: "", label: d.blogs.length ? `${d.blogs[0].title} (first blog)` : "A new blog called News" }, ...d.blogs.map((b) => ({ value: b.id, label: b.title }))]}
          />
          <TextField label="Author" value={author} onChange={setAuthor} details="Leave empty to use the store name." />
          <TextField label="Article length (words)" value={length} onChange={setLength} details="400 to 3000." />
          <s-box>
            <s-button onClick={() => submit({ intent: "settings", blogId, author, length })}>Save settings</s-button>
          </s-box>
        </s-stack>
      </s-section>
    </s-page>
  );
}

function Editor({ d, draft }: { d: Data; draft: NonNullable<Data["draft"]> }) {
  const { fetcher, submit, error, busy } = useAction();
  const job = (fetcher.data && "job" in fetcher.data ? fetcher.data.job : null) ?? d.job;
  const writing = draft.status === "writing" || Boolean(job && ["QUEUED", "RUNNING"].includes(job.status));
  const published = draft.status === "published";
  const [title, setTitle] = useState(draft.title);
  const [keyword, setKeyword] = useState(draft.keyword);
  const [outline, setOutline] = useState(draft.outline);
  const [bodyHtml, setBodyHtml] = useState(draft.bodyHtml);
  const [excerpt, setExcerpt] = useState(draft.excerpt);
  const [tags, setTags] = useState(draft.tags);
  const [metaTitle, setMetaTitle] = useState(draft.metaTitle);
  const [metaDescription, setMetaDescription] = useState(draft.metaDescription);
  const [blogId, setBlogId] = useState(d.settings.blogId);
  const [when, setWhen] = useState("");
  const [tab, setTab] = useState<"preview" | "html">("preview");

  // A finished job brings new text: take it into the fields.
  useEffect(() => {
    setBodyHtml(draft.bodyHtml);
    setExcerpt(draft.excerpt);
    setTags(draft.tags);
  }, [draft.bodyHtml, draft.excerpt, draft.tags]);

  const words = useMemo(() => wordCount(bodyHtml), [bodyHtml]);
  const edits: Edits = { title, keyword, outline, bodyHtml: draft.bodyHtml ? bodyHtml : undefined, excerpt, tags, metaTitle, metaDescription };
  const save = () => submit({ intent: "save", id: draft.id, ...edits });
  const articleNumber = draft.articleId?.split("/").pop();
  const scheduled = published && draft.publishAt && new Date(draft.publishAt).getTime() > Date.now();

  return (
    <s-page heading={draft.title}>
      <s-link slot="breadcrumb-actions" href="/app/blog">
        Blog
      </s-link>
      {error ? <s-banner tone="critical">{error}</s-banner> : null}
      {draft.error && !writing ? <s-banner tone="critical">{draft.error}</s-banner> : null}
      <JobProgress job={job} label="Article" />
      {published ? (
        <s-banner tone="success" heading={scheduled ? `Scheduled for ${new Date(draft.publishAt!).toLocaleString()}` : "Published"}>
          <s-stack direction="inline" gap="base">
            {articleNumber ? (
              <s-link href={`shopify://admin/articles/${articleNumber}`} target="_top">
                Edit in Shopify
              </s-link>
            ) : null}
            {draft.articleUrl && !scheduled ? (
              <s-link href={`${d.storefront.replace(/\/$/, "")}${draft.articleUrl}`} target="_blank">
                View on store
              </s-link>
            ) : null}
          </s-stack>
          <s-text>Later changes are made in Shopify's blog editor.</s-text>
        </s-banner>
      ) : null}

      <s-section heading="Plan">
        <s-stack gap="base">
          <TextField label="Title" value={title} onChange={setTitle} disabled={published} />
          <TextField label="Keyword" value={keyword} onChange={setKeyword} disabled={published} />
          {draft.products.length ? <s-text color="subdued">Features: {draft.products.map((p) => p.title).join(", ")}</s-text> : null}
          <TextArea
            label="Outline"
            value={outline}
            onChange={setOutline}
            rows={12}
            disabled={published}
            details='One section per line ("## Heading"), with "- point" lines below it.'
          />
          {!published ? (
            <s-stack direction="inline" gap="small-200" alignItems="center">
              <s-button
                variant={draft.bodyHtml ? "secondary" : "primary"}
                disabled={writing || !d.aiReady || undefined}
                loading={busy || undefined}
                onClick={() => submit({ intent: "write", id: draft.id, title, outline })}
              >
                {draft.bodyHtml ? "Rewrite article" : "Write article"}
              </s-button>
              <s-text color="subdued">
                {d.cost.article} AI credits{d.creditsLeft !== null ? `, ${d.creditsLeft} left` : ""}. Takes a minute or two.
                {draft.bodyHtml ? " Rewriting replaces the text below." : ""}
              </s-text>
            </s-stack>
          ) : null}
        </s-stack>
      </s-section>

      {draft.bodyHtml ? (
        <s-section heading={`Article · ${words} words`}>
          <s-stack gap="base">
            {!published ? (
              <s-stack direction="inline" gap="small-200">
                <s-button variant={tab === "preview" ? "primary" : "secondary"} onClick={() => setTab("preview")}>
                  Preview
                </s-button>
                <s-button variant={tab === "html" ? "primary" : "secondary"} onClick={() => setTab("html")}>
                  Edit HTML
                </s-button>
              </s-stack>
            ) : null}
            {tab === "html" && !published ? (
              <TextArea label="Article HTML" value={bodyHtml} onChange={setBodyHtml} rows={24} details="Scripts, styles and unknown tags are removed when you save." />
            ) : (
              <s-box padding="base" border="base" borderRadius="base">
                {/* Sanitized on the server before it is stored. */}
                <div className="pagepeak-article" style={{ lineHeight: 1.6, maxWidth: 720 }} dangerouslySetInnerHTML={{ __html: bodyHtml }} />
              </s-box>
            )}
            <TextArea label="Excerpt" value={excerpt} onChange={setExcerpt} rows={2} disabled={published} details="Shown in the blog listing." />
            <TextField label="Tags" value={tags} onChange={setTags} disabled={published} details="Comma separated." />
          </s-stack>
        </s-section>
      ) : null}

      <s-section heading="Search engine listing">
        <s-stack gap="base">
          <TextField label="SEO title" value={metaTitle} onChange={setMetaTitle} disabled={published} details={`${metaTitle.length}/60`} />
          <TextArea label="Meta description" value={metaDescription} onChange={setMetaDescription} rows={2} disabled={published} details={`${metaDescription.length}/155`} />
        </s-stack>
      </s-section>

      {!published ? (
        <s-section heading="Publish">
          <s-stack gap="base">
            <Select label="Blog" value={blogId} onChange={setBlogId} options={[{ value: "", label: "Default blog" }, ...d.blogs.map((b) => ({ value: b.id, label: b.title }))]} />
            <label>
              <s-stack gap="small-100">
                <s-text>Publish at (leave empty to publish now)</s-text>
                <input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} style={{ padding: 6, maxWidth: 260 }} />
              </s-stack>
            </label>
            <s-stack direction="inline" gap="small-200">
              <s-button onClick={save} loading={busy || undefined} disabled={writing || undefined}>
                Save
              </s-button>
              <s-button
                variant="primary"
                disabled={!draft.bodyHtml || writing || undefined}
                onClick={() => submit({ intent: "publish", id: draft.id, blogId, when, offset: new Date().getTimezoneOffset(), ...edits })}
              >
                {when ? "Schedule" : "Publish now"}
              </s-button>
              <s-button variant="tertiary" tone="critical" onClick={() => submit({ intent: "delete", id: draft.id })}>
                Delete draft
              </s-button>
            </s-stack>
            <s-text color="subdued">Publishing saves your edits first.</s-text>
          </s-stack>
        </s-section>
      ) : null}
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
