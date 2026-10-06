/**
 * Build and smoke-load the native modules used by the pinned Code OSS host.
 *
 * The prepared tree's dependencies are installed with `npm ci --ignore-scripts`
 * (ledger S09), which compiles nothing. CODE_OSS_NATIVE_MODULES is therefore
 * the complete list of node-gyp packages the Code OSS 1.96.2 desktop runtime
 * loads: the production packages of the prepared package-lock.json that carry
 * a binding.gyp (the same set build/.moduleignore keeps a build/Release/*.node
 * for). They are rebuilt here against the Electron target of the tree's .npmrc,
 * and verifyNativeRuntime fails closed when any of them, or any other
 * production binding.gyp package of the tree, has no compiled binary.
 * verifyPackagedNativeRuntime checks a packaged App in whatever layout
 * packaging produced (loose node_modules or node_modules.asar + .unpacked).
 */

import { execFileSync } from "node:child_process";
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256File, sha256Text, shellCacheDir } from "./integrity.mjs";
import { withDesktopBuildLock } from "./build-lock.mjs";
import { recoverPreparedCache } from "./prepare.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");

/**
 * `binaries[platform]`: the runtime binaries (package-relative) the module
 * loads on that platform, by exact name. Several packages load theirs lazily,
 * so importing the package proves nothing; each named binary is required and
 * loaded. A module without an entry for a platform is not loaded there and is
 * neither rebuilt nor required (the Desktop line's macOS flow never built
 * these, and build/.moduleignore.darwin drops three of them from the App).
 */
const CODE_OSS_NATIVE_MODULES = [
  // Packaging keeps only build/Release/*.node (build/.moduleignore drops
  // prebuilds/**), so this is compiled even though the tarball has prebuilds.
  { name: "@parcel/watcher", binaries: { win32: ["build/Release/watcher.node"], darwin: ["build/Release/watcher.node"] } },
  // src/vs/base/node/id.ts:120 imports it on every platform, but its binding.gyp
  // has sources only for Windows and dist/storage.js uses the registry binary
  // only on win32 (a file under $HOME elsewhere): macOS needs the JS, no binary.
  { name: "@vscode/deviceid", binaries: { win32: ["build/Release/windows.node"], darwin: [] } },
  // src/vs/code/electron-main/main.ts:201, NativePolicyService only on Windows
  { name: "@vscode/policy-watcher", binaries: { win32: ["build/Release/vscode-policy-watcher.node"] } },
  { name: "@vscode/spdlog", binaries: { win32: ["build/Release/spdlog.node"], darwin: ["build/Release/spdlog.node"] } },
  { name: "@vscode/sqlite3", binaries: { win32: ["build/Release/vscode-sqlite3.node"], darwin: ["build/Release/vscode-sqlite3.node"] } },
  // lockfile os: win32; loaded by @vscode/proxy-agent on Windows
  { name: "@vscode/windows-ca-certs", binaries: { win32: ["build/Release/crypt32.node"] } },
  // src/vs/code/electron-main/app.ts:1860, isWindows
  { name: "@vscode/windows-mutex", binaries: { win32: ["build/Release/CreateMutex.node"] } },
  // src/vs/base/node/ps.ts and the Windows terminal shell helper
  { name: "@vscode/windows-process-tree", binaries: { win32: ["build/Release/windows_process_tree.node"] } },
  // src/vs/base/node/id.ts:106, isWindows
  { name: "@vscode/windows-registry", binaries: { win32: ["build/Release/winregistry.node"] } },
  // src/vs/platform/request/node/requestService.ts:134, every platform
  { name: "kerberos", binaries: { win32: ["build/Release/kerberos.node"], darwin: ["build/Release/kerberos.node"] } },
  // src/vs/platform/native/electron-main/nativeHostMainService.ts:576, isWindows; loads its binary lazily
  { name: "native-is-elevated", binaries: { win32: ["build/Release/iselevated.node"] } },
  { name: "native-keymap", binaries: { win32: ["build/Release/keymapping.node"], darwin: ["build/Release/keymapping.node"] } },
  { name: "native-watchdog", binaries: { win32: ["build/Release/watchdog.node"], darwin: ["build/Release/watchdog.node"] } },
  {
    name: "node-pty",
    binaries: {
      win32: ["build/Release/pty.node", "build/Release/conpty.node", "build/Release/conpty_console_list.node"],
      darwin: ["build/Release/pty.node"],
    },
  },
  // src/vs/code/electron-main/main.ts:447, Windows only; loads its binary lazily.
  // Upstream treats it as optional (root package.json optionalDependencies, and
  // main.ts:446-450 catches the import failure: a second launch then cannot
  // bring the running window to the foreground). It is REQUIRED here on
  // Windows by decision: qdevBot's Windows build compiles it like every other
  // module, so its absence means the build failed, and a present but broken
  // binary fails the load check like any other.
  { name: "windows-foreground-love", binaries: { win32: ["build/Release/foreground_love.node"] } },
];

