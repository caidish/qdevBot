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

export function platformSystemEnvironment(home = process.env.USERPROFILE): NodeJS.ProcessEnv {
  if (process.platform !== "win32") return {};
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  return {
    ...(systemRoot ? { SystemRoot: systemRoot, WINDIR: systemRoot } : {}),
    ...(process.env.ComSpec ? { ComSpec: process.env.ComSpec } : {}),
    ...(process.env.PATHEXT ? { PATHEXT: process.env.PATHEXT } : {}),
    ...(process.env.TEMP ? { TEMP: process.env.TEMP } : {}),
    ...(process.env.TMP ? { TMP: process.env.TMP } : {}),
    ...(home ? { USERPROFILE: home } : {}),
  };
}
