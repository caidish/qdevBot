import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, join, resolve } from "node:path";

const USERNAME = /^qdevbot-release-[a-z0-9](?:[a-z0-9-]{6,62}[a-z0-9])$/;
const SHA256 = /^[a-f0-9]{64}$/;

function processTable() {
  const output = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,uid=,command="], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  return output.split("\n").flatMap((line) => {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+([\s\S]+)$/);
    return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), uid: Number(match[3]), command: match[4] }] : [];
  });
}

function systemObservation() {
  const account = userInfo();
  return {
    platform: process.platform,
    uid: typeof process.getuid === "function" ? process.getuid() : -1,
    username: account.username,
    passwdHome: account.homedir,
    effectiveHome: process.env.HOME ?? "",
    consoleUser: execFileSync("/usr/bin/stat", ["-f", "%Su", "/dev/console"], { encoding: "utf8" }).trim(),
    bootSessionUuid: execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { encoding: "utf8" }).trim().toLowerCase(),
    processes: processTable(),
  };
}

function regularPrivateFile(path, uid, label) {
  const info = lstatSync(path);
  if (info.isSymbolicLink() || !info.isFile() || info.uid !== uid || (info.mode & 0o777) !== 0o600) {
    throw new Error(`${label} must be a current-user mode-0600 regular file, never a symlink`);
  }
  return realpathSync(path);
}

export function verifyDisposableMacOsSession({ attestationPath, executable, observed = systemObservation() }) {
  if (observed.platform !== "darwin") throw new Error("cold LaunchServices evidence requires macOS");
  if (!Number.isSafeInteger(observed.uid) || observed.uid <= 500) throw new Error("disposable macOS user must have a non-system uid");
  if (!USERNAME.test(observed.username)) throw new Error("disposable macOS username must use the qdevbot-release-* release-runner namespace");
  if (observed.consoleUser !== observed.username) throw new Error("disposable macOS user must own the active GUI console session");

  const homeRequested = resolve(observed.effectiveHome);
  const passwdHomeRequested = resolve(observed.passwdHome);
  const homeInfo = lstatSync(homeRequested);
  if (homeInfo.isSymbolicLink() || !homeInfo.isDirectory() || homeInfo.uid !== observed.uid || (homeInfo.mode & 0o077) !== 0) {
    throw new Error("disposable macOS HOME must be a private current-user real directory");
  }
  const home = realpathSync(homeRequested);
  if (realpathSync(passwdHomeRequested) !== home || basename(home) !== observed.username) {
    throw new Error("effective HOME, passwd HOME, and disposable username must identify the same directory");
  }

  const requiredMarker = join(home, ".qdevbot-disposable-session.json");
  if (resolve(attestationPath || "") !== requiredMarker) throw new Error(`disposable-session attestation must be ${requiredMarker}`);
  const markerPath = regularPrivateFile(requiredMarker, observed.uid, "disposable-session attestation");
  const bytes = readFileSync(markerPath);
  let marker;
  try {
    marker = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error("disposable-session attestation is invalid JSON");
  }
  if (marker.schemaVersion !== 1 || marker.kind !== "qdevbot-disposable-macos-gui-session" || marker.purpose !== "qdevbot-native-cold-launch") {
    throw new Error("disposable-session attestation identity is invalid");
  }
  if (marker.username !== observed.username || marker.uid !== observed.uid || resolve(marker.home ?? "") !== home) {
    throw new Error("disposable-session attestation does not bind the current user and HOME");
  }
  if (typeof marker.nonce !== "string" || !SHA256.test(marker.nonce)) throw new Error("disposable-session attestation nonce must be 256-bit");
  if (String(marker.bootSessionUuid ?? "").toLowerCase() !== observed.bootSessionUuid) {
    throw new Error("disposable-session attestation is stale for another boot session");
  }
  const createdAt = Date.parse(marker.createdAt ?? "");
  if (!Number.isFinite(createdAt) || createdAt > Date.now() + 60_000 || Date.now() - createdAt > 24 * 60 * 60 * 1_000) {
    throw new Error("disposable-session attestation must be created within the current 24-hour release window");
  }

  const appExecutable = realpathSync(resolve(executable));
  const existing = observed.processes.filter((row) => row.uid === observed.uid && (row.command === appExecutable || row.command.startsWith(`${appExecutable} `)));
  if (existing.length !== 0) throw new Error(`cold LaunchServices precondition requires zero existing packaged-app processes; found ${existing.length}`);
  const forbiddenState = [
    join(home, ".qdevbot"),
    join(home, "Library", "Application Support", "QDevBot Desktop"),
    join(home, "Library", "Application Support", "qdevbot-desktop"),
  ].filter(existsSync);
  if (forbiddenState.length !== 0) throw new Error(`disposable macOS session is not clean; pre-existing state: ${forbiddenState.join(", ")}`);

  return {
    schemaVersion: 1,
    kind: marker.kind,
    username: observed.username,
    uid: observed.uid,
    home,
    consoleUser: observed.consoleUser,
    bootSessionUuid: observed.bootSessionUuid,
    attestationPath: markerPath,
    attestationSha256: createHash("sha256").update(bytes).digest("hex"),
    initialPackageProcessPids: [],
    initialPackageWindowCount: 0,
    initialStatePaths: [],
  };
}
