import { describe, expect, it } from "vitest";
import { loader } from "../routes/healthz";

// Needs Postgres: skipped unless PAGEPEAK_DB_TESTS=1.
describe.skipIf(process.env.PAGEPEAK_DB_TESTS !== "1")("/healthz", () => {
  it("reports the database as connected, with applied migrations", async () => {
    const res = await loader();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ status: "ok", database: "connected" });
    expect(body.migrations).toBeGreaterThan(0);
  });
});
