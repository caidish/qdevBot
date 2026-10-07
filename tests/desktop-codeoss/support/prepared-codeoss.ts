import { execFileSync, spawnSync } from "node:child_process";
import { accessSync, constants, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { _electron as electron, expect, test as base, type ElectronApplication, type Page } from "@playwright/test";
import Database from "better-sqlite3";
// Packaging utilities are intentionally plain ESM and do not emit declarations.
// @ts-expect-error verified production ESM helper
import { preparedSourceSha256, sha256File, sha256Text } from "../../../desktop/shell/integrity.mjs";
import { type PreparedStamp, verifyPreparedCompiledOutputs } from "./prepared-integrity.js";
import { fileURLToPath } from "node:url";
import {
  windowsCurrentUserSid,
  windowsProcessOwnerSid,
  windowsProcessSecurityInventory,
  windowsProcessTable,
} from "../../desktop-release/support/windows-shell.js";
import { selectPreparedExtensionHosts, type PreparedProcessRow } from "./prepared-process.js";

const EXPECTED_PATCHES = [
  "0001-qdevbot-build-info.patch",
  "0002-qdevbot-extension-policy.patch",
  "0003-qdevbot-extension-mutation-lockdown.patch",
  "0004-qdevbot-vscode-type-resolution.patch",
  "0005-qdevbot-primary-workbench.patch",
  "0006-qdevbot-background-notifications.patch",
  "0007-qdevbot-extension-host-recovery.patch",
  "0008-qdevbot-webview-content-nonce.patch",
  "0009-qdevbot-main-supervisor-owner.patch",
  "0010-qdevbot-safety-readiness.patch",
  "0011-qdevbot-renderer-recovery.patch",
  "0012-qdevbot-reload-interface.patch",
  "0013-qdevbot-advanced-terminal-policy.patch",
  "0014-qdevbot-native-lifecycle.patch",
  "0015-qdevbot-terminal-persistence.patch",
  "0016-qdevbot-compact-safety-chrome.patch",
  "0017-qdevbot-zoom-aware-safety-chrome.patch",
  "0018-qdevbot-zoom-viewport-width.patch",
  "0019-qdevbot-ultracompact-safety-labels.patch",
  "0020-qdevbot-main-supervisor-windows-pipe-proxy.patch",
  "0021-qdevbot-native-navigation-state.patch",
  "0022-qdevbot-window-controls-overlay.patch",
  "0023-qdevbot-terminal-mode-safety-pointer.patch",
  "0024-qdevbot-inactive-safety-controls.patch",
  "0025-qdevbot-advanced-terminal-feedback.patch",
  "0026-qdevbot-macos-drag-and-safety-hints.patch",
] as const;

const AUDITED_PRE_0005 = {
  "src/main.ts": "6468f63146351beeef5b77d77f04fc80aa99c3dc540dc7e39b532407af4a1c10",
  "src/vs/code/electron-main/app.ts": "ffd3836513ccba4858380e45ab96cf9cc4b34756e5349b981eef1b990b03c166",
  "src/vs/code/electron-sandbox/workbench/workbench.ts": "d214378a2603814a4bc5374e103a85e48589e83ab936ee367fe2b667162c85f4",
  "src/vs/workbench/electron-sandbox/desktop.main.ts": "993c8116eedc9159d1e2af251b8372f6529efa65c4da15596b6968b0150bf1fe",
  "src/vs/workbench/electron-sandbox/window.ts": "b4dbc20694e8f6f81454298dd83ccb55a9a986d908a5d075a380e68e1a240ad3",
  "src/vs/workbench/browser/workbench.ts": "6a393f9f7b66145c8259b150c31b4968a0ff032fd95098f39e2677eb0b4a64cb",
  "src/vs/workbench/contrib/webview/browser/webview.ts": "7f5317613d3d594ce2e78cb4a7aa9aa287b77281232acd4192af58ccf92bdddb",
  "src/vs/workbench/contrib/webview/browser/webviewElement.ts": "1e65f73471e55b58887f1f47f0ae36dfd30ac7fd0d78bc0c5ac4f51da945f9d4",
  "src/vs/platform/dialogs/common/dialogs.ts": "ae977d55f73758c52e4cba2350c1d174972590f7597a72944c274fe3121a5617",
  "src/vs/workbench/services/dialogs/electron-sandbox/fileDialogService.ts": "1ee803c8c043eae860055f6af0326474b88cdbe4b2bc23d8daf534161cf9ff27",
  "src/vs/platform/url/common/url.ts": "b4a5fa113eceefe1c4049df70f0390776622178c17fac6dfd216f3b0308d0616",
  "src/vs/platform/windows/electron-main/windowImpl.ts": "25826e6412a7fcf8a37ea72c492d02510471538d6a19cd07393cc25e812881a5",
  "src/vs/platform/windows/electron-main/windows.ts": "3a205310aedce2ddc55350d089a9bbf5fdb90bda9b365f6e6ed546d3ed9030a7",
} as const;

type WorkerFixtures = {
  preparedTree: string;
  codeossHome: string;
  codeossApp: ElectronApplication;
};

type Fixtures = {
  codeossWindow: Page;
};

type WindowsProtocolRegistrationSnapshot = {
  backupPath: string;
  existed: boolean;
};

const WINDOWS_PROTOCOL_REGISTRY_KEY = String.raw`HKCU\Software\Classes\qdevbot-desktop`;

function runRegistryCommand(args: string[], acceptedStatuses: number[]): ReturnType<typeof spawnSync> {
  const result = spawnSync("reg.exe", args, { encoding: "utf8", windowsHide: true });
  if (result.error || result.status === null || !acceptedStatuses.includes(result.status)) {
    throw new Error(`Windows protocol registry command failed: reg.exe ${args[0]} (${String(result.status)})`, {
      cause: result.error,
    });
  }
  return result;
}

function snapshotWindowsProtocolRegistration(home: string): WindowsProtocolRegistrationSnapshot | null {
  if (process.platform !== "win32") return null;
  const backupPath = join(home, "qdevbot-protocol-registration.reg");
  const query = runRegistryCommand(["query", WINDOWS_PROTOCOL_REGISTRY_KEY], [0, 1]);
  const existed = query.status === 0;
  if (existed) runRegistryCommand(["export", WINDOWS_PROTOCOL_REGISTRY_KEY, backupPath, "/y"], [0]);
  return { backupPath, existed };
}

function restoreWindowsProtocolRegistration(snapshot: WindowsProtocolRegistrationSnapshot | null): void {
  if (!snapshot) return;
  runRegistryCommand(["delete", WINDOWS_PROTOCOL_REGISTRY_KEY, "/f"], [0, 1]);
  if (snapshot.existed) runRegistryCommand(["import", snapshot.backupPath], [0]);
}

function repositoryRoot(): string {
  return resolve(fileURLToPath(new URL("../../..", import.meta.url)));
}

function sameRecord(left: Record<string, string> | undefined, right: Record<string, string>): boolean {
  if (!left) return false;
  const keys = Object.keys(right).sort();
  return JSON.stringify(Object.keys(left).sort()) === JSON.stringify(keys) && keys.every((key) => left[key] === right[key]);
}

export function realPreparedTree(): string {
  const root = repositoryRoot();
  const shell = join(root, "desktop", "shell");
  const pin = JSON.parse(readFileSync(join(shell, "UPSTREAM.json"), "utf8")) as {
    tag: string;
    commit: string;
    tarballSha256: string;
    electron: string;
    chromiumFamily: number;
    auditedAnchors: Record<string, string>;
  };
  const cache = resolve(process.env.QDEVBOT_SHELL_CACHE ?? join(root, ".cache", "qdevbot-desktop-shell"));
  const tree = realpathSync(join(cache, `vscode-${pin.commit}`));
  const stamp = JSON.parse(readFileSync(join(cache, "PREPARED.json"), "utf8")) as PreparedStamp;
  const seriesPath = join(shell, "patches", "series");
  const patches = readFileSync(seriesPath, "utf8").split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
  if (JSON.stringify(patches) !== JSON.stringify(EXPECTED_PATCHES) || JSON.stringify(stamp.patches) !== JSON.stringify(EXPECTED_PATCHES)) {
    throw new Error("Prepared Code OSS patch queue must be the exact ordered twenty-three-patch release queue");
  }
  const patchHash = sha256Text(patches.map((patch) => `${patch}:${sha256File(join(dirname(seriesPath), patch))}`).join("\n"));
  if (patchHash !== stamp.patchesHash) throw new Error("Prepared Code OSS patch bytes do not match PREPARED.json");
  const individualPatchHashes = Object.fromEntries(patches.map((patch) => [patch, sha256File(join(dirname(seriesPath), patch))]));
  if (!sameRecord(stamp.patchHashes, individualPatchHashes)) throw new Error("Prepared Code OSS per-patch hashes do not match PREPARED.json");
  if (!sameRecord(stamp.auditedPre0005Anchors, AUDITED_PRE_0005)) throw new Error("Prepared Code OSS audited pre-0005 anchors are stale");
  for (const [path, expected] of Object.entries(AUDITED_PRE_0005)) {
    const evidence = stamp.patchFileHashes?.["0005-qdevbot-primary-workbench.patch"]?.[path];
    if (evidence?.kind !== "modified" || evidence.preimageSha256 !== expected) {
      throw new Error(`Prepared Code OSS pre-0005 hash is missing or stale: ${path}`);
    }
  }
  if (pin.tag !== "1.96.2" || stamp.tag !== pin.tag || stamp.commit !== pin.commit || stamp.tarballSha256 !== pin.tarballSha256) {
    throw new Error("Prepared Code OSS pin does not match the immutable upstream release");
  }
  if (pin.electron !== "32.2.6" || pin.chromiumFamily !== 128 || !sameRecord(pin.auditedAnchors, {
    "src/main.ts:pristine": "9e45fbaa19280f73025937f8a7a7ba2816842322d83b31c56bb98dbd98307ef0",
    "src/main.ts:after-0004": AUDITED_PRE_0005["src/main.ts"],
    ...Object.fromEntries(Object.entries(AUDITED_PRE_0005).filter(([path]) => path !== "src/main.ts")),
  })) throw new Error("Prepared Code OSS audited pin metadata is stale");
  if (sha256File(join(shell, "product.qdevbot.json")) !== stamp.productOverlayHash) {
    throw new Error("Prepared Code OSS product overlay does not match PREPARED.json");
  }
  if (preparedSourceSha256(tree) !== stamp.preparedSourceSha256) {
    throw new Error("Prepared Code OSS source bytes do not match PREPARED.json");
  }
  const packageJson = JSON.parse(readFileSync(join(tree, "package.json"), "utf8")) as { main?: string; devDependencies?: { electron?: string } };
  if (packageJson.main !== "./out/main.js" || packageJson.devDependencies?.electron !== "32.2.6") {
    throw new Error("Prepared Code OSS tree is not the pinned Electron 32.2.6 application root");
  }
  verifyPreparedCompiledOutputs(tree, stamp);
  return tree;
}

function preparedProcessRows(): PreparedProcessRow[] {
  if (process.platform === "win32") {
    return windowsProcessTable().map((row) => ({
      pid: row.pid,
      ppid: row.ppid,
      owner: row.sid,
      command: row.command,
    }));
  }
  return execFileSync("/bin/ps", ["-axo", "pid=,ppid=,uid=,command="], { encoding: "utf8" }).split("\n").flatMap((line) => {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+([\s\S]+)$/);
    return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), owner: match[3], command: match[4] }] : [];
  });
}

