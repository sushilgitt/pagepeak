import type { ArticleDraft, Prisma, Shop } from "@prisma/client";
import { load } from "cheerio";
import type { AnyNode, Element } from "domhandler";
import prisma from "../db.server";
import { AiError, askJson } from "./ai.server";
import { cleanOutline, type OutlineSection } from "./blog";
import { PermanentError, registerJob } from "./jobs.server";
import { getResources } from "./meta.server";
import { AI_COST, hasFeature } from "./plans";
import { listCollections, listProducts, type Resource } from "./resources.server";
import { languageRule, readSettings } from "./settings";
import { assertNoUserErrors, gql, storefrontUrl, type AdminGraphql } from "./shop.server";
import { truncate } from "./templates";
import { refund, spend } from "./usage.server";

/**
 * AI blog: a keyword becomes an outline the merchant edits, then a full
 * article (a background job), then a Shopify blog post, now or scheduled.
 * Articles only link to store pages PagePeak handed the AI, so a made-up URL
 * can't reach the storefront.
 */

export const BLOG_JOB = "blog.draft";
export { PRODUCTS_MAX } from "./blog";

const name = (shop: Shop) => shop.name ?? shop.domain;

// ---------------------------------------------------------------- HTML

const ALLOWED = new Set(["h2", "h3", "h4", "p", "ul", "ol", "li", "strong", "em", "b", "i", "a", "blockquote", "table", "thead", "tbody", "tr", "th", "td", "br"]);
const DROP = new Set(["script", "style", "iframe", "object", "embed", "form", "input", "button", "textarea", "select", "noscript", "template", "svg", "math", "link", "meta", "head", "title"]);

/**
 * Keeps article HTML to plain formatting: unknown tags are unwrapped,
 * dangerous ones dropped with their content, attributes removed except a
 * link's href, and links that `allowLink` rejects become plain text.
 */
export function sanitizeHtml(html: string, allowLink: (href: string) => string | null): string {
  const $ = load(`<div id="pagepeak-root">${html}</div>`, null, false);
  const root = $("#pagepeak-root");
  // <script> and <style> are their own node types in the parser, not "tag":
  // check for any element, or they'd slip through.
  const isElement = (node: AnyNode): node is Element => node.type === "tag" || node.type === "script" || node.type === "style";
  root.find("*").each((_, el) => {
    if (isElement(el) && DROP.has(el.tagName.toLowerCase())) $(el).remove();
  });
  // Innermost first, so unwrapping a parent never skips a child.
  root
    .find("*")
    .toArray()
    .reverse()
    .forEach((el) => {
      if (!isElement(el)) return;
      const node = $(el);
      const tag = el.tagName.toLowerCase();
      if (!ALLOWED.has(tag)) {
        node.replaceWith(node.contents());
        return;
      }
      const href = tag === "a" ? allowLink(String(node.attr("href") ?? "").trim()) : null;
      for (const attr of Object.keys(el.attribs)) node.removeAttr(attr);
      if (tag === "a") {
        if (href) node.attr("href", href);
        else node.replaceWith(node.contents());
      }
    });
  // Comments can hide markup some editors later revive.
  const dropComments = (node: AnyNode) => {
    if (!("children" in node)) return;
    for (const child of [...node.children]) {
      if (child.type === "comment") $(child).remove();
      else dropComments(child);
    }
  };
  dropComments(root.get(0)!);
  return (root.html() ?? "").trim();
}

/** For the AI's draft: only exact paths PagePeak offered. Returns the path to keep. */
export function storeLinks(paths: string[], base: string) {
  const allowed = new Set(paths.map((p) => normalizePath(p)).filter(Boolean));
  const host = new URL(base).host;
  return (href: string) => {
    let url: URL;
    try {
      url = new URL(href, base);
    } catch {
      return null;
    }
    if (url.host !== host && !url.host.endsWith(".myshopify.com")) return null;
    const path = normalizePath(url.pathname);
    return path && allowed.has(path) ? path : null;
  };
}

