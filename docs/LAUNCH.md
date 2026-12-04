# Launching PagePeak on the Shopify App Store

What's done in code, and what has to be done by hand in the Partner
Dashboard, on the server and in the listing. Work top to bottom.

## 1. Production server

Set these in `.env` on the server (see README for all variables):

| Variable | Why |
| --- | --- |
| `PAGEPEAK_AI_KEY` | Every AI feature (meta tags, alt text, FAQs, blog, visibility, translations, competitor insights). Without it merchants see "AI writing isn't available right now". |
| `PAGEPEAK_SUPPORT_EMAIL` | Shown in the privacy policy (`/privacy`). Use a support mailbox, not a personal address. |
| `PAGEPEAK_COMPANY` | Legal name of the operator, shown in the privacy policy. |
| `PAGEPEAK_GOOGLE_CLIENT_ID` / `PAGEPEAK_GOOGLE_CLIENT_SECRET` | Search Console. Google Cloud OAuth client ("Web application"), redirect URI `https://<APP_HOST>/google/callback`, Search Console API enabled. Google's OAuth consent screen must be published (and, for the `webmasters.readonly` scope, verified) before other Google accounts can connect. |
| `PAGEPEAK_AI_MODEL` / `PAGEPEAK_AI_MODEL_BIG` | Fast and advanced models. Free uses the fast one; Pro the advanced one for articles and competitor insights; Premium the advanced one for everything (`plans.ts` `aiModel`). With OpenRouter: `anthropic/claude-haiku-5.5` and `anthropic/claude-sonnet-5.5`. |
| `PAGEPEAK_PSI_KEY` | Optional: an own PageSpeed Insights quota. |

**Domain.** `*.sslip.io` works, but for a public listing use a domain you
own (e.g. `app.pagepeak.io`): changing the app URL later means updating
`shopify.app.toml` (application_url, redirect URLs, app proxy) and running
`npx shopify app deploy`, and Google's redirect URI too.

## 2. Pricing (Shopify App Pricing, Partner Dashboard)

PagePeak never creates charges itself. It links to Shopify's hosted plan page
and reads the active subscription on every admin load
(`billing.server.ts`), matching plans by handle or name prefix: anything
starting with `pro` is Pro, `premium` is Premium, no subscription is Free.

Partner Dashboard → Apps → PagePeak → **App distribution → Manage pricing →
Shopify App Pricing**. Create these public plans (prices are the ones in
`app/lib/plans.ts`; change both together):

| Plan | Price | Annual | Handle starts with | Welcome link |
| --- | --- | --- | --- | --- |
| Free | $0 | – | (free plan) | `/app` |
| Pro | $24.99 / 30 days | $239.90 / year | `pro` | `/app` |
| Premium | $49.99 / 30 days | $479.90 / year | `premium` | `/app` |

- A 7-day free trial on Pro and Premium is a good default (Shopify handles
  trials; PagePeak just sees an active subscription).
- Plan feature lists: copy the lines from the Plans page (`app.plans.tsx`).
- Test on a development store: paid plans are free there. Check that choosing
  Pro lands on `/app` with the Pro limits, downgrading to Free works from the
  Plans page, and that uninstall → reinstall asks for the plan again without
  errors.

## 3. App Store listing

- Copy: `docs/LISTING.md`.
- Privacy policy URL: `https://<APP_HOST>/privacy`.
- App icon 1200×1200 (no text, no screenshots in it).
- Screenshots 1600×900, at least 3: Dashboard (setup guide + score), SEO
  audit, Meta tags (bulk AI), Structured data, AI visibility, Rankings. Use a
  store with realistic products; crop out browser chrome and personal data.
- Demo screencast (≤ 3 min): install → setup guide → switch on the embed →
  run an audit → fix meta tags with AI → structured data in Google's Rich
  Results Test.
- Support: email and a help page or FAQ URL. Emergency developer contact in
  the Partner Dashboard.
- **Instructions for reviewers** (paste into the submission form):
  > PagePeak needs no account or setup outside Shopify. After install, the
  > dashboard's setup guide links to every step. To see storefront output,
  > switch on the PagePeak SEO app embed (the guide's "Open theme editor"
  > button does it), then view any product page source for the JSON-LD.
  > Paid features can be tried by choosing Pro on the Plans page (free on
  > development stores). Search Console needs a Google account with a
  > verified property; everything else works without it.

## 4. App Store requirements (self-review, 4 Dec 2026)

Checked against Shopify's
[self-review requirements](https://shopify.dev/docs/apps/launch/app-store-review/app-store-ai-self-review-requirements)
(groups 1.1, 1.2, 2.2, 2.3, 3.1, 3.2 and 5.1 apply; 5.2–5.10 are payments,
checkout, subscriptions, channels etc. and don't).

Fixed in phase 8:
- 5.1.1: audit hints and the Indexing page no longer tell merchants to edit
  theme code.
- 5.1.3: setup guide on the dashboard with theme-editor deep links for the
  app embed and the FAQ block; step-by-step instructions on the FAQs page.
- Merchant-facing messages no longer name server environment variables.

Passing in code: session-token auth through the React Router app package
(1.1.1); App Pricing only, no off-platform charges (1.2.x); GraphQL Admin
API only (2.2.4); App Bridge via `AppProvider` (2.2.3); no shop-domain input
anywhere (2.3.1); OAuth on install and reinstall, `ensureShop` revives an
uninstalled shop (2.3.2–2.3.4); HTTPS via Caddy (3.1.1); no restricted scopes
(3.2.x); theme app extension only, no Asset API writes (5.1.1); no customer
data collected (5.1.5).

Check by hand before submitting:
- 1.2.2 / 1.2.3: decline a charge, change plans and reinstall on a dev store
  (section 2).
- 3.1.1: the production certificate is valid (Caddy renews it).
- Listing copy stays factual: no ranking guarantees, no "#1".

## 5. Built for Shopify

In place: embedded app, Polaris web components, App Bridge, theme app
extension only, mandatory privacy webhooks, managed pricing, GraphQL only,
setup guide, small storefront footprint (one deferred 1.3 KB gzipped script,
inline JSON-LD, no stylesheets on pages without the FAQ block, nothing loaded
in the theme editor).

Measured by Shopify after launch (check the current thresholds on
shopify.dev): admin performance from App Bridge web vitals (LCP, CLS, INP at
the 75th percentile), storefront Lighthouse impact, install and review
counts. Keep admin loaders fast: pages that call Shopify or Google several
times (Rankings, Indexing) are the ones to watch.
