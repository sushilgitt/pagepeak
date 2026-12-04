import { useEffect, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { AI_UNAVAILABLE } from "../lib/messages";
import { AiError, aiConfigured } from "../lib/ai.server";
import { adminContext, jsonBody, saveSettings } from "../lib/context.server";
import { activeJob, enqueue, jobView } from "../lib/jobs.server";
import { AI_COST } from "../lib/plans";
import { LimitError, usageFor } from "../lib/usage.server";
import { PROMPTS_MAX, VISIBILITY_JOB, cleanPrompts, promptIdeas, storeHosts, visibilityReport } from "../lib/visibility.server";
import { TextArea } from "../components/fields";
import { JobProgress } from "../components/JobProgress";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop, settings } = await adminContext(request);
  const prompts = settings.visibility.prompts;
  const [report, job, usage] = await Promise.all([visibilityReport(shop.id, prompts, storeHosts(shop)), activeJob(shop.id, VISIBILITY_JOB), usageFor(shop)]);
  const left = usage.left("ai");
  return {
    aiReady: aiConfigured(),
    aiNotice: AI_UNAVAILABLE,
    prompts,
    report,
    job: jobView(job),
    cost: AI_COST.visibility,
    ideasCost: AI_COST.ideas,
    creditsLeft: Number.isFinite(left) ? left : null,
    max: PROMPTS_MAX,
  };
};

type Body = { intent: "save"; prompts: string } | { intent: "ideas" } | { intent: "run"; prompt?: string };

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, shop, settings } = await adminContext(request);
  const body = await jsonBody<Body>(request);
  try {
    if (body.intent === "save") {
      const prompts = cleanPrompts(body.prompts);
      await saveSettings(shop, { visibility: { prompts } });
      return { ok: true as const, message: "Questions saved" };
    }
    if (body.intent === "ideas") return { ok: true as const, ideas: await promptIdeas(admin, shop) };
    if (body.intent === "run") {
      if (await activeJob(shop.id, VISIBILITY_JOB)) return { ok: false as const, message: "A check is already running." };
      const prompts = body.prompt ? cleanPrompts([body.prompt]) : settings.visibility.prompts;
      if (!prompts.length) return { ok: false as const, message: "Save at least one question first." };
      const left = (await usageFor(shop)).left("ai");
      if (left < AI_COST.visibility && !shop.overage) return { ok: false as const, message: "You've used this period's AI credits. Upgrade for more." };
      return { ok: true as const, job: jobView(await enqueue(shop.id, VISIBILITY_JOB, { prompts })) };
    }
  } catch (error) {
    if (error instanceof AiError || error instanceof LimitError) return { ok: false as const, message: error.message };
    throw error;
  }
  return { ok: false as const, message: "Unknown action" };
};

