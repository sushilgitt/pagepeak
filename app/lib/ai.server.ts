import Anthropic from "@anthropic-ai/sdk";
import type { Plan } from "@prisma/client";
import { AI_UNAVAILABLE } from "./messages";
import { PLANS } from "./plans";

/**
 * The one place PagePeak talks to a language model: Claude through the
 * official SDK, or OpenAI through its Responses API. Feature modules ask for
 * JSON matching a schema and never see the API.
 *
 *   PAGEPEAK_AI_KEY        API key (ANTHROPIC_API_KEY is honoured too). An
 *                          OpenAI key (sk-proj-…, sk-svcacct-…) selects OpenAI.
 *   PAGEPEAK_AI_PROVIDER   optional: "openai" or "anthropic", when the key's
 *                          prefix doesn't say which
 *   PAGEPEAK_AI_BASE_URL   optional Anthropic-compatible gateway, e.g.
 *                          https://openrouter.ai/api (used automatically for
 *                          OpenRouter keys, which start with sk-or-). With
 *                          OpenAI: an OpenAI-compatible base URL ending in /v1
 *   PAGEPEAK_AI_MODEL      the fast, cheap model (Free plan; short texts on Pro)
 *   PAGEPEAK_AI_MODEL_BIG  the advanced model (long texts on Pro; all of Premium)
 *                          Falls back to PAGEPEAK_AI_MODEL when unset.
 *
 * Through OpenRouter, model ids are OpenRouter's (anthropic/claude-haiku-5.5)
 * and Claude's web search tool doesn't run, so AI visibility answers come
 * without cited sources.
 */

/** A failure the merchant should read: never a stack trace, never the key. */
export class AiError extends Error {}

const OPENROUTER_URL = "https://openrouter.ai/api";
const OPENAI_URL = "https://api.openai.com/v1";

const env = (name: string) => (process.env[name] || "").trim();

export function aiConfigured() {
  return Boolean(env("PAGEPEAK_AI_KEY") || env("ANTHROPIC_API_KEY"));
}

