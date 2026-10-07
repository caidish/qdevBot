import { execFileSync, spawn } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  rmSync,
  statSync,
  type Stats,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import { _electron as electron, expect, test as base, type ElectronApplication, type Frame, type Page } from "@playwright/test";
import { discoverNestedJupyterLabFrame, discoverPrimaryWorkbenchFrame } from "./frame-discovery.js";
import { startReleaseModelFixture, type ReleaseModelFixture } from "./model-fixture.js";
import { terminateManagedJupyterServer } from "./native-faults.js";
import { isolatedExecutablePath, platformSystemEnvironment, windowsSystemExecutable } from "../../../src/desktop/platform-filesystem.js";

type NativeFixtures = {
  appWindow: Page;
  qdevbotWebview: Frame;
  jupyterLabFrame: Frame;
  nativeApp: ElectronApplication;
  releaseHome: string;
  releaseModel: ReleaseModelFixture | null;
};

const RUNTIME_INJECTION_ENVIRONMENT = /^(?:NODE_OPTIONS|NODE_PATH|PYTHONPATH|PYTHONHOME|CONDA_PREFIX|VIRTUAL_ENV|INSTRMCP_PATH|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_INSERT_LIBRARIES|DYLD_LIBRARY_PATH|RUBYOPT|ELECTRON_RUN_AS_NODE)$/i;
const SENSITIVE_ENVIRONMENT_NAME = /(?:API[_-]?KEY|BASE[_-]?URL|TOKEN|SECRET|AUTHORIZATION|CREDENTIAL|PASS(?:WORD|PHRASE)|PRIVATE[_-]?KEY|PFX)/i;

/**
 * Whether anyone but the owner can reach this path. Always false on Windows,
 * which reports 0666 for files and 0777 for directories whatever their real
 * ACL says, so a POSIX bit test there rejects correctly written private state
 * — which is exactly how the release fixtures failed in teardown.
 */
