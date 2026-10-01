import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeInstallSourceInputs,
  install,
  verifyInstalledExtension,
} from "../../desktop/shell/install-extension.mjs";
import {
  enforceBuiltInAllowlist,
  findForbiddenExtensionArgument,
  loadExtensionPolicy,
} from "../../desktop/shell/extension-policy.mjs";
import { pruneAdapterNativeDependencies, useLockedLocalRipgrepBinary } from "../../desktop/shell/stage-adapter.mjs";
import { fileURLToPath } from "node:url";
import { expectSymlinkPlantingRefused, symlinksAllowed } from "../desktop/posix-support.js";

const POLICY = fileURLToPath(new URL("../../desktop/shell/extensions.allowlist.json", import.meta.url));
const WINDOWS_SANDBOX_HOST_DIR = fileURLToPath(new URL("../../dist/desktop/", import.meta.url));
let temporaryRoots: string[] = [];

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fileHash(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "qdb-extension-install-"));
  temporaryRoots.push(root);
  const cacheDir = join(root, "cache");
  const tree = join(cacheDir, "vscode-fixturecommit");
  const extensionSrc = join(root, "extension");
  const webviewDist = join(root, "webview-dist");
  const adapterDist = join(root, "adapter-dist");
  const workspaceTemplate = join(root, "workspace");
  const adapterNodeModulesPath = join(root, "adapter-node-modules");
  mkdirSync(join(tree, "extensions"), { recursive: true });
  mkdirSync(join(extensionSrc, "dist"), { recursive: true });
  mkdirSync(join(extensionSrc, "resources"), { recursive: true });
  mkdirSync(join(webviewDist, "assets"), { recursive: true });
  mkdirSync(adapterDist, { recursive: true });
  mkdirSync(workspaceTemplate, { recursive: true });
  mkdirSync(join(adapterNodeModulesPath, "dependency"), { recursive: true });
  writeFileSync(join(cacheDir, "PREPARED.json"), JSON.stringify({ commit: "fixturecommit" }));
  writeFileSync(join(extensionSrc, "package.json"), JSON.stringify({ name: "qdevbot-desktop" }));
  writeFileSync(join(extensionSrc, "dist", "extension.js"), "export const build = 1;\n");
  writeFileSync(join(extensionSrc, "resources", "icon.svg"), "<svg/>\n");
  writeFileSync(join(webviewDist, "index.html"), "<main>QDevBot</main>\n");
  writeFileSync(join(webviewDist, "assets", "index.js"), "export {};\n");
  writeFileSync(join(adapterDist, "cli.js"), "console.log('adapter');\n");
  if (process.platform === "win32") {
    const desktopDist = join(adapterDist, "desktop");
    mkdirSync(desktopDist, { recursive: true });
    for (const file of [
      "qdevbot-windows-sandbox-host.exe",
      "qdevbot-windows-sandbox-host.exe.attestation.json",
    ]) {
      copyFileSync(join(WINDOWS_SANDBOX_HOST_DIR, file), join(desktopDist, file));
    }
  }
  writeFileSync(join(workspaceTemplate, "AGENTS.md"), "# Packaged workspace\n");
  writeFileSync(join(adapterNodeModulesPath, "dependency", "index.js"), "module.exports = 1;\n");
  mkdirSync(join(adapterNodeModulesPath, "mixed-order", "build"), { recursive: true });
  writeFileSync(join(adapterNodeModulesPath, "mixed-order", "LICENSE"), "fixture license\n");
  writeFileSync(join(adapterNodeModulesPath, "mixed-order", "build", "index.js"), "module.exports = 3;\n");
  mkdirSync(join(adapterNodeModulesPath, "nested", "node_modules", "tool"), { recursive: true });
  mkdirSync(join(adapterNodeModulesPath, "nested", "node_modules", ".bin"), { recursive: true });
  writeFileSync(join(adapterNodeModulesPath, "nested", "node_modules", "tool", "index.js"), "module.exports = 2;\n");
  // A real node_modules keeps its `.bin` entries as links, so that is what the
  // tree should carry wherever the host allows one. Where it does not, a
  // regular file stands in: what the install owes `.bin` is to leave it out
  // entirely, which does not depend on which of the two it finds there.
  const binDirectory = join(adapterNodeModulesPath, "nested", "node_modules", ".bin");
  if (symlinksAllowed(binDirectory)) symlinkSync("../tool/index.js", join(binDirectory, "tool"));
  else writeFileSync(join(binDirectory, "tool"), "module.exports = 2;\n");
  const options = { cacheDir, extensionSrc, webviewDist, adapterDist, workspaceTemplate, adapterNodeModulesPath };
  return { root, tree, extensionSrc, workspaceTemplate, options };
}

