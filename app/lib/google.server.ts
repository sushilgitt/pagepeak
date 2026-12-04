import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import prisma from "../db.server";

/**
 * Google Search Console over OAuth 2.0 (read-only scope). Needs a Google
 * Cloud OAuth client ("Web application") with this redirect URI:
 *   {SHOPIFY_APP_URL}/google/callback
 *   PAGEPEAK_GOOGLE_CLIENT_ID / PAGEPEAK_GOOGLE_CLIENT_SECRET
 * The refresh token is stored encrypted with a key derived from the app secret.
 */

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const API = "https://www.googleapis.com/webmasters/v3";
export const GSC_SCOPE = "https://www.googleapis.com/auth/webmasters.readonly";
const STATE_TTL_MS = 10 * 60 * 1000;

const env = (name: string) => (process.env[name] || "").trim();

export function googleConfigured() {
  return Boolean(env("PAGEPEAK_GOOGLE_CLIENT_ID") && env("PAGEPEAK_GOOGLE_CLIENT_SECRET") && env("SHOPIFY_API_SECRET") && env("SHOPIFY_APP_URL"));
}

export function redirectUri() {
  return `${env("SHOPIFY_APP_URL").replace(/\/$/, "")}/google/callback`;
}

/** A Google failure the merchant can act on. */
export class GoogleError extends Error {}

let fetchGoogle: typeof fetch = (input, init) => fetch(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(30_000) });
export function setGoogleFetchForTests(fn: typeof fetch) {
  fetchGoogle = fn;
  tokens.clear();
}

// ---------------------------------------------------------------- secrets

function key(purpose: string) {
  return createHash("sha256").update(`pagepeak:${purpose}:${env("SHOPIFY_API_SECRET")}`).digest();
}

export function encrypt(text: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key("google-token"), iv);
  const data = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), data.toString("base64url")].join(".");
}

/** Null when the value was tampered with or the app secret changed. */
export function decrypt(value: string): string | null {
  const [version, iv, tag, data] = value.split(".");
  if (version !== "v1" || !iv || !tag || !data) return null;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key("google-token"), Buffer.from(iv, "base64url"));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

const sign = (payload: string) => createHmac("sha256", key("google-state")).update(payload).digest("base64url");

export function makeState(shopId: string, nonce: string, now = Date.now()): string {
  const payload = Buffer.from(JSON.stringify({ s: shopId, n: nonce, e: now + STATE_TTL_MS })).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

export function readState(state: string, now = Date.now()): { shopId: string; nonce: string } | null {
  const [payload, mac] = state.split(".");
  if (!payload || !mac) return null;
  const expected = Buffer.from(sign(payload));
  const given = Buffer.from(mac);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { s?: unknown; n?: unknown; e?: unknown };
    if (typeof data.s !== "string" || typeof data.n !== "string" || typeof data.e !== "number" || data.e < now) return null;
    return { shopId: data.s, nonce: data.n };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- OAuth

/** The Google consent URL for a shop; only the latest one issued works, once. */
export async function authUrl(shopId: string): Promise<string> {
  const nonce = randomBytes(18).toString("base64url");
  await prisma.googleConnection.upsert({ where: { shopId }, create: { shopId, pendingNonce: nonce }, update: { pendingNonce: nonce } });
  const query = new URLSearchParams({
    client_id: env("PAGEPEAK_GOOGLE_CLIENT_ID"),
    redirect_uri: redirectUri(),
    response_type: "code",
    scope: `openid email ${GSC_SCOPE}`,
    access_type: "offline",
    // Always ask, so Google sends a refresh token even on a reconnect.
    prompt: "consent",
    include_granted_scopes: "true",
    state: makeState(shopId, nonce),
  });
  return `${AUTH_URL}?${query}`;
}

type TokenResponse = { access_token?: string; refresh_token?: string; expires_in?: number; id_token?: string; scope?: string; error?: string; error_description?: string };

async function tokenRequest(params: Record<string, string>): Promise<TokenResponse> {
  const response = await fetchGoogle(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: env("PAGEPEAK_GOOGLE_CLIENT_ID"), client_secret: env("PAGEPEAK_GOOGLE_CLIENT_SECRET"), ...params }),
  });
  const body = (await response.json().catch(() => ({}))) as TokenResponse;
  if (!response.ok && !body.error) body.error = `http_${response.status}`;
  return body;
}

/** The email in an ID token straight from Google's token endpoint (TLS, so not re-verified). */
export function emailFromIdToken(idToken: string | undefined): string | null {
  const part = idToken?.split(".")[1];
  if (!part) return null;
  try {
    const claims = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as { email?: unknown };
    return typeof claims.email === "string" ? claims.email : null;
  } catch {
    return null;
  }
}

