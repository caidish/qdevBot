import { chmodSync, closeSync, fsyncSync, openSync, type Stats } from "node:fs";
import { delimiter, dirname } from "node:path";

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

export function isolatedExecutablePath(executable: string, scriptsDirectory = dirname(executable)): string {
  if (process.platform !== "win32") return `${scriptsDirectory}:/usr/bin:/bin:/usr/sbin:/sbin`;
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  return [scriptsDirectory, systemRoot, systemRoot && `${systemRoot}\\System32`]
    .filter((entry): entry is string => Boolean(entry))
    .join(delimiter);
}

export function platformSystemEnvironment(
  home?: string,
  environment: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  if (process.platform !== "win32") return {};
  const values = new Map<string, string>();
  for (const [name, value] of Object.entries(environment)) {
    if (value !== undefined) values.set(name.toUpperCase(), value);
  }
  const systemRoot = values.get("SYSTEMROOT") ?? values.get("WINDIR");
  const userProfile = home ?? values.get("USERPROFILE");
  return {
    ...(systemRoot ? { SystemRoot: systemRoot, WINDIR: systemRoot } : {}),
    ...(values.get("COMSPEC") ? { ComSpec: values.get("COMSPEC") } : {}),
    ...(values.get("PATHEXT") ? { PATHEXT: values.get("PATHEXT") } : {}),
    ...(values.get("TEMP") ? { TEMP: values.get("TEMP") } : {}),
    ...(values.get("TMP") ? { TMP: values.get("TMP") } : {}),
    ...(userProfile ? { USERPROFILE: userProfile } : {}),
  };
}