const NATIVE_ARTIFACTS = [
  "node_modules/@vscode/spdlog/build/Release/spdlog.node",
  "node_modules/@vscode/sqlite3/build/Release/vscode-sqlite3.node",
  "node_modules/native-keymap/build/Release/keymapping.node",
  "node_modules/native-watchdog/build/Release/watchdog.node",
  "node_modules/node-pty/build/Release/pty.node",
];

/** The platforms the list declares binaries for: the platforms QDevBot Desktop ships. */
const NATIVE_PLATFORMS = [...new Set(CODE_OSS_NATIVE_MODULES.flatMap((module) => Object.keys(module.binaries)))];

/**
 * Refuse a platform the list does not cover (Linux). Without this every Code OSS
 * module there counted as "not loaded on this platform", so the inventory passed
 * empty while the fixed artifacts were still required and never rebuilt.
 */
function requireNativeModuleList(platform) {
  if (!NATIVE_PLATFORMS.includes(platform)) {
    throw new Error(
      `Code OSS native modules are declared only for ${NATIVE_PLATFORMS.join(" and ")}, the platforms QDevBot Desktop ships;`
      + ` there is no native module list for ${platform}.`,
    );
  }
}

/** The native packages Code OSS loads on `platform`. */
export function codeOssNativeModules(platform = process.platform) {
  return CODE_OSS_NATIVE_MODULES.filter((module) => platform in module.binaries).map((module) => module.name);
}

/** The exact runtime binaries the packages load on `platform`, as node_modules-relative paths. */
export function codeOssNativeBinaries(platform = process.platform) {
  return CODE_OSS_NATIVE_MODULES.flatMap((module) => (module.binaries[platform] ?? []).map((binary) => `${module.name}/${binary}`));
}

/** The packages with a binary to compile on `platform`. */
function nativeModulesToBuild(platform) {
  return CODE_OSS_NATIVE_MODULES.filter((module) => (module.binaries[platform] ?? []).length > 0).map((module) => module.name);
}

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

function portable(path) {
  return path.split("\\").join("/");
}

function isDirectory(path) {
  return existsSync(path) && lstatSync(path).isDirectory();
}

/** Compiled binaries of a package, as tree-relative paths (what packaging ships). */
function compiledBinaries(tree, packageDirectory) {
  const found = [];
  const walk = (directory) => {
    for (const entry of readdirSync(directory).sort()) {
      const path = join(directory, entry);
      const stat = lstatSync(path);
      if (stat.isDirectory()) walk(path);
      else if (stat.isFile() && entry.endsWith(".node")) found.push(portable(relative(tree, path)));
    }
  };
  const release = join(packageDirectory, "build", "Release");
  if (isDirectory(release)) walk(release);
  return found;
}

/**
 * Package roots under the tree's node_modules (scoped and nested). Only each
 * package's own node_modules is descended into, so binding.gyp files of test
 * fixtures and examples inside a package are never taken for packages.
 */
function installedPackages(tree) {
  const packages = [];
  const visitNodeModules = (directory) => {
    if (!isDirectory(directory)) return;
    for (const entry of readdirSync(directory).sort()) {
      if (entry.startsWith(".")) continue;
      const path = join(directory, entry);
      if (!isDirectory(path)) continue;
      if (entry.startsWith("@")) {
        for (const scoped of readdirSync(path).sort()) visitPackage(join(path, scoped));
      } else {
        visitPackage(path);
      }
    }
  };
  const visitPackage = (directory) => {
    if (!existsSync(join(directory, "package.json"))) return;
    packages.push({ key: portable(relative(tree, directory)), directory });
    visitNodeModules(join(directory, "node_modules"));
  };
  visitNodeModules(join(tree, "node_modules"));
  return packages;
}

