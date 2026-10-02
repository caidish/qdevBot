/**
 * PKG-* isolated-package smoke: the packaged adapter must run outside the
 * repo. Copies the installed adapter bundle (dist + staged production
 * node_modules) into a temp dir with NO repo node_modules reachable, then
 * spawns the real stdio child through DesktopChildBridge. A sabotaged copy
 * with a missing dependency must fail closed.
 */

import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { DesktopChildBridge } from "../../desktop/extension/src/child-bridge";
import { resolveAdapterElectron } from "../../desktop/shell/stage-adapter.mjs";
import { shellCacheDir } from "../../desktop/shell/integrity.mjs";

const REPO_ROOT = resolve(__dirname, "../..");
const STAGE = join(shellCacheDir(REPO_ROOT), "adapter-stage");
const SCHEMA = "1.0.0";
const ELECTRON = resolveAdapterElectron();
const PACKAGED_ADAPTER_HANDSHAKE_TIMEOUT_MS = 15_000;

function bridgeFor(cliPath: string, cwd: string) {
  return new DesktopChildBridge({
    command: ELECTRON,
    args: [cliPath, "--mode", "desktop"],
    cwd,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    expectedSchemaVersion: SCHEMA,
    handshakeTimeoutMs: PACKAGED_ADAPTER_HANDSHAKE_TIMEOUT_MS,
    killGraceMs: 300,
    onEvent: () => {},
    onDiagnostics: () => {},
  });
}

function prepareBundle(): string {
  // Stage production deps (cached after first run) and assemble the bundle
  // exactly like install-extension does.
  execFileSync("node", [join(REPO_ROOT, "desktop/shell/stage-adapter.mjs")], { stdio: "inherit" });
  const bundle = mkdtempSync(join(tmpdir(), "qdb-pkg-"));
  cpSync(join(REPO_ROOT, "dist"), join(bundle, "adapter"), { recursive: true });
  writeFileSync(join(bundle, "adapter", "package.json"), '{"private":true,"type":"module"}\n');
  cpSync(join(STAGE, "node_modules"), join(bundle, "adapter", "node_modules"), { recursive: true });
  return bundle;
}

describe("PKG: isolated packaged adapter", () => {
  it("PKG-1 launches the packaged adapter child with no repo node_modules and handshakes", async () => {
    const bundle = prepareBundle();
    const cli = join(bundle, "adapter", "cli.js");
    expect(existsSync(cli)).toBe(true);
    expect(existsSync(join(bundle, "adapter", "node_modules"))).toBe(true);

    const bridge = bridgeFor(cli, bundle);
    await bridge.start(); // real schema handshake
    const response = await bridge.request({
      schemaVersion: SCHEMA,
      requestId: "pkg-1",
      sessionId: null,
      method: "complete",
      payload: { text: "/mo", cursor: 3 },
    });
    expect(response.ok).toBe(true);
    await bridge.dispose();
    rmSync(bundle, { recursive: true, force: true });
  }, 300_000);

  it("PKG-2 fails closed when a production dependency is missing", async () => {
    const bundle = prepareBundle();
    const dependency = join(bundle, "adapter", "node_modules", "typebox");
    const resolveFromAdapter = () => createRequire(join(bundle, "adapter", "resolve-probe.cjs")).resolve("typebox");
    expect(resolveFromAdapter().startsWith(dependency), "the bundle must supply typebox itself").toBe(true);
    // Sabotage: remove the code of a real dependency the adapter imports. Its
    // package.json stays, because Node stops at a matching package directory;
    // with the whole directory gone, Node walks up the ancestors of the
    // temporary bundle and silently loads any node_modules/typebox it finds
    // there (a checkout's own node_modules when the temporary directory sits
    // inside it), which is not the packaged situation this test stands for.
    for (const entry of readdirSync(dependency)) {
      if (entry !== "package.json") rmSync(join(dependency, entry), { recursive: true, force: true });
    }
    expect(resolveFromAdapter, "the sabotage must leave typebox unresolvable from the bundle").toThrow(/Cannot find module/);

    const bridge = bridgeFor(join(bundle, "adapter", "cli.js"), bundle);
    try {
      await expect(bridge.start()).rejects.toThrow();
    } finally {
      // Also when the assertion fails: a child that did start must not outlive the test.
      await bridge.dispose();
      rmSync(bundle, { recursive: true, force: true });
    }
  }, 300_000);
});
