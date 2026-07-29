#!/usr/bin/env node
/**
 * Pinned-host smoke for the editor-area workspace.
 *
 *   node desktop/shell/host-smoke.mjs [--keep]
 *
 * This smoke accepts ONLY a QDevBot Desktop executable built from the pinned
 * Code - OSS tree in UPSTREAM.json — never an arbitrary installed VS Code /
 * Code - OSS. It independently verifies the pin (UPSTREAM commit ==
 * PREPARED stamp commit == app product commit) and product identity
 * (applicationName qdevbot-desktop) before launching. When no such product
 * exists (the pinned tree has not been built yet — packaging slice), it
 * FAILS CLOSED with an explicit reason; a generic VS Code dev smoke is not a
 * substitute and is never reported as pinned-host evidence.
 *
 * Evidence is marked dev-smoke (NOT release evidence); the screenshot is
 * bound to the actual QDevBot window (macOS window id), and the report keeps
 * the real webview viewport. The packaged Playwright gate owns release proof.
 */

import { spawn, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");
const KEEP = process.argv.includes("--keep");

function cacheDir() {
  return process.env.QDEVBOT_SHELL_CACHE ?? join(REPO_ROOT, ".cache", "qdevbot-desktop-shell");
}

function artifactDir() {
  return join(cacheDir(), "smoke");
}

export class PinnedHostUnavailable extends Error {}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/** Find a QDevBot Desktop.app in the cache and verify pin + identity. */
export function resolvePinnedHostProduct() {
  const pin = readJson(join(HERE, "UPSTREAM.json"));
  const stampPath = join(cacheDir(), "PREPARED.json");
  if (!existsSync(stampPath)) {
    throw new PinnedHostUnavailable("no PREPARED.json — run desktop:prepare first (pinned tree absent).");
  }
  const stamp = readJson(stampPath);
  if (stamp.commit !== pin.commit) {
    throw new PinnedHostUnavailable(`pin drift: UPSTREAM commit ${pin.commit} != PREPARED stamp ${stamp.commit}.`);
  }
  const tree = join(cacheDir(), `vscode-${pin.commit}`);
  const treeProduct = readJson(join(tree, "product.json"));
  if (treeProduct.applicationName !== "qdevbot-desktop") {
    throw new PinnedHostUnavailable("prepared tree product identity is not qdevbot-desktop.");
  }

  // A BUILT product executable from that tree (gulp output lives next to it).
  const candidates = [];
  for (const entry of readdirSync(cacheDir(), { withFileTypes: true })) {
    if (entry.isDirectory() && /^VSCode-darwin/.test(entry.name)) {
      const appPath = join(cacheDir(), entry.name, `${treeProduct.nameLong ?? "QDevBot Desktop"}.app`);
      if (existsSync(appPath)) candidates.push(appPath);
    }
  }
  if (candidates.length === 0) {
    throw new PinnedHostUnavailable(
      "pinned host product not built: no VSCode-darwin*/QDevBot Desktop.app in the shell cache. " +
        "Building the pinned tree is the packaging slice — this smoke fails closed instead of using a generic VS Code.",
    );
  }
  const appPath = candidates[0];
  const appProduct = readJson(join(appPath, "Contents", "Resources", "app", "product.json"));
  if (appProduct.applicationName !== "qdevbot-desktop" || appProduct.commit !== pin.commit) {
    throw new PinnedHostUnavailable(
      `app identity/pin mismatch: applicationName=${appProduct.applicationName}, commit=${appProduct.commit} (expected ${pin.commit}).`,
    );
  }
  const executable = join(appPath, "Contents", "MacOS", "Electron");
  if (!existsSync(executable)) throw new PinnedHostUnavailable(`app executable missing: ${executable}`);
  return { appPath, executable, product: appProduct };
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

/**
 * Window id bound to THIS launch's child PID via System Events unix id —
 * never a name-contains match, which could capture a different QDevBot
 * window. Returns null when the window cannot be bound exactly.
 */
function findWindowIdByPid(pid) {
  try {
    const out = execFileSync(
      "osascript",
      [
        "-e",
        `tell application "System Events" to get id of window 1 of (first process whose unix id is ${pid})`,
      ],
      { encoding: "utf8" },
    ).trim();
    return /^\d+$/.test(out) ? out : null;
  } catch {
    return null;
  }
}

/** Pure pass/fail evaluation over a host smoke report — shared by
 * runHostSmoke and the CLI, and unit-tested with synthetic fixtures. */
export function evaluateSmokeReport(report, expectedNonce) {
  const problems = [];
  if (expectedNonce && report.nonce !== expectedNonce) problems.push("nonce mismatch");
  if (report.viewColumn !== 1) problems.push(`viewColumn ${report.viewColumn} != 1 (not the editor area)`);
  if (!report.panelVisible) problems.push("panel not visible");
  const viewport = report.viewport;
  if (!viewport) {
    problems.push("no webview viewport in the report");
  } else {
    if (viewport.innerWidth < 320) problems.push(`viewport too narrow: ${viewport.innerWidth}`);
    if (viewport.document && viewport.document.scrollWidth > viewport.document.clientWidth) {
      problems.push(`horizontal overflow: scrollWidth ${viewport.document.scrollWidth} > clientWidth ${viewport.document.clientWidth}`);
    }
    const landmarks = viewport.landmarks ?? {};
    const requireVisible = (name) => {
      const landmark = landmarks[name];
      if (!landmark?.found) problems.push(`landmark missing: ${name}`);
      else if (!landmark.inViewport) problems.push(`landmark clipped or zero-size: ${name}`);
    };
    // Safety-critical on every layout.
    for (const required of ["home", "stopExperiment", "emergencyStop", "agentPane"]) requireVisible(required);
    // Layout branch: wide needs PM + Notebook; narrow needs the switcher.
    if (landmarks.narrowSwitcher?.found) {
      requireVisible("narrowSwitcher");
    } else {
      requireVisible("projectManager");
      requireVisible("notebookEntry");
    }
  }
  return problems;
}

export async function runHostSmoke() {
  const { executable, product } = resolvePinnedHostProduct();
  const nonce = randomUUID();
  mkdirSync(artifactDir(), { recursive: true });
  const sandbox = mkdtempSync(join(tmpdir(), "qdevbot-pinned-smoke-"));
  const userData = join(sandbox, "user-data");
  const workspaceDir = join(sandbox, "workspace");
  mkdirSync(workspaceDir, { recursive: true });
  const reportPath = join(artifactDir(), "pinned-host-smoke-report.json");
  rmSync(reportPath, { force: true });
  const screenshotPath = join(artifactDir(), "pinned-host-smoke.png");
  rmSync(screenshotPath, { force: true });

  const child = spawn(
    executable,
    [
      "--user-data-dir", userData,
      "--skip-welcome",
      "--disable-workspace-trust",
      workspaceDir,
    ],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, QDEVBOT_SMOKE_REPORT: reportPath, QDEVBOT_SMOKE_NONCE: nonce },
    },
  );
  let hostLog = "";
  child.stdout.on("data", (chunk) => (hostLog += chunk));
  child.stderr.on("data", (chunk) => (hostLog += chunk));

  let report = null;
  for (let waited = 0; waited < 120_000 && !report; waited += 1000) {
    if (existsSync(reportPath)) {
      report = JSON.parse(readFileSync(reportPath, "utf8"));
    } else {
      await sleep(1000);
    }
  }
  if (!report) {
    child.kill("SIGKILL");
    rmSync(sandbox, { recursive: true, force: true });
    throw new Error(`pinned host produced no smoke report within 120s.\n${hostLog.split("\n").slice(-20).join("\n")}`);
  }

  await sleep(2000);
  const windowId = findWindowIdByPid(child.pid);
  if (!windowId) {
    child.kill("SIGKILL");
    throw new Error(
      `no window bound to child pid ${child.pid} — failing closed (no name-based or full-screen substitute).`,
    );
  }
  execFileSync("screencapture", ["-x", "-l", windowId, screenshotPath]);
  const screenshotBytes = statSync(screenshotPath).size;

  const problems = evaluateSmokeReport(report, nonce);
  if (screenshotBytes < 50_000) problems.push(`screenshot suspiciously small: ${screenshotBytes} bytes`);

  if (!KEEP) {
    child.kill("SIGTERM");
    await sleep(1500);
    if (child.exitCode === null) child.kill("SIGKILL");
    rmSync(sandbox, { recursive: true, force: true });
  }

  if (problems.length > 0) {
    throw new Error(`smoke validation failed:\n  - ${problems.join("\n  - ")}`);
  }

  return {
    report: {
      ...report,
      evidenceLevel: "dev-smoke (NOT release evidence; packaged Playwright gate owns release proof)",
      productCommit: product.commit,
      windowId,
    },
    screenshotPath,
    screenshotBytes,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  runHostSmoke()
    .then(({ report, screenshotPath, screenshotBytes }) => {
      console.log(`[host-smoke] evidence level: ${report.evidenceLevel}`);
      console.log(`[host-smoke] product commit: ${report.productCommit}; viewColumn: ${report.viewColumn}`);
      console.log(`[host-smoke] viewport: ${report.viewport?.innerWidth}x${report.viewport?.innerHeight}`);
      console.log(`[host-smoke] window-bound screenshot (window ${report.windowId}): ${screenshotPath} (${screenshotBytes} bytes)`);
      console.log("[host-smoke] PASS: editor-area surface verified in the pinned host (dev-smoke level).");
    })
    .catch((error) => {
      console.error(`[host-smoke] FAILED: ${error.message}`);
      process.exit(1);
    });
}
