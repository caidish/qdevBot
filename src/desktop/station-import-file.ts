import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { basename, dirname, isAbsolute } from "node:path";
import { TextDecoder } from "node:util";
import koffi from "koffi";
import { openNoFollowSync } from "./platform-filesystem.js";
import {
  sameWindowsStableStatus,
  WindowsPinnedDirectory,
  type WindowsFileHandle,
  type WindowsHandleStatus,
} from "./windows-handle-filesystem.js";

interface PosixOpenAtApi {
  openAt: (directoryDescriptor: number, name: string, flags: number, mode: number) => number;
}

let posixOpenAtApi: PosixOpenAtApi | null = null;

function getPosixOpenAtApi(): PosixOpenAtApi {
  if (posixOpenAtApi) return posixOpenAtApi;
  if (process.platform !== "darwin" && process.platform !== "linux") {
    throw new Error("Secure Station import file access is unavailable on this platform.");
  }
  const library = koffi.load(null);
  posixOpenAtApi = {
    openAt: library.func("int openat(int, const char *, int, int)") as PosixOpenAtApi["openAt"],
  };
  return posixOpenAtApi;
}

export interface PinnedStationImportFile {
  readonly text: string;
  assertUnchanged(): void;
  close(): void;
}

function decodeStationImportText(bytes: Buffer, label: string): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${label} must be valid UTF-8 text.`);
  }
  if (text.includes("\0")) throw new Error(`${label} must not contain NUL bytes.`);
  return text;
}

function pinWindowsStationImportFile(
  path: string,
  maxBytes: number,
  label: string,
  expectedCanonicalParent?: string,
): PinnedStationImportFile {
  let canonicalParent: string;
  try {
    canonicalParent = realpathSync(dirname(path));
  } catch {
    throw new Error(`${label} parent is unavailable or unsafe.`);
  }
  if (expectedCanonicalParent !== undefined && canonicalParent !== expectedCanonicalParent) {
    throw new Error(`${label} escaped its canonical Station directory.`);
  }

  let directory: WindowsPinnedDirectory | null = null;
  let file: WindowsFileHandle | null = null;
  let before: WindowsHandleStatus | null = null;
  let closed = false;
  const name = basename(path);
  try {
    directory = WindowsPinnedDirectory.open(canonicalParent);
    file = directory.openExistingFile(name);
    if (file === null) throw new Error(`${label} is unavailable, linked, or unsafe.`);
    before = file.status();
    if (before.numberOfLinks !== 1 || before.size < 1 || before.size > maxBytes) {
      throw new Error(`${label} must be one regular file from 1 byte to ${maxBytes} bytes.`);
    }
    const text = decodeStationImportText(file.readBytes(maxBytes), label);

    const assertUnchanged = (): void => {
      if (closed || directory === null || file === null || before === null) throw new Error(`${label} pin is closed.`);
      directory.assertUnchanged();
      file.assertUnchanged(before);
      const named = directory.openExistingFile(name);
      if (named === null) throw new Error(`${label} path changed after it was pinned.`);
      try {
        if (!sameWindowsStableStatus(named.status(), before)) {
          throw new Error(`${label} path changed after it was pinned.`);
        }
      } finally {
        named.close();
      }
    };
    assertUnchanged();
    const close = (): void => {
      if (closed) return;
      closed = true;
      file?.close();
      directory?.close();
      file = null;
      directory = null;
      before = null;
    };
    return { text, assertUnchanged, close };
  } catch (error) {
    file?.close();
    directory?.close();
    if (error instanceof Error && error.message.startsWith(label)) throw error;
    throw new Error(`${label} is unavailable, linked, or unsafe.`);
  }
}

/** Pin a directory and its final regular file through openat. The returned
 * guard remains valid across asynchronous validation and can be rechecked at
 * the exact mutation/authorization boundary. */
export function pinStationImportFile(
  path: string,
  maxBytes: number,
  label: string,
  expectedCanonicalParent?: string,
): PinnedStationImportFile {
  if (!isAbsolute(path)) throw new Error(`${label} path must be absolute.`);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error(`${label} size limit is invalid.`);
  if (process.platform === "win32") {
    return pinWindowsStationImportFile(path, maxBytes, label, expectedCanonicalParent);
  }
  // Resolve the binding before the guarded section below. Its
  // platform-unavailability error does not start with `label`, so the catch
  // there would rewrite it as "linked, or unsafe" — telling a Windows user that
  // an ordinary Station file is a planted link, which is the wrong diagnosis
  // and the wrong place to look. Raising it here keeps the rewrite doing what
  // it is for: not leaking filesystem detail about a file that does exist.
  getPosixOpenAtApi();
  let canonicalParent: string;
  try {
    canonicalParent = realpathSync(dirname(path));
  } catch {
    throw new Error(`${label} parent is unavailable or unsafe.`);
  }
  if (expectedCanonicalParent !== undefined) {
    if (canonicalParent !== expectedCanonicalParent) throw new Error(`${label} escaped its canonical Station directory.`);
  }

  let directoryDescriptor: number | null = null;
  let fileDescriptor: number | null = null;
  let closed = false;
  try {
    const parentBefore = lstatSync(canonicalParent);
    if (!parentBefore.isDirectory() || parentBefore.isSymbolicLink()) throw new Error(`${label} parent is unsafe.`);
    directoryDescriptor = openNoFollowSync(canonicalParent, constants.O_RDONLY | constants.O_DIRECTORY);
    const pinnedParent = fstatSync(directoryDescriptor);
    if (
      !pinnedParent.isDirectory() || pinnedParent.dev !== parentBefore.dev || pinnedParent.ino !== parentBefore.ino ||
      pinnedParent.nlink !== parentBefore.nlink
    ) throw new Error(`${label} parent changed while it was pinned.`);
    fileDescriptor = getPosixOpenAtApi().openAt(
      directoryDescriptor,
      basename(path),
      constants.O_RDONLY | constants.O_NOFOLLOW,
      0,
    );
    if (fileDescriptor < 0) throw new Error(`${label} is unavailable, linked, or unsafe.`);
    const before = fstatSync(fileDescriptor);
    if (!before.isFile() || before.nlink !== 1 || before.size < 1 || before.size > maxBytes) {
      throw new Error(`${label} must be one regular file from 1 byte to ${maxBytes} bytes.`);
    }
    const bytes = Buffer.alloc(before.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fileDescriptor, bytes, offset, bytes.length - offset, offset);
      if (count === 0) break;
      offset += count;
    }
    if (offset !== before.size) throw new Error(`${label} changed while it was being read.`);
    const text = decodeStationImportText(bytes.subarray(0, offset), label);

    const assertUnchanged = (): void => {
      if (closed || directoryDescriptor === null || fileDescriptor === null) throw new Error(`${label} pin is closed.`);
      const parent = fstatSync(directoryDescriptor);
      let linkedParent;
      try {
        linkedParent = lstatSync(canonicalParent);
      } catch {
        throw new Error(`${label} parent changed after it was pinned.`);
      }
      if (
        !parent.isDirectory() || !linkedParent.isDirectory() || linkedParent.isSymbolicLink() ||
        parent.dev !== pinnedParent.dev || parent.ino !== pinnedParent.ino ||
        linkedParent.dev !== pinnedParent.dev || linkedParent.ino !== pinnedParent.ino ||
        parent.nlink !== pinnedParent.nlink || linkedParent.nlink !== pinnedParent.nlink
      ) throw new Error(`${label} parent changed after it was pinned.`);
      const current = fstatSync(fileDescriptor);
      if (
        !current.isFile() || current.dev !== before.dev || current.ino !== before.ino || current.nlink !== before.nlink ||
        current.size !== before.size || current.mode !== before.mode || current.uid !== before.uid ||
        current.mtimeMs !== before.mtimeMs || current.ctimeMs !== before.ctimeMs
      ) throw new Error(`${label} changed after it was pinned.`);
      const linkedDescriptor = getPosixOpenAtApi().openAt(
        directoryDescriptor,
        basename(path),
        constants.O_RDONLY | constants.O_NOFOLLOW,
        0,
      );
      if (linkedDescriptor < 0) throw new Error(`${label} path changed after it was pinned.`);
      try {
        const linked = fstatSync(linkedDescriptor);
        if (
          linked.dev !== before.dev || linked.ino !== before.ino || linked.nlink !== before.nlink ||
          linked.size !== before.size || linked.mode !== before.mode || linked.uid !== before.uid ||
          linked.mtimeMs !== before.mtimeMs || linked.ctimeMs !== before.ctimeMs
        ) throw new Error(`${label} path changed after it was pinned.`);
      } finally {
        closeSync(linkedDescriptor);
      }
    };
    assertUnchanged();
    const close = (): void => {
      if (closed) return;
      closed = true;
      if (fileDescriptor !== null) closeSync(fileDescriptor);
      if (directoryDescriptor !== null) closeSync(directoryDescriptor);
      fileDescriptor = null;
      directoryDescriptor = null;
    };
    return { text, assertUnchanged, close };
  } catch (error) {
    if (fileDescriptor !== null && fileDescriptor >= 0) closeSync(fileDescriptor);
    if (directoryDescriptor !== null) closeSync(directoryDescriptor);
    if (error instanceof Error && error.message.startsWith(label)) throw error;
    throw new Error(`${label} is unavailable, linked, or unsafe.`);
  }
}

/** One-shot compatibility wrapper for ordinary Station import. */
export function readPinnedStationImportFile(path: string, maxBytes: number, label: string): string {
  const pinned = pinStationImportFile(path, maxBytes, label);
  try {
    pinned.assertUnchanged();
    return pinned.text;
  } finally {
    pinned.close();
  }
}
