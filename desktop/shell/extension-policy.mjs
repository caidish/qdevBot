import { existsSync, lstatSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

function exactKeys(value, expected, label) {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (JSON.stringify(actual) !== JSON.stringify(wanted)) {
    throw new Error(`${label} has unexpected fields.`);
  }
}

export function loadExtensionPolicy(path) {
  const value = JSON.parse(readFileSync(path, "utf8"));
  exactKeys(value, ["schemaVersion", "extensions", "forbiddenCliFlags", "userExtensions", "marketplace"], "Extension policy");
  if (
    value.schemaVersion !== 1
    || value.userExtensions !== "disabled-by-host-policy"
    || value.marketplace !== "disabled"
    || !Array.isArray(value.extensions)
    || !Array.isArray(value.forbiddenCliFlags)
  ) throw new Error("Extension policy is invalid.");
  const directories = new Set();
  const ids = new Set();
  for (const extension of value.extensions) {
    exactKeys(extension, ["directory", "id", "reason"], "Allowlisted extension");
    if (
      typeof extension.directory !== "string"
      || !/^[a-z0-9][a-z0-9-]*$/.test(extension.directory)
      || typeof extension.id !== "string"
      || !/^[a-z0-9-]+\.[a-z0-9-]+$/.test(extension.id)
      || typeof extension.reason !== "string"
      || extension.reason.length < 10
      || directories.has(extension.directory)
      || ids.has(extension.id)
    ) throw new Error("Extension allowlist entry is invalid or duplicated.");
    directories.add(extension.directory);
    ids.add(extension.id);
  }
  if (!directories.has("qdevbot-desktop")) throw new Error("Extension policy must require qdevbot-desktop.");
  const flags = new Set();
  for (const flag of value.forbiddenCliFlags) {
    if (typeof flag !== "string" || !/^--[A-Za-z0-9-]+$/.test(flag) || flags.has(flag)) {
      throw new Error("Forbidden extension CLI flag is invalid or duplicated.");
    }
    flags.add(flag);
  }
  for (const required of ["--extensions-dir", "--builtin-extensions-dir", "--install-extension", "--uninstall-extension"]) {
    if (!flags.has(required)) throw new Error(`Extension policy is missing required forbidden flag ${required}.`);
  }
  return value;
}

export function findForbiddenExtensionArgument(argv, policy) {
  for (const argument of argv) {
    if (policy.forbiddenCliFlags.some((flag) => argument === flag || argument.startsWith(`${flag}=`))) {
      return argument;
    }
  }
  return null;
}

function extensionId(path) {
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  if (typeof manifest.publisher !== "string" || typeof manifest.name !== "string") {
    throw new Error(`Built-in extension manifest has no publisher/name identity: ${path}`);
  }
  return `${manifest.publisher}.${manifest.name}`;
}

export function enforceBuiltInAllowlist(extensionsRoot, policy) {
  if (!existsSync(extensionsRoot)) throw new Error(`Built-in extensions directory is missing: ${extensionsRoot}`);
  const allowed = new Map(policy.extensions.map((extension) => [extension.directory, extension]));
  for (const [directory, extension] of allowed) {
    const manifestPath = join(extensionsRoot, directory, "package.json");
    if (!existsSync(manifestPath)) throw new Error(`Required built-in extension is missing: ${directory}`);
    const observedId = extensionId(manifestPath);
    if (observedId !== extension.id) {
      throw new Error(`Built-in extension identity mismatch for ${directory}: ${observedId}`);
    }
  }
  const removed = [];
  for (const entry of readdirSync(extensionsRoot, { withFileTypes: true })) {
    if (allowed.has(entry.name)) continue;
    rmSync(join(extensionsRoot, entry.name), { recursive: true, force: true });
    removed.push(entry.name);
  }
  const retained = readdirSync(extensionsRoot).sort();
  const expected = [...allowed.keys()].sort();
  if (JSON.stringify(retained) !== JSON.stringify(expected)) {
    throw new Error("Packaged built-in extension inventory does not match the allowlist.");
  }
  return { retained, removed: removed.sort() };
}

export function verifyPreparedHostPolicy(tree, policy) {
  const sourcePath = join(tree, "src", "main.ts");
  if (!existsSync(sourcePath)) throw new Error("Prepared Code-OSS host policy source is missing.");
  const source = readFileSync(sourcePath, "utf8");
  if (!source.includes("qdevbot-extension-policy: user extensions disabled")) {
    throw new Error("Prepared Code-OSS host does not contain the QDevBot extension policy marker.");
  }
  if (!source.includes("args['disable-extensions'] = true")) {
    throw new Error("Prepared Code-OSS host does not force user extensions off.");
  }
  for (const statement of [
    "qdevbotArgumentsWithValues = new Set(['--file-uri', '--folder-uri', '--profile'])",
    "qdevbotArgumentsWithoutValues = new Set(['--profile-temp', '--goto', '--diff', '--merge', '--add'])",
    "process.argv.splice(0, process.argv.length, ...qdevbotSanitizedArgv)",
    "argument.startsWith(`${product.urlProtocol}://`)",
  ]) {
    if (!source.includes(statement)) throw new Error(`Prepared Code-OSS host startup policy is missing ${statement}.`);
  }
  for (const flag of policy.forbiddenCliFlags) {
    if (!source.includes(`'${flag}'`)) throw new Error(`Prepared Code-OSS host policy is missing ${flag}.`);
  }
  const mutationMarker = "qdevbot-extension-mutation-policy: install/uninstall disabled";
  for (const relativePath of [
    "src/vs/platform/extensionManagement/common/abstractExtensionManagementService.ts",
    "src/vs/platform/extensionManagement/node/extensionManagementService.ts",
  ]) {
    const path = join(tree, relativePath);
    if (!existsSync(path) || !readFileSync(path, "utf8").includes(mutationMarker)) {
      throw new Error(`Prepared Code-OSS host does not block extension mutation in ${relativePath}.`);
    }
  }
}

function containsCompiledMarker(root, marker) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory() && containsCompiledMarker(path, marker)) return true;
    if (entry.isFile() && entry.name.endsWith(".js") && readFileSync(path, "utf8").includes(marker)) return true;
  }
  return false;
}