/** Where requests go: Anthropic directly, a gateway such as OpenRouter, or OpenAI. */
export function aiEndpoint(vars: Record<string, string | undefined> = process.env): {
  key: string;
  baseURL: string | undefined;
  openRouter: boolean;
  openAi: boolean;
  defaultModel: string;
} {
  const get = (name: string) => (vars[name] || "").trim();
  const key = get("PAGEPEAK_AI_KEY") || get("ANTHROPIC_API_KEY");
  const explicit = get("PAGEPEAK_AI_BASE_URL").replace(/\/+$/, "");
  const provider = get("PAGEPEAK_AI_PROVIDER").toLowerCase();
  // OpenAI keys start with sk- too, but never with Anthropic's or OpenRouter's prefix.
  const openAi = provider ? provider.startsWith("openai") : !explicit && /^sk-(?!ant-|or-)/.test(key);
  if (openAi) return { key, baseURL: explicit || OPENAI_URL, openRouter: false, openAi: true, defaultModel: "gpt-5.4-mini" };
  const baseURL = explicit || (key.startsWith("sk-or-") ? OPENROUTER_URL : "");
  const openRouter = /(^|\.)openrouter\.ai(\/|$|:)/.test(baseURL.replace(/^https?:\/\//, ""));
  return {
    key,
    baseURL: baseURL || undefined,
    openRouter,
    openAi: false,
    defaultModel: openRouter ? "anthropic/claude-opus-5.5" : "claude-opus-5-5",
  };
}

/** The model for a plan and size of text. */
export function modelFor(plan: Plan, size: "small" | "big", vars: Record<string, string | undefined> = process.env) {
  const get = (name: string) => (vars[name] || "").trim();
  const fast = get("PAGEPEAK_AI_MODEL") || aiEndpoint(vars).defaultModel;
  const advanced = get("PAGEPEAK_AI_MODEL_BIG") || fast;
  const tier = PLANS[plan].features.aiModel;
  return tier === "advanced" || (tier === "mixed" && size === "big") ? advanced : fast;
}

/** Models whose refusals the API can retry server-side with `fallbacks: "default"`. */
const SERVER_FALLBACK_MODEL = /^claude-(fable-5|mythos-5|opus-5|sonnet-5-5)/;

/**
 * The server-side refusal fallback, only where it is accepted: on Anthropic's
 * own API, for models that support it. Gateways reject the parameter
 * (OpenRouter wants an array: every request failed with a 400), and Haiku
 * has no server-side fallback.
 */
export function fallbackParams(model: string, vars: Record<string, string | undefined> = process.env) {
  if (aiEndpoint(vars).baseURL || !SERVER_FALLBACK_MODEL.test(model)) return {};
  return { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const };
}

let client: Anthropic | null = null;
function getClient() {
  if (!aiConfigured()) throw new AiError(AI_UNAVAILABLE);
  const { key, baseURL } = aiEndpoint();
  // Gateways take the key as a bearer token; Anthropic as x-api-key.
  client ??= baseURL ? new Anthropic({ apiKey: null, authToken: key, baseURL, maxRetries: 2 }) : new Anthropic({ apiKey: key, maxRetries: 2 });
  return client;
}

export interface AskImage {
  /** "image/png" | "image/jpeg" | "image/gif" | "image/webp" */
  media: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
  base64: string;
}

export interface AskOptions {
  system: string;
  user: string;
  /** JSON Schema the answer must match (structured outputs). */
  schema: Record<string, unknown>;
  images?: AskImage[];
  /** "big" for long content; "small" (default) for short texts. */
  size?: "small" | "big";
  /** The shop's plan: decides which model writes (see PlanDef.features.aiModel). */
  plan: Plan;
  /** Seconds before giving up. */
  timeout?: number;
}

/** Asks Claude for a JSON object matching `schema` and returns it parsed. */
export async function askJson<T>(options: AskOptions): Promise<T> {
  const big = options.size === "big";
  const model = modelFor(options.plan, options.size ?? "small");
  if (aiEndpoint().openAi) return openAiJson<T>(options, model);
  const content: Anthropic.Beta.BetaContentBlockParam[] = [
    ...(options.images ?? []).map((image) => ({
      type: "image" as const,
      source: { type: "base64" as const, media_type: image.media, data: image.base64 },
    })),
    { type: "text", text: options.user },
  ];

  try {
    // Streaming keeps long answers clear of HTTP timeouts; finalMessage()
    // collects the whole reply.
    const message = await getClient()
      .beta.messages.stream(
        {
          model,
          max_tokens: big ? 64000 : 16000,
          // Short SEO texts don't need deep reasoning; articles get more.
          output_config: { effort: big ? "high" : "low", format: { type: "json_schema", schema: options.schema } },
          // If a safety classifier declines, the API retries on a fallback model (where supported).
          ...fallbackParams(model),
          system: options.system,
          messages: [{ role: "user", content }],
        },
        { timeout: (options.timeout ?? (big ? 600 : 120)) * 1000 },
      )
      .finalMessage();

    if (message.stop_reason === "refusal") throw new AiError("The AI declined this request.");
    if (message.stop_reason === "max_tokens") throw new AiError("The answer was cut short. Try fewer items at once.");
    const text = message.content
      .filter((block): block is Anthropic.Beta.BetaTextBlock => block.type === "text")
      .map((block) => block.text)
      .join("");
    if (!text.trim()) throw new AiError("The AI sent an empty answer. Try again.");
    return parseJson<T>(text);
  } catch (error) {
    throw toAiError(error);
  }
}

function toAiError(error: unknown): AiError {
  if (error instanceof AiError) return error;
  if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) {
    console.error("AI key rejected", error.status);
    return new AiError(AI_UNAVAILABLE);
  }
  // OpenRouter answers 402 when the account is out of credit.
  if (error instanceof Anthropic.APIError && error.status === 402) {
    console.error("AI account out of credit", error.message);
    return new AiError(AI_UNAVAILABLE);
  }
  if (error instanceof Anthropic.RateLimitError) return new AiError("The AI service is busy. Try again in a moment.");
  if (error instanceof Anthropic.APIConnectionTimeoutError) return new AiError("The AI took too long to answer. Try again.");
  if (error instanceof Anthropic.BadRequestError) {
    console.error("AI request rejected", error.message);
    return new AiError("The AI service rejected the request. Check the configured model.");
  }
  if (error instanceof Anthropic.APIError && (error.status ?? 0) >= 500) {
    return new AiError("The AI service is having trouble. Try again in a moment.");
  }
  console.error("AI request failed", error);
  return new AiError("Could not reach the AI service. Try again in a moment.");
}

/** Parses the model's JSON, tolerating a code fence around it. */
export function parseJson<T>(text: string): T {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1)) as T;
      } catch {
        // fall through
      }
    }
    throw new AiError("The answer came back in an unexpected format. Try again.");
  }
}