export default function Visibility() {
  const d = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const job = (fetcher.data && "job" in fetcher.data ? fetcher.data.job : null) ?? d.job;
  const running = Boolean(job && ["QUEUED", "RUNNING"].includes(job.status));
  const [text, setText] = useState(d.prompts.join("\n"));
  const submit = (body: Body) => fetcher.submit(body, { method: "post", encType: "application/json" });
  const saved = cleanList(text).join("\n") === d.prompts.join("\n");

  useEffect(() => {
    const data = fetcher.data;
    if (!data?.ok) return;
    if ("ideas" in data && data.ideas) setText((current) => [...cleanList(current), ...data.ideas].slice(0, d.max).join("\n"));
    if ("message" in data && data.message) shopify.toast.show(data.message);
  }, [fetcher.data, d.max]);

  return (
    <s-page heading="AI visibility">
      {!d.aiReady ? <s-banner tone="warning">{d.aiNotice}</s-banner> : null}
      {fetcher.data && !fetcher.data.ok ? <s-banner tone="critical">{fetcher.data.message}</s-banner> : null}
      <JobProgress job={job} label="Visibility check" />

      <s-section heading="Does AI recommend your store?">
        <s-stack gap="base">
          <s-paragraph>
            More and more shoppers ask AI assistants what to buy. PagePeak asks an AI assistant with live web search the questions
            your customers ask and checks whether the answer links to or names your store. Structured data, llms.txt, FAQs and
            articles all help it find you.
          </s-paragraph>
          {d.report.share !== null ? (
            <s-stack direction="inline" gap="small-200" alignItems="center">
              <s-heading>{d.report.share}%</s-heading>
              <s-text color="subdued">of your questions mention your store in the latest answers</s-text>
            </s-stack>
          ) : null}
        </s-stack>
      </s-section>

      <s-section heading={`Questions (up to ${d.max})`}>
        <s-stack gap="base">
          <TextArea
            label="Shopper questions"
            value={text}
            onChange={setText}
            rows={6}
            details="One per line, the way a shopper would ask, without your store's name. For example: best organic cotton baby clothes under $30"
          />
          <s-stack direction="inline" gap="small-200" alignItems="center">
            <s-button disabled={saved || undefined} onClick={() => submit({ intent: "save", prompts: text })}>
              Save questions
            </s-button>
            <s-button variant="tertiary" disabled={!d.aiReady || cleanList(text).length >= d.max || undefined} onClick={() => submit({ intent: "ideas" })}>
              Suggest questions ({d.ideasCost} credit)
            </s-button>
          </s-stack>
          <s-stack direction="inline" gap="small-200" alignItems="center">
            <s-button variant="primary" disabled={!d.aiReady || running || !d.prompts.length || !saved || undefined} onClick={() => submit({ intent: "run" })}>
              Check all questions
            </s-button>
            <s-text color="subdued">
              {d.cost} AI credits per question{d.creditsLeft !== null ? `, ${d.creditsLeft} left` : ""}.{!saved ? " Save your changes first." : ""}
            </s-text>
          </s-stack>
        </s-stack>
      </s-section>

      {d.report.rows.length ? (
        <s-section heading="Latest answers">
          <s-stack gap="base">
            {d.report.rows.map((row) => (
              <s-box key={row.prompt} padding="base" border="base" borderRadius="base">
                <s-stack gap="small-200">
                  <s-stack direction="inline" gap="small-200" alignItems="center">
                    <s-text type="strong">{row.prompt}</s-text>
                    {row.latest.mentioned ? (
                      <s-badge tone="success">{row.latest.matchedBy === "link" ? "Recommended with a link" : "Mentioned by name"}</s-badge>
                    ) : (
                      <s-badge tone="critical">Not mentioned</s-badge>
                    )}
                    {row.previous !== null && row.previous !== row.latest.mentioned ? (
                      <s-badge tone={row.latest.mentioned ? "success" : "warning"}>{row.latest.mentioned ? "New" : "Lost"}</s-badge>
                    ) : null}
                  </s-stack>
                  <s-text color="subdued">
                    Checked {new Date(row.latest.at).toLocaleString()} · {row.runs} check{row.runs === 1 ? "" : "s"} so far
                  </s-text>
                  <details>
                    <summary style={{ cursor: "pointer" }}>Show the answer and sources</summary>
                    <div style={{ whiteSpace: "pre-wrap", marginTop: 8 }}>{row.latest.answer}</div>
                    {row.latest.sources.length ? (
                      <ul>
                        {row.latest.sources.slice(0, 10).map((s) => (
                          <li key={s.url}>
                            <s-link href={s.url} target="_blank">
                              {s.title}
                            </s-link>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </details>
                  <s-box>
                    <s-button variant="tertiary" disabled={running || !d.aiReady || undefined} onClick={() => submit({ intent: "run", prompt: row.prompt })}>
                      Check again
                    </s-button>
                  </s-box>
                </s-stack>
              </s-box>
            ))}
          </s-stack>
        </s-section>
      ) : null}

      {d.report.topSites.length ? (
        <s-section heading="Sites the AI relies on">
          <s-stack gap="small-200">
            <s-paragraph>
              The sites cited most across your questions. Competitors show up here, and so do directories, review sites and
              marketplaces where being listed would make your store easier for AI to find.
            </s-paragraph>
            <s-table>
              <s-table-header-row>
                <s-table-header listSlot="primary">Site</s-table-header>
                <s-table-header>Cited in</s-table-header>
              </s-table-header-row>
              <s-table-body>
                {d.report.topSites.map((s) => (
                  <s-table-row key={s.domain}>
                    <s-table-cell>{s.domain}</s-table-cell>
                    <s-table-cell>
                      {s.count} of {d.report.rows.length}
                    </s-table-cell>
                  </s-table-row>
                ))}
              </s-table-body>
            </s-table>
          </s-stack>
        </s-section>
      ) : null}
    </s-page>
  );
}

function cleanList(text: string) {
  return [...new Set(text.split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean))];
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
