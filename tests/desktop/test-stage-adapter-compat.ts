import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  adapterStageJournalPath,
  applyPiNode20Compatibility,
  stageAdapterDeps,
  validateAdapterStage,
} from "../../desktop/shell/stage-adapter.mjs";
import { acquireDesktopBuildLock } from "../../desktop/shell/build-lock.mjs";
import { beginReplacement } from "../../desktop/shell/directory-transaction.mjs";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const RIPGREP = process.platform === "win32" ? "rg.exe" : "rg";
const workspaces: string[] = [];

function fakeStage(source: string, version = "0.84.4") {
  const stage = mkdtempSync(join(tmpdir(), "qdb-pi-node20-"));
  workspaces.push(stage);
  const piRoot = join(stage, "node_modules", "@earendil-works", "pi-coding-agent");
  const core = join(piRoot, "dist", "core");
  mkdirSync(core, { recursive: true });
  writeFileSync(join(piRoot, "package.json"), JSON.stringify({ version }));
  writeFileSync(join(core, "package-manager.js"), source);
  return { stage, packageManager: join(core, "package-manager.js") };
}

afterEach(() => {
  for (const workspace of workspaces.splice(0)) rmSync(workspace, { recursive: true, force: true });
});

const upstream = [
  'import { chmodSync, existsSync, globSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, } from "node:fs";',
  "function expandPackageGlob(pattern, root) {",
  "    return globSync(pattern, { cwd: root })",
  "        .map((match) => match);",
  "}",
].join("\n");

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function snapshot(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  const walk = (current: string) => {
    for (const name of readdirSync(current).sort()) {
      const path = join(current, name);
      if (lstatSync(path).isDirectory()) walk(path);
      else result[relative(root, path).split("\\").join("/")] = sha256(path);
    }
  };
  walk(root);
  return result;
}

function write(path: string, value: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value);
}

const NATIVE = `${process.platform}_${process.arch === "arm" ? "armhf" : process.arch}`;

/** What `npm ci` leaves in a staging directory, reduced to the files staging post-processes. */
function populateNodeModules(staging: string, variant: string): void {
  const nodeModules = join(staging, "node_modules");
  const ripgrepVersion = JSON.parse(readFileSync(join(REPO_ROOT, "node_modules", "@vscode", "ripgrep", "package.json"), "utf8")).version;
  write(join(nodeModules, "@vscode", "ripgrep", "package.json"), JSON.stringify({ version: ripgrepVersion }));
  write(join(nodeModules, "undici", "package.json"), JSON.stringify({ version: "7.29.0" }));
  write(join(nodeModules, "@earendil-works", "pi-coding-agent", "package.json"), JSON.stringify({ version: "0.84.4" }));
  write(join(nodeModules, "@earendil-works", "pi-coding-agent", "dist", "core", "package-manager.js"), upstream);
  write(join(nodeModules, "@earendil-works", "pi-coding-agent", "node_modules", "undici", "package.json"), JSON.stringify({ version: "6.0.0" }));
  write(join(nodeModules, "koffi", "build", "koffi", NATIVE, "koffi.node"), "native\n");
  write(join(nodeModules, "koffi", "build", "koffi", "linux_riscv64", "koffi.node"), "foreign\n");
  write(join(nodeModules, "dependency", "index.js"), `module.exports = ${JSON.stringify(variant)};\n`);
}

/**
 * The real staging entry point with its three external tools injected: npm
 * (populates the fixture tree), the Electron version probe, and the Electron
 * load check. Everything else -- lock, recovery, journaled swap, ripgrep
 * binary, pruning, undici and Pi patches, marker -- is the production code.
 */
function tools(calls: string[], options: { variant?: string; failOn?: string } = {}) {
  return {
    electronExecutable: "fixture-electron",
    inspectElectron: () => ({ electron: "32.2.6", modules: "128" }),
    verifyRuntime: (directory: string) => { calls.push(`verify ${basename(directory)}`); },
    runNpm: (args: string[], { cwd }: { cwd: string }) => {
      calls.push(args[0]);
      if (args[0] === options.failOn) throw new Error(`simulated npm ${args[0]} failure`);
      if (args[0] === "ci") populateNodeModules(cwd, options.variant ?? "v1");
    },
  };
}

function cacheFixture() {
  const root = mkdtempSync(join(tmpdir(), "qdb-stage-"));
  workspaces.push(root);
  return { root, cacheDir: join(root, "cache") };
}