function preparedProcessOwner(): string {
  if (process.platform === "win32") return windowsCurrentUserSid();
  return String(typeof process.getuid === "function" ? process.getuid() : -1);
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function closePreparedApplication(app: ElectronApplication): Promise<void> {
  let pid: number | undefined;
  try {
    pid = app.process()?.pid;
  } catch {
    // Playwright clears its process handle when Electron exits before teardown.
  }
  let closed = false;
  await Promise.race([
    app.close().then(() => { closed = true; }).catch(() => undefined),
    sleep(15_000),
  ]);
  if (closed || !pid || !processExists(pid)) return;
  process.kill(pid, "SIGKILL");
  for (let attempt = 0; attempt < 40 && processExists(pid); attempt += 1) await sleep(50);
}

async function stopPreparedHomeProcesses(home: string): Promise<void> {
  if (process.platform !== "win32") return;
  const homeMarker = home.toLowerCase();
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const rows = preparedProcessRows()
      .filter((row) => row.pid !== process.pid && row.command.toLowerCase().includes(homeMarker));
    if (rows.length === 0) return;
    for (const row of rows) {
      try {
        process.kill(row.pid, attempt < 2 ? "SIGTERM" : "SIGKILL");
      } catch {
        // The process can exit between enumeration and termination.
      }
    }
    await sleep(100);
  }
}

