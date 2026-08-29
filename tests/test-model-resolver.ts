import { describe, expect, it, vi } from "vitest";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { QdevBotConfig } from "../src/config.js";
import { resolveModelFromConfig } from "../src/model-resolver.js";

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
