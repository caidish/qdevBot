import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "node:http";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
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
    const literalValue = "synthetic-conflicting-value";
    let message = "";
    try { resolveProviderApiKey("fixture", provider({ apiKey: literalValue }), {}); }
    catch (error) { message = (error as Error).message; }
    expect(message).toMatch(/not both/);
    expect(message).not.toContain(literalValue);
    expect(message).not.toContain("QDEVBOT_TEST_PROVIDER_KEY");
    expect(() => resolveProviderApiKey("fixture", provider({ apiKeyEnv: "BAD-NAME" }), {})).toThrow(/invalid apiKeyEnv/);
  });

  it("names a missing variable without exposing a value", () => {
    expect(() => resolveProviderApiKey("fixture", provider(), {})).toThrow(/requires environment variable QDEVBOT_TEST_PROVIDER_KEY/);
  });

  it("explains the allowed environment-name pattern without echoing the invalid name", () => {
    let message = "";
    try { resolveProviderApiKey("fixture", provider({ apiKeyEnv: "INVALID-INPUT-MUST-STAY-PRIVATE" }), {}); }
    catch (error) { message = (error as Error).message; }
    expect(message).toContain("^[A-Z_][A-Z0-9_]{0,127}$");
    expect(message).not.toContain("INVALID-INPUT-MUST-STAY-PRIVATE");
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
    const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
    await registerConfiguredProviders(new ModelRegistry(runtime), runtime, loaded.models.providers);
    expect(runtime.hasConfiguredAuth("fixture")).toBe(true);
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

  it("removes the environment reference when saving an explicit literal replacement", () => {
    initializeUserDir(join(import.meta.dirname, "../workspace"));
    const config = loadConfig();
    config.models.providers = { "fixture-openai": provider() };
    config.agent.defaultModel = "fixture-openai/fixture-model";
    saveConfig(config);
    const service = new DesktopConfigService(join(getQdevBotDir(), "config"));
    service.saveProvider({ provider: "fixture-openai", apiKey: "synthetic-literal-replacement", defaultModel: "fixture-model" });
    const saved = JSON.parse(readFileSync(service.modelConfigPath, "utf8")).providers["fixture-openai"];
    expect(saved.apiKey).toBe("synthetic-literal-replacement");
    expect(saved.apiKeyEnv).toBeUndefined();
  });

  it.each([
    { name: "the selected environment-backed provider", crossProvider: false },
    { name: "the existing cross-provider environment fallback (issue #74)", crossProvider: true },
    { name: "a healthy provider with an unused missing environment provider", crossProvider: false, unused: "missing" },
    { name: "a healthy provider with an unused conflicting credential entry", crossProvider: false, unused: "both" },
    { name: "a healthy provider with an unused invalid environment name", crossProvider: false, unused: "invalid" },
    { name: "a fallback that skips an unresolvable provider ahead of the donor", crossProvider: true, unused: "missing" },
  ])("sends the resolved agent bearer for $name", async ({ crossProvider, unused }) => {
    vi.stubEnv("QDEVBOT_TEST_PROVIDER_KEY", "synthetic-agent-key");
    vi.stubEnv("QDEVBOT_TEST_UNUSED_KEY", undefined);
    let bearer: string | undefined;
    const server = createServer((request, response) => {
      bearer = request.headers.authorization;
      request.resume();
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end('data: {"id":"fixture","object":"chat.completion.chunk","created":1,"model":"fixture-model","choices":[{"index":0,"delta":{"role":"assistant","content":"OK"},"finish_reason":null}]}\n\ndata: {"id":"fixture","object":"chat.completion.chunk","created":1,"model":"fixture-model","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}\n\ndata: [DONE]\n\n');
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    let bot: Awaited<ReturnType<typeof import("../src/agent.js").createQdevBotSession>> | undefined;
    let beforeBytes: Buffer | undefined;
    const modelPath = join(getQdevBotDir(), "config", "model.json");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Fake provider did not bind");
      initializeUserDir(join(import.meta.dirname, "../workspace"));
      const config = loadConfig();
      const selected = provider({ baseUrl: `http://127.0.0.1:${address.port}/v1`, ...(crossProvider ? { apiKeyEnv: undefined } : {}) });
      const unavailable = unused === "both"
        ? provider({ apiKey: "synthetic-conflicting-unused" })
        : provider({ apiKeyEnv: unused === "invalid" ? "INVALID-PRIVATE-INPUT" : "QDEVBOT_TEST_UNUSED_KEY" });
      config.models.providers = {
        ...(unused ? { unavailable } : {}), fixture: selected, ...(crossProvider ? { donor: provider() } : {}),
      };
      config.agent.defaultModel = "fixture/fixture-model";
      config.mcp = {};
      saveConfig(config);
      beforeBytes = readFileSync(modelPath);
      const { createQdevBotSession } = await import("../src/agent.js");
      bot = await createQdevBotSession({ cwd: process.env.HOME, instrumentAccess: "disabled" });
      await bot.session.prompt("Reply OK");
      expect(bearer).toBe("Bearer synthetic-agent-key");
      expect(bot.session.getLastAssistantText()).toBe("OK");
    } finally {
      try {
        await bot?.dispose();
      } finally {
        try { bot?.memoryManager.close(); }
        finally {
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      }
    }
    expect(readFileSync(modelPath)).toEqual(beforeBytes);
  });

  it.each([
    { mode: "compatible" as const, healthySibling: false, problem: "missing" },
    { mode: "compatible" as const, healthySibling: true, problem: "missing" },
    { mode: "exact" as const, healthySibling: true, problem: "missing" },
    { mode: "compatible" as const, healthySibling: true, problem: "both" },
    { mode: "exact" as const, healthySibling: true, problem: "invalid" },
  ])("reports the selected unresolvable provider at request time ($mode, $problem, healthy sibling=$healthySibling)", async ({ mode, healthySibling, problem }) => {
    vi.stubEnv("QDEVBOT_TEST_SELECTED_KEY", undefined);
    vi.stubEnv("QDEVBOT_TEST_PROVIDER_KEY", "synthetic-unused-sibling");
    let requests = 0;
    const server = createServer((_request, response) => { requests++; response.end(); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    let bot: Awaited<ReturnType<typeof import("../src/agent.js").createQdevBotSession>> | undefined;
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Fake provider did not bind");
      initializeUserDir(join(import.meta.dirname, "../workspace"));
      const config = loadConfig();
      config.models.providers = {
        ...(healthySibling ? { healthy: provider() } : {}),
        missing: provider({ apiKeyEnv: problem === "invalid" ? "INVALID-PRIVATE-INPUT" : "QDEVBOT_TEST_SELECTED_KEY",
          ...(problem === "both" ? { apiKey: "synthetic-conflicting-selected" } : {}), baseUrl: `http://127.0.0.1:${address.port}/v1` }),
      };
      config.agent.defaultModel = "missing/fixture-model";
      config.mcp = {};
      saveConfig(config);
      const { createQdevBotSession } = await import("../src/agent.js");
      bot = await createQdevBotSession({ cwd: process.env.HOME, instrumentAccess: "disabled", modelResolution: mode });
      let message = "";
      try { await bot.session.prompt("Reply OK"); }
      catch (error) { message = (error as Error).message; }
      if (!message) {
        message = (bot.session.messages.at(-1) as { errorMessage?: string } | undefined)?.errorMessage ?? "";
      }
      expect(message).toMatch(problem === "missing"
        ? /Provider missing requires environment variable QDEVBOT_TEST_SELECTED_KEY/
        : problem === "both" ? /Provider missing.*not both/ : /Provider missing.*invalid apiKeyEnv/);
      expect(message).not.toContain("synthetic-unused-sibling");
      expect(message).not.toContain("synthetic-conflicting-selected");
      expect(message).not.toContain("INVALID-PRIVATE-INPUT");
      expect(requests).toBe(0);
    } finally {
      try { await bot?.dispose(); }
      finally {
        try { bot?.memoryManager.close(); }
        finally {
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      }
    }
  });
});
