import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, join, resolve } from "node:path";

const USERNAME = /^qdevbot-release-[a-z0-9](?:[a-z0-9-]{6,62}[a-z0-9])$/;
const SHA256 = /^[a-f0-9]{64}$/;

function processTable() {
  if (process.platform === "win32") {
    const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
    if (!systemRoot) throw new Error("SystemRoot is required for Windows disposable-session evidence");
    const powershell = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const script = [
      "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
      "$rows = foreach ($process in Get-CimInstance Win32_Process) {",
      "  $owner = Invoke-CimMethod -InputObject $process -MethodName GetOwnerSid -ErrorAction SilentlyContinue",
      "  [pscustomobject]@{ pid = [int]$process.ProcessId; ppid = [int]$process.ParentProcessId; sid = [string]$owner.Sid; command = [string]$process.CommandLine; executable = [string]$process.ExecutablePath; sessionId = [int]$process.SessionId }",
      "}",
      "ConvertTo-Json -InputObject @($rows) -Compress -Depth 3",
    ].join("\n");
    const output = execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    }).trim();
    const parsed = JSON.parse(output || "[]");
    if (!Array.isArray(parsed)) throw new Error("Windows disposable-session process inventory is invalid");
    return parsed;
  }
  const output = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,uid=,command="], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  return output.split("\n").flatMap((line) => {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+([\s\S]+)$/);
    return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), uid: Number(match[3]), command: match[4] }] : [];
  });
}

function windowsSystemObservation(attestationPath) {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  if (!systemRoot) throw new Error("SystemRoot is required for Windows disposable-session evidence");
  const powershell = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = String.raw`
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$session = [Diagnostics.Process]::GetCurrentProcess().SessionId
$shells = foreach ($candidate in Get-CimInstance Win32_Process -Filter "Name='explorer.exe'") {
  $owner = Invoke-CimMethod -InputObject $candidate -MethodName GetOwnerSid -ErrorAction SilentlyContinue
  if ([string]$owner.Sid -eq $identity.User.Value -and [int]$candidate.SessionId -eq $session) { [int]$candidate.ProcessId }
}
$acl = Get-Acl -LiteralPath $env:QDEVBOT_DISPOSABLE_MARKER
$rules = foreach ($rule in $acl.Access) {
  [pscustomobject]@{ sid = $rule.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value; type = [string]$rule.AccessControlType; rights = [string]$rule.FileSystemRights }
}
[pscustomobject]@{
  sid = $identity.User.Value
  username = $identity.Name
  profileHome = [Environment]::GetFolderPath([Environment+SpecialFolder]::UserProfile)
  sessionId = $session
  shellPids = @($shells)
  bootIdentity = (Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToString('o')
  markerSecurity = [pscustomobject]@{
    ownerSid = $acl.Owner | ForEach-Object { (New-Object Security.Principal.NTAccount($_)).Translate([Security.Principal.SecurityIdentifier]).Value }
    protected = [bool]$acl.AreAccessRulesProtected
    rules = @($rules)
  }
} | ConvertTo-Json -Compress -Depth 5
`;
  const output = execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    env: { ...process.env, QDEVBOT_DISPOSABLE_MARKER: resolve(attestationPath) },
    maxBuffer: 16 * 1024 * 1024,
  }).trim();
  const value = JSON.parse(output);
  return {
    platform: "win32",
    ...value,
    effectiveHome: process.env.USERPROFILE ?? value.profileHome,
    roamingAppData: process.env.APPDATA ?? join(value.profileHome, "AppData", "Roaming"),
    localAppData: process.env.LOCALAPPDATA ?? join(value.profileHome, "AppData", "Local"),
    processes: processTable(),
  };
}

function systemObservation(attestationPath) {
  if (process.platform === "win32") return windowsSystemObservation(attestationPath);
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

function regularPrivateFile(path, observed, label) {
  const info = lstatSync(path);
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error(`${label} must be a current-user private regular file, never a symlink`);
  }
  if (observed.platform !== "win32" && (info.uid !== observed.uid || (info.mode & 0o777) !== 0o600)) {
    throw new Error(`${label} must be a current-user mode-0600 regular file, never a symlink`);
  }
  if (observed.platform === "win32") {
    const security = observed.markerSecurity;
    const allowed = new Set([observed.sid, "S-1-5-18", "S-1-5-32-544"]);
    if (!security || security.ownerSid !== observed.sid || security.protected !== true || !Array.isArray(security.rules)
      || security.rules.some((rule) => rule.type === "Allow" && !allowed.has(rule.sid))) {
      throw new Error(`${label} must have a protected current-user Windows ACL`);
    }
  }
  return realpathSync(path);
}

