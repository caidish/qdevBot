import { describe, expect, it } from "vitest";
import { preserveExactOpenAIThinking } from "../src/exact-model-payload.js";

const model = {
  provider: "openai",
  id: "gpt-5.6-terra",
  name: "GPT-5.6 Terra",
  api: "openai-completions" as const,
  baseUrl: "https://provider.invalid/v1",
  reasoning: true,
  input: ["text" as const],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 32_000,
};

const selection = {
  provider: "openai",
  modelId: "gpt-5.6-terra",
  thinkingLevel: "xhigh" as const,
};

describe("preserveExactOpenAIThinking", () => {
  it("restores xhigh after an SDK catalogue clamp", () => {
    expect(preserveExactOpenAIThinking(
      { model: "gpt-5.6-terra", reasoning_effort: "high", messages: [] },
      model,
      selection,
    )).toMatchObject({ model: "gpt-5.6-terra", reasoning_effort: "xhigh" });
  });

  it("fails closed when the provider payload changes model identity", () => {
    expect(() => preserveExactOpenAIThinking(
      { model: "fallback-model", messages: [] },
      model,
      selection,
    )).toThrow("Exact model identity changed in the provider payload");
  });

  it("does not rewrite non-xhigh requests", () => {
    expect(preserveExactOpenAIThinking(
      { model: "gpt-5.6-terra", reasoning_effort: "high" },
      model,
      { ...selection, thinkingLevel: "high" },
    )).toBeUndefined();
  });
});