/** For the merchant's own edits: any http(s) link or store path. */
export function anyWebLink(href: string): string | null {
  if (href.startsWith("/") && !href.startsWith("//")) return href;
  try {
    const url = new URL(href);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function normalizePath(path: string) {
  try {
    const p = new URL(path, "https://x.invalid").pathname.replace(/\/+$/, "");
    return p ? decodeURIComponent(p).toLowerCase() : "";
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------- AI

type LinkTarget = { title: string; path: string; kind: "product" | "collection" };

const pathOf = (r: Resource) => {
  if (!r.url) return null;
  try {
    return new URL(r.url, "https://x.invalid").pathname;
  } catch {
    return null;
  }
};

function targetsOf(resources: Resource[]): LinkTarget[] {
  return resources.flatMap((r) => {
    const path = pathOf(r);
    return path && (r.type === "product" || r.type === "collection") ? [{ title: r.title, path, kind: r.type }] : [];
  });
}

const OUTLINE_SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string" },
    metaTitle: { type: "string" },
    metaDescription: { type: "string" },
    sections: {
      type: "array",
      items: {
        type: "object",
        properties: { heading: { type: "string" }, points: { type: "array", items: { type: "string" } } },
        required: ["heading", "points"],
        additionalProperties: false,
      },
    },
  },
  required: ["title", "metaTitle", "metaDescription", "sections"],
  additionalProperties: false,
};

export type OutlineResult = { title: string; metaTitle: string; metaDescription: string; outline: OutlineSection[] };

/** A title, SEO fields and section plan for a keyword. Costs AI_COST.outline. */
export async function generateOutline(shop: Shop, keyword: string, products: Resource[]): Promise<OutlineResult> {
  const settings = readSettings(shop.settings);
  await spend(shop, "ai", AI_COST.outline, "blog outline");
  try {
    const answer = await askJson<{ title: string; metaTitle: string; metaDescription: string; sections: OutlineSection[] }>({
      plan: shop.plan,
      system: [
        `You plan SEO blog articles for the online store "${name(shop)}".`,
        "Plan one helpful article that answers what people searching the keyword want to know, the kind of article that ranks and that AI assistants quote.",
        "Give a compelling title (under 70 characters) containing the keyword, an SEO title under 60 characters, a meta description of 140-155 characters, and 5-8 sections, each a heading with 2-4 short points to cover. End with a short FAQ or a conclusion section.",
        "Where the store's products fit naturally, plan to mention them, but the article must be useful on its own, not an advert.",
        `Aim for about ${settings.blog.length} words in the finished article.`,
        settings.aiTone ? `Tone: ${settings.aiTone}.` : "",
        languageRule(settings),
      ]
        .filter(Boolean)
        .join("\n"),
      user: JSON.stringify({ keyword, products: products.map((p) => ({ name: p.title, text: p.text.slice(0, 500) })) }),
      schema: OUTLINE_SCHEMA,
    });
    const outline = cleanOutline(answer.sections);
    if (!outline.length) throw new AiError("The AI didn't return an outline. Try again.");
    return {
      title: truncate(answer.title.trim(), 120),
      metaTitle: truncate(answer.metaTitle.trim(), 70),
      metaDescription: truncate(answer.metaDescription.trim(), 160),
      outline,
    };
  } catch (error) {
    await refund(shop, "ai", AI_COST.outline);
    throw error;
  }
}

const ARTICLE_SCHEMA = {
  type: "object",
  properties: {
    bodyHtml: { type: "string" },
    excerpt: { type: "string" },
    tags: { type: "array", items: { type: "string" } },
  },
  required: ["bodyHtml", "excerpt", "tags"],
  additionalProperties: false,
};

/** Writes the article for a draft and stores it (status "draft"). */
export async function writeArticle(admin: AdminGraphql, shop: Shop, draft: ArticleDraft) {
  const settings = readSettings(shop.settings);
  const base = storefrontUrl(shop);
  const featured = draft.productIds.length ? (await getResources(admin, draft.productIds)).filter((r) => r.url) : [];
  // Premium (internalLinks): the AI also links related catalog pages.
  const related = hasFeature(shop.plan, "internalLinks") ? [...(await listProducts(admin, 40, "status:active")), ...(await listCollections(admin, 20))] : [];
  const featuredTargets = targetsOf(featured);
  const seen = new Set(featuredTargets.map((t) => t.path));
  const relatedTargets = targetsOf(related).filter((t) => !seen.has(t.path) && seen.add(t.path));

  const answer = await askJson<{ bodyHtml: string; excerpt: string; tags: string[] }>({
    plan: shop.plan,
    size: "big",
    system: [
      `You write SEO blog articles for the online store "${name(shop)}".`,
      "Write the full article from the outline: genuinely useful, specific and easy to scan. Use the keyword naturally in the first paragraph and in at least one heading; don't stuff it.",
      `Length: about ${settings.blog.length} words.`,
      "Format: HTML using only <h2>, <h3>, <p>, <ul>, <ol>, <li>, <strong>, <em>, <blockquote>, <table> and <a href>. No <h1> (the title is shown separately), no images, no inline styles, no Markdown.",
      featuredTargets.length
        ? "Feature the store's products where they genuinely help the reader, linking each at least once with its exact path from `featured`."
        : "",
      relatedTargets.length ? "You may also link 1-3 closely related store pages from `related`, using their exact paths, only where the link helps the reader." : "",
      "Never link anywhere else and never invent URLs. Never invent facts about the products (prices, materials, sizes, guarantees, shipping) beyond the details given; keep general advice general.",
      "Also give an excerpt of 1-2 sentences for the blog listing, and 3-5 short tags.",
      settings.aiTone ? `Tone: ${settings.aiTone}.` : "",
      languageRule(settings),
    ]
      .filter(Boolean)
      .join("\n"),
    user: JSON.stringify({
      keyword: draft.keyword,
      title: draft.title,
      outline: cleanOutline(draft.outline),
      featured: featuredTargets.map((t) => ({ ...t, details: featured.find((f) => pathOf(f) === t.path)?.text.slice(0, 800) ?? "" })),
      related: relatedTargets,
    }),
    schema: ARTICLE_SCHEMA,
  });

  const allowLink = storeLinks([...featuredTargets, ...relatedTargets].map((t) => t.path), base);
  const bodyHtml = sanitizeHtml(answer.bodyHtml, allowLink);
  if (bodyHtml.replace(/<[^>]+>/g, "").trim().length < 200) throw new AiError("The AI returned an article that is too short. Try again.");
  return prisma.articleDraft.update({
    where: { id: draft.id },
    data: {
      bodyHtml,
      excerpt: truncate(answer.excerpt.replace(/\s+/g, " ").trim(), 300),
      tags: answer.tags.map((t) => t.trim().slice(0, 40)).filter(Boolean).slice(0, 5),
      status: "draft",
      error: null,
    },
  });
}

export type DraftPayload = { draftId: string };

registerJob(BLOG_JOB, async (ctx) => {
  const { draftId } = ctx.job.payload as unknown as DraftPayload;
  const draft = await prisma.articleDraft.findFirst({ where: { id: draftId, shopId: ctx.shop.id } });
  if (!draft) throw new PermanentError("The draft was deleted.");
  // Charged once per job run; any failure refunds it and ends the job, so a
  // retry never charges twice.
  await spend(ctx.shop, "ai", AI_COST.article, "blog article").catch((error: Error) => {
    throw new PermanentError(error.message);
  });
  try {
    await ctx.progress(0, 1);
    await writeArticle(ctx.admin, ctx.shop, draft);
    await ctx.progress(1);
    return { draftId };
  } catch (error) {
    await refund(ctx.shop, "ai", AI_COST.article);
    const message = error instanceof AiError ? error.message : "Writing the article failed. Try again.";
    if (!(error instanceof AiError)) console.error("Blog draft failed", error);
    await prisma.articleDraft.update({ where: { id: draft.id }, data: { status: draft.bodyHtml ? "draft" : "failed", error: message } });
    throw new PermanentError(message);
  }
});

// ---------------------------------------------------------------- Shopify

export type Blog = { id: string; title: string; handle: string };

export async function listBlogs(admin: AdminGraphql): Promise<Blog[]> {
  const data = await gql<{ blogs: { nodes: Blog[] } }>(
    admin,
    `#graphql
      query PagePeakBlogs {
        blogs(first: 50) { nodes { id title handle } }
      }`,
  );
  return data.blogs.nodes;
}

async function blogFor(admin: AdminGraphql, wanted: string): Promise<Blog> {
  const blogs = await listBlogs(admin);
  const blog = blogs.find((b) => b.id === wanted) ?? blogs[0];
  if (blog) return blog;
  const data = await gql<{ blogCreate: { blog: Blog | null; userErrors: { message: string }[] } }>(
    admin,
    `#graphql
      mutation PagePeakBlogCreate($blog: BlogCreateInput!) {
        blogCreate(blog: $blog) { blog { id title handle } userErrors { field message } }
      }`,
    { blog: { title: "News" } },
  );
  assertNoUserErrors(data.blogCreate.userErrors, "Creating a blog");
  return data.blogCreate.blog!;
}

/** Creates the Shopify article: visible now, or at `publishAt` (Shopify keeps it hidden until then). */
export async function publishDraft(admin: AdminGraphql, shop: Shop, draft: ArticleDraft, opts: { blogId?: string; publishAt?: Date | null }) {
  if (draft.status === "published" && draft.articleId) throw new PermanentError("This article is already published.");
  if (!draft.bodyHtml) throw new PermanentError("Write the article first.");
  const settings = readSettings(shop.settings);
  const blog = await blogFor(admin, opts.blogId || settings.blog.blogId);
  const future = opts.publishAt && opts.publishAt.getTime() > Date.now() + 60_000 ? opts.publishAt : null;
  const metafields = [
    draft.metaTitle ? { namespace: "global", key: "title_tag", type: "single_line_text_field", value: draft.metaTitle } : null,
    draft.metaDescription ? { namespace: "global", key: "description_tag", type: "multi_line_text_field", value: draft.metaDescription } : null,
  ].filter(Boolean);
  const data = await gql<{
    articleCreate: { article: { id: string; handle: string } | null; userErrors: { message: string }[] };
  }>(
    admin,
    `#graphql
      mutation PagePeakArticleCreate($article: ArticleCreateInput!) {
        articleCreate(article: $article) {
          article { id handle }
          userErrors { field message }
        }
      }`,
    {
      article: {
        blogId: blog.id,
        title: draft.title,
        body: draft.bodyHtml,
        summary: draft.excerpt ? `<p>${escapeHtml(draft.excerpt)}</p>` : undefined,
        author: { name: settings.blog.author.trim() || name(shop) },
        tags: draft.tags,
        isPublished: true,
        ...(future ? { publishDate: future.toISOString() } : {}),
        metafields,
      },
    },
  );
  assertNoUserErrors(data.articleCreate.userErrors, "Publishing the article");
  const article = data.articleCreate.article!;
  return prisma.articleDraft.update({
    where: { id: draft.id },
    data: {
      status: "published",
      error: null,
      articleId: article.id,
      articleUrl: `/blogs/${blog.handle}/${article.handle}`,
      publishAt: future ?? new Date(),
    },
  });
}

function escapeHtml(text: string) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export type DraftEdit = Partial<Pick<ArticleDraft, "title" | "keyword" | "bodyHtml" | "excerpt" | "metaTitle" | "metaDescription">> & {
  outline?: OutlineSection[];
  tags?: string[];
};

/** Saves the merchant's edits; their own HTML is cleaned but may link anywhere on the web. */
export function updateDraft(draft: ArticleDraft, edit: DraftEdit) {
  const text = (v: string | null | undefined, max: number) => (v === undefined || v === null ? undefined : truncate(v.replace(/\s+/g, " ").trim(), max));
  const data: Prisma.ArticleDraftUpdateInput = {
    title: text(edit.title, 200) || undefined,
    keyword: text(edit.keyword, 100) || undefined,
    excerpt: text(edit.excerpt, 300),
    metaTitle: text(edit.metaTitle, 70),
    metaDescription: text(edit.metaDescription, 160),
    ...(edit.bodyHtml !== undefined && edit.bodyHtml !== null ? { bodyHtml: sanitizeHtml(edit.bodyHtml.slice(0, 200_000), anyWebLink) } : {}),
    ...(edit.outline ? { outline: cleanOutline(edit.outline) as unknown as Prisma.InputJsonValue } : {}),
    ...(edit.tags ? { tags: edit.tags.map((t) => t.trim().slice(0, 40)).filter(Boolean).slice(0, 10) } : {}),
  };
  return prisma.articleDraft.update({ where: { id: draft.id }, data });
}
