/**
 * The desktop build lock: one owner at a time for everything that lives in a
 * shell cache directory (prepare, adapter staging, extension install,
 * packaging). The lock file sits BESIDE the cache (`<cache>.build.lock`), never
 * inside it, because prepare replaces the whole cache directory.
 *
 * Owner identity is {pid, process start time, random nonce}:
 *   - a live owner is never displaced: the PID must be alive AND its current
 *     start time must equal the recorded one, so a recycled PID neither keeps a
 *     dead lock forever nor lets anyone steal a live one;
 *   - the record is written to a private file and published with link(), which
 *     is atomic and fails with EEXIST, so a lock file is never seen half-written;
 *   - stale reclamation is serialized by a short-lived reclaim mutex
 *     (`<lock>.reclaim`, published the same way). Under it the lock is re-read
 *     and removed only if it still carries the exact stale nonce and the same
 *     dev/ino. Acquirers never remove anything outside that mutex.
 *   - a reclaim mutex whose holder died inside its critical section is never
 *     removed automatically (two recoverers could otherwise race on it): the
 *     acquisition fails closed and names the file to delete by hand.
 * ENOENT anywhere during acquisition means the owner just released: retry.
 */

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

const RECORD_LIMIT = 4096;
const MAX_ATTEMPTS = 200;
const BUSY_WAIT_MS = 20;
const RELEASE_ATTEMPTS = 12;
const RETRYABLE_RELEASE = new Set(["EPERM", "EACCES", "EBUSY"]);
const UNSUPPORTED_LINK = new Set(["ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV", "EINVAL"]);
const DENIED_LINK = new Set(["EPERM", "EACCES", "EBUSY"]);

export function desktopBuildLockPath(cacheDir) {
  return `${resolve(cacheDir)}.build.lock`;
}

function sameFile(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

function pause(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function ignoreMissing(action) {
  try {
    action();
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

/**
 * The Windows probe prints exactly one of two answers: `absent` only when
 * Get-Process reports the PID as not found (ObjectNotFound), or
 * `ticks:<n>`. Every other outcome -- an inaccessible StartTime whose CIM
 * fallback errors or returns nothing, any other lookup error -- exits 4 and
 * means "unknown", which the lock treats as a live owner.
 */
function windowsStartTimeScript(pid) {
  return [
    "$ErrorActionPreference = 'Stop'",
    "try {",
    `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue -ErrorVariable lookupErrors`,
    "if ($null -eq $p) {",
    "if (@($lookupErrors | Where-Object { $_.CategoryInfo.Category -eq 'ObjectNotFound' }).Count -gt 0) { [Console]::Out.Write('absent'); exit 0 }",
    "exit 4",
    "}",
    "$t = $null",
    "try { $t = $p.StartTime } catch { $t = $null }",
    `if ($null -eq $t) { $t = (Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CreationDate }`,
    "if ($null -eq $t) { exit 4 }",
    "[Console]::Out.Write('ticks:' + $t.ToUniversalTime().Ticks)",
    "} catch { exit 4 }",
  ].join("\n");
}

function probeWindowsStartTime(script) {
  const systemRoot = process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows";
  const powershell = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  let output;
  try {
    output = execFileSync(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 30_000,
      windowsHide: true,
    }).trim();
  } catch {
    return undefined;
  }
  if (output === "absent") return null;
  const ticks = /^ticks:(\d+)$/.exec(output);
  return ticks ? (BigInt(ticks[1]) / 10n).toString() : undefined;
}

/**
 * Start time of a process, as an opaque string compared for equality only.
 * Returns null when no such process exists and undefined when it exists but
 * cannot be inspected (the caller then never displaces it).
 *
 * Windows: kernel creation time from System.Diagnostics.Process.StartTime via
 * the in-box Windows PowerShell (no WMI round trip, no wmic, which current
 * Windows removed). Win32_Process.CreationDate is used only when the process
 * denies query access. Both are truncated to microseconds so they compare.
 * macOS and other POSIX: `ps -o lstart=` in the C locale and UTC (second
 * precision). Linux: /proc/<pid>/stat field 22 (clock ticks since boot).
 */
export function processStartTime(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === "win32") return probeWindowsStartTime(windowsStartTimeScript(pid));
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return /^\d+$/.test(fields[19] ?? "") ? fields[19] : undefined;
    } catch (error) {
      return error?.code === "ENOENT" ? null : undefined;
    }
  }
  try {
    const started = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 30_000,
    }).trim().replace(/\s+/g, " ");
    return started || null;
  } catch (error) {
    return error?.status === 1 ? null : undefined;
  }
}

