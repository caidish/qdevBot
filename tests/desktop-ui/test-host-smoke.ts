/**
 * HOST-SMOKE tests: the pinned-host smoke fails closed with explicit reasons
 * until the pinned tree is built into a QDevBot Desktop.app (packaging
 * slice). The positive end-to-end proof belongs to the packaged Playwright
 * gate — it is never faked here with a generic VS Code.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PinnedHostUnavailable,
  evaluateSmokeReport,
  resolvePinnedHostProduct,
} from "../../desktop/shell/host-smoke.mjs";

const UPSTREAM = JSON.parse(
  readFileSync(new URL("../../desktop/shell/UPSTREAM.json", import.meta.url), "utf8"),
);

let dir: string | null = null;

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = null;
});

function fakeCache(stampCommit: string, productName: string | null) {
  dir = mkdtempSync(join(tmpdir(), "qdb-pinned-test-"));
  writeFileSync(join(dir, "PREPARED.json"), JSON.stringify({ commit: stampCommit }));
  if (productName !== null) {
    mkdirSync(join(dir, "vscode-fakecommit"), { recursive: true });
    writeFileSync(join(dir, "vscode-fakecommit", "product.json"), JSON.stringify({ applicationName: productName }));
  }
  return dir;
}

describe("HOST-SMOKE: pinned-host resolution (fail-closed until packaging)", () => {
  it("HOST-SMOKE-1 fails closed when pin and identity are correct but the build artifact is missing", () => {
    // Fully isolated cache: correct PREPARED stamp, correct pinned-tree
    // product identity, but NO built QDevBot Desktop.app. This stays true
    // regardless of what the real cache contains after packaging lands.
    dir = mkdtempSync(join(tmpdir(), "qdb-pinned-test-"));
    writeFileSync(join(dir, "PREPARED.json"), JSON.stringify({ commit: UPSTREAM.commit }));
    mkdirSync(join(dir, `vscode-${UPSTREAM.commit}`), { recursive: true });
    writeFileSync(
      join(dir, `vscode-${UPSTREAM.commit}`, "product.json"),
      JSON.stringify({ applicationName: "qdevbot-desktop", nameLong: "QDevBot Desktop" }),
    );
    process.env.QDEVBOT_SHELL_CACHE = dir;
    try {
      expect(() => resolvePinnedHostProduct()).toThrow(PinnedHostUnavailable);
      expect(() => resolvePinnedHostProduct()).toThrow(/not built|packaging/i);
    } finally {
      delete process.env.QDEVBOT_SHELL_CACHE;
    }
  });

  it("HOST-SMOKE-2 fails on pin drift between UPSTREAM.json and PREPARED.json", () => {
    const cache = fakeCache("0000000000000000000000000000000000000000", null);
    process.env.QDEVBOT_SHELL_CACHE = cache;
    try {
      expect(() => resolvePinnedHostProduct()).toThrow(/pin drift/);
    } finally {
      delete process.env.QDEVBOT_SHELL_CACHE;
    }
  });

  it("HOST-SMOKE-3 fails when the prepared tree product identity is not qdevbot-desktop", () => {
    const pinCommit = UPSTREAM.commit;
    dir = mkdtempSync(join(tmpdir(), "qdb-pinned-test-"));
    writeFileSync(join(dir, "PREPARED.json"), JSON.stringify({ commit: pinCommit }));
    mkdirSync(join(dir, `vscode-${pinCommit}`), { recursive: true });
    writeFileSync(
      join(dir, `vscode-${pinCommit}`, "product.json"),
      JSON.stringify({ applicationName: "code-oss-dev" }),
    );
    process.env.QDEVBOT_SHELL_CACHE = dir;
    try {
      expect(() => resolvePinnedHostProduct()).toThrow(/product identity/);
    } finally {
      delete process.env.QDEVBOT_SHELL_CACHE;
    }
  });
});

describe("SMOKE-VALIDATE: evaluateSmokeReport fixtures", () => {
  const goodViewport = {
    innerWidth: 1280,
    innerHeight: 800,
    document: { scrollWidth: 1280, clientWidth: 1280 },
    landmarks: Object.fromEntries(
      ["home", "stopExperiment", "emergencyStop", "agentPane", "projectManager", "notebookEntry"].map((name) => [
        name,
        { found: true, inViewport: true },
      ]),
    ),
  };
  const goodReport = {
    nonce: "nonce-1234567890",
    viewColumn: 1,
    panelVisible: true,
    viewport: goodViewport,
  };

  it("accepts a well-formed wide-layout report with matching nonce", () => {
    expect(evaluateSmokeReport(goodReport, "nonce-1234567890")).toEqual([]);
  });

  it("accepts a narrow-layout report when the switcher is present", () => {
    const narrow = {
      ...goodReport,
      viewport: {
        ...goodViewport,
        landmarks: {
          ...goodViewport.landmarks,
          narrowSwitcher: { found: true, inViewport: true },
        },
      },
    };
    expect(evaluateSmokeReport(narrow, "nonce-1234567890")).toEqual([]);
  });

  it("rejects nonce mismatch, wrong column, hidden panel, and overflow", () => {
    expect(evaluateSmokeReport(goodReport, "different").join("\n")).toContain("nonce mismatch");
    expect(evaluateSmokeReport({ ...goodReport, viewColumn: 2 }, "nonce-1234567890").join("\n")).toContain("viewColumn");
    expect(evaluateSmokeReport({ ...goodReport, panelVisible: false }, "nonce-1234567890").join("\n")).toContain(
      "panel not visible",
    );
    const overflow = {
      ...goodReport,
      viewport: { ...goodViewport, document: { scrollWidth: 1400, clientWidth: 1280 } },
    };
    expect(evaluateSmokeReport(overflow, "nonce-1234567890").join("\n")).toContain("horizontal overflow");
  });

  it("rejects missing and clipped safety landmarks individually", () => {
    const missing = {
      ...goodReport,
      viewport: {
        ...goodViewport,
        landmarks: { ...goodViewport.landmarks, emergencyStop: { found: false, inViewport: false } },
      },
    };
    expect(evaluateSmokeReport(missing, "nonce-1234567890").join("\n")).toContain("landmark missing: emergencyStop");
    const clipped = {
      ...goodReport,
      viewport: {
        ...goodViewport,
        landmarks: { ...goodViewport.landmarks, stopExperiment: { found: true, inViewport: false } },
      },
    };
    expect(evaluateSmokeReport(clipped, "nonce-1234567890").join("\n")).toContain("landmark clipped");
  });

  it("rejects a wide report lacking PM or Notebook entries", () => {
    const noNotebook = {
      ...goodReport,
      viewport: {
        ...goodViewport,
        landmarks: { ...goodViewport.landmarks, notebookEntry: { found: false, inViewport: false } },
      },
    };
    const problems = evaluateSmokeReport(noNotebook, "nonce-1234567890").join("\n");
    expect(problems).toContain("landmark missing: notebookEntry");
  });
});
