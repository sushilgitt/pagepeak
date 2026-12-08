import { gql, type AdminGraphql } from "./shop.server";

/**
 * The store's online-store resources with their SEO fields. Used by the
 * audit (which URLs to crawl), the meta editor, llms.txt and the sitemap.
 */

export type ResourceType = "product" | "collection" | "page" | "article";

export interface Resource {
  id: string;
  type: ResourceType;
  title: string;
  handle: string;
  /** Storefront path or URL; null when not published to the online store. */
  url: string | null;
  seoTitle: string | null;
  seoDescription: string | null;
  /** Plain text of the body, trimmed: context for AI and thin-content hints. */
  text: string;
  image: string | null;
  updatedAt: string;
  extra?: Record<string, unknown>;
}

interface PageInfo {
  hasNextPage: boolean;
  endCursor: string | null;
}

/** Walks a connection until it ends or `limit` nodes are read. */
export async function paginate<N>(
  fetchPage: (after: string | null, first: number) => Promise<{ nodes: N[]; pageInfo: PageInfo }>,
  limit = Infinity,
): Promise<N[]> {
  const all: N[] = [];
  let after: string | null = null;
  while (all.length < limit) {
    const page = await fetchPage(after, Math.min(100, limit - all.length));
    all.push(...page.nodes);
    if (!page.pageInfo.hasNextPage) break;
    after = page.pageInfo.endCursor;
  }
  return all.slice(0, limit);
}

