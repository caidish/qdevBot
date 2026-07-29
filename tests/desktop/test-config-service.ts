import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DesktopConfigService } from "../../src/desktop/config-service.js";

describe("DesktopConfigService", () => {
  it("saves BYOK config in the portable qdevBot format with private permissions", () => {
    const directory = mkdtempSync(join(tmpdir(), "qdevbot-desktop-config-"));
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
    expect(statSync(service.configDirectory).mode & 0o777).toBe(0o700);
    expect(statSync(service.modelConfigPath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(service.modelConfigPath, "utf8"))).toMatchObject({
      defaultModel: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
      providers: { openai: { apiKey: "top-secret", api: "openai-completions" } },
    });
  });

  it("never returns credentials and preserves a saved key when the edit field is blank", () => {
    const service = new DesktopConfigService(join(mkdtempSync(join(tmpdir(), "qdevbot-desktop-config-")), "config"));
    service.saveProvider({ provider: "custom", apiKey: "secret", defaultModel: "model-a" });
    service.saveProvider({ provider: "custom", apiKey: "", defaultModel: "model-b" });

    expect(service.get().configuredProviders).toEqual([{ provider: "custom", hasCredential: true }]);
    expect(JSON.stringify(service.get())).not.toContain("secret");
    expect(service.listModels("custom").map((model) => model.modelId)).toEqual(["model-a", "model-b"]);
  });
});
