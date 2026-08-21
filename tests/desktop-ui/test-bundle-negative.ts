/**
 * Bundle negative-sentinel test: a FRESH production build must contain no
 * mock/fixture code and no source maps. The mock exists only behind the
 * dev-server entry — Vite constant-folds it away, and this test proves it.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const DIST = resolve(__dirname, "../../desktop/webview/dist");

const MOCK_SENTINELS = [
  "Simulated agent failure",
  "/Users/scientist/Projects",
  "MockTransport",
  "fixtureRecentProjects",
  "nextPickedPath",
];

describe("BUNDLE: production artifact contains no mock and no source maps", () => {
  it("fresh build: executable JS has no mock/fixture sentinels, and no .map files exist", () => {
    const npmCli = process.env.npm_execpath;
    if (process.platform === "win32" && (!npmCli || !existsSync(npmCli))) {
      throw new Error("Windows bundle verification requires the invoking npm CLI path.");
    }
    execFileSync(process.platform === "win32" ? process.execPath : "npm", [
      ...(process.platform === "win32" ? [npmCli!] : []),
      "run",
      "desktop:build",
    ], {
      stdio: "inherit",
      env: { ...process.env, NODE_ENV: "production" },
    });
    const assetsDir = join(DIST, "assets");
    expect(existsSync(assetsDir)).toBe(true);
    const assets = readdirSync(assetsDir);
    const jsFiles = assets.filter((name) => name.endsWith(".js"));
    expect(jsFiles.length).toBeGreaterThan(0);

    for (const file of jsFiles) {
      const content = readFileSync(join(assetsDir, file), "utf8");
      for (const sentinel of MOCK_SENTINELS) {
        expect(content.includes(sentinel), `${file} leaked mock sentinel: ${sentinel}`).toBe(false);
      }
      // Mode proof: a true production bundle never contains dev React builds.
      expect(content.includes("react.development"), `${file} is NOT a production React build`).toBe(false);
      expect(content.includes("react-dom.development"), `${file} is NOT a production React build`).toBe(false);
      // Production React is minified and far smaller than the dev build. The
      // two assertions above are the actual mode proof; this is the cheap
      // backstop for a dev build arriving some other way, so the ceiling only
      // has to sit below one. It moved for KaTeX, which MarkdownText renders
      // agent LaTeX with and which brings its own font metrics and glyph
      // paths — roughly 180 KB of the entry bundle, and intended. A dev React
      // plus dev ReactDOM would still clear this by more than half a megabyte.
      expect(content.length).toBeLessThan(900_000);
    }
    expect(assets.filter((name) => name.endsWith(".map"))).toEqual([]);
  }, 180_000);
});