function packageName(key) {
  return key.slice(key.lastIndexOf("node_modules/") + "node_modules/".length);
}

function isFile(path) {
  return existsSync(path) && lstatSync(path).isFile();
}

/**
 * Fail closed unless every native package the runtime needs on `platform` has
 * its compiled binaries. A Code OSS native module needs each of its declared
 * runtime binaries by exact name; any other production package with a
 * binding.gyp needs a build/Release binary. Allowed, with the reason returned:
 * Code OSS modules not loaded on this platform, and packages the lockfile
 * marks as development-only (not shipped).
 */
export function inventoryNativeModules(tree, { platform = process.platform } = {}) {
  requireNativeModuleList(platform);
  const lockPath = join(tree, "package-lock.json");
  const lockPackages = existsSync(lockPath) ? JSON.parse(readFileSync(lockPath, "utf8")).packages ?? {} : {};
  const known = new Map(CODE_OSS_NATIVE_MODULES.map((module) => [module.name, module]));
  const candidates = new Map();
  for (const name of codeOssNativeModules(platform)) candidates.set(`node_modules/${name}`, join(tree, "node_modules", ...name.split("/")));
  for (const item of installedPackages(tree)) {
    if (existsSync(join(item.directory, "binding.gyp"))) candidates.set(item.key, item.directory);
  }
  const binaries = [];
  const skipped = [];
  const missing = [];
  for (const [key, directory] of [...candidates].sort(([left], [right]) => left.localeCompare(right))) {
    const name = packageName(key);
    const module = known.get(name);
    if (module && !(platform in module.binaries)) {
      skipped.push({ package: key, reason: `Code OSS does not load it on ${platform}` });
      continue;
    }
    if (!module && lockPackages[key]?.dev === true) {
      skipped.push({ package: key, reason: "development-only dependency, not part of the Code OSS application" });
      continue;
    }
    if (!isDirectory(directory)) {
      missing.push(`${key} (not installed)`);
      continue;
    }
    if (module) {
      for (const binary of module.binaries[platform]) {
        if (isFile(join(directory, ...binary.split("/")))) binaries.push(`${key}/${binary}`);
        else missing.push(`${key} (missing ${binary})`);
      }
      continue;
    }
    const built = compiledBinaries(tree, directory);
    if (built.length === 0) {
      missing.push(`${key} (no build/Release/*.node; not in the Code OSS native module list of desktop/shell/prepare-native.mjs)`);
      continue;
    }
    binaries.push(...built);
  }
  if (missing.length > 0) {
    throw new Error(
      `Code OSS native modules are not built for ${platform}: ${missing.join(", ")}.`
      + " The prepared tree is installed with --ignore-scripts; run desktop:prepare-native --force to rebuild"
      + " the native module list against the Electron target in the tree's .npmrc.",
    );
  }
  return { binaries, skipped };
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

/**
 * Require every native package and load every compiled binary under Electron
 * (ELECTRON_RUN_AS_NODE, no window), then run the bundled ripgrep.
 */
function smokeNativeRuntime({ electron, tree, platform, packages, binaries }) {
  const script = [
    `const failures = [];`,
    `for (const name of ${JSON.stringify([...packages, ...binaries.map((binary) => `./${binary}`)])}) {`,
    `  try { require(name); } catch (error) { failures.push(name + ": " + String(error && error.message).split("\\n")[0]); }`,
    `}`,
    `if (failures.length > 0) { process.stderr.write(failures.join("\\n")); process.exit(3); }`,
  ].join("\n");
  try {
    execFileSync(electron, ["-e", script], {
      cwd: tree,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      stdio: "pipe",
      timeout: 60_000,
    });
  } catch (error) {
    const detail = error?.stderr?.toString().trim() || error?.message;
    throw new Error(`Code OSS native modules failed to load under Electron:\n${detail}`);
  }
  execFileSync(join(tree, "node_modules", "@vscode", "ripgrep", "bin", platform === "win32" ? "rg.exe" : "rg"), ["--version"], {
    cwd: tree,
    stdio: "pipe",
    timeout: 10_000,
  });
}

/** `options.smokeNativeRuntime` is an explicit test injection replacing the Electron load; production never passes it. */
export function verifyNativeRuntime(options = {}) {
  const tree = resolve(options.tree);
  const platform = options.platform ?? process.platform;
  requireNativeModuleList(platform);
  const artifacts = nativeArtifacts(platform);
  const electron = resolve(options.electronExecutable ?? electronExecutable(tree, platform));
  assertArtifact(electron, platform !== "win32");
  for (const relativePath of artifacts) {
    assertArtifact(join(tree, relativePath), relativePath.endsWith("/spawn-helper") || relativePath.endsWith("/rg"));
  }
  const inventory = inventoryNativeModules(tree, { platform });
  (options.smokeNativeRuntime ?? smokeNativeRuntime)({
    electron,
    tree,
    platform,
    packages: codeOssNativeModules(platform),
    binaries: inventory.binaries,
  });
  const attested = [...new Set([...artifacts, ...inventory.binaries])].sort();
  const hashes = Object.fromEntries(attested.map((path) => [path, sha256File(join(tree, path))]));
  return {
    tree,
    hashes,
    skipped: inventory.skipped,
    sha256: sha256Text(attested.map((path) => `${path}:${hashes[path]}`).join("\n")),
  };
}

/** The JSON header of an ASAR archive (chromium pickle: size pickle, then header pickle). */
export function readAsarHeader(archivePath) {
  const descriptor = openSync(archivePath, "r");
  try {
    const size = Buffer.alloc(8);
    if (readSync(descriptor, size, 0, 8, 0) !== 8) throw new Error("truncated size pickle");
    const headerSize = size.readUInt32LE(4);
    const header = Buffer.alloc(headerSize);
    if (readSync(descriptor, header, 0, headerSize, 8) !== headerSize) throw new Error("truncated header pickle");
    const length = header.readUInt32LE(4);
    return JSON.parse(header.toString("utf8", 8, 8 + length));
  } catch (error) {
    throw new Error(`Packaged node_modules archive is unreadable: ${archivePath} (${error.message})`);
  } finally {
    closeSync(descriptor);
  }
}

function archiveEntry(header, relativePath) {
  let node = header;
  for (const part of relativePath.split("/")) {
    node = node?.files?.[part];
    if (!node) return null;
  }
  return node;
}

/**
 * Where a node_modules-relative file of the packaged App really is. Code OSS
 * packaging (build/gulpfile.vscode.js:311-325 through build/lib/asar.js) can
 * leave a file loose in node_modules, store it inside node_modules.asar, or
 * mark it unpacked into node_modules.asar.unpacked. A native file is usable
 * only loose or unpacked; one stored inside the archive cannot be dlopen'ed.
 */
function packagedLocation(appRoot, header, relativePath) {
  const loose = join(appRoot, "node_modules", ...relativePath.split("/"));
  if (isFile(loose)) return { kind: "loose", path: loose };
  const entry = header ? archiveEntry(header, relativePath) : null;
  if (!entry || entry.files) return { kind: "missing" };
  if (!entry.unpacked) return { kind: "archived" };
  const unpacked = join(appRoot, `${PACKAGED_ARCHIVE}.unpacked`, ...relativePath.split("/"));
  return isFile(unpacked) ? { kind: "unpacked", path: unpacked } : { kind: "unpacked-missing", path: unpacked };
}

const PACKAGED_ARCHIVE = "node_modules.asar";

/**
 * Load packaged native modules under the packaged Electron (ELECTRON_RUN_AS_NODE,
 * no window). Module search is confined to the App's resources directory with
 * no global paths, as Electron confines a packaged App, so nothing outside the
 * package can satisfy a lookup. A loose package is resolved by name from the
 * App's out/ directory, as the packaged runtime resolves it. An archived
 * package is resolved through node_modules.asar (Electron reads the archive and
 * redirects unpacked natives), with the archive searched for the bare
 * dependencies of modules inside it. Every binary is loaded from where it
 * really is on disk.
 */
function smokePackagedNativeRuntime({ electron, appRoot, platform, packages, binaries, ripgrep }) {
  const script = [
    `const Module = require("node:module");`,
    `const { dirname, join, sep } = require("node:path");`,
    `const plan = JSON.parse(process.argv[1]);`,
    `const archive = join(plan.appRoot, ${JSON.stringify(PACKAGED_ARCHIVE)});`,
    `const resources = dirname(plan.appRoot) + sep;`,
    `Module.globalPaths.length = 0;`,
    `const nodeModulePaths = Module._nodeModulePaths;`,
    `Module._nodeModulePaths = function (from) {`,
    `  const paths = nodeModulePaths.call(this, from).filter((path) => path.startsWith(resources));`,
    `  return from === archive || from.startsWith(archive + sep) ? [...paths, archive] : paths;`,
    `};`,
    `const fromApp = Module.createRequire(join(plan.appRoot, "out", "main.js"));`,
    `const failures = [];`,
    `for (const item of plan.packages) {`,
    `  try { item.kind === "loose" ? fromApp(item.name) : require(join(archive, ...item.name.split("/"))); }`,
    `  catch (error) { failures.push(item.name + " (" + item.kind + "): " + String(error && error.message).split("\\n")[0]); }`,
    `}`,
    `for (const binary of plan.binaries) {`,
    `  try { require(binary); } catch (error) { failures.push(binary + ": " + String(error && error.message).split("\\n")[0]); }`,
    `}`,
    `if (failures.length > 0) { process.stderr.write(failures.join("\\n")); process.exit(3); }`,
  ].join("\n");
  try {
    execFileSync(electron, ["-e", script, JSON.stringify({ appRoot, packages, binaries })], {
      cwd: appRoot,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      stdio: "pipe",
      timeout: 60_000,
    });
  } catch (error) {
    const detail = error?.stderr?.toString().trim() || error?.message;
    throw new Error(`Packaged Code OSS native modules failed to load under the packaged Electron (${platform}):\n${detail}`);
  }
  execFileSync(ripgrep, ["--version"], { cwd: appRoot, stdio: "pipe", timeout: 10_000 });
}

/**
 * Verify the native runtime of a packaged App (resources/app) in the layout
 * packaging actually produced: loose node_modules, node_modules.asar with
 * node_modules.asar.unpacked, or a mix. Every Code OSS native package must
 * resolve, every declared runtime binary and native helper must be a real file
 * loose or unpacked, and all of them must load under the packaged Electron.
 * `options.smokeNativeRuntime` is an explicit test injection replacing the
 * Electron load; production never passes it.
 */
export function verifyPackagedNativeRuntime(options = {}) {
  const appRoot = resolve(options.appRoot);
  const platform = options.platform ?? process.platform;
  requireNativeModuleList(platform);
  const electron = resolve(options.electronExecutable);
  assertArtifact(electron, platform !== "win32");
  const archivePath = join(appRoot, PACKAGED_ARCHIVE);
  const header = isFile(archivePath) ? readAsarHeader(archivePath) : null;
  const problems = [];
  const packages = [];
  for (const name of codeOssNativeModules(platform)) {
    const location = packagedLocation(appRoot, header, `${name}/package.json`);
    if (location.kind === "loose") packages.push({ name, kind: "loose" });
    else if (location.kind === "archived") packages.push({ name, kind: "archived" });
    else problems.push(`${name} (package not in node_modules or ${PACKAGED_ARCHIVE})`);
  }
  const located = new Map();
  const helpers = nativeArtifacts(platform).map((path) => path.slice("node_modules/".length));
  for (const relativePath of [...new Set([...codeOssNativeBinaries(platform), ...helpers])]) {
    const location = packagedLocation(appRoot, header, relativePath);
    if (location.kind === "loose" || location.kind === "unpacked") {
      located.set(relativePath, location.path);
    } else if (location.kind === "archived") {
      problems.push(`${relativePath} (stored inside ${PACKAGED_ARCHIVE}, not unpacked)`);
    } else if (location.kind === "unpacked-missing") {
      problems.push(`${relativePath} (marked unpacked but missing: ${location.path})`);
    } else {
      problems.push(`${relativePath} (missing)`);
    }
  }
  if (problems.length > 0) {
    throw new Error(`Packaged Code OSS native runtime is incomplete for ${platform} in ${appRoot}: ${problems.join(", ")}.`);
  }
  for (const relativePath of helpers) {
    assertArtifact(located.get(relativePath), platform !== "win32" && (relativePath.endsWith("/spawn-helper") || relativePath.endsWith("/rg")));
  }
  const binaries = codeOssNativeBinaries(platform).map((relativePath) => located.get(relativePath));
  const ripgrep = located.get(`@vscode/ripgrep/bin/rg${platform === "win32" ? ".exe" : ""}`);
  (options.smokeNativeRuntime ?? smokePackagedNativeRuntime)({ electron, appRoot, platform, packages, binaries, ripgrep });
  const attested = [...located.entries()]
    .map(([relativePath, path]) => [portable(relative(appRoot, path)), path])
    .sort(([left], [right]) => left.localeCompare(right));
  const hashes = Object.fromEntries(attested.map(([key, path]) => [key, sha256File(path)]));
  return {
    appRoot,
    packages,
    hashes,
    sha256: sha256Text(attested.map(([key]) => `${key}:${hashes[key]}`).join("\n")),
  };
}

function rebuildWithPinnedNpm(tree, packages) {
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
  // One package per npm call: a single `npm rebuild a b c` runs every build
  // script at once, and the node-gyp configures of the packages that share
  // @vscode/node-addon-api race on its generated project files
  // ("FileExistsError: [WinError 183] ... node_addon_api.sln").
  for (const name of packages) {
    execFileSync(npm, [...npmPrefix, "rebuild", name, "--build-from-source"], {
      cwd: tree,
      env: {
        ...npmEnvironment,
        // Kerberos 2.1.1's RTLD path names Linux libraries even on macOS.
        // Link the system Kerberos framework on macOS instead.
        ...(process.platform === "darwin" && name === "kerberos"
          ? { GYP_DEFINES: [process.env.GYP_DEFINES, "kerberos_use_rtld=false"].filter(Boolean).join(" ") }
          : {}),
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
  }
}

/**
 * Rebuild under the cache lock (`<cache>.build.lock`): the native rebuild
 * writes into the prepared tree that prepare replaces. A caller that already
 * owns the lock (packaging, the test-host build) passes it as `buildLock`.
 * `options.rebuild` and `options.smokeNativeRuntime` are explicit test
 * injections (the npm rebuild and the Electron load), and so is
 * `options.platform` (which list to prepare, so a shipped platform's list can be
 * exercised on any host with the rebuild stubbed); production never passes them
 * and prepares the host's own list.
 */
export function prepareNativeRuntime(options = {}) {
  // Refused before anything is locked or rebuilt.
  requireNativeModuleList(options.platform ?? process.platform);
  // The prepared tree sits directly in its cache directory.
  const cacheDir = resolve(options.cacheDir ?? (options.tree ? dirname(resolve(options.tree)) : shellCacheDir(REPO_ROOT)));
  return withDesktopBuildLock(cacheDir, "prepare-native", options.buildLock, () => {
    recoverPreparedCache(cacheDir);
    return prepareNativeRuntimeUnlocked(options, cacheDir);
  });
}

function prepareNativeRuntimeUnlocked(options, cacheDir) {
  const tree = resolve(options.tree ?? preparedTree(cacheDir));
  const platform = options.platform ?? process.platform;
  const verify = () => verifyNativeRuntime({
    tree,
    platform,
    ...(options.electronExecutable ? { electronExecutable: options.electronExecutable } : {}),
    ...(options.smokeNativeRuntime ? { smokeNativeRuntime: options.smokeNativeRuntime } : {}),
  });
  if (!options.force) {
    try {
      return { ...verify(), rebuilt: false };
    } catch {
      // Rebuild the complete native module list below, then verify through Electron.
    }
  }
  (options.rebuild ?? rebuildWithPinnedNpm)(tree, [...nativeModulesToBuild(platform), "@vscode/ripgrep"]);
  return { ...verify(), rebuilt: true };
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

export const __nativeRuntime = { CODE_OSS_NATIVE_MODULES, NATIVE_ARTIFACTS, nativeArtifacts, nativeModulesToBuild };