export function verifyBuiltHostPolicy(appRoot) {
  const outPath = join(appRoot, "out");
  const mainPath = join(outPath, "main.js");
  if (!existsSync(mainPath)) {
    throw new Error("Packaged Code-OSS host does not contain the compiled QDevBot extension policy.");
  }
  const main = readFileSync(mainPath, "utf8");
  if (
    !main.includes("QDevBot Desktop does not permit extension injection or mutation:")
    || !/[\w$]+\s*\[\s*["']disable-extensions["']\s*\]\s*=\s*(?:true|!0)/.test(main)
  ) {
    throw new Error("Packaged Code-OSS host does not contain the compiled QDevBot extension policy.");
  }
  if (!containsCompiledMarker(outPath, "qdevbot-extension-mutation-policy: install/uninstall disabled")) {
    throw new Error("Packaged Code-OSS host does not contain the compiled extension mutation lockdown.");
  }
}

export function verifyPackagedQdevbotBundles(appRoot) {
  const workbench = join(appRoot, "out", "vs", "workbench", "workbench.desktop.main.js");
  const main = join(appRoot, "out", "main.js");
  const bundles = [
    {
      path: workbench,
      label: "workbench",
      markers: ["QDevBot Desktop supervisor attachment has not started."],
    },
    {
      path: main,
      label: "main process",
      markers: [
        "QDevBot supervisor socket is unavailable.",
        "Unknown QDevBot safety dispatch.",
        "QDevBot: approval needed",
      ],
    },
  ];
  for (const bundle of bundles) {
    if (!existsSync(bundle.path)) throw new Error(`Packaged QDevBot ${bundle.label} bundle is missing.`);
    const info = lstatSync(bundle.path);
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new Error(`Packaged QDevBot ${bundle.label} bundle is not a regular file.`);
    }
    const bytes = readFileSync(bundle.path, "utf8");
    for (const marker of bundle.markers) {
      if (!bytes.includes(marker)) throw new Error(`Packaged QDevBot ${bundle.label} bundle is missing compiled behavior.`);
    }
  }
  const rendererRecovery = join(appRoot, "out", "nls.keys.json");
  const recoveryMessages = join(appRoot, "out", "nls.messages.json");
  for (const path of [rendererRecovery, recoveryMessages]) {
    if (!existsSync(path)) throw new Error("Packaged QDevBot renderer recovery catalog is missing.");
    const info = lstatSync(path);
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new Error("Packaged QDevBot renderer recovery catalog is not a regular file.");
    }
  }
  let keys;
  let messages;
  try {
    keys = JSON.parse(readFileSync(rendererRecovery, "utf8"));
    messages = JSON.parse(readFileSync(recoveryMessages, "utf8"));
  } catch {
    throw new Error("Packaged QDevBot renderer recovery catalog is invalid JSON.");
  }
  const recoveryModule = Array.isArray(keys)
    ? keys.find((entry) => Array.isArray(entry) && entry[0] === "vs/platform/windows/electron-main/windowImpl")
    : undefined;
  const recoveryKeys = [
    "qdevbotRetry",
    "qdevbotDiagnostics",
    "qdevbotQuit",
    "qdevbotRecoveryTitle",
    "qdevbotRecoveryMessage",
    "qdevbotRecoveryDetail",
    "qdevbotRetryAfterDiagnostics",
    "qdevbotQuitAfterDiagnostics",
    "qdevbotDiagnosticsTitle",
    "qdevbotDiagnosticsMessage",
    "qdevbotDiagnosticsDetail",
  ];
  if (
    !Array.isArray(recoveryModule?.[1])
    || recoveryKeys.some((key) => !recoveryModule[1].includes(key))
    || !Array.isArray(messages)
    || !messages.includes("QDevBot Desktop needs recovery")
    || !messages.some((message) => typeof message === "string" && message.includes("Recovery never replays a notebook cell, measurement, or hardware action."))
  ) {
    throw new Error("Packaged QDevBot renderer recovery catalog is missing compiled behavior.");
  }
  return { workbench, main, rendererRecovery };
}
