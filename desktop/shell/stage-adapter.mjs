#!/usr/bin/env node
/**
 * Stages the adapter child's PRODUCTION dependencies into a cache dir so the
 * packaged extension is self-contained outside this repo. Re-runs only when
 * package-lock.json changes (marker hash), keeping everyday prepares cheap.
 */

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");
const STAGE_DIR = join(REPO_ROOT, ".cache", "qdevbot-desktop-shell", "adapter-stage");
const MARKER_PATH = join(STAGE_DIR, ".stage-marker");

function lockHash() {
  return createHash("sha256").update(readFileSync(join(REPO_ROOT, "package-lock.json"))).digest("hex");
}

function preparedElectron(cacheDir) {
  const stampPath = join(cacheDir, "PREPARED.json");
  if (!existsSync(stampPath)) throw new Error("No prepared Code OSS stamp. Run desktop:prepare first.");
  const stamp = JSON.parse(readFileSync(stampPath, "utf8"));
  const electronRoot = join(cacheDir, `vscode-${stamp.commit}`, "node_modules", "electron", "dist");
  const executable = process.platform === "win32"
    ? join(electronRoot, "electron.exe")
    : join(electronRoot, "Electron.app", "Contents", "MacOS", "Electron");
  if (!existsSync(executable)) throw new Error(`Prepared Electron executable is missing: ${executable}`);
  return executable;
}

function electronRuntime(executable) {
  const output = execFileSync(executable, [
    "-p",
    "JSON.stringify({ electron: process.versions.electron, modules: process.versions.modules })",
  ], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000,
  });
  const runtime = JSON.parse(output);
  if (typeof runtime.electron !== "string" || typeof runtime.modules !== "string") {
    throw new Error("Prepared Electron did not report a valid native-module runtime.");
  }
  return runtime;
}

export function verifyAdapterNativeRuntime(stageDir, executable) {
  execFileSync(executable, ["-e", [
    "const Database = require('better-sqlite3');",
    "const db = new Database(':memory:');",
    "const row = db.prepare('select 1 as value').get();",
    "db.close();",
    "if (row.value !== 1) throw new Error('better-sqlite3 smoke query failed');",
  ].join(" ")], {
    cwd: stageDir,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    stdio: "pipe",
    timeout: 30_000,
  });
}

export function stageAdapterDeps({
  force = false,
  cacheDir = process.env.QDEVBOT_SHELL_CACHE ?? join(REPO_ROOT, ".cache", "qdevbot-desktop-shell"),
  stageDir = STAGE_DIR,
  electronExecutable = preparedElectron(cacheDir),
} = {}) {
  const hash = lockHash();
  const runtime = electronRuntime(electronExecutable);
  const markerPath = stageDir === STAGE_DIR ? MARKER_PATH : join(stageDir, ".stage-marker");
  const marker = `${JSON.stringify({
    schemaVersion: 3,
    platform: process.platform,
    arch: process.arch,
    packageLockSha256: hash,
    runtime,
  })}\n`;
  if (!force && existsSync(markerPath) && readFileSync(markerPath, "utf8") === marker && existsSync(join(stageDir, "node_modules"))) {
    verifyAdapterNativeRuntime(stageDir, electronExecutable);
    console.log(`[stage-adapter] production dependencies verified for Electron ${runtime.electron} (ABI ${runtime.modules})`);
    return stageDir;
  }
  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(stageDir, { recursive: true });
  const rootPkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  writeFileSync(
    join(stageDir, "package.json"),
    JSON.stringify(
      {
        name: "qdevbot-adapter-bundle",
        version: rootPkg.version,
        private: true,
        type: "module",
        dependencies: rootPkg.dependencies,
      },
      null,
      2,
    ),
  );
  const npmCli = process.env.npm_execpath;
  if (process.platform === "win32" && (!npmCli || !existsSync(npmCli))) {
    throw new Error("Windows adapter staging requires the invoking npm CLI path.");
  }
  const npm = process.platform === "win32" ? process.execPath : "npm";
  const npmPrefix = process.platform === "win32" ? [npmCli] : [];
  execFileSync(npm, [...npmPrefix, "install", "--omit=dev", "--no-audit", "--no-fund", "--loglevel=error"], {
    cwd: stageDir,
    stdio: "inherit",
  });
  execFileSync(npm, [...npmPrefix, "rebuild", "better-sqlite3", "--loglevel=error"], {
    cwd: stageDir,
    env: {
      ...process.env,
      npm_config_runtime: "electron",
      npm_config_target: runtime.electron,
      npm_config_target_arch: process.arch,
      npm_config_disturl: "https://electronjs.org/headers",
      npm_config_build_from_source: "true",
    },
    stdio: "inherit",
    timeout: 15 * 60 * 1000,
  });
  verifyAdapterNativeRuntime(stageDir, electronExecutable);
  writeFileSync(markerPath, marker, "utf8");
  console.log(`[stage-adapter] staged production dependencies for Electron ${runtime.electron} (ABI ${runtime.modules}) at ${stageDir}`);
  return stageDir;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    stageAdapterDeps({ force: process.argv.includes("--force") });
  } catch (error) {
    console.error(`[stage-adapter] FAILED: ${error.message}`);
    process.exit(1);
  }
}
