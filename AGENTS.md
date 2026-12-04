# PagePeak: notes for agents

SEO & GEO toolkit for Shopify: React Router 7 app template, Polaris web
components (`s-*`), Prisma/Postgres. Roadmap: `docs/ROADMAP.md`; tick items
in the commit that finishes them.

## Layout
- `app/lib/jobs.server.ts`: Postgres job queue. Long work is a job:
  `registerJob(type, handler)` in its feature module, and that module is
  imported from `app/lib/worker.server.ts`. The admin polls `/app/jobs/:id`
  via `components/JobProgress.tsx`. Throw `PermanentError` for failures a
  retry won't fix.
- `app/lib/usage.server.ts` + `plans.ts`: metered usage. `spend()` before the
  work, `refund()` if it fails. Feature gates: `hasFeature(plan, feature)`.
- `app/lib/settings.ts`: typed `Shop.settings` with defaults; save with
  `saveSettings()` (`context.server.ts`). Add new options to the defaults; no
  migration needed.
- `app/lib/billing.server.ts`: managed pricing; plan synced on every admin load.
- `app/lib/ai.server.ts`: the only place that calls a model (`askJson` with a
  JSON schema). Errors are `AiError` with merchant-readable messages.
- Admin GraphQL goes through `gql()` / `assertNoUserErrors()` (`shop.server.ts`);
  name operations `PagePeak…`.
- Storefront: `extensions/pagepeak-seo` (theme app extension) reads only the
  app-data metafield `pagepeak.config`. `publish.server.ts` builds it from
  settings + plan and republishes from the `/app` layout loader whenever its
  hash (`Shop.configHash`) changes, so new storefront options go in
  `storefrontConfig()` and need no extra publish call. Liquid is tested by
  rendering it with liquidjs (`storefront.test.ts`); check it with
  `npx shopify theme check --path extensions/pagepeak-seo`.
- App proxy `/apps/pagepeak/*` → routes `proxy.*` (`authenticate.public.appProxy`).
- Images: never replace a product image before its original is stored in the
  merchant's Files and READY (`images.server.ts`); the integration test checks
  the call order. Image jobs run one at a time per shop (`activeImageJob`).
- Anything fetched from a URL a merchant typed (competitors) goes through
  `safeFetch` (`safe-fetch.server.ts`), which refuses private addresses.
- AI-written HTML goes through `sanitizeHtml` (`blog.server.ts`); AI articles
  may only link to store paths PagePeak offered the model.
- Google tokens are encrypted (`google.server.ts`); the OAuth `state` is
  signed and single-use per shop (`GoogleConnection.pendingNonce`).
- New kinds of stored data must be added to the privacy policy
  (`routes/privacy.tsx`). Merchant-facing text never names env variables
  (`lib/messages.ts`) or tells merchants to edit theme code (App Store 5.1.1).
- DB tests run one file at a time: every file's job worker claims any
  registered job type from the shared database.
- Route components can't import from `*.server` modules (constants included);
  pass values through loader data.
- Polaris form fields: use the wrappers in `components/fields.tsx` (React 18
  doesn't bind web-component events/properties).

- Production runs `server.mjs` (react-router-serve plus `trust proxy`): behind
  Caddy, React Router's CSRF check rejects every action unless the request
  URL is rebuilt from X-Forwarded-Proto/Host.

## Checks
`npm run typecheck` and `npm test` must pass before a commit.
