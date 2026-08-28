/** Build and smoke-load the native modules used by the pinned Code OSS host. */

import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256File, sha256Text, shellCacheDir } from "./integrity.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");

const NATIVE_PACKAGES = [
  "@vscode/spdlog",
  "@vscode/sqlite3",
  "native-keymap",
  "native-watchdog",
  "node-pty",
];

const NATIVE_ARTIFACTS = [
  "node_modules/@vscode/spdlog/build/Release/spdlog.node",
  "node_modules/@vscode/sqlite3/build/Release/vscode-sqlite3.node",
  "node_modules/native-keymap/build/Release/keymapping.node",
  "node_modules/native-watchdog/build/Release/watchdog.node",
  "node_modules/node-pty/build/Release/pty.node",
];

function nativeArtifacts(platform) {
  return [
    ...NATIVE_ARTIFACTS,
    ...(platform === "win32"
      ? [
          "node_modules/node-pty/build/Release/conpty.node",
          "node_modules/node-pty/build/Release/conpty_console_list.node",
          "node_modules/node-pty/build/Release/winpty-agent.exe",
          "node_modules/node-pty/build/Release/winpty.dll",
        ]
      : ["node_modules/node-pty/build/Release/spawn-helper"]),
    `node_modules/@vscode/ripgrep/bin/rg${platform === "win32" ? ".exe" : ""}`,
  ];
}

function preparedTree(cacheDir) {
  const stampPath = join(cacheDir, "PREPARED.json");
  if (!existsSync(stampPath)) throw new Error("No prepared Code OSS stamp. Run desktop:prepare first.");
  const stamp = JSON.parse(readFileSync(stampPath, "utf8"));
  return join(cacheDir, `vscode-${stamp.commit}`);
}

function electronExecutable(tree, platform) {
  if (platform === "win32") return join(tree, "node_modules", "electron", "dist", "electron.exe");
  return join(tree, "node_modules", "electron", "dist", "Electron.app", "Contents", "MacOS", "Electron");
}

function assertArtifact(path, executable = false) {
  if (!existsSync(path) || !lstatSync(path).isFile() || lstatSync(path).isSymbolicLink()) {
    throw new Error(`Code OSS native artifact is missing or unsafe: ${path}`);
  }
  if (executable && (lstatSync(path).mode & 0o111) === 0) {
    throw new Error(`Code OSS native executable is not executable: ${path}`);
  }
}

export function verifyNativeRuntime(options = {}) {
  const tree = resolve(options.tree);
  const platform = options.platform ?? process.platform;
  const artifacts = nativeArtifacts(platform);
  const electron = resolve(options.electronExecutable ?? electronExecutable(tree, platform));
  assertArtifact(electron, platform !== "win32");
  for (const relativePath of artifacts) {
    assertArtifact(join(tree, relativePath), relativePath.endsWith("/spawn-helper") || relativePath.endsWith("/rg"));
  }
  execFileSync(electron, ["-e", `for (const name of ${JSON.stringify(NATIVE_PACKAGES)}) require(name);`], {
    cwd: tree,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    stdio: "pipe",
    timeout: 30_000,
  });
  execFileSync(join(tree, "node_modules", "@vscode", "ripgrep", "bin", platform === "win32" ? "rg.exe" : "rg"), ["--version"], {
    cwd: tree,
    stdio: "pipe",
    timeout: 10_000,
  });
  const hashes = Object.fromEntries(artifacts.map((path) => [path, sha256File(join(tree, path))]));
  return {
    tree,
    hashes,
    sha256: sha256Text(artifacts.map((path) => `${path}:${hashes[path]}`).join("\n")),
  };
}

export function prepareNativeRuntime(options = {}) {
  const cacheDir = shellCacheDir(REPO_ROOT, options.cacheDir);
  const tree = resolve(options.tree ?? preparedTree(cacheDir));
  if (!options.force) {
    try {
      return { ...verifyNativeRuntime({ tree }), rebuilt: false };
    } catch {
      // Rebuild the exact production modules below, then verify through Electron.
    }
  }
  const existingCxxFlags = process.env.CXXFLAGS?.trim();
  const npmCli = process.platform === "win32"
    ? join(REPO_ROOT, "node_modules", "npm", "bin", "npm-cli.js")
    : process.env.npm_execpath;
  if (process.platform === "win32" && (!npmCli || !existsSync(npmCli))) {
    throw new Error("Windows native-runtime preparation requires the pinned root npm CLI.");
  }
  const npmEnvironment = { ...process.env };
  if (process.platform === "win32") {
    for (const key of Object.keys(npmEnvironment)) {
      if (key.toLowerCase() === "npm_config_node_gyp") delete npmEnvironment[key];
    }
  }
  const npm = process.platform === "win32" ? process.execPath : "npm";
  const npmPrefix = process.platform === "win32" ? [npmCli] : [];
  execFileSync(npm, [...npmPrefix, "rebuild", ...NATIVE_PACKAGES, "@vscode/ripgrep", "--build-from-source"], {
    cwd: tree,
    env: {
      ...npmEnvironment,
      // The fmt revision bundled by Code OSS 1.96.2 triggers an Apple Clang 21
      // consteval regression. Runtime formatting remains intact when this old
      // optional compile-time check is disabled.
      ...(process.platform === "darwin"
        ? { CXXFLAGS: [existingCxxFlags, "-DFMT_CONSTEVAL="].filter(Boolean).join(" ") }
        : {}),
    },
    stdio: "inherit",
    timeout: 15 * 60 * 1000,
  });
  return { ...verifyNativeRuntime({ tree }), rebuilt: true };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const result = prepareNativeRuntime({ force: process.argv.includes("--force") });
    console.log(`[prepare-native] ${result.rebuilt ? "rebuilt" : "verified"}: ${result.sha256}`);
  } catch (error) {
    console.error(`[prepare-native] FAILED: ${error.message}`);
    process.exit(1);
  }
}

export const __nativeRuntime = { NATIVE_ARTIFACTS, NATIVE_PACKAGES, nativeArtifacts };
