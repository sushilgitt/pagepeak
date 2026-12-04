import prisma from "../db.server";

/**
 * GET /healthz: public liveness check for uptime monitors and deploys. Says
 * whether the app can reach its database and how many migrations are applied;
 * never includes connection details or errors.
 */
export const loader = async () => {
  try {
    const [{ count }] = await prisma.$queryRaw<{ count: bigint }[]>`SELECT count(*) FROM "_prisma_migrations" WHERE finished_at IS NOT NULL`;
    return Response.json({ status: "ok", database: "connected", migrations: Number(count) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("Health check: database unreachable", error);
    return Response.json({ status: "error", database: "unreachable" }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
};