let selfStartTime;
function currentProcessStartTime() {
  if (selfStartTime === undefined) selfStartTime = processStartTime(process.pid) ?? null;
  return selfStartTime ?? undefined;
}

function pidIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

/** "live" | "dead" for a lock or mutex record. Unknown identity counts as live. */
function ownerState(record, inspectStartTime = processStartTime) {
  if (!pidIsAlive(record.pid)) return "dead";
  // A record without a start time (written before identity was recorded)
  // cannot be told apart from a recycled PID, so it is never displaced.
  if (record.processStartTime === undefined) return "live";
  const current = record.pid === process.pid ? currentProcessStartTime() : inspectStartTime(record.pid);
  if (current === null) return "dead";
  if (current === undefined) return "live";
  return current === record.processStartTime ? "live" : "dead";
}

function ownerRecord(operation) {
  const startTime = currentProcessStartTime();
  return {
    schemaVersion: 1,
    pid: process.pid,
    nonce: randomBytes(16).toString("hex"),
    startedAt: new Date().toISOString(),
    operation,
    ...(startTime === undefined ? {} : { processStartTime: startTime }),
  };
}

/** Read a lock or mutex record; null when it vanished or changed under us. */
function readRecord(path) {
  let before;
  try {
    before = lstatSync(path);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  if (!before.isFile() || before.isSymbolicLink()) throw new Error(`Desktop build lock is not a regular file: ${path}`);
  if (before.size > RECORD_LIMIT) throw new Error(`Desktop build lock is invalid: ${path}`);
  let text;
  let after;
  try {
    text = readFileSync(path, "utf8");
    after = lstatSync(path);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  if (!sameFile(before, after)) return null;
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`Desktop build lock is invalid: ${path}`);
  }
  if (
    value?.schemaVersion !== 1
    || !Number.isInteger(value.pid)
    || value.pid <= 0
    || !/^[a-f0-9]{32}$/.test(value.nonce ?? "")
    || Number.isNaN(Date.parse(value.startedAt ?? ""))
    || (value.processStartTime !== undefined && typeof value.processStartTime !== "string")
  ) {
    throw new Error(`Desktop build lock is invalid: ${path}`);
  }
  return { value, stat: after };
}

function writeDurably(path, text, flags) {
  const descriptor = openSync(path, flags, 0o600);
  try {
    writeFileSync(descriptor, text, "utf8");
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function privateRecordPath(path, record) {
  return `${path}.${record.nonce}.tmp`;
}

/** Best effort: the private copy is garbage once publication succeeded or failed. */
function discardPrivateRecord(temporary) {
  try {
    unlinkSync(temporary);
  } catch {
    // A scanner holding the file must not turn a published lock into a failure.
  }
}

/**
 * Publish a complete record at `path`; throws EEXIST when the name is taken.
 * Publication is link() only: a filesystem without hard links is refused
 * rather than exposing a half-written record through a non-atomic write.
 * The identity (dev/ino) is read from the private record BEFORE the link, so
 * nothing fallible runs once the lock is published.
 */
function publishRecord(path, record) {
  const temporary = privateRecordPath(path, record);
  try {
    writeDurably(temporary, `${JSON.stringify(record)}\n`, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL);
    const identity = lstatSync(temporary);
    try {
      linkSync(temporary, path);
    } catch (error) {
      // Fail closed either way, but name the likely cause: permissions and
      // security software also make link() fail on NTFS/APFS.
      if (UNSUPPORTED_LINK.has(error?.code)) {
        throw new Error(
          `Desktop build lock cannot be published atomically here (${error.code}: this filesystem does not support hard links): ${path}.`
          + " Keep the shell cache on a local filesystem that supports hard links (NTFS, APFS, ext4).",
          { cause: error },
        );
      }
      if (DENIED_LINK.has(error?.code)) {
        throw new Error(
          `Desktop build lock could not be published (${error.code}: hard-link creation was denied): ${path}.`
          + " Check permissions on the shell cache's parent directory and whether security software"
          + " (antivirus, Controlled Folder Access) is blocking it, then retry; move the cache only if the"
          + " filesystem itself cannot create hard links.",
          { cause: error },
        );
      }
      throw error;
    }
    // A hard link shares the private record's dev/ino.
    return identity;
  } finally {
    discardPrivateRecord(temporary);
  }
}

/** Remove `path` only while it is still exactly `expected` (nonce and dev/ino). */
function removeExact(path, expected) {
  const current = readRecord(path);
  if (current && current.value.nonce === expected.value.nonce && sameFile(current.stat, expected.stat)) {
    ignoreMissing(() => unlinkSync(path));
  }
}

/**
 * Remove our own lock, retrying transient errors (a scanner holding the file).
 * Returns only once the lock is gone or no longer ours; throws otherwise so the
 * caller can retry the release.
 */
function removeOwned(path, owned) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      removeExact(path, owned);
      return;
    } catch (error) {
      if (!RETRYABLE_RELEASE.has(error?.code) || attempt >= RELEASE_ATTEMPTS) {
        throw new Error(
          `Desktop build lock could not be released (${error?.code ?? error?.message}) after ${attempt} attempt(s): ${path}.`
          + " Retry the release; if this build has finished and the file remains, delete it by hand.",
          { cause: error },
        );
      }
      pause(Math.min(25 * attempt, 200));
    }
  }
}