function readableByOthers(info: Stats): boolean {
  return process.platform !== "win32" && (info.mode & 0o077) !== 0;
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required by the native release harness`);
  return value;
}

export function packagedExecutable(): string {
  const appPath = packagedApplicationPath();
  if (process.platform === "win32") return packagedWindowsExecutable(appPath);
  const macOSDirectory = realpathSync(resolve(appPath, "Contents/MacOS"));
  if (!isInside(appPath, macOSDirectory)) throw new Error(`Packaged MacOS directory escapes its .app: ${macOSDirectory}`);
  const candidates = readdirSync(macOSDirectory)
    .map((name) => resolve(macOSDirectory, name))
    .filter((path) => {
      const info = lstatSync(path);
      return info.isFile() && !info.isSymbolicLink() && !/helper/i.test(basename(path));
    });
  if (candidates.length !== 1) throw new Error(`Expected one packaged app executable, found ${candidates.length}`);
  const executable = realpathSync(candidates[0]);
  if (!isInside(appPath, executable)) throw new Error(`Packaged executable escapes its .app: ${executable}`);
  accessSync(executable, constants.X_OK);
  return executable;
}

/**
 * The packaged Windows executable. There is no Contents/MacOS to scan and the
 * package directory holds several executables, so the name comes from the
 * product manifest the package itself ships rather than from elimination. X_OK
 * is not asserted: Windows decides executability by extension, and accessSync
 * reports every readable file as executable there.
 */
function packagedWindowsExecutable(appPath: string): string {
  const product = JSON.parse(readFileSync(packagedProductManifestPath(appPath), "utf8"));
  if (typeof product.nameLong !== "string" || product.nameLong.length === 0) {
    throw new Error("Packaged product.json has no usable nameLong");
  }
  const executable = realpathSync(resolve(appPath, `${product.nameLong}.exe`));
  if (!isInside(appPath, executable)) {
    throw new Error(`Packaged executable escapes its application directory: ${executable}`);
  }
  const info = lstatSync(executable);
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new Error(`Packaged executable is not a regular file: ${executable}`);
  }
  return executable;
}

export function packagedApplicationPath(): string {
  const path = realpathSync(resolve(requireEnv("QDEVBOT_DESKTOP_APP_PATH")));
  if (!statSync(path).isDirectory()) {
    throw new Error(`QDEVBOT_DESKTOP_APP_PATH must name the packaged application directory: ${path}`);
  }
  // A macOS package announces itself with the .app suffix. A Windows package is
  // an ordinary directory, so the marker is the product manifest it ships —
  // which is also the only place the executable's name is recorded.
  const marker = process.platform === "win32"
    ? existsSync(packagedProductManifestPath(path))
    : path.endsWith(".app");
  if (!marker) throw new Error(`QDEVBOT_DESKTOP_APP_PATH must name the real packaged application: ${path}`);
  return path;
}

function packagedProductManifestPath(appPath: string): string {
  return resolve(appPath, "resources", "app", "product.json");
}

/**
 * Where a package keeps its resources. macOS nests them inside the bundle at
 * Contents/Resources; a Windows package puts them at resources/ beside the
 * executable. Eight release oracles spelled the macOS path out directly, which
 * is why none of them could run on Windows even once the launcher worked.
 *
 * Takes the package path so the oracles that copy a package into a scratch
 * directory and inspect the copy can use it too.
 */
export function packagedResourcesPath(appPath: string): string {
  return process.platform === "darwin"
    ? resolve(appPath, "Contents", "Resources")
    : resolve(appPath, "resources");
}

/** The Code - OSS application root inside a package. */
export function packagedAppRoot(appPath: string): string {
  return resolve(packagedResourcesPath(appPath), "app");
}

export function rejectDevelopmentWindow(page: Page) {
  const url = page.url();
  if (/localhost|127\.0\.0\.1|vite|\/desktop\/webview\/(?:src|dist)/i.test(url)) {
    throw new Error(`Release test attached to a development/demo window: ${url}`);
  }
}

function isInside(root: string, candidate: string): boolean {
  const back = relative(root, candidate);
  return back !== "" && back !== ".." && !back.startsWith(`..${sep}`) && !back.startsWith(sep);
}

function assertCurrentUser(path: string, label: string): void {
  if (typeof process.getuid === "function" && lstatSync(path).uid !== process.getuid()) {
    throw new Error(`${label} must be owned by the current user: ${path}`);
  }
}

function validatedReleaseHome(releaseHome: string): string {
  const requested = resolve(releaseHome);
  const temporaryRoot = realpathSync(tmpdir());
  const info = lstatSync(requested);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`Release HOME must be a real directory, never a symlink: ${requested}`);
  }
  assertCurrentUser(requested, "Release HOME");
  const home = realpathSync(requested);
  if (!isInside(temporaryRoot, home) || !basename(home).startsWith("qdevbot-release-home-")) {
    throw new Error(`Refusing release HOME outside the harness-owned temporary boundary: ${requested}`);
  }
  return home;
}

function validatedOwnedDirectory(path: string, home: string, label: string): string {
  const info = lstatSync(path);
  if (info.isSymbolicLink() || !info.isDirectory() || readableByOthers(info)) {
    throw new Error(`${label} must be a private real directory, never a symlink: ${path}`);
  }
  assertCurrentUser(path, label);
  const real = realpathSync(path);
  if (!isInside(home, real)) throw new Error(`${label} escapes the isolated release HOME: ${path}`);
  return real;
}

export type IsolatedSupervisorProcess = {
  pid: number;
  command: string;
};

/** Reads the daemon attestation without using a product RPC and fails closed on any ownership ambiguity. */
/**
 * Owner and command line for a live process, or null when it is already gone.
 *
 * POSIX gets both from one ps call. Windows keeps them apart — the command line
 * on Win32_Process, the owner behind that class's GetOwner method — so both are
 * fetched through CIM and returned in the same shape the caller already used.
 */
type AttestedProcess = {
  ownedByCurrentUser: boolean;
  command: string;
  executablePath?: string;
};

function attestedProcess(pid: number): AttestedProcess | null {
  if (process.platform === "win32") {
    const script = [
      // PowerShell writes stdout in the console code page, and this host's
      // machine name is not ASCII, so the default encoding turned the owner
      // into mojibake that could never match.
      "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
      `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue`,
      "if (-not $p) { exit 3 }",
      // Compare SIDs, not names. A SID is ASCII and locale-independent, and it
      // is the identity Windows actually authorises against; domain\\user is a
      // display form that varies with language and can be ambiguous.
      "try { $owner = Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid -ErrorAction Stop } catch {",
      `  $remaining = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue`,
      "  if (-not $remaining) { exit 3 }",
      "  throw",
      "}",
      "$sid = $owner.Sid",
      "$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
      "[pscustomobject]@{ owned = ($sid -eq $me); command = $p.CommandLine; executable = $p.ExecutablePath } | ConvertTo-Json -Compress",
    ].join("; ");
    let stdout: string;
    try {
      stdout = execFileSync(
        windowsSystemExecutable("System32\\WindowsPowerShell\\v1.0\\powershell.exe"),
        ["-NoProfile", "-NonInteractive", "-Command", script],
        { encoding: "utf8" },
      );
    } catch (error) {
      // A supervisor may exit between the process lookup and GetOwnerSid. Only
      // that exact, rechecked condition means there is nothing left to clean;
      // every live-but-unattested process remains a hard failure.
      if ((error as { status?: unknown }).status === 3) return null;
      throw new Error(`Could not attest Desktop supervisor process ${pid}`);
    }
    const reported = JSON.parse(stdout.trim().split(/\r?\n/).at(-1)!);
    return {
      ownedByCurrentUser: reported.owned === true,
      command: typeof reported.command === "string" ? reported.command : "",
      executablePath: typeof reported.executable === "string" ? reported.executable : undefined,
    };
  }
  let processLine: string;
  try {
    processLine = execFileSync("/bin/ps", ["-p", String(pid), "-o", "uid=", "-o", "command="], { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
  const match = processLine.match(/^(\d+)\s+([\s\S]+)$/);
  if (!match) throw new Error(`Could not attest Desktop supervisor process ${pid}`);
  return {
    ownedByCurrentUser: typeof process.getuid !== "function" || Number(match[1]) === process.getuid(),
    command: match[2],
  };
}

function attestedPackagedWindowsProcesses(expectedApplicationPath: string): Array<AttestedProcess & { pid: number }> {
  const executable = packagedWindowsExecutable(realpathSync(resolve(expectedApplicationPath)));
  const script = [
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
    "$expected = [IO.Path]::GetFullPath($env:QDEVBOT_TEST_EXECUTABLE)",
    "$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
    "$rows = @(Get-CimInstance Win32_Process -Filter \"Name='QDevBot Desktop.exe'\" -ErrorAction Stop | ForEach-Object {",
    "  if ($_.ExecutablePath -and [StringComparer]::OrdinalIgnoreCase.Equals([IO.Path]::GetFullPath($_.ExecutablePath), $expected)) {",
    "    $pidValue = [int]$_.ProcessId",
    "    $owner = Invoke-CimMethod -InputObject $_ -MethodName GetOwnerSid -ErrorAction SilentlyContinue",
    "    if ($owner) {",
    "      [pscustomobject]@{ pid = $pidValue; owned = ($owner.Sid -eq $me); command = $_.CommandLine; executable = $_.ExecutablePath }",
    "    } else {",
    "      $remaining = Get-CimInstance Win32_Process -Filter (\"ProcessId=\" + $pidValue) -ErrorAction SilentlyContinue",
    "      if ($remaining) { [pscustomobject]@{ pid = $pidValue; owned = $false; command = $_.CommandLine; executable = $_.ExecutablePath } }",
    "    }",
    "  }",
    "})",
    "ConvertTo-Json -InputObject $rows -Compress",
  ].join("; ");
  const stdout = execFileSync(
    windowsSystemExecutable("System32\\WindowsPowerShell\\v1.0\\powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      encoding: "utf8",
      env: { ...process.env, QDEVBOT_TEST_EXECUTABLE: executable },
      timeout: 15_000,
    },
  );
  const reported: unknown = JSON.parse(stdout.trim().split(/\r?\n/).at(-1)!);
  if (!Array.isArray(reported)) throw new Error("Packaged Windows process attestation did not return an array");
  return reported.map((entry: unknown) => {
    if (!entry || typeof entry !== "object") throw new Error("Packaged Windows process attestation returned an invalid row");
    const row = entry as Record<string, unknown>;
    if (!Number.isSafeInteger(row.pid) || Number(row.pid) <= 1
      || typeof row.command !== "string" || typeof row.executable !== "string") {
      throw new Error("Packaged Windows process attestation returned an invalid row");
    }
    return {
      pid: Number(row.pid),
      ownedByCurrentUser: row.owned === true,
      command: row.command,
      executablePath: row.executable,
    };
  });
}

async function waitForStablePackagedWindowsExit(
  expectedApplicationPath: string,
  timeoutMs: number,
  stableMs = 750,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  let zeroSince: number | null = null;
  while (Date.now() < deadline) {
    if (attestedPackagedWindowsProcesses(expectedApplicationPath).length === 0) {
      zeroSince ??= Date.now();
      if (Date.now() - zeroSince >= stableMs) return true;
    } else {
      zeroSince = null;
    }
    await delay(100);
  }
  return false;
}

function terminateAttestedPackagedWindowsProcesses(expectedApplicationPath: string): void {
  const executable = packagedWindowsExecutable(realpathSync(resolve(expectedApplicationPath)));
  const expectedExecutable = executable.toLowerCase();
  for (const processInfo of attestedPackagedWindowsProcesses(expectedApplicationPath)) {
    // Re-attest each PID immediately before taskkill so PID reuse cannot turn a
    // package-scoped cleanup into termination of an unrelated Windows process.
    const current = attestedProcess(processInfo.pid);
    if (!current) continue;
    if (!current.ownedByCurrentUser || current.executablePath?.toLowerCase() !== expectedExecutable) {
      throw new Error(`Refusing to force-close unattested packaged Electron PID ${processInfo.pid}`);
    }
    try {
      execFileSync(windowsSystemExecutable("System32\\taskkill.exe"), ["/PID", String(processInfo.pid), "/T", "/F"], {
        stdio: "ignore",
        timeout: 15_000,
      });
    } catch {
      const afterFailure = attestedProcess(processInfo.pid);
      if (afterFailure?.ownedByCurrentUser && afterFailure.executablePath?.toLowerCase() === expectedExecutable) {
        throw new Error(`Verified packaged Electron process did not terminate: ${processInfo.pid}`);
      }
    }
  }
}

export function readIsolatedSupervisorProcess(
  releaseHome: string,
  expectedApplicationPath = packagedApplicationPath(),
): IsolatedSupervisorProcess | null {
  const home = validatedReleaseHome(releaseHome);
  let parent = home;
  for (const name of [".qdevbot", "runtime", "desktop-supervisor"]) {
    const path = join(parent, name);
    if (!existsSync(path)) return null;
    parent = validatedOwnedDirectory(path, home, `Desktop supervisor ${name} directory`);
  }
  const pidPath = join(parent, "qdevbot-desktop.pid");
  if (!existsSync(pidPath)) return null;
  const info = lstatSync(pidPath);
  if (info.isSymbolicLink() || !info.isFile() || info.size > 32 || readableByOthers(info)) {
    throw new Error(`Desktop supervisor PID attestation must be a private regular file: ${pidPath}`);
  }
  assertCurrentUser(pidPath, "Desktop supervisor PID attestation");
  const realPidPath = realpathSync(pidPath);
  if (!isInside(parent, realPidPath)) throw new Error(`Desktop supervisor PID attestation escapes its runtime directory: ${pidPath}`);
  const rawPid = readFileSync(realPidPath, "utf8");
  if (!/^[1-9]\d*\n?$/.test(rawPid)) throw new Error(`Desktop supervisor PID attestation is invalid: ${pidPath}`);
  const pid = Number(rawPid.trim());
  if (!Number.isSafeInteger(pid) || pid === process.pid) throw new Error(`Refusing unsafe Desktop supervisor PID: ${pid}`);

  const attested = attestedProcess(pid);
  if (!attested) return null;
  if (!attested.ownedByCurrentUser) {
    throw new Error(`Desktop supervisor process ${pid} is not owned by the current user`);
  }
  const command = attested.command;
  const appRoot = realpathSync(resolve(expectedApplicationPath));
  // macOS reports the executable inside the .app unquoted; Windows reports the
  // package's exe quoted, because its path contains spaces.
  const insidePackage = process.platform === "win32"
    ? command.startsWith(`"${appRoot}\\`) || command.startsWith(`${appRoot}\\`)
    : appRoot.endsWith(".app") && command.startsWith(`${appRoot}/`);
  if (!insidePackage || !command.includes("--mode desktop-supervisor")) {
    throw new Error(`PID ${pid} is not the packaged QDevBot Desktop supervisor`);
  }
  return { pid, command };
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}

