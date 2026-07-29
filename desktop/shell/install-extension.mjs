#!/usr/bin/env node
/**
 * Deterministically installs the QDevBot built-in extension into the prepared
 * Code - OSS tree:
 *   <tree>/extensions/qdevbot-desktop/
 *     package.json, dist/ (extension host code), webview-ui/ (React bundle),
 *     adapter/ (qdevbot CLI dist for the stdio child)
 *
 * Writes INSTALL-MANIFEST.json (file list + sha256) so any later run can
 * verify the install byte-for-byte. Idempotent: reinstall wipes the target
 * first. Requires prepare.mjs to have produced a stamped tree.
 */

import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stageAdapterDeps } from "./stage-adapter.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");
const CACHE_DIR = process.env.QDEVBOT_SHELL_CACHE ?? join(REPO_ROOT, ".cache", "qdevbot-desktop-shell");
const STAMP_PATH = join(CACHE_DIR, "PREPARED.json");

function hashFile(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function walk(dir, base = dir) {
  const entries = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) entries.push(...walk(full, base));
    else entries.push(relative(base, full));
  }
  return entries.sort();
}

export function install() {
  if (!existsSync(STAMP_PATH)) {
    throw new Error("No prepared Code - OSS tree. Run `npm run desktop:prepare` first.");
  }
  const stamp = JSON.parse(readFileSync(STAMP_PATH, "utf8"));
  const tree = join(CACHE_DIR, `vscode-${stamp.commit}`);
  if (!existsSync(tree)) throw new Error(`Prepared tree missing: ${tree}`);

  const extensionSrc = process.env.QDEVBOT_EXT_SRC ?? join(REPO_ROOT, "desktop", "extension");
  const webviewDist = join(REPO_ROOT, "desktop", "webview", "dist");
  const adapterDist = join(REPO_ROOT, "dist");
  for (const required of [
    join(extensionSrc, "package.json"),
    join(extensionSrc, "dist", "extension.js"),
    // The manifest references resources/icon.svg — a missing icon is an
    // install failure, never a silently broken extension.
    join(extensionSrc, "resources", "icon.svg"),
    join(webviewDist, "index.html"),
    join(adapterDist, "cli.js"),
  ]) {
    if (!existsSync(required)) {
      throw new Error(`Build artifact missing: ${required} — run desktop:build, desktop:ext:build and npm run build first.`);
    }
  }

  const target = join(tree, "extensions", "qdevbot-desktop");
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });

  cpSync(join(extensionSrc, "package.json"), join(target, "package.json"));
  cpSync(join(extensionSrc, "dist"), join(target, "dist"), { recursive: true });
  cpSync(join(extensionSrc, "resources"), join(target, "resources"), { recursive: true });
  cpSync(webviewDist, join(target, "webview-ui"), { recursive: true });
  cpSync(adapterDist, join(target, "adapter"), { recursive: true });

  // The adapter child must run outside this repo: ship its production
  // dependencies (staged from package-lock) inside the packaged extension.
  const stage = stageAdapterDeps();
  rmSync(join(target, "adapter", "node_modules"), { recursive: true, force: true });
  cpSync(join(stage, "node_modules"), join(target, "adapter", "node_modules"), { recursive: true });

  // Packaged runtime dependencies for the adapter live outside this slice
  // (packaging goal); development launches use qdevbot.adapterPath instead.
  const manifest = {
    installedAt: new Date().toISOString(),
    tree,
    files: walk(target).map((file) => ({ path: file, sha256: hashFile(join(target, file)) })),
  };
  writeFileSync(join(target, "INSTALL-MANIFEST.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  console.log(`[install-extension] installed ${manifest.files.length} files into ${target}`);
  return { target, files: manifest.files.length };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    install();
  } catch (error) {
    console.error(`[install-extension] FAILED: ${error.message}`);
    process.exit(1);
  }
}
