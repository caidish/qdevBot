import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import type { ElectronApplication, Page } from "@playwright/test";
import { discoverPrimaryWorkbenchFrame, PRIMARY_ROOT_SELECTOR } from "./frame-discovery.js";
import { windowsCurrentUserSid, windowsProcessOwnerSid, windowsProcessTable } from "./windows-shell.js";

type OwnedProcess = {
  pid: number;
  ppid: number;
  owner: string;
  command: string;
  executable?: string;
};

export type OperationLedgerEntry = {
  ledgerEntryId: string;
  operationId: string;
  kind: string;
  phase: string;
  occurredAt: string;
  details?: Record<string, unknown>;
};

export type ManagedJupyterProcess = {
  pid: number;
  command: string;
  url: string;
  rootDirectory: string;
};

function currentOwner(): string {
  return process.platform === "win32" ? windowsCurrentUserSid() : String(process.getuid!());
}

function ownedByCurrentUser(candidate: OwnedProcess): boolean {
  if (process.platform === "win32") {
    try {
      return windowsProcessOwnerSid(candidate.pid) === currentOwner();
    } catch {
      return false;
    }
  }
  return candidate.owner === currentOwner();
}

function processTable(): OwnedProcess[] {
  if (process.platform === "win32") {
    return windowsProcessTable().map((row) => ({
      pid: row.pid,
      ppid: row.ppid,
      owner: row.sid,
      command: row.command,
      executable: row.executable,
    }));
  }
  const output = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,uid=,command="], { encoding: "utf8" });
  return output.split("\n").flatMap((line) => {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+([\s\S]+)$/);
    return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), owner: match[3], command: match[4] }] : [];
  });
}

function descendants(processes: OwnedProcess[], rootPid: number): OwnedProcess[] {
  const observed = new Set([rootPid]);
  const result: OwnedProcess[] = [];
  for (;;) {
    const next = processes.filter((candidate) => observed.has(candidate.ppid) && !observed.has(candidate.pid));
    if (next.length === 0) return result;
    for (const process of next) {
      observed.add(process.pid);
      result.push(process);
    }
  }
}

export function findPackagedExtensionHost(nativeApp: ElectronApplication): OwnedProcess {
  const appPid = nativeApp.process().pid;
  if (!appPid) throw new Error("Packaged QDevBot application PID is unavailable");
  const owned = descendants(processTable(), appPid).filter(ownedByCurrentUser);
  const extensionHosts = owned.filter((candidate) => {
    const packageIdentity = `${candidate.executable ?? ""} ${candidate.command}`;
    const processIdentity = process.platform === "win32"
      ? /--type=utility\b/i.test(candidate.command)
        && /--utility-sub-type=node\.mojom\.NodeService\b/i.test(candidate.command)
        && /--inspect-port=0\b/i.test(candidate.command)
      : /(?:Helper \(Plugin\)|extensionHostProcess|extension-host)/i.test(candidate.command);
    return processIdentity && /QDevBot Desktop/i.test(packageIdentity);
  });
  if (extensionHosts.length !== 1) {
    throw new Error(`Expected exactly one current-user QDevBot extension host below PID ${appPid}; found ${extensionHosts.length}`);
  }
  return extensionHosts[0];
}

export function killPackagedExtensionHost(nativeApp: ElectronApplication): number {
  const target = findPackagedExtensionHost(nativeApp);
  process.kill(target.pid, "SIGKILL");
  return target.pid;
}