async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await delay(50);
  }
  return false;
}

function processExists(pid: number): boolean {
  if (process.platform === "win32") {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }
  try {
    const state = execFileSync("/bin/ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8" }).trim();
    return state.length > 0 && !state.startsWith("Z");
  } catch {
    return false;
  }
}

export async function terminateIsolatedSupervisor(
  releaseHome: string,
  expectedApplicationPath = packagedApplicationPath(),
): Promise<void> {
  const supervisor = readIsolatedSupervisorProcess(releaseHome, expectedApplicationPath);
  if (!supervisor) return;
  if (process.platform === "win32") {
    try {
      execFileSync(windowsSystemExecutable("System32\\taskkill.exe"), ["/PID", String(supervisor.pid), "/T", "/F"], {
        stdio: "ignore",
        timeout: 15_000,
      });
    } catch {
      if (processExists(supervisor.pid)) {
        throw new Error(`Verified Desktop supervisor tree did not terminate: ${supervisor.pid}`);
      }
    }
    if (!await waitForExit(supervisor.pid, 5_000)) {
      throw new Error(`Verified Desktop supervisor remained live after taskkill: ${supervisor.pid}`);
    }
    return;
  }
  process.kill(supervisor.pid, "SIGTERM");
  if (await waitForExit(supervisor.pid, 10_000)) return;

  const stillOwned = readIsolatedSupervisorProcess(releaseHome, expectedApplicationPath);
  // The process can exit after waitForExit's final probe but before the PID
  // attestation is re-read. Treat that narrow race as successful cleanup while
  // continuing to fail closed if the PID is still live but no longer attested.
  if (!stillOwned && !processExists(supervisor.pid)) return;
  if (!stillOwned) {
    // A supervisor removes its private PID attestation during graceful
    // shutdown. Without that file we must not signal the PID again, but the
    // already-attested process may still need a short interval to finish
    // reaping its runtime children.
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && processExists(supervisor.pid)) await delay(50);
    if (!processExists(supervisor.pid)) return;
  }
  if (!stillOwned || stillOwned.pid !== supervisor.pid || stillOwned.command !== supervisor.command) {
    throw new Error(`Refusing to escalate termination for an unverified PID after SIGTERM: ${supervisor.pid}`);
  }
  process.kill(stillOwned.pid, "SIGKILL");
  if (!await waitForExit(stillOwned.pid, 5_000)) {
    throw new Error(`Verified Desktop supervisor did not exit after SIGKILL: ${stillOwned.pid}`);
  }
}

