import type { Frame, Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  discoverCodeOssWebviewPanelFrame,
  discoverNestedJupyterLabFrame,
  isCodeOssWebviewPanelUrl,
  isJupyterLabFrameUrl,
} from "../../desktop-release/support/frame-discovery";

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

describe("native Code OSS frame discovery", () => {
  it("launches packaged Code OSS without replacing its built-in extension directory", () => {
    const fixtureSource = readFileSync(new URL("../../desktop-release/support/native-app.ts", import.meta.url), "utf8");
    expect(fixtureSource).toContain("--user-data-dir=");
    expect(fixtureSource).not.toContain("--extensions-dir");
    expect(fixtureSource).toContain("discoverCodeOssWebviewPanelFrame(appWindow)");
    expect(fixtureSource).toContain("discoverNestedJupyterLabFrame(qdevbotWebview)");
    expect(fixtureSource).toContain("qdevbotWebview.locator(surface.landmark)");
    expect(fixtureSource).not.toContain("appWindow.locator(surface.landmark)");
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
    const page = {
      mainFrame: () => main,
      frames: () => [main, panel],
    } as unknown as Page;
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
    panel.locator = () => ({
      count: async () => 1,
      elementHandle: async () => ({ contentFrame: async () => jupyter }),
    });
    await expect(discoverNestedJupyterLabFrame(panel as unknown as Frame, { timeoutMs: 0 })).resolves.toBe(jupyter as unknown as Frame);
    await expect(discoverNestedJupyterLabFrame(main as unknown as Frame, { timeoutMs: 0 })).rejects.toThrow("Expected a Code OSS WebviewPanel frame");
  });
});
