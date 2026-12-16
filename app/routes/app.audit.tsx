import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData, useSearchParams } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import prisma from "../db.server";
import { adminContext } from "../lib/context.server";
import { AUDIT_JOB } from "../lib/audit/audit.server";
import { RULES, topIssues, type FixArea, type Issue, type RuleId } from "../lib/audit/rules";
import { activeJob, enqueueOnce, jobView, latestJob } from "../lib/jobs.server";
import { usageFor } from "../lib/usage.server";
import { JobProgress, ScoreRing } from "../components/JobProgress";

const PAGE_SIZE = 50;
const TYPES = ["home", "product", "collection", "page", "article"] as const;

/** How to fix issues that live in the theme rather than in store content. */
const THEME_HELP: Partial<Record<RuleId, string>> = {
  h1_missing:
    "The theme template doesn't output an H1 here. In the theme editor, set the page or product title to Heading 1, or ask your theme developer.",
  h1_multiple: "Usually the logo or a section heading is also an H1. Many themes let you pick the heading size in the theme editor; otherwise ask your theme developer.",
  canonical_missing: "Your theme doesn't output a canonical tag. Every Shopify Theme Store theme includes one: update your theme or ask its developer.",
  lang_missing: "Your theme doesn't declare the page language. Theme Store themes do this: update your theme or ask its developer.",
  viewport_missing: "Your theme isn't set up for mobile screens. Theme Store themes are: update your theme or ask its developer.",
  og_missing: "Set a social sharing image in your theme settings (Theme settings → Social media). If the tags are still missing, update your theme or ask its developer.",
  schema_missing: "Switch on the PagePeak SEO app embed in your theme and choose which structured data to add.",
  schema_invalid: "Usually a theme or another app outputs broken JSON-LD. Check the page in Google's Rich Results Test; PagePeak's own data comes from its app embed.",
  alt_missing: "Every product image needs alt text. Fill it in bulk with a template or AI. Theme images (banners, logos) are edited in the theme editor.",
  html_heavy: "Large pages are usually caused by many sections or apps injecting markup. Remove unused sections and apps.",
  thin_content: "Add helpful, original text: what it is, who it's for, materials, sizing, care, FAQs.",
  title_long: "Search results show about 60 characters. Shorten the SEO title, or check whether your theme appends the store name.",
};

/** PagePeak pages that fix an issue area; later phases add more. */
const FIX_PAGES: Partial<Record<FixArea, { label: string; path: string }>> = {
  meta: { label: "Fix meta tags", path: "/app/meta" },
  alt: { label: "Fix alt text", path: "/app/alt" },
  schema: { label: "Set up structured data", path: "/app/schema" },
  links: { label: "Redirect it", path: "/app/links" },
  content: { label: "Add FAQs", path: "/app/faq" },
  speed: { label: "Check speed", path: "/app/speed" },
};

/** The fix link for one page: meta editor searched to the item, or the alt page. */
function fixLink(area: FixArea | null, resourceType: string, title: string | null) {
  const page = area ? FIX_PAGES[area] : undefined;
  if (!page) return null;
  // The meta and FAQ editors both take type and q, so they open on the item.
  if ((area === "meta" || area === "content") && ["product", "collection", "page", "article"].includes(resourceType)) {
    // Titles render as "Name | Store"; search by the name part.
    const name = (title ?? "").split(/\s[|–—-]\s/)[0].trim().slice(0, 60);
    return `${page.path}?type=${resourceType}${name ? `&q=${encodeURIComponent(name)}` : ""}`;
  }
  return page.path;
}