export function verifyDisposableGuiSession({ attestationPath, executable, observed = systemObservation(attestationPath) }) {
  if (!new Set(["darwin", "win32"]).has(observed.platform)) throw new Error("cold native URL evidence requires macOS or Windows");
  if (observed.platform === "win32") return verifyDisposableWindowsSession({ attestationPath, executable, observed });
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
  const markerPath = regularPrivateFile(requiredMarker, observed, "disposable-session attestation");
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

function verifyDisposableWindowsSession({ attestationPath, executable, observed }) {
  if (typeof observed.sid !== "string" || !/^S-1-(?:\d+-)+\d+$/.test(observed.sid)) {
    throw new Error("disposable Windows user must have a valid SID");
  }
  if (typeof observed.username !== "string" || !observed.username.includes("\\")) {
    throw new Error("disposable Windows user identity is invalid");
  }
  if (!Number.isSafeInteger(observed.sessionId) || observed.sessionId <= 0 || !Array.isArray(observed.shellPids) || observed.shellPids.length !== 1) {
    throw new Error("disposable Windows user must own exactly one interactive Explorer GUI session");
  }
  const requestedHome = resolve(observed.effectiveHome);
  const profileHome = resolve(observed.profileHome);
  const homeInfo = lstatSync(requestedHome);
  if (homeInfo.isSymbolicLink() || !homeInfo.isDirectory()) throw new Error("disposable Windows profile must be a real directory");
  const home = realpathSync(requestedHome);
  if (realpathSync(profileHome).toLowerCase() !== home.toLowerCase()) {
    throw new Error("effective USERPROFILE and Windows profile must identify the same directory");
  }
  const requiredMarker = join(home, ".qdevbot-disposable-session.json");
  if (resolve(attestationPath || "") !== requiredMarker) throw new Error(`disposable-session attestation must be ${requiredMarker}`);
  const markerPath = regularPrivateFile(requiredMarker, observed, "disposable-session attestation");
  const bytes = readFileSync(markerPath);
  let marker;
  try { marker = JSON.parse(bytes.toString("utf8")); }
  catch { throw new Error("disposable-session attestation is invalid JSON"); }
  if (marker.schemaVersion !== 1 || marker.kind !== "qdevbot-disposable-windows-gui-session" || marker.purpose !== "qdevbot-native-cold-launch") {
    throw new Error("disposable-session attestation identity is invalid");
  }
  if (marker.sid !== observed.sid || marker.username !== observed.username || resolve(marker.home ?? "").toLowerCase() !== home.toLowerCase()
    || marker.sessionId !== observed.sessionId || marker.shellPid !== observed.shellPids[0]) {
    throw new Error("disposable-session attestation does not bind the current Windows user, profile, and GUI session");
  }
  if (typeof marker.nonce !== "string" || !SHA256.test(marker.nonce)) throw new Error("disposable-session attestation nonce must be 256-bit");
  if (marker.bootIdentity !== observed.bootIdentity) throw new Error("disposable-session attestation is stale for another Windows boot");
  const createdAt = Date.parse(marker.createdAt ?? "");
  if (!Number.isFinite(createdAt) || createdAt > Date.now() + 60_000 || Date.now() - createdAt > 24 * 60 * 60 * 1_000) {
    throw new Error("disposable-session attestation must be created within the current 24-hour release window");
  }

  const appExecutable = realpathSync(resolve(executable)).toLowerCase();
  const existing = observed.processes.filter((row) => row.sid === observed.sid && row.sessionId === observed.sessionId && (
    String(row.executable ?? "").toLowerCase() === appExecutable
      || String(row.command ?? "").toLowerCase() === appExecutable
      || String(row.command ?? "").toLowerCase().startsWith(`"${appExecutable}" `)
  ));
  if (existing.length !== 0) throw new Error(`cold native URL precondition requires zero existing packaged-app processes; found ${existing.length}`);
  const roaming = observed.roamingAppData ?? join(home, "AppData", "Roaming");
  const local = observed.localAppData ?? join(home, "AppData", "Local");
  const forbiddenState = [
    join(home, ".qdevbot"),
    join(roaming, "QDevBot Desktop"),
    join(roaming, "qdevbot-desktop"),
    join(local, "QDevBot Desktop"),
    join(local, "qdevbot-desktop"),
  ].filter(existsSync);
  if (forbiddenState.length !== 0) throw new Error(`disposable Windows session is not clean; pre-existing state: ${forbiddenState.join(", ")}`);
  return {
    schemaVersion: 1,
    kind: marker.kind,
    username: observed.username,
    currentUserSid: observed.sid,
    home,
    sessionId: observed.sessionId,
    shellPid: observed.shellPids[0],
    bootIdentity: observed.bootIdentity,
    attestationPath: markerPath,
    attestationSha256: createHash("sha256").update(bytes).digest("hex"),
    initialPackageProcessPids: [],
    initialPackageWindowCount: 0,
    initialStatePaths: [],
  };
}

export const verifyDisposableMacOsSession = verifyDisposableGuiSession;
