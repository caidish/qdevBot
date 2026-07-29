import type { Frame, Page } from "@playwright/test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  discoverCodeOssWebviewPanelFrame,
  discoverNestedJupyterLabFrame,
  isCodeOssWebviewPanelUrl,
  isJupyterLabFrameUrl,
} from "../../desktop-release/support/frame-discovery.js";
import {
  normalizePaidUpstreamUrl,
  startReleaseModelFixture,
} from "../../desktop-release/support/model-fixture.js";

type FakeFrame = {
  url: () => string;
  title: () => Promise<string>;
  parentFrame: () => FakeFrame | null;
  isDetached: () => boolean;
  locator: () => {
    count: () => Promise<number>;
    elementHandle: () => Promise<{ contentFrame: () => Promise<FakeFrame | null> } | null>;
  };
};

function fakeFrame(value: string, parent: FakeFrame | null, title = ""): FakeFrame {
  return {
    url: () => value,
    title: async () => title,
    parentFrame: () => parent,
    isDetached: () => false,
    locator: () => ({ count: async () => 0, elementHandle: async () => null }),
  };
}

describe("native Code OSS release support", () => {
  it("normalizes a host-only paid upstream to HTTPS and rejects unsafe bases", () => {
    expect(normalizePaidUpstreamUrl("api.example.test/v1").href).toBe("https://api.example.test/v1");
    expect(normalizePaidUpstreamUrl("https://api.example.test/v1").href).toBe("https://api.example.test/v1");
    expect(() => normalizePaidUpstreamUrl("http://api.example.test/v1")).toThrow(/HTTPS/i);
    expect(() => normalizePaidUpstreamUrl("https://user:secret@api.example.test/v1")).toThrow(/credentials/i);
    expect(() => normalizePaidUpstreamUrl("https://api.example.test/v1?token=secret")).toThrow(/query/i);
  });

  it("launches a real packaged host without replacing its extension directory or inheriting credentials", () => {
    const fixtureSource = readFileSync(new URL("../../desktop-release/support/native-app.ts", import.meta.url), "utf8");
    expect(fixtureSource).toContain("--user-data-dir=");
    expect(fixtureSource).not.toContain("--extensions-dir");
    expect(fixtureSource).toContain("discoverCodeOssWebviewPanelFrame(appWindow)");
    expect(fixtureSource).toContain("discoverNestedJupyterLabFrame(qdevbotWebview");
    expect(fixtureSource).toContain("API[_-]?KEY");
    expect(fixtureSource).toContain("HOME: releaseHome");
  });

  it("accepts only Code OSS WebviewPanel URLs and loopback JupyterLab URLs", () => {
    expect(isCodeOssWebviewPanelUrl("vscode-webview://abc/index.html?id=qdevbot")).toBe(true);
    expect(isCodeOssWebviewPanelUrl("file:///Applications/QDevBot.app/workbench.html")).toBe(false);
    expect(isJupyterLabFrameUrl("http://127.0.0.1:8888/lab/tree/control.ipynb?token=secret")).toBe(true);
    expect(isJupyterLabFrameUrl("https://localhost:8888/user/qdevbot/lab/tree/control.ipynb")).toBe(true);
    expect(isJupyterLabFrameUrl("https://example.com/lab/tree/control.ipynb")).toBe(false);
  });

  it("never treats the Code OSS top-level DOM as the QDevBot WebviewPanel", async () => {
    const main = fakeFrame("file:///Applications/QDevBot.app/workbench.html", null, "QDevBot Desktop");
    const panel = fakeFrame("vscode-webview://qdevbot/index.html", main, "QDevBot Desktop");
    const page = { mainFrame: () => main, frames: () => [main, panel] } as unknown as Page;
    await expect(discoverCodeOssWebviewPanelFrame(page, { timeoutMs: 0 })).resolves.toBe(panel as unknown as Frame);
  });

  it("fails closed when more than one QDevBot WebviewPanel matches", async () => {
    const main = fakeFrame("file:///Applications/QDevBot.app/workbench.html", null);
    const first = fakeFrame("vscode-webview://first/index.html", main, "QDevBot Desktop");
    const second = fakeFrame("vscode-webview://second/index.html", main, "QDevBot Desktop");
    const page = { mainFrame: () => main, frames: () => [main, first, second] } as unknown as Page;
    await expect(discoverCodeOssWebviewPanelFrame(page, { timeoutMs: 0 })).rejects.toThrow("found 2");
  });

  it("discovers JupyterLab only as the titled iframe directly nested in QDevBot", async () => {
    const main = fakeFrame("file:///Applications/QDevBot.app/workbench.html", null);
    const panel = fakeFrame("vscode-webview://qdevbot/index.html", main, "QDevBot Desktop");
    const jupyter = fakeFrame("http://127.0.0.1:8888/lab/tree/control.ipynb", panel);
    panel.locator = () => ({ count: async () => 1, elementHandle: async () => ({ contentFrame: async () => jupyter }) });
    await expect(discoverNestedJupyterLabFrame(panel as unknown as Frame, { timeoutMs: 0 })).resolves.toBe(jupyter as unknown as Frame);
    await expect(discoverNestedJupyterLabFrame(main as unknown as Frame, { timeoutMs: 0 })).rejects.toThrow("Expected a Code OSS WebviewPanel frame");
  });

  it("runs the deterministic model fixture through the public OpenAI-compatible boundary", async () => {
    const home = mkdtempSync(join(tmpdir(), "qdevbot-model-fixture-test-"));
    const fixture = await startReleaseModelFixture("deterministic", home);
    try {
      const config = JSON.parse(readFileSync(join(home, ".qdevbot", "config", "model.json"), "utf8"));
      const response = await fetch(`${config.providers.openai.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "qdevbot-deterministic",
          reasoning_effort: "medium",
          stream: true,
          messages: [{
            role: "user",
            content: "QDevBot Desktop guided Tutorial run: 12345678-1234-1234-1234-123456789abc\nUse measurementId tutorial-12345678-1234-1234-1234-123456789abc. Save the CSV result at the Project-relative path data/exp/tutorial.csv.",
          }],
        }),
      });
      expect(response.ok).toBe(true);
      expect(await response.text()).toContain('"name":"todo_write"');
      expect(fixture.observation).toMatchObject({ requestCount: 1, requestModels: ["qdevbot-deterministic"], requestEfforts: ["medium"], statuses: [200] });
    } finally {
      await fixture.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
