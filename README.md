# PagePeak: SEO & AI search for Shopify

An embedded Shopify app that audits a store the way search engines and AI
assistants see it, then fixes meta tags, alt text, structured data, broken
links and speed. Roadmap and status: [`docs/ROADMAP.md`](docs/ROADMAP.md).

## Run locally

```sh
npm install
npm run db:up          # Postgres in Docker on localhost:5433
cp .env.example .env   # DATABASE_URL for prisma commands
npm run config:link    # once: create/link the Partner app (fills client_id)
npm run dev            # shopify app dev: tunnel, migrations, dev server
```

## Storefront

- **Theme app extension** `extensions/pagepeak-seo`: the *PagePeak SEO* app
  embed (JSON-LD). Merchants switch the
  embed on in the theme editor; the admin links there and detects it.
- **App proxy** `/apps/pagepeak/llms.txt`; the llms.txt page can add a
  `/llms.txt` URL redirect to it. `/apps/pagepeak/404` receives the embed's
  404 reports (logged; Pro can auto-redirect close matches).

## Checks

```sh
npm run typecheck
npm test                                     # unit tests, no database
npm run test:db                              # + database/end-to-end tests, one file at a time (needs db:up)
npx shopify theme check --path extensions/pagepeak-seo
```

## Environment

| Variable | |
|---|---|
| `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET`, `SHOPIFY_APP_URL`, `SCOPES` | set by `shopify app dev`; in production from the Partner dashboard (`SCOPES` must match `shopify.app.toml`) |
| `DATABASE_URL` | Postgres |
| `PAGEPEAK_AI_KEY` | Anthropic API key (or `ANTHROPIC_API_KEY`), or an OpenAI key (`sk-proj-…`, `sk-svcacct-…`), which switches every AI feature to OpenAI's Responses API. `PAGEPEAK_AI_PROVIDER=openai` / `anthropic` forces the choice. With OpenAI set the models too, e.g. `PAGEPEAK_AI_MODEL=gpt-5.4-mini` and `PAGEPEAK_AI_MODEL_BIG=gpt-5.5` (default `gpt-5.4-mini` for both) |
| `PAGEPEAK_AI_BASE_URL` | optional Anthropic-compatible gateway; OpenRouter keys (`sk-or-…`) use `https://openrouter.ai/api` automatically. Model ids are then OpenRouter's, e.g. `PAGEPEAK_AI_MODEL=anthropic/claude-haiku-5.5`, and web search (AI visibility sources) is unavailable |
| `PAGEPEAK_AI_MODEL`, `PAGEPEAK_AI_MODEL_BIG` | fast and advanced model; which plan gets which is `aiModel` in `plans.ts` (default `claude-opus-5-5`; BIG falls back to the fast one) |
| `PAGEPEAK_GOOGLE_CLIENT_ID` / `PAGEPEAK_GOOGLE_CLIENT_SECRET` | Google OAuth client ("Web application") for Search Console; authorized redirect URI `{SHOPIFY_APP_URL}/google/callback`, Search Console API enabled. Without it the Rankings page explains the setup |
| `PAGEPEAK_SUPPORT_EMAIL` / `PAGEPEAK_COMPANY` | support contact and operator name shown in the privacy policy (`/privacy`) |
| `PAGEPEAK_PSI_KEY` | optional Google API key for PageSpeed Insights (own quota; works without it) |
| `PAGEPEAK_WORKERS` | parallel background jobs per process (default 3) |
| `PAGEPEAK_WORKER=off` | web-only process (no job worker) |

## Launch

`docs/LAUNCH.md` covers pricing plans in the Partner Dashboard, the listing
(`docs/LISTING.md`), the App Store self-review and Built for Shopify.

## Deploy

Production runs from `deploy/docker-compose.prod.yml`: Postgres, the app
(migrations apply on start) and Caddy for HTTPS. On the server, in
`/opt/pagepeak` with a `.env` (see `.env.example`, plus `APP_HOST` and
`DB_PASSWORD`):

```sh
sh deploy/install.sh   # installs Docker if needed, builds, starts, waits for HTTPS
```

Check the server with `https://<APP_HOST>/healthz` (database connected?) or, on the server, `sh /opt/pagepeak/deploy/check.sh`.

Run it again to update. App config, webhooks, the app proxy and the theme
extension go to Shopify with `npm run deploy`; check `application_url` in
`shopify.app.toml` is the production host first (`npm run dev` repoints it to
the dev tunnel).

## Windows note

If Smart App Control blocks Rollup's native binary (`ERR_DLOPEN_FAILED`), the
`overrides` entry in `package.json` already swaps in `@rollup/wasm-node`.
