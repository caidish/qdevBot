import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  openSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Socket } from "node:net";
import { applyPrivateMode, fsyncDirectory, fsyncFile, renameReplaceSync } from "./platform-filesystem.js";

export const WINDOWS_NAMED_PIPE_KEY_FILE = "qdevbot-desktop-pipe.key";
const KEY_SCHEMA = "qdevbot.named-pipe-key/1";
const AUTH_SCHEMA = "qdevbot.named-pipe-auth/1";

export interface WindowsNamedPipeKey {
  readonly path: string;
  readonly value: Buffer;
}

export function writeWindowsNamedPipeKey(runtimeDirectory: string): WindowsNamedPipeKey {
  const path = join(runtimeDirectory, WINDOWS_NAMED_PIPE_KEY_FILE);
  if (existsSync(path)) {
    const info = lstatSync(path);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error("Desktop supervisor named-pipe key path must be a regular non-symbolic-link file.");
    }
    unlinkSync(path);
  }
  const value = randomBytes(32);
  const temporary = join(runtimeDirectory, `.qdevbot-desktop-pipe.${process.pid}.${randomBytes(12).toString("hex")}.tmp`);
  try {
    let descriptor: number | undefined;
    try {
      descriptor = openSync(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      writeFileSync(descriptor, `${KEY_SCHEMA}\n${process.pid}\n${value.toString("hex")}\n`, "utf8");
    } finally {
      if (descriptor !== undefined) closeSync(descriptor);
    }
    fsyncFile(temporary);
    applyPrivateMode(temporary, 0o600);
    renameReplaceSync(temporary, path);
    applyPrivateMode(path, 0o600);
    fsyncDirectory(runtimeDirectory);
    return { path, value };
  } catch (error) {
    if (existsSync(temporary) && !lstatSync(temporary).isSymbolicLink() && lstatSync(temporary).isFile()) {
      unlinkSync(temporary);
    }
    throw error;
  }
}

function authenticationPayload(serverPid: number, nonce: string): string {
  return `${AUTH_SCHEMA}\n${serverPid}\n${nonce}`;
}

function readAuthenticationLine(socket: Socket, timeoutMs = 2_500): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    let buffered = Buffer.alloc(0);
    const cleanup = (): void => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    };
    const fail = (error: Error): void => {
      cleanup();
      rejectPromise(error);
    };
    const onError = (error: Error): void => fail(error);
    const onClose = (): void => fail(new Error("Windows named-pipe client closed before authentication."));
    const onData = (chunk: Buffer): void => {
      buffered = Buffer.concat([buffered, chunk]);
      if (buffered.length > 4096) {
        fail(new Error("Windows named-pipe authentication evidence is oversized."));
        return;
      }
      const newline = buffered.indexOf(0x0a);
      if (newline < 0) return;
      if (newline !== buffered.length - 1) {
        fail(new Error("Windows named-pipe client sent protocol bytes before authentication."));
        return;
      }
      const line = buffered.subarray(0, newline).toString("utf8");
      cleanup();
      resolvePromise(line);
    };
    const timer = setTimeout(() => fail(new Error("Windows named-pipe client authentication timed out.")), timeoutMs);
    socket.on("data", onData);
    socket.once("error", onError);
    socket.once("close", onClose);
  });
}

/** Authenticate possession of the current supervisor's private per-process
 * key before exposing any Desktop protocol method on Windows. */
export async function authenticateWindowsNamedPipeClient(socket: Socket, key: Buffer): Promise<void> {
  const line = await readAuthenticationLine(socket);
  let evidence: { schemaVersion?: unknown; serverPid?: unknown; nonce?: unknown; mac?: unknown };
  try {
    evidence = JSON.parse(line) as typeof evidence;
  } catch {
    throw new Error("Windows named-pipe client returned invalid authentication evidence.");
  }
  if (
    evidence.schemaVersion !== AUTH_SCHEMA
    || evidence.serverPid !== process.pid
    || typeof evidence.nonce !== "string" || !/^[a-f0-9]{64}$/.test(evidence.nonce)
    || typeof evidence.mac !== "string" || !/^[a-f0-9]{64}$/.test(evidence.mac)
  ) throw new Error("Windows named-pipe client authentication identity is invalid.");
  const expected = createHmac("sha256", key)
    .update(authenticationPayload(process.pid, evidence.nonce))
    .digest();
  const observed = Buffer.from(evidence.mac, "hex");
  if (observed.length !== expected.length || !timingSafeEqual(observed, expected)) {
    throw new Error("Windows named-pipe client authentication failed.");
  }
  socket.write(`${JSON.stringify({ schemaVersion: AUTH_SCHEMA, acceptedNonce: evidence.nonce })}\n`);
}