/** Finishes the OAuth round trip. Returns the shop id it was connected to. */
export async function completeOAuth(code: string, state: string): Promise<{ shopId: string; email: string | null }> {
  const parsed = readState(state);
  if (!parsed) throw new GoogleError("This sign-in link has expired. Start again from PagePeak.");
  // Claim the nonce atomically: a link works once, and only the newest one.
  const claimed = await prisma.googleConnection.updateMany({
    where: { shopId: parsed.shopId, pendingNonce: parsed.nonce },
    data: { pendingNonce: null },
  });
  if (!claimed.count) throw new GoogleError("This sign-in link was already used or replaced. Start again from PagePeak.");

  const token = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: redirectUri() });
  if (token.error || !token.refresh_token) {
    throw new GoogleError(token.error ? `Google refused the sign-in (${token.error}).` : "Google didn't grant offline access. Try again.");
  }
  if (!token.scope?.split(" ").includes(GSC_SCOPE)) {
    throw new GoogleError("Search Console access wasn't granted. Try again and tick the Search Console permission.");
  }
  const email = emailFromIdToken(token.id_token);
  await prisma.googleConnection.update({
    where: { shopId: parsed.shopId },
    data: { refreshToken: encrypt(token.refresh_token), email, connectedAt: new Date(), error: null, siteUrl: null },
  });
  if (token.access_token) tokens.set(parsed.shopId, { token: token.access_token, expires: Date.now() + (token.expires_in ?? 3600) * 1000 });
  return { shopId: parsed.shopId, email };
}

export async function disconnect(shopId: string) {
  const connection = await prisma.googleConnection.findUnique({ where: { shopId } });
  const refresh = connection?.refreshToken ? decrypt(connection.refreshToken) : null;
  tokens.delete(shopId);
  await prisma.googleConnection.deleteMany({ where: { shopId } });
  if (refresh) {
    await fetchGoogle(`${REVOKE_URL}?${new URLSearchParams({ token: refresh })}`, { method: "POST" }).catch(() => null);
  }
}

// ---------------------------------------------------------------- API

const tokens = new Map<string, { token: string; expires: number }>();

async function accessToken(shopId: string): Promise<string> {
  const cached = tokens.get(shopId);
  if (cached && cached.expires > Date.now() + 60_000) return cached.token;
  const connection = await prisma.googleConnection.findUnique({ where: { shopId } });
  const refresh = connection?.refreshToken ? decrypt(connection.refreshToken) : null;
  if (!refresh) throw new GoogleError("Connect Google Search Console first.");
  const token = await tokenRequest({ grant_type: "refresh_token", refresh_token: refresh });
  if (token.error === "invalid_grant") {
    await prisma.googleConnection.update({
      where: { shopId },
      data: { refreshToken: null, error: "Google access was removed or expired. Connect again." },
    });
    throw new GoogleError("Google access was removed or expired. Connect Search Console again.");
  }
  if (token.error || !token.access_token) throw new Error(`Google token refresh failed: ${token.error ?? "no token"}`);
  tokens.set(shopId, { token: token.access_token, expires: Date.now() + (token.expires_in ?? 3600) * 1000 });
  return token.access_token;
}

async function api<T>(shopId: string, path: string, body?: unknown): Promise<T> {
  const response = await fetchGoogle(`${API}${path}`, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${await accessToken(shopId)}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = (await response.json().catch(() => ({}))) as T & { error?: { message?: string } };
  if (response.status === 401) tokens.delete(shopId);
  if (response.status === 403) throw new GoogleError("This Google account can't read that Search Console property. Pick another, or connect an account with access.");
  if (!response.ok) throw new Error(`Search Console ${response.status}: ${data.error?.message ?? "request failed"}`);
  return data;
}

export type Site = { siteUrl: string; permissionLevel: string };

export async function listSites(shopId: string): Promise<Site[]> {
  const data = await api<{ siteEntry?: Site[] }>(shopId, "/sites");
  return (data.siteEntry ?? []).filter((s) => s.permissionLevel !== "siteUnverifiedUser");
}

/** The property that covers the storefront: a domain property first, then the exact URL prefix. */
export function matchSite(sites: Site[], storefront: string): string | null {
  let host: string;
  try {
    host = new URL(storefront).host.toLowerCase();
  } catch {
    return null;
  }
  const bare = host.replace(/^www\./, "");
  const candidates = [`sc-domain:${bare}`, `https://${host}/`, `https://www.${bare}/`, `https://${bare}/`];
  for (const c of candidates) if (sites.some((s) => s.siteUrl.toLowerCase() === c)) return sites.find((s) => s.siteUrl.toLowerCase() === c)!.siteUrl;
  return null;
}

export type Row = { keys: string[]; clicks: number; impressions: number; ctr: number; position: number };

export type AnalyticsQuery = {
  startDate: string;
  endDate: string;
  dimensions: ("query" | "page" | "date" | "country" | "device")[];
  rowLimit?: number;
  dataState?: "all" | "final";
  dimensionFilterGroups?: { filters: { dimension: string; operator: string; expression: string }[] }[];
};

export async function searchAnalytics(shopId: string, siteUrl: string, query: AnalyticsQuery): Promise<Row[]> {
  const data = await api<{ rows?: Row[] }>(shopId, `/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`, query);
  return data.rows ?? [];
}

/** "YYYY-MM-DD", `daysAgo` days before `now` (UTC). */
export function isoDay(daysAgo: number, now = Date.now()) {
  return new Date(now - daysAgo * 86_400_000).toISOString().slice(0, 10);
}
