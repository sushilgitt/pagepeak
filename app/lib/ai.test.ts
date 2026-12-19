import { describe, expect, it } from "vitest";
import { aiEndpoint, lastOpenAiEvent, parseJson, readOpenAi } from "./ai.server";
import { AI_UNAVAILABLE } from "./messages";

describe("aiEndpoint", () => {
  it("talks to Anthropic directly by default", () => {
    expect(aiEndpoint({ PAGEPEAK_AI_KEY: "sk-ant-abc" })).toEqual({ key: "sk-ant-abc", baseURL: undefined, openRouter: false, openAi: false, defaultModel: "claude-opus-5-5" });
  });

  it("routes OpenRouter keys through OpenRouter with its model ids", () => {
    expect(aiEndpoint({ PAGEPEAK_AI_KEY: " sk-or-v1-xyz " })).toEqual({ key: "sk-or-v1-xyz", baseURL: "https://openrouter.ai/api", openRouter: true, openAi: false, defaultModel: "anthropic/claude-opus-5.5" });
  });

  it("honours an explicit gateway and trims its trailing slash", () => {
    expect(aiEndpoint({ ANTHROPIC_API_KEY: "k", PAGEPEAK_AI_BASE_URL: "https://openrouter.ai/api/" })).toMatchObject({ key: "k", baseURL: "https://openrouter.ai/api", openRouter: true });
    expect(aiEndpoint({ PAGEPEAK_AI_KEY: "k", PAGEPEAK_AI_BASE_URL: "https://gateway.example.com" })).toMatchObject({ baseURL: "https://gateway.example.com", openRouter: false, defaultModel: "claude-opus-5-5" });
    expect(aiEndpoint({ PAGEPEAK_AI_KEY: "k", PAGEPEAK_AI_BASE_URL: "https://notopenrouter.ai.evil.com" }).openRouter).toBe(false);
  });
});

describe("OpenAI", () => {
  it("is chosen by an OpenAI key, or explicitly", () => {
    expect(aiEndpoint({ PAGEPEAK_AI_KEY: "sk-svcacct-abc" })).toEqual({ key: "sk-svcacct-abc", baseURL: "https://api.openai.com/v1", openRouter: false, openAi: true, defaultModel: "gpt-5.4-mini" });
    expect(aiEndpoint({ PAGEPEAK_AI_KEY: "sk-proj-abc" }).openAi).toBe(true);
    expect(aiEndpoint({ PAGEPEAK_AI_KEY: "k", PAGEPEAK_AI_PROVIDER: "openai", PAGEPEAK_AI_BASE_URL: "https://llm.example.com/v1/" })).toMatchObject({ openAi: true, baseURL: "https://llm.example.com/v1" });
  });

  it("leaves Anthropic, OpenRouter and gateway setups alone", () => {
    expect(aiEndpoint({ PAGEPEAK_AI_KEY: "sk-ant-abc" }).openAi).toBe(false);
    expect(aiEndpoint({ PAGEPEAK_AI_KEY: "sk-or-v1-abc" }).openAi).toBe(false);
    expect(aiEndpoint({ PAGEPEAK_AI_KEY: "sk-abc", PAGEPEAK_AI_BASE_URL: "https://gateway.example.com" }).openAi).toBe(false);
    expect(aiEndpoint({ PAGEPEAK_AI_KEY: "sk-abc", PAGEPEAK_AI_PROVIDER: "anthropic" }).openAi).toBe(false);
  });

  const done = (response: object) => `event: response.created\ndata: {"type":"response.created","response":{"status":"in_progress"}}\n\nevent: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response })}\n\n`;

  it("reads the finished response, its text and cited pages from the event stream", () => {
    const response = lastOpenAiEvent(
      done({
        status: "completed",
        output: [
          { type: "reasoning" },
          { type: "web_search_call" },
          { type: "message", content: [{ type: "output_text", text: ' {"a":1} ', annotations: [{ type: "url_citation", url: "https://a.com/x", title: "A" }, { type: "url_citation", url: "https://a.com/x" }] }] },
        ],
      }),
    );
    expect(readOpenAi(response, "declined")).toEqual({ text: '{"a":1}', sources: [{ url: "https://a.com/x", title: "A" }] });
  });

  it("turns refusals, cut-off answers and an empty account into merchant messages", () => {
    expect(() => readOpenAi({ status: "completed", output: [{ type: "message", content: [{ type: "refusal", refusal: "no" }] }] }, "declined")).toThrow("declined");
    expect(() => readOpenAi({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [] }, "declined")).toThrow("cut short");
    expect(() => readOpenAi({ status: "failed", error: { message: "You have no credits remaining." } }, "declined")).toThrow(AI_UNAVAILABLE);
    expect(() => lastOpenAiEvent("data: [DONE]\n")).toThrow("empty answer");
  });
});

describe("fallbackParams (server-side refusal fallback)", async () => {
  const { fallbackParams } = await import("./ai.server");
  const on = { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" };
  it("is sent to Anthropic directly for models that support it", () => {
    expect(fallbackParams("claude-opus-5-5", { PAGEPEAK_AI_KEY: "sk-ant-x" })).toEqual(on);
    expect(fallbackParams("claude-sonnet-5-5", { PAGEPEAK_AI_KEY: "sk-ant-x" })).toEqual(on);
  });
  it("is never sent through a gateway (OpenRouter rejects it with a 400)", () => {
    expect(fallbackParams("anthropic/claude-haiku-5.5", { PAGEPEAK_AI_KEY: "sk-or-v1-x" })).toEqual({});
    expect(fallbackParams("claude-opus-5-5", { PAGEPEAK_AI_KEY: "k", PAGEPEAK_AI_BASE_URL: "https://gateway.example.com" })).toEqual({});
  });
  it("is left out for models without a server-side fallback", () => {
    expect(fallbackParams("claude-haiku-5-5", { PAGEPEAK_AI_KEY: "sk-ant-x" })).toEqual({});
  });
});

describe("parseJson", () => {
  it("accepts a code-fenced answer", () => {
    expect(parseJson<{ a: number }>('```json\n{"a":1}\n```')).toEqual({ a: 1 });
  });
});

describe("modelFor (AI model per plan)", async () => {
  const { modelFor } = await import("./ai.server");
  const vars = { PAGEPEAK_AI_KEY: "sk-or-v1-x", PAGEPEAK_AI_MODEL: "anthropic/claude-haiku-5.5", PAGEPEAK_AI_MODEL_BIG: "anthropic/claude-sonnet-5.5" };
  it("Free always uses the fast model", () => {
    expect(modelFor("FREE", "small", vars)).toBe("anthropic/claude-haiku-5.5");
    expect(modelFor("FREE", "big", vars)).toBe("anthropic/claude-haiku-5.5");
  });
  it("Pro uses the advanced model for long content only", () => {
    expect(modelFor("PRO", "small", vars)).toBe("anthropic/claude-haiku-5.5");
    expect(modelFor("PRO", "big", vars)).toBe("anthropic/claude-sonnet-5.5");
  });
  it("Premium uses the advanced model for everything", () => {
    expect(modelFor("PREMIUM", "small", vars)).toBe("anthropic/claude-sonnet-5.5");
  });
  it("falls back to the fast model, then the endpoint default", () => {
    expect(modelFor("PREMIUM", "big", { ...vars, PAGEPEAK_AI_MODEL_BIG: "" })).toBe("anthropic/claude-haiku-5.5");
    expect(modelFor("PRO", "big", { PAGEPEAK_AI_KEY: "sk-or-v1-x" })).toBe("anthropic/claude-opus-5.5");
  });
});
