# PagePeak roadmap

PagePeak is an SEO and AI-search (GEO) toolkit for Shopify stores, built from
scratch. Status: [x] done, [~] in progress, [ ] to do. Tick items in the same
commit that finishes them.

## Principles
- Audit the **rendered storefront HTML** (what Google and AI crawlers see),
  never admin fields alone.
- Everything that touches the storefront goes through a **theme app extension**
  (app embed) configured by one app-data metafield, so uninstalling leaves
  nothing behind in the theme.
- Long work (crawls, bulk edits, AI batches) is a **background job** with
  progress, cancel and retry.
- Metered usage is a **ledger**: charge before the work, refund if it fails.

## Phase 1: Foundation ✅
- [x] React Router 7 app template, Polaris web components, App Bridge
- [x] Prisma/Postgres schema: Session, Shop, Job, Usage; docker-compose Postgres
- [x] Shop provisioning (afterAuth + loader), profile sync, uninstall handling
- [x] Webhooks: app/uninstalled, app/scopes_update, GDPR compliance topics
- [x] Postgres job queue (`FOR UPDATE SKIP LOCKED`), worker, retries, cancel, progress UI
- [x] Plans (Free / Pro / Premium) + usage ledger with 30-day periods
- [x] Managed pricing: plan sync from active subscriptions, hosted plan page
- [x] Typed settings with defaults; Settings page (storefront password, AI voice)
- [x] AI module (Claude via official SDK, structured JSON output)
- [x] Dashboard shell with setup checklist and usage meters
- [x] Unit tests + DB integration tests

## Phase 2: SEO audit ✅
- [x] Storefront crawler: password-protected stores, 429 backoff, HEAD→GET fallback, concurrency
- [x] HTML parser → page facts (title, meta, H1, alt, canonical, robots, OG, JSON-LD, word count)
- [x] Pure rules + per-page and site scores; duplicate titles/descriptions
- [x] Internal broken-link check (skips cart/checkout/account)
- [x] Audit pages charged up front, refunded on cancel/failure; last 10 audits kept
- [x] Audit page: score, issues by rule, type filter, pagination, theme fix help, "Edit in Shopify" links
- [x] Dashboard: score, trend, top issues, audit progress
- [x] "Fix" buttons into PagePeak's own editors (meta, alt, structured data, redirects, speed)

## Phase 3: Meta tags & alt text
- [x] Resource listing (products, collections, pages, articles) with SEO fields
- [x] Meta editor: per-resource, bulk, templates with placeholders, live SERP preview
- [x] AI meta titles/descriptions (credits)
- [x] Image alt text: template + AI vision, bulk jobs
- [x] Auto-apply to new products (products/create webhook)

## Phase 4: Storefront: structured data, llms.txt, FAQs
- [x] Theme app extension (app embed) reading `app.metafields.pagepeak.config`
- [x] JSON-LD: Organization, WebSite+SearchAction, Product (+reviews), Breadcrumb, Article, Collection, LocalBusiness
- [x] Embed status detection + deep link to the theme editor
- [x] llms.txt via app proxy
- [ ] ~~Product FAQs (AI draft + editor) → FAQPage JSON-LD~~ removed at the owner's request (2026-12-16)

## Phase 5: Links & redirects
- [x] Broken links list, one-click redirects (`urlRedirectCreate`)
- [x] 404 monitor (embed beacon → app proxy), suggested targets, auto-redirect rules

## Phase 6: Images & speed
- [x] Image compression (sharp) with backup to Files + restore; SEO file names
- [x] Speed embed: prefetch on press / hover / prerender by plan level, preconnect (theme "lazy images" left out: a deferred script runs after the browser has already fetched them)
- [x] Core Web Vitals via PageSpeed Insights, before/after history
- [x] Speed test for password-protected stores: Lighthouse in headless Chromium, unlocked with the storefront password (PageSpeed can't send one)

## Phase 7: Content & growth
- [x] AI blog: keyword → outline → draft → publish, scheduling
- [x] Google Search Console connect; rank tracking
- [x] AI-search visibility checks; competitor analysis
- [x] Translations for meta/alt; robots/noindex controls

## Phase 8: Launch
- [ ] Partner-dashboard managed pricing plans (handles `pro`, `premium`): code ready; create the plans by hand, docs/LAUNCH.md §2
- [x] Onboarding, privacy policy, App Store listing, Built for Shopify checks