export async function closePackagedApplication(
  app: ElectronApplication,
  releaseHome: string,
  expectedApplicationPath = packagedApplicationPath(),
): Promise<void> {
  if (process.platform !== "win32") {
    await terminateIsolatedSupervisor(releaseHome, expectedApplicationPath);
    await app.close().catch(() => undefined);
    return;
  }

  if (app.process().exitCode !== null) {
    await terminateIsolatedSupervisor(releaseHome, expectedApplicationPath);
    if (await waitForStablePackagedWindowsExit(expectedApplicationPath, 3_000)) return;
    terminateAttestedPackagedWindowsProcesses(expectedApplicationPath);
    if (!await waitForStablePackagedWindowsExit(expectedApplicationPath, 5_000)) {
      const pids = attestedPackagedWindowsProcesses(expectedApplicationPath).map((processInfo) => processInfo.pid);
      throw new Error(`Packaged Electron processes remained live after exited-app cleanup: ${pids.join(", ")}`);
    }
    return;
  }

  const pid = await packagedMainProcessId(app);
  let closeSettled = false;
  const closing = app.close()
    .catch(() => undefined)
    .finally(() => { closeSettled = true; });

  // Shutdown and detached-supervisor startup can race. Start closing the main
  // process first, then reap any supervisor that appears while it exits.
  for (const pauseMs of [100, 500, 1_000]) {
    await delay(pauseMs);
    await terminateIsolatedSupervisor(releaseHome, expectedApplicationPath);
    if (closeSettled) break;
  }
  if (!closeSettled) await Promise.race([closing, delay(10_000)]);

  if (!closeSettled) {
    const executable = packagedWindowsExecutable(realpathSync(resolve(expectedApplicationPath)));
    const processEvidence = attestedProcess(pid);
    if (processEvidence) {
      const command = processEvidence.command.toLowerCase();
      const prefix = `"${executable}"`.toLowerCase();
      if (!processEvidence.ownedByCurrentUser || processEvidence.executablePath?.toLowerCase() !== executable.toLowerCase()
        || (command !== prefix && !command.startsWith(`${prefix} `))) {
        throw new Error(`Refusing to force-close unattested packaged Electron PID ${pid}`);
      }
      execFileSync(windowsSystemExecutable("System32\\taskkill.exe"), ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        timeout: 15_000,
      });
    }
  }
  await terminateIsolatedSupervisor(releaseHome, expectedApplicationPath);
  await Promise.race([closing, delay(5_000)]);
  if (processExists(pid)) throw new Error(`Packaged Electron process remained live after bounded close: ${pid}`);

  if (await waitForStablePackagedWindowsExit(expectedApplicationPath, 3_000)) return;
  terminateAttestedPackagedWindowsProcesses(expectedApplicationPath);
  if (!await waitForStablePackagedWindowsExit(expectedApplicationPath, 5_000)) {
    const pids = attestedPackagedWindowsProcesses(expectedApplicationPath).map((processInfo) => processInfo.pid);
    throw new Error(`Packaged Electron processes remained live after bounded close: ${pids.join(", ")}`);
  }
}

