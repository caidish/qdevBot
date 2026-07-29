/**
 * Static manifest/layout structural tests (S7 reviewer corrections):
 *  A) activationEvents must include onWebviewPanel so the serializer can
 *     re-activate after reload;
 *  B) the split layout must keep a full-height flex chain into the
 *     notebook/Jupyter area (no 150px iframe collapse).
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const manifest = JSON.parse(readFileSync(new URL("../../desktop/extension/package.json", import.meta.url), "utf8"));
const appCss = readFileSync(new URL("../../desktop/webview/src/design/app.css", import.meta.url), "utf8");
const extensionSrc = readFileSync(new URL("../../desktop/extension/src/extension.ts", import.meta.url), "utf8");

describe("S7-A: activation events and serializer registration", () => {
  it("manifest declares onWebviewPanel activation for the workspace panel", () => {
    expect(manifest.activationEvents).toContain("onWebviewPanel:qdevbot.workspace");
    expect(manifest.activationEvents).toContain("onStartupFinished");
  });

  it("the serializer view type matches the panel view type in code", () => {
    expect(extensionSrc).toContain('PANEL_VIEW_TYPE = "qdevbot.workspace"');
    expect(extensionSrc).toContain("registerWebviewPanelSerializer(PANEL_VIEW_TYPE");
  });
});

describe("S7-B: split layout keeps a full-height flex chain", () => {
  it("split panes are stretchy flex containers", () => {
    expect(appCss).toMatch(/\.qdb-split\s*\{[^}]*display:\s*flex/);
    expect(appCss).toMatch(/\.qdb-split-left\s*\{[^}]*display:\s*flex/);
    expect(appCss).toMatch(/\.qdb-split-right\s*\{[^}]*display:\s*flex/);
  });

  it("notebook pane and its Jupyter iframe flex to fill height", () => {
    expect(appCss).toMatch(/\.qdb-notebook\s*\{[^}]*display:\s*flex/);
    expect(appCss).toMatch(/\.qdb-notebook\s*\{[^}]*flex-direction:\s*column/);
    expect(appCss).toMatch(/\.qdb-jupyter\s*\{[^}]*flex:\s*1/);
  });
});