/** Remove a stale lock under the reclaim mutex. Returns "busy" when another live process holds the mutex. */
function reclaimStale(lockPath, stale, inspectStartTime) {
  const mutexPath = `${lockPath}.reclaim`;
  const mine = ownerRecord("reclaim");
  let mutex;
  try {
    mutex = { value: mine, stat: publishRecord(mutexPath, mine) };
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    const holder = readRecord(mutexPath);
    if (!holder) return "retry";
    if (ownerState(holder.value, inspectStartTime) === "live") return "busy";
    // A holder that released and exited between the two reads is not abandonment.
    const still = readRecord(mutexPath);
    if (!still || still.value.nonce !== holder.value.nonce || !sameFile(still.stat, holder.stat)) return "retry";
    const { pid, operation, startedAt } = holder.value;
    throw new Error(
      `Desktop build lock recovery was abandoned: ${mutexPath} was left by PID ${pid}`
      + `${operation ? ` (${operation})` : ""} at ${startedAt}, which is no longer running.`
      + " It is never removed automatically. Confirm that no desktop prepare, staging, install or package"
      + ` is running for this cache, then delete ${mutexPath} and retry.`,
    );
  }
  try {
    removeExact(lockPath, stale);
  } finally {
    removeOwned(mutexPath, mutex);
  }
  return "retry";
}

/**
 * `options.inspectStartTime` is an explicit test injection replacing the start-time
 * lookup for other processes; production never passes it.
 */
export function acquireDesktopBuildLock(cacheDir, operation, options = {}) {
  const inspectStartTime = options.inspectStartTime ?? processStartTime;
  const lockPath = desktopBuildLockPath(cacheDir);
  mkdirSync(dirname(lockPath), { recursive: true });
  let busy = null;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const record = ownerRecord(operation);
    let stat;
    try {
      stat = publishRecord(lockPath, record);
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const existing = readRecord(lockPath);
      if (!existing) continue;
      if (ownerState(existing.value, inspectStartTime) === "live") {
        const what = existing.value.operation ? ` ${existing.value.operation}` : "";
        throw new Error(`Desktop build is already running (PID ${existing.value.pid}${what}); lock: ${lockPath}`);
      }
      if (reclaimStale(lockPath, existing, inspectStartTime) === "busy") {
        busy = existing.value.pid;
        pause(BUSY_WAIT_MS);
      }
      continue;
    }
    const owned = { value: record, stat };
    let released = false;
    return {
      lockPath,
      owns() {
        if (released) return false;
        const current = readRecord(lockPath);
        return Boolean(current && current.value.nonce === record.nonce && sameFile(current.stat, stat));
      },
      /** Idempotent once it succeeded; a failed release leaves the handle owning the lock so it can be retried. */
      release() {
        if (released) return;
        removeOwned(lockPath, owned);
        released = true;
        discardPrivateRecord(privateRecordPath(lockPath, record));
      },
    };
  }
  throw new Error(
    busy === null
      ? `Desktop build lock could not be acquired after repeated contention: ${lockPath}`
      : `Desktop build is already running (another process is recovering the stale lock of PID ${busy}); lock: ${lockPath}`,
  );
}

/**
 * Run `action(lock)` while owning the cache lock. A caller that already owns it
 * (packaging calls install, install calls staging) passes its handle instead of
 * acquiring a second time; the handle must be for this exact cache and still owned.
 */
export function withDesktopBuildLock(cacheDir, operation, heldLock, action) {
  const lockPath = desktopBuildLockPath(cacheDir);
  if (heldLock) {
    if (heldLock.lockPath !== lockPath || !heldLock.owns()) {
      throw new Error(`The supplied desktop build lock does not own ${lockPath}.`);
    }
    return action(heldLock);
  }
  const lock = acquireDesktopBuildLock(cacheDir, operation);
  try {
    return action(lock);
  } finally {
    lock.release();
  }
}

export const __testUtils = { probeWindowsStartTime, windowsStartTimeScript };