export async function packagedMainProcessId(app: ElectronApplication): Promise<number> {
  const pid = process.platform === "win32"
    ? await app.evaluate(() => process.pid)
    : app.process().pid;
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error(`Packaged Electron main process has an unsafe PID: ${pid}`);
  if (process.platform === "win32") {
    const expectedExecutable = packagedExecutable().toLowerCase();
    const evidence = attestedProcess(pid);
    if (!evidence?.ownedByCurrentUser || evidence.executablePath?.toLowerCase() !== expectedExecutable) {
      throw new Error(`Packaged Electron main process PID ${pid} failed executable and owner attestation`);
    }
  }
  return pid;
}

export async function launchPackagedApplication(
  releaseHome: string,
  extraArguments: string[] = [],
  options: { testSimulatedSafetyBarrier?: boolean } = {},
): Promise<ElectronApplication> {
  releaseHome = validatedReleaseHome(releaseHome);
  const executablePath = packagedExecutable();
  if (!existsSync(executablePath)) throw new Error(`Packaged executable does not exist: ${executablePath}`);
  // Code OSS includes this path in its macOS IPC socket name, which is capped
  // at 103 bytes. Keep the release-HOME boundary while leaving room for the
  // randomized parent path and socket suffix.
  const userDataDirectory = resolve(releaseHome, "u");
  mkdirSync(userDataDirectory, { recursive: true, mode: 0o700 });
  const appEnvironment = releaseApplicationEnvironment(releaseHome, executablePath);
  if (options.testSimulatedSafetyBarrier) {
    const barrierDirectory = releaseSafetyTestBarrierDirectory(releaseHome);
    mkdirSync(barrierDirectory, { recursive: true, mode: 0o700 });
    appEnvironment.QDEVBOT_RELEASE_TEST_SIMULATED_SAFETY_BARRIER = barrierDirectory;
  }
  return electron.launch({
    executablePath,
    env: appEnvironment,
    args: [`--user-data-dir=${userDataDirectory}`, "--disable-updates", ...extraArguments],
  });
}

