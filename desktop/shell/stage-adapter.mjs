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

export function stageAdapterDeps({ force = false } = {}) {
  const hash = lockHash();
  if (!force && existsSync(MARKER_PATH) && readFileSync(MARKER_PATH, "utf8") === hash && existsSync(join(STAGE_DIR, "node_modules"))) {
    console.log("[stage-adapter] production dependencies up to date");
    return STAGE_DIR;
  }
  rmSync(STAGE_DIR, { recursive: true, force: true });
  mkdirSync(STAGE_DIR, { recursive: true });
  const rootPkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  writeFileSync(
    join(STAGE_DIR, "package.json"),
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
  execFileSync("npm", ["install", "--omit=dev", "--no-audit", "--no-fund", "--loglevel=error"], {
    cwd: STAGE_DIR,
    stdio: "inherit",
  });
  writeFileSync(MARKER_PATH, hash, "utf8");
  console.log(`[stage-adapter] staged production dependencies at ${STAGE_DIR}`);
  return STAGE_DIR;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    stageAdapterDeps({ force: process.argv.includes("--force") });
  } catch (error) {
    console.error(`[stage-adapter] FAILED: ${error.message}`);
    process.exit(1);
  }
}
