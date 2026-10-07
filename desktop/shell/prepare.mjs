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
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";
import { preparedSourceSha256, shellCacheDir } from "./integrity.mjs";
import { acquireDesktopBuildLock } from "./build-lock.mjs";
import { beginReplacement, recoverReplacement } from "./directory-transaction.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");
const PIN_PATH = process.env.QDEVBOT_SHELL_PIN ?? join(HERE, "UPSTREAM.json");
const SERIES_PATH = process.env.QDEVBOT_SHELL_SERIES ?? join(HERE, "patches", "series");
const PATCHES_DIR = dirname(SERIES_PATH);
const PRODUCT_OVERLAY_PATH = process.env.QDEVBOT_SHELL_PRODUCT_OVERLAY ?? join(HERE, "product.qdevbot.json");
const CACHE_DIR = shellCacheDir(REPO_ROOT);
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

function patchHashes(entries) {
  return Object.fromEntries(entries.map((entry) => [entry, sha256FileSync(join(PATCHES_DIR, entry))]));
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
  // Git Bash's GNU tar treats an absolute Windows drive path after -f as a
  // remote archive. Keep every tar operand relative to its working directory.
  const localTarballPath = relative(destination, tarballPath).split(sep).join("/");
  execFileSync("tar", ["-xzf", localTarballPath, "--strip-components=1"], {
    cwd: destination,
    stdio: "inherit",
  });
}

function patchFiles(patchPath) {
  const lines = readFileSync(patchPath, "utf8").split(/\r?\n/);
  const files = [];
  for (let index = 0; index < lines.length - 1; index += 1) {
    if (!lines[index].startsWith("--- ") || !lines[index + 1].startsWith("+++ ")) continue;
    const oldName = lines[index].slice(4).split("\t", 1)[0];
    const newName = lines[index + 1].slice(4).split("\t", 1)[0];
    const selected = newName === "/dev/null" ? oldName : newName;
    const stripped = selected.replace(/^[ab]\//, "");
    const path = normalize(stripped);
    if (!path || path === "." || path === ".." || path.startsWith(`..${sep}`) || path.startsWith(sep)) {
      throw new Error(`Patch contains an unsafe path: ${selected}`);
    }
    files.push({ path: path.split(sep).join("/"), kind: oldName === "/dev/null" ? "new" : "modified" });
    index += 1;
  }
  if (files.length === 0) throw new Error(`Patch has no auditable file headers: ${patchPath}`);
  return files;
}

function verifyPatchHunkCounts(patchPath) {
  const lines = readFileSync(patchPath, "utf8").split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const header = lines[index].match(/^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/);
    if (!header) continue;
    const expectedOld = Number(header[1] ?? 1);
    const expectedNew = Number(header[2] ?? 1);
    let observedOld = 0;
    let observedNew = 0;
    for (index += 1; index < lines.length; index += 1) {
      const line = lines[index];
      if (line.startsWith("@@ ") || line.startsWith("--- ") || line.startsWith("diff --git ")) {
        index -= 1;
        break;
      }
      if (line.startsWith(" ")) { observedOld += 1; observedNew += 1; }
      else if (line.startsWith("-")) observedOld += 1;
      else if (line.startsWith("+")) observedNew += 1;
    }
    if (observedOld !== expectedOld || observedNew !== expectedNew) {
      throw new Error(`Patch hunk count mismatch in ${patchPath}: expected -${expectedOld}/+${expectedNew}, observed -${observedOld}/+${observedNew}`);
    }
  }
}

