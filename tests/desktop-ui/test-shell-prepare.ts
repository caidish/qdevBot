import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, test } from "vitest";
import {
  PREPARED_COMPILED_OUTPUTS,
  type PreparedStamp,
  verifyPreparedCompiledOutputs,
} from "../desktop-codeoss/support/prepared-integrity.js";
import { fileURLToPath } from "node:url";
import { beginReplacement } from "../../desktop/shell/directory-transaction.mjs";
import { preparedCacheJournalPath, recoverPreparedCache } from "../../desktop/shell/prepare.mjs";

const steppedTest = test as typeof test & {
  step<T>(title: string, body: () => T | Promise<T>): Promise<T>;
};
steppedTest.step = async (_title, body) => await body();

const PREPARE = fileURLToPath(new URL("../../desktop/shell/prepare.mjs", import.meta.url));
const PIN = new URL("../../desktop/shell/UPSTREAM.json", import.meta.url);
const SERIES = new URL("../../desktop/shell/patches/series", import.meta.url);

const expectedSeries = [
  "0001-qdevbot-build-info.patch",
  "0002-qdevbot-extension-policy.patch",
  "0003-qdevbot-extension-mutation-lockdown.patch",
  "0004-qdevbot-vscode-type-resolution.patch",
  "0005-qdevbot-primary-workbench.patch",
  "0006-qdevbot-background-notifications.patch",
  "0007-qdevbot-extension-host-recovery.patch",
  "0008-qdevbot-webview-content-nonce.patch",
  "0009-qdevbot-main-supervisor-owner.patch",
  "0010-qdevbot-safety-readiness.patch",
  "0011-qdevbot-renderer-recovery.patch",
  "0012-qdevbot-reload-interface.patch",
  "0013-qdevbot-advanced-terminal-policy.patch",
  "0014-qdevbot-native-lifecycle.patch",
  "0015-qdevbot-terminal-persistence.patch",
  "0016-qdevbot-compact-safety-chrome.patch",
  "0017-qdevbot-zoom-aware-safety-chrome.patch",
  "0018-qdevbot-zoom-viewport-width.patch",
  "0019-qdevbot-ultracompact-safety-labels.patch",
  "0020-qdevbot-main-supervisor-windows-pipe-proxy.patch",
  "0021-qdevbot-native-navigation-state.patch",
  "0022-qdevbot-window-controls-overlay.patch",
  "0023-qdevbot-terminal-mode-safety-pointer.patch",
  "0024-qdevbot-inactive-safety-controls.patch",
  "0025-qdevbot-advanced-terminal-feedback.patch",
  "0026-qdevbot-macos-drag-and-safety-hints.patch",
];

const auditedAnchors = {
  "src/main.ts:pristine": "9e45fbaa19280f73025937f8a7a7ba2816842322d83b31c56bb98dbd98307ef0",
  "src/main.ts:after-0004": "6468f63146351beeef5b77d77f04fc80aa99c3dc540dc7e39b532407af4a1c10",
  "src/vs/code/electron-main/app.ts": "ffd3836513ccba4858380e45ab96cf9cc4b34756e5349b981eef1b990b03c166",
  "src/vs/code/electron-sandbox/workbench/workbench.ts": "d214378a2603814a4bc5374e103a85e48589e83ab936ee367fe2b667162c85f4",
  "src/vs/workbench/electron-sandbox/desktop.main.ts": "993c8116eedc9159d1e2af251b8372f6529efa65c4da15596b6968b0150bf1fe",
  "src/vs/workbench/electron-sandbox/window.ts": "b4dbc20694e8f6f81454298dd83ccb55a9a986d908a5d075a380e68e1a240ad3",
  "src/vs/workbench/browser/workbench.ts": "6a393f9f7b66145c8259b150c31b4968a0ff032fd95098f39e2677eb0b4a64cb",
  "src/vs/workbench/contrib/webview/browser/webview.ts": "7f5317613d3d594ce2e78cb4a7aa9aa287b77281232acd4192af58ccf92bdddb",
  "src/vs/workbench/contrib/webview/browser/webviewElement.ts": "1e65f73471e55b58887f1f47f0ae36dfd30ac7fd0d78bc0c5ac4f51da945f9d4",
  "src/vs/platform/dialogs/common/dialogs.ts": "ae977d55f73758c52e4cba2350c1d174972590f7597a72944c274fe3121a5617",
  "src/vs/workbench/services/dialogs/electron-sandbox/fileDialogService.ts": "1ee803c8c043eae860055f6af0326474b88cdbe4b2bc23d8daf534161cf9ff27",
  "src/vs/platform/url/common/url.ts": "b4a5fa113eceefe1c4049df70f0390776622178c17fac6dfd216f3b0308d0616",
};

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Every file under `root` as relative path -> sha256: "byte for byte" made checkable. */
function treeSnapshot(rootPath: string): Record<string, string> {
  const result: Record<string, string> = {};
  const walk = (current: string) => {
    for (const name of readdirSync(current).sort()) {
      const path = join(current, name);
      if (lstatSync(path).isDirectory()) walk(path);
      else result[relative(rootPath, path).split("\\").join("/")] = sha256(path);
    }
  };
  walk(rootPath);
  return result;
}

