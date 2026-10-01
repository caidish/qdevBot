import { describe, expect, it, vi } from "vitest";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import type { QdevBotConfig } from "../src/config.js";
import { registerConfiguredProviders, resolveModelFromConfig } from "../src/model-resolver.js";

function fixture() {
  const models = new Map([
    ["openai/gpt-5.6-terra", { provider: "openai", id: "gpt-5.6-terra", headers: undefined }],
    ["openai/built-in-only", { provider: "openai", id: "built-in-only", headers: undefined }],
    ["other/fallback", { provider: "other", id: "fallback", headers: undefined }],
  ]);
  const find = vi.fn((provider: string, modelId: string) => models.get(`${provider}/${modelId}`));
  const registry = { find } as unknown as ModelRegistry;
  const config = {
    models: {
      providers: {
        openai: {
          apiKey: "configured-openai-key",
          headers: { "X-Test": "exact" },
          models: [{ id: "gpt-5.6-terra" }],
        },
        other: {
          apiKey: "configured-other-key",
          models: [{ id: "fallback" }],
        },
      },
    },
  } as unknown as QdevBotConfig;
  return { config, find, registry };
}

describe("exact model resolution", () => {
  it("keeps official default-endpoint models in the built-in catalog", async () => {
    const runtime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsPath: null,
      refreshOnCreate: false,
    });
    const registry = new ModelRegistry(runtime);

    await registerConfiguredProviders(registry, runtime, {
      anthropic: {
        baseUrl: "",
        apiKey: "local-test-key",
        api: "anthropic-messages",
        models: [{
          id: "claude-sonnet-4-5",
          name: "Claude Sonnet 4.5",
          reasoning: true,
          input: ["text", "image"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 200_000,
          maxTokens: 32_768,
        }],
      },
    });

    expect(registry.find("anthropic", "claude-sonnet-4-5")).toBeDefined();
    expect(runtime.hasConfiguredAuth("anthropic")).toBe(true);
  });

  it("returns only the exact configured provider/model and keeps its headers", () => {
    const { config, find, registry } = fixture();
    expect(resolveModelFromConfig(registry, config, "openai", "gpt-5.6-terra", "exact")).toMatchObject({
      provider: "openai",
      id: "gpt-5.6-terra",
      headers: { "User-Agent": expect.stringContaining("qdevbot"), "X-Test": "exact" },
    });
    expect(find).toHaveBeenCalledTimes(1);
    expect(find).toHaveBeenCalledWith("openai", "gpt-5.6-terra");
  });

  it("does not cross providers, prefix-match, or choose the first configured model", () => {
    const { config, find, registry } = fixture();
    expect(resolveModelFromConfig(registry, config, "missing", "gpt-5.6-terra", "exact")).toBeUndefined();
    expect(resolveModelFromConfig(registry, config, "openai", "gpt-5.6", "exact")).toBeUndefined();
    expect(resolveModelFromConfig(registry, config, "openai", "missing", "exact")).toBeUndefined();
    expect(resolveModelFromConfig(registry, config, "openai", "built-in-only", "exact")).toBeUndefined();
    expect(find).not.toHaveBeenCalled();
  });

  it("preserves the compatibility fallback for existing CLI callers", () => {
    const { config, registry } = fixture();
    expect(resolveModelFromConfig(registry, config, "missing", "fallback")).toMatchObject({
      provider: "other",
      id: "fallback",
    });
  });
});
