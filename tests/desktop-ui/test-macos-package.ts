import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { packageMacOS } from "../../desktop/shell/package-macos.mjs";
import { preparedSourceSha256 } from "../../desktop/shell/integrity.mjs";

let temporaryRoots: string[] = [];
afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function write(path: string, value: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, value);
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "qdb-macos-package-"));
  temporaryRoots.push(root);
  const repoRoot = join(root, "repo");
  const cacheDir = join(root, "cache");
  const commit = "a".repeat(40);
  const tree = join(cacheDir, `vscode-${commit}`);
  const pinPath = join(repoRoot, "desktop", "shell", "UPSTREAM.json");
  const policyPath = new URL("../../desktop/shell/extensions.allowlist.json", import.meta.url).pathname;
  const overlayPath = join(repoRoot, "desktop", "shell", "product.qdevbot.json");
  const seriesPath = join(repoRoot, "desktop", "shell", "patches", "series");
  const patchPath = join(repoRoot, "desktop", "shell", "patches", "0002-extension-policy.patch");
  const overlay = JSON.stringify({ applicationName: "qdevbot-desktop" });
  const patch = "policy patch\n";
  write(pinPath, JSON.stringify({ commit, tarballUrl: "fixture", tarballSha256: "b".repeat(64) }));
  write(overlayPath, overlay);
  write(seriesPath, "0002-extension-policy.patch\n");
  write(patchPath, patch);
  write(join(tree, "product.json"), JSON.stringify({ applicationName: "qdevbot-desktop", nameLong: "QDevBot Desktop" }));
  write(
    join(tree, "src", "main.ts"),
    [
      "// qdevbot-extension-policy: user extensions disabled",
      ...[
        "--extensions-dir",
        "--extensions-download-dir",
        "--builtin-extensions-dir",
        "--extensionDevelopmentPath",
        "--extensionTestsPath",
        "--install-extension",
        "--install-builtin-extension",
        "--uninstall-extension",
        "--update-extensions",
        "--disable-extension",
      ].map((flag) => `'${flag}'`),
      "args['disable-extensions'] = true;",
    ].join("\n"),
  );
  write(
    join(tree, "src/vs/platform/extensionManagement/common/abstractExtensionManagementService.ts"),
    "qdevbot-extension-mutation-policy: install/uninstall disabled\n",
  );
  write(
    join(tree, "src/vs/platform/extensionManagement/node/extensionManagementService.ts"),
    "qdevbot-extension-mutation-policy: install/uninstall disabled\n",
  );
  write(join(tree, "node_modules", ".bin", "gulp"), "#!/bin/sh\n");
  write(join(cacheDir, "PREPARED.json"), JSON.stringify({
    commit,
    tarballSha256: "b".repeat(64),
    productOverlayHash: sha256(overlay),
    patches: ["0002-extension-policy.patch"],
    patchesHash: sha256(`0002-extension-policy.patch:${sha256(patch)}`),
    preparedSourceSha256: preparedSourceSha256(tree),
  }));

  const extensionSrc = join(repoRoot, "desktop", "extension");
  const webviewDist = join(repoRoot, "desktop", "webview", "dist");
  const adapterDist = join(repoRoot, "dist");
  const adapterNodeModulesPath = join(root, "adapter-node-modules");
  write(join(extensionSrc, "package.json"), JSON.stringify({ publisher: "qdevbot", name: "qdevbot-desktop" }));
  write(join(extensionSrc, "dist", "extension.js"), "export {};\n");
  write(join(extensionSrc, "resources", "icon.svg"), "<svg/>\n");
  write(join(webviewDist, "index.html"), "<main/>\n");
  write(join(webviewDist, "assets", "index.js"), "export {};\n");
  write(join(adapterDist, "cli.js"), "console.log('adapter');\n");
  write(join(adapterNodeModulesPath, "dependency", "index.js"), "module.exports = {};\n");
  write(join(adapterNodeModulesPath, "dependency", "index.js.map"), "{}\n");
  mkdirSync(join(adapterNodeModulesPath, ".bin"), { recursive: true });
  symlinkSync("../dependency/index.js", join(adapterNodeModulesPath, ".bin", "dependency"));

  return {
    root,
    repoRoot,
    cacheDir,
    tree,
    commit,
    pinPath,
    policyPath,
    overlayPath,
    seriesPath,
    installOptions: { cacheDir, extensionSrc, webviewDist, adapterDist, adapterNodeModulesPath },
  };
}