function seriesEntries(path = SERIES): string[] {
  return readFileSync(path, "utf8").split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
}

describe("WB-PIN/PATCH: immutable Code OSS preparation contract", () => {
  it("WB-PIN-01 pins the exact source, Electron runtime, and audited anchors", () => {
    const pin = JSON.parse(readFileSync(PIN, "utf8"));
    expect(pin).toMatchObject({
      repository: "https://github.com/microsoft/vscode",
      tag: "1.96.2",
      commit: "fabdb6a30b49f79a7aba0f2ad9df9b399473380f",
      tarballSha256: "46790eff5703631c19a56f28b0d67bb93fdd562b520c8863f862e1d80ffabfac",
      electron: "32.2.6",
      chromiumFamily: 128,
      auditedAnchors,
    });
  });

  it("WB-PIN-02 isolates extension vscode imports from enclosing workspace types", () => {
    const patch = readFileSync(
      new URL("../../desktop/shell/patches/0004-qdevbot-vscode-type-resolution.patch", import.meta.url),
      "utf8",
    );
    expect(patch).toContain("diff --git a/extensions/tsconfig.base.json b/extensions/tsconfig.base.json");
    expect(patch).toContain('\t\t"baseUrl": ".."');
    expect(patch).toContain('\t\t\t"vscode": [');
    expect(patch).toContain('\t\t\t\t"src/vscode-dts/vscode.d.ts"');
    expect(patch).toContain('\t\t"typeRoots": [');
    expect(patch).toContain('\t\t\t"../node_modules/@types"');
  });

  it("WB-PIN-03 keeps desktop scripts free of shebangs so tests can import them", () => {
    // Plain Node strips a shebang, but Vitest inlines these .mjs files on
    // Windows and the shebang no longer sits at byte 0, which Node then
    // rejects with "SyntaxError: Invalid or unexpected token" before a single
    // test runs. Every script is invoked as `node <path>` from package.json,
    // so the shebang bought nothing and cost the whole Windows suite.
    const roots = ["desktop/shell", "desktop/runtime", "desktop/release"]
      .map((directory) => fileURLToPath(new URL(`../../${directory}`, import.meta.url)))
      .filter((directory) => existsSync(directory));
    const offenders = roots.flatMap((directory) => readdirSync(directory)
      .filter((name) => name.endsWith(".mjs"))
      .filter((name) => readFileSync(join(directory, name), "utf8").startsWith("#!"))
      .map((name) => join(directory, name)));

    expect(offenders).toEqual([]);
  });

  it("WB-PIN-04 records native notification delivery failures instead of silently dropping them", () => {
    const patch = readFileSync(
      new URL("../../desktop/shell/patches/0006-qdevbot-background-notifications.patch", import.meta.url),
      "utf8",
    );
    expect(patch).toContain("notification.once('failed', (_event, error) => {");
    expect(patch).toContain("this.logService.error('QDevBot native notification delivery failed.', error);");
    expect(patch).not.toContain("notification.once('failed', () => this.qdevbotNativeNotifications.delete");
  });

  it("WB-PIN-05 gives timed-out Windows notifications an OS-routable protocol activation", () => {
    const patch = readFileSync(
      new URL("../../desktop/shell/patches/0006-qdevbot-background-notifications.patch", import.meta.url),
      "utf8",
    );
    expect(patch).toContain('qdevbotWindowsToastXml(specification)');
    expect(patch).toContain('activationType="protocol"');
    expect(patch).toContain('escapeToastXml(notification.deepLink)');
    expect(patch).not.toContain("if (!isWindows) this.qdevbotNativeNotifications.delete(specification.id);");
    expect(patch).toContain("sessionId && event.eventType === 'experiment.stopped'");
    expect(patch).not.toContain("event.eventType === 'experiment.stopped' || event.eventType === 'runtime.failed'");
    expect(patch).toContain("if (event.eventType === 'runtime.failed') activeAgentSessions.delete(sessionId);");
  });

});