export type Source = { url: string; title: string };
export type SearchAnswer = { text: string; sources: Source[] };

const MAX_CONTINUES = 3;

/**
 * A plain-text answer from Claude with live web search, and the pages it
 * read or cited. Used to see what an AI assistant tells shoppers. (Structured
 * output can't be combined with web citations, so this returns text.)
 */
export async function askWithSearch(options: { plan: Plan; system: string; user: string; maxSearches?: number; timeout?: number }): Promise<SearchAnswer> {
  const model = modelFor(options.plan, "small");
  if (aiEndpoint().openAi) return openAiSearch(options, model);
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: options.user }];
  const blocks: Anthropic.ContentBlock[] = [];
  try {
    for (let turn = 0; ; turn++) {
      const message = await getClient().messages.create(
        {
          model,
          max_tokens: 4000,
          system: options.system,
          tools: [{ type: "web_search_20260209", name: "web_search", max_uses: options.maxSearches ?? 3 }],
          messages,
        },
        { timeout: (options.timeout ?? 180) * 1000 },
      );
      blocks.push(...message.content);
      if (message.stop_reason === "refusal") throw new AiError("The AI declined this question.");
      // The server-side search loop hit its step limit: send the turn back so it carries on.
      if (message.stop_reason === "pause_turn" && turn < MAX_CONTINUES) {
        messages.push({ role: "assistant", content: message.content });
        continue;
      }
      break;
    }
  } catch (error) {
    throw toAiError(error);
  }
  return collectAnswer(blocks);
}

/** The text of an answer and its sources, cited ones first, without duplicates. */
export function collectAnswer(blocks: Anthropic.ContentBlock[]): SearchAnswer {
  const cited: Source[] = [];
  const found: Source[] = [];
  let text = "";
  for (const block of blocks) {
    if (block.type === "text") {
      text += block.text;
      for (const c of block.citations ?? []) if ("url" in c && c.url) cited.push({ url: c.url, title: ("title" in c && c.title) || c.url });
    } else if (block.type === "web_search_tool_result" && Array.isArray(block.content)) {
      for (const r of block.content) if (r.type === "web_search_result") found.push({ url: r.url, title: r.title || r.url });
    }
  }
  const seen = new Set<string>();
  const sources = [...cited, ...found].filter((s) => (seen.has(s.url) ? false : (seen.add(s.url), true)));
  return { text: text.trim(), sources };
}

// ---------------------------------------------------------------------------
// OpenAI (Responses API)

type OpenAiPart = { type: string; text?: string; refusal?: string; annotations?: { type: string; url?: string; title?: string }[] };
export type OpenAiResponse = {
  status?: string;
  incomplete_details?: { reason?: string } | null;
  error?: { code?: string; message?: string } | null;
  output?: { type: string; content?: OpenAiPart[] }[];
};

/** Models that take a reasoning effort (GPT-5 and later, and the o-series). */
const OPENAI_REASONING = /^(gpt-[5-9]|o\d)/;
const OPENAI_RETRIES = 2;

/**
 * One Responses API call. Streamed, so a long article never waits minutes for
 * the first byte; the last event carries the whole response.
 */
async function openAiRequest(body: Record<string, unknown>, timeoutSeconds: number): Promise<OpenAiResponse> {
  if (!aiConfigured()) throw new AiError(AI_UNAVAILABLE);
  const { key, baseURL } = aiEndpoint();
  const signal = AbortSignal.timeout(timeoutSeconds * 1000);
  for (let attempt = 0; ; attempt++) {
    let response: Response;
    let raw: string;
    try {
      response = await fetch(`${baseURL}/responses`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, stream: true, store: false }),
        signal,
      });
      raw = await response.text();
    } catch (error) {
      if (signal.aborted) throw new AiError("The AI took too long to answer. Try again.");
      if (attempt < OPENAI_RETRIES) continue;
      console.error("AI request failed", error);
      throw new AiError("Could not reach the AI service. Try again in a moment.");
    }
    if (response.ok) return lastOpenAiEvent(raw);

    const code = /"code":\s*"([^"]+)"/.exec(raw)?.[1] ?? "";
    // insufficient_quota arrives as a 429 but waiting doesn't help: the account is out of credit.
    const outOfCredit = code === "insufficient_quota" || response.status === 402;
    if ((response.status === 429 || response.status >= 500) && !outOfCredit && attempt < OPENAI_RETRIES) {
      await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt));
      continue;
    }
    console.error(`AI request rejected (HTTP ${response.status})`, raw.slice(0, 500));
    if (response.status === 401 || response.status === 403 || outOfCredit) throw new AiError(AI_UNAVAILABLE);
    if (response.status === 429) throw new AiError("The AI service is busy. Try again in a moment.");
    if (response.status >= 500) throw new AiError("The AI service is having trouble. Try again in a moment.");
    throw new AiError("The AI service rejected the request. Check the configured model.");
  }
}