function verifyPatchHunkLocations(patchPath, extractDir) {
  const lines = readFileSync(patchPath, "utf8").split(/\r?\n/);
  let oldPath = null;
  let sourceLines = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index].startsWith("--- ") && lines[index + 1]?.startsWith("+++ ")) {
      const name = lines[index].slice(4).split("\t", 1)[0];
      oldPath = name === "/dev/null" ? null : name.replace(/^[ab]\//, "");
      sourceLines = oldPath ? readFileSync(join(extractDir, oldPath), "utf8").split("\n") : [];
      index += 1;
      continue;
    }
    const header = lines[index].match(/^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/);
    if (!header || !oldPath) continue;
    const start = Number(header[1]) - 1;
    const expected = [];
    for (index += 1; index < lines.length && !lines[index].startsWith("@@ ") && !lines[index].startsWith("--- "); index += 1) {
      if (lines[index].startsWith(" ") || lines[index].startsWith("-")) expected.push(lines[index].slice(1));
    }
    index -= 1;
    const observed = sourceLines.slice(start, start + expected.length);
    if (JSON.stringify(observed) !== JSON.stringify(expected)) {
      // Name the first differing line and show both sides quoted. Without this
      // the message cannot distinguish a genuinely stale preimage from a
      // whitespace or line-ending difference, which is the same failure text
      // for very different causes.
      const at = expected.findIndex((line, offset) => observed[offset] !== line);
      const preview = (value) => value === undefined ? "<end of file>" : JSON.stringify(value.slice(0, 120));
      throw new Error(
        `Patch hunk requires an offset or has a stale preimage: ${oldPath}:${start + 1}`
        + ` (line ${start + at + 1}: expected ${preview(expected[at])}, observed ${preview(observed[at])})`,
      );
    }
  }
}

