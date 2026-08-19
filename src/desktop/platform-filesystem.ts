import { chmodSync, closeSync, constants, fsyncSync, openSync, type Stats } from "node:fs";
import { posix, win32 } from "node:path";

/** Node only defines `O_NOFOLLOW` where the host has it. On Windows the
 * constant is absent, so `flags | constants.O_NOFOLLOW` coerces `undefined` to
 * 0 and the symlink guarantee disappears with no error at the call site. There
 * is no Node API that opens without following a reparse point on Windows, so
 * Windows keeps only the weaker guarantees it can express (`O_CREAT | O_EXCL`
 * refuses an existing name, symlink creation needs an elevated privilege or
 * Developer Mode). Use this constant so the difference is greppable rather
 * than accidental. */
export const O_NOFOLLOW: number = constants.O_NOFOLLOW ?? 0;

export function applyPrivateMode(path: string, mode: number): void {
  if (process.platform !== "win32") chmodSync(path, mode);
}

export function hasCurrentUserOwnership(info: Stats): boolean {
  if (process.platform === "win32") return true;
  return typeof process.getuid === "function" && info.uid === process.getuid();
}

export function fsyncDirectory(path: string): void {
  if (process.platform === "win32") return;
  const descriptor = openSync(path, "r");
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

/** Windows environment variable names are case-insensitive. `process.env` honours
 * that natively, but an explicitly supplied record does not, so fold the keys. */
function caseFoldedEnvironment(environment: NodeJS.ProcessEnv): Map<string, string> {
  const values = new Map<string, string>();
  for (const [name, value] of Object.entries(environment)) {
    if (value !== undefined) values.set(name.toUpperCase(), value);
  }
  return values;
}

export function isolatedExecutablePath(
  executable: string,
  scriptsDirectory?: string,
  platform: NodeJS.Platform = process.platform,
  environment: NodeJS.ProcessEnv = process.env,
): string {
  if (platform !== "win32") {
    return `${scriptsDirectory ?? posix.dirname(executable)}:/usr/bin:/bin:/usr/sbin:/sbin`;
  }
  const directory = scriptsDirectory ?? win32.dirname(executable);
  const values = caseFoldedEnvironment(environment);
  const systemRoot = values.get("SYSTEMROOT") ?? values.get("WINDIR");
  return [directory, systemRoot, systemRoot && win32.join(systemRoot, "System32")]
    .filter((entry): entry is string => Boolean(entry))
    .join(win32.delimiter);
}

/** Resolve a Windows system binary under %SystemRoot% rather than through PATH.
 * The macOS discovery paths invoke /usr/sbin/system_profiler and /usr/bin/codesign
 * by absolute path precisely so a hijacked PATH cannot substitute them; the
 * Windows equivalents must not be weaker. */
export function windowsSystemExecutable(
  relativePath: string,
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const values = caseFoldedEnvironment(environment);
  const systemRoot = values.get("SYSTEMROOT") ?? values.get("WINDIR");
  if (!systemRoot) throw new Error("Windows SystemRoot is unavailable; refusing to resolve a system executable by PATH.");
  return win32.join(systemRoot, relativePath);
}

export function platformSystemEnvironment(
  home?: string,
  environment: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  if (platform !== "win32") return {};
  const values = caseFoldedEnvironment(environment);
  const systemRoot = values.get("SYSTEMROOT") ?? values.get("WINDIR");
  const comSpec = values.get("COMSPEC");
  const pathExt = values.get("PATHEXT");
  const temp = values.get("TEMP");
  const temporary = values.get("TMP");
  const userProfile = home ?? values.get("USERPROFILE");
  return {
    ...(systemRoot ? { SystemRoot: systemRoot, WINDIR: systemRoot } : {}),
    ...(comSpec ? { ComSpec: comSpec } : {}),
    ...(pathExt ? { PATHEXT: pathExt } : {}),
    ...(temp ? { TEMP: temp } : {}),
    ...(temporary ? { TMP: temporary } : {}),
    ...(userProfile ? { USERPROFILE: userProfile } : {}),
  };
}