export async function crashPackagedWebviewRenderer(nativeApp: ElectronApplication, page: Page): Promise<number> {
  const webAppFrame = await discoverPrimaryWorkbenchFrame(page);
  const targetUrl = webAppFrame.url();
  const target = await nativeApp.evaluate(({ BrowserWindow }, exactUrl) => {
    const windows = BrowserWindow.getAllWindows().filter((window: { isDestroyed(): boolean }) => !window.isDestroyed());
    if (windows.length !== 1) throw new Error(`Expected one QDevBot outer BrowserWindow, found ${windows.length}`);
    const outer = windows[0].webContents;
    const candidates = outer.mainFrame.framesInSubtree.filter((frame: { url: string }) => frame.url === exactUrl);
    if (candidates.length !== 1) {
      throw new Error(`Expected one exact QDevBot WebApp frame for ${exactUrl}, found ${candidates.length}`);
    }
    const frame = candidates[0];
    if (!Number.isSafeInteger(frame.osProcessId) || frame.osProcessId < 2 || frame.osProcessId === outer.mainFrame.osProcessId) {
      throw new Error(`QDevBot WebApp frame has an unsafe renderer PID: ${frame.osProcessId}`);
    }
    return { pid: frame.osProcessId, url: frame.url, frameTreeNodeId: frame.frameTreeNodeId };
  }, targetUrl);

  const appPid = nativeApp.process().pid;
  if (!appPid) throw new Error("Packaged QDevBot application PID is unavailable");
  const owned = descendants(processTable(), appPid).filter(ownedByCurrentUser);
  const targetProcess = owned.find((candidate) => candidate.pid === target.pid);
  const expectedRenderer = process.platform === "win32"
    ? /QDevBot Desktop\.exe[\s\S]*--type=renderer/i
    : /QDevBot Desktop Helper \(Renderer\)/;
  if (!targetProcess || !expectedRenderer.test(targetProcess.command)) {
    throw new Error(`Refusing to crash unverified QDevBot WebApp renderer PID ${target.pid}`);
  }
  process.kill(target.pid, "SIGKILL");
  return target.pid;
}

export async function crashPackagedOuterRenderer(nativeApp: ElectronApplication): Promise<number> {
  return nativeApp.evaluate(({ BrowserWindow }) => {
    const windows = BrowserWindow.getAllWindows().filter((window: { isDestroyed(): boolean }) => !window.isDestroyed());
    if (windows.length !== 1) throw new Error(`Expected one QDevBot outer BrowserWindow, found ${windows.length}`);
    const contents = windows[0].webContents;
    const id = contents.id;
    contents.forcefullyCrashRenderer();
    return id;
  });
}

export type NativeWorkbenchRecoveryState = {
  state: string | null;
  frameCount: number;
  stopEnabled: boolean;
  emergencyStopEnabled: boolean;
  retryVisible: boolean;
  focusedLabel: string | null;
};

export async function readNativeWorkbenchRecoveryState(nativeApp: ElectronApplication): Promise<NativeWorkbenchRecoveryState> {
  return nativeApp.evaluate(async ({ BrowserWindow }) => {
    const windows = BrowserWindow.getAllWindows().filter((window: { isDestroyed(): boolean }) => !window.isDestroyed());
    if (windows.length !== 1) throw new Error(`Expected one QDevBot outer BrowserWindow, found ${windows.length}`);
    return windows[0].webContents.mainFrame.executeJavaScript(`(() => {
      const root = document.querySelector('#qdevbot-primary-workbench');
      const stop = root?.querySelector('[data-qdevbot-native-stop]');
      const emergencyStop = root?.querySelector('[data-qdevbot-native-estop]');
      const retry = root?.querySelector('[data-qdevbot-fatal-action="Retry"]');
      const focused = document.activeElement;
      return {
        state: root?.getAttribute('data-qdevbot-state') ?? null,
        frameCount: root?.querySelectorAll(':scope > [data-qdevbot-webview-mount] > iframe.webview').length ?? 0,
        stopEnabled: stop instanceof HTMLButtonElement && !stop.disabled,
        emergencyStopEnabled: emergencyStop instanceof HTMLButtonElement && !emergencyStop.disabled,
        retryVisible: retry instanceof HTMLButtonElement && retry.getClientRects().length > 0,
        focusedLabel: focused instanceof HTMLButtonElement ? focused.textContent : null,
      };
    })()`);
  }) as Promise<NativeWorkbenchRecoveryState>;
}