describe("adapter staging through the real entry point (isolated cache)", () => {
  // Real npm, real better-sqlite3 rebuild and real Electron load: minutes and
  // network, so opt-in. It writes only into its own temporary cache.
  it.skipIf(process.env.QDEVBOT_STAGE_ADAPTER_SMOKE !== "1")(
    "stages the real production dependencies into a test-owned cache and loads them under the pinned Electron",
    () => {
      const { cacheDir } = cacheFixture();
      const stage = stageAdapterDeps({ cacheDir, force: true });
      expect(stage).toBe(join(cacheDir, "adapter-stage"));
      expect(existsSync(join(stage, "node_modules", "@vscode", "ripgrep", "bin", RIPGREP))).toBe(true);
      expect(validateAdapterStage(stage)).toMatchObject({ platform: process.platform, arch: process.arch });
      expect(readdirSync(cacheDir)).toEqual(["adapter-stage"]);
    },
    30 * 60 * 1000,
  );

  it("stages into a test-owned cache with the platform ripgrep binary, pruned natives and a self-consistent marker", () => {
    const { cacheDir } = cacheFixture();
    const calls: string[] = [];
    const stage = stageAdapterDeps({ cacheDir, ...tools(calls) });

    expect(stage).toBe(join(cacheDir, "adapter-stage"));
    const stagedRipgrep = join(stage, "node_modules", "@vscode", "ripgrep", "bin", RIPGREP);
    expect(existsSync(stagedRipgrep), `${RIPGREP} must be staged`).toBe(true);
    expect(sha256(stagedRipgrep)).toBe(sha256(join(REPO_ROOT, "node_modules", "@vscode", "ripgrep", "bin", RIPGREP)));
    expect(validateAdapterStage(stage)).toMatchObject({ platform: process.platform, arch: process.arch, undici: "7.29.0" });
    expect(existsSync(join(stage, "node_modules", "koffi", "build", "koffi", NATIVE))).toBe(true);
    expect(existsSync(join(stage, "node_modules", "koffi", "build", "koffi", "linux_riscv64"))).toBe(false);
    expect(existsSync(join(stage, "node_modules", "@earendil-works", "pi-coding-agent", "node_modules", "undici"))).toBe(false);
    expect(readFileSync(join(stage, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "core", "package-manager.js"), "utf8"))
      .toContain("fastGlob.sync");
    expect(calls.slice(0, 2)).toEqual(["ci", "rebuild"]);
    expect(readdirSync(cacheDir)).toEqual(["adapter-stage"]);
    expect(existsSync(`${cacheDir}.build.lock`)).toBe(false);
  });

  it("reuses a verified stage without npm, and rebuilds one whose bytes no longer match its marker", () => {
    const { cacheDir } = cacheFixture();
    stageAdapterDeps({ cacheDir, ...tools([]) });
    const reuse: string[] = [];
    const stage = stageAdapterDeps({ cacheDir, ...tools(reuse) });
    expect(reuse).toEqual(["verify adapter-stage"]);

    writeFileSync(join(stage, "node_modules", "dependency", "index.js"), "module.exports = 'tampered';\n");
    const rebuild: string[] = [];
    stageAdapterDeps({ cacheDir, ...tools(rebuild) });
    expect(rebuild.slice(0, 2)).toEqual(["ci", "rebuild"]);
    expect(readFileSync(join(stage, "node_modules", "dependency", "index.js"), "utf8")).toContain("v1");
    expect(() => validateAdapterStage(stage)).not.toThrow();
  });

  it("stages under the cache lock beside the cache: refuses while prepare or packaging owns it, creating nothing", () => {
    const { cacheDir } = cacheFixture();
    const owner = acquireDesktopBuildLock(cacheDir, "prepare");
    try {
      expect(() => stageAdapterDeps({ cacheDir, ...tools([]) })).toThrow(/already running/i);
      expect(existsSync(cacheDir), "staging must not recreate the cache directory").toBe(false);
      const stage = stageAdapterDeps({ cacheDir, buildLock: owner, ...tools([]) });
      expect(existsSync(join(stage, ".stage-marker"))).toBe(true);
    } finally {
      owner.release();
    }
  });

  it("keeps the previous stage and its marker byte for byte when a rebuild fails", () => {
    const { cacheDir } = cacheFixture();
    const stage = stageAdapterDeps({ cacheDir, ...tools([]) });
    const before = snapshot(stage);
    expect(() => stageAdapterDeps({ cacheDir, force: true, ...tools([], { variant: "v2", failOn: "rebuild" }) }))
      .toThrow(/simulated npm rebuild failure/);
    expect(snapshot(stage)).toEqual(before);
    expect(readdirSync(cacheDir)).toEqual(["adapter-stage"]);
  });

  it("recovers an interrupted stage swap from the stage's own journal, for the default and a custom stage name", () => {
    for (const name of ["adapter-stage", "custom-stage"]) {
      const { cacheDir } = cacheFixture();
      const stageDir = join(cacheDir, name);
      stageAdapterDeps({ cacheDir, stageDir, ...tools([]) });
      const before = snapshot(stageDir);
      const replacement = beginReplacement(adapterStageJournalPath(stageDir), [stageDir]);
      write(join(replacement.entries[0].candidate, "partial.txt"), "interrupted npm ci\n");
      replacement.commitSteps(() => {})[0].run();
      expect(existsSync(stageDir)).toBe(false);

      const calls: string[] = [];
      stageAdapterDeps({ cacheDir, stageDir, ...tools(calls) });
      expect(calls, name).toEqual([`verify ${name}`]);
      expect(snapshot(stageDir), name).toEqual(before);
      expect(readdirSync(cacheDir), name).toEqual([name]);
    }
  });
});

describe("packaged Pi Node 20 compatibility", () => {
  it("replaces the only Node 22 filesystem API with fast-glob", () => {
    const fixture = fakeStage(upstream);
    applyPiNode20Compatibility(fixture.stage);
    const patched = readFileSync(fixture.packageManager, "utf8");

    expect(patched).toContain('import fastGlob from "fast-glob";');
    expect(patched).toContain("fastGlob.sync(pattern, { cwd: root, onlyFiles: false })");
    expect(patched).not.toContain("globSync");
  });

  it("fails clearly when the pinned upstream source changes", () => {
    const fixture = fakeStage(upstream.replace("globSync(pattern", "changedGlob(pattern"));
    expect(() => applyPiNode20Compatibility(fixture.stage)).toThrow(/source changed/);
  });
});
