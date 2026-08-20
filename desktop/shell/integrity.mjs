import { createHash } from "node:crypto";
import {
  lstatSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * The one place the shell cache lives. Five call sites had spelled this out
 * independently; a sixth would have made the override contract a matter of
 * which file you happened to read.
 */
export function shellCacheDir(repoRoot, override) {
  return override ?? process.env.QDEVBOT_SHELL_CACHE ?? join(repoRoot, ".cache", "qdevbot-desktop-shell");
}

export function sha256Text(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function within(root, candidate) {
  const path = relative(root, candidate);
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !path.startsWith(sep));
}

function safeSymlink(root, path, target) {
  if (isAbsolute(target)) return false;
  const resolved = resolve(dirname(path), target);
  return within(root, resolved);
}

export function treeEntries(root, options = {}) {
  const canonicalRoot = realpathSync(root);
  const entries = [];
  const walk = (directory, prefix = "") => {
    for (const name of readdirSync(directory).sort()) {
      const path = resolve(directory, name);
      const relativePath = prefix ? `${prefix}/${name}` : name;
      if (options.exclude?.(relativePath)) continue;
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) {
        const target = readlinkSync(path);
        if (options.rejectSymlinks || !safeSymlink(canonicalRoot, path, target)) {
          throw new Error(`Symbolic link is not allowed in packaged input: ${relativePath}`);
        }
        entries.push({ path: relativePath, symlink: target });
      } else if (stat.isDirectory()) {
        walk(path, relativePath);
      } else if (stat.isFile()) {
        entries.push({ path: relativePath, sha256: sha256File(path), size: stat.size });
      } else {
        throw new Error(`Unsupported filesystem entry in packaged input: ${relativePath}`);
      }
    }
  };
  walk(canonicalRoot);
  return entries;
}

export function sha256Tree(root, options = {}) {
  return sha256Text(JSON.stringify(treeEntries(root, options)));
}

export function sha256Entries(entries) {
  return sha256Text(JSON.stringify(entries));
}

const GENERATED_CODE_OSS_BUILD_FILES = new Set([
  "extensions/markdown-language-features/media/index.js",
  "extensions/markdown-language-features/media/pre.js",
  "extensions/simple-browser/media/codicon.css",
  "extensions/simple-browser/media/index.js",
  "extensions/typescript-language-features/test-workspace/bar.js",
  "extensions/typescript-language-features/test-workspace/foo.js",
  "extensions/typescript-language-features/test-workspace/index.js",
]);

function generatedCodeOssBuildOutput(path) {
  return /^(?:\.vscode\/)?extensions\/.+\/(?:out|notebook-out|renderer-out)(?:\/|$)/.test(path)
    || GENERATED_CODE_OSS_BUILD_FILES.has(path);
}

/** Hash the immutable prepared Code - OSS source while excluding only known
 * dependency/build/staged-extension outputs. */
export function preparedSourceSha256(root) {
  return sha256Tree(root, {
    exclude: (path) =>
      /(?:^|\/)node_modules(?:\/|$)/.test(path)
      || path === ".build"
      || path.startsWith(".build/")
      || /^out(?:\/|$)/.test(path)
      || /^out-(?:build|vscode(?:-min)?)(?:\/|$)/.test(path)
      || /^VSCode-darwin-(?:arm64|x64)(?:\/|$)/.test(path)
      || path === "extensions/qdevbot-desktop"
      || path.startsWith("extensions/qdevbot-desktop/")
      || generatedCodeOssBuildOutput(path),
  });
}
