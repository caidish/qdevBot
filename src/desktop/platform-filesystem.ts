import { chmodSync, closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, renameSync, unlinkSync, type Stats } from "node:fs";
import { posix, win32 } from "node:path";
import { applyWindowsPrivateAcl, readWindowsPrivateAcl } from "./windows-private-acl.js";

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
  if (process.platform !== "win32") {
    chmodSync(path, mode);
    return;
  }
  if (mode !== 0o600 && mode !== 0o700) throw new Error(`Windows private ACL cannot represent mode ${mode.toString(8)}.`);
  applyWindowsPrivateAcl(path, mode === 0o700);
}

/** Keep POSIX permission changes bound to the opened file while routing
 * Windows through its real DACL implementation, where mode bits are inert. */
export function applyPrivateDescriptorMode(path: string, descriptor: number, mode: number): void {
  if (process.platform === "win32") applyPrivateMode(path, mode);
  else fchmodSync(descriptor, mode);
}

export function hasCurrentUserOwnership(info: Stats, path?: string): boolean {
  if (process.platform === "win32") {
    if (!path) return false;
    try {
      return readWindowsPrivateAcl(path).ownedByCurrentUser;
    } catch {
      return false;
    }
  }
  return typeof process.getuid === "function" && info.uid === process.getuid();
}

/** Whether anyone but the owner can reach this entry.
 *
 * Windows reports 0666/0777 whatever the real ACL says, so inspect its DACL
 * instead. A missing path or failed native query is treated as accessible and
 * therefore untrusted. */
