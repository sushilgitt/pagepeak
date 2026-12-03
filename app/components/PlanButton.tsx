import type { ReactNode } from "react";

/**
 * Opens Shopify's hosted plan page (managed pricing). `shopify://admin/…`
 * with target `_top` makes App Bridge navigate the admin itself; a server
 * redirect from inside the iframe would fail.
 */
export function openPricingPage(handle: string) {
  window.open(`shopify://admin/charges/${handle}/pricing_plans`, "_top");
}

export function PlanButton(props: {
  handle: string;
  children: ReactNode;
  variant?: "primary" | "secondary" | "tertiary";
  slot?: Lowercase<string>;
}) {
  return (
    <s-button slot={props.slot} variant={props.variant} onClick={() => openPricingPage(props.handle)}>
      {props.children}
    </s-button>
  );
}