describe("SHELL: atomic built-in extension staging", () => {
  it("stages the platform-correct locked ripgrep binary", () => {
    const root = mkdtempSync(join(tmpdir(), "qdb-adapter-ripgrep-") );
    temporaryRoots.push(root);
    const sourceRoot = join(root, "source", "node_modules", "@vscode", "ripgrep");
    const targetRoot = join(root, "stage", "node_modules", "@vscode", "ripgrep");
    mkdirSync(join(sourceRoot, "bin"), { recursive: true });
    mkdirSync(join(targetRoot, "bin"), { recursive: true });
    writeFileSync(join(sourceRoot, "package.json"), JSON.stringify({ version: "1.17.1" }));
    writeFileSync(join(targetRoot, "package.json"), JSON.stringify({ version: "1.17.1" }));
    writeFileSync(join(sourceRoot, "bin", "rg.exe"), "windows ripgrep\n");

    useLockedLocalRipgrepBinary(join(root, "stage"), { platform: "win32", repoRoot: join(root, "source") });

    expect(readFileSync(join(targetRoot, "bin", "rg.exe"), "utf8")).toBe("windows ripgrep\n");
    expect(existsSync(join(targetRoot, "bin", "rg"))).toBe(false);
  });

  it("prunes foreign koffi native variants from packaged adapter dependencies", () => {
    const root = mkdtempSync(join(tmpdir(), "qdb-adapter-native-prune-"));
    temporaryRoots.push(root);
    for (const variant of ["darwin_arm64", "linux_x64", "win32_arm64", "win32_x64"]) {
      mkdirSync(join(root, "node_modules", "koffi", "build", "koffi", variant), { recursive: true });
      writeFileSync(join(root, "node_modules", "koffi", "build", "koffi", variant, "koffi.node"), variant);
    }

    expect(pruneAdapterNativeDependencies(root, { platform: "win32", arch: "x64" })).toEqual([
      "koffi/build/koffi/darwin_arm64",
      "koffi/build/koffi/linux_x64",
      "koffi/build/koffi/win32_arm64",
    ]);
    expect(existsSync(join(root, "node_modules", "koffi", "build", "koffi", "win32_x64", "koffi.node"))).toBe(true);
    expect(existsSync(join(root, "node_modules", "koffi", "build", "koffi", "darwin_arm64"))).toBe(false);
  });

  it("records source hashes, detects stale bytes, and replaces them atomically", () => {
    const item = fixture();
    const first = install(item.options);
    expect(first.manifest.schemaVersion).toBe(1);
    expect(first.manifest).not.toHaveProperty("installedAt");
    expect(first.manifest).not.toHaveProperty("tree");
    expect(verifyInstalledExtension(first.target, computeInstallSourceInputs(item.options))).toEqual(first.manifest);
    expect(existsSync(join(first.target, "adapter", "node_modules", "nested", "node_modules", ".bin"))).toBe(false);
    expect(fileHash(join(first.target, "workspace", "AGENTS.md"))).toBe(fileHash(join(item.workspaceTemplate, "AGENTS.md")));

    const staleStaging = join(item.tree, "extensions", ".qdevbot-desktop.staging-00000000-0000-4000-8000-000000000000");
    mkdirSync(staleStaging, { recursive: true });
    writeFileSync(join(staleStaging, "partial.txt"), "interrupted install\n");
    const messages: string[] = [];
    const originalLog = console.log;
    try {
      console.log = (message?: unknown) => { messages.push(String(message)); };
      const reused = install(item.options);
      expect(reused.manifest).toEqual(first.manifest);
    } finally {
      console.log = originalLog;
    }
    expect(messages.some((message) => message.includes("[install-extension] reused"))).toBe(true);
    expect(existsSync(staleStaging)).toBe(false);

    writeFileSync(join(item.extensionSrc, "dist", "extension.js"), "export const build = 2;\n");
    writeFileSync(join(item.workspaceTemplate, "AGENTS.md"), "# Updated packaged workspace\n");
    expect(() => verifyInstalledExtension(first.target, computeInstallSourceInputs(item.options))).toThrow(/stale/i);

    const second = install(item.options);
    expect(fileHash(join(second.target, "dist", "extension.js"))).toBe(
      fileHash(join(item.extensionSrc, "dist", "extension.js")),
    );
    expect(verifyInstalledExtension(second.target, computeInstallSourceInputs(item.options))).toEqual(second.manifest);
  });

  it("preserves the last valid install when a new source contains a forbidden symlink", () => {
    const item = fixture();
    const first = install(item.options);
    const installedPath = join(first.target, "dist", "extension.js");
    const before = fileHash(installedPath);
    const outside = join(item.root, "outside.js");
    writeFileSync(outside, "secret\n");
    const escape = join(item.extensionSrc, "dist", "escape.js");
    if (!symlinksAllowed(join(item.extensionSrc, "dist"))) {
      expectSymlinkPlantingRefused(outside, escape);
      return;
    }
    symlinkSync(outside, escape);
    expect(readlinkSync(escape)).toBe(outside);

    expect(() => install(item.options)).toThrow(/symbolic link/i);
    expect(existsSync(installedPath)).toBe(true);
    expect(fileHash(installedPath)).toBe(before);
    expect(existsSync(join(first.target, "dist", "escape.js"))).toBe(false);
  });
});

