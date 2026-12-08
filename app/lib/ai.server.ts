import Anthropic from "@anthropic-ai/sdk";
import type { Plan } from "@prisma/client";
import { AI_UNAVAILABLE } from "./messages";
import { PLANS } from "./plans";

/**
 * The one place PagePeak talks to a language model (Claude, via the official
 * SDK). Feature modules ask for JSON matching a schema and never see the API.
 *
 *   PAGEPEAK_AI_KEY        API key (ANTHROPIC_API_KEY is honoured too)
 *   PAGEPEAK_AI_BASE_URL   optional Anthropic-compatible gateway, e.g.
 *                          https://openrouter.ai/api (used automatically for
 *                          OpenRouter keys, which start with sk-or-)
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

const env = (name: string) => (process.env[name] || "").trim();

export function aiConfigured() {
  return Boolean(env("PAGEPEAK_AI_KEY") || env("ANTHROPIC_API_KEY"));
}

/** Where requests go: Anthropic directly, or a gateway such as OpenRouter. */
export function aiEndpoint(vars: Record<string, string | undefined> = process.env) {
  const get = (name: string) => (vars[name] || "").trim();
  const key = get("PAGEPEAK_AI_KEY") || get("ANTHROPIC_API_KEY");
  const baseURL = get("PAGEPEAK_AI_BASE_URL").replace(/\/+$/, "") || (key.startsWith("sk-or-") ? OPENROUTER_URL : "");
  const openRouter = /(^|\.)openrouter\.ai(\/|$|:)/.test(baseURL.replace(/^https?:\/\//, ""));
  return {
    key,
    baseURL: baseURL || undefined,
    openRouter,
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