async function removePreparedHome(home: string): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    await stopPreparedHomeProcesses(home);
    try {
      rmSync(home, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" || !["EBUSY", "ENOTEMPTY", "EPERM"].includes(String(code))) throw error;
      lastError = error;
      await sleep(100 * (attempt + 1));
    }
  }
  throw lastError;
}

function preparedCodeOssUserDataPath(home: string): string {
  // VSCODE_DEV fixes the product directory to code-oss-dev under VSCODE_APPDATA.
  return join(home, "code-oss-dev");
}

export function preparedCodeOssGlobalStorageDatabase(home: string): string {
  return join(preparedCodeOssUserDataPath(home), "User", "globalStorage", "state.vscdb");
}

function archivePreparedDiagnostics(home: string, diagnostics: string[]): void {
  const artifactDirectory = process.env.QDEVBOT_RELEASE_ARTIFACT_DIRECTORY;
  if (!artifactDirectory) return;
  const archive = join(artifactDirectory, `codeoss-user-logs-${home.split(/[\\/]/).at(-1) ?? "unknown"}`);
  try {
    mkdirSync(archive, { recursive: true, mode: 0o700 });
    const logs = join(preparedCodeOssUserDataPath(home), "logs");
    if (existsSync(logs)) cpSync(logs, join(archive, "logs"), { recursive: true, force: true });
    writeFileSync(join(archive, "renderer-and-process.log"), `${diagnostics.join("\n")}\n`, { mode: 0o600 });
  } catch (error) {
    diagnostics.push(`[diagnostic-archive-error] ${String((error as Error).message ?? error)}`);
  }
}

