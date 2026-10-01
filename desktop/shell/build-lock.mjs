import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";

function sameFile(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

function readLock(lockPath) {
  const before = lstatSync(lockPath);
  if (!before.isFile() || before.isSymbolicLink()) {
    throw new Error(`Desktop build lock is not a regular file: ${lockPath}`);
  }
  if (before.size > 4096) throw new Error(`Desktop build lock is invalid: ${lockPath}`);
  const value = JSON.parse(readFileSync(lockPath, "utf8"));
  const after = lstatSync(lockPath);
  if (!sameFile(before, after)) throw new Error(`Desktop build lock changed while being read: ${lockPath}`);
  if (
    value?.schemaVersion !== 1
    || !Number.isInteger(value.pid)
    || value.pid <= 0
    || !/^[a-f0-9]{32}$/.test(value.nonce ?? "")
    || Number.isNaN(Date.parse(value.startedAt ?? ""))
  ) {
    throw new Error(`Desktop build lock is invalid: ${lockPath}`);
  }
  return { value, stat: after };
}

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

export function acquireDesktopBuildLock(cacheDir, operation) {
  const lockPath = `${resolve(cacheDir)}.build.lock`;
  mkdirSync(dirname(lockPath), { recursive: true });

  for (;;) {
    const nonce = randomBytes(16).toString("hex");
    const lock = {
      schemaVersion: 1,
      pid: process.pid,
      nonce,
      startedAt: new Date().toISOString(),
      operation,
    };
    let descriptor;
    try {
      descriptor = openSync(
        lockPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
        0o600,
      );
      writeFileSync(descriptor, `${JSON.stringify(lock)}\n`, "utf8");
      fsyncSync(descriptor);
      closeSync(descriptor);
      descriptor = undefined;
      const ownedStat = lstatSync(lockPath);
      return {
        release() {
          if (!existsSync(lockPath)) return;
          try {
            const current = readLock(lockPath);
            if (current.value.nonce === nonce && sameFile(current.stat, ownedStat)) {
              try { unlinkSync(lockPath); } catch (error) { if (error?.code !== "ENOENT") throw error; }
            }
          } catch (error) {
            if (error?.code !== "ENOENT") throw error;
          }
        },
      };
    } catch (error) {
      if (descriptor !== undefined) closeSync(descriptor);
      if (error?.code !== "EEXIST") {
        if (existsSync(lockPath)) {
          try {
            const current = readLock(lockPath);
            if (current.value.nonce === nonce) unlinkSync(lockPath);
          } catch {}
        }
        throw error;
      }

      let existing;
      try {
        existing = readLock(lockPath);
      } catch (readError) {
        if (readError?.code === "ENOENT") continue;
        throw readError;
      }
      if (processIsAlive(existing.value.pid)) {
        throw new Error(`Desktop build is already running (PID ${existing.value.pid}).`);
      }
      let current;
      try {
        current = lstatSync(lockPath);
      } catch (statError) {
        if (statError?.code === "ENOENT") continue;
        throw statError;
      }
      if (!sameFile(existing.stat, current)) {
        throw new Error(`Desktop build lock changed while being recovered: ${lockPath}`);
      }
      try {
        unlinkSync(lockPath);
      } catch (unlinkError) {
        if (unlinkError?.code === "ENOENT") continue;
        throw unlinkError;
      }
    }
  }
}