function applyPatches(extractDir, entries) {
  const evidence = {};
  for (const entry of entries) {
    const patchPath = join(PATCHES_DIR, entry);
    verifyPatchHunkCounts(patchPath);
    const files = patchFiles(patchPath);
    verifyPatchHunkLocations(patchPath, extractDir);
    const before = Object.fromEntries(files.map(({ path, kind }) => {
      const absolute = join(extractDir, path);
      if (kind === "new") {
        if (existsSync(absolute)) throw new Error(`Patch ${entry} declares an existing path as new: ${path}`);
        return [path, { kind }];
      }
      if (!existsSync(absolute) || !lstatSync(absolute).isFile()) {
        throw new Error(`Patch ${entry} is missing its modified-file preimage: ${path}`);
      }
      return [path, { kind, preimageSha256: sha256FileSync(absolute) }];
    }));
    // Use one patch engine on every host. GNU patch 2.8 rejects the exact
    // webviewElement hunk that git apply accepts on Windows, despite the
    // audited preimage check above matching every line. Pin line-ending
    // conversion off so prepared bytes remain identical on all platforms.
    const result = spawnSync("git", [
      "-c", "core.autocrlf=false",
      "-c", "core.eol=lf",
      "-c", "core.safecrlf=false",
      "apply", "--unsafe-paths", "--whitespace=nowarn", patchPath,
    ], {
      cwd: extractDir,
      env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(extractDir) },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
    if (result.status !== 0) throw new Error(`Patch ${entry} failed:\n${output.trim()}`);
    // git apply accepts a shifted hunk silently, so verifyPatchHunkLocations
    // above is what enforces exact placement before this mutation.
    if (/offset\s+[+-]?\d+\s+lines?/i.test(output)) throw new Error(`Patch ${entry} applied with an offset; refusing prepared tree.`);
    evidence[entry] = Object.fromEntries(files.map(({ path, kind }) => {
      const absolute = join(extractDir, path);
      if (!existsSync(absolute) || !lstatSync(absolute).isFile()) {
        throw new Error(`Patch ${entry} did not produce its declared file: ${path}`);
      }
      return [path, { ...before[path], kind, postimageSha256: sha256FileSync(absolute) }];
    }));
  }
  return evidence;
}

function auditedPre0005Anchors(pin) {
  return Object.fromEntries(Object.entries(pin.auditedAnchors ?? {}).flatMap(([path, hash]) => {
    if (path.endsWith(":pristine")) return [];
    if (path.endsWith(":after-0004")) return [[path.slice(0, -":after-0004".length), hash]];
    return [[path, hash]];
  }));
}

function validPatchEvidence(extractDir, entries, stamp) {
  if (!stamp.patchFileHashes || !stamp.patchHashes) return false;
  const expectedHashes = patchHashes(entries);
  if (JSON.stringify(stamp.patchHashes) !== JSON.stringify(expectedHashes)) return false;
  const lastPatchForPath = new Map();
  const inventories = new Map();
  for (const entry of entries) {
    const files = patchFiles(join(PATCHES_DIR, entry));
    inventories.set(entry, files);
    for (const file of files) lastPatchForPath.set(file.path, entry);
  }
  for (const entry of entries) {
    const files = inventories.get(entry);
    const recorded = stamp.patchFileHashes[entry];
    if (!recorded || JSON.stringify(Object.keys(recorded).sort()) !== JSON.stringify(files.map((file) => file.path).sort())) return false;
    for (const { path, kind } of files) {
      const item = recorded[path];
      if (item?.kind !== kind || !/^[a-f0-9]{64}$/.test(item.postimageSha256 ?? "")) return false;
      if (kind === "modified" && !/^[a-f0-9]{64}$/.test(item.preimageSha256 ?? "")) return false;
      if (kind === "new" && item.preimageSha256 !== undefined) return false;
      if (lastPatchForPath.get(path) === entry) {
        const absolute = join(extractDir, path);
        if (!existsSync(absolute) || !lstatSync(absolute).isFile() || sha256FileSync(absolute) !== item.postimageSha256) return false;
      }
    }
  }
  return true;
}

function overlayProduct(extractDir) {
  if (!existsSync(PRODUCT_OVERLAY_PATH)) return null;
  const productPath = join(extractDir, "product.json");
  const base = JSON.parse(readFileSync(productPath, "utf8"));
  const overlay = JSON.parse(readFileSync(PRODUCT_OVERLAY_PATH, "utf8"));
  const removals = productOverlayRemovals(overlay);
  const values = Object.fromEntries(Object.entries(overlay).filter(([key]) => key !== "$remove"));
  const merged = { ...base, ...values };
  for (const key of removals) delete merged[key];
  writeFileSync(productPath, `${JSON.stringify(merged, null, 2)}\n`, "utf8");
  return Object.keys(overlay);
}

function productOverlayRemovals(overlay) {
  const removals = overlay.$remove ?? [];
  if (
    !Array.isArray(removals)
    || removals.some((key) => typeof key !== "string" || !/^[A-Za-z][A-Za-z0-9]*$/.test(key))
    || new Set(removals).size !== removals.length
    || removals.some((key) => Object.prototype.hasOwnProperty.call(overlay, key))
  ) {
    throw new Error("Product overlay $remove must contain unique inherited product keys that are not overridden.");
  }
  return removals;
}

/** The replacement journal for a shell cache sits beside the cache, like its lock. */
export function preparedCacheJournalPath(cacheDir) {
  return `${resolve(cacheDir)}.prepare-transaction.json`;
}

/** A usable prepared cache: a readable stamp whose tree still hashes to it. */
export function validatePreparedCache(cacheDir) {
  const stamp = JSON.parse(readFileSync(join(cacheDir, "PREPARED.json"), "utf8"));
  if (typeof stamp?.commit !== "string" || !/^[A-Za-z0-9]+$/.test(stamp.commit)) {
    throw new Error(`Prepared cache stamp is invalid: ${cacheDir}`);
  }
  const tree = join(cacheDir, `vscode-${stamp.commit}`);
  if (!existsSync(tree) || preparedSourceSha256(tree) !== stamp.preparedSourceSha256) {
    throw new Error(`Prepared cache tree does not match its stamp: ${cacheDir}`);
  }
}

/**
 * Finish or roll back an interrupted cache replacement. Every operation that
 * touches the cache calls this right after taking the cache lock.
 */
export function recoverPreparedCache(cacheDir) {
  return recoverReplacement(preparedCacheJournalPath(cacheDir), [cacheDir], () => validatePreparedCache(cacheDir));
}

async function prepareUnlocked() {
  const pin = JSON.parse(readFileSync(PIN_PATH, "utf8"));
  if (!pin.commit || !pin.tarballUrl) throw new Error("UPSTREAM.json must record repository, commit and tarballUrl.");
  const patchEntries = readSeries();
  const patchesHash = patchQueueFingerprint(patchEntries);
  const individualPatchHashes = patchHashes(patchEntries);
  const productOverlayHash = existsSync(PRODUCT_OVERLAY_PATH) ? sha256FileSync(PRODUCT_OVERLAY_PATH) : null;
  let previousStamp = null;

  if (!FORCE && existsSync(STAMP_PATH)) {
    const stamp = JSON.parse(readFileSync(STAMP_PATH, "utf8"));
    previousStamp = stamp;
    const extractDir = join(CACHE_DIR, `vscode-${pin.commit}`);
    const preparedBytesMatch =
      existsSync(extractDir)
      && typeof stamp.preparedSourceSha256 === "string"
      && preparedSourceSha256(extractDir) === stamp.preparedSourceSha256;
    const preparedBaseMatches =
      stamp.commit === pin.commit
      && stamp.tarballSha256 === pin.tarballSha256
      && stamp.patchesHash === patchesHash
      && validPatchEvidence(extractDir, patchEntries, stamp)
      && preparedBytesMatch;
    if (preparedBaseMatches && stamp.productOverlayHash === productOverlayHash) {
      console.log(`[prepare] up to date: ${pin.commit} (${patchEntries.length} patches)`);
      return { skipped: true, stamp };
    }
  }

  mkdirSync(dirname(CACHE_DIR), { recursive: true });
  // The previous cache is never deleted first: the candidate is built beside
  // it and swapped in by the journaled replacement, which restores the previous
  // cache on failure or after a crash.
  const replacement = beginReplacement(preparedCacheJournalPath(CACHE_DIR), [CACHE_DIR]);
  const candidateDir = replacement.entries[0].candidate;
  let promoted = false;
  try {
  mkdirSync(candidateDir);
  const tarballPath = join(candidateDir, "upstream.tar.gz");
  const source = await fetchTarball(pin, tarballPath);
  const computedHash = await sha256File(tarballPath);

  if (pin.tarballSha256 && pin.tarballSha256 !== computedHash) {
    throw new Error(
      `Upstream tarball hash mismatch.\n  expected: ${pin.tarballSha256}\n  actual:   ${computedHash}\nAborting — the previous cache was preserved.`,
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

  const extractDir = join(candidateDir, `vscode-${pin.commit}`);
  extractTarball(tarballPath, extractDir);
  const patchFileHashes = applyPatches(extractDir, patchEntries);
  const overlayKeys = overlayProduct(extractDir);

  const preparedHash = preparedSourceSha256(extractDir);
  const preserveStampIdentity = previousStamp
    && previousStamp.commit === pin.commit
    && previousStamp.tarballSha256 === (pin.tarballSha256 ?? computedHash)
    && previousStamp.patchesHash === patchesHash
    && previousStamp.productOverlayHash === productOverlayHash
    && previousStamp.preparedSourceSha256 === preparedHash;
  const stamp = {
    commit: pin.commit,
    tag: pin.tag ?? null,
    source,
    tarballSha256: pin.tarballSha256 ?? computedHash,
    patches: patchEntries,
    patchesHash,
    patchHashes: individualPatchHashes,
    patchFileHashes,
    auditedPre0005Anchors: auditedPre0005Anchors(pin),
    productOverlayHash,
    productOverlayKeys: overlayKeys ?? [],
    preparedSourceSha256: preparedHash,
    preparedAt: preserveStampIdentity ? previousStamp.preparedAt : new Date().toISOString(),
    stampId: preserveStampIdentity ? previousStamp.stampId : randomUUID(),
  };
  writeFileSync(join(candidateDir, "PREPARED.json"), `${JSON.stringify(stamp, null, 2)}\n`, "utf8");
  replacement.commit(() => validatePreparedCache(CACHE_DIR));
  promoted = true;
  console.log(`[prepare] ready at ${join(CACHE_DIR, `vscode-${pin.commit}`)} (${patchEntries.length} patches, overlay keys: ${(overlayKeys ?? []).length})`);
  return { skipped: false, stamp };
  } finally {
    if (!promoted) replacement.abort();
  }
}

export async function prepare() {
  const buildLock = acquireDesktopBuildLock(CACHE_DIR, "prepare");
  try {
    recoverPreparedCache(CACHE_DIR);
    return await prepareUnlocked();
  } finally {
    buildLock.release();
  }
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
