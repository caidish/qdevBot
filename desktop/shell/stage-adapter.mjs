#!/usr/bin/env node
/**
 * Stages the adapter child's PRODUCTION dependencies into a cache dir so the
 * packaged extension is self-contained outside this repo. Re-runs only when
 * package-lock.json changes (marker hash), keeping everyday prepares cheap.
 */

import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");
const STAGE_DIR = join(REPO_ROOT, ".cache", "qdevbot-desktop-shell", "adapter-stage");
const MARKER_PATH = join(STAGE_DIR, ".stage-marker");
const PI_CODING_AGENT_VERSION = "0.84.4";
const PI_NODE20_PATCH_VERSION = 1;

function lockHash() {
  return createHash("sha256").update(readFileSync(join(REPO_ROOT, "package-lock.json"))).digest("hex");
}

function preparedElectron(cacheDir) {
  const stampPath = join(cacheDir, "PREPARED.json");
  if (!existsSync(stampPath)) throw new Error("No prepared Code OSS stamp. Run desktop:prepare first.");
  const stamp = JSON.parse(readFileSync(stampPath, "utf8"));
  const executable = join(
    cacheDir,
    `vscode-${stamp.commit}`,
    "node_modules",
    "electron",
    "dist",
    "Electron.app",
    "Contents",
    "MacOS",
    "Electron",
  );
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
  const sourceBinary = join(sourceRoot, "bin", "rg");
  if (sourcePackage.version !== targetPackage.version || !existsSync(sourceBinary)) {
    throw new Error("The local ripgrep binary does not match the locked adapter dependency.");
  }
  mkdirSync(join(targetRoot, "bin"), { recursive: true });
  cpSync(sourceBinary, join(targetRoot, "bin", "rg"));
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

export function stageAdapterDeps({
  force = false,
  cacheDir = process.env.QDEVBOT_SHELL_CACHE ?? join(REPO_ROOT, ".cache", "qdevbot-desktop-shell"),
  stageDir = STAGE_DIR,
  electronExecutable = preparedElectron(cacheDir),
} = {}) {
  const hash = lockHash();
  const runtime = electronRuntime(electronExecutable);
  const markerPath = stageDir === STAGE_DIR ? MARKER_PATH : join(stageDir, ".stage-marker");
  const marker = `${JSON.stringify({ schemaVersion: 4, packageLockSha256: hash, runtime, undici: "7.29.0", piNode20Patch: PI_NODE20_PATCH_VERSION })}\n`;
  if (!force && existsSync(markerPath) && readFileSync(markerPath, "utf8") === marker && existsSync(join(stageDir, "node_modules"))) {
    verifyAdapterNativeRuntime(stageDir, electronExecutable);
    verifyAdapterJavaScriptRuntime(stageDir, electronExecutable);
    console.log(`[stage-adapter] production dependencies verified for Electron ${runtime.electron} (ABI ${runtime.modules})`);
    return stageDir;
  }
  const staging = join(dirname(stageDir), `.adapter-stage.staging-${randomUUID()}`);
  const backup = join(dirname(stageDir), `.adapter-stage.backup-${randomUUID()}`);
  let movedPrevious = false;
  try {
    mkdirSync(staging, { recursive: true });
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
          overrides: rootPkg.overrides,
        },
        null,
        2,
      ),
    );
    // Use the repository lock directly. Resolving the dependency graph from
    // the registry made packaging both slow and nondeterministic even though
    // every production version is already pinned in package-lock.json.
    writeFileSync(
      join(staging, "package-lock.json"),
      readFileSync(join(REPO_ROOT, "package-lock.json")),
    );
    execFileSync("npm", ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error"], {
      cwd: staging,
      stdio: "inherit",
      timeout: 5 * 60 * 1000,
    });
    useLockedLocalRipgrepBinary(staging);
    execFileSync("npm", ["rebuild", "better-sqlite3", "--loglevel=error"], {
      cwd: staging,
      env: {
        ...process.env,
        npm_config_runtime: "electron",
        npm_config_target: runtime.electron,
        npm_config_target_arch: process.arch,
        npm_config_disturl: "https://artifacts.electronjs.org/headers/dist",
        npm_config_build_from_source: "true",
      },
      stdio: "inherit",
      timeout: 15 * 60 * 1000,
    });
    useElectronCompatibleUndici(staging);
    applyPiNode20Compatibility(staging);
    verifyAdapterNativeRuntime(staging, electronExecutable);
    verifyAdapterJavaScriptRuntime(staging, electronExecutable);
    writeFileSync(join(staging, ".stage-marker"), marker, "utf8");
    if (existsSync(stageDir)) {
      renameSync(stageDir, backup);
      movedPrevious = true;
    }
    renameSync(staging, stageDir);
    rmSync(backup, { recursive: true, force: true });
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    if (movedPrevious && !existsSync(stageDir) && existsSync(backup)) renameSync(backup, stageDir);
    throw error;
  } finally {
    rmSync(backup, { recursive: true, force: true });
  }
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
