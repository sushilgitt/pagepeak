import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { adminContext } from "../lib/context.server";
import { appHandle } from "../lib/billing.server";
import { PLAN_ORDER, PLANS, type PlanDef } from "../lib/plans";
import { PlanButton } from "../components/PlanButton";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, shop } = await adminContext(request);
  const plans = PLAN_ORDER.map((id) => {
    const def = PLANS[id];
    return { id, name: def.name, monthly: def.monthly, annual: def.annual, blurb: def.blurb, lines: planLines(def) };
  });
  return { current: shop.plan, plans, handle: await appHandle(admin) };
};

const limit = (n: number) => (Number.isFinite(n) ? n.toLocaleString("en-US") : "Unlimited");

function planLines(def: PlanDef): string[] {
  const f = def.features;
  return [
    `${limit(def.limits.auditPages)} audit pages / 30 days`,
    `${limit(def.limits.ai)} AI credits / 30 days`,
    `${limit(def.limits.images)} image compressions / 30 days`,
    f.richSchema ? "Rich structured data (Product, FAQ, Article…)" : "Basic structured data",
    f.bulkMeta ? "Bulk meta tags & alt text (templates or AI)" : "Meta tags & alt text one at a time",
    ...(f.llmsTxt ? ["llms.txt for AI search"] : []),
    ...(f.autoRedirect ? ["Automatic 404 redirects"] : []),
    `Speed: ${{ basic: "basic", boost: "boost", max: "max" }[f.speed]}`,
    "AI blog articles, AI visibility checks and translations (with AI credits)",
    f.aiModel === "advanced" ? "Advanced AI model for all writing" : f.aiModel === "mixed" ? "Advanced AI model for blog articles and competitor insights" : "Fast AI model",
    f.rankTracking ? `Search Console rank tracking: ${f.rankTracking} keywords` : "Search Console top searches",
    ...(f.competitors ? ["Competitor analysis"] : []),
    ...(f.internalLinks ? ["AI internal linking"] : []),
  ];
}

export default function Plans() {
  const { current, plans, handle } = useLoaderData<typeof loader>();
  return (
    <s-page heading="Plans">
      <s-grid gridTemplateColumns="repeat(auto-fit, minmax(240px, 1fr))" gap="base">
        {plans.map((plan) => (
          <s-section key={plan.id} heading={plan.name}>
            <s-stack gap="base">
              <s-stack gap="small-100">
                <s-heading>{plan.monthly ? `$${plan.monthly}/month` : "Free"}</s-heading>
                {plan.annual ? <s-text color="subdued">or ${plan.annual}/year</s-text> : null}
                <s-text color="subdued">{plan.blurb}</s-text>
              </s-stack>
              <s-unordered-list>
                {plan.lines.map((line) => (
                  <s-list-item key={line}>{line}</s-list-item>
                ))}
              </s-unordered-list>
              {plan.id === current ? (
                <s-badge tone="success">Current plan</s-badge>
              ) : (
                <s-box>
                  <PlanButton handle={handle} variant={plan.id === "FREE" ? "secondary" : "primary"}>
                    {plan.id === "FREE" ? "Change plan" : `Choose ${plan.name}`}
                  </PlanButton>
                </s-box>
              )}
            </s-stack>
          </s-section>
        ))}
      </s-grid>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
