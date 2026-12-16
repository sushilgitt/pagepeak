/**
 * Reads the live storefront the way a search engine does. A password-
 * protected store (development store, pre-launch) is unlocked with the
 * storefront password from Settings; the session cookie is then sent with
 * every request to the store's own host.
 */

const USER_AGENT = "Mozilla/5.0 (compatible; PagePeakBot/1.0; +https://apps.shopify.com)";
const TIMEOUT_MS = 20_000;
const MAX_429_RETRIES = 3;

export interface Fetched {
  url: string;
  finalUrl: string;
  /** HTTP status; 0 = unreachable (DNS, TLS, timeout). */
  status: number;
  html: string;
  ms: number;
}

export class Storefront {
  private cookie = "";

  constructor(
    private readonly base: string,
    private readonly password?: string | null,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {}

  /** Unlocks a password-protected store. True when the store is open afterwards. */
  async unlock(): Promise<boolean> {
    if (!this.password) return false;
    try {
      const response = await fetch(new URL("/password", this.base), {
        method: "POST",
        redirect: "manual",
        headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": USER_AGENT },
        body: new URLSearchParams({ form_type: "storefront_password", utf8: "✓", password: this.password }),
      });
      this.cookie = response.headers
        .getSetCookie()
        .map((cookie) => cookie.split(";")[0])
        .join("; ");
    } catch {
      return false;
    }
    const home = await this.get(this.base);
    return !isPasswordPage(home.html, home.finalUrl);
  }

  /** The Cookie header set by unlock(), for requests made outside this class. */
  sessionCookie(): string {
    return this.cookie;
  }

  async get(url: string, method: "GET" | "HEAD" = "GET"): Promise<Fetched> {
    const started = Date.now();
    for (let attempt = 0; ; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
      try {
        const response = await fetch(url, {
          method,
          redirect: "follow",
          signal: controller.signal,
          headers: {
            "User-Agent": USER_AGENT,
            Accept: "text/html,application/xhtml+xml",
            ...(this.cookie && sameHost(url, this.base) ? { Cookie: this.cookie } : {}),
          },
        });
        // Shopify rate-limits fast crawlers: wait as asked, then try again.
        if (response.status === 429 && attempt < MAX_429_RETRIES) {
          await response.body?.cancel();
          await this.sleep(retryAfterMs(response.headers.get("retry-after"), attempt));
          continue;
        }
        const html = method === "GET" ? await response.text() : "";
        return { url, finalUrl: response.url || url, status: response.status, html, ms: Date.now() - started };
      } catch {
        return { url, finalUrl: url, status: 0, html: "", ms: Date.now() - started };
      } finally {
        clearTimeout(timer);
      }
    }
  }

  /** Status of a link: HEAD first (cheap), GET when a server refuses HEAD. */
  async status(url: string): Promise<number> {
    const head = await this.get(url, "HEAD");
    if (head.status === 0 || head.status === 403 || head.status === 405) return (await this.get(url)).status;
    return head.status;
  }
}

/** Retry-After in seconds or as a date; otherwise 2s, 4s, 8s. Capped at 30s. */
export function retryAfterMs(header: string | null, attempt: number): number {
  const fallback = 2000 * 2 ** attempt;
  if (!header) return fallback;
  const seconds = Number(header);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now();
  return Math.min(30_000, Math.max(500, Number.isFinite(ms) ? ms : fallback));
}

export type PasswordCheck = "open" | "unlocked" | "locked" | "unreachable";

/**
 * Tries a storefront password once, without saving anything. "open": the store
 * has no password (or it was removed). "unlocked": the password opened it.
 * "locked": the password is missing or wrong.
 */
export async function checkStorefrontPassword(base: string, password?: string | null): Promise<PasswordCheck> {
  return (await storefrontSession(base, password)).state;
}

/**
 * Unlocks a password store and returns the Cookie header that keeps it open,
 * for a browser that loads the real pages (speed tests). Empty when no
 * unlock was needed or it failed.
 */
export async function storefrontSession(base: string, password?: string | null): Promise<{ state: PasswordCheck; cookie: string }> {
  const storefront = new Storefront(base, password);
  const home = await storefront.get(base);
  if (home.status === 0) return { state: "unreachable", cookie: "" };
  if (!isPasswordPage(home.html, home.finalUrl)) return { state: "open", cookie: "" };
  const unlocked = await storefront.unlock();
  return { state: unlocked ? "unlocked" : "locked", cookie: unlocked ? storefront.sessionCookie() : "" };
}

/**
 * A Storefront that has unlocked a password store, so its answers are the real
 * pages and not the password page (which answers 200 for every path).
 */
export async function unlockedStorefront(base: string, password?: string | null): Promise<Storefront> {
  const storefront = new Storefront(base, password);
  await storefront.unlock();
  return storefront;
}

/** Shopify's password page: the store isn't open to crawlers. */
export function isPasswordPage(html: string, finalUrl: string) {
  try {
    if (/\/password\/?$/.test(new URL(finalUrl).pathname)) return true;
  } catch {
    // not a URL; fall through to the markup check
  }
  return /template-password/.test(html);
}

export function sameHost(a: string, b: string) {
  try {
    return new URL(a).host.replace(/^www\./, "") === new URL(b).host.replace(/^www\./, "");
  } catch {
    return false;
  }
}

/** Runs `worker` over `items`, at most `limit` at a time, keeping order. */
export async function mapLimit<T, R>(items: T[], limit: number, worker: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await worker(items[index], index);
      }
    }),
  );
  return results;
}