describe("SHELL: controlled macOS package pipeline", () => {
  it("injects the exact Code-OSS commit, enforces staged freshness/allowlist, and emits honest phase-one evidence", () => {
    const item = fixture();
    // Code-OSS postinstall installs dependencies in extension and test
    // subprojects. They are lockfile outputs, not prepared-source drift.
    write(join(item.tree, "extensions", "theme-defaults", "node_modules", "nested-dependency", "index.js"), "module.exports = {};\n");
    let observedEnvironment: NodeJS.ProcessEnv | undefined;
    const result = packageMacOS({
      ...item,
      platform: "darwin",
      hostArch: "arm64",
      runBuild: ({ environment, outputDirectory, tree }) => {
        observedEnvironment = environment;
        const app = join(outputDirectory, "QDevBot Desktop.app");
        const appRoot = join(app, "Contents", "Resources", "app");
        mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
        writeFileSync(join(app, "Contents", "MacOS", "Electron"), "binary");
        write(join(appRoot, "product.json"), JSON.stringify({
          applicationName: "qdevbot-desktop",
          commit: environment.BUILD_SOURCEVERSION,
        }));
        write(
          join(appRoot, "out", "main.js"),
          "// qdevbot-extension-policy: user extensions disabled\n'qdevbot-extension-mutation-policy: install/uninstall disabled';\n",
        );
        cpSync(join(tree, "extensions"), join(appRoot, "extensions"), { recursive: true });
        for (const extra of ["theme-defaults", "theme-seti", "github-authentication"]) {
          const identity = extra === "theme-seti"
            ? { publisher: "vscode", name: "vscode-theme-seti" }
            : { publisher: "vscode", name: extra };
          write(join(appRoot, "extensions", extra, "package.json"), JSON.stringify(identity));
        }
      },
    });

    expect(observedEnvironment?.BUILD_SOURCEVERSION).toBe(item.commit);
    expect(result.manifest.codeOssCommit).toBe(item.commit);
    expect(result.manifest.universal).toBe(false);
    expect(result.manifest.managedRuntimeBundled).toBe(false);
    expect(result.manifest.cleanMachineAttested).toBe(false);
    expect(result.manifest.builtInExtensions).toEqual(["qdevbot-desktop", "theme-defaults", "theme-seti"]);
    expect(JSON.stringify(result.manifest)).not.toContain(item.root);
    expect(result.manifest).not.toHaveProperty("builtAt");
    expect(() => readFileSync(join(result.appPath, "Contents/Resources/app/extensions/github-authentication/package.json"))).toThrow();
  });

  it("fails closed before build on pin drift, stale prepared inputs, or a missing upstream gulp", () => {
    const pinDrift = fixture();
    writeFileSync(pinDrift.pinPath, JSON.stringify({ commit: "c".repeat(40), tarballUrl: "fixture", tarballSha256: "b".repeat(64) }));
    expect(() => packageMacOS({ ...pinDrift, platform: "darwin", hostArch: "arm64", runBuild: () => {} })).toThrow(/pin drift/i);

    const stale = fixture();
    writeFileSync(stale.overlayPath, JSON.stringify({ applicationName: "changed" }));
    expect(() => packageMacOS({ ...stale, platform: "darwin", hostArch: "arm64", runBuild: () => {} })).toThrow(/overlay.*stale/i);

    const modified = fixture();
    writeFileSync(join(modified.tree, "src", "unexpected.ts"), "drift\n");
    expect(() => packageMacOS({ ...modified, platform: "darwin", hostArch: "arm64", runBuild: () => {} })).toThrow(/source tree.*stale|modified/i);

    const missing = fixture();
    rmSync(join(missing.tree, "node_modules", ".bin", "gulp"), { force: true });
    expect(() => packageMacOS({ ...missing, platform: "darwin", hostArch: "arm64", runBuild: () => {} })).toThrow(/upstream.*gulp/i);
  });
});