export function isGroupOrWorldAccessible(info: Stats, path?: string): boolean {
  if (process.platform === "win32") {
    if (!path) return true;
    try {
      return readWindowsPrivateAcl(path).grantsOtherPrincipals;
    } catch {
      return true;
    }
  }
  return (info.mode & 0o077) !== 0;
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

/** Durably flush a file we just wrote. Windows `FlushFileBuffers` requires the
 * handle to carry write access, so a descriptor opened "r" — which is all POSIX
 * needs — fails with EPERM. Open read-write there instead. Callers own the file
 * (mode 0600), so requesting write access grants nothing new. */
export function fsyncFile(path: string): void {
  // Route through openNoFollowSync so flushing a file does not quietly become
  // the one place that still follows a symlink, and ask for read-write on
  // Windows because FlushFileBuffers rejects a read-only handle.
  const descriptor = openNoFollowSync(path, process.platform === "win32" ? constants.O_RDWR : constants.O_RDONLY);
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

/**
 * Opens a path that may not exist yet without writing through a symbolic link
 * already sitting there.
 *
 * `openNoFollowSync` cannot cover this: it lstats first, which is ENOENT when
 * the file has still to be created. POSIX needs no help — the kernel honours
 * `O_NOFOLLOW` alongside `O_CREAT`. Windows has no such flag, so the same
 * guarantee is reached in two steps with no window between them. An exclusive
 * create claims the name atomically, because `O_CREAT | O_EXCL` maps to
 * `CREATE_NEW`, which refuses any existing entry including a symlink. If the
 * name is already taken the file goes through `openNoFollowSync`, which rejects
 * a link and then confirms by dev/ino that it opened the entry it inspected.
 * `O_TRUNC` and `O_APPEND` ride along on whichever branch runs, so truncate and
 * append semantics are unchanged.
 */
export interface OpenCreateNoFollowResult {
  readonly descriptor: number;
  readonly created: boolean;
}

export function openCreateNoFollowResultSync(path: string, flags: number, mode: number): OpenCreateNoFollowResult {
  if ((flags & constants.O_CREAT) === 0) {
    throw new Error("openCreateNoFollowResultSync creates paths; use openNoFollowSync for existing ones.");
  }
  try {
    const descriptor = openSync(path, flags | constants.O_EXCL | O_NOFOLLOW, mode);
    try {
      // Win32 ignores Node's creation mode. Apply its native equivalent before
      // callers can write credentials or logs through the returned descriptor.
      if (process.platform === "win32" && (mode === 0o600 || mode === 0o700)) {
        applyPrivateMode(path, mode);
      }
    } catch (error) {
      // The name was created exclusively and is still held open, so remove the
      // empty untrusted entry before exposing the ACL failure to the caller.
      try {
        unlinkSync(path);
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], `Could not secure or remove newly created path: ${path}`);
      } finally {
        closeSync(descriptor);
      }
      throw error;
    }
    return { descriptor, created: true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" || (flags & constants.O_EXCL) !== 0) throw error;
  }
  // The name is taken, so this is an ordinary open of an existing file. The
  // flags carry O_CREAT through unchanged: it is a no-op now that the file
  // exists, and Node on Windows rejects O_WRONLY | O_TRUNC with EINVAL because
  // it only recognises the combinations that map to its own mode strings.
  const descriptor = process.platform === "win32"
    ? openExistingConfirmedSync(path, flags, mode)
    : openSync(path, flags | O_NOFOLLOW, mode);
  return { descriptor, created: false };
}

export function openCreateNoFollowSync(path: string, flags: number, mode: number): number {
  return openCreateNoFollowResultSync(path, flags, mode).descriptor;
}

/**
 * The Windows stand-in for `O_NOFOLLOW` on a file that already exists: refuse a
 * link by name, then prove after the fact that the handle refers to the entry
 * that was inspected. The dev/ino comparison narrows the window between the two
 * calls rather than removing it — Windows offers no atomic equivalent — and
 * planting a symlink there needs a privilege or Developer Mode.
 */
function openExistingConfirmedSync(path: string, flags: number, mode?: number): number {
  const named = lstatSync(path);
  if (named.isSymbolicLink()) throw new Error(`Refusing to follow a symbolic link: ${path}`);
  const descriptor = mode === undefined ? openSync(path, flags) : openSync(path, flags, mode);
  try {
    const opened = fstatSync(descriptor);
    if (opened.dev !== named.dev || opened.ino !== named.ino) {
      throw new Error(`Path was replaced while it was opened: ${path}`);
    }
  } catch (error) {
    closeSync(descriptor);
    throw error;
  }
  return descriptor;
}

/** Open an existing path without following a symbolic link.
 *
 * POSIX gets the real guarantee from O_NOFOLLOW. Windows has no equivalent —
 * Node does not even define the constant there, so `flags | constants.O_NOFOLLOW`
 * silently degrades to `flags` and the link is followed. That is not theoretical:
 * it let a symlinked runtime-consent file be read through on Windows. See
 * `openExistingConfirmedSync` for what Windows gets instead, and
 * `openCreateNoFollowSync` for paths that may not exist yet. */
export function openNoFollowSync(path: string, flags: number): number {
  // Existing files only: the Windows branch lstats before opening, which would
  // throw ENOENT for a create. Exclusive creates do not need this anyway —
  // O_CREAT | O_EXCL maps to CREATE_NEW, which fails if any entry, symlink
  // included, already occupies the path.
  if ((flags & constants.O_CREAT) !== 0) {
    throw new Error("openNoFollowSync opens existing paths; use O_CREAT | O_EXCL directly.");
  }
  if (process.platform !== "win32") return openSync(path, flags | O_NOFOLLOW);
  return openExistingConfirmedSync(path, flags);
}

/** Render a relative path for the wire and for stored records. `path.relative`
 * returns native separators, so the same Project file is reported as
 * "data/sample.txt" on macOS and "data\\sample.txt" on Windows. Contract values
 * and persisted evidence must not depend on the host that produced them.
 * Containment checks keep using native separators — this is only for output. */
export function toPosixRelativePath(relativePath: string): string {
  return relativePath.split(win32.sep).join(posix.sep);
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

/** Windows cannot always replace a file that another process has open. Antivirus
 * real-time scanning and the search indexer briefly hold freshly written files,
 * so `MoveFileEx` returns EPERM/EACCES/EBUSY where POSIX rename would simply
 * succeed. Retry those three codes on a short bounded schedule and let every
 * other error through untouched, so a genuine failure still fails immediately.
 * POSIX keeps the plain single-shot rename. */
export function renameReplaceSync(source: string, target: string): void {
  if (process.platform !== "win32") {
    renameSync(source, target);
    return;
  }
  const transient = new Set(["EPERM", "EACCES", "EBUSY"]);
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(source, target);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 24 || !code || !transient.has(code)) throw error;
      // Synchronous backoff: these call sites are inside synchronous atomic
      // write helpers, so there is no event loop to yield to.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(10 * 2 ** attempt, 200));
    }
  }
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
  const programData = values.get("PROGRAMDATA");
  const userProfile = home ?? values.get("USERPROFILE");
  const processorArchitecture = values.get("PROCESSOR_ARCHITECTURE");
  const processorArchitectureWow64 = values.get("PROCESSOR_ARCHITEW6432");
  return {
    ...(systemRoot ? { SystemRoot: systemRoot, WINDIR: systemRoot } : {}),
    ...(comSpec ? { ComSpec: comSpec } : {}),
    ...(pathExt ? { PATHEXT: pathExt } : {}),
    ...(temp ? { TEMP: temp } : {}),
    ...(temporary ? { TMP: temporary } : {}),
    // NVIDIA's user-mode driver otherwise resolves its log directory at the
    // current drive root when a Python/Qt child initializes graphics.
    ...(programData ? { ProgramData: programData } : {}),
    ...(userProfile ? { USERPROFILE: userProfile } : {}),
    // CPython's platform.machine() asks WMI first and, when WMI does not
    // answer in time, falls back to these. Without them it returns "".
    ...(processorArchitecture ? { PROCESSOR_ARCHITECTURE: processorArchitecture } : {}),
    ...(processorArchitectureWow64 ? { PROCESSOR_ARCHITEW6432: processorArchitectureWow64 } : {}),
  };
}
