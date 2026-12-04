import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import zlib from "node:zlib";

/**
 * Fetches a page from a URL a merchant typed in (a competitor's site), so it
 * must never reach the server's own network: only http(s) on ports 80/443,
 * and every address a host name resolves to must be public. The check runs
 * in the socket's own DNS lookup, so a host can't resolve to a public
 * address for the check and a private one for the connection. Redirects
 * are followed by hand and checked the same way.
 */

const blocked = new net.BlockList();
for (const [ip, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blocked.addSubnet(ip, prefix, "ipv4");
}
for (const [ip, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["64:ff9b::", 96],
  ["100::", 64],
  ["2001:db8::", 32],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  blocked.addSubnet(ip, prefix, "ipv6");
}

export function isPublicAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return !blocked.check(address, "ipv4");
  if (family !== 6) return false;
  // IPv4-mapped and -compatible addresses (::ffff:10.0.0.1, ::ffff:a00:1) hide an IPv4 address.
  const lower = address.toLowerCase();
  const dotted = /^::(?:ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/.exec(lower);
  if (dotted) return isPublicAddress(dotted[1]);
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (hex) return isPublicAddress(hexPairToV4(hex[1], hex[2]));
  return !blocked.check(address, "ipv6");
}

function hexPairToV4(a: string, b: string) {
  const hi = parseInt(a, 16);
  const lo = parseInt(b, 16);
  return [hi >> 8, hi & 255, lo >> 8, lo & 255].join(".");
}

export class UnsafeUrlError extends Error {}

/** Throws UnsafeUrlError for anything but a public http(s) URL on a standard port. */
export function checkUrl(input: string): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new UnsafeUrlError("That isn't a valid web address.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new UnsafeUrlError("Only web addresses (http or https) can be checked.");
  if (url.username || url.password) throw new UnsafeUrlError("Web addresses with a login can't be checked.");
  if (url.port && url.port !== "80" && url.port !== "443") throw new UnsafeUrlError("Only standard web ports can be checked.");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host) && !isPublicAddress(host)) throw new UnsafeUrlError("That address isn't on the public internet.");
  if (!net.isIP(host) && (!host.includes(".") || /\.(local|localhost|internal|lan|home|corp)$/i.test(host) || host === "localhost")) {
    throw new UnsafeUrlError("That address isn't on the public internet.");
  }
  return url;
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void;

function guardedLookup(hostname: string, options: dns.LookupOptions, callback: LookupCallback) {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, "");
    const list = addresses as dns.LookupAddress[];
    if (!list.length || list.some((a) => !isPublicAddress(a.address))) {
      const error: NodeJS.ErrnoException = new Error(`${hostname} resolves to a non-public address`);
      error.code = "EPAGEPEAKBLOCKED";
      return callback(error, "");
    }
    if (options.all) callback(null, list);
    else callback(null, list[0].address, list[0].family);
  });
}

export type SafeResponse = { url: string; finalUrl: string; status: number; headers: http.IncomingHttpHeaders; body: string; ms: number; bytes: number };

export type SafeFetchOptions = { timeoutMs?: number; maxBytes?: number; maxRedirects?: number; userAgent?: string };

/** GET with all the checks above. Bodies over maxBytes are cut off (bytes counts what was read). */
export async function safeFetch(input: string, options: SafeFetchOptions = {}): Promise<SafeResponse> {
  const { timeoutMs = 15_000, maxBytes = 3_000_000, maxRedirects = 4 } = options;
  const started = Date.now();
  let url = checkUrl(input);
  for (let hop = 0; ; hop++) {
    const response = await request(url, timeoutMs, maxBytes, options.userAgent);
    const location = response.headers.location;
    if (response.status >= 300 && response.status < 400 && location) {
      if (hop >= maxRedirects) throw new UnsafeUrlError("Too many redirects.");
      url = checkUrl(new URL(location, url).toString());
      continue;
    }
    return { url: input, finalUrl: url.toString(), status: response.status, headers: response.headers, body: response.body, ms: Date.now() - started, bytes: response.bytes };
  }
}

function request(url: URL, timeoutMs: number, maxBytes: number, userAgent?: string) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string; bytes: number }>((resolve, reject) => {
    const lib = url.protocol === "https:" ? https : http;
    const req = lib.request(
      url,
      {
        method: "GET",
        lookup: guardedLookup as unknown as typeof dns.lookup,
        timeout: timeoutMs,
        headers: {
          "User-Agent": userAgent ?? "Mozilla/5.0 (compatible; PagePeakBot/1.0; +https://apps.shopify.com)",
          Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5",
          "Accept-Encoding": "gzip, deflate, br",
        },
      },
      (res) => {
        const encoding = String(res.headers["content-encoding"] ?? "").toLowerCase();
        const stream =
          encoding === "gzip" ? res.pipe(zlib.createGunzip()) : encoding === "deflate" ? res.pipe(zlib.createInflate()) : encoding === "br" ? res.pipe(zlib.createBrotliDecompress()) : res;
        const chunks: Buffer[] = [];
        let bytes = 0;
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8"), bytes });
        };
        stream.on("data", (chunk: Buffer) => {
          if (done) return;
          const room = maxBytes - bytes;
          chunks.push(room < chunk.length ? chunk.subarray(0, room) : chunk);
          bytes += chunk.length;
          if (bytes >= maxBytes) {
            finish();
            req.destroy();
          }
        });
        stream.on("end", finish);
        stream.on("error", (error) => (done ? undefined : reject(error)));
      },
    );
    req.on("timeout", () => req.destroy(new Error("The site took too long to answer.")));
    req.on("error", (error: NodeJS.ErrnoException) => {
      reject(error.code === "EPAGEPEAKBLOCKED" ? new UnsafeUrlError("That address isn't on the public internet.") : error);
    });
    req.end();
  });
}

/** "https://www.Example.com/shop?x" or "example.com" → "example.com"; null when it isn't a public host name. */
export function normalizeDomain(input: string): string | null {
  const text = input.trim().toLowerCase();
  if (!text) return null;
  try {
    const url = new URL(/^https?:\/\//.test(text) ? text : `https://${text}`);
    const host = url.hostname.replace(/^www\./, "");
    if (net.isIP(host.replace(/^\[|\]$/g, "")) || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) || host.length > 253) return null;
    if (/\.(local|localhost|internal|lan|home|corp)$/.test(host)) return null;
    return host;
  } catch {
    return null;
  }
}