/** shopify://admin/... deep link to edit a resource; null for the home page. */
function adminEditPath(resourceId: string | null): string | null {
  const match = resourceId?.match(/^gid:\/\/shopify\/(Product|Collection|Page|Article)\/(\d+)$/);
  if (!match) return null;
  const path = { Product: "products", Collection: "collections", Page: "pages", Article: "articles" }[match[1]];
  return `shopify://admin/${path}/${match[2]}`;
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop, settings } = await adminContext(request);
  const params = new URL(request.url).searchParams;
  const ruleParam = params.get("rule");
  const rule = ruleParam && ruleParam in RULES ? (ruleParam as RuleId) : null;
  const typeParam = params.get("type");
  const type = TYPES.find((t) => t === typeParam) ?? null;
  const page = Math.max(1, Math.floor(Number(params.get("page")) || 1));

  const [audit, running, usage] = await Promise.all([
    prisma.audit.findFirst({ where: { shopId: shop.id, finishedAt: { not: null } }, orderBy: { createdAt: "desc" } }),
    activeJob(shop.id, AUDIT_JOB),
    usageFor(shop),
  ]);
  const job = running ?? (await latestJob(shop.id, AUDIT_JOB));

  let rows: { id: string; url: string; resourceType: string; edit: string | null; score: number; status: number; title: string | null; issues: Issue[] }[] = [];
  let total = 0;
  if (audit) {
    const where = {
      auditId: audit.id,
      ...(rule ? { issues: { array_contains: [{ rule }] } } : {}),
      ...(type ? { resourceType: type } : {}),
    };
    const [found, count] = await Promise.all([
      prisma.auditPage.findMany({ where, orderBy: [{ score: "asc" }, { url: "asc" }], skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE }),
      prisma.auditPage.count({ where }),
    ]);
    rows = found.map((row) => ({
      id: row.id,
      url: row.url,
      resourceType: row.resourceType,
      edit: adminEditPath(row.resourceId),
      score: row.score,
      status: row.status,
      title: row.title,
      issues: row.issues as unknown as Issue[],
    }));
    total = count;
  }

  const summary = (audit?.summary ?? {}) as Record<string, number>;
  const left = usage.left("auditPages");
  return {
    audit: audit ? { score: audit.score, pages: audit.pages, finishedAt: audit.finishedAt!.toISOString() } : null,
    issues: Object.entries(summary)
      .filter((entry): entry is [RuleId, number] => entry[0] in RULES)
      .map(([id, count]) => ({ id, count, ...RULES[id] }))
      .sort((a, b) => b.weight * b.count - a.weight * a.count || b.count - a.count),
    priority: topIssues(summary, 3).map((i) => i.rule),
    brokenLinks: summary.broken_links ?? 0,
    job: jobView(job),
    rule,
    type,
    page,
    rows,
    total,
    pageSize: PAGE_SIZE,
    pagesLeft: Number.isFinite(left) ? left : null,
    canRun: left > 0 || shop.overage,
    passwordSet: Boolean(settings.storefrontPassword),
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop } = await adminContext(request);
  if ((await usageFor(shop)).left("auditPages") <= 0 && !shop.overage) {
    return { error: "You've used this period's audit pages. Upgrade your plan to audit again before the period resets." };
  }
  const job = await enqueueOnce(shop.id, AUDIT_JOB);
  return { job: jobView(job) };
};