export function releaseSafetyTestBarrierDirectory(releaseHome: string): string {
  return join(validatedReleaseHome(releaseHome), ".qdevbot", "release-test-simulated-safety-barrier");
}

export function releaseApplicationEnvironment(releaseHome: string, executablePath: string): Record<string, string> {
  const appEnvironment = Object.fromEntries(
    Object.entries(process.env).filter(([name, value]) => value !== undefined
      && !SENSITIVE_ENVIRONMENT_NAME.test(name)
      && !/^QDEVBOT_/i.test(name)
      && !RUNTIME_INJECTION_ENVIRONMENT.test(name)),
  ) as Record<string, string>;
  Object.assign(appEnvironment, {
    HOME: releaseHome,
    QDEVBOT_HOME: join(releaseHome, ".qdevbot"),
    TMPDIR: join(releaseHome, "tmp"),
    // The literal POSIX list this replaced left Windows without System32, so
    // the app could not resolve a single system binary. isolatedExecutablePath
    // already owns the correct minimal list for each platform.
    PATH: isolatedExecutablePath(executablePath),
    // Windows finds the profile and the system directories under its own names;
    // HOME alone would let the app write outside the release HOME. TEMP and TMP
    // are re-pinned afterwards because the helper copies them from this process.
    ...(process.platform === "win32"
      ? {
        ...platformSystemEnvironment(releaseHome),
        TEMP: join(releaseHome, "tmp"),
        TMP: join(releaseHome, "tmp"),
      }
      : {}),
  });
  return appEnvironment;
}

