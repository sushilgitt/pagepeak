import type { LoaderFunctionArgs } from "react-router";
import { redirect } from "react-router";

/** Public landing page. Shopify opens the app with ?shop=…; send that into the admin. */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const url = new URL(request.url);
  if (url.searchParams.get("shop")) throw redirect(`/app?${url.searchParams.toString()}`);
  return null;
};

export default function Landing() {
  return (
    <main style={{ fontFamily: "Inter, system-ui, sans-serif", maxWidth: 640, margin: "64px auto", padding: "0 24px", lineHeight: 1.5 }}>
      <h1>PagePeak: SEO &amp; AI search for Shopify</h1>
      <p>
        Audit every page the way search engines and AI assistants see it, then fix meta tags, alt text, structured data,
        broken links and speed from one place. Install PagePeak from the Shopify App Store and open it from your Shopify admin.
      </p>
      <p style={{ marginTop: 48, fontSize: 14 }}>
        <a href="/privacy">Privacy policy</a>
      </p>
    </main>
  );
}