export function stripHtml(html: string | null | undefined, max = 4000) {
  return (html ?? "")
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

type MetafieldValue = { value: string } | null;

/**
 * A product's storefront path. Shopify leaves onlineStoreUrl null on
 * password-protected stores (every development store), so an active product
 * published to the online store falls back to /products/<handle>.
 */
export function productUrl(p: { handle: string; onlineStoreUrl: string | null; status: string; publishedAt: string | null }) {
  if (p.onlineStoreUrl) return p.onlineStoreUrl;
  return p.status === "ACTIVE" && p.publishedAt ? `/products/${p.handle}` : null;
}

export async function listProducts(admin: AdminGraphql, limit = Infinity, query?: string): Promise<Resource[]> {
  type Node = {
    id: string;
    title: string;
    handle: string;
    onlineStoreUrl: string | null;
    status: string;
    publishedAt: string | null;
    descriptionHtml: string;
    vendor: string;
    productType: string;
    updatedAt: string;
    seo: { title: string | null; description: string | null };
    featuredMedia: { preview: { image: { url: string } | null } | null } | null;
    priceRangeV2: { minVariantPrice: { amount: string; currencyCode: string } };
  };
  const nodes = await paginate<Node>(async (after, first) => {
    const data = await gql<{ products: { nodes: Node[]; pageInfo: PageInfo } }>(
      admin,
      `#graphql
        query PagePeakProducts($first: Int!, $after: String, $query: String) {
          products(first: $first, after: $after, query: $query, sortKey: UPDATED_AT, reverse: true) {
            nodes {
              id title handle onlineStoreUrl status publishedAt descriptionHtml vendor productType updatedAt
              seo { title description }
              featuredMedia { preview { image { url } } }
              priceRangeV2 { minVariantPrice { amount currencyCode } }
            }
            pageInfo { hasNextPage endCursor }
          }
        }`,
      { first, after, query: query ?? null },
    );
    return data.products;
  }, limit);
  return nodes.map((n) => ({
    id: n.id,
    type: "product",
    title: n.title,
    handle: n.handle,
    url: productUrl(n),
    seoTitle: n.seo.title,
    seoDescription: n.seo.description,
    text: stripHtml(n.descriptionHtml),
    image: n.featuredMedia?.preview?.image?.url ?? null,
    updatedAt: n.updatedAt,
    extra: {
      vendor: n.vendor,
      productType: n.productType,
      price: n.priceRangeV2.minVariantPrice.amount,
      currency: n.priceRangeV2.minVariantPrice.currencyCode,
    },
  }));
}

export async function listCollections(admin: AdminGraphql, limit = Infinity): Promise<Resource[]> {
  type Node = {
    id: string;
    title: string;
    handle: string;
    descriptionHtml: string;
    updatedAt: string;
    seo: { title: string | null; description: string | null };
    image: { url: string } | null;
  };
  const nodes = await paginate<Node>(async (after, first) => {
    const data = await gql<{ collections: { nodes: Node[]; pageInfo: PageInfo } }>(
      admin,
      `#graphql
        query PagePeakCollections($first: Int!, $after: String) {
          collections(first: $first, after: $after, sortKey: UPDATED_AT, reverse: true) {
            nodes { id title handle descriptionHtml updatedAt seo { title description } image { url } }
            pageInfo { hasNextPage endCursor }
          }
        }`,
      { first, after },
    );
    return data.collections;
  }, limit);
  return nodes.map((n) => ({
    id: n.id,
    type: "collection",
    title: n.title,
    handle: n.handle,
    url: `/collections/${n.handle}`,
    seoTitle: n.seo.title,
    seoDescription: n.seo.description,
    text: stripHtml(n.descriptionHtml),
    image: n.image?.url ?? null,
    updatedAt: n.updatedAt,
  }));
}

export async function listPages(admin: AdminGraphql, limit = Infinity): Promise<Resource[]> {
  type Node = {
    id: string;
    title: string;
    handle: string;
    body: string;
    isPublished: boolean;
    updatedAt: string;
    seoTitle: MetafieldValue;
    seoDescription: MetafieldValue;
  };
  const nodes = await paginate<Node>(async (after, first) => {
    const data = await gql<{ pages: { nodes: Node[]; pageInfo: PageInfo } }>(
      admin,
      `#graphql
        query PagePeakPages($first: Int!, $after: String) {
          pages(first: $first, after: $after, sortKey: UPDATED_AT, reverse: true) {
            nodes {
              id title handle body isPublished updatedAt
              seoTitle: metafield(namespace: "global", key: "title_tag") { value }
              seoDescription: metafield(namespace: "global", key: "description_tag") { value }
            }
            pageInfo { hasNextPage endCursor }
          }
        }`,
      { first, after },
    );
    return data.pages;
  }, limit);
  return nodes.map((n) => ({
    id: n.id,
    type: "page",
    title: n.title,
    handle: n.handle,
    url: n.isPublished ? `/pages/${n.handle}` : null,
    seoTitle: n.seoTitle?.value ?? null,
    seoDescription: n.seoDescription?.value ?? null,
    text: stripHtml(n.body),
    image: null,
    updatedAt: n.updatedAt,
  }));
}

export async function listArticles(admin: AdminGraphql, limit = Infinity): Promise<Resource[]> {
  type Node = {
    id: string;
    title: string;
    handle: string;
    body: string;
    isPublished: boolean;
    updatedAt: string;
    blog: { handle: string; title: string };
    image: { url: string } | null;
    seoTitle: MetafieldValue;
    seoDescription: MetafieldValue;
  };
  const nodes = await paginate<Node>(async (after, first) => {
    const data = await gql<{ articles: { nodes: Node[]; pageInfo: PageInfo } }>(
      admin,
      `#graphql
        query PagePeakArticles($first: Int!, $after: String) {
          articles(first: $first, after: $after, sortKey: UPDATED_AT, reverse: true) {
            nodes {
              id title handle body isPublished updatedAt
              blog { handle title }
              image { url }
              seoTitle: metafield(namespace: "global", key: "title_tag") { value }
              seoDescription: metafield(namespace: "global", key: "description_tag") { value }
            }
            pageInfo { hasNextPage endCursor }
          }
        }`,
      { first, after },
    );
    return data.articles;
  }, limit);
  return nodes.map((n) => ({
    id: n.id,
    type: "article",
    title: n.title,
    handle: n.handle,
    url: n.isPublished ? `/blogs/${n.blog.handle}/${n.handle}` : null,
    seoTitle: n.seoTitle?.value ?? null,
    seoDescription: n.seoDescription?.value ?? null,
    text: stripHtml(n.body),
    image: n.image?.url ?? null,
    updatedAt: n.updatedAt,
    extra: { blog: n.blog.title },
  }));
}

export function listResources(admin: AdminGraphql, type: ResourceType, limit = Infinity) {
  switch (type) {
    case "product":
      return listProducts(admin, limit);
    case "collection":
      return listCollections(admin, limit);
    case "page":
      return listPages(admin, limit);
    case "article":
      return listArticles(admin, limit);
  }
}

/** A resource path made absolute against the storefront base URL. */
export function absolute(url: string, base: string) {
  return new URL(url, base.endsWith("/") ? base : `${base}/`).toString();
}

/**
 * One type's items for an admin list: products searched by Shopify (the
 * catalog can be huge), the rest filtered here by title.
 */
export async function searchResources(admin: AdminGraphql, type: ResourceType, q: string, limit: number): Promise<Resource[]> {
  if (type === "product") {
    const term = q.replace(/["\\*:()]/g, " ").trim();
    return listProducts(admin, limit, term ? `title:*${term}*` : undefined);
  }
  const all = await (type === "collection" ? listCollections(admin, 1000) : type === "page" ? listPages(admin, 1000) : listArticles(admin, 1000));
  const needle = q.trim().toLowerCase();
  return (needle ? all.filter((r) => r.title.toLowerCase().includes(needle)) : all).slice(0, limit);
}