export async function clickNativeWorkbenchRetry(nativeApp: ElectronApplication): Promise<void> {
  await nativeApp.evaluate(async ({ BrowserWindow }) => {
    const windows = BrowserWindow.getAllWindows().filter((window: { isDestroyed(): boolean }) => !window.isDestroyed());
    if (windows.length !== 1) throw new Error(`Expected one QDevBot outer BrowserWindow, found ${windows.length}`);
    await windows[0].webContents.mainFrame.executeJavaScript(`(() => {
      const retry = document.querySelector('#qdevbot-primary-workbench [data-qdevbot-fatal-action="Retry"]');
      if (!(retry instanceof HTMLButtonElement) || retry.getClientRects().length === 0) {
        throw new Error('QDevBot Retry action is not visibly available.');
      }
      retry.click();
    })()`);
  });
}

export async function hangPackagedWebview(page: Page, milliseconds = 30_000): Promise<void> {
  const root = page.locator(PRIMARY_ROOT_SELECTOR);
  const iframe = root.locator(":scope > [data-qdevbot-webview-mount] > iframe.webview");
  const internal = await (await iframe.elementHandle())?.contentFrame();
  const active = internal ? await (await internal.locator("iframe#active-frame").elementHandle())?.contentFrame() : null;
  if (!active) throw new Error("Cannot hang a missing QDevBot WebApp renderer");
  void active.evaluate((duration) => {
    const deadline = Date.now() + duration;
    while (Date.now() < deadline) {
      // Intentionally monopolize only the real WebApp renderer. Native safety
      // belongs to the separate outer Workbench renderer/main-process path.
    }
  }, milliseconds).catch(() => undefined);
}

function isInside(root: string, candidate: string): boolean {
  const back = relative(root, candidate);
  return back !== "" && back !== ".." && !back.startsWith(`..${sep}`) && !back.startsWith(sep);
}

function pathDisappeared(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

function scanFiles(root: string, matches: (entry: string) => boolean): string[] {
  const result: string[] = [];
  const visit = (directory: string) => {
    let entries: string[];
    try {
      entries = readdirSync(directory);
    } catch (error) {
      if (pathDisappeared(error)) return;
      throw error;
    }
    for (const entry of entries) {
      const path = join(directory, entry);
      let info: ReturnType<typeof lstatSync>;
      try {
        info = lstatSync(path);
      } catch (error) {
        // Project metadata uses atomic temporary-file replacement. A name
        // observed by readdir may legitimately disappear before lstat.
        if (pathDisappeared(error)) continue;
        throw error;
      }
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) visit(path);
      else if (info.isFile() && matches(entry)) {
        try {
          result.push(realpathSync(path));
        } catch (error) {
          if (!pathDisappeared(error)) throw error;
        }
      }
    }
  };
  visit(root);
  return result;
}

function findFiles(root: string, name: string): string[] {
  return scanFiles(root, (entry) => basename(entry) === name);
}

function findMatchingFiles(root: string, pattern: RegExp): string[] {
  return scanFiles(root, (entry) => pattern.test(entry));
}

export function readIsolatedOperationLedger(releaseHome: string, options: { allowAbsent?: boolean } = {}): OperationLedgerEntry[] {
  const home = realpathSync(releaseHome);
  const ledgers = findFiles(home, "operations.jsonl");
  if (ledgers.length === 0 && options.allowAbsent) return [];
  if (ledgers.length !== 1) throw new Error(`Expected one Project operation ledger inside isolated HOME; found ${ledgers.length}`);
  const path = ledgers[0];
  if (!isInside(home, path) || !existsSync(path)) throw new Error(`Operation ledger escapes isolated HOME: ${path}`);
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((line, index) => {
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      throw new Error(`Invalid JSON at ${path}:${index + 1}`);
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error(`Invalid ledger object at ${path}:${index + 1}`);
    return entry as OperationLedgerEntry;
  });
}

