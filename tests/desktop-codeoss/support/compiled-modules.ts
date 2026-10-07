import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

function repositoryRoot(): string {
  return resolve(fileURLToPath(new URL("../../..", import.meta.url)));
}

export function preparedCompiledPath(relativePath: string): string {
  if (!relativePath || relativePath.split(/[\\/]/).some((part) => !part || part === "." || part === "..")) {
    throw new Error(`Unsafe prepared module path: ${relativePath}`);
  }
  const root = repositoryRoot();
  const pin = JSON.parse(readFileSync(join(root, "desktop", "shell", "UPSTREAM.json"), "utf8")) as { commit: string };
  const cache = resolve(process.env.QDEVBOT_SHELL_CACHE ?? join(root, ".cache", "qdevbot-desktop-shell"));
  const tree = realpathSync(join(cache, `vscode-${pin.commit}`));
  const path = resolve(tree, "out-build", relativePath);
  const back = relative(tree, path);
  if (back === ".." || back.startsWith(`..${sep}`) || !existsSync(path)) {
    throw new Error(`Compiled prepared Code OSS module is missing: ${path}`);
  }
  const info = lstatSync(path);
  if (info.isSymbolicLink() || !info.isFile()) throw new Error(`Prepared module is not a regular file: ${path}`);
  const parent = realpathSync(dirname(path));
  if (!parent.startsWith(`${tree}${sep}`)) throw new Error(`Prepared module escapes its pinned tree: ${path}`);
  return path;
}

export async function importPreparedModule<T>(relativePath: string): Promise<T> {
  const url = pathToFileURL(preparedCompiledPath(relativePath));
  url.searchParams.set("qdevbot-test", `${Date.now()}-${Math.random()}`);
  return await import(url.href) as T;
}
