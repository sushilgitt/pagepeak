import * as chromeLauncher from "chrome-launcher";
import lighthouse from "lighthouse";
import { parsePsi, type PsiResult, type Strategy } from "./psi";

/**
 * Lab speed test for password-protected stores. PageSpeed Insights runs on
 * Google's servers and can't send a store password, so it only sees the
 * password page. Here Lighthouse (the engine behind PageSpeed) runs in
 * headless Chromium on our server, with the store's session cookie sent on
 * every request. Chrome comes from CHROME_PATH (the Docker image sets it);
 * locally, chrome-launcher finds the installed Chrome.
 *
 * Lab numbers only: no real-visitor (CrUX) data, and scores won't match
 * PageSpeed exactly, because the machine and network differ.
 */

const CHROME_FLAGS = ["--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage"];
const RUN_TIMEOUT_MS = 180_000;

// One browser at a time: a run takes a whole CPU, and the worker runs jobs in parallel.
let queue: Promise<unknown> = Promise.resolve();

export function runLab(url: string, strategy: Strategy, cookie: string): Promise<PsiResult> {
  const run = queue.then(() => measure(url, strategy, cookie));
  queue = run.catch(() => undefined);
  return run;
}

async function measure(url: string, strategy: Strategy, cookie: string): Promise<PsiResult> {
  const chrome = await chromeLauncher.launch({ chromePath: process.env.CHROME_PATH || undefined, chromeFlags: CHROME_FLAGS });
  try {
    const run = lighthouse(
      url,
      {
        port: chrome.port,
        logLevel: "silent",
        onlyCategories: ["performance"],
        // Mobile is Lighthouse's default; desktop is a preset.
        ...(strategy === "desktop" ? { preset: "desktop" as const } : {}),
        ...(cookie ? { extraHeaders: { Cookie: cookie } } : {}),
      },
      undefined,
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("The lab test timed out.")), RUN_TIMEOUT_MS);
    });
    try {
      const result = await Promise.race([run, timeout]);
      if (!result?.lhr) throw new Error(`The lab test of ${url} returned no result.`);
      return parsePsi({ lighthouseResult: result.lhr });
    } finally {
      clearTimeout(timer);
    }
  } finally {
    await chrome.kill();
  }
}
