/**
 * The Electron main-process supervisor client that patch 0014 uses for Quit,
 * taken from the prepared Code OSS tree and run against this checkout's real
 * supervisor server and adapter. Proves that the shutdown response alone does
 * not mean the supervisor is gone, and that the wait patch 0014 performs
 * before app.quit() ends only once the process and its endpoint files are.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repositoryRoot = resolve(__dirname, "../..");
const pin = JSON.parse(readFileSync(join(repositoryRoot, "desktop/shell/UPSTREAM.json"), "utf8")) as { commit: string };
const preparedRoot = resolve(
  process.env.QDEVBOT_SHELL_CACHE ?? join(repositoryRoot, ".cache/qdevbot-desktop-shell"),
  `vscode-${pin.commit}`,
);
const clientSourcePath = join(preparedRoot, "src/vs/code/electron-main/qdevbotMainSupervisorClient.ts");
const DIST = resolve(repositoryRoot, "dist");
/** How long the test supervisor's adapter takes to dispose: long enough that
 * the shutdown response is observably earlier than the cleanup, short enough
 * to keep the test quick. */
const DISPOSE_DELAY_MS = 1_500;

type MainClientModule = {
  QdevbotMainSupervisorClient: new (entrypoint: string) => {
    runtimeDirectory: string;
    socketPath: string;
    pidPath: string;
    start(): Promise<void>;
    request(method: string, payload: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>>;
    shutdown(timeoutMs: number): Promise<void>;
    dispose(): void;
  };
  readQdevbotSupervisorPid(pidPath: string): number | undefined;
  qdevbotSupervisorResidue(endpoint: { runtimeDirectory: string; socketPath: string; pidPath: string }, pid: number | undefined): string[];
};

const roots: string[] = [];
const savedEnvironment = {
  QDEVBOT_HOME: process.env.QDEVBOT_HOME,
  QDEVBOT_TEST_SUPERVISOR_DISPOSE_DELAY_MS: process.env.QDEVBOT_TEST_SUPERVISOR_DISPOSE_DELAY_MS,
};

async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  return false;
}

/** Every live process whose command line mentions `fragment`. The client
 * spawns the supervisor with the test root in its command line, so this finds
 * it even before it has written its PID attestation. */
function processesMentioning(fragment: string): number[] {
  const result = process.platform === "win32"
    ? spawnSync("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-Command",
      // $PID is this query's own powershell, whose command line also carries the fragment.
      `Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne ${process.pid} -and $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.Contains('${fragment.replace(/'/g, "''")}') } | ForEach-Object { $_.ProcessId }`,
    ], { encoding: "utf8", timeout: 30_000, windowsHide: true })
    : spawnSync("pgrep", ["-f", fragment], { encoding: "utf8", timeout: 30_000 });
  return (result.stdout ?? "").split(/\r?\n/).map(Number).filter((pid) => Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid);
}

/** Only the supervisor hosts under `root` (command line names the
 * `adapter/cli.js` entrypoint); on Windows the client's named-pipe proxy
 * helpers also carry the root in their command line and are excluded here. */
function supervisorsMentioning(root: string): number[] {
  return processesMentioning(join(root, "adapter", "cli.js"));
}

/** Stop everything this test started under `root`, whatever state it reached. */
async function stopSupervisorsUnder(root: string): Promise<void> {
  for (const pid of processesMentioning(root)) {
    try { process.kill(pid, "SIGTERM"); } catch { continue; }
    if (!await waitForExit(pid, 2_500)) {
      try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    }
  }
}

