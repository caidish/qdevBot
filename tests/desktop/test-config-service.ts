import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DesktopConfigService } from "../../src/desktop/config-service.js";
import {expectPrivateMode, expectSymlinkPlantingRefused, symlinksAllowed} from "./posix-support.js";

const ownedRoots = new Set<string>();
function configRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "qdevbot-desktop-config-"));
  ownedRoots.add(root);
  return root;
}
afterEach(() => {
  for (const root of ownedRoots) rmSync(root, { recursive: true, force: true });
  ownedRoots.clear();
});

describe("DesktopConfigService", () => {
  it("keeps Settings readable when an environment credential is missing or invalid", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-desktop-credential-display-"));
    vi.stubEnv("QDEVBOT_TEST_MISSING_ENV_KEY", undefined);
    try {
      const directory = join(root, "config");
      mkdirSync(directory);
      const model = { baseUrl: "https://models.example/v1", api: "openai-completions", models: [{ id: "fixture", name: "fixture" }] };
      const contents = JSON.stringify({ defaultModel: "missing/fixture", thinkingLevel: "off", providers: {
        missing: { ...model, apiKeyEnv: "QDEVBOT_TEST_MISSING_ENV_KEY" },
        invalid: { ...model, apiKeyEnv: "NOT-A-VARIABLE" },
        both: { ...model, apiKeyEnv: "QDEVBOT_TEST_MISSING_ENV_KEY", apiKey: "synthetic-display-value" },
      } });
      writeFileSync(join(directory, "model.json"), contents);
      const service = new DesktopConfigService(directory);
      const displayed = service.get();
      expect(displayed.configuredProviders).toEqual([
        { provider: "missing", baseUrl: "https://models.example/v1", hasCredential: false, credentialIssue: "environment-missing" },
        { provider: "invalid", baseUrl: "https://models.example/v1", hasCredential: false, credentialIssue: "invalid" },
        { provider: "both", baseUrl: "https://models.example/v1", hasCredential: false, credentialIssue: "invalid" },
      ]);
      expect(displayed.defaultModel).toBe("missing/fixture");
      expect(JSON.stringify(displayed)).not.toContain("synthetic-display-value");
      expect(readFileSync(service.modelConfigPath, "utf8")).toBe(contents);
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not make a connection-test request when the literal credential is empty", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-desktop-empty-credential-"));
    try {
      const directory = join(root, "config");
      mkdirSync(directory);
      writeFileSync(join(directory, "model.json"), JSON.stringify({
        defaultModel: "openai/fixture", thinkingLevel: "off", providers: { openai: {
          baseUrl: "https://models.example/v1", api: "openai-completions", apiKey: "", models: [{ id: "fixture", name: "fixture" }],
        } },
      }));
      const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: "fixture" }] }), { status: 200 }));
      const service = new DesktopConfigService(directory, fetchMock as typeof fetch);
      expect(await service.verifyProvider("openai")).toMatchObject({
        provider: "openai", reachable: false, credentialAccepted: false, configuredModelAvailable: false,
        message: expect.stringMatching(/credential.*missing/i),
      });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("saves BYOK config in the portable qdevBot format with private permissions", () => {
    const directory = configRoot();
    const service = new DesktopConfigService(join(directory, "config"));
    const result = service.saveProvider({
      provider: "openai",
      baseUrl: "https://models.example/v1",
      apiKey: "top-secret",
      defaultModel: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    });

    expect(result).toEqual({
      saved: true,
      provider: "openai",
      defaultModel: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    });
    expectPrivateMode(service.configDirectory, 0o700);
    expectPrivateMode(service.modelConfigPath, 0o600);
    expect(JSON.parse(readFileSync(service.modelConfigPath, "utf8"))).toMatchObject({
      defaultModel: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
      providers: { openai: { apiKey: "top-secret", api: "openai-completions" } },
    });
  });

  it("never returns credentials and preserves a saved key when the edit field is blank", () => {
    const service = new DesktopConfigService(join(configRoot(), "config"));
    service.saveProvider({ provider: "custom", apiKey: "secret", defaultModel: "model-a" });
    service.saveProvider({ provider: "custom", apiKey: "", defaultModel: "model-b" });

    expect(service.get().configuredProviders).toEqual([{ provider: "custom", hasCredential: true }]);
    expect(JSON.stringify(service.get())).not.toContain("secret");
    expect(service.listModels("custom").map((model) => model.modelId)).toEqual(["model-a", "model-b"]);
  });

  it("verifies the stored credential through real provider model discovery without returning it", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      data: [{ id: "gpt-5.6-terra" }, { id: "other-model" }],
    }), { status: 200, headers: { "Content-Type": "application/json" } }));
    const service = new DesktopConfigService(
      join(configRoot(), "config"),
      fetchMock as typeof fetch,
    );
    service.saveProvider({
      provider: "openai",
      baseUrl: "https://models.example/v1",
      apiKey: "verification-secret",
      defaultModel: "gpt-5.6-terra",
    });

    const result = await service.verifyProvider("openai");
    expect(result).toMatchObject({
      provider: "openai",
      reachable: true,
      credentialAccepted: true,
      configuredModelAvailable: true,
      latencyMs: expect.any(Number),
    });
    expect(JSON.stringify(result)).not.toContain("verification-secret");
    expect(fetchMock).toHaveBeenCalledWith(
      new URL("https://models.example/v1/models"),
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("fails closed on rejected credentials and refuses insecure credential endpoints before persistence", async () => {
    const rejected = vi.fn(async () => new Response("unauthorized secret detail", { status: 401 }));
    const directory = join(configRoot(), "config");
    const service = new DesktopConfigService(directory, rejected as typeof fetch);
    service.saveProvider({ provider: "custom", baseUrl: "https://models.example/v1", apiKey: "never-echo", defaultModel: "model" });
    expect(await service.verifyProvider("custom")).toMatchObject({
      reachable: true,
      credentialAccepted: false,
      configuredModelAvailable: false,
      message: "Provider rejected the stored credential.",
    });
    expect(JSON.stringify(await service.verifyProvider("custom"))).not.toContain("never-echo");

    expect(() => service.saveProvider({
      provider: "plain-http",
      baseUrl: "http://models.example/v1",
      apiKey: "secret",
      defaultModel: "model",
    })).toThrow(/requires HTTPS/i);
    expect(() => service.saveProvider({
      provider: "credential-url",
      baseUrl: "https://user:secret@models.example/v1?api_key=secret",
      apiKey: "secret",
      defaultModel: "model",
    })).toThrow(/must not contain credentials/i);
    expect(readFileSync(service.modelConfigPath, "utf8")).not.toContain("plain-http");
  });

  it("requires confirmation to remove a credential and selects a remaining default model", () => {
    const service = new DesktopConfigService(join(configRoot(), "config"));
    service.saveProvider({ provider: "first", baseUrl: "https://first.example/v1", apiKey: "first-secret", defaultModel: "model-a" });
    service.saveProvider({ provider: "second", baseUrl: "https://second.example/v1", apiKey: "second-secret", defaultModel: "model-b" });

    expect(() => service.removeProvider("second", false)).toThrow(/explicit confirmation/i);
    expect(service.removeProvider("second", true)).toEqual({
      removed: true,
      provider: "second",
      defaultModel: "first/model-a",
    });
    expect(service.get().configuredProviders.map((provider) => provider.provider)).toEqual(["first"]);
    expect(readFileSync(service.modelConfigPath, "utf8")).not.toContain("second-secret");
  });

  it("rejects symlinked configuration and a concurrent live writer without mutating the existing key", () => {
    const root = configRoot();
    const configDirectory = join(root, "config");
    const service = new DesktopConfigService(configDirectory);
    service.saveProvider({ provider: "first", apiKey: "first-secret", defaultModel: "model-a" });
    writeFileSync(service.lockPath, `${JSON.stringify({ pid: process.pid })}\n`, "utf8");

    expect(() => service.saveProvider({ provider: "second", apiKey: "second-secret", defaultModel: "model-b" }))
      .toThrow(/another process/i);
    expect(readFileSync(service.modelConfigPath, "utf8")).not.toContain("second-secret");

    const linkedDirectory = join(root, "linked-config");
    mkdirSync(linkedDirectory);
    const outside = join(root, "outside-model.json");
    writeFileSync(outside, "{}\n", "utf8");
    const linkPath = join(linkedDirectory, "model.json");
    if (!symlinksAllowed(root)) {
      expectSymlinkPlantingRefused(outside, linkPath);
      return;
    }
    symlinkSync(outside, linkPath);
    const linked = new DesktopConfigService(linkedDirectory);
    expect(() => linked.get()).toThrow(/non-symbolic-link/i);
  });
});
