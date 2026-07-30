/**
 * WebApp-only layout checks retained from the retired WebviewPanel topology.
 * Primary-host ownership is covered by test-primary-workbench-source.ts.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const appCss = readFileSync(new URL("../../desktop/webview/src/design/app.css", import.meta.url), "utf8");

describe("WebApp split layout keeps a full-height flex chain", () => {
  it("keeps both split panes stretchy", () => {
    expect(appCss).toMatch(/\.qdb-split\s*\{[^}]*display:\s*flex/s);
    expect(appCss).toMatch(/\.qdb-split-left\s*\{[^}]*display:\s*flex/s);
    expect(appCss).toMatch(/\.qdb-split-right\s*\{[^}]*display:\s*flex/s);
  });

  it("lets the notebook and Jupyter iframe fill the remaining height", () => {
    expect(appCss).toMatch(/\.qdb-notebook\s*\{[^}]*display:\s*flex/s);
    expect(appCss).toMatch(/\.qdb-notebook\s*\{[^}]*flex-direction:\s*column/s);
    expect(appCss).toMatch(/\.qdb-jupyter\s*\{[^}]*flex:\s*1/s);
  });
});