export async function waitForZeroWindows(nativeApp: ElectronApplication, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const visible = await nativeApp.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().filter((window) => window.isVisible()).length);
    if (visible === 0) return;
    await delay(50);
  }
  const visible = await nativeApp.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().filter((window) => window.isVisible()).length);
  throw new Error(`Packaged QDevBot still has ${visible} visible window(s) after Cmd+W`);
}

export async function reopenWindowThroughLaunchServices(
  nativeApp: ElectronApplication,
  releaseHome: string,
  options: { newApplicationInstance?: boolean } = {},
): Promise<Page> {
  releaseHome = validatedReleaseHome(releaseHome);
  const { total, visible } = await nativeApp.evaluate(({ BrowserWindow }) => {
    const windows = BrowserWindow.getAllWindows().filter((window) => !window.isDestroyed());
    return { total: windows.length, visible: windows.filter((window) => window.isVisible()).length };
  });
  if (visible !== 0) throw new Error("LaunchServices reopen requires the zero-visible-window background state");
  if (total > 1) throw new Error(`LaunchServices reopen found ${total} hidden native windows; expected at most one`);
  // BrowserWindow destruction and Playwright's Page close event are not atomic.
  // When the native window is already gone, ignore a stale non-closed Page and
  // wait for the new LaunchServices target instead of returning a dying page.
  const existing = total === 1
    ? [...nativeApp.windows()].reverse().find((candidate) => !candidate.isClosed()) ?? null
    : null;
  if (total === 1 && !existing) throw new Error("LaunchServices reopen could not resolve the hidden native window");
  const created = existing ? null : nativeApp.waitForEvent("window", { timeout: 30_000 });
  if (process.platform === "win32") {
    const executable = packagedExecutable();
    const activation = spawn(executable, [
      `--user-data-dir=${resolve(releaseHome, "u")}`,
      "--disable-updates",
      "--reuse-window",
    ], {
      env: releaseApplicationEnvironment(releaseHome, executable),
      stdio: "ignore",
    });
    await new Promise<void>((resolveActivation, rejectActivation) => {
      activation.once("spawn", resolveActivation);
      activation.once("error", rejectActivation);
    });
    // The secondary activation may remain alive until Code OSS has handed the
    // request to the existing main process. It must not block the test runner.
    activation.unref();
  } else {
    execFileSync("/usr/bin/open", [
      ...(options.newApplicationInstance === false ? [] : ["-n"]),
      packagedApplicationPath(),
      "--args",
      `--user-data-dir=${resolve(releaseHome, "u")}`,
      "--disable-updates",
    ], { stdio: "ignore" });
  }
  const page = existing ?? await created!;
  await expect.poll(() => nativeApp.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().filter((window) => window.isVisible()).length), { timeout: 30_000 }).toBe(1);
  rejectDevelopmentWindow(page);
  return page;
}

