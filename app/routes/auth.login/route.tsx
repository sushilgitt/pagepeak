import type { LoaderFunctionArgs } from "react-router";
import { AppProvider } from "@shopify/shopify-app-react-router/react";
import { login } from "../../shopify.server";

/**
 * `/auth/login?shop=…` starts OAuth. Without a shop there is nothing to do:
 * merchants open the app from their Shopify admin and never type a shop
 * domain (App Store requirement).
 */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  await login(request);
  return null;
};

export default function Login() {
  return (
    <AppProvider embedded={false}>
      <s-page>
        <s-section heading="Open PagePeak from Shopify">
          <s-paragraph>PagePeak runs inside your Shopify admin. Open it from Apps in your store admin, or install it from the Shopify App Store.</s-paragraph>
        </s-section>
      </s-page>
    </AppProvider>
  );
}
