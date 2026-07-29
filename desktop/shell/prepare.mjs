#!/usr/bin/env node
/**
 * QDevBot Desktop shell prepare — reproducible Code - OSS base.
 *
 *   node desktop/shell/prepare.mjs [--record-hash] [--force]
 *
 * Steps: resolve pin → fetch tarball (URL, or QDEVBOT_SHELL_SOURCE for a
 * local mirror/fixture) → verify sha256 against desktop/shell/UPSTREAM.json
 * (with --record-hash the computed hash is written back on first fetch) →
 * extract into .cache/qdevbot-desktop-shell/ (git-ignored) → apply the patch
 * queue in patches/series order → overlay product.qdevbot.json onto
 * product.json → stamp PREPARED.json. Re-runs are idempotent.
 *
 * The upstream tree is never committed to this repository.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  cpSync,
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { preparedSourceSha256 } from "./integrity.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");
const PIN_PATH = process.env.QDEVBOT_SHELL_PIN ?? join(HERE, "UPSTREAM.json");
const SERIES_PATH = process.env.QDEVBOT_SHELL_SERIES ?? join(HERE, "patches", "series");
const PATCHES_DIR = dirname(SERIES_PATH);
const PRODUCT_OVERLAY_PATH = process.env.QDEVBOT_SHELL_PRODUCT_OVERLAY ?? join(HERE, "product.qdevbot.json");
const CACHE_DIR = process.env.QDEVBOT_SHELL_CACHE ?? join(REPO_ROOT, ".cache", "qdevbot-desktop-shell");
const STAMP_PATH = join(CACHE_DIR, "PREPARED.json");

const args = new Set(process.argv.slice(2));
const RECORD_HASH = args.has("--record-hash");
const FORCE = args.has("--force");

export function sha256File(path) {
  return new Promise((resolvePromise, rejectPromise) => {
    const hash = createHash("sha256");
    createReadStream(path)
      .on("data", (chunk) => hash.update(chunk))
      .on("end", () => resolvePromise(hash.digest("hex")))
      .on("error", rejectPromise);
  });
}

function sha256Text(text) {
  return createHash("sha256").update(text).digest("hex");
}

function readSeries() {
  if (!existsSync(SERIES_PATH)) return [];
  return readFileSync(SERIES_PATH, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

function patchQueueFingerprint(entries) {
  return sha256Text(entries.map((entry) => `${entry}:${sha256FileSync(join(PATCHES_DIR, entry))}`).join("\n"));
}

function sha256FileSync(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

async function fetchTarball(pin, tarballPath) {
  const source = process.env.QDEVBOT_SHELL_SOURCE ?? pin.tarballUrl;
  if (/^https?:\/\//.test(source)) {
    const response = await fetch(source, { redirect: "follow" });
    if (!response.ok) throw new Error(`Failed to fetch ${source}: HTTP ${response.status}`);
    const buffer = Buffer.from(await response.arrayBuffer());
    writeFileSync(tarballPath, buffer);
    return source;
  }
  cpSync(source, tarballPath);
  return source;
}

function extractTarball(tarballPath, destination) {
  mkdirSync(destination, { recursive: true });
  execFileSync("tar", ["-xzf", tarballPath, "-C", destination, "--strip-components=1"], { stdio: "inherit" });
}

function applyPatches(extractDir, entries) {
  for (const entry of entries) {
    const patchPath = join(PATCHES_DIR, entry);
    // Use patch(1), not git apply: the cache lives inside the qdevbot git
    // worktree, and git apply would resolve paths against the enclosing repo.
    execFileSync("patch", ["-p1", "-d", extractDir, "-i", patchPath, "--no-backup-if-mismatch"], {
      stdio: "inherit",
    });
  }
}

function overlayProduct(extractDir) {
  if (!existsSync(PRODUCT_OVERLAY_PATH)) return null;
  const productPath = join(extractDir, "product.json");
  const base = JSON.parse(readFileSync(productPath, "utf8"));
  const overlay = JSON.parse(readFileSync(PRODUCT_OVERLAY_PATH, "utf8"));
  const merged = { ...base, ...overlay };
  writeFileSync(productPath, `${JSON.stringify(merged, null, 2)}\n`, "utf8");
  return Object.keys(overlay);
}

export async function prepare() {
  const pin = JSON.parse(readFileSync(PIN_PATH, "utf8"));
  if (!pin.commit || !pin.tarballUrl) throw new Error("UPSTREAM.json must record repository, commit and tarballUrl.");
  const patchEntries = readSeries();
  const patchesHash = patchQueueFingerprint(patchEntries);
  const productOverlayHash = existsSync(PRODUCT_OVERLAY_PATH) ? sha256FileSync(PRODUCT_OVERLAY_PATH) : null;

  if (!FORCE && existsSync(STAMP_PATH)) {
    const stamp = JSON.parse(readFileSync(STAMP_PATH, "utf8"));
    const extractDir = join(CACHE_DIR, `vscode-${pin.commit}`);
    const preparedBytesMatch =
      existsSync(extractDir)
      && typeof stamp.preparedSourceSha256 === "string"
      && preparedSourceSha256(extractDir) === stamp.preparedSourceSha256;
    const preparedBaseMatches =
      stamp.commit === pin.commit
      && stamp.tarballSha256 === pin.tarballSha256
      && stamp.patchesHash === patchesHash
      && preparedBytesMatch;
    if (preparedBaseMatches && stamp.productOverlayHash === productOverlayHash) {
      console.log(`[prepare] up to date: ${pin.commit} (${patchEntries.length} patches)`);
      return { skipped: true, stamp };
    }
    if (preparedBaseMatches) {
      if (existsSync(extractDir)) {
        const overlayKeys = overlayProduct(extractDir);
        const nextStamp = {
          ...stamp,
          productOverlayHash,
          productOverlayKeys: overlayKeys ?? [],
          preparedSourceSha256: preparedSourceSha256(extractDir),
          preparedAt: new Date().toISOString(),
          stampId: randomUUID(),
        };
        writeFileSync(STAMP_PATH, `${JSON.stringify(nextStamp, null, 2)}\n`, "utf8");
        console.log(`[prepare] refreshed product overlay in place: ${pin.commit}`);
        return { skipped: false, stamp: nextStamp };
      }
    }
  }

  rmSync(CACHE_DIR, { recursive: true, force: true });
  mkdirSync(CACHE_DIR, { recursive: true });
  const tarballPath = join(CACHE_DIR, "upstream.tar.gz");
  const source = await fetchTarball(pin, tarballPath);
  const computedHash = await sha256File(tarballPath);

  if (pin.tarballSha256 && pin.tarballSha256 !== computedHash) {
    rmSync(CACHE_DIR, { recursive: true, force: true });
    throw new Error(
      `Upstream tarball hash mismatch.\n  expected: ${pin.tarballSha256}\n  actual:   ${computedHash}\nAborting — the cache was removed.`,
    );
  }
  if (!pin.tarballSha256) {
    if (!RECORD_HASH) {
      console.log(`[prepare] no tarballSha256 recorded. Computed: ${computedHash}`);
      console.log("[prepare] re-run with --record-hash to pin it into UPSTREAM.json.");
    } else {
      pin.tarballSha256 = computedHash;
      writeFileSync(PIN_PATH, `${JSON.stringify(pin, null, 2)}\n`, "utf8");
      console.log(`[prepare] recorded tarballSha256 ${computedHash} in UPSTREAM.json`);
    }
  }

  const extractDir = join(CACHE_DIR, `vscode-${pin.commit}`);
  extractTarball(tarballPath, extractDir);
  applyPatches(extractDir, patchEntries);
  const overlayKeys = overlayProduct(extractDir);

  const stamp = {
    commit: pin.commit,
    tag: pin.tag ?? null,
    source,
    tarballSha256: pin.tarballSha256 ?? computedHash,
    patches: patchEntries,
    patchesHash,
    productOverlayHash,
    productOverlayKeys: overlayKeys ?? [],
    preparedSourceSha256: preparedSourceSha256(extractDir),
    preparedAt: new Date().toISOString(),
    stampId: randomUUID(),
  };
  writeFileSync(STAMP_PATH, `${JSON.stringify(stamp, null, 2)}\n`, "utf8");
  console.log(`[prepare] ready at ${extractDir} (${patchEntries.length} patches, overlay keys: ${(overlayKeys ?? []).length})`);
  return { skipped: false, stamp };
}

// Run as CLI (not when imported by tests).
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  prepare().catch((error) => {
    console.error(`[prepare] FAILED: ${error.message}`);
    process.exit(1);
  });
}

export const __paths = { CACHE_DIR, STAMP_PATH, PIN_PATH, SERIES_PATH, PRODUCT_OVERLAY_PATH };
export const __testUtils = { mkdtempSync, tmpdir, join, rmSync };
