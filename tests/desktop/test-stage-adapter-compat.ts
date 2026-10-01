import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyPiNode20Compatibility, stageAdapterDeps } from "../../desktop/shell/stage-adapter.mjs";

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

describe("packaged Pi Node 20 compatibility", () => {
  it.skipIf(process.platform !== "win32" || process.env.QDEVBOT_STAGE_ADAPTER_SMOKE !== "1")(
    "integrates the platform-correct ripgrep binary through the real staging entry point",
    () => {
      const stage = stageAdapterDeps({ force: true });
      expect(existsSync(join(stage, "node_modules", "@vscode", "ripgrep", "bin", "rg.exe"))).toBe(true);
    },
  );
  it("recomputes the cached dependency tree hash before accepting a marker", () => {
    const source = readFileSync(new URL("../../desktop/shell/stage-adapter.mjs", import.meta.url), "utf8");
    const installer = readFileSync(new URL("../../desktop/shell/install-extension.mjs", import.meta.url), "utf8");
    expect(source).toContain("previous.adapterDependenciesSha256 === adapterDependenciesSha256(stageDir)");
    expect(installer).toContain("marker.adapterDependenciesSha256 === adapterDependenciesSha256(nodeModules, packageLockSha256)");
  });

  it("serializes staging and recovers an interrupted backup promotion", () => {
    const source = readFileSync(new URL("../../desktop/shell/stage-adapter.mjs", import.meta.url), "utf8");
    expect(source).toContain('acquireDesktopBuildLock(stageDir, "stage-adapter")');
    expect(source).toContain("recoverStageArtifacts(stageDir)");
    expect(source).toContain("renameSync(join(parent, backups[backups.length - 1]), stageDir)");
  });

  const upstream = [
    'import { chmodSync, existsSync, globSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, } from "node:fs";',
    "function expandPackageGlob(pattern, root) {",
    "    return globSync(pattern, { cwd: root })",
    "        .map((match) => match);",
    "}",
  ].join("\n");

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