export function findIsolatedProjectRoot(releaseHome: string): string {
  const home = realpathSync(releaseHome);
  const metadata = findFiles(home, "project.json");
  const projectMetadata = metadata.filter((path) => path.endsWith(`${sep}.qdevbot${sep}project.json`));
  if (projectMetadata.length !== 1) throw new Error(`Expected one initialized Project inside isolated HOME; found ${projectMetadata.length}`);
  const projectRoot = realpathSync(join(projectMetadata[0], "..", ".."));
  if (!isInside(home, projectRoot)) throw new Error(`Project root escapes isolated HOME: ${projectRoot}`);
  return projectRoot;
}

export function readManagedJupyterProcess(releaseHome: string): ManagedJupyterProcess {
  const home = realpathSync(releaseHome);
  const records = findMatchingFiles(home, /^jpserver-\d+\.json$/);
  const live = records.flatMap((path) => {
    const record = JSON.parse(readFileSync(path, "utf8")) as { pid?: unknown; url?: unknown; root_dir?: unknown };
    if (!Number.isInteger(record.pid) || typeof record.url !== "string" || typeof record.root_dir !== "string") return [];
    const pid = record.pid as number;
    const candidate = processTable().find((processInfo) => processInfo.pid === pid);
    if (!candidate || !ownedByCurrentUser(candidate)) return [];
    const rootDirectory = realpathSync(record.root_dir);
    if (!isInside(home, path) || !isInside(home, rootDirectory)) throw new Error(`Managed Jupyter attestation escapes isolated HOME: ${path}`);
    const windowsRuntime = process.platform === "win32" && candidate.executable
      ? realpathSync(candidate.executable)
      : null;
    const isManagedRuntime = process.platform === "win32"
      ? Boolean(
        windowsRuntime
        && isInside(realpathSync(join(home, ".qdevbot", "runtime")), windowsRuntime)
        && /[\\/]jupyter-lab\.exe(?:["\s]|$)/i.test(candidate.command),
      )
      : /qdevbot-runtime[\s\S]*(?:jupyter|server)/i.test(candidate.command);
    if (!isManagedRuntime) {
      throw new Error(`Jupyter attestation PID ${pid} is not the packaged managed runtime`);
    }
    return [{ pid, command: candidate.command, url: record.url, rootDirectory }];
  });
  if (live.length !== 1) throw new Error(`Expected one live managed Jupyter server in isolated HOME; found ${live.length}`);
  return live[0];
}

export function killManagedJupyterServer(releaseHome: string): ManagedJupyterProcess {
  const target = readManagedJupyterProcess(releaseHome);
  process.kill(target.pid, "SIGKILL");
  return target;
}

export async function terminateManagedJupyterServer(releaseHome: string): Promise<void> {
  let target: ManagedJupyterProcess;
  try {
    target = readManagedJupyterProcess(releaseHome);
  } catch (error) {
    if (error instanceof Error && /found 0$/.test(error.message)) return;
    throw error;
  }
  process.kill(target.pid, "SIGTERM");
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    try {
      process.kill(target.pid, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const stillOwned = readManagedJupyterProcess(releaseHome);
  if (stillOwned.pid !== target.pid || stillOwned.command !== target.command) {
    throw new Error(`Refusing to escalate termination for an unverified Jupyter PID: ${target.pid}`);
  }
  process.kill(stillOwned.pid, "SIGKILL");
  const killDeadline = Date.now() + 5_000;
  while (Date.now() < killDeadline) {
    try {
      process.kill(stillOwned.pid, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Managed Jupyter server remained live after SIGKILL: ${stillOwned.pid}`);
}

export function terminalSafetyOperationsSince(
  entries: OperationLedgerEntry[],
  previousLedgerEntryIds: Set<string>,
): OperationLedgerEntry[] {
  const terminalPhases = new Set(["committed", "failed", "reconciled"]);
  return entries.filter((entry) => (
    !previousLedgerEntryIds.has(entry.ledgerEntryId)
    && (entry.kind === "safety-finalization" || entry.kind === "emergency-stop")
    && terminalPhases.has(entry.phase)
  ));
}
