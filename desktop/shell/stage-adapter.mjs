/**
 * Stages the adapter child's PRODUCTION dependencies into a cache dir so the
 * packaged extension is self-contained outside this repo. Re-runs only when
 * package-lock.json changes (marker hash), keeping everyday prepares cheap.
 */

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256Tree, shellCacheDir } from "./integrity.mjs";
import { withDesktopBuildLock } from "./build-lock.mjs";
import { beginReplacement, recoverReplacement } from "./directory-transaction.mjs";
import { recoverPreparedCache } from "./prepare.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");
const UPSTREAM = JSON.parse(readFileSync(join(HERE, "UPSTREAM.json"), "utf8"));
const PINNED_ELECTRON = UPSTREAM.electron;
export const STAGE_SCHEMA_VERSION = 6;
const PI_CODING_AGENT_VERSION = "0.84.4";
const PI_NODE20_PATCH_VERSION = 1;

function lockHash() {
  return createHash("sha256").update(readFileSync(join(REPO_ROOT, "package-lock.json"))).digest("hex");
}

export function excludeAdapterDependency(path) {
  const normalized = path.replaceAll("\\", "/");
  return normalized.endsWith(".map") || normalized.split("/").includes(".bin") || normalized.split("/").at(-1) === ".DS_Store";
}

export function adapterDependenciesSha256(stageDir) {
  return sha256Tree(join(stageDir, "node_modules"), { exclude: excludeAdapterDependency });
}

function nativeVariant(platform, arch) {
  if (arch === "arm") return `${platform}_armhf`;
  return `${platform}_${arch}`;
}

export function pruneAdapterNativeDependencies(stageDir, {
  platform = process.platform,
  arch = process.arch,
} = {}) {
  const removed = [];
  const koffiRoot = join(stageDir, "node_modules", "koffi", "build", "koffi");
  if (existsSync(koffiRoot)) {
    const expected = nativeVariant(platform, arch);
    if (!existsSync(join(koffiRoot, expected))) {
      throw new Error(`koffi native binding for ${expected} is missing from adapter dependencies.`);
    }
    for (const entry of readdirSync(koffiRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === expected) continue;
      rmSync(join(koffiRoot, entry.name), { recursive: true, force: true });
      removed.push(`koffi/build/koffi/${entry.name}`);
    }
  }
  return removed.sort();
}

function preparedElectron(cacheDir) {
  const stampPath = join(cacheDir, "PREPARED.json");
  if (!existsSync(stampPath)) return null;
  const stamp = JSON.parse(readFileSync(stampPath, "utf8"));
  if (!stamp || typeof stamp.commit !== "string" || !/^[a-f0-9]{40}$/.test(stamp.commit)) {
    throw new Error("Prepared Code OSS stamp is invalid.");
  }
  const electronRoot = join(cacheDir, `vscode-${stamp.commit}`, "node_modules", "electron", "dist");
  const executable = process.platform === "win32"
    ? join(electronRoot, "electron.exe")
    : process.platform === "darwin"
      ? join(electronRoot, "Electron.app", "Contents", "MacOS", "Electron")
      : join(electronRoot, "electron");
  return existsSync(executable) ? executable : null;
}

function rootElectron(repoRoot) {
  const packageRoot = join(repoRoot, "node_modules", "electron");
  const packagePath = join(packageRoot, "package.json");
  const runtimePath = join(packageRoot, "path.txt");
  if (!existsSync(packagePath) || !existsSync(runtimePath)) {
    throw new Error("Pinned root Electron is unavailable. Run npm install before staging adapter dependencies.");
  }
  const packageVersion = JSON.parse(readFileSync(packagePath, "utf8")).version;
  if (packageVersion !== PINNED_ELECTRON) {
    throw new Error(`Root Electron ${String(packageVersion)} does not match pinned Code OSS Electron ${PINNED_ELECTRON}.`);
  }
  const executable = resolve(packageRoot, "dist", readFileSync(runtimePath, "utf8").trim());
  const relation = relative(packageRoot, executable);
  if (!relation || relation.startsWith("..") || isAbsolute(relation) || !existsSync(executable)) {
    throw new Error("Pinned root Electron executable is unavailable or escapes its package.");
  }
  return executable;
}

