import type { LoaderFunctionArgs, MetaFunction } from "react-router";
import { useLoaderData } from "react-router";
import { aiEndpoint } from "../lib/ai.server";

/**
 * Public privacy policy (the App Store listing links here). The contact
 * address is PagePeak's support mailbox; PAGEPEAK_SUPPORT_EMAIL overrides it.
 * Keep this page in step with what the app really stores: see AGENTS.md
 * before adding a new kind of data.
 */

const UPDATED = "4 December 2026";
const SUPPORT_EMAIL = "admin@pagepeak.shop";

export const loader = (_: LoaderFunctionArgs) => ({
  email: process.env.PAGEPEAK_SUPPORT_EMAIL?.trim() || SUPPORT_EMAIL,
  aiProvider: aiEndpoint().openAi ? "OpenAI" : aiEndpoint().openRouter ? "Anthropic Claude, reached through the OpenRouter AI gateway" : "Anthropic Claude",
});

export const meta: MetaFunction = () => [{ title: "PagePeak Privacy Policy" }, { name: "description", content: "How PagePeak accesses, uses, stores and deletes Shopify store data." }];

export default function Privacy() {
  const { email, aiProvider } = useLoaderData<typeof loader>();
  const contact = <a href={`mailto:${email}`}>{email}</a>;
  return (
    <main style={{ fontFamily: "Inter, system-ui, sans-serif", maxWidth: 760, margin: "48px auto", padding: "0 24px", lineHeight: 1.6, color: "#303030" }}>
      <h1>PagePeak Privacy Policy</h1>
      <p>
        <em>Last updated: {UPDATED}</em>
      </p>
      <p>
        PagePeak is a Shopify app that helps merchants improve how search engines and AI assistants see their online store. This policy
        explains what information PagePeak accesses, why we use it, how long we keep it, and the choices you have. If you have any
        questions, contact us at {contact}.
      </p>

      <h2>1. Information we access from your Shopify store</h2>
      <p>When you install PagePeak, Shopify grants the app access to the parts of your store it needs, with your permission:</p>
      <ul>
        <li>
          <strong>Store details:</strong> store name, myshopify domain, primary domain, contact email, currency and time zone. We use these
          to run the app and to contact you about your account.
        </li>
        <li>
          <strong>Online store content:</strong> products, collections, pages, blog posts, product images, SEO titles and descriptions,
          metafields, translations, URL redirects, store languages and your theme's app embed status. PagePeak reads this content to audit
          your store. It changes your store only when you ask it to, for example when you save meta tags, compress an image, publish a blog
          post or create a redirect.
        </li>
        <li>
          <strong>Subscription status:</strong> your PagePeak plan, read from Shopify's billing system.
        </li>
      </ul>
      <p>
        PagePeak does <strong>not</strong> request access to your customers, orders or payment information, and it does not store
        personal data about your customers.
      </p>

      <h2>2. Information we store</h2>
      <ul>
        <li>Your PagePeak settings, your usage counts and the access token Shopify issues to the app.</li>
        <li>
          SEO audit and speed test results: your store's public page addresses, page titles, descriptions, detected issues and performance
          scores.
        </li>
        <li>
          Image optimization records: file IDs and file sizes. The original images are kept in your own store's Files, so you can restore
          them at any time.
        </li>
        <li>
          Missing-page (404) reports: when the PagePeak theme app embed is turned on and a visitor opens a page that does not exist, the
          embed sends the missing page's path and the referring page (without its query string). PagePeak does not set cookies or collect
          IP addresses or visitor identifiers.
        </li>
        <li>Content you create in the app: blog drafts, AI visibility check results and competitor analyses.</li>
        <li>
          Google Search Console, if you connect it: the email address of the Google account you connected, an encrypted access token, the
          Search Console property you chose, and daily search statistics for the keywords you track. Google aggregates Search Console data,
          and it contains no information about individual searchers.
        </li>
      </ul>

      <h2>3. How we use information</h2>
      <p>
        We use this information only to provide PagePeak's features to you: auditing your store, writing and saving SEO content, adding
        structured data, managing redirects, optimizing images, measuring speed, tracking rankings and showing results in the app. We do
        not sell or rent your data, and we do not use it for advertising.
      </p>

      <h2>4. Third-party services</h2>
      <ul>
        <li>
          <strong>AI processing ({aiProvider}):</strong> when you
          use an AI feature, the store content it needs is sent to the AI model to produce the text, for example a product's title and
          description, or an image for alt text. AI visibility checks send the AI assistant shopper-style questions about your store's
          market.
        </li>
        <li>
          <strong>Google:</strong> Search Console data is read only if you connect it, with read-only access that you can revoke at any
          time in PagePeak or in your Google account. PagePeak's use of information received from Google APIs follows the{" "}
          <a href="https://developers.google.com/terms/api-services-user-data-policy" target="_blank" rel="noreferrer">
            Google API Services User Data Policy
          </a>
          , including the Limited Use requirements. Speed tests send your store's public page addresses to Google PageSpeed Insights.
        </li>
        <li>
          <strong>Hosting:</strong> PagePeak's servers and database are run by a hosting provider that stores the data described above on
          our behalf.
        </li>
        <li>Competitor analysis reads only the public web pages of competitor websites that you enter.</li>
      </ul>

      <h2>5. Data retention and deletion</h2>
      <p>
        We keep your data while PagePeak is installed. When you uninstall the app, all background work stops immediately. Shopify then
        asks us to erase your store's data 48 hours later, and we delete all the data we hold about your store. Disconnecting Google
        Search Console deletes the stored token and revokes PagePeak's access with Google. Changes PagePeak made to your store at your
        request, such as meta tags, alt text, redirects or published blog posts, are part of your store and stay there after you
        uninstall.
      </p>

      <h2>6. Security</h2>
      <p>
        All traffic to and from PagePeak is encrypted over HTTPS. Google access tokens are encrypted at rest, and only the PagePeak service
        can use them. Access to our servers is restricted to the people who operate PagePeak.
      </p>

      <h2>7. Your rights</h2>
      <p>
        You can ask us to access, correct or delete the data we hold about your store at any time by emailing {contact}. If you are in the
        European Economic Area, the United Kingdom or California, you also have the rights granted by the GDPR, the UK GDPR or the CCPA,
        including the right to complain to your local data protection authority. Shopify forwards customer data requests to us. Because
        PagePeak stores no personal data about your customers, there is nothing to return or erase for those requests.
      </p>

      <h2>8. Changes to this policy</h2>
      <p>
        If we update this policy, we will change the "Last updated" date above. For significant changes, we will also notify you in the
        app.
      </p>

      <h2>9. Contact</h2>
      <p>For questions about this policy or your data, email {contact}.</p>
    </main>
  );
}
