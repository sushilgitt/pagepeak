import { describe, expect, it } from "vitest";
import { aiEndpoint, parseJson } from "./ai.server";

describe("aiEndpoint", () => {
  it("talks to Anthropic directly by default", () => {
    expect(aiEndpoint({ PAGEPEAK_AI_KEY: "sk-ant-abc" })).toEqual({ key: "sk-ant-abc", baseURL: undefined, openRouter: false, defaultModel: "claude-opus-5-5" });
  });

  it("routes OpenRouter keys through OpenRouter with its model ids", () => {
    expect(aiEndpoint({ PAGEPEAK_AI_KEY: " sk-or-v1-xyz " })).toEqual({ key: "sk-or-v1-xyz", baseURL: "https://openrouter.ai/api", openRouter: true, defaultModel: "anthropic/claude-opus-5.5" });
  });

  it("honours an explicit gateway and trims its trailing slash", () => {
    expect(aiEndpoint({ ANTHROPIC_API_KEY: "k", PAGEPEAK_AI_BASE_URL: "https://openrouter.ai/api/" })).toMatchObject({ key: "k", baseURL: "https://openrouter.ai/api", openRouter: true });
    expect(aiEndpoint({ PAGEPEAK_AI_KEY: "k", PAGEPEAK_AI_BASE_URL: "https://gateway.example.com" })).toMatchObject({ baseURL: "https://gateway.example.com", openRouter: false, defaultModel: "claude-opus-5-5" });
    expect(aiEndpoint({ PAGEPEAK_AI_KEY: "k", PAGEPEAK_AI_BASE_URL: "https://notopenrouter.ai.evil.com" }).openRouter).toBe(false);
  });
});

describe("parseJson", () => {
  it("accepts a code-fenced answer", () => {
    expect(parseJson<{ a: number }>('```json\n{"a":1}\n```')).toEqual({ a: 1 });
  });
});
