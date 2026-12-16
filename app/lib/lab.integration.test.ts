/**
 * Runs the lab speed test against a real password-protected store. Needs
 * Chrome installed and these variables (never stored in the repo):
 *   PAGEPEAK_LAB_URL       e.g. https://your-store.myshopify.com
 *   PAGEPEAK_LAB_PASSWORD  the storefront password
 */
import { describe, expect, it } from "vitest";

const url = process.env.PAGEPEAK_LAB_URL;
const password = process.env.PAGEPEAK_LAB_PASSWORD;

describe.skipIf(!url || !password)("lab speed test on a password-protected store", () => {
  it("unlocks the store and measures a real page, not the password page", async () => {
    const { storefrontSession } = await import("./storefront.server");
    const { runLab } = await import("./lab.server");
    const session = await storefrontSession(url!, password!);
    expect(session.state).toBe("unlocked");
    expect(session.cookie).not.toBe("");

    const result = await runLab(`${url!.replace(/\/$/, "")}/`, "mobile", session.cookie);
    expect(result.finalUrl).not.toMatch(/\/password\/?$/);
    expect(result.score).toEqual(expect.any(Number));
    expect(result.lcpMs).toEqual(expect.any(Number));
    expect(result.field).toBeNull();
  }, 240_000);
});