describe("SHELL: built-in extension policy", () => {
  it("has an explicit minimal allowlist and rejects every extension injection/mutation flag", () => {
    const policy = loadExtensionPolicy(POLICY);
    expect(policy.extensions.map((item) => item.directory)).toEqual([
      "qdevbot-desktop",
      "theme-defaults",
      "theme-seti",
    ]);
    for (const flag of policy.forbiddenCliFlags) {
      expect(findForbiddenExtensionArgument(["Electron", flag, "payload"], policy)).toBe(flag);
      expect(findForbiddenExtensionArgument(["Electron", `${flag}=payload`], policy)).toBe(`${flag}=payload`);
    }
    expect(findForbiddenExtensionArgument(["Electron", "--skip-welcome"], policy)).toBeNull();
  });

  it("removes non-allowlisted built-ins and fails if an allowlisted extension is absent", () => {
    const root = mkdtempSync(join(tmpdir(), "qdb-extension-policy-"));
    temporaryRoots.push(root);
    for (const directory of ["qdevbot-desktop", "theme-defaults", "theme-seti", "github-authentication"]) {
      mkdirSync(join(root, directory), { recursive: true });
      const identities: Record<string, { publisher: string; name: string }> = {
        "qdevbot-desktop": { publisher: "qdevbot", name: "qdevbot-desktop" },
        "theme-defaults": { publisher: "vscode", name: "theme-defaults" },
        "theme-seti": { publisher: "vscode", name: "vscode-theme-seti" },
        "github-authentication": { publisher: "vscode", name: "github-authentication" },
      };
      writeFileSync(join(root, directory, "package.json"), JSON.stringify(identities[directory]));
    }
    const policy = loadExtensionPolicy(POLICY);
    expect(enforceBuiltInAllowlist(root, policy).removed).toEqual(["github-authentication"]);
    expect(existsSync(join(root, "github-authentication"))).toBe(false);

    writeFileSync(
      join(root, "theme-seti", "package.json"),
      JSON.stringify({ publisher: "untrusted", name: "vscode-theme-seti" }),
    );
    expect(() => enforceBuiltInAllowlist(root, policy)).toThrow(/identity mismatch.*theme-seti/i);
    writeFileSync(
      join(root, "theme-seti", "package.json"),
      JSON.stringify({ publisher: "vscode", name: "vscode-theme-seti" }),
    );

    rmSync(join(root, "qdevbot-desktop"), { recursive: true, force: true });
    expect(() => enforceBuiltInAllowlist(root, policy)).toThrow(/required built-in.*qdevbot-desktop/i);
  });
});
