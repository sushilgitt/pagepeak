import { describe, expect, it } from "vitest";
import { ensureFaqDefinitions } from "./faq.server";

function fakeAdmin(respond: (definition: Record<string, unknown>) => { userErrors: { code?: string; message: string }[] }) {
  const definitions: Record<string, unknown>[] = [];
  const admin = {
    graphql: async (query: string, options?: { variables?: Record<string, unknown> }) => ({
      json: async () => {
        if (!query.includes("PagePeakFaqDefinition")) throw new Error("unexpected query");
        const definition = options!.variables!.definition as Record<string, unknown>;
        definitions.push(definition);
        return { data: { metafieldDefinitionCreate: respond(definition) } };
      },
    }),
  };
  return { admin, definitions };
}

describe("ensureFaqDefinitions", () => {
  it("creates a storefront-readable json definition for each owner type", async () => {
    const { admin, definitions } = fakeAdmin(() => ({ userErrors: [] }));
    await ensureFaqDefinitions(admin);
    expect(definitions.map((d) => d.ownerType).sort()).toEqual(["ARTICLE", "COLLECTION", "PAGE", "PRODUCT"]);
    for (const d of definitions) {
      expect(d).toMatchObject({ namespace: "pagepeak", key: "faq", type: "json", access: { storefront: "PUBLIC_READ" } });
    }
  });

  it("treats an existing definition (TAKEN) as done", async () => {
    const { admin } = fakeAdmin(() => ({ userErrors: [{ code: "TAKEN", message: "Key is in use" }] }));
    await expect(ensureFaqDefinitions(admin)).resolves.toBeUndefined();
  });

  it("throws on any other user error so the merchant sees it", async () => {
    const { admin } = fakeAdmin(() => ({ userErrors: [{ code: "INVALID", message: "Access denied" }] }));
    await expect(ensureFaqDefinitions(admin)).rejects.toThrow("FAQ definition: Access denied");
  });
});