export function resolveAdapterElectron({
  cacheDir = shellCacheDir(REPO_ROOT),
  repoRoot = REPO_ROOT,
} = {}) {
  return preparedElectron(cacheDir) ?? rootElectron(repoRoot);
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
  if (runtime.electron !== PINNED_ELECTRON) {
    throw new Error(`Electron runtime ${runtime.electron} does not match pinned Code OSS Electron ${PINNED_ELECTRON}.`);
  }
  return runtime;
}

export function verifyAdapterNativeRuntime(stageDir, executable) {
  execFileSync(executable, ["-e", [
    "const Database = require('better-sqlite3');",
    "const koffi = require('koffi');",
    "if (!Number.isInteger(koffi.sizeof('void *'))) throw new Error('koffi native binding failed');",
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

function useElectronCompatibleUndici(stageDir) {
  const compatiblePackage = join(stageDir, "node_modules", "undici", "package.json");
  const nestedUndici = join(stageDir, "node_modules", "@earendil-works", "pi-coding-agent", "node_modules", "undici");
  const compatible = JSON.parse(readFileSync(compatiblePackage, "utf8"));
  if (compatible.version !== "7.29.0") {
    throw new Error(`Adapter requires the reviewed Electron-compatible undici 7.29.0, received ${compatible.version ?? "unknown"}.`);
  }
  rmSync(nestedUndici, { recursive: true, force: true });
}

function useLockedLocalRipgrepBinary(stageDir) {
  const sourceRoot = join(REPO_ROOT, "node_modules", "@vscode", "ripgrep");
  const targetRoot = join(stageDir, "node_modules", "@vscode", "ripgrep");
  const sourcePackage = JSON.parse(readFileSync(join(sourceRoot, "package.json"), "utf8"));
  const targetPackage = JSON.parse(readFileSync(join(targetRoot, "package.json"), "utf8"));
  const binaryName = process.platform === "win32" ? "rg.exe" : "rg";
  const sourceBinary = join(sourceRoot, "bin", binaryName);
  if (sourcePackage.version !== targetPackage.version || !existsSync(sourceBinary)) {
    throw new Error("The local ripgrep binary does not match the locked adapter dependency.");
  }
  mkdirSync(join(targetRoot, "bin"), { recursive: true });
  cpSync(sourceBinary, join(targetRoot, "bin", binaryName));
}

export function applyPiNode20Compatibility(stageDir) {
  const piRoot = join(stageDir, "node_modules", "@earendil-works", "pi-coding-agent");
  const piPackage = JSON.parse(readFileSync(join(piRoot, "package.json"), "utf8"));
  if (piPackage.version !== PI_CODING_AGENT_VERSION) {
    throw new Error(
      `Pi Node 20 compatibility patch supports ${PI_CODING_AGENT_VERSION}, received ${piPackage.version ?? "unknown"}.`,
    );
  }

  const packageManagerPath = join(piRoot, "dist", "core", "package-manager.js");
  const source = readFileSync(packageManagerPath, "utf8");
  const fsImport = "import { chmodSync, existsSync, globSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, } from \"node:fs\";";
  const fsImportReplacement = "import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, } from \"node:fs\";\nimport fastGlob from \"fast-glob\";";
  const globCall = "return globSync(pattern, { cwd: root })";
  const globCallReplacement = "return fastGlob.sync(pattern, { cwd: root, onlyFiles: false })";

  if (!source.includes(fsImport) || !source.includes(globCall)) {
    throw new Error("Pi package-manager source changed; refusing to apply an unverified Node 20 compatibility patch.");
  }
  const patched = source.replace(fsImport, fsImportReplacement).replace(globCall, globCallReplacement);
  if (patched.includes("globSync") || patched === source) {
    throw new Error("Pi Node 20 compatibility patch did not produce the reviewed result.");
  }
  writeFileSync(packageManagerPath, patched, "utf8");
}

export function verifyAdapterJavaScriptRuntime(stageDir, executable) {
  execFileSync(executable, ["--input-type=module", "-e", [
    "const pi = await import('@earendil-works/pi-coding-agent');",
    "const undici = await import('undici');",
    "if (typeof pi.AgentSession !== 'function' || typeof pi.ModelRuntime !== 'function') throw new Error('Pi Agent failed to load');",
    "if (typeof undici.fetch !== 'function') throw new Error('Electron-compatible undici failed to load');",
  ].join(" ")], {
    cwd: stageDir,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    stdio: "pipe",
    timeout: 30_000,
  });
}

/** The stage's replacement journal sits beside the stage, under the same cache lock. */
export function adapterStageJournalPath(stageDir) {
  return join(dirname(resolve(stageDir)), `.${basename(stageDir)}.transaction.json`);
}

/**
 * A usable stage: a current-schema marker whose dependency hash matches the
 * bytes on disk (recomputed, never trusted) and, when `expected` is given,
 * whose recorded inputs equal the current ones.
 */
export function validateAdapterStage(stageDir, expected) {
  const marker = JSON.parse(readFileSync(join(stageDir, ".stage-marker"), "utf8"));
  if (marker?.schemaVersion !== STAGE_SCHEMA_VERSION || !/^[a-f0-9]{64}$/.test(marker.adapterDependenciesSha256 ?? "")) {
    throw new Error(`Adapter stage marker is invalid: ${stageDir}`);
  }
  for (const [key, value] of Object.entries(expected ?? {})) {
    if (JSON.stringify(marker[key]) !== JSON.stringify(value)) throw new Error(`Adapter stage is stale (${key}): ${stageDir}`);
  }
  if (adapterDependenciesSha256(stageDir) !== marker.adapterDependenciesSha256) {
    throw new Error(`Adapter stage dependency bytes do not match its marker: ${stageDir}`);
  }
  return marker;
}

/** npm through the repository-pinned npm CLI on Windows, the invoking npm elsewhere. */
function runPinnedNpm(args, { cwd, env, timeout }) {
  const npmCli = join(REPO_ROOT, "node_modules", "npm", "bin", "npm-cli.js");
  if (process.platform === "win32" && !existsSync(npmCli)) {
    throw new Error("Windows adapter staging requires the pinned root npm CLI.");
  }
  const npm = process.platform === "win32" ? process.execPath : "npm";
  const npmPrefix = process.platform === "win32" ? [npmCli] : [];
  execFileSync(npm, [...npmPrefix, ...args], { cwd, ...(env ? { env } : {}), stdio: "inherit", timeout });
}

function verifyStagedRuntime(stageDir, electronExecutable) {
  verifyAdapterNativeRuntime(stageDir, electronExecutable);
  verifyAdapterJavaScriptRuntime(stageDir, electronExecutable);
}

function stageAdapterDepsUnlocked({
  force = false,
  cacheDir,
  stageDir,
  electronExecutable = resolveAdapterElectron({ cacheDir }),
  // Explicit test injections for the three external tools; production never passes them.
  runNpm = runPinnedNpm,
  inspectElectron = electronRuntime,
  verifyRuntime = verifyStagedRuntime,
}) {
  const hash = lockHash();
  const runtime = inspectElectron(electronExecutable);
  const baseMarker = {
    schemaVersion: STAGE_SCHEMA_VERSION,
    platform: process.platform,
    arch: process.arch,
    packageLockSha256: hash,
    runtime,
    undici: "7.29.0",
    piNode20Patch: PI_NODE20_PATCH_VERSION,
  };
  if (!force && existsSync(join(stageDir, ".stage-marker"))) {
    try {
      validateAdapterStage(stageDir, baseMarker);
      verifyRuntime(stageDir, electronExecutable);
      console.log(`[stage-adapter] production dependencies verified for Electron ${runtime.electron} (ABI ${runtime.modules})`);
      return stageDir;
    } catch {
      // Rebuild below when the marker is malformed, stale, or no longer matches the bytes.
    }
  }
  mkdirSync(dirname(stageDir), { recursive: true });
  // The previous stage stays usable until the new one is built, verified and
  // validated in place; a failure or a crash restores it.
  const replacement = beginReplacement(adapterStageJournalPath(stageDir), [stageDir]);
  const staging = replacement.entries[0].candidate;
  let promoted = false;
  try {
  mkdirSync(staging);
  const rootPkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  writeFileSync(
    join(staging, "package.json"),
    JSON.stringify(
      {
        name: "qdevbot-adapter-bundle",
        version: rootPkg.version,
        private: true,
        type: "module",
        dependencies: { ...rootPkg.dependencies, undici: "7.29.0" },
      },
      null,
      2,
    ),
  );
  const lock = JSON.parse(readFileSync(join(REPO_ROOT, "package-lock.json"), "utf8"));
  lock.packages[""].dependencies.undici = "7.29.0";
  delete lock.packages[""].devDependencies.undici;
  delete lock.packages["node_modules/undici"].dev;
  writeFileSync(join(staging, "package-lock.json"), `${JSON.stringify(lock, null, 2)}\n`, "utf8");
  const npmEnvironment = { ...process.env };
  if (process.platform === "win32") {
    for (const key of Object.keys(npmEnvironment)) {
      if (key.toLowerCase() === "npm_config_node_gyp") delete npmEnvironment[key];
    }
  }
  runNpm(["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error"], {
    cwd: staging,
    timeout: 5 * 60 * 1000,
  });
  useLockedLocalRipgrepBinary(staging);
  runNpm(["rebuild", "better-sqlite3", "--loglevel=error"], {
    cwd: staging,
    env: {
      ...npmEnvironment,
      npm_config_runtime: "electron",
      npm_config_target: runtime.electron,
      npm_config_target_arch: process.arch,
      npm_config_disturl: "https://artifacts.electronjs.org/headers/dist",
      npm_config_build_from_source: "false",
    },
    timeout: 15 * 60 * 1000,
  });
  const pruned = pruneAdapterNativeDependencies(staging);
  if (pruned.length > 0) {
    console.log(`[stage-adapter] pruned ${pruned.length} foreign native dependency variant(s)`);
  }
  useElectronCompatibleUndici(staging);
  applyPiNode20Compatibility(staging);
  verifyRuntime(staging, electronExecutable);
  const marker = { ...baseMarker, adapterDependenciesSha256: adapterDependenciesSha256(staging) };
  writeFileSync(join(staging, ".stage-marker"), `${JSON.stringify(marker)}\n`, "utf8");
  replacement.commit(() => validateAdapterStage(stageDir, baseMarker));
  promoted = true;
  } finally {
    if (!promoted) replacement.abort();
  }
  console.log(`[stage-adapter] staged production dependencies for Electron ${runtime.electron} (ABI ${runtime.modules}) at ${stageDir}`);
  return stageDir;
}

/**
 * Stage under the CACHE lock (`<cache>.build.lock`, beside the cache), the
 * same lock prepare and packaging hold: the stage lives inside the cache that
 * prepare replaces, so a lock of its own could not exclude that replacement.
 * A caller that already owns the cache lock passes it as `buildLock`.
 */
export function stageAdapterDeps(options = {}) {
  const cacheDir = options.cacheDir ?? shellCacheDir(REPO_ROOT);
  const stageDir = resolve(options.stageDir ?? join(cacheDir, "adapter-stage"));
  return withDesktopBuildLock(cacheDir, "stage-adapter", options.buildLock, () => {
    recoverPreparedCache(cacheDir);
    recoverReplacement(adapterStageJournalPath(stageDir), [stageDir], () => validateAdapterStage(stageDir));
    return stageAdapterDepsUnlocked({ ...options, cacheDir, stageDir });
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    stageAdapterDeps({ force: process.argv.includes("--force") });
  } catch (error) {
    console.error(`[stage-adapter] FAILED: ${error.message}`);
    process.exit(1);
  }
}