/** The finished response out of a Responses API event stream. */
export function lastOpenAiEvent(stream: string): OpenAiResponse {
  let last: OpenAiResponse | null = null;
  for (const line of stream.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    try {
      const event = JSON.parse(line.slice(5)) as { type?: string; response?: OpenAiResponse; message?: string };
      if (event.response && /^response\.(completed|incomplete|failed)$/.test(event.type ?? "")) last = event.response;
      else if (event.type === "error") last = { status: "failed", error: { message: event.message } };
    } catch {
      // "[DONE]" and partial lines
    }
  }
  if (!last) throw new AiError("The AI sent an empty answer. Try again.");
  return last;
}

/** Text and cited pages of a finished response; throws the merchant-readable reason when there is no answer. */
export function readOpenAi(response: OpenAiResponse, refused: string): SearchAnswer {
  if (response.status === "failed") {
    console.error("AI response failed", response.error?.code, response.error?.message);
    // An account without credit answers 200 and fails inside the stream.
    const outOfCredit = /insufficient_quota|billing/.test(response.error?.code ?? "") || /no credits|quota|billing/i.test(response.error?.message ?? "");
    throw new AiError(outOfCredit ? AI_UNAVAILABLE : "The AI service is having trouble. Try again in a moment.");
  }
  const parts = (response.output ?? []).filter((item) => item.type === "message").flatMap((item) => item.content ?? []);
  if (parts.some((part) => part.type === "refusal")) throw new AiError(refused);
  if (response.status === "incomplete") {
    throw new AiError(response.incomplete_details?.reason === "content_filter" ? refused : "The answer was cut short. Try fewer items at once.");
  }
  const seen = new Set<string>();
  const sources: Source[] = [];
  let text = "";
  for (const part of parts) {
    if (part.type !== "output_text") continue;
    text += part.text ?? "";
    for (const a of part.annotations ?? []) {
      if (a.type !== "url_citation" || !a.url || seen.has(a.url)) continue;
      seen.add(a.url);
      sources.push({ url: a.url, title: a.title || a.url });
    }
  }
  return { text: text.trim(), sources };
}

async function openAiJson<T>(options: AskOptions, model: string): Promise<T> {
  const big = options.size === "big";
  const response = await openAiRequest(
    {
      model,
      instructions: options.system,
      input: [
        {
          role: "user",
          content: [
            ...(options.images ?? []).map((image) => ({ type: "input_image", image_url: `data:${image.media};base64,${image.base64}` })),
            { type: "input_text", text: options.user },
          ],
        },
      ],
      // Reasoning tokens count against this limit too.
      max_output_tokens: big ? 32000 : 8000,
      ...(OPENAI_REASONING.test(model) ? { reasoning: { effort: big ? "medium" : "low" } } : {}),
      text: { format: { type: "json_schema", name: "answer", strict: true, schema: options.schema } },
    },
    options.timeout ?? (big ? 600 : 120),
  );
  const { text } = readOpenAi(response, "The AI declined this request.");
  if (!text) throw new AiError("The AI sent an empty answer. Try again.");
  return parseJson<T>(text);
}

async function openAiSearch(options: { system: string; user: string; maxSearches?: number; timeout?: number }, model: string): Promise<SearchAnswer> {
  const response = await openAiRequest(
    {
      model,
      instructions: options.system,
      input: options.user,
      max_output_tokens: 8000,
      ...(OPENAI_REASONING.test(model) ? { reasoning: { effort: "low" } } : {}),
      tools: [{ type: "web_search" }],
      max_tool_calls: options.maxSearches ?? 3,
    },
    options.timeout ?? 180,
  );
  return readOpenAi(response, "The AI declined this question.");
}