afterEach(async () => {
  for (const [name, value] of Object.entries(savedEnvironment)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const root of roots.splice(0)) {
    await stopSupervisorsUnder(root);
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * The installed adapter layout the main client expects: `adapter/cli.js`
 * beside `adapter/desktop/qdevbot-windows-sandbox-host.exe` (+ attestation,
 * both from this checkout's build) and an `INSTALL-MANIFEST.json` one level
 * up. This cli.js is a test-owned supervisor host: the same server and adapter
 * the production CLI starts, with a dispose delay the test can set so the gap
 * between the shutdown response and the finished cleanup is deterministic.
 */
function installLayout(root: string): string {
  const adapterDirectory = join(root, "adapter");
  mkdirSync(join(adapterDirectory, "desktop"), { recursive: true });
  const entrypoint = join(adapterDirectory, "cli.js");
  writeFileSync(entrypoint, [
    `const { startDesktopSupervisorServer } = await import(${JSON.stringify(pathToFileURL(join(DIST, "desktop", "supervisor-server.js")).href)});`,
    `const { DesktopAdapter } = await import(${JSON.stringify(pathToFileURL(join(DIST, "desktop", "adapter.js")).href)});`,
    "const disposeDelayMs = Number(process.env.QDEVBOT_TEST_SUPERVISOR_DISPOSE_DELAY_MS ?? 0);",
    "const supervisor = await startDesktopSupervisorServer({",
    "  runtimeDirectory: process.env.QDEVBOT_DESKTOP_RUNTIME_DIRECTORY,",
    "  buildId: process.env.QDEVBOT_DESKTOP_BUILD_ID,",
    "  createAdapter: (emitEvent) => {",
    "    const adapter = new DesktopAdapter({ emitEvent });",
    "    const dispose = adapter.dispose.bind(adapter);",
    "    adapter.dispose = async () => {",
    "      await new Promise((resolvePromise) => setTimeout(resolvePromise, disposeDelayMs));",
    "      await dispose();",
    "    };",
    "    return adapter;",
    "  },",
    "});",
    "process.once('SIGTERM', () => { void supervisor.close().catch(() => {}); });",
    "process.once('SIGINT', () => { void supervisor.close().catch(() => {}); });",
    "await supervisor.closed;",
    "",
  ].join("\n"));
  writeFileSync(join(adapterDirectory, "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(join(root, "INSTALL-MANIFEST.json"), JSON.stringify({ payloadSha256: createHash("sha256").update("test-install").digest("hex") }));
  if (process.platform === "win32") {
    for (const name of ["qdevbot-windows-sandbox-host.exe", "qdevbot-windows-sandbox-host.exe.attestation.json"]) {
      const source = join(DIST, "desktop", name);
      if (!existsSync(source)) throw new Error(`The Windows sandbox host is missing (${source}); run npm run build first.`);
      copyFileSync(source, join(adapterDirectory, "desktop", name));
    }
  }
  return entrypoint;
}

/** `start()` gives the supervisor 15 s to come up, the same budget Electron
 * main uses; in production every later request reconnects with a fresh
 * budget, so a slow cold start is retried here the same way. */
async function startWithinBudget(client: { start(): Promise<void>; pidPath: string }, attempts: number): Promise<number> {
  const started = Date.now();
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await client.start();
      return Date.now() - started;
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`supervisor not reachable after ${attempts} start attempts (${Date.now() - started} ms; pid file ${existsSync(client.pidPath) ? "present" : "absent"}): ${String((lastError as Error)?.message ?? lastError)}`);
}

describe.skipIf(!existsSync(clientSourcePath))("Electron main supervisor client (patch 0014 Quit path)", () => {
  const ownedFiles = process.platform === "win32"
    ? ["PID attestation", "build identity", "pipe key"]
    : ["PID attestation", "build identity"];

  it("shutdown() returns only once the supervisor has closed the authenticated connection after its cleanup", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "qds-main-client-")));
    roots.push(root);
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    process.env.QDEVBOT_HOME = home;
    process.env.QDEVBOT_TEST_SUPERVISOR_DISPOSE_DELAY_MS = String(DISPOSE_DELAY_MS);
    const entrypoint = installLayout(root);
    const module = await import(pathToFileURL(clientSourcePath).href) as MainClientModule;

    const client = new module.QdevbotMainSupervisorClient(entrypoint);
    try {
      await startWithinBudget(client, 3);
      const pid = module.readQdevbotSupervisorPid(client.pidPath);
      expect(pid).toBeDefined();
      expect(module.qdevbotSupervisorResidue(client, pid)).toEqual(ownedFiles);

      // Exactly what patch 0014's shutdownQdevbotSupervisor() does. The
      // response arrives at once; the supervisor then disposes (held here for
      // DISPOSE_DELAY_MS), removes its files, and only then closes this
      // connection, which is what shutdown() waits for.
      const started = Date.now();
      await client.shutdown(30_000);
      expect(Date.now() - started).toBeGreaterThanOrEqual(DISPOSE_DELAY_MS);
      expect(module.qdevbotSupervisorResidue(client, pid)).toEqual([]);
      client.dispose();
      // The process itself ends right after it released the endpoint.
      expect(await waitForExit(pid!, 10_000)).toBe(true);
    } finally {
      client.dispose();
      await stopSupervisorsUnder(root);
    }
  }, 120_000);

  it("shutdown() reports an unconfirmed close at the deadline and leaves the client connected for a retry", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "qds-main-client-slow-")));
    roots.push(root);
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    process.env.QDEVBOT_HOME = home;
    // Disposal outlasts the deadline given below.
    process.env.QDEVBOT_TEST_SUPERVISOR_DISPOSE_DELAY_MS = "6000";
    const entrypoint = installLayout(root);
    const module = await import(pathToFileURL(clientSourcePath).href) as MainClientModule;

    const client = new module.QdevbotMainSupervisorClient(entrypoint);
    try {
      await startWithinBudget(client, 3);
      const pid = module.readQdevbotSupervisorPid(client.pidPath);
      const started = Date.now();
      const failure = await client.shutdown(2_000).then(() => null, (error: Error) => error);
      expect(failure?.name).toBe("QdevbotSupervisorCloseUnconfirmed");
      expect(failure?.message).toMatch(/could not confirm that its background service finished closing.*has not closed its connection within 2 s/);
      expect(Date.now() - started).toBeLessThan(6_000);
      // Still the supervisor's files: it has not finished, nothing was removed.
      expect(module.qdevbotSupervisorResidue(client, pid)).toEqual(ownedFiles);
      // The client is still connected to that supervisor: a request goes
      // through and gets the supervisor's own "shutting down" answer, not a
      // transport error and not a freshly launched supervisor.
      const probe = await client.request("project.recent.list", {}, 5_000);
      expect(probe).toMatchObject({ ok: false, error: { code: "SUPERVISOR_BUSY" } });
      expect(module.readQdevbotSupervisorPid(client.pidPath)).toBe(pid);
      // Exactly one supervisor process under this root: the original one.
      // (On Windows the pipe proxy helpers also carry the root in their
      // command line; they are not supervisors.)
      expect(supervisorsMentioning(root)).toEqual([pid]);
      // The supervisor eventually finishes on its own.
      expect(await waitForExit(pid!, 15_000)).toBe(true);
      expect(module.qdevbotSupervisorResidue(client, pid)).toEqual([]);
    } finally {
      client.dispose();
      await stopSupervisorsUnder(root);
    }
  }, 120_000);

  it("counts endpoint files only for the supervisor that was asked, so a reused PID or another process's files cannot block Quit", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "qds-main-client-stale-")));
    roots.push(root);
    const module = await import(pathToFileURL(clientSourcePath).href) as MainClientModule;
    const runtimeDirectory = join(root, "runtime");
    mkdirSync(runtimeDirectory, { recursive: true });
    const pidPath = join(runtimeDirectory, "qdevbot-desktop.pid");
    const endpoint = { runtimeDirectory, socketPath: join(runtimeDirectory, "qdevbot-desktop.sock"), pidPath };
    // Files left by some other supervisor, whose PID (this test process) is
    // alive: the PID-reuse case.
    writeFileSync(pidPath, `${process.pid}\n`);
    writeFileSync(join(runtimeDirectory, "qdevbot-desktop-build.json"), JSON.stringify({ schemaVersion: 1, buildId: "1".repeat(64), pid: process.pid }));
    if (process.platform === "win32") writeFileSync(join(runtimeDirectory, "qdevbot-desktop-pipe.key"), `qdevbot.named-pipe-key/1\n${process.pid}\n${"a".repeat(64)}\n`);
    writeFileSync(endpoint.socketPath, "");

    const askedPid = process.pid + 1;
    expect(module.qdevbotSupervisorResidue(endpoint, askedPid)).toEqual([]);
    expect(module.qdevbotSupervisorResidue(endpoint, undefined)).toEqual([]);
    // The same files do count for the process that wrote them.
    expect(module.qdevbotSupervisorResidue(endpoint, process.pid)).toEqual(ownedFiles);
    expect(module.readQdevbotSupervisorPid(join(runtimeDirectory, "missing.pid"))).toBeUndefined();
  });
});