export async function killPreparedExtensionHost(app: ElectronApplication): Promise<number> {
  const rootPid = app.process().pid;
  if (!rootPid) throw new Error("Prepared Code OSS application PID is unavailable");
  const owner = preparedProcessOwner();
  let observedTargets = 0;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const rows = process.platform === "win32"
      ? windowsProcessSecurityInventory(rootPid).map((row) => ({
          pid: row.pid,
          ppid: row.ppid,
          owner: row.sid,
          command: row.command,
          environment: row.environment,
        }))
      : preparedProcessRows();
    const targets = selectPreparedExtensionHosts(rows, rootPid, owner, process.platform);
    observedTargets = targets.length;
    if (targets.length === 1) {
      try {
        process.kill(targets[0].pid, "SIGKILL");
        return targets[0].pid;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
    if (attempt < 2) await sleep(250);
  }
  throw new Error(`Expected one stable prepared Code OSS extension host, last observed ${observedTargets}`);
}

export async function crashPreparedWebviewRenderer(app: ElectronApplication): Promise<number> {
  return await app.evaluate(({ webContents }) => {
    const candidates = webContents.getAllWebContents().filter((contents: { getURL(): string; id: number; forcefullyCrashRenderer(): void }) => {
      try { return new URL(contents.getURL()).protocol === "vscode-webview:"; }
      catch { return false; }
    });
    if (candidates.length !== 1) throw new Error(`Expected one prepared QDevBot webview renderer, found ${candidates.length}`);
    const id = candidates[0].id;
    candidates[0].forcefullyCrashRenderer();
    return id;
  });
}

async function stopPreparedSupervisor(tree: string, home: string): Promise<void> {
  const runtimeDirectory = join(home, ".qdevbot", "runtime", "desktop-supervisor");
  const pidPath = join(runtimeDirectory, "qdevbot-desktop.pid");
  if (!existsSync(pidPath)) return;
  if (lstatSync(pidPath).isSymbolicLink() || !lstatSync(pidPath).isFile()) {
    throw new Error("Prepared supervisor PID evidence is not a regular file");
  }
  const canonicalHome = realpathSync(home);
  const canonicalRuntime = realpathSync(runtimeDirectory);
  if (canonicalRuntime !== join(canonicalHome, ".qdevbot", "runtime", "desktop-supervisor")) {
    throw new Error("Prepared supervisor runtime escaped the isolated fixture home");
  }
  const pid = Number.parseInt(readFileSync(pidPath, "utf8").trim(), 10);
  if (!Number.isSafeInteger(pid) || pid < 2) throw new Error("Prepared supervisor PID evidence is invalid");
  const expectedEntrypoint = join(tree, "extensions", "qdevbot-desktop", "adapter", "cli.js");
  const owner = preparedProcessOwner();
  const exactProcessStillExists = (): boolean => {
    const row = preparedProcessRows().find((candidate) => candidate.pid === pid);
    if (!row || !row.command.toLowerCase().includes(expectedEntrypoint.toLowerCase())
      || !/--mode\s+desktop-supervisor(?:\s|$)/i.test(row.command)) {
      return false;
    }
    if (process.platform !== "win32") return row.owner === owner;
    try {
      return windowsProcessOwnerSid(pid) === owner;
    } catch {
      return false;
    }
  };
  if (!exactProcessStillExists()) throw new Error("Prepared supervisor PID no longer identifies the isolated fixture process");
  process.kill(pid, "SIGTERM");
  for (let attempt = 0; attempt < 40 && processExists(pid); attempt += 1) {
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
  }
  if (processExists(pid)) {
    if (!exactProcessStillExists()) throw new Error("Prepared supervisor PID identity changed before forced cleanup");
    process.kill(pid, "SIGKILL");
  }
}

function electronExecutable(tree: string): string {
  const executable = realpathSync(process.platform === "win32"
    ? join(tree, "node_modules", "electron", "dist", "electron.exe")
    : join(tree, "node_modules", "electron", "dist", "Electron.app", "Contents", "MacOS", "Electron"));
  accessSync(executable, constants.X_OK);
  return executable;
}

function preparedEnvironment(tree: string, home: string): Record<string, string> {
  const environment = Object.fromEntries(Object.entries(process.env).filter(([name, value]) => (
    value !== undefined
    && !/(?:API[_-]?KEY|BASE[_-]?URL|TOKEN|SECRET|AUTHORIZATION|CREDENTIAL)/i.test(name)
    && !/^(?:NODE_OPTIONS|NODE_PATH|PYTHONPATH|PYTHONHOME|CONDA_PREFIX|VIRTUAL_ENV|DYLD_INSERT_LIBRARIES|DYLD_LIBRARY_PATH|ELECTRON_RUN_AS_NODE)$/.test(name)
  ))) as Record<string, string>;
  const isolated = {
    ...environment,
    HOME: home,
    TMPDIR: join(home, "tmp"),
    PYTHONPATH: join(home, "qdevbot-loader-canary-must-not-reach-terminal"),
    QDEVBOT_CAPABILITY: "qdevbot-secret-canary-must-not-reach-terminal",
    VSCODE_DEV: "1",
    VSCODE_CWD: tree,
    VSCODE_APPDATA: home,
    QDEVBOT_HOME: join(home, ".qdevbot"),
  };
  return process.platform === "win32"
    ? {
        ...isolated,
        USERPROFILE: home,
        APPDATA: join(home, "AppData", "Roaming"),
        LOCALAPPDATA: join(home, "AppData", "Local"),
        TEMP: join(home, "tmp"),
        TMP: join(home, "tmp"),
      }
    : { ...isolated, SHELL: "/bin/zsh" };
}

export function launchPreparedSecondary(tree: string, home: string, args: string[]): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const result = spawnSync(electronExecutable(tree), [
    tree,
    `--user-data-dir=${join(home, "user-data")}`,
    "--disable-updates",
    ...args,
  ], {
    encoding: "utf8",
    env: preparedEnvironment(tree, home),
    timeout: 30_000,
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function seedPreparedRestoreAndArgvCorpus(home: string): void {
  const database = preparedCodeOssGlobalStorageDatabase(home);
  mkdirSync(dirname(database), { recursive: true, mode: 0o700 });
  const state = new Database(database);
  try {
    state.exec("CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)");
    const insert = state.prepare("INSERT INTO ItemTable(key,value) VALUES(?, ?)");
    insert.run("memento/workbench.parts.editor", JSON.stringify({ editors: [
      { typeId: "qdevbot.workspace", resource: "qdevbot://workspace" },
      { typeId: "workbench.editors.textResourceEditorInput", resource: "file:///tmp/qdevbot-stock.txt" },
    ] }));
    insert.run("workbench.panel.pinnedPanels", JSON.stringify([{ id: "workbench.panel.terminal" }]));
    insert.run("workbench.activity.pinnedViewlets2", JSON.stringify([
      { id: "workbench.view.explorer" },
      { id: "workbench.view.extensions" },
    ]));
    insert.run("qdevbot.primaryWorkbench.restore", JSON.stringify({
      projectId: "missing-project",
      experimentId: "legacy-experiment",
      sessionId: "legacy-session",
    }));
  } finally {
    state.close();
  }
  const corpus = join(home, "argv-corpus");
  mkdirSync(corpus, { recursive: true, mode: 0o700 });
  writeFileSync(join(corpus, "forbidden.txt"), "stock argv must not open\n", { mode: 0o600 });
  writeFileSync(join(corpus, "forbidden.code-workspace"), "{}\n", { mode: 0o600 });
}

export const test = base.extend<Fixtures, WorkerFixtures>({
  preparedTree: [async ({}, use) => use(realPreparedTree()), { scope: "worker" }],
  codeossHome: [async ({}, use) => {
    // Code OSS also keeps a singleton AF_UNIX socket under its user data root.
    // A deep isolated TMPDIR truncates that address and breaks worker restarts.
    const home = realpathSync(mkdtempSync(process.platform === "darwin"
      ? "/tmp/qdb-codeoss-"
      : join(tmpdir(), "qdevbot-codeoss-fixture-")));
    mkdirSync(join(home, "tmp"), { mode: 0o700 });
    // Windows Shell resolves the Desktop known folder from USERPROFILE. Keep
    // that isolated target valid so jump-list refresh cannot open a modal.
    if (process.platform === "win32") mkdirSync(join(home, "Desktop"), { mode: 0o700 });
    seedPreparedRestoreAndArgvCorpus(home);
    try {
      await use(home);
    } finally {
      await removePreparedHome(home);
    }
  }, { scope: "worker" }],
  codeossApp: [async ({ preparedTree, codeossHome }, use) => {
    const diagnostics: string[] = [];
    const protocolRegistration = snapshotWindowsProtocolRegistration(codeossHome);
    let app: ElectronApplication | undefined;
    try {
      app = await electron.launch({
        executablePath: electronExecutable(preparedTree),
        args: [
          preparedTree,
          `--user-data-dir=${join(codeossHome, "user-data")}`,
          "--disable-updates",
          // Keep Playwright actionability frames alive when a long Windows gate occludes this fixture window.
          "--disable-backgrounding-occluded-windows",
          "--disable-background-timer-throttling",
          "--disable-renderer-backgrounding",
        ],
        env: preparedEnvironment(preparedTree, codeossHome),
      });
      const observedPages = new WeakSet<Page>();
      const observePage = (page: Page): void => {
        if (observedPages.has(page)) return;
        observedPages.add(page);
        page.on("pageerror", (error) => diagnostics.push(`[pageerror] ${error.stack ?? error.message}`));
        page.on("console", (message) => {
          if (message.type() === "error" || message.type() === "warning") {
            diagnostics.push(`[console:${message.type()}] ${message.text()}`);
          }
        });
        page.on("crash", () => diagnostics.push(`[page-crash] ${page.url()}`));
      };
      app.on("window", observePage);
      for (const page of app.windows()) observePage(page);
      app.process().stderr?.on("data", (chunk: Buffer) => diagnostics.push(`[stderr] ${chunk.toString("utf8").trimEnd()}`));
      app.process().stdout?.on("data", (chunk: Buffer) => diagnostics.push(`[stdout] ${chunk.toString("utf8").trimEnd()}`));
      try {
        await app.firstWindow();
      } catch (error) {
        let startupState: unknown;
        try {
          startupState = await app.evaluate(({ app, BrowserWindow, webContents }) => ({
            appPath: app.getAppPath(),
            ready: app.isReady(),
            windows: BrowserWindow.getAllWindows().map((window) => ({
              destroyed: window.isDestroyed(),
              visible: window.isVisible(),
              url: window.webContents.getURL(),
            })),
            webContents: webContents.getAllWebContents().map((contents) => ({ type: contents.getType(), url: contents.getURL() })),
            argv: process.argv,
          }));
        } catch (diagnosticError) {
          startupState = { unavailable: String(diagnosticError) };
        }
        throw new Error(`Prepared Code OSS created no Playwright window: ${JSON.stringify(startupState)}; startup=${String(error)}; logs=${JSON.stringify(diagnostics.slice(-20))}`, { cause: error });
      }
      expect(await app.evaluate(() => process.versions.electron)).toBe("32.2.6");
      await use(app);
    } finally {
      try {
        if (app) {
          await closePreparedApplication(app);
          archivePreparedDiagnostics(codeossHome, diagnostics);
          await stopPreparedSupervisor(preparedTree, codeossHome);
        }
      } finally {
        restoreWindowsProtocolRegistration(protocolRegistration);
      }
    }
  }, { scope: "worker" }],
  codeossWindow: async ({ codeossApp }, use) => {
    const window = await codeossApp.firstWindow();
    await use(window);
  },
});

export { expect } from "@playwright/test";