export async function openAdditionalWindowsApplicationWindow(
  nativeApp: ElectronApplication,
  releaseHome: string,
): Promise<Page> {
  if (process.platform !== "win32") throw new Error("Additional application-window activation is Windows-only.");
  releaseHome = validatedReleaseHome(releaseHome);
  const before = await nativeApp.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().filter((window) => !window.isDestroyed()).length);
  if (before !== 1) throw new Error(`Expected one QDevBot window before replacement activation; found ${before}`);

  const executable = packagedExecutable();
  const created = nativeApp.waitForEvent("window", { timeout: 30_000 });
  const activation = spawn(executable, [
    `--user-data-dir=${resolve(releaseHome, "u")}`,
    "--disable-updates",
    "--new-window",
  ], {
    env: releaseApplicationEnvironment(releaseHome, executable),
    stdio: "ignore",
  });
  await new Promise<void>((resolveActivation, rejectActivation) => {
    activation.once("spawn", resolveActivation);
    activation.once("error", rejectActivation);
  });
  activation.unref();

  const page = await created;
  await expect.poll(() => nativeApp.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().filter((window) => !window.isDestroyed()).length), { timeout: 30_000 }).toBe(2);
  rejectDevelopmentWindow(page);
  return page;
}

export const test = base.extend<NativeFixtures>({
  // Release oracles intentionally destroy windows, renderers, extension hosts,
  // kernels, and supervisors. Keep every test on a fresh app and HOME so one
  // fault boundary cannot make a later oracle pass or fail through shared state.
  releaseHome: async ({}, use) => {
    const home = mkdtempSync(join(tmpdir(), "qdevbot-release-home-"));
    mkdirSync(join(home, "tmp"), { recursive: true, mode: 0o700 });
    try {
      await use(home);
    } finally {
      await terminateIsolatedSupervisor(home);
      await terminateManagedJupyterServer(home);
      rmSync(validatedReleaseHome(home), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  },
  releaseModel: async ({ releaseHome }, use) => {
    const suite = process.env.QDEVBOT_RELEASE_SUITE;
    const kind = suite === "native-paid" ? "paid"
      : suite?.startsWith("native-simulated-") || suite === "native-accessibility" ? "deterministic"
        : null;
    const fixture = kind ? await startReleaseModelFixture(kind, releaseHome) : null;
    await use(fixture);
    await fixture?.close();
  },
  nativeApp: async ({ releaseHome, releaseModel: _releaseModel }, use, testInfo) => {
    const app = await launchPackagedApplication(releaseHome, [], {
      testSimulatedSafetyBarrier: testInfo.title.includes("WB-SAFE-PKG-04"),
    });
    try {
      await use(app);
    } finally {
      await closePackagedApplication(app, releaseHome);
    }
  },
  appWindow: async ({ nativeApp }, use) => {
    const page = await nativeApp.firstWindow();
    rejectDevelopmentWindow(page);
    page.on("domcontentloaded", () => rejectDevelopmentWindow(page));
    await use(page);
  },
  qdevbotWebview: async ({ appWindow }, use) => {
    rejectDevelopmentWindow(appWindow);
    await use(await discoverPrimaryWorkbenchFrame(appWindow));
  },
  jupyterLabFrame: async ({ qdevbotWebview }, use) => {
    await use(await discoverNestedJupyterLabFrame(qdevbotWebview, { timeoutMs: 90_000 }));
  },
});

export { expect };
