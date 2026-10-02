import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "node:http";
import { loadConfig, saveConfig, getQdevBotDir, initializeUserDir, resolveProviderApiKey, type ProviderConfig } from "../src/config.js";
import { registerConfiguredProviders } from "../src/model-resolver.js";
import { DesktopConfigService } from "../src/desktop/config-service.js";

const provider = (overrides: Record<string, unknown> = {}): ProviderConfig => ({
  baseUrl: "http://127.0.0.1:1/v1",
  api: "openai-completions",
  apiKeyEnv: "QDEVBOT_TEST_PROVIDER_KEY",
  models: [{ id: "fixture-model", name: "fixture-model", reasoning: false, input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 }],
  ...overrides,
} as ProviderConfig);

afterEach(() => vi.unstubAllEnvs());

describe("provider apiKeyEnv", () => {
  it("resolves only at use without changing the provider configuration", async () => {
    vi.stubEnv("QDEVBOT_TEST_PROVIDER_KEY", "synthetic-provider-key");
    const configured = provider();
    const before = JSON.stringify(configured);
    const registerProvider = vi.fn();
    const setRuntimeApiKey = vi.fn();
    await registerConfiguredProviders({ find: () => undefined, registerProvider } as never, { setRuntimeApiKey } as never, { fixture: configured });
    expect(setRuntimeApiKey).toHaveBeenCalledWith("fixture", "synthetic-provider-key");
    expect(JSON.stringify(configured)).toBe(before);
  });

  it("rejects both credential fields and invalid variable names", () => {
    expect(() => resolveProviderApiKey("fixture", provider({ apiKey: "literal" }), {})).toThrow(/not both/);
    expect(() => resolveProviderApiKey("fixture", provider({ apiKeyEnv: "BAD-NAME" }), {})).toThrow(/invalid apiKeyEnv/);
  });

  it("names a missing variable without exposing a value", () => {
    expect(() => resolveProviderApiKey("fixture", provider(), {})).toThrow(/requires environment variable QDEVBOT_TEST_PROVIDER_KEY/);
  });

  it("does not persist the environment value through load, use, and save", async () => {
    vi.stubEnv("QDEVBOT_TEST_PROVIDER_KEY", "synthetic-roundtrip-key");
    initializeUserDir(join(import.meta.dirname, "../workspace"));
    const config = loadConfig();
    config.models.providers = { fixture: provider() };
    config.agent.defaultModel = "fixture/fixture-model";
    saveConfig(config);
    const loaded = loadConfig();
    expect(resolveProviderApiKey("fixture", loaded.models.providers.fixture)).toBe("synthetic-roundtrip-key");
    saveConfig(loaded);
    const contents = readFileSync(join(getQdevBotDir(), "config", "model.json"), "utf8");
    expect(contents).toContain('"apiKeyEnv": "QDEVBOT_TEST_PROVIDER_KEY"');
    expect(contents).not.toContain("synthetic-roundtrip-key");
    expect(JSON.parse(contents).providers.fixture.apiKey).toBeUndefined();
  });

  it("reports an environment-backed Desktop provider as configured and preserves its reference on edit", async () => {
    vi.stubEnv("QDEVBOT_TEST_PROVIDER_KEY", "synthetic-desktop-key");
    initializeUserDir(join(import.meta.dirname, "../workspace"));
    const config = loadConfig();
    config.models.providers = { "fixture-openai": provider() };
    config.agent.defaultModel = "fixture-openai/fixture-model";
    saveConfig(config);
    const fetchImpl = vi.fn(async (_url: unknown, _options: RequestInit | undefined) => new Response(JSON.stringify({ data: [{ id: "fixture-model" }] }), { status: 200 }));
    const service = new DesktopConfigService(join(getQdevBotDir(), "config"), fetchImpl as typeof fetch);
    expect(service.get().configuredProviders).toMatchObject([{ provider: "fixture-openai", hasCredential: true }]);
    expect(JSON.stringify(service.get())).not.toContain("synthetic-desktop-key");
    await service.verifyProvider("fixture-openai");
    expect(fetchImpl.mock.calls[0]?.[1]?.headers).toMatchObject({ Authorization: "Bearer synthetic-desktop-key" });
    service.saveProvider({ provider: "fixture-openai", apiKey: "", defaultModel: "fixture-model" });
    expect(readFileSync(service.modelConfigPath, "utf8")).not.toContain("synthetic-desktop-key");
    expect(JSON.parse(readFileSync(service.modelConfigPath, "utf8")).providers["fixture-openai"].apiKeyEnv).toBe("QDEVBOT_TEST_PROVIDER_KEY");
  });

  it("sends the resolved credential as the agent bearer to a local fake provider", async () => {
    vi.stubEnv("QDEVBOT_TEST_PROVIDER_KEY", "synthetic-agent-key");
    let bearer: string | undefined;
    const server = createServer((request, response) => {
      bearer = request.headers.authorization;
      request.resume();
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end('data: {"id":"fixture","object":"chat.completion.chunk","created":1,"model":"fixture-model","choices":[{"index":0,"delta":{"role":"assistant","content":"OK"},"finish_reason":null}]}\n\ndata: {"id":"fixture","object":"chat.completion.chunk","created":1,"model":"fixture-model","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}\n\ndata: [DONE]\n\n');
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    let bot: Awaited<ReturnType<typeof import("../src/agent.js").createQdevBotSession>> | undefined;
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Fake provider did not bind");
      initializeUserDir(join(import.meta.dirname, "../workspace"));
      const config = loadConfig();
      config.models.providers = { fixture: provider({ baseUrl: `http://127.0.0.1:${address.port}/v1` }) };
      config.agent.defaultModel = "fixture/fixture-model";
      config.mcp = {};
      saveConfig(config);
      const { createQdevBotSession } = await import("../src/agent.js");
      bot = await createQdevBotSession({ cwd: process.env.HOME, instrumentAccess: "disabled" });
      await bot.session.prompt("Reply OK");
      expect(bearer).toBe("Bearer synthetic-agent-key");
      expect(bot.session.getLastAssistantText()).toBe("OK");
    } finally {
      await bot?.dispose();
      bot?.memoryManager.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
