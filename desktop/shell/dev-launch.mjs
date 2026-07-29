#!/usr/bin/env node
/**
 * VS Code-compatible extension-host dev smoke (NOT the pinned Code OSS build).
 *
 *   node desktop/shell/dev-launch.mjs [--keep]
 *
 * Steps: verify build artifacts → install the extension deterministically
 * into the prepared tree → launch a real VS Code-compatible extension host
 * (isolated user-data + extensions dirs, --extensionDevelopmentPath) → wait
 * for the activation marker, which the extension writes ONLY after the
 * adapter schema handshake succeeded, and verify it carries handshake=ok and
 * a non-empty adapter child PID → terminate the host.
 *
 * This proves our extension activates and its stdio adapter handshakes in a
 * real extension host. It does NOT prove the pinned Code - OSS 1.96.2 tree
 * launches — building and booting that tree is the packaging slice and is
 * explicitly FAIL for now.
 *
 * Host override: QDEVBOT_CODEOSS_BIN=/path/to/code-oss-binary
 */

import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { install } from "./install-extension.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");
const KEEP = process.argv.includes("--keep");

const DEFAULT_HOSTS = [
  "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
  "/Applications/Code - OSS.app/Contents/Resources/app/bin/code",
];

function resolveHost() {
  if (process.env.QDEVBOT_CODEOSS_BIN) return process.env.QDEVBOT_CODEOSS_BIN;
  for (const candidate of DEFAULT_HOSTS) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    "No Code OSS-family host found. Set QDEVBOT_CODEOSS_BIN to a code/code-oss CLI binary.",
  );
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function main() {
  for (const required of [
    join(REPO_ROOT, "desktop/webview/dist/index.html"),
    join(REPO_ROOT, "desktop/extension/dist/extension.js"),
    join(REPO_ROOT, "dist/cli.js"),
  ]) {
    if (!existsSync(required)) {
      throw new Error(`Missing build artifact: ${required} — run desktop:build, desktop:ext:build and npm run build first.`);
    }
  }

  const { target: extensionPath } = install();
  const host = resolveHost();
  const hostVersion = execFileSync(host, ["--version"], { encoding: "utf8" }).split("\n")[0];

  const sandbox = mkdtempSync(join(tmpdir(), "qdevbot-devlaunch-"));
  const userData = join(sandbox, "user-data");
  const extensionsDir = join(sandbox, "extensions");
  const workspaceDir = join(sandbox, "workspace");
  mkdirSync(workspaceDir, { recursive: true });
  writeFileSync(join(workspaceDir, ".gitkeep"), "");
  const markerPath = join(
    userData,
    "User",
    "globalStorage",
    "qdevbot.qdevbot-desktop",
    "activation.log",
  );

  console.log(`[dev-launch] host: ${host} (${hostVersion})`);
  console.log(`[dev-launch] extension: ${extensionPath}`);
  console.log(`[dev-launch] sandbox: ${sandbox}`);

  const child = spawn(
    host,
    [
      "--user-data-dir", userData,
      "--extensions-dir", extensionsDir,
      "--extensionDevelopmentPath", extensionPath,
      "--skip-welcome",
      "--disable-workspace-trust",
      workspaceDir,
    ],
    { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, QDEVBOT_DEV_SMOKE: "1" } },
  );
  let hostLog = "";
  child.stdout.on("data", (chunk) => (hostLog += chunk));
  child.stderr.on("data", (chunk) => (hostLog += chunk));

  let activated = false;
  for (let waited = 0; waited < 45_000 && !activated; waited += 1000) {
    if (existsSync(markerPath)) activated = true;
    else await sleep(1000);
  }

  if (activated) {
    const marker = readFileSync(markerPath, "utf8").trim();
    const pidMatch = marker.match(/pid=(\d+)/);
    if (!marker.includes("handshake=ok") || !pidMatch) {
      console.error(`[dev-launch] marker exists but is not a handshake-gated success marker: ${marker}`);
      child.kill("SIGTERM");
      process.exit(1);
    }
    console.log(`[dev-launch] ACTIVATION VERIFIED — VS Code-compatible extension-host dev smoke (${hostVersion})`);
    console.log(`[dev-launch] handshake=ok, adapter child pid=${pidMatch[1]}, schema present`);
  } else {
    console.error("[dev-launch] activation marker not found within 45s. Host output tail:");
    console.error(hostLog.split("\n").slice(-25).join("\n"));
  }

  if (!KEEP) {
    child.kill("SIGTERM");
    await sleep(1500);
    if (child.exitCode === null) child.kill("SIGKILL");
    rmSync(sandbox, { recursive: true, force: true });
  } else {
    console.log(`[dev-launch] --keep: host left running (pid ${child.pid}); sandbox preserved at ${sandbox}`);
    child.unref();
  }
  process.exit(activated ? 0 : 1);
}

main().catch((error) => {
  console.error(`[dev-launch] FAILED: ${error.message}`);
  process.exit(1);
});
