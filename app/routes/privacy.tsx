import type { LoaderFunctionArgs, MetaFunction } from "react-router";
import { useLoaderData } from "react-router";
import { aiEndpoint } from "../lib/ai.server";

/**
 * Public privacy policy (the App Store listing links here). The operator's
 * name and contact come from PAGEPEAK_COMPANY and PAGEPEAK_SUPPORT_EMAIL, so
 * no personal details live in the code. Keep this page in step with what the
 * app really stores: see AGENTS.md before adding a new kind of data.
 */

const UPDATED = "4 December 2026";

export const loader = (_: LoaderFunctionArgs) => ({
  company: process.env.PAGEPEAK_COMPANY?.trim() || "The PagePeak team",
  email: process.env.PAGEPEAK_SUPPORT_EMAIL?.trim() || null,
  viaOpenRouter: aiEndpoint().openRouter,
});

export const meta: MetaFunction = () => [{ title: "Privacy policy · PagePeak" }, { name: "description", content: "How PagePeak handles store data." }];

export default function Privacy() {
  const { company, email, viaOpenRouter } = useLoaderData<typeof loader>();
  const contact = email ? (
    <a href={`mailto:${email}`}>{email}</a>
  ) : (
    <>the support contact on PagePeak's Shopify App Store listing</>
  );
  return (
    <main style={{ fontFamily: "Inter, system-ui, sans-serif", maxWidth: 760, margin: "48px auto", padding: "0 24px", lineHeight: 1.6, color: "#303030" }}>
      <h1>PagePeak privacy policy</h1>
      <p>
        <em>Last updated {UPDATED}</em>
      </p>
      <p>
        PagePeak is a Shopify app that helps merchants improve how search engines and AI assistants see their online store. It is
        operated by {company} ("we"). This policy explains what information PagePeak accesses, why, and what happens to it. Questions:
        contact {contact}.
      </p>

      <h2>Information from your Shopify store</h2>
      <p>When you install PagePeak, Shopify gives it access to the parts of your store it needs, with your permission:</p>
      <ul>
        <li>
          <strong>Store details:</strong> store name, myshopify domain, primary domain, contact email, currency and time zone. We use
          these to run the app and to contact you about your account.
        </li>
        <li>
          <strong>Online store content:</strong> products, collections, pages, blog posts, product images, SEO fields, metafields,
          translations, URL redirects and your theme's app settings. PagePeak reads these to audit your store and changes them only when
          you ask it to (for example saving meta tags, compressing an image, publishing an article or creating a redirect).
        </li>
        <li>
          <strong>Your plan:</strong> your PagePeak subscription status, read from Shopify billing.
        </li>
      </ul>
      <p>
        PagePeak does <strong>not</strong> request access to customers, orders or payment information, and does not store personal data
        about your customers.
      </p>

      <h2>What we store</h2>
      <ul>
        <li>Your PagePeak settings, usage counts and the access tokens Shopify issues to the app.</li>
        <li>
          Audit and speed results: your public page addresses, titles, descriptions, detected issues and performance scores.
        </li>
        <li>
          Image compression records: file IDs and sizes. The original images themselves are kept in your own store's Files so you can
          restore them.
        </li>
        <li>
          Broken-link reports: when the PagePeak theme embed is on and a visitor lands on a missing page, the embed sends the missing
          path and the referring page (without its query string). No cookies, IP addresses or visitor identifiers are collected.
        </li>
        <li>Blog drafts, FAQ drafts, AI visibility answers and competitor analyses you create in the app.</li>
        <li>
          If you connect Google Search Console: the Google account email you connected, an encrypted access token, the property you
          chose, and daily search statistics for keywords you track. Search Console data is aggregated by Google and contains no
          information about individual searchers.
        </li>
      </ul>

      <h2>Services we use</h2>
      <ul>
        <li>
          <strong>Anthropic (Claude):</strong> when you use an AI feature, the relevant store content (for example a product's title and
          description) is sent to Anthropic's Claude models to write the text. Anthropic processes it under commercial terms that do not
          allow it to use the data to train its models. AI visibility checks ask the assistant questions about your store's market.
        </li>
        {viaOpenRouter ? (
          <li>
            <strong>OpenRouter:</strong> AI requests reach Anthropic through OpenRouter, an AI gateway that forwards each request to the
            model and returns the answer. See{" "}
            <a href="https://openrouter.ai/privacy" target="_blank" rel="noreferrer">
              OpenRouter's privacy policy
            </a>
            .
          </li>
        ) : null}
        <li>
          <strong>Google:</strong> Search Console data is read only if you connect it, using read-only access you can revoke at any time
          (in PagePeak or in your Google account). Speed tests send your public page addresses to Google PageSpeed Insights.
        </li>
        <li>
          <strong>Hosting:</strong> PagePeak's servers and database are run by our hosting provider, which stores the data above on our
          behalf.
        </li>
      </ul>
      <p>
        Competitor analysis reads competitors' public web pages that you enter. We do not sell or rent any data, and do not use it for
        advertising.
      </p>

      <h2>How long we keep it</h2>
      <p>
        Data stays while PagePeak is installed. When you uninstall, background work stops at once, and Shopify asks us to erase the
        store's data 48 hours later; we then delete everything we hold about your store. Disconnecting Google Search Console deletes the
        stored token and revokes PagePeak's access with Google. Changes PagePeak made to your store at your request (such as meta tags or
        articles) are part of your store and stay there.
      </p>

      <h2>Security</h2>
      <p>
        All traffic to PagePeak uses HTTPS. Access tokens for Google are encrypted at rest, and only the PagePeak service can use them.
        Access to the servers is restricted to the people who operate PagePeak.
      </p>

      <h2>Your rights</h2>
      <p>
        You can ask to see, correct or delete the data we hold about your store at any time by contacting {contact}. If you are in the
        European Economic Area, the UK or California, you have the rights given by the GDPR, UK GDPR or CCPA, including the right to
        complain to your data protection authority. Shopify also forwards customer data requests to us; since PagePeak stores no customer
        personal data, there is nothing to return or erase for those.
      </p>

      <h2>Changes</h2>
      <p>If this policy changes, we will update the date above and, for important changes, tell you in the app.</p>
    </main>
  );
}