export default function AuditPage() {
  const d = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const [params, setParams] = useSearchParams();
  const job = (fetcher.data && "job" in fetcher.data ? fetcher.data.job : null) ?? d.job;
  const running = Boolean(job && (job.status === "QUEUED" || job.status === "RUNNING"));

  const setParam = (key: string, value: string | null) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    if (key !== "page") next.delete("page");
    setParams(next);
  };

  return (
    <s-page heading="SEO audit">
      <s-button
        slot="primary-action"
        variant="primary"
        disabled={running || !d.canRun || undefined}
        loading={fetcher.state !== "idle" || undefined}
        onClick={() => fetcher.submit({}, { method: "post" })}
      >
        {d.audit ? "Run new audit" : "Run audit"}
      </s-button>

      {fetcher.data && "error" in fetcher.data ? <s-banner tone="warning">{fetcher.data.error}</s-banner> : null}
      <JobProgress job={job} label="Audit" />
      {job?.status === "FAILED" && /password/i.test(job.error ?? "") ? (
        <s-box>
          <s-button href="/app/settings">{d.passwordSet ? "Check storefront password" : "Add storefront password"}</s-button>
        </s-box>
      ) : null}

      {!d.audit ? (
        <s-section heading="Audit your store">
          <s-stack gap="base">
            <s-paragraph>
              The audit opens your live store the way Google and AI crawlers do, page by page: home, products, collections,
              pages and blog posts. It checks titles, descriptions, headings, image alt text, structured data, mobile
              friendliness, social tags and every internal link.
            </s-paragraph>
            <s-text color="subdued">
              {d.pagesLeft === null ? "Your plan includes unlimited audit pages." : `Your plan includes ${d.pagesLeft} more audit pages this period.`}
            </s-text>
          </s-stack>
        </s-section>
      ) : (
        <>
          <s-section>
            <s-stack direction="inline" gap="large" alignItems="center">
              <ScoreRing score={d.audit.score} />
              <s-stack gap="small-200">
                <s-heading>{d.audit.pages} pages checked</s-heading>
                <s-text color="subdued">Finished {new Date(d.audit.finishedAt).toLocaleString()}</s-text>
                {d.brokenLinks ? (
                  <s-link href="/app/links">{`${d.brokenLinks} broken internal links found: fix them`}</s-link>
                ) : (
                  <s-text>No broken internal links</s-text>
                )}
              </s-stack>
            </s-stack>
          </s-section>

          <s-section heading="Issues">
            <s-stack gap="small-300">
              {d.issues.length === 0 ? <s-paragraph>No issues found. Nice work.</s-paragraph> : null}
              {d.issues.map((item) => (
                <s-clickable
                  key={item.id}
                  onClick={() => setParam("rule", d.rule === item.id ? null : item.id)}
                  padding="small-200"
                  borderRadius="base"
                  background={d.rule === item.id ? "subdued" : undefined}
                >
                  <s-stack direction="inline" gap="base" alignItems="center" justifyContent="space-between">
                    <s-stack direction="inline" gap="small-200" alignItems="center">
                      <s-badge tone={item.severity === "error" ? "critical" : item.severity === "warning" ? "warning" : "info"}>
                        {item.severity}
                      </s-badge>
                      <s-text>{item.label}</s-text>
                      {d.priority.includes(item.id) ? <s-badge>Fix first</s-badge> : null}
                    </s-stack>
                    <s-text color="subdued">
                      {item.count} {item.count === 1 ? "page" : "pages"}
                    </s-text>
                  </s-stack>
                </s-clickable>
              ))}
            </s-stack>
          </s-section>

          {d.rule && (THEME_HELP[d.rule] || FIX_PAGES[RULES[d.rule].fix as FixArea]) ? (
            <s-banner tone="info" heading={`How to fix: ${RULES[d.rule].label}`}>
              <s-stack gap="small-200">
                {THEME_HELP[d.rule] ? <s-paragraph>{THEME_HELP[d.rule]}</s-paragraph> : null}
                {FIX_PAGES[RULES[d.rule].fix as FixArea] ? (
                  <s-box>
                    <s-button href={FIX_PAGES[RULES[d.rule].fix as FixArea]!.path}>{FIX_PAGES[RULES[d.rule].fix as FixArea]!.label}</s-button>
                  </s-box>
                ) : null}
              </s-stack>
            </s-banner>
          ) : null}

          <s-section heading={d.rule ? `Pages with: ${RULES[d.rule].label}` : "Pages, lowest score first"}>
            <s-stack gap="base">
              <s-stack direction="inline" gap="small-200">
                {[null, ...TYPES].map((t) => (
                  <s-button key={t ?? "all"} variant={d.type === t ? "secondary" : "tertiary"} onClick={() => setParam("type", t)}>
                    {t ? t[0].toUpperCase() + t.slice(1) : "All types"}
                  </s-button>
                ))}
                {d.rule ? (
                  <s-button variant="tertiary" onClick={() => setParam("rule", null)}>
                    Clear issue filter
                  </s-button>
                ) : null}
              </s-stack>

              {d.rows.length === 0 ? (
                <s-paragraph>No pages match.</s-paragraph>
              ) : (
                <s-table>
                  <s-table-header-row>
                    <s-table-header listSlot="primary">Page</s-table-header>
                    <s-table-header>Type</s-table-header>
                    <s-table-header format="numeric">Score</s-table-header>
                    <s-table-header>Issues</s-table-header>
                  </s-table-header-row>
                  <s-table-body>
                    {d.rows.map((row) => {
                      const shown = row.issues.filter((i) => !d.rule || i.rule === d.rule);
                      const fixes = [...new Set(shown.map((i) => RULES[i.rule]?.fix ?? null))]
                        .map((area) => (area ? { area, href: fixLink(area, row.resourceType, row.title) } : null))
                        .filter((f): f is { area: FixArea; href: string } => Boolean(f?.href));
                      return (
                        <s-table-row key={row.id}>
                          <s-table-cell>
                            <s-stack gap="small-100">
                              <s-link href={row.url} target="_blank">
                                {row.title || pathOf(row.url)}
                              </s-link>
                              <s-text color="subdued">{pathOf(row.url)}</s-text>
                              <s-stack direction="inline" gap="small-200">
                                {fixes.map((f) => (
                                  <s-link key={f.area} href={f.href}>
                                    {FIX_PAGES[f.area]!.label}
                                  </s-link>
                                ))}
                                {row.edit ? (
                                  <s-link href={row.edit} target="_top">
                                    Edit in Shopify
                                  </s-link>
                                ) : null}
                              </s-stack>
                            </s-stack>
                          </s-table-cell>
                          <s-table-cell>{row.resourceType}</s-table-cell>
                          <s-table-cell>
                            <s-badge tone={row.score >= 80 ? "success" : row.score >= 50 ? "warning" : "critical"}>{row.score}</s-badge>
                          </s-table-cell>
                          <s-table-cell>
                            <s-stack gap="small-100">
                              {shown.slice(0, 4).map((issue, n) => (
                                <s-text key={n} color={issue.severity === "notice" ? "subdued" : undefined}>
                                  {RULES[issue.rule]?.label ?? issue.rule}
                                  {issue.detail ? `: ${issue.detail}` : ""}
                                </s-text>
                              ))}
                              {shown.length > 4 ? <s-text color="subdued">+{shown.length - 4} more</s-text> : null}
                              {shown.length === 0 ? <s-text color="subdued">No issues</s-text> : null}
                            </s-stack>
                          </s-table-cell>
                        </s-table-row>
                      );
                    })}
                  </s-table-body>
                </s-table>
              )}
              <Pager page={d.page} total={d.total} size={d.pageSize} onGo={(n) => setParam("page", String(n))} />
            </s-stack>
          </s-section>
        </>
      )}
    </s-page>
  );
}

function pathOf(url: string) {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

function Pager({ page, total, size, onGo }: { page: number; total: number; size: number; onGo: (n: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / size));
  if (pages <= 1) return null;
  return (
    <s-stack direction="inline" gap="base" alignItems="center" justifyContent="center">
      <s-button variant="tertiary" disabled={page <= 1 || undefined} onClick={() => onGo(page - 1)}>
        Previous
      </s-button>
      <s-text>
        Page {page} of {pages}
      </s-text>
      <s-button variant="tertiary" disabled={page >= pages || undefined} onClick={() => onGo(page + 1)}>
        Next
      </s-button>
    </s-stack>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