let root: string;
let cacheDir: string;
let pinPath: string;
let tarballPath: string;
let fixtureSeriesPath: string;

function makeFixtureUpstream(): void {
  const tree = join(root, "upstream");
  mkdirSync(join(tree, "src"), { recursive: true });
  writeFileSync(join(tree, "product.json"), JSON.stringify({ nameShort: "Code - OSS", version: "1.96.2" }, null, 2));
  writeFileSync(join(tree, "package.json"), JSON.stringify({ name: "code-oss-dev", version: "1.96.2" }));
  writeFileSync(join(tree, "src", "hello.txt"), "upstream\n");
  tarballPath = join(root, "upstream.tar.gz");
  execFileSync("tar", ["-czf", tarballPath, "-C", root, "upstream"]);

  const patchDirectory = join(root, "fixture-patches");
  mkdirSync(patchDirectory);
  writeFileSync(join(patchDirectory, "0001-fixture.patch"), [
    "--- a/src/hello.txt",
    "+++ b/src/hello.txt",
    "@@ -1 +1 @@",
    "-upstream",
    "+intermediate",
    "",
  ].join("\n"));
  writeFileSync(join(patchDirectory, "0002-fixture.patch"), [
    "--- a/src/hello.txt",
    "+++ b/src/hello.txt",
    "@@ -1 +1 @@",
    "-intermediate",
    "+patched",
    "--- /dev/null",
    "+++ b/src/created-by-patch.txt",
    "@@ -0,0 +1 @@",
    "+created",
    "",
  ].join("\n"));
  fixtureSeriesPath = join(patchDirectory, "series");
  writeFileSync(fixtureSeriesPath, "0001-fixture.patch\n0002-fixture.patch\n");
}

function writePin(hash: string | null): void {
  pinPath = join(root, "pin.json");
  writeFileSync(pinPath, JSON.stringify({
    repository: "fixture/upstream",
    tag: "0.0.0-test",
    commit: "fixturecommit0001",
    tarballUrl: tarballPath,
    tarballSha256: hash,
  }));
}

function runPrepare(extraEnvironment: NodeJS.ProcessEnv = {}): { code: number; output: string } {
  try {
    const output = execFileSync("node", [PREPARE], {
      env: {
        ...process.env,
        QDEVBOT_SHELL_SOURCE: tarballPath,
        QDEVBOT_SHELL_PIN: pinPath,
        QDEVBOT_SHELL_CACHE: cacheDir,
        QDEVBOT_SHELL_SERIES: fixtureSeriesPath,
        ...extraEnvironment,
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: 0, output };
  } catch (error: any) {
    return { code: error.status ?? 1, output: `${error.stdout ?? ""}${error.stderr ?? ""}` };
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "qdb-shell-test-"));
  cacheDir = join(root, "cache");
  mkdirSync(cacheDir, { recursive: true });
  makeFixtureUpstream();
});

function resetFixture(): void {
  rmSync(cacheDir, { recursive: true, force: true });
  rmSync(join(root, "upstream"), { recursive: true, force: true });
  rmSync(join(root, "fixture-patches"), { recursive: true, force: true });
  mkdirSync(cacheDir, { recursive: true });
  makeFixtureUpstream();
}

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("tiny fixture covers preparation mechanics without impersonating real Code OSS evidence", () => {
  it("verifies, patches, overlays, hashes, and stamps", () => {
    writePin(sha256(tarballPath));
    const result = runPrepare();
    expect(result.code, result.output).toBe(0);
    const extractDir = join(cacheDir, "vscode-fixturecommit0001");
    expect(readFileSync(join(extractDir, "src", "hello.txt"), "utf8")).toBe("patched\n");
    expect(JSON.parse(readFileSync(join(extractDir, "product.json"), "utf8")).nameShort).toBe("QDevBot Desktop");
    const stamp = JSON.parse(readFileSync(join(cacheDir, "PREPARED.json"), "utf8"));
    expect(stamp.patches).toEqual(["0001-fixture.patch", "0002-fixture.patch"]);
    expect(stamp.productOverlayHash).toMatch(/^[a-f0-9]{64}$/);
    expect(stamp.preparedSourceSha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("fails closed on a tarball hash mismatch", () => {
    writePin(sha256(tarballPath));
    writeFileSync(tarballPath, `${readFileSync(tarballPath)}tampered`);
    const result = runPrepare();
    expect(result.code).not.toBe(0);
    expect(result.output).toContain("hash mismatch");
    expect(existsSync(join(cacheDir, "vscode-fixturecommit0001"))).toBe(false);
  });

  it("drops inherited product keys listed in $remove while still applying overrides", () => {
    writePin(sha256(tarballPath));
    const overlay = join(root, "product-overlay.json");
    writeFileSync(overlay, JSON.stringify({ nameShort: "QDevBot Desktop", $remove: ["version"] }));

    const result = runPrepare({ QDEVBOT_SHELL_PRODUCT_OVERLAY: overlay });

    expect(result.code, result.output).toBe(0);
    const product = JSON.parse(readFileSync(join(cacheDir, "vscode-fixturecommit0001", "product.json"), "utf8"));
    expect(product.nameShort).toBe("QDevBot Desktop");
    expect("version" in product).toBe(false);
    expect("$remove" in product).toBe(false);
  });

  it.each([
    ["a key the overlay also overrides", { nameShort: "QDevBot Desktop", $remove: ["nameShort"] }],
    ["a duplicated removal", { $remove: ["version", "version"] }],
    ["a non-string removal", { $remove: [7] }],
    ["a malformed key name", { $remove: ["win32.AppId"] }],
    ["a non-array removal list", { $remove: "version" }],
  ])("rejects $remove containing %s", (_label, overlayValue) => {
    writePin(sha256(tarballPath));
    const overlay = join(root, "product-overlay.json");
    writeFileSync(overlay, JSON.stringify(overlayValue));

    const result = runPrepare({ QDEVBOT_SHELL_PRODUCT_OVERLAY: overlay });

    expect(result.code).not.toBe(0);
    expect(result.output).toContain("$remove");
  });

  it("invalidates a stamp when a prepared byte changes", () => {
    writePin(sha256(tarballPath));
    expect(runPrepare().code).toBe(0);
    const prepared = join(cacheDir, "vscode-fixturecommit0001", "src", "hello.txt");
    writeFileSync(prepared, "tampered\n");
    const result = runPrepare();
    expect(result.code, result.output).toBe(0);
    expect(result.output).not.toContain("up to date");
    expect(readFileSync(prepared, "utf8")).toBe("patched\n");
  });

  // Expected to fail until ledger:P14 replaces the Windows-side destructive
  // cache rotation with the Desktop atomic replacement and build lock.
  it("preserves the previous usable cache when a replacement prepare fails", () => {
    writePin(sha256(tarballPath));
    expect(runPrepare().code).toBe(0);
    const prepared = join(cacheDir, "vscode-fixturecommit0001", "src", "hello.txt");
    const stampPath = join(cacheDir, "PREPARED.json");
    const beforeSource = readFileSync(prepared, "utf8");
    const beforeStamp = readFileSync(stampPath, "utf8");

    writeFileSync(join(root, "fixture-patches", "0002-fixture.patch"), "not a patch\n");
    const failed = runPrepare();

    expect(failed.code).not.toBe(0);
    expect(readFileSync(prepared, "utf8")).toBe(beforeSource);
    expect(readFileSync(stampPath, "utf8")).toBe(beforeStamp);
  });

  it("refuses a concurrent prepare without touching the usable cache", () => {
    writePin(sha256(tarballPath));
    expect(runPrepare().code).toBe(0);
    const prepared = join(cacheDir, "vscode-fixturecommit0001", "src", "hello.txt");
    const beforeSource = readFileSync(prepared, "utf8");
    writeFileSync(`${cacheDir}.build.lock`, JSON.stringify({
      schemaVersion: 1,
      pid: process.pid,
      nonce: "a".repeat(32),
      startedAt: new Date().toISOString(),
    }));

    const concurrent = runPrepare();

    expect(concurrent.code).not.toBe(0);
    expect(concurrent.output).toMatch(/already running/i);
    expect(readFileSync(prepared, "utf8")).toBe(beforeSource);
  });

  it("recovers a build lock left by a process that is no longer running", () => {
    writePin(sha256(tarballPath));
    writeFileSync(`${cacheDir}.build.lock`, JSON.stringify({
      schemaVersion: 1,
      pid: 2_147_483_647,
      nonce: "c".repeat(32),
      startedAt: new Date().toISOString(),
    }));

    const recovered = runPrepare();

    expect(recovered.code, recovered.output).toBe(0);
    expect(existsSync(`${cacheDir}.build.lock`)).toBe(false);
    expect(existsSync(join(cacheDir, "PREPARED.json"))).toBe(true);
  });

  it("restores the previous cache byte for byte after a crash mid-swap, even when an empty directory took its place", () => {
    writePin(sha256(tarballPath));
    expect(runPrepare().code).toBe(0);
    const before = treeSnapshot(cacheDir);
    // A replacement crashed right after moving the usable cache to its backup.
    const replacement = beginReplacement(preparedCacheJournalPath(cacheDir), [cacheDir]);
    mkdirSync(replacement.entries[0].candidate);
    writeFileSync(join(replacement.entries[0].candidate, "partial.txt"), "interrupted\n");
    replacement.commitSteps(() => {})[0].run();
    // Something recreated an empty directory at the cache path afterwards.
    mkdirSync(cacheDir);

    const recovered = runPrepare();

    expect(recovered.code, recovered.output).toBe(0);
    expect(recovered.output).toContain("up to date");
    expect(treeSnapshot(cacheDir)).toEqual(before);
    expect(readdirSync(root).filter((name) => name.startsWith(".cache.") || name.startsWith("cache."))).toEqual([]);
  });

  it("finishes a swap whose new cache was promoted before the crash, after validating it", () => {
    writePin(sha256(tarballPath));
    expect(runPrepare().code).toBe(0);
    const overlay = join(root, "product-overlay.json");
    writeFileSync(overlay, JSON.stringify({ nameShort: "QDevBot Next" }));
    const nextCache = join(root, "next-cache");
    expect(runPrepare({ QDEVBOT_SHELL_CACHE: nextCache, QDEVBOT_SHELL_PRODUCT_OVERLAY: overlay }).code).toBe(0);
    const next = treeSnapshot(nextCache);

    const replacement = beginReplacement(preparedCacheJournalPath(cacheDir), [cacheDir]);
    cpSync(nextCache, replacement.entries[0].candidate, { recursive: true });
    const steps = replacement.commitSteps(() => {});
    for (const step of steps.slice(0, steps.findIndex((step) => step.name === "journal promoted") + 1)) step.run();

    expect(recoverPreparedCache(cacheDir)).toBe("committed");
    expect(treeSnapshot(cacheDir)).toEqual(next);
    const resumed = runPrepare({ QDEVBOT_SHELL_PRODUCT_OVERLAY: overlay });
    expect(resumed.code, resumed.output).toBe(0);
    expect(resumed.output).toContain("up to date");
    expect(readdirSync(root).filter((name) => name.startsWith(".cache.") || name.startsWith("cache."))).toEqual([]);
  });

  it("refuses a replacement journal copied from another cache without touching either cache", () => {
    writePin(sha256(tarballPath));
    expect(runPrepare().code).toBe(0);
    const otherCache = join(root, "other-cache");
    expect(runPrepare({ QDEVBOT_SHELL_CACHE: otherCache }).code).toBe(0);
    const other = treeSnapshot(otherCache);
    // An interrupted replacement of this cache: the usable cache is parked in its backup.
    const replacement = beginReplacement(preparedCacheJournalPath(cacheDir), [cacheDir]);
    mkdirSync(replacement.entries[0].candidate);
    replacement.commitSteps(() => {})[0].run();
    const parked = treeSnapshot(replacement.entries[0].backup);
    // Its journal is copied next to the other cache.
    cpSync(preparedCacheJournalPath(cacheDir), preparedCacheJournalPath(otherCache));

    const refused = runPrepare({ QDEVBOT_SHELL_CACHE: otherCache });

    expect(refused.code).not.toBe(0);
    expect(refused.output).toMatch(/not the expected.*nothing was changed/);
    expect(existsSync(cacheDir), "the other cache's run must not restore this cache").toBe(false);
    expect(treeSnapshot(replacement.entries[0].backup)).toEqual(parked);
    expect(treeSnapshot(otherCache)).toEqual(other);
    expect(existsSync(preparedCacheJournalPath(otherCache))).toBe(true);

    // This cache's own next run restores it.
    rmSync(preparedCacheJournalPath(otherCache));
    const recovered = runPrepare();
    expect(recovered.code, recovered.output).toBe(0);
    expect(recovered.output).toContain("up to date");
  });

  it("rolls a promoted cache back when it no longer matches its stamp", () => {
    writePin(sha256(tarballPath));
    expect(runPrepare().code).toBe(0);
    const before = treeSnapshot(cacheDir);
    const replacement = beginReplacement(preparedCacheJournalPath(cacheDir), [cacheDir]);
    cpSync(cacheDir, replacement.entries[0].candidate, { recursive: true });
    writeFileSync(join(replacement.entries[0].candidate, "vscode-fixturecommit0001", "src", "hello.txt"), "torn write\n");
    const steps = replacement.commitSteps(() => {});
    for (const step of steps.slice(0, steps.findIndex((step) => step.name === "journal promoted") + 1)) step.run();

    expect(recoverPreparedCache(cacheDir)).toBe("rolled-back");
    expect(treeSnapshot(cacheDir)).toEqual(before);
  });

  test("WB-PATCH-01 uses exactly the ordered twenty-three-patch queue", async () => {
    await steppedTest.step("the release queue and every patch file are exact", () => {
      expect(seriesEntries()).toEqual(expectedSeries);
      for (const entry of expectedSeries) {
        expect(existsSync(new URL(`../../desktop/shell/patches/${entry}`, import.meta.url)), entry).toBe(true);
      }
    });
    await steppedTest.step("the stamp binds each patch preimage, postimage, and new file", () => {
      writePin(sha256(tarballPath));
      const prepared = runPrepare();
      expect(prepared.code, prepared.output).toBe(0);
      const stamp = JSON.parse(readFileSync(join(cacheDir, "PREPARED.json"), "utf8"));
      expect(stamp.patchHashes).toEqual({
        "0001-fixture.patch": sha256(join(root, "fixture-patches", "0001-fixture.patch")),
        "0002-fixture.patch": sha256(join(root, "fixture-patches", "0002-fixture.patch")),
      });
      expect(stamp.patchFileHashes).toEqual({
        "0001-fixture.patch": { "src/hello.txt": {
          kind: "modified",
          preimageSha256: sha256(join(root, "upstream", "src", "hello.txt")),
          postimageSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
        } },
        "0002-fixture.patch": {
          "src/created-by-patch.txt": { kind: "new", postimageSha256: expect.stringMatching(/^[a-f0-9]{64}$/) },
          "src/hello.txt": {
            kind: "modified",
            preimageSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
            postimageSha256: sha256(join(cacheDir, "vscode-fixturecommit0001", "src", "hello.txt")),
          },
        },
      });
      expect(stamp.productOverlayHash).toMatch(/^[a-f0-9]{64}$/);
      expect(stamp.preparedSourceSha256).toMatch(/^[a-f0-9]{64}$/);
    });
    await steppedTest.step("an offset hunk is rejected rather than fuzz-applied", () => {
      rmSync(cacheDir, { recursive: true, force: true });
      mkdirSync(cacheDir, { recursive: true });
      writeFileSync(join(root, "upstream", "src", "hello.txt"), "inserted-line\nupstream\n");
      rmSync(tarballPath, { force: true });
      execFileSync("tar", ["-czf", tarballPath, "-C", root, "upstream"]);
      writePin(sha256(tarballPath));
      const offset = runPrepare();
      expect(offset.code, offset.output).not.toBe(0);
      expect(offset.output).toMatch(/offset|FAILED|hunk/i);
    });
  });

  test("WB-PATCH-02 fails a tampered preimage and reordered dependent queue", async () => {
    await steppedTest.step("a malformed hunk count fails before patch application", () => {
      writePin(sha256(tarballPath));
      const patchPath = join(root, "fixture-patches", "0002-fixture.patch");
      writeFileSync(patchPath, readFileSync(patchPath, "utf8").replace("@@ -0,0 +1 @@", "@@ -0,0 +1,2 @@"));
      const malformed = runPrepare();
      expect(malformed.code).not.toBe(0);
      expect(malformed.output).toMatch(/hunk count mismatch/i);
      resetFixture();
    });
    await steppedTest.step("tampered preimage and reordered dependent queue fail closed", () => {
      writeFileSync(join(root, "upstream", "src", "hello.txt"), "changed-preimage\n");
      rmSync(tarballPath, { force: true });
      execFileSync("tar", ["-czf", tarballPath, "-C", root, "upstream"]);
      writePin(sha256(tarballPath));
      const preimage = runPrepare();
      expect(preimage.code).not.toBe(0);
      expect(preimage.output).toMatch(/FAILED|hunk|patch/i);
      resetFixture();
      writePin(sha256(tarballPath));
      writeFileSync(fixtureSeriesPath, "0002-fixture.patch\n0001-fixture.patch\n");
      const reordered = runPrepare();
      expect(reordered.code).not.toBe(0);
      expect(reordered.output).toMatch(/FAILED|hunk|patch/i);
    });
    await steppedTest.step("extra prepared files and changed patch bytes invalidate evidence", () => {
      resetFixture();
      writePin(sha256(tarballPath));
      expect(runPrepare().code).toBe(0);
      const prepared = join(cacheDir, "vscode-fixturecommit0001");
      writeFileSync(join(prepared, "src", "unexpected.txt"), "extra\n");
      const extra = runPrepare();
      expect(extra.code, extra.output).toBe(0);
      expect(extra.output).not.toContain("up to date");
      expect(existsSync(join(prepared, "src", "unexpected.txt"))).toBe(false);
      writeFileSync(join(root, "fixture-patches", "0002-fixture.patch"), "not a patch\n");
      expect(runPrepare().code).not.toBe(0);
    });
    await steppedTest.step("a changed product overlay rotates its bound stamp", () => {
      resetFixture();
      const overlay = join(root, "product-overlay.json");
      writeFileSync(overlay, JSON.stringify({ nameShort: "QDevBot A" }));
      writePin(sha256(tarballPath));
      expect(runPrepare({ QDEVBOT_SHELL_PRODUCT_OVERLAY: overlay }).code).toBe(0);
      const before = JSON.parse(readFileSync(join(cacheDir, "PREPARED.json"), "utf8"));
      writeFileSync(overlay, JSON.stringify({ nameShort: "QDevBot B" }));
      const changed = runPrepare({ QDEVBOT_SHELL_PRODUCT_OVERLAY: overlay });
      expect(changed.code, changed.output).toBe(0);
      expect(changed.output).not.toContain("up to date");
      const after = JSON.parse(readFileSync(join(cacheDir, "PREPARED.json"), "utf8"));
      expect(after.productOverlayHash).not.toBe(before.productOverlayHash);
      expect(after.stampId).not.toBe(before.stampId);
      expect(JSON.parse(readFileSync(join(cacheDir, "vscode-fixturecommit0001", "product.json"), "utf8")).nameShort).toBe("QDevBot B");
    });
  });

  it("rejects missing or tampered per-patch preimage, postimage, and new-file hashes", () => {
    writePin(sha256(tarballPath));
    expect(runPrepare().code).toBe(0);
    const stampPath = join(cacheDir, "PREPARED.json");
    const baseline = JSON.parse(readFileSync(stampPath, "utf8"));
    expect(baseline.patchFileHashes, "the executable prepare implementation must emit per-patch file evidence").toBeDefined();
    const mutations: Array<(stamp: any) => void> = [
      (stamp) => { delete stamp.patchFileHashes["0001-fixture.patch"]["src/hello.txt"].preimageSha256; },
      (stamp) => { stamp.patchFileHashes["0002-fixture.patch"]["src/hello.txt"].postimageSha256 = "0".repeat(64); },
      (stamp) => { delete stamp.patchFileHashes["0002-fixture.patch"]["src/created-by-patch.txt"].postimageSha256; },
    ];
    for (const mutate of mutations) {
      const changed = structuredClone(baseline);
      mutate(changed);
      writeFileSync(stampPath, JSON.stringify(changed));
      const result = runPrepare();
      expect(result.code, result.output).toBe(0);
      expect(result.output).not.toContain("up to date");
      expect(JSON.parse(readFileSync(stampPath, "utf8"))).toEqual(baseline);
    }
  });

  it("cryptographically rejects missing, tampered, extra, or source-unbound compiled outputs", () => {
    const compiledTree = join(root, "compiled");
    const outputHashes: Record<string, string> = {};
    for (const path of PREPARED_COMPILED_OUTPUTS) {
      const absolute = join(compiledTree, path);
      mkdirSync(dirname(absolute), { recursive: true });
      writeFileSync(absolute, `compiled:${path}\n`);
      outputHashes[path] = sha256(absolute);
    }
    const preparedSourceSha256 = "a".repeat(64);
    const compiledOutputsSha256 = createHash("sha256")
      .update([...PREPARED_COMPILED_OUTPUTS].sort().map((path) => `${path}:${outputHashes[path]}`).join("\n"))
      .digest("hex");
    const baseline = {
      preparedSourceSha256,
      compiledFromPreparedSourceSha256: preparedSourceSha256,
      compiledOutputHashes: outputHashes,
      compiledOutputsSha256,
    } as unknown as PreparedStamp;
    expect(() => verifyPreparedCompiledOutputs(compiledTree, baseline)).not.toThrow();

    const cases: PreparedStamp[] = [
      { ...baseline, compiledFromPreparedSourceSha256: "b".repeat(64) },
      { ...baseline, compiledOutputHashes: { ...outputHashes, [PREPARED_COMPILED_OUTPUTS[0]]: "0".repeat(64) } },
      { ...baseline, compiledOutputHashes: Object.fromEntries(Object.entries(outputHashes).slice(1)) },
      { ...baseline, compiledOutputHashes: { ...outputHashes, "out/unlisted.js": "0".repeat(64) } },
      { ...baseline, compiledOutputsSha256: "0".repeat(64) },
    ];
    for (const stamp of cases) expect(() => verifyPreparedCompiledOutputs(compiledTree, stamp)).toThrow();
    writeFileSync(join(compiledTree, PREPARED_COMPILED_OUTPUTS[0]), "tampered output\n");
    expect(() => verifyPreparedCompiledOutputs(compiledTree, baseline)).toThrow(/compiled output hash/i);
  });

  it("keeps the upstream cache outside version control", () => {
    // Ask git rather than matching the ignore file's text. The pattern covering
    // this path has already been broadened once — from the three cache
    // subdirectories to `.cache/`, because the release harness writes reports
    // and logs beside them — and a literal match tests the spelling instead of
    // the property. `check-ignore -q` exits 0 when the path is ignored and does
    // not require it to exist.
    const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
    const ignored = spawnSync("git", ["check-ignore", "-q", ".cache/qdevbot-desktop-shell/"], { cwd: repositoryRoot });
    expect(ignored.status, "the pinned upstream cache must be ignored by git").toBe(0);
  });
});
