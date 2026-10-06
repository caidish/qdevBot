import { afterEach, describe, expect, it, vi } from "vitest";
import childProcess, { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { createHash, randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { chmodSync, closeSync, cpSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, readSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, watch, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { createServer, type Server } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import {
  classifyReadingsAgainstBounds,
  captureFrozenStationExecutionPayload,
  CONSENT_DECISION_TIMEOUT_S,
  CONSENT_PAGE_DETACHED_REFUSAL,
  declaredStationHealthQueries,
  isolatedPythonModuleLauncher,
  LocalDesktopRuntimeDriver,
  type LocalDesktopRuntimeDriverOptions,
  matchesActiveCellFrontendSnapshot,
  matchesFrontendAttestation,
  normalizeQcodesParameterBounds,
  type WindowsPywin32DistributionEvidence,
  validateWindowsPywin32LaunchLayout,
  validateNotebookSaveStatus,
  writeKernelSpec,
} from "../../src/desktop/local-runtime-driver.js";
import { DesktopProjectStore } from "../../src/desktop/project-store.js";
import { unwrapMCPResult } from "../../src/mcp/instrmcp-adapter.js";
import type {
  DesktopIdentityQueryConsentReceipt,
  DesktopIdentityQueryConsentScope,
  DesktopRuntimeFingerprint,
  DesktopStationControlDescriptorV1,
  DesktopStationDraftValidation,
} from "../../src/desktop/contract.js";
import { DesktopStationRegistry } from "../../src/desktop/station-registry.js";
import type { DesktopStationSnapshot } from "../../src/desktop/station-registry.js";
import {
  SIMULATED_STATION_DRIVER_FILENAME,
  SIMULATED_STATION_DRIVER_SOURCE,
  SIMULATED_STATION_PROFILE_YAML,
  SIMULATED_STATION_PROVIDER_ID,
  SIMULATED_STATION_PROVIDER_REVISION,
  simulatedStationControlDescriptor,
} from "../../src/desktop/simulated-station-provider.js";
import {
  canonicalStationSafetyAuthorityHash,
  DesktopStationSafetyProviderRegistry,
  type DesktopStationSafetyProvider,
  type DesktopStationSafetyProviderAuthority,
} from "../../src/desktop/station-safety-provider-registry.js";
import { DesktopStationSafetyProviderAuthorizationService } from "../../src/desktop/station-safety-provider-authorization-service.js";
import { DesktopStationDriverAssistantService } from "../../src/desktop/station-driver-assistant-service.js";
import { DesktopStationDriverProbeService } from "../../src/desktop/station-driver-probe-service.js";
import { DesktopStationProfileRevisionService } from "../../src/desktop/station-profile-revision-service.js";
import { DesktopStationPromotionService } from "../../src/desktop/station-promotion-service.js";
import { inspectInstalledPackageDriverWithoutImport } from "../../src/desktop/installed-package-driver-service.js";
import { DesktopRuntimeEnvironmentService } from "../../src/desktop/runtime-environment-service.js";
import { applyPrivateMode } from "../../src/desktop/platform-filesystem.js";
import type { DesktopDriverProbeSandbox } from "../../src/desktop/macos-driver-probe-sandbox.js";
import type { DesktopStructuredStationV1 } from "../../src/desktop/station-yaml-builder-service.js";
import {
  type FakeRuntimeAttestationMode,
  writeBarrieredFakeJupyterRuntime,
  writeFakeJupyterRuntime,
  writeRecoveringFailureFakeJupyterRuntime,
  writeSelfInvalidatingFakeJupyterRuntime,
} from "./fake-jupyter-runtime-support.js";
import { writeFakeInterpreter } from "./fake-interpreter.js";
import { suiteEnvironment, suitePython } from "./suite-python.js";
import { expectSymlinkPlantingRefused, symlinksAllowed } from "./posix-support.js";

const roots: string[] = [];

type SymlinkType = Parameters<typeof symlinkSync>[2];

function plantSymlinkOrAssertRefused(target: string, path: string, type?: SymlinkType): boolean {
  if (!symlinksAllowed(dirname(path), type)) {
    expectSymlinkPlantingRefused(target, path, type);
    return false;
  }
  symlinkSync(target, path, type);
  return true;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function exactFilesystemManifest(root: string): Array<Record<string, unknown>> {
  if (!existsSync(root)) return [];
  const evidence: Array<Record<string, unknown>> = [];
  const visit = (path: string, relativePath: string): void => {
    const stat = lstatSync(path);
    const type = stat.isDirectory()
      ? "directory"
      : stat.isFile()
        ? "file"
        : stat.isSymbolicLink()
          ? "symlink"
          : "other";
    evidence.push({
      path: relativePath,
      type,
      mode: stat.mode,
      permissions: stat.mode & 0o777,
      dev: stat.dev,
      inode: stat.ino,
      nlink: stat.nlink,
      uid: stat.uid,
      gid: stat.gid,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      birthtimeMs: stat.birthtimeMs,
      ...(stat.isFile()
        ? {
            bytes: readFileSync(path).toString("base64"),
            sha256: createHash("sha256").update(readFileSync(path)).digest("hex"),
          }
        : {}),
      ...(stat.isSymbolicLink() ? { target: readlinkSync(path) } : {}),
    });
    if (!stat.isDirectory()) return;
    for (const entry of readdirSync(path).sort()) visit(join(path, entry), relativePath === "." ? entry : join(relativePath, entry));
  };
  visit(root, ".");
  return evidence;
}

function immediateDirectoryMetadata(path: string): Record<string, unknown> {
  const metadata = (entryPath: string): Record<string, unknown> => {
    const stat = lstatSync(entryPath);
    return {
      type: stat.isDirectory()
        ? "directory"
        : stat.isFile()
          ? "file"
          : stat.isSymbolicLink()
            ? "symlink"
            : "other",
      mode: stat.mode,
      permissions: stat.mode & 0o777,
      dev: stat.dev,
      inode: stat.ino,
      nlink: stat.nlink,
      uid: stat.uid,
      gid: stat.gid,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      birthtimeMs: stat.birthtimeMs,
    };
  };
  return {
    directory: metadata(path),
    entries: readdirSync(path).sort().map((name) => ({ name, ...metadata(join(path, name)) })),
  };
}

function waitForFilesystemSignal(
  path: string,
  timeoutMs = process.platform === "win32" ? 15_000 : 2_000,
): Promise<void> {
  const signalIsComplete = (): boolean => {
    try {
      const entry = lstatSync(path);
      return entry.isFile() && entry.size > 0;
    } catch {
      return false;
    }
  };
  if (signalIsComplete()) return Promise.resolve();
  return new Promise<void>((resolveSignal, rejectSignal) => {
    let settled = false;
    let timeout: NodeJS.Timeout | undefined;
    const watcher = watch(dirname(path), { persistent: false });
    const cleanup = (): void => {
      if (timeout) clearTimeout(timeout);
      watcher.close();
    };
    const resolveIfPresent = (): void => {
      if (settled || !signalIsComplete()) return;
      settled = true;
      cleanup();
      resolveSignal();
    };
    watcher.on("change", resolveIfPresent);
    watcher.once("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectSignal(error);
    });
    timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectSignal(new Error(`Timed out waiting for explicit filesystem signal ${path}.`));
    }, timeoutMs);
    resolveIfPresent();
  });
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function canonicalTestPath(path: string): string {
  return process.platform === "win32" ? realpathSync.native(path) : realpathSync(path);
}

function filesystemIdentity(path: string): { canonicalPath: string; dev: string; ino: string } {
  const stat = lstatSync(path, { bigint: true });
  return {
    canonicalPath: canonicalTestPath(path),
    dev: stat.dev.toString(),
    ino: stat.ino.toString(),
  };
}

function pathsReferenceSameFilesystemEntry(left: string, right: string): boolean {
  try {
    const leftIdentity = filesystemIdentity(left);
    const rightIdentity = filesystemIdentity(right);
    return leftIdentity.canonicalPath === rightIdentity.canonicalPath
      && leftIdentity.dev === rightIdentity.dev
      && leftIdentity.ino === rightIdentity.ino;
  } catch {
    const normalize = (value: string): string => process.platform === "win32"
      ? resolve(value).toLowerCase()
      : resolve(value);
    return normalize(left) === normalize(right);
  }
}

async function stopRecordedTestChildren(path: string): Promise<void> {
  if (!existsSync(path)) return;
  const records = readFileSync(path, "utf8").trim().split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as { pid?: unknown });
  const pids = [...new Set(records
    .map(({ pid }) => pid)
    .filter((pid): pid is number => Number.isInteger(pid) && (pid as number) > 0))];
  for (const pid of pids) {
    if (!processIsAlive(pid)) continue;
    try { process.kill(pid, "SIGTERM"); } catch {}
  }
  const waitForExit = async (pid: number, timeoutMs: number): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;
    while (processIsAlive(pid) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return !processIsAlive(pid);
  };
  for (const pid of pids) {
    if (await waitForExit(pid, 1_500)) continue;
    try { process.kill(pid, "SIGKILL"); } catch {}
    if (!await waitForExit(pid, 1_500)) {
      throw new Error(`Recorded fake Jupyter child ${pid} did not exit during bounded cleanup.`);
    }
  }
}

function jsonLines<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").trim().split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as T);
}

function pathIsAtOrWithin(path: string, root: string): boolean {
  const absolutePath = resolve(path);
  const absoluteRoot = resolve(root);
  const relation = relative(absoluteRoot, absolutePath);
  return relation === "" || (relation !== ".." && !relation.startsWith(`..${sep}`) && !isAbsolute(relation));
}

function filesystemMutationJournal(root: string): {
  close: () => void;
  drainTurns: (turns?: number) => Promise<void>;
  events: Array<{ eventType: "rename" | "change"; path: string }>;
  synchronize: () => Promise<void>;
} {
  const events: Array<{ eventType: "rename" | "change"; path: string }> = [];
  const watcher = watch(root, { recursive: true, persistent: false }, (eventType, filename) => {
    if (filename === null) return;
    events.push({ eventType, path: resolve(root, filename.toString()) });
  });
  return {
    close: () => watcher.close(),
    drainTurns: async (turns = 16) => {
      for (let turn = 0; turn < turns; turn += 1) {
        await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
      }
    },
    events,
    synchronize: async () => {
      const signalPath = join(root, `.qdevbot-watch-signal-${randomUUID()}`);
      const resolvedSignalPath = resolve(signalPath);
      const deadline = Date.now() + 5_000;
      let attempt = 0;
      try {
        while (!events.some(({ path }) => path === resolvedSignalPath)) {
          if (Date.now() >= deadline) throw new Error(`Filesystem mutation journal did not observe its synchronization signal: ${signalPath}`);
          attempt += 1;
          writeFileSync(signalPath, `watch barrier ${attempt}`, { mode: 0o600 });
          await new Promise<void>((resolveTurn) => setTimeout(resolveTurn, 25));
        }
      } finally {
        rmSync(signalPath, { force: true });
      }
      for (let turn = 0; turn < 16; turn += 1) {
        await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
      }
      events.length = 0;
    },
  };
}

function projectBrokerMutationEvents(
  journal: ReturnType<typeof filesystemMutationJournal>,
  projectPath: string,
): Array<{ eventType: "rename" | "change"; path: string }> {
  const brokerRoot = join(resolve(projectPath), ".qdevbot");
  return journal.events.filter(({ path }) => pathIsAtOrWithin(path, brokerRoot));
}

const driverSnapshotObjectIds = new WeakMap<object, number>();
const driverSnapshotSymbolIds = new Map<symbol, number>();
let nextDriverSnapshotIdentity = 1;

function driverSnapshotIdentity(value: object | symbol): number {
  if (typeof value === "symbol") {
    const existing = driverSnapshotSymbolIds.get(value);
    if (existing !== undefined) return existing;
    const identity = nextDriverSnapshotIdentity++;
    driverSnapshotSymbolIds.set(value, identity);
    return identity;
  }
  const existing = driverSnapshotObjectIds.get(value);
  if (existing !== undefined) return existing;
  const identity = nextDriverSnapshotIdentity++;
  driverSnapshotObjectIds.set(value, identity);
  return identity;
}

function driverSnapshotValue(value: unknown): unknown {
  if (value === null) return null;
  if (typeof value === "undefined") return { type: "undefined" };
  if (typeof value === "symbol") {
    return { type: "symbol", identity: driverSnapshotIdentity(value), description: value.description };
  }
  if (typeof value === "bigint") return { type: "bigint", value: value.toString() };
  if (typeof value === "number" && !Number.isFinite(value)) return { type: "number", value: String(value) };
  if (typeof value !== "object" && typeof value !== "function") return value;
  const object = value as object;
  const identity = driverSnapshotIdentity(object);
  if (value instanceof Map) {
    return {
      type: "Map",
      identity,
      size: value.size,
      entries: [...value.entries()].map(([key, entryValue]) => [
        driverSnapshotValue(key),
        driverSnapshotValue(entryValue),
      ]),
    };
  }
  if (value instanceof Set) {
    return {
      type: "Set",
      identity,
      size: value.size,
      entries: [...value.values()].map(driverSnapshotValue),
    };
  }
  const child = value as Partial<ChildProcess>;
  if (typeof child.kill === "function" && Array.isArray(child.spawnargs)) {
    return {
      type: "ChildProcess",
      identity,
      pid: child.pid,
      spawnfile: child.spawnfile,
      spawnargs: [...child.spawnargs],
    };
  }
  return { type: typeof value === "function" ? "function" : "object", identity };
}

function driverOwnStateSnapshot(driver: LocalDesktopRuntimeDriver): Record<string, unknown> {
  const properties = Reflect.ownKeys(driver).map((key) => {
    const descriptor = Object.getOwnPropertyDescriptor(driver, key)!;
    const keyEvidence = typeof key === "symbol"
      ? `symbol:${driverSnapshotIdentity(key)}:${key.description ?? ""}`
      : key;
    return {
      key: keyEvidence,
      configurable: descriptor.configurable,
      enumerable: descriptor.enumerable,
      ...(Object.hasOwn(descriptor, "value")
        ? {
            kind: "data",
            writable: descriptor.writable,
            value: driverSnapshotValue(descriptor.value),
          }
        : {
            kind: "accessor",
            get: descriptor.get ? driverSnapshotValue(descriptor.get) : null,
            set: descriptor.set ? driverSnapshotValue(descriptor.set) : null,
          }),
    };
  }).sort((left, right) => left.key.localeCompare(right.key));
  let broker: Record<string, unknown>;
  try {
    broker = { available: true, status: structuredClone(driver.getDeviceWriteBrokerStatus()) };
  } catch (error) {
    broker = {
      available: false,
      error: error instanceof Error ? { name: error.name, message: error.message } : String(error),
    };
  }
  return {
    properties,
    publicProjectServerState: { broker },
  };
}

async function boundedOutcome<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<
  | { status: "fulfilled"; value: T }
  | { status: "rejected"; error: string }
  | { status: "pending" }
> {
  return Promise.race([
    promise.then(
      (value) => ({ status: "fulfilled" as const, value }),
      (error: unknown) => ({
        status: "rejected" as const,
        error: error instanceof Error ? error.message : String(error),
      }),
    ),
    new Promise<{ status: "pending" }>((resolvePending) => {
      setTimeout(() => resolvePending({ status: "pending" }), timeoutMs).unref();
    }),
  ]).then((outcome) => {
    if (outcome.status === "pending" && timeoutMs > 1_000) {
      throw new Error(`Timed out waiting for ${label}.`);
    }
    return outcome;
  });
}

function settlementLatch<T>(promise: Promise<T>): {
  drainMicrotasks: () => Promise<{ status: "fulfilled"; value: T } | { status: "rejected"; error: string } | undefined>;
  peek: () => { status: "fulfilled"; value: T } | { status: "rejected"; error: string } | undefined;
} {
  let outcome: { status: "fulfilled"; value: T } | { status: "rejected"; error: string } | undefined;
  void promise.then(
    (value) => { outcome = { status: "fulfilled", value }; },
    (error: unknown) => {
      outcome = { status: "rejected", error: error instanceof Error ? error.message : String(error) };
    },
  );
  return {
    drainMicrotasks: async () => {
      for (let index = 0; index < 4; index += 1) await Promise.resolve();
      return outcome;
    },
    peek: () => outcome,
  };
}

function startUncommittedRuntimeObserver<T>(
  driver: LocalDesktopRuntimeDriver,
  latch: ReturnType<typeof settlementLatch<T>>,
  checkpoint: string,
): {
  allowExpectedCommit: () => void;
  allowExpectedRejection: () => void;
  observeFor: (durationMs: number) => Promise<void>;
  stopAndAssert: () => Promise<void>;
} {
  let sampleCount = 0;
  let brokerViolationCount = 0;
  let earlySettlementViolationCount = 0;
  let commitAllowed = false;
  let rejectionAllowed = false;
  let running = true;
  const probe = (): void => {
    let brokerAvailable = true;
    try { driver.getDeviceWriteBroker(); } catch { brokerAvailable = false; }
    const startupStatus = latch.peek()?.status;
    sampleCount += 1;
    if (brokerAvailable && !commitAllowed) brokerViolationCount += 1;
    if (
      (startupStatus === "fulfilled" && !commitAllowed)
      || (startupStatus === "rejected" && !rejectionAllowed)
    ) {
      earlySettlementViolationCount += 1;
    }
  };
  const loop = (async () => {
    while (running) {
      probe();
      await Promise.resolve();
      probe();
      await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
    }
  })();
  return {
    allowExpectedCommit: () => { commitAllowed = true; },
    allowExpectedRejection: () => { rejectionAllowed = true; },
    observeFor: async (durationMs) => {
      expect.soft(durationMs, `${checkpoint}: observation window must span three 200ms readiness cadences`)
        .toBeGreaterThanOrEqual(650);
      await new Promise<void>((resolveDuration) => setTimeout(resolveDuration, durationMs));
    },
    stopAndAssert: async () => {
      running = false;
      await loop;
      expect.soft(sampleCount, `${checkpoint}: continuous observer collected event-loop probes`).toBeGreaterThan(0);
      expect.soft(brokerViolationCount, `${checkpoint}: transient public broker commits`).toBe(0);
      expect.soft(
        earlySettlementViolationCount,
        `${checkpoint}: startup settled before its exact attestation audit or permitted rejection`,
      ).toBe(0);
    },
  };
}

function expectCanonicalContainedPath(
  path: string,
  parent: string,
  kind: "directory" | "file",
  checkpoint: string,
): void {
  const parentResolved = resolve(parent);
  const pathResolved = resolve(path);
  expect.soft(pathIsAtOrWithin(pathResolved, parentResolved), `${checkpoint}: lexical containment`).toBe(true);
  let component = parentResolved;
  for (const segment of relative(parentResolved, pathResolved).split(sep).filter(Boolean)) {
    component = join(component, segment);
    const stat = lstatSync(component);
    expect.soft(stat.isSymbolicLink(), `${checkpoint}: ${component} must not be a symlink`).toBe(false);
  }
  const stat = lstatSync(path);
  expect.soft(kind === "directory" ? stat.isDirectory() : stat.isFile(), `${checkpoint}: expected ${kind}`).toBe(true);
  const parentCanonical = realpathSync(parent);
  const pathCanonical = realpathSync(path);
  expect.soft(pathIsAtOrWithin(pathCanonical, parentCanonical), `${checkpoint}: canonical containment`).toBe(true);
}


function expectSynchronousProjectStartReservationStructure(): void {
  const sourcePath = join(process.cwd(), "src", "desktop", "local-runtime-driver.ts");
  const program = ts.createProgram({
    rootNames: [sourcePath],
    options: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.Node16,
      moduleResolution: ts.ModuleResolutionKind.Node16,
      strict: true,
      skipLibCheck: true,
      noEmit: true,
    },
  });
  const sourceFile = program.getSourceFile(sourcePath);
  expect.soft(sourceFile, "production reservation oracle must load the exact runtime source").toBeDefined();
  if (!sourceFile) return;

  const exportedDriver = sourceFile.statements.find((statement): statement is ts.ClassDeclaration => (
    ts.isClassDeclaration(statement)
    && statement.name?.text === "LocalDesktopRuntimeDriver"
    && statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) === true
  ));
  expect.soft(exportedDriver, "reservation evidence must bind the exported LocalDesktopRuntimeDriver, not a decoy class")
    .toBeDefined();
  if (!exportedDriver) return;
  const startMethod = exportedDriver.members.find((member): member is ts.MethodDeclaration => (
    ts.isMethodDeclaration(member)
    && ts.isIdentifier(member.name)
    && member.name.text === "startProjectServer"
  ));
  expect.soft(startMethod?.body, "the exported driver must expose startProjectServer").toBeDefined();
  if (!startMethod?.body) return;

  const reservationFields = exportedDriver.members.filter((member): member is ts.PropertyDeclaration => (
    ts.isPropertyDeclaration(member)
    && ts.isIdentifier(member.name)
    && /(?:starting.*server|server.*start.*reserv|project.*start.*flight)/i.test(member.name.text)
  ));
  expect.soft(reservationFields, "the exported driver must own one explicit in-flight Project-server reservation")
    .toHaveLength(1);
  const reservationField = reservationFields[0];
  if (!reservationField || !ts.isIdentifier(reservationField.name)) return;
  const reservationName = reservationField.name.text;

  const unwrap = (expression: ts.Expression): ts.Expression => {
    let current = expression;
    while (
      ts.isParenthesizedExpression(current)
      || ts.isAsExpression(current)
      || ts.isTypeAssertionExpression(current)
      || ts.isNonNullExpression(current)
    ) current = current.expression;
    return current;
  };
  const thisProperty = (expression: ts.Expression): string | undefined => {
    const current = unwrap(expression);
    return ts.isPropertyAccessExpression(current) && current.expression.kind === ts.SyntaxKind.ThisKeyword
      ? current.name.text
      : undefined;
  };
  const containsThrow = (node: ts.Node): boolean => {
    let found = false;
    const visit = (candidate: ts.Node): void => {
      if (candidate !== node && ts.isFunctionLike(candidate)) return;
      if (ts.isThrowStatement(candidate)) found = true;
      if (!found) ts.forEachChild(candidate, visit);
    };
    visit(node);
    return found;
  };
  const evidenceIn = (node: ts.Node): { guard: boolean; write: boolean; awaits: boolean } => {
    let guard = false;
    let write = false;
    let awaits = false;
    const visit = (candidate: ts.Node): void => {
      if (candidate !== node && ts.isFunctionLike(candidate)) return;
      if (ts.isAwaitExpression(candidate)) awaits = true;
      if (ts.isIfStatement(candidate) && containsThrow(candidate.thenStatement)) {
        let readsReservation = false;
        const visitCondition = (condition: ts.Node): void => {
          if (
            ts.isPropertyAccessExpression(condition)
            && condition.expression.kind === ts.SyntaxKind.ThisKeyword
            && condition.name.text === reservationName
          ) readsReservation = true;
          ts.forEachChild(condition, visitCondition);
        };
        visitCondition(candidate.expression);
        if (readsReservation) guard = true;
      }
      if (
        ts.isBinaryExpression(candidate)
        && candidate.operatorToken.kind === ts.SyntaxKind.EqualsToken
        && thisProperty(candidate.left) === reservationName
        && unwrap(candidate.right).kind !== ts.SyntaxKind.NullKeyword
        && unwrap(candidate.right).kind !== ts.SyntaxKind.FalseKeyword
        && !(ts.isIdentifier(unwrap(candidate.right)) && (unwrap(candidate.right) as ts.Identifier).text === "undefined")
      ) write = true;
      ts.forEachChild(candidate, visit);
    };
    visit(node);
    return { guard, write, awaits };
  };
  const classMethods = new Map(exportedDriver.members.flatMap((member) => (
    ts.isMethodDeclaration(member) && ts.isIdentifier(member.name) && member.body
      ? [[member.name.text, member] as const]
      : []
  )));
  const statementEvidence = (statement: ts.Statement): { guard: boolean; write: boolean } => {
    const direct = evidenceIn(statement);
    let guard = direct.guard;
    let write = direct.write;
    const visitCalls = (node: ts.Node): void => {
      if (node !== statement && ts.isFunctionLike(node)) return;
      if (ts.isCallExpression(node)) {
        const callee = unwrap(node.expression);
        if (
          ts.isPropertyAccessExpression(callee)
          && callee.expression.kind === ts.SyntaxKind.ThisKeyword
        ) {
          const helper = classMethods.get(callee.name.text);
          if (helper?.body && helper !== startMethod) {
            const helperEvidence = evidenceIn(helper.body);
            if (!helperEvidence.awaits) {
              guard ||= helperEvidence.guard;
              write ||= helperEvidence.write;
            }
          }
        }
      }
      ts.forEachChild(node, visitCalls);
    };
    visitCalls(statement);
    return { guard, write };
  };

  const candidateFields = new Set([
    "projectPath", "runtimePath", "baseUrl", "token", "controlBinding", "deviceWriteBroker", "child",
  ]);
  const mutatingFsNames = new Set([
    "appendFileSync", "chmodSync", "copyFileSync", "cpSync", "fchmodSync", "mkdirSync", "openSync",
    "renameSync", "rmSync", "rmdirSync", "symlinkSync", "truncateSync", "unlinkSync", "writeFileSync",
  ]);
  const hasUnsafeBoundary = (statement: ts.Statement): boolean => {
    let unsafe = false;
    const visit = (node: ts.Node): void => {
      if (node !== statement && ts.isFunctionLike(node)) return;
      if (ts.isAwaitExpression(node)) unsafe = true;
      if (
        ts.isBinaryExpression(node)
        && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
        && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
        && candidateFields.has(thisProperty(node.left) ?? "")
      ) unsafe = true;
      if (ts.isCallExpression(node)) {
        const callee = unwrap(node.expression);
        if (ts.isIdentifier(callee) && mutatingFsNames.has(callee.text)) unsafe = true;
        if (ts.isIdentifier(callee) && ["spawn", "execFile", "fork"].includes(callee.text)) unsafe = true;
        if (
          ts.isPropertyAccessExpression(callee)
          && ["spawn", "execFile", "fork"].includes(callee.name.text)
        ) unsafe = true;
      }
      ts.forEachChild(node, visit);
    };
    visit(statement);
    return unsafe;
  };

  const statements = [...startMethod.body.statements];
  const firstUnsafeIndex = statements.findIndex(hasUnsafeBoundary);
  const evidence = statements.map(statementEvidence);
  const guardIndex = evidence.findIndex((entry) => entry.guard);
  const writeIndex = evidence.findIndex((entry) => entry.write);
  expect.soft(guardIndex, "a synchronous occupied-reservation guard must reject before startup yields or mutates")
    .toBeGreaterThanOrEqual(0);
  expect.soft(writeIndex, "the same synchronous prefix must claim the in-flight reservation")
    .toBeGreaterThanOrEqual(0);
  expect.soft(guardIndex, "reservation rejection must be established no later than reservation claim")
    .toBeLessThanOrEqual(writeIndex);
  if (firstUnsafeIndex >= 0) {
    expect.soft(guardIndex, "reservation guard must dominate the first await/fs/child/candidate mutation")
      .toBeLessThan(firstUnsafeIndex);
    expect.soft(writeIndex, "reservation claim must dominate the first await/fs/child/candidate mutation")
      .toBeLessThan(firstUnsafeIndex);
  }
}

function expectBrokerUnavailable(driver: LocalDesktopRuntimeDriver, checkpoint: string): void {
  expect.soft(
    () => driver.getDeviceWriteBroker(),
    `${checkpoint}: no public Project broker may exist before atomic commit`,
  ).toThrow(/unavailable|not.*bound/i);
}

function differingLeafPaths(left: unknown, right: unknown, prefix = ""): string[] {
  if (Object.is(left, right)) return [];
  if (
    !left || !right || typeof left !== "object" || typeof right !== "object"
    || Array.isArray(left) || Array.isArray(right)
  ) return [prefix];
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  return [...new Set([...Object.keys(leftRecord), ...Object.keys(rightRecord)])]
    .sort()
    .flatMap((key) => differingLeafPaths(
      leftRecord[key],
      rightRecord[key],
      prefix ? `${prefix}.${key}` : key,
    ));
}

function expectHighEntropyChallenge(value: unknown, checkpoint: string): string | undefined {
  expect.soft(typeof value, `${checkpoint}: challenge must be a string`).toBe("string");
  if (typeof value !== "string") return undefined;
  expect.soft(value, `${checkpoint}: challenge must carry at least 256 bits of encoded entropy`)
    .toMatch(/^(?:[A-Fa-f0-9]{64,}|[A-Za-z0-9_+\/-]{43,}={0,2})$/);
  expect.soft(value.length, `${checkpoint}: legacy fixed 32-character challenge is forbidden`).not.toBe(32);
  return value;
}

async function expectKernelUnavailable(
  driver: LocalDesktopRuntimeDriver,
  projectPath: string,
  checkpoint: string,
): Promise<void> {
  await expect.soft(
    driver.startKernel(projectPath, `precommit-probe-${randomUUID()}`, "analysis"),
    `${checkpoint}: kernel dispatch must not observe a pre-commit runtime`,
  ).rejects.toThrow(/not ready|unavailable|not.*bound/i);
}

function instrMcpTextContent(value: unknown): { content: Array<{ type: "text"; text: string }> } {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
      .join(",")}}`;
  }
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new Error("Cannot canonicalize test authority value.");
  return encoded;
}

function frozenSimulatorSnapshot(root: string): DesktopStationSnapshot {
  const profilePath = join(root, "station.yaml");
  const driverPath = join(root, SIMULATED_STATION_DRIVER_FILENAME);
  const descriptorPath = join(root, "control.json");
  const manifestPath = join(root, "snapshot.json");
  mkdirSync(root, { recursive: true });
  writeFileSync(profilePath, SIMULATED_STATION_PROFILE_YAML);
  writeFileSync(driverPath, SIMULATED_STATION_DRIVER_SOURCE);
  writeFileSync(descriptorPath, JSON.stringify(simulatedStationControlDescriptor()));
  return {
    snapshotId: "qdsnap_test",
    stationId: "qdst_test",
    profilePath,
    manifestPath,
    profileHash: sha256(SIMULATED_STATION_PROFILE_YAML),
    controlDescriptorPath: descriptorPath,
    controlDescriptorHash: sha256(JSON.stringify(simulatedStationControlDescriptor())),
    safetyProvider: {
      providerId: SIMULATED_STATION_PROVIDER_ID,
      providerRevision: SIMULATED_STATION_PROVIDER_REVISION,
    },
    driverSources: [{
      relativePath: SIMULATED_STATION_DRIVER_FILENAME,
      path: driverPath,
      sha256: sha256(SIMULATED_STATION_DRIVER_SOURCE),
    }],
    interpreter: "/managed/python",
    dependencies: ["qcodes==0.56.0"],
    endpoint: { url: "http://127.0.0.1:8123/mcp", transport: "http", local: true },
    createdAt: "2026-07-29T00:00:00.000Z",
    executionTrustStatus: "bundled-pinned",
  };
}

function driverWithInstrMcpClient(
  callUnfiltered: (toolName: string, input: Record<string, unknown>) => Promise<unknown>,
): LocalDesktopRuntimeDriver {
  return new LocalDesktopRuntimeDriver({
    instrMcpClient: { callUnfiltered },
  });
}

function driverWithRegisteredSafetyProvider(
  provider: DesktopStationSafetyProvider,
  snapshotId: string,
  options: Pick<LocalDesktopRuntimeDriverOptions, "testSafetyProviderPhaseTimeoutMs"> = {},
): LocalDesktopRuntimeDriver {
  return registeredSafetyRuntime(provider, snapshotId, options).driver;
}

function registeredSafetyRuntime(
  provider: DesktopStationSafetyProvider,
  snapshotId: string,
  options: Pick<LocalDesktopRuntimeDriverOptions, "testSafetyProviderPhaseTimeoutMs"> = {},
): { driver: LocalDesktopRuntimeDriver; projectPath: string; snapshot: DesktopStationSnapshot } {
  const projectPath = mkdtempSync(join(tmpdir(), "qdevbot-local-safety-provider-"));
  roots.push(projectPath);
  const snapshot = frozenSimulatorSnapshot(join(
    projectPath,
    ".qdevbot",
    "station-snapshots",
    snapshotId,
  ));
  snapshot.snapshotId = snapshotId;
  writeFileSync(snapshot.manifestPath, JSON.stringify(snapshot));
  const stationSafetyProviderRegistry = new DesktopStationSafetyProviderRegistry();
  stationSafetyProviderRegistry.registerBundledSimulator(provider);
  return {
    driver: new LocalDesktopRuntimeDriver({
      projectPath,
      stationSafetyProviderRegistry,
      ...options,
    }),
    projectPath,
    snapshot,
  };
}

function authorizedRuntimeFingerprint(dependencies: string[]): DesktopRuntimeFingerprint {
  const identity = {
    schemaVersion: "qdevbot.runtime-fingerprint/1" as const,
    environment: {
      kind: "conda" as const,
      path: "/controlled/runtime",
      pythonPath: "/controlled/runtime/bin/python",
    },
    python: {
      executableRealPath: "/controlled/runtime/bin/python",
      executableSha256: sha256("controlled-python"),
      prefixRealPath: "/controlled/runtime",
      basePrefixRealPath: "/controlled/runtime",
      basePackagesIncluded: false,
      sitePackagesRealPaths: ["/controlled/runtime/lib/python3.12/site-packages"],
      siteStartup: {
        policy: "hashed-not-executed-v1" as const,
        targetsAttested: false as const,
        sha256: sha256("controlled-site-startup"),
        pthFileCount: 0,
        executablePthFileCount: 0,
      },
      version: "3.12.8",
      implementation: "CPython",
      platform: "macOS-15",
      machine: "arm64",
    },
    packages: { qcodes: "0.56.0" },
    packageArtifacts: {},
    qcodesSchema: { path: "/controlled/runtime/qcodes/station.schema.json", sha256: sha256("qcodes-schema") },
    dependencies: dependencies.map((requirement) => ({
      requirement,
      distribution: requirement.split(/[<>=!~]/, 1)[0]!.toLowerCase(),
      installedVersion: "1.0.0",
      markerApplies: true,
      satisfied: true,
    })),
  };
  return {
    ...identity,
    fingerprintHash: sha256(canonicalJson(identity)),
    createdAt: "2026-07-30T00:00:00.000Z",
  };
}

async function driverWithAuthorizedPreserveProvider(
  provider: DesktopStationSafetyProvider,
): Promise<{
  driver: LocalDesktopRuntimeDriver;
  authority: DesktopStationSafetyProviderAuthority;
  snapshot: DesktopStationSnapshot;
  configDirectory: string;
  authorizationDriver: LocalDesktopRuntimeDriver;
  restartDriver: () => LocalDesktopRuntimeDriver;
}> {
  const projectPath = mkdtempSync(join(tmpdir(), "qdevbot-local-authorized-safety-provider-"));
  roots.push(projectPath);
  const configDirectory = mkdtempSync(join(tmpdir(), "qdevbot-local-safety-config-"));
  roots.push(configDirectory);
  const stationStoragePath = join(projectPath, "station-authority");
  const driverAssistant = new DesktopStationDriverAssistantService(
    stationStoragePath,
    () => suitePython(),
  );
  let draft = driverAssistant.saveDraft({ name: "Authorized Preserve Station" });
  const driverSource = [
    "class LabDriver:",
    "    def __init__(self, name, address=None):",
    "        self.name = name",
    "        self.address = address",
    "        self.add_parameter('voltage')",
    "",
  ].join("\n");
  const staged = await driverAssistant.stageDriverAttachment({
    draftId: draft.draftId,
    expectedRevision: draft.revision,
    target: { kind: "add" },
    sourceOrigin: "imported",
    sourceFileName: "lab_driver.py",
    source: driverSource,
    moduleName: "lab_driver",
    className: "LabDriver",
    dependencies: ["lab-sdk==1.0.0"],
    evidence: {
      manufacturer: "Reviewed Laboratory",
      model: "PRESERVE-1",
      transport: "visa",
      manualReference: "https://docs.example.invalid/preserve-1",
    },
  });
  draft = driverAssistant.confirmDriverReview({
    draftId: draft.draftId,
    expectedRevision: staged.draft.revision,
    attachmentId: staged.attachment.attachmentId,
    driverRevisionId: staged.driver.driverRevisionId,
    sourceSha256: staged.driver.sourceSha256,
    reviewedDigest: staged.driver.reviewedDigest,
    policyRevision: staged.driver.reviewPolicyRevision,
    confirmed: true,
  });
  const model: DesktopStructuredStationV1 = {
    schemaVersion: "qdevbot.station-yaml-builder/1",
    instruments: [{
      name: "meter",
      driverRevisionId: staged.driver.driverRevisionId,
      address: "USB0::1::INSTR",
      init: [],
      parameters: [{ path: "voltage", label: "Voltage", unit: "V" }],
    }],
  };
  const descriptor: DesktopStationControlDescriptorV1 = {
    schemaVersion: "qdevbot.station-control/1",
    health: {
      readbacks: [{ instrument: "meter", parameter: "voltage" }],
      identityQueries: [],
    },
    safetyProvider: {
      providerId: provider.providerId,
      providerRevision: provider.providerRevision,
      abortSummary: "Abort the reviewed source controller",
      finalizationSummary: "Preserve the reviewed declared source state",
      finalReadbacks: [{ instrument: "meter", parameter: "voltage" }],
      preserveStateSupported: true,
    },
  };
  const runtimeEnvironmentService = {
    fingerprint(dependencies: string[] = []) {
      return authorizedRuntimeFingerprint(dependencies);
    },
  };
  const stationDraftService = {
    async validate(
      input: { name: string; stationYaml: string; controlDescriptorJson?: string },
    ): Promise<DesktopStationDraftValidation> {
      const runtime = authorizedRuntimeFingerprint(["lab-sdk==1.0.0"]);
      return {
        importable: true,
        controlReady: false,
        controlReadiness: input.controlDescriptorJson ? "driver-unverified" : "missing-safety",
        validatedHash: sha256(`${input.name}\0${input.stationYaml}\0${input.controlDescriptorJson ?? "missing"}`),
        stationName: input.name,
        instruments: [{ name: "meter", driverType: "lab_driver.LabDriver", driverImportStatus: "not-probed" }],
        issues: [],
        userDriverCodeExecuted: false,
        source: {
          sourceKind: "bundled-fallback",
          repositoryPath: "bundled:instrMCP",
          repositoryRef: "origin/main",
          revision: "1".repeat(40),
          stationExamplePath: "examples/station.yaml",
          stationExampleHash: sha256("station-example"),
          qcodesVersion: runtime.packages.qcodes!,
          qcodesSchemaPath: runtime.qcodesSchema.path,
          qcodesSchemaHash: runtime.qcodesSchema.sha256,
          pythonExecutableRealPath: runtime.python.executableRealPath,
          pythonExecutableSha256: runtime.python.executableSha256,
        },
      };
    },
    parseValidatedControlDescriptor(input: { controlDescriptorJson?: string; validatedHash: string }) {
      if (!input.validatedHash) throw new Error("Station static validation evidence is missing.");
      return input.controlDescriptorJson
        ? JSON.parse(input.controlDescriptorJson) as DesktopStationControlDescriptorV1
        : undefined;
    },
  };
  let revisionAuthorityNow = new Date("2026-07-30T00:00:00.000Z");
  driverAssistant.saveProfileCandidate({
    draftId: draft.draftId,
    expectedDraftRevision: draft.revision,
    expectedCandidateRevision: null,
    model,
    controlDescriptor: descriptor,
  });
  const revisionService = new DesktopStationProfileRevisionService({
    storagePath: stationStoragePath,
    driverAssistant,
    stationDraftService,
    runtimeEnvironmentService,
    driverCapabilityService: {
      findReviewedParameterCapability: (input: { instrumentName: string }) => ({
        inventory: {
          instrumentName: input.instrumentName,
          inventoryId: sha256(`authorized-preserve-inventory:${input.instrumentName}`),
          parameters: [{ path: "voltage", gettable: true, settable: true }],
        },
        review: {
          reviewId: "00000000-0000-4000-8000-000000000001",
          reviewedParameterPathsSha256: sha256(canonicalJson(["voltage"])),
          allowedParameterPaths: ["voltage"],
        },
      }) as never,
      findReviewedInstalledPackageParameterCapability: () => null,
    },
    now: () => new Date(revisionAuthorityNow),
    randomTokenBytes: () => Buffer.alloc(32, 7),
  });
  const preview = await revisionService.preview({
    draftId: draft.draftId,
    expectedRevision: draft.revision,
  });
  const revision = await revisionService.commit({
    draftId: draft.draftId,
    expectedRevision: draft.revision,
    validationToken: preview.validationToken!,
  });
  const executionReview = revisionService.reviewDriverExecutionTrust({
    stationRevisionId: revision.stationRevisionId,
  });
  const executionAuthorization = revisionService.confirmDriverExecutionTrust({
    stationRevisionId: revision.stationRevisionId,
    confirmationToken: executionReview.confirmationToken,
    confirmed: true,
  });
  const executionRecord = revisionService.findVerifiedDriverExecutionAuthorizationRecord(revision.stationRevisionId);
  expect(executionRecord?.authorization).toEqual(executionAuthorization);
  expect(revisionService.verifyDriverExecutionAuthorizationReceipt(
    executionRecord!.authorization,
    executionRecord!.receipt,
  )).toBe(true);

  const stationSafetyProviderRegistry = new DesktopStationSafetyProviderRegistry();
  stationSafetyProviderRegistry.register({
    provider,
    implementationSha256: provider.providerRevision,
    provenance: "station-owned-reviewed-package",
  });
  const stationRegistry = new DesktopStationRegistry(join(projectPath, "station-library"), {
    driverExecutionAuthorizationReceiptVerifier: (authorization, receipt) => (
      revisionService.verifyDriverExecutionAuthorizationReceipt(authorization, receipt)
    ),
    driverExecutionAuthorizationRuntimeVerifier: (station) => {
      const dependencies = [...new Set((station.drivers ?? []).flatMap((driver) => driver.dependencies))].sort();
      return runtimeEnvironmentService.fingerprint(dependencies).fingerprintHash === station.runtimeFingerprintHash;
    },
  });
  const promotionService = new DesktopStationPromotionService({
    revisionService,
    stationDraftService,
    runtimeEnvironmentService,
    stationRegistry,
    providerResolver: (providerId, providerRevision) => (
      stationSafetyProviderRegistry.isInstalled(providerId, providerRevision)
    ),
    now: () => new Date("2026-07-30T00:01:00.000Z"),
  });
  const promoted = await promotionService.promote({ stationRevisionId: revision.stationRevisionId });
  expect(promoted.station).toMatchObject({
    controlReadiness: "driver-unverified",
    executionTrustStatus: "authorized",
    driverExecutionAuthorization: { authorizationId: executionAuthorization.authorizationId },
    driverExecutionAuthorizationReceipt: { recordMac: expect.stringMatching(/^[a-f0-9]{64}$/) },
  });
  const probeSandbox = {
    async selfTest(runtime: Omit<DesktopRuntimeFingerprint, "createdAt">) {
      return {
        schemaVersion: "qdevbot.driver-probe-sandbox-attestation/1" as const,
        providerId: "qdevbot.macos-seatbelt" as const,
        policyRevision: "qdevbot.macos-seatbelt/1",
        sandboxExecutablePath: "/usr/bin/sandbox-exec" as const,
        sandboxExecutableSha256: sha256("test-sandbox-executable"),
        profileSha256: sha256("test-sandbox-profile"),
        workerSha256: sha256("test-sandbox-worker"),
        runtimeFingerprintHash: runtime.fingerprintHash,
        selfTestHash: sha256(`test-sandbox-self-test\0${runtime.fingerprintHash}`),
        verifiedAt: "2026-07-30T00:01:30.000Z",
      };
    },
    async probeDriver(input) {
      return {
        driverRevisionId: input.driver.driverRevisionId,
        sourceSha256: input.driver.sourceSha256,
        moduleName: input.driver.moduleName,
        className: input.driver.className,
        staticInspection: "verified" as const,
        sandboxObservation: "clean-exit" as const,
        status: "observed" as const,
        durationMs: 1,
        userDriverCodeExecuted: true,
        trustedImportCompletion: false as const,
      };
    },
  } satisfies DesktopDriverProbeSandbox;
  const probeService = new DesktopStationDriverProbeService({
    revisionService,
    runtimeEnvironmentService,
    stationRegistry,
    sandbox: probeSandbox,
    now: () => new Date("2026-07-30T00:02:00.000Z"),
    createProbeId: () => "77777777-7777-4777-8777-777777777777",
  });
  revisionAuthorityNow = new Date("2026-07-30T00:02:01.000Z");
  const probed = await probeService.probe({
    stationId: promoted.station.stationId,
    stationRevisionId: revision.stationRevisionId,
  });
  expect(probed).toMatchObject({
    station: {
      controlReadiness: "ready",
      executionTrustStatus: "authorized",
      driverProbe: { status: "observed" },
      driverProbeReceipt: { recordMac: expect.stringMatching(/^[a-f0-9]{64}$/) },
    },
    probe: {
      status: "observed",
      runtimeFingerprintHash: revision.runtimeFingerprintHash,
      drivers: [{
        driverRevisionId: staged.driver.driverRevisionId,
        sourceSha256: staged.driver.sourceSha256,
        status: "observed",
      }],
    },
  });
  const runtime = runtimeEnvironmentService.fingerprint(["lab-sdk==1.0.0"]);
  const snapshot = stationRegistry.snapshot(projectPath, promoted.station.stationId, {
    interpreter: runtime.python.executableRealPath,
    dependencies: ["lab-sdk==1.0.0"],
    endpoint: { url: "http://127.0.0.1:8123/mcp", transport: "http", local: true },
  });
  expect(snapshot).toMatchObject({
    executionTrustStatus: "authorized",
    stationRevisionId: revision.stationRevisionId,
    driverExecutionAuthorization: { authorizationId: executionAuthorization.authorizationId },
  });

  const authority: DesktopStationSafetyProviderAuthority = {
    schemaVersion: "qdevbot.station-safety-authority/1",
    stationId: snapshot.stationId,
    stationRevisionId: revision.stationRevisionId,
    snapshotId: snapshot.snapshotId,
    manifestSha256: sha256(readFileSync(snapshot.manifestPath, "utf8")),
    stationYamlSha256: snapshot.profileHash,
    controlDescriptorSha256: snapshot.controlDescriptorHash,
    runtimeFingerprintHash: runtime.fingerprintHash,
    endpointIdentitySha256: sha256(JSON.stringify(snapshot.endpoint)),
    credentialRef: null,
    providerId: provider.providerId,
    providerRevision: provider.providerRevision,
    providerImplementationSha256: provider.providerRevision,
    driverSourceSha256s: snapshot.driverSources.map((source) => source.sha256).sort(),
    healthReadbacks: descriptor.health.readbacks,
    identityQueries: descriptor.health.identityQueries,
    finalReadbacks: descriptor.safetyProvider.finalReadbacks,
    preserveStateSupported: true,
  };
  const authorizationService = new DesktopStationSafetyProviderAuthorizationService(
    join(projectPath, ".qdevbot", "station-safety-authorizations"),
  );
  const evidence = authorizationService.issue({
    authority,
    manualEvidenceSha256: sha256("reviewed-preserve-hardware-protocol"),
    confirmed: true,
    confirmedAt: "2026-07-30T00:00:00.000Z",
  });
  expect(evidence.authorization.authoritySha256).toBe(canonicalStationSafetyAuthorityHash(authority));
  const authorizedSafetyRegistry = new DesktopStationSafetyProviderRegistry({
    verifyAuthorization: authorizationService.verify.bind(authorizationService),
  });
  authorizedSafetyRegistry.register({
    provider,
    implementationSha256: provider.providerRevision,
    provenance: "station-owned-reviewed-package",
  });
  expect(authorizedSafetyRegistry.resolve(authority, evidence)).toMatchObject({
    providerId: provider.providerId,
    providerRevision: provider.providerRevision,
  });
  const executionAuthorizationVerifier = (
    authorization: Parameters<NonNullable<LocalDesktopRuntimeDriverOptions["stationSnapshotExecutionAuthorizationVerifier"]>>[0],
    receipt: Parameters<NonNullable<LocalDesktopRuntimeDriverOptions["stationSnapshotExecutionAuthorizationVerifier"]>>[1],
    _candidate: Parameters<NonNullable<LocalDesktopRuntimeDriverOptions["stationSnapshotExecutionAuthorizationVerifier"]>>[2],
  ) => {
    if (!revisionService.verifyDriverExecutionAuthorizationReceipt(authorization, receipt)) return false;
    const bundle = revisionService.getVerifiedCommittedRevisionBundle(authorization.authority.stationRevisionId);
    const dependencies = [...new Set(authorization.authority.drivers.flatMap((driver) => driver.dependencies))].sort();
    const currentRuntime = runtimeEnvironmentService.fingerprint(dependencies);
    return currentRuntime.fingerprintHash === authorization.authority.runtimeFingerprintHash
      && bundle.manifestSha256 === authorization.authority.manifestSha256
      && bundle.revision.stationYamlSha256 === authorization.authority.stationYamlSha256
      && bundle.revision.controlDescriptorSha256 === authorization.authority.controlDescriptorSha256;
  };
  const restartDriver = () => new LocalDesktopRuntimeDriver({
      projectPath,
      stationSafetyProviderRegistry: authorizedSafetyRegistry,
      stationSnapshotExecutionAuthorizationVerifier: executionAuthorizationVerifier,
    });
  return {
    driver: restartDriver(),
    authority,
    snapshot,
    configDirectory,
    authorizationDriver: new LocalDesktopRuntimeDriver({
      projectPath,
      configDirectory,
      stationSafetyProviderRegistry: authorizedSafetyRegistry,
      stationSnapshotExecutionAuthorizationVerifier: executionAuthorizationVerifier,
    }),
    restartDriver,
  };
}

function safetyProvider(overrides: Partial<DesktopStationSafetyProvider> = {}): DesktopStationSafetyProvider {
  return {
    providerId: SIMULATED_STATION_PROVIDER_ID,
    providerRevision: SIMULATED_STATION_PROVIDER_REVISION,
    checkHealth: vi.fn(async () => ({ healthy: true, readbacks: [] })),
    abort: vi.fn(async (operationId: string) => ({
      operationId,
      steps: [{ stepId: "abort-source", status: "completed" as const, detail: "source abort completed" }],
    })),
    finalize: vi.fn(async (operationId: string) => ({
      operationId,
      steps: [{ stepId: "zero-source", status: "completed" as const, detail: "source finalized at zero" }],
    })),
    readFinal: vi.fn(async (operationId: string) => ({
      operationId,
      safe: true,
      ruleId: "frozen-final-readbacks-v1",
      readbacks: [{ instrument: "source", parameter: "voltage", value: 0, observedAt: new Date().toISOString() }],
    })),
    ...overrides,
  };
}

async function loadDynamicMalformedSafetyProvider(
  phase: "abort" | "finalize" | "read-final",
  malformedExpression: string,
  calls: string[],
): Promise<DesktopStationSafetyProvider> {
  const root = mkdtempSync(join(process.cwd(), "tests", "desktop", "fixtures", ".dynamic-malformed-provider-"));
  roots.push(root);
  const modulePath = join(root, "provider.mjs");
  writeFileSync(modulePath, [
    "export function createProvider(calls) {",
    "  return {",
    `    providerId: ${JSON.stringify(SIMULATED_STATION_PROVIDER_ID)},`,
    `    providerRevision: ${JSON.stringify(SIMULATED_STATION_PROVIDER_REVISION)},`,
    "    async checkHealth() { return { healthy: true, readbacks: [] }; },",
    `    async abort(operationId) { calls.push('abort'); return ${phase === "abort" ? malformedExpression : "{ operationId, steps: [{ stepId: 'abort-source', status: 'completed', detail: 'abort complete' }] }"}; },`,
    `    async finalize(operationId) { calls.push('finalize'); return ${phase === "finalize" ? malformedExpression : "{ operationId, steps: [{ stepId: 'zero-source', status: 'completed', detail: 'finalize complete' }] }"}; },`,
    `    async readFinal(operationId) { calls.push('read-final'); return ${phase === "read-final" ? malformedExpression : "{ operationId, safe: true, ruleId: 'frozen-final-readbacks-v1', readbacks: [{ instrument: 'demo_gate', parameter: 'dac1', value: 0, observedAt: new Date().toISOString() }] }"}; },`,
    "  };",
    "}",
    "",
  ].join("\n"));
  const module = await import(/* @vite-ignore */ pathToFileURL(modulePath).href) as {
    createProvider(callLog: string[]): DesktopStationSafetyProvider;
  };
  return module.createProvider(calls);
}

function identityConsentRuntime(options: { prerequisitesReady?: boolean; startTimeoutMs?: number } = {}) {
  const root = mkdtempSync(join(tmpdir(), "qdevbot-identity-consent-"));
  roots.push(root);
  const projectPath = join(root, "project");
  const snapshotId = "qdsnap_identity_consent";
  const store = DesktopProjectStore.create(projectPath, "Identity consent authority");
  const snapshotRoot = join(projectPath, ".qdevbot", "station-snapshots", snapshotId);
  const profilePath = join(snapshotRoot, "station.yaml");
  const descriptorPath = join(snapshotRoot, "station.control.json");
  const manifestPath = join(snapshotRoot, "snapshot.json");
  const descriptor: DesktopStationControlDescriptorV1 = {
    schemaVersion: "qdevbot.station-control/1",
    health: {
      readbacks: [{ instrument: "source", parameter: "voltage" }],
      identityQueries: [
        { instrument: "wrapper", parameter: "identity" },
        { instrument: "wrapper", parameter: "firmware" },
      ],
    },
    safetyProvider: simulatedStationControlDescriptor().safetyProvider,
  };
  const profile = "instruments: {}\n";
  mkdirSync(snapshotRoot, { recursive: true });
  writeFileSync(profilePath, profile);
  writeFileSync(descriptorPath, JSON.stringify(descriptor));
  const snapshot: DesktopStationSnapshot = {
    snapshotId,
    stationId: "qdst_identity_consent",
    profilePath,
    manifestPath,
    profileHash: sha256(profile),
    controlDescriptorPath: descriptorPath,
    controlDescriptorHash: sha256(JSON.stringify(descriptor)),
    safetyProvider: { providerId: "test.provider", providerRevision: "test-revision" },
    driverSources: [],
    interpreter: "/managed/python",
    dependencies: ["qcodes==0.56.0"],
    endpoint: { url: "http://127.0.0.1:8123/mcp", transport: "http", local: true },
    createdAt: "2026-07-29T00:00:00.000Z",
    executionTrustStatus: "bundled-pinned",
    stationRevisionId: sha256("station-revision-7"),
    stationRevisionManifestSha256: sha256("station-revision-manifest-7"),
  };
  writeFileSync(manifestPath, JSON.stringify(snapshot));

  let attestedSnapshotId = snapshotId;
  const readbackBatches: Array<Array<{ instrument: string; parameter: string; fresh: true }>> = [];
  const mcp = {
    getToolNames: vi.fn(() => [
      "notebook_server_status",
      "notebook_kernel_status",
      "notebook_read_variable",
      "notebook_read_active_cell",
      "notebook_execute_code",
      "qcodes_instrument_info",
      "qcodes_get_parameter_info",
      "qcodes_get_parameter_values",
      "measureit_get_status",
    ]),
    callUnfiltered: vi.fn(async (toolName: string, input: Record<string, unknown>) => {
      if (toolName === "notebook_server_status") {
        return options.prerequisitesReady === false
          ? { status: "stopped", mode: "unsafe", dangerous: false, enabled_options: ["measureit"] }
          : { status: "running", mode: "unsafe", dangerous: false, enabled_options: ["measureit"] };
      }
      if (toolName === "notebook_kernel_status") return { state: "idle" };
      if (toolName === "notebook_read_variable" && input.name === "qdevbot_binding") {
        return { repr: `${attestedSnapshotId}:binding-nonce` };
      }
      if (toolName === "notebook_read_variable" && input.name === "qdevbot_instrmcp_frontend") {
        return {
          type: "dict",
          repr_truncated: false,
          repr: "{'schemaVersion': 1, 'connected': True, 'target': 'mcp:toolbar_control', 'connectedAt': '2026-07-29T00:00:00Z', 'connectionCount': 1, 'nonce': 'frontend-nonce', 'package': {'name': 'instrmcp', 'version': '2.4.4', 'revision': 'cdccd7ca3dfdbda7ef75cc63225a571b7d8db21f'}}",
        };
      }
      if (toolName === "qcodes_instrument_info") {
        return { instruments: [{ name: "source", type: "Source" }, { name: "wrapper", type: "Wrapper" }] };
      }
      if (toolName === "qcodes_get_parameter_info") return {};
      if (toolName === "qcodes_get_parameter_values") {
        const queries = JSON.parse(String(input.queries)) as Array<{ instrument: string; parameter: string; fresh: true }>;
        readbackBatches.push(structuredClone(queries));
        return queries.map((query) => ({
          query,
          instrument: query.instrument,
          parameter: query.parameter,
          value: query.parameter === "identity"
            ? "ACME,WRAPPER,1"
            : query.parameter === "firmware" ? "FW-7" : 0.25,
          source: "live",
          stale: false,
        }));
      }
      if (toolName === "measureit_get_status") return { measurements: [] };
      throw new Error(`Unexpected MCP tool ${toolName}`);
    }),
  };
  const driver = new LocalDesktopRuntimeDriver({ projectPath, startTimeoutMs: options.startTimeoutMs });
  (driver as unknown as { mcp: typeof mcp }).mcp = mcp;
  mkdirSync(join(projectPath, "notebooks"), { recursive: true });
  writeFileSync(join(projectPath, "notebooks", "main.ipynb"), JSON.stringify({ cells: [], metadata: {}, nbformat: 4, nbformat_minor: 5 }));
  const experiment = store.createExperiment({
    name: "Active identity control",
    stationSnapshotId: snapshot.snapshotId,
  });
  const session = store.createSession({
    experimentId: experiment.experimentId,
    kernelMode: "control",
    model: "gpt-5.6-terra",
  });
  const scope: DesktopIdentityQueryConsentScope = {
    projectId: store.getProject().projectId,
    experimentId: experiment.experimentId,
    sessionId: session.sessionId,
    stationSnapshotId: snapshot.snapshotId,
  };
  const controlBinding = {
    kernelId: "control-kernel",
    snapshotId,
    identityQueryConsentScope: structuredClone(scope),
    nonce: "binding-nonce",
    frontendAttestationNonce: "frontend-nonce",
    startupStatusPath: join(root, "startup.json"),
    observabilityPath: join(root, "observability.json"),
    consentPath: join(root, "consent.json"),
    notebookPath: experiment.mainNotebook,
  };
  (driver as unknown as { controlBinding: Record<string, unknown> }).controlBinding = controlBinding;
  const rebindControlSnapshot = (nextSnapshotId: string): void => {
    attestedSnapshotId = nextSnapshotId;
    controlBinding.snapshotId = nextSnapshotId;
    controlBinding.identityQueryConsentScope.stationSnapshotId = nextSnapshotId;
    (driver as unknown as { controlBinding: Record<string, unknown> }).controlBinding = controlBinding;
  };
  const rebindControlScope = (nextScope: DesktopIdentityQueryConsentScope): void => {
    attestedSnapshotId = nextScope.stationSnapshotId;
    controlBinding.snapshotId = nextScope.stationSnapshotId;
    controlBinding.identityQueryConsentScope = structuredClone(nextScope);
    (driver as unknown as { controlBinding: Record<string, unknown> }).controlBinding = controlBinding;
  };
  return {
    descriptor,
    driver,
    experiment,
    mcp,
    projectPath,
    readbackBatches,
    rebindControlScope,
    rebindControlSnapshot,
    scope,
    session,
    snapshot,
    store,
  };
}

function pauseAfterOrdinaryHealthReadback(runtime: ReturnType<typeof identityConsentRuntime>): {
  reached: Promise<void>;
  release: () => void;
} {
  const originalCall = runtime.mcp.callUnfiltered.getMockImplementation();
  if (!originalCall) throw new Error("Identity-consent MCP test double has no implementation.");
  let markReached!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => { markReached = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  let paused = false;

  runtime.mcp.callUnfiltered.mockImplementation(async (toolName, input) => {
    const result = await originalCall(toolName, input);
    if (!paused && toolName === "qcodes_get_parameter_values") {
      const queries = JSON.parse(String(input.queries)) as Array<{
        instrument: string;
        parameter: string;
        fresh: true;
      }>;
      if (
        queries.length === 1
        && queries[0]?.instrument === "source"
        && queries[0].parameter === "voltage"
        && queries[0].fresh === true
      ) {
        paused = true;
        markReached();
        await released;
      }
    }
    return result;
  });

  return { reached, release };
}

type StructuredMcpCall = [toolName: string, input: Record<string, unknown>];

function structuredMcpCallHistory(mcp: ReturnType<typeof identityConsentRuntime>["mcp"]): StructuredMcpCall[] {
  return mcp.callUnfiltered.mock.calls.map(([toolName, input]) => {
    const normalized = structuredClone(input);
    if (toolName === "qcodes_get_parameter_values") {
      normalized.queries = typeof input.queries === "string"
        ? JSON.parse(input.queries) as unknown
        : structuredClone(input.queries);
    }
    return [toolName, normalized];
  });
}

const readinessMetadataCalls = (): StructuredMcpCall[] => [
  ["notebook_server_status", { detailed: true }],
  ["notebook_kernel_status", { detailed: true }],
  ["notebook_read_variable", { name: "qdevbot_binding", detailed: true }],
  ["notebook_read_variable", { name: "qdevbot_instrmcp_frontend", detailed: true }],
  ["qcodes_instrument_info", { name: "*", with_values: false, detailed: false }],
  ["qcodes_get_parameter_info", { instrument: "source", parameter: "voltage", detailed: false }],
];

const readbackCall = (
  queries: Array<{ instrument: string; parameter: string; fresh: true }>,
): StructuredMcpCall => ["qcodes_get_parameter_values", { queries, detailed: true }];

const ordinaryHealthCalls = (): StructuredMcpCall[] => [
  ...readinessMetadataCalls(),
  readbackCall([{ instrument: "source", parameter: "voltage", fresh: true }]),
];

const consentedHealthCalls = (): StructuredMcpCall[] => [
  ...ordinaryHealthCalls(),
  readbackCall([
    { instrument: "wrapper", parameter: "identity", fresh: true },
    { instrument: "wrapper", parameter: "firmware", fresh: true },
  ]),
];

const identityScopeRejectionPattern = /(?:identity[- ]?query|identity consent).*(?:active|scope|authority|session|terminal|ambiguous)|(?:active|inactive|terminal|ambiguous).*(?:identity|consent|session|scope|authority)|(?:scope|authority|session).*(?:not active|does not match.*active|terminal|ambiguous)/i;
const projectMetadataRejectionPattern = /(?:project.*(?:metadata|not initialized|missing|invalid|corrupt)|(?:missing|invalid|corrupt).*project|identity.*project.*(?:scope|authority))/i;
const analysisScopeRejectionPattern = /(?:identity|consent).*(?:analysis|active control|control session|scope|authority)|analysis.*(?:identity|consent|control)/i;
const controlBindingRejectionPattern = /(?:identity|consent).*(?:control|runtime).*binding.*(?:project|experiment|session|scope|authority)|(?:project|experiment|session|scope|authority).*(?:does not match|mismatch|not bound).*binding/i;

function expectExactMcpHistory(
  mcp: ReturnType<typeof identityConsentRuntime>["mcp"],
  expected: StructuredMcpCall[],
): void {
  expect(structuredMcpCallHistory(mcp)).toEqual(expected);
}

function persistSnapshot(snapshot: DesktopStationSnapshot): void {
  writeFileSync(snapshot.manifestPath, JSON.stringify(snapshot));
}

function cloneSnapshot(snapshot: DesktopStationSnapshot, snapshotId: string): DesktopStationSnapshot {
  const root = join(snapshot.manifestPath, "..");
  const snapshotRoot = join(root, "..", snapshotId);
  mkdirSync(snapshotRoot, { recursive: true });
  const profilePath = join(snapshotRoot, "station.yaml");
  const controlDescriptorPath = join(snapshotRoot, "station.control.json");
  const manifestPath = join(snapshotRoot, "snapshot.json");
  writeFileSync(profilePath, readFileSync(snapshot.profilePath, "utf8"));
  writeFileSync(controlDescriptorPath, readFileSync(snapshot.controlDescriptorPath, "utf8"));
  const cloned: DesktopStationSnapshot = {
    ...structuredClone(snapshot),
    snapshotId,
    profilePath,
    controlDescriptorPath,
    manifestPath,
  };
  persistSnapshot(cloned);
  return cloned;
}

interface FrozenFileExchange {
  supported: boolean;
  finish: (allowEarlyRejection: boolean) => Promise<boolean>;
}

async function exchangeFrozenFileAfterValidatedRead(
  targetPath: string,
  replacement: Buffer,
  mode: "replace" | "symlink",
): Promise<FrozenFileExchange> {
  if (process.platform === "win32") {
    return { supported: false, finish: async () => false };
  }
  const trustedBytes = readFileSync(targetPath);
  const replacementPath = join(dirname(targetPath), `.path-exchange-${mode}-${sha256(targetPath)}.replacement`);
  const completionPath = `${replacementPath}.complete`;
  const exchangeScript = [
    "const fs = require('node:fs');",
    "const [path, trustedBase64, replacementPath, mode, completionPath] = process.argv.slice(1);",
    "const fd = fs.openSync(path, 'w');",
    "fs.writeSync(fd, Buffer.from(trustedBase64, 'base64'));",
    "fs.unlinkSync(path);",
    "if (mode === 'symlink') fs.symlinkSync(replacementPath, path);",
    "else fs.copyFileSync(replacementPath, path);",
    "fs.writeFileSync(completionPath, 'complete');",
    "fs.closeSync(fd);",
  ].join("\n");
  const childArguments = [
    targetPath,
    trustedBytes.toString("base64"),
    replacementPath,
    mode,
    completionPath,
  ];
  const terminateChildren = async (children: Array<ReturnType<typeof spawn>>): Promise<void> => {
    const exits = children.map((child) => {
      if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
      return new Promise<void>((resolve) => {
        child.once("error", () => resolve());
        child.once("exit", () => resolve());
        child.once("close", () => resolve());
      });
    });
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error("Descriptor exchange setup cleanup timed out.")),
        2_000,
      );
      void Promise.all(exits).then(() => {
        clearTimeout(timeout);
        resolve();
      });
    });
  };
  let watchdog: ReturnType<typeof spawn> | null = null;
  let writer: ReturnType<typeof spawn> | null = null;
  try {
    writeFileSync(replacementPath, replacement);
    watchdog = spawn(process.execPath, [
      "-e",
      [
        "const fs = require('node:fs');",
        "const [path, trustedBase64, replacementPath, mode, completionPath] = process.argv.slice(1);",
        "process.stdout.write('ready\\n');",
        "setTimeout(() => {",
        "  if (fs.existsSync(completionPath)) return;",
        "  try {",
        "    if (!fs.lstatSync(path).isFIFO()) return;",
        "    const fd = fs.openSync(path, 'w');",
        "    fs.writeSync(fd, Buffer.from(trustedBase64, 'base64'));",
        "    fs.unlinkSync(path);",
        "    if (mode === 'symlink') fs.symlinkSync(replacementPath, path);",
        "    else fs.copyFileSync(replacementPath, path);",
        "    fs.writeFileSync(completionPath, 'complete');",
        "    fs.closeSync(fd);",
        "  } catch {}",
        "}, 1_000);",
      ].join("\n"),
      ...childArguments,
    ], { stdio: ["ignore", "pipe", "ignore"] });
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        watchdog?.kill("SIGKILL");
        reject(new Error("Descriptor exchange watchdog did not become ready."));
      }, 2_000);
      let ready = false;
      const failBeforeReady = (error: Error) => {
        if (ready) return;
        clearTimeout(timeout);
        reject(error);
      };
      watchdog!.once("error", (error) => failBeforeReady(error));
      watchdog!.once("exit", (code) => failBeforeReady(new Error(`Descriptor exchange watchdog exited ${code} before readiness.`)));
      watchdog!.stdout.on("data", (chunk) => {
        if (ready || !String(chunk).includes("ready")) return;
        ready = true;
        clearTimeout(timeout);
        resolve();
      });
    });
    rmSync(targetPath);
    execFileSync("mkfifo", [targetPath], { timeout: 2_000 });
    try {
      writer = spawn(process.execPath, ["-e", exchangeScript, ...childArguments], {
        stdio: ["ignore", "ignore", "ignore"],
      });
    } catch {
      // The already-ready watchdog remains responsible for unblocking the FIFO read.
    }
  } catch (setupError) {
    let cleanupError: unknown;
    try {
      await terminateChildren([watchdog, writer].filter((child): child is ReturnType<typeof spawn> => child !== null));
    } catch (error) {
      cleanupError = error;
    } finally {
      rmSync(targetPath, { force: true });
      rmSync(completionPath, { force: true });
      rmSync(replacementPath, { force: true });
      writeFileSync(targetPath, trustedBytes);
    }
    if (cleanupError) {
      throw new Error(
        `Descriptor exchange setup failed and cleanup did not complete: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
        { cause: setupError },
      );
    }
    throw setupError;
  }
  const children = writer ? [writer, watchdog!] : [watchdog!];
  const exited = children.map((child) => {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    return new Promise<void>((resolve) => {
      child.once("error", () => resolve());
      child.once("exit", () => resolve());
      child.once("close", () => resolve());
    });
  });
  return {
    supported: true,
    finish: async (allowEarlyRejection: boolean): Promise<boolean> => {
      if (!allowEarlyRejection) {
        await new Promise<void>((resolve) => {
          let settled = false;
          const settle = () => {
            if (settled) return;
            settled = true;
            clearInterval(markerPoll);
            clearTimeout(naturalCompletionTimeout);
            resolve();
          };
          const markerPoll = setInterval(() => {
            if (existsSync(completionPath)) settle();
          }, 5);
          const naturalCompletionTimeout = setTimeout(settle, 1_500);
          void Promise.all(exited).then(settle);
          if (existsSync(completionPath)) settle();
        });
      }
      for (const child of children) {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }
      let completed = false;
      try {
        await new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(
            () => reject(new Error("Descriptor exchange helper cleanup timed out.")),
            2_000,
          );
          void Promise.all(exited).then(() => {
            clearTimeout(timeout);
            resolve();
          });
        });
        completed = existsSync(completionPath);
      } finally {
        rmSync(targetPath, { force: true });
        rmSync(completionPath, { force: true });
        rmSync(replacementPath, { force: true });
      }
      if (!completed && !allowEarlyRejection) {
        throw new Error("Descriptor exchange did not complete and the runtime did not reject the non-regular descriptor first.");
      }
      return completed;
    },
  };
}

function exchangeDescriptorAfterValidatedRead(
  snapshot: DesktopStationSnapshot,
  replacement: DesktopStationControlDescriptorV1,
  mode: "replace" | "symlink",
): Promise<{ finish: (allowEarlyRejection: boolean) => Promise<boolean> }> {
  return exchangeFrozenFileAfterValidatedRead(
    snapshot.controlDescriptorPath,
    Buffer.from(JSON.stringify(replacement)),
    mode,
  );
}

interface FakeProjectServerInternals {
  baseUrl: string | null;
  child: {
    kill(signal?: NodeJS.Signals | number): boolean;
    pid?: number;
    killed?: boolean;
    exitCode?: number | null;
    signalCode?: NodeJS.Signals | null;
  } | null;
  controlBinding: Record<string, unknown> | null;
  deviceWriteBroker: unknown | null;
  projectPath: string | null;
  runtimePath: string | null;
  token: string | null;
  getExactRuntimeDependencies(): string[];
  getKernelRuntime(pythonPath: string, dependencies?: readonly string[]): {
    importPaths: string[];
    windowsDllDirectories: string[];
    environmentRoot: string;
    scriptsPath: string;
  };
  waitForJupyter(): Promise<void>;
}

interface ProjectServerInternalsSnapshot {
  baseUrl: string | null;
  child: FakeProjectServerInternals["child"];
  controlBinding: Record<string, unknown> | null;
  deviceWriteBroker: unknown | null;
  brokerStatus: ReturnType<LocalDesktopRuntimeDriver["getDeviceWriteBrokerStatus"]> | null;
  projectPath: string | null;
  runtimePath: string | null;
  token: string | null;
}

function captureProjectServerInternals(
  driver: LocalDesktopRuntimeDriver,
  internals: FakeProjectServerInternals,
): ProjectServerInternalsSnapshot {
  return {
    baseUrl: internals.baseUrl,
    child: internals.child,
    controlBinding: internals.controlBinding === null ? null : structuredClone(internals.controlBinding),
    deviceWriteBroker: internals.deviceWriteBroker,
    brokerStatus: internals.deviceWriteBroker === null ? null : structuredClone(driver.getDeviceWriteBrokerStatus()),
    projectPath: internals.projectPath,
    runtimePath: internals.runtimePath,
    token: internals.token,
  };
}

function expectProjectServerInternalsPreserved(
  driver: LocalDesktopRuntimeDriver,
  internals: FakeProjectServerInternals,
  before: ProjectServerInternalsSnapshot,
  checkpoint: string,
): void {
  const after = captureProjectServerInternals(driver, internals);
  expect.soft(after.baseUrl, `${checkpoint}: base URL`).toBe(before.baseUrl);
  expect.soft(after.child, `${checkpoint}: child identity`).toBe(before.child);
  expect.soft(after.controlBinding, `${checkpoint}: control binding`).toEqual(before.controlBinding);
  expect.soft(after.deviceWriteBroker, `${checkpoint}: broker identity`).toBe(before.deviceWriteBroker);
  expect.soft(after.brokerStatus, `${checkpoint}: broker status`).toEqual(before.brokerStatus);
  expect.soft(after.projectPath, `${checkpoint}: Project path`).toBe(before.projectPath);
  expect.soft(after.runtimePath, `${checkpoint}: runtime path`).toBe(before.runtimePath);
  expect.soft(after.token, `${checkpoint}: token`).toBe(before.token);
}

function writeConfigConsumingJupyterRuntime(root: string): { pythonPath: string; spawnLedgerPath: string } {
  const spawnLedgerPath = join(root, "fake-jupyter-spawns.jsonl");
  const pythonPath = writeFakeInterpreter(root, "fake-jupyter-runtime", [
    "const crypto = require('node:crypto');",
    "const fs = require('node:fs');",
    `const spawnLedgerPath = ${JSON.stringify(spawnLedgerPath)};`,
    "const configArgument = process.argv.find((argument) => argument.startsWith('--config='));",
    "if (!configArgument) process.exit(31);",
    "const configPath = configArgument.slice('--config='.length);",
    "const config = fs.readFileSync(configPath, 'utf8');",
    "const workspaceAssignment = config.match(/^c\\.LabApp\\.workspaces_dir = (.+)$/m)?.[1];",
    "const record = {",
    "  configPath,",
    "  configSha256: crypto.createHash('sha256').update(config).digest('hex'),",
    "  cwd: fs.realpathSync(process.cwd()),",
    "  pid: process.pid,",
    "  workspacePath: workspaceAssignment === undefined ? null : JSON.parse(workspaceAssignment),",
    "};",
    "const runtimePath = require('node:path').dirname(configPath);",
    "const identity = (path) => { const stat = fs.statSync(path, { bigint: true }); return { canonicalPath: fs.realpathSync(path), dev: stat.dev.toString(), ino: stat.ino.toString() }; };",
    "const challenge = process.env.QDEVBOT_RUNTIME_ATTESTATION_CHALLENGE || null;",
    "const attestationPath = process.env.QDEVBOT_RUNTIME_ATTESTATION_PATH || null;",
    "const attestationFd = process.env.QDEVBOT_RUNTIME_ATTESTATION_FD || null;",
    "if (challenge && (attestationPath || attestationFd)) {",
    "  const kernelsPath = require('node:path').join(runtimePath, 'jupyter-path', 'kernels');",
    "  const attestation = { schemaVersion: 1, challenge, pid: process.pid, configSha256: record.configSha256, runtimeIdentity: identity(runtimePath), configIdentity: identity(configPath), workspaceIdentity: identity(record.workspacePath), kernelsIdentity: identity(kernelsPath), jupyterRuntimeIdentity: identity(require('node:path').join(runtimePath, 'jupyter-runtime')), analysisKernelJsonSha256: crypto.createHash('sha256').update(fs.readFileSync(require('node:path').join(kernelsPath, 'qdevbot-analysis', 'kernel.json'))).digest('hex') };",
    "  if (attestationPath) fs.writeFileSync(attestationPath, JSON.stringify(attestation));",
    "  else fs.writeFileSync(Number(attestationFd), JSON.stringify(attestation) + '\\n');",
    "}",
    "fs.appendFileSync(spawnLedgerPath, JSON.stringify(record) + '\\n');",
    "fs.writeFileSync(`${configPath}.consumed`, JSON.stringify(record));",
    "const stop = () => process.exit(0);",
    "const lifecycleFd = Number(process.env.QDEVBOT_RUNTIME_LIFECYCLE_FD);",
    "if (Number.isInteger(lifecycleFd)) {",
    "  const lifecycle = fs.createReadStream(null, { fd: lifecycleFd, autoClose: false });",
    "  lifecycle.resume();",
    "  lifecycle.on('end', stop);",
    "  lifecycle.on('error', stop);",
    "}",
    "process.on('SIGTERM', stop);",
    "process.on('SIGINT', stop);",
    "setInterval(() => {}, 1000);",
    "",
  ].join("\n"));
  return { pythonPath, spawnLedgerPath };
}

function fakeProjectServerHarness(
  projectPath: string,
  runtimeRoot: string,
  pythonPath: string,
  childReadyPath?: string,
  prebindProject = true,
): { driver: LocalDesktopRuntimeDriver; internals: FakeProjectServerInternals } {
  const driver = new LocalDesktopRuntimeDriver({
    ...(prebindProject ? { projectPath } : {}),
    runtimeRoot,
    pythonPath,
    startTimeoutMs: 2_000,
  });
  const internals = driver as unknown as FakeProjectServerInternals;
  vi.spyOn(internals, "getExactRuntimeDependencies").mockReturnValue([]);
  vi.spyOn(internals, "getKernelRuntime").mockImplementation((selectedPythonPath) => ({
    importPaths: [],
    windowsDllDirectories: [],
    environmentRoot: dirname(dirname(realpathSync(selectedPythonPath))),
    scriptsPath: dirname(realpathSync(selectedPythonPath)),
  }));
  vi.spyOn(internals, "waitForJupyter").mockImplementation(async () => {
    if (!childReadyPath) return;
    const deadline = Date.now() + 2_000;
    while (!existsSync(childReadyPath)) {
      if (Date.now() >= deadline) {
        const runtimePath = dirname(childReadyPath);
        const logPath = join(runtimePath, "jupyter.log");
        throw new Error(`Fake Jupyter child did not consume its startup config: ${JSON.stringify({
          childReadyPath,
          childPid: internals.child?.pid,
          configExists: existsSync(childReadyPath.replace(/\.consumed$/, "")),
          log: existsSync(logPath) ? readFileSync(logPath, "utf8") : "missing",
          runtimeEntries: existsSync(runtimePath) ? readdirSync(runtimePath).sort() : [],
        })}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  });
  return { driver, internals };
}

async function stopFakeProjectServer(
  driver: LocalDesktopRuntimeDriver,
  internals: FakeProjectServerInternals,
): Promise<void> {
  internals.child?.kill("SIGTERM");
  await driver.stopProjectServer();
}

function writeSyntheticPywin32Layout(
  root: string,
  pth = [
    "# .pth file for the PyWin32 extensions",
    "win32",
    "win32\\lib",
    "Pythonwin",
    "import pywin32_bootstrap",
    "",
  ].join("\n"),
): { sitePackages: string; evidence: WindowsPywin32DistributionEvidence } {
  const sitePackages = join(root, "Lib", "site-packages");
  const files = new Map<string, string>([
    ["win32/lib/pywin32_bootstrap.py", "# verified bootstrap fixture\n"],
    ["win32/lib/pywintypes.py", "VALUE = 'verified'\n"],
    ["win32/win32api.pyd", "verified win32 extension\n"],
    ["Pythonwin/pythonwin.py", "VALUE = 'verified'\n"],
    ["pywin32_system32/pywintypes312.dll", "verified pywintypes dll\n"],
    ["pywin32_system32/pythoncom312.dll", "verified pythoncom dll\n"],
    ["pywin32.pth", pth],
  ]);
  for (const [relativePath, bytes] of files) {
    const path = join(sitePackages, ...relativePath.split("/"));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes, "utf8");
  }
  const distInfo = join(sitePackages, "pywin32-311.dist-info");
  mkdirSync(distInfo, { recursive: true });
  const evidenceFiles = [...files].map(([relativePath]) => {
    const bytes = readFileSync(join(sitePackages, ...relativePath.split("/")));
    return {
      path: relativePath,
      size: bytes.length,
      sha256Base64Url: createHash("sha256").update(bytes).digest("base64url"),
    };
  });
  const recordPath = join(distInfo, "RECORD");
  writeFileSync(recordPath, `${evidenceFiles.map((file) => (
    `${file.path},sha256=${file.sha256Base64Url},${file.size}`
  )).join("\n")}\npywin32-311.dist-info/RECORD,,\n`, "utf8");
  return {
    sitePackages,
    evidence: {
      basePath: realpathSync(sitePackages),
      recordPath: resolve(recordPath),
      recordSha256: createHash("sha256").update(readFileSync(recordPath)).digest("hex"),
      files: evidenceFiles,
    },
  };
}

/**
 * A Streamable-HTTP stand-in for the control kernel's InstrMCP server: the
 * frontend attestation it reports can be detached or reattached, and it
 * counts the consent-gated calls that actually reached it.
 */
async function bindFakeControlMcp(options: { frontendMode?: "attested" | "safety-only" } = {}) {
  const fake = {
    connected: true,
    nonce: "frontend-nonce",
    executeRuns: 0,
    patchRuns: 0,
    calls: [] as string[],
    /** Tool calls answered "session not found" (HTTP 404) before dispatch. */
    notFound: [] as string[],
    /** The server restarts (forgets every session) right after the next attestation read. */
    restartAfterNextAttestationRead: false,
    /** The page detaches when the client re-establishes its session. */
    detachOnReinitialize: false,
  };
  const sessions = new Set<string>();
  let nextSession = 1;
  const tools = [
    "notebook_server_status",
    "notebook_kernel_status",
    "notebook_read_variable",
    "notebook_read_active_cell",
    "notebook_execute_code",
    "notebook_apply_patch",
    "qcodes_instrument_info",
    "qcodes_get_parameter_info",
    "qcodes_get_parameter_values",
    "measureit_get_status",
  ];
  const server = createHttpServer((request, response) => void (async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
      id?: number;
      method?: string;
      params?: { name?: string };
    };
    const reply = (status: number, payload?: unknown, headers: Record<string, string> = {}): void => {
      response.writeHead(status, { "Content-Type": "application/json", ...headers });
      response.end(payload === undefined ? "" : JSON.stringify(payload));
    };
    if (request.method === "DELETE") return reply(200);
    if (body.method === "initialize") {
      if (nextSession > 1 && fake.detachOnReinitialize) fake.connected = false;
      const session = `control-session-${nextSession++}`;
      sessions.add(session);
      return reply(200, {
        jsonrpc: "2.0",
        id: body.id,
        result: { protocolVersion: "2024-11-05", capabilities: {} },
      }, { "mcp-session-id": session });
    }
    if (!sessions.has(String(request.headers["mcp-session-id"]))) {
      if (body.method === "tools/call") fake.notFound.push(body.params?.name ?? "");
      return reply(404, { jsonrpc: "2.0", id: "server-error", error: { code: -32600, message: "Session not found" } });
    }
    if (body.id === undefined) return reply(202);
    if (body.method === "tools/list") {
      return reply(200, { jsonrpc: "2.0", id: body.id, result: { tools: tools.map((name) => ({ name })) } });
    }
    if (body.method === "resources/list") return reply(200, { jsonrpc: "2.0", id: body.id, result: { resources: [] } });
    if (body.method !== "tools/call") return reply(200, { jsonrpc: "2.0", id: body.id, result: {} });
    const name = body.params?.name ?? "";
    fake.calls.push(name);
    let payload: unknown = { success: true };
    if (name === "notebook_read_variable") {
      if (fake.restartAfterNextAttestationRead) {
        fake.restartAfterNextAttestationRead = false;
        sessions.clear();
      }
      payload = {
        type: "dict",
        repr_truncated: false,
        repr: `{'schemaVersion': 1, 'connected': ${fake.connected ? "True" : "False"}, 'target': 'mcp:toolbar_control', 'connectionCount': ${fake.connected ? 1 : 0}, 'nonce': '${fake.nonce}'}`,
      };
    }
    if (name === "notebook_execute_code") fake.executeRuns += 1;
    if (name === "notebook_apply_patch") fake.patchRuns += 1;
    reply(200, { jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify(payload) }] } });
  })());
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fake control MCP server did not bind");
  const { driver, snapshot } = identityConsentRuntime({ startTimeoutMs: 5_000 });
  const internals = driver as unknown as { mcp: unknown; controlBinding: Record<string, unknown> };
  internals.controlBinding.mcpEndpoint = `http://127.0.0.1:${address.port}/mcp`;
  internals.mcp = null;
  await driver.bindInstrMcp("control-kernel", snapshot.snapshotId);
  const broker = driver.getDeviceWriteBroker();
  if (options.frontendMode !== "safety-only") {
    await broker.setNormalWritesAuthorized(true, { expectedEpoch: broker.getStatus().epoch, expectedKernelId: "control-kernel" });
  }
  internals.controlBinding.frontendMode = options.frontendMode ?? "attested";
  const agent = driver.getAgentInstrMcpAdapter();
  if (!agent) throw new Error("The driver did not expose its InstrMCP connection.");
  return {
    agent,
    broker,
    driver,
    fake,
    snapshotId: snapshot.snapshotId,
    close: async () => {
      await agent.disconnect().catch(() => undefined);
      server.closeAllConnections();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}

function mcpText(result: unknown): unknown {
  return JSON.parse((result as { content: Array<{ text: string }> }).content[0]!.text);
}

function ledgerKinds(broker: { ledgerPath: string }): string[] {
  return readFileSync(broker.ledgerPath, "utf8").split("\n").filter(Boolean)
    .map((line) => (JSON.parse(line) as { kind: string }).kind);
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

describe("LocalDesktopRuntimeDriver validator projection", () => {
  it("accepts only the exact hash-bound pywin32 import and DLL layout", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-pywin32-layout-"));
    roots.push(root);
    const fixture = writeSyntheticPywin32Layout(root);

    expect(validateWindowsPywin32LaunchLayout(root, [fixture.sitePackages], fixture.evidence, "3.12.12"))
      .toEqual({
        importPaths: [
          join(fixture.sitePackages, "win32"),
          join(fixture.sitePackages, "win32", "lib"),
          join(fixture.sitePackages, "Pythonwin"),
        ],
        windowsDllDirectories: [join(fixture.sitePackages, "pywin32_system32")],
      });
  });

  it("matches hash-bound pywin32 RECORD paths using Windows case semantics", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-pywin32-record-case-"));
    roots.push(root);
    const fixture = writeSyntheticPywin32Layout(root);
    const pythonwinFile = fixture.evidence.files.find((file) => file.path === "Pythonwin/pythonwin.py");
    expect(pythonwinFile).toBeDefined();
    pythonwinFile!.path = "pythonwin/pythonwin.py";
    const record = readFileSync(fixture.evidence.recordPath, "utf8")
      .replace("Pythonwin/pythonwin.py", "pythonwin/pythonwin.py");
    writeFileSync(fixture.evidence.recordPath, record, "utf8");
    fixture.evidence.recordSha256 = createHash("sha256").update(record).digest("hex");

    expect(validateWindowsPywin32LaunchLayout(root, [fixture.sitePackages], fixture.evidence, "3.12.12"))
      .toMatchObject({
        importPaths: expect.arrayContaining([join(fixture.sitePackages, "Pythonwin")]),
      });
  });

  it("rejects case-colliding pywin32 RECORD launch evidence", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-pywin32-record-collision-"));
    roots.push(root);
    const fixture = writeSyntheticPywin32Layout(root);
    const pythonwinFile = fixture.evidence.files.find((file) => file.path === "Pythonwin/pythonwin.py");
    expect(pythonwinFile).toBeDefined();
    fixture.evidence.files.push({ ...pythonwinFile!, path: "pythonwin/pythonwin.py" });

    expect(() => validateWindowsPywin32LaunchLayout(
      root,
      [fixture.sitePackages],
      fixture.evidence,
      "3.12.12",
    )).toThrow(/case-colliding/i);
  });

  it("rejects pywin32 .pth and RECORD bytes changed after discovery", () => {
    const pthRoot = mkdtempSync(join(tmpdir(), "qdevbot-pywin32-pth-tamper-"));
    const recordRoot = mkdtempSync(join(tmpdir(), "qdevbot-pywin32-record-tamper-"));
    roots.push(pthRoot, recordRoot);
    const pthFixture = writeSyntheticPywin32Layout(pthRoot);
    const recordFixture = writeSyntheticPywin32Layout(recordRoot);

    writeFileSync(join(pthFixture.sitePackages, "pywin32.pth"), "import hostile_startup\n", "utf8");
    expect(() => validateWindowsPywin32LaunchLayout(
      pthRoot,
      [pthFixture.sitePackages],
      pthFixture.evidence,
      "3.12.12",
    )).toThrow(/does not match RECORD/i);

    writeFileSync(recordFixture.evidence.recordPath, "pywin32.pth,,\n", { flag: "a" });
    expect(() => validateWindowsPywin32LaunchLayout(
      recordRoot,
      [recordFixture.sitePackages],
      recordFixture.evidence,
      "3.12.12",
    )).toThrow(/RECORD changed/i);
  });

  it("rejects pywin32 path escapes, symlinks, missing roots, and unexpected .pth actions", () => {
    const escapeRoot = mkdtempSync(join(tmpdir(), "qdevbot-pywin32-escape-"));
    const symlinkRoot = mkdtempSync(join(tmpdir(), "qdevbot-pywin32-symlink-"));
    const missingRoot = mkdtempSync(join(tmpdir(), "qdevbot-pywin32-missing-"));
    const pthRoot = mkdtempSync(join(tmpdir(), "qdevbot-pywin32-action-"));
    roots.push(escapeRoot, symlinkRoot, missingRoot, pthRoot);
    const escaped = writeSyntheticPywin32Layout(escapeRoot);
    const symlinked = writeSyntheticPywin32Layout(symlinkRoot);
    const missing = writeSyntheticPywin32Layout(missingRoot);
    const unexpectedPth = writeSyntheticPywin32Layout(
      pthRoot,
      "win32\nwin32\\lib\nPythonwin\nimport hostile_startup\n",
    );

    escaped.evidence.files[0] = { ...escaped.evidence.files[0]!, path: "../escape.py" };
    expect(() => validateWindowsPywin32LaunchLayout(
      escapeRoot,
      [escaped.sitePackages],
      escaped.evidence,
      "3.12.12",
    )).toThrow(/unsafe|unexpected/i);

    const external = join(symlinkRoot, "external-win32");
    renameSync(join(symlinked.sitePackages, "win32"), external);
    const symlinkPath = join(symlinked.sitePackages, "win32");
    if (plantSymlinkOrAssertRefused(external, symlinkPath, "dir")) {
      expect(() => validateWindowsPywin32LaunchLayout(
        symlinkRoot,
        [symlinked.sitePackages],
        symlinked.evidence,
        "3.12.12",
      )).toThrow(/symbolic/i);
    }

    rmSync(join(missing.sitePackages, "Pythonwin"), { recursive: true });
    expect(() => validateWindowsPywin32LaunchLayout(
      missingRoot,
      [missing.sitePackages],
      missing.evidence,
      "3.12.12",
    )).toThrow();

    expect(() => validateWindowsPywin32LaunchLayout(
      pthRoot,
      [unexpectedPth.sitePackages],
      unexpectedPth.evidence,
      "3.12.12",
    )).toThrow(/unexpected startup action/i);
  });

  it.skipIf(!existsSync(suitePython()))("does not execute package-root .pth code in an isolated module launcher", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-isolated-pth-launch-"));
    roots.push(root);
    const importRoot = join(root, "packages");
    const hostileMarker = join(root, "hostile-marker.txt");
    const moduleMarker = join(root, "module-marker.txt");
    mkdirSync(importRoot, { recursive: true });
    writeFileSync(
      join(importRoot, "hostile.pth"),
      `import pathlib; pathlib.Path(${JSON.stringify(hostileMarker)}).write_text('executed')\n`,
      "utf8",
    );
    writeFileSync(
      join(importRoot, "qdevbot_isolated_probe.py"),
      `import pathlib; pathlib.Path(${JSON.stringify(moduleMarker)}).write_text('launched')\n`,
      "utf8",
    );

    execFileSync(suitePython(), [
      "-I",
      "-S",
      "-B",
      "-c",
      isolatedPythonModuleLauncher("qdevbot_isolated_probe", {
        importPaths: [importRoot],
        windowsDllDirectories: [],
      }),
    ], { timeout: 10_000 });
    expect(readFileSync(moduleMarker, "utf8")).toBe("launched");
    expect(existsSync(hostileMarker)).toBe(false);
  });

  it("requires a real active-cell snapshot before treating the consent frontend as ready", () => {
    expect(matchesActiveCellFrontendSnapshot({
      cell_type: "code",
      cell_index: 0,
      cell_content: "",
      notebook_path: "experiments/live/experiment.ipynb",
      is_stale: false,
    }, "experiments/live/experiment.ipynb")).toBe(true);
    expect(matchesActiveCellFrontendSnapshot({
      cell_type: "code",
      cell_index: 0,
      cell_content: "",
      notebook_path: "experiments/live/experiment.ipynb",
      is_stale: true,
    }, "experiments/live/experiment.ipynb")).toBe(false);
    expect(matchesActiveCellFrontendSnapshot({
      cell_type: "code",
      cell_index: 0,
      cell_content: "",
      notebook_path: "experiments/old/experiment.ipynb",
      is_stale: false,
    }, "experiments/live/experiment.ipynb")).toBe(false);
    expect(matchesActiveCellFrontendSnapshot({
      cell_type: "code",
      cell_index: 0,
      cell_content: null,
      is_stale: false,
    })).toBe(false);
    expect(matchesActiveCellFrontendSnapshot({ message: "No editing cell captured from frontend." })).toBe(false);
    expect(matchesActiveCellFrontendSnapshot(null)).toBe(false);
  });

  it("cancels frontend attestation promptly when its control binding is removed", async () => {
    const { driver, mcp, snapshot } = identityConsentRuntime({ startTimeoutMs: 5_000 });
    const outcome = driver.waitForControlFrontend("control-kernel", snapshot.snapshotId, 1_000);
    await vi.waitFor(() => expect(mcp.callUnfiltered).toHaveBeenCalled());

    (driver as unknown as { mcp: null }).mcp = null;

    await expect(outcome).rejects.toThrow(/attestation was cancelled.*runtime changed/i);
  });

  it("accepts only a challenge-new active-cell snapshot when the asynchronous Comm reply exceeds the freshness window", async () => {
    const { driver, experiment, mcp, snapshot } = identityConsentRuntime({ startTimeoutMs: 2_000 });
    const originalCall = mcp.callUnfiltered.getMockImplementation();
    if (!originalCall) throw new Error("Identity-consent MCP test double has no implementation.");
    let activeCellReads = 0;
    mcp.callUnfiltered.mockImplementation(async (toolName, input) => {
      if (toolName !== "notebook_read_active_cell") return await originalCall(toolName, input);
      activeCellReads += 1;
      return {
        cell_type: "code",
        cell_index: 0,
        cell_content: "# exact control notebook",
        notebook_path: experiment.mainNotebook,
        is_stale: activeCellReads !== 1,
        frontend_snapshot_received_at_ms: activeCellReads === 1 ? 1_000 : 2_000,
      };
    });
    await driver.getDeviceWriteBroker().bindRuntime({
      kernelId: "control-kernel",
      mcpEndpoint: "http://127.0.0.1:8123/mcp",
    });

    await expect(driver.waitForControlFrontend("control-kernel", snapshot.snapshotId, 2_000))
      .resolves.toBe("attested");
    expect(activeCellReads).toBe(2);
    expect(driver.getDeviceWriteBrokerStatus().normalWritesAuthorized).toBe(true);
  });

  it("retains the active-cell challenge baseline when a Windows Comm reply misses one polling burst", async () => {
    const { driver, experiment, mcp, snapshot } = identityConsentRuntime({ startTimeoutMs: 4_000 });
    const originalCall = mcp.callUnfiltered.getMockImplementation();
    if (!originalCall) throw new Error("Identity-consent MCP test double has no implementation.");
    let activeCellReads = 0;
    mcp.callUnfiltered.mockImplementation(async (toolName, input) => {
      if (toolName !== "notebook_read_active_cell") return await originalCall(toolName, input);
      activeCellReads += 1;
      return {
        cell_type: "code",
        cell_index: 0,
        cell_content: "# exact control notebook",
        notebook_path: experiment.mainNotebook,
        is_stale: activeCellReads <= 10,
        frontend_snapshot_received_at_ms: activeCellReads <= 10 ? 1_000 : 2_000,
      };
    });
    await driver.getDeviceWriteBroker().bindRuntime({
      kernelId: "control-kernel",
      mcpEndpoint: "http://127.0.0.1:8123/mcp",
    });

    await expect(driver.waitForControlFrontend("control-kernel", snapshot.snapshotId, 4_000))
      .resolves.toBe("attested");
    expect(activeCellReads).toBeGreaterThan(10);
    expect(driver.getDeviceWriteBrokerStatus().normalWritesAuthorized).toBe(true);
  });

  it("does not authorize a cached stale active-cell snapshot that predates the liveness challenge", async () => {
    const { driver, experiment, mcp, snapshot } = identityConsentRuntime({ startTimeoutMs: 1_000 });
    const originalCall = mcp.callUnfiltered.getMockImplementation();
    if (!originalCall) throw new Error("Identity-consent MCP test double has no implementation.");
    mcp.callUnfiltered.mockImplementation(async (toolName, input) => {
      if (toolName !== "notebook_read_active_cell") return await originalCall(toolName, input);
      return {
        cell_type: "code",
        cell_index: 0,
        cell_content: "# cached control notebook",
        notebook_path: experiment.mainNotebook,
        is_stale: true,
        frontend_snapshot_received_at_ms: 1_000,
      };
    });
    await driver.getDeviceWriteBroker().bindRuntime({
      kernelId: "control-kernel",
      mcpEndpoint: "http://127.0.0.1:8123/mcp",
    });

    await expect(driver.waitForControlFrontend("control-kernel", snapshot.snapshotId, 1_000))
      .rejects.toThrow(/attestation timed out.*active-cell evidence: reads=\d+, baseline=1000, received=1000, notebookMatch=true, stale=true/i);
    expect(driver.getDeviceWriteBrokerStatus().normalWritesAuthorized).toBe(false);
  });

  it("refuses consent-gated calls at once while the consent page is detached and resumes writes when it reattaches", async () => {
    const control = await bindFakeControlMcp();
    try {
      const { agent, broker, driver, fake } = control;
      expect(mcpText(await agent.call("notebook_execute_code", { code: "dac.ch1(1)" }))).toEqual({ success: true });
      expect(fake.executeRuns).toBe(1);

      // The page died: A3 has marked the attestation disconnected.
      fake.connected = false;
      const mark = fake.calls.length;
      const began = Date.now();
      expect(mcpText(await agent.call("notebook_execute_code", { code: "dac.ch1(2)" })))
        .toEqual({ success: false, error: CONSENT_PAGE_DETACHED_REFUSAL });
      expect(mcpText(await agent.call("notebook_apply_patch", { old_text: "1", new_text: "2" })))
        .toEqual({ success: false, error: CONSENT_PAGE_DETACHED_REFUSAL });
      expect(Date.now() - began).toBeLessThan(2_000);
      // Each call read the attestation fresh, and neither call was sent.
      expect(fake.calls.slice(mark)).toEqual(["notebook_read_variable", "notebook_read_variable"]);
      expect(fake.executeRuns).toBe(1);
      expect(fake.patchRuns).toBe(0);
      expect(driver.getDeviceWriteBrokerStatus().normalWritesAuthorized).toBe(false);
      expect(ledgerKinds(broker)).toContain("normal-writes-suspended");

      // Reads never wait for consent and stay available.
      await agent.call("measureit_get_status", {});
      expect(fake.calls.at(-1)).toBe("measureit_get_status");

      // Another launch's toolbar does not count as this page reattaching.
      fake.connected = true;
      fake.nonce = "f".repeat(32);
      expect(mcpText(await agent.call("notebook_execute_code", { code: "dac.ch1(3)" })))
        .toEqual({ success: false, error: CONSENT_PAGE_DETACHED_REFUSAL });
      expect(driver.getDeviceWriteBrokerStatus().normalWritesAuthorized).toBe(false);

      // This launch's page reattached: writes resume with no Session restart.
      fake.nonce = "frontend-nonce";
      expect(mcpText(await agent.call("notebook_execute_code", { code: "dac.ch1(4)" }))).toEqual({ success: true });
      expect(fake.executeRuns).toBe(2);
      expect(driver.getDeviceWriteBrokerStatus()).toMatchObject({ normalWritesAuthorized: true, epoch: 1 });
      expect(ledgerKinds(broker).filter((kind) => kind.startsWith("normal-writes-"))).toEqual([
        "normal-writes-authorized",
        "normal-writes-suspended",
        "normal-writes-authorized",
      ]);
    } finally {
      await control.close();
    }
  });

  it("checks the consent page again before resending a consent-gated call on a re-established session", async () => {
    const control = await bindFakeControlMcp();
    try {
      const { agent, driver, fake } = control;
      // The server restarts between the page check and the send, so the send
      // is answered "session not found" before dispatch and would be resent
      // on a new session; the page detaches while that session is set up.
      // The resend is refused like any detached call: nothing runs.
      fake.restartAfterNextAttestationRead = true;
      fake.detachOnReinitialize = true;
      let mark = fake.calls.length;
      const refused = mcpText(await agent.call("notebook_execute_code", { code: "dac.ch1(1)" }));
      expect(fake.executeRuns).toBe(0);
      expect(refused).toEqual({ success: false, error: CONSENT_PAGE_DETACHED_REFUSAL });
      expect(fake.notFound).toEqual(["notebook_execute_code"]);
      expect(fake.calls.slice(mark)).toEqual(["notebook_read_variable", "notebook_read_variable"]);
      expect(driver.getDeviceWriteBrokerStatus().normalWritesAuthorized).toBe(false);

      // Same restart with the page attached throughout: the resend is
      // checked, allowed, and the call runs exactly once.
      fake.connected = true;
      fake.detachOnReinitialize = false;
      fake.restartAfterNextAttestationRead = true;
      mark = fake.calls.length;
      expect(mcpText(await agent.call("notebook_execute_code", { code: "dac.ch1(2)" }))).toEqual({ success: true });
      expect(fake.notFound).toEqual(["notebook_execute_code", "notebook_execute_code"]);
      expect(fake.calls.slice(mark)).toEqual(["notebook_read_variable", "notebook_read_variable", "notebook_execute_code"]);
      expect(fake.executeRuns).toBe(1);
      expect(driver.getDeviceWriteBrokerStatus().normalWritesAuthorized).toBe(true);
    } finally {
      await control.close();
    }
  });

  it("resumes suspended writes on the next live-observability poll after the page reattaches, without an Agent call", async () => {
    const control = await bindFakeControlMcp();
    try {
      const { agent, driver, fake, snapshotId } = control;
      fake.connected = false;
      await agent.call("notebook_execute_code", { code: "dac.ch1(1)" });
      expect(driver.getDeviceWriteBrokerStatus().normalWritesAuthorized).toBe(false);

      // Still detached: the poll leaves writes suspended.
      await driver.readLiveObservability(snapshotId).catch(() => undefined);
      expect(driver.getDeviceWriteBrokerStatus().normalWritesAuthorized).toBe(false);

      // Reattached: a researcher's own cell must not wait for the Agent.
      fake.connected = true;
      const calls = fake.calls.length;
      await driver.readLiveObservability(snapshotId).catch(() => undefined);
      expect(fake.calls[calls]).toBe("notebook_read_variable");
      expect(driver.getDeviceWriteBrokerStatus()).toMatchObject({ normalWritesAuthorized: true, epoch: 1 });
      expect(fake.executeRuns).toBe(0);
    } finally {
      await control.close();
    }
  });

  it("does not let a reattached consent page lift a safety revocation or a safety-only launch", async () => {
    const control = await bindFakeControlMcp();
    try {
      const { agent, broker, driver, fake } = control;
      fake.connected = false;
      await agent.call("notebook_execute_code", { code: "dac.ch1(1)" });
      await broker.revokeNormalWrites("safety-operation-1");
      fake.connected = true;
      await expect(agent.call("notebook_execute_code", { code: "dac.ch1(2)" })).rejects.toThrow(/revoked or fenced/i);
      expect(fake.executeRuns).toBe(0);
      expect(driver.getDeviceWriteBrokerStatus()).toMatchObject({ normalWritesAuthorized: false, writesRevoked: true });
      // A verified safety recovery opens a new epoch; the reattached page
      // does not authorize it, the regular attestation flow does.
      await broker.recoverNormalWrites("safety-operation-1");
      await expect(agent.call("notebook_execute_code", { code: "dac.ch1(3)" })).rejects.toThrow(/unauthorized/i);
      expect(driver.getDeviceWriteBrokerStatus()).toMatchObject({ normalWritesAuthorized: false, writesRevoked: false, epoch: 3 });
    } finally {
      await control.close();
    }

    const safetyOnly = await bindFakeControlMcp({ frontendMode: "safety-only" });
    try {
      const { agent, driver, fake } = safetyOnly;
      fake.connected = false;
      expect(mcpText(await agent.call("notebook_apply_patch", { old_text: "1", new_text: "2" })))
        .toEqual({ success: false, error: CONSENT_PAGE_DETACHED_REFUSAL });
      fake.connected = true;
      await expect(agent.call("notebook_execute_code", { code: "dac.ch1(1)" })).rejects.toThrow(/unauthorized/i);
      expect(fake.executeRuns).toBe(0);
      expect(driver.getDeviceWriteBrokerStatus().normalWritesAuthorized).toBe(false);
    } finally {
      await safetyOnly.close();
    }
  });

  it("binds notebook-save evidence to the exact request and Experiment path", () => {
    const requestId = "a".repeat(64);
    const notebookPath = "experiments/exp-1/experiment.ipynb";
    expect(validateNotebookSaveStatus({
      schemaVersion: 1,
      requestId,
      success: true,
      notebookPath,
    }, requestId, notebookPath)).toMatchObject({ success: true, notebookPath });
    expect(() => validateNotebookSaveStatus({
      schemaVersion: 1,
      requestId: "b".repeat(64),
      success: true,
      notebookPath,
    }, requestId, notebookPath)).toThrow(/does not match/);
    expect(() => validateNotebookSaveStatus({
      schemaVersion: 1,
      requestId,
      success: true,
      notebookPath: "experiments/other/experiment.ipynb",
    }, requestId, notebookPath)).toThrow(/does not match/);
    expect(() => validateNotebookSaveStatus({
      schemaVersion: 1,
      requestId,
      success: false,
      notebookPath,
    }, requestId, notebookPath)).toThrow(/does not match/);
  });

  it("applies a hard deadline to every Jupyter API request, including requests with a caller signal", async () => {
    const driver = new LocalDesktopRuntimeDriver();
    const internals = driver as unknown as {
      jupyterFetchAt(baseUrl: string, token: string, path: string, init?: RequestInit): Promise<unknown>;
    };
    const deadline = new AbortController();
    const caller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const combine = vi.spyOn(AbortSignal, "any");
    const fetchRequest = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fixture fetch rejection"));
    try {
      await expect(internals.jupyterFetchAt("http://127.0.0.1:1", "token", "/api/status"))
        .rejects.toThrow(/fixture fetch rejection/);
      await expect(internals.jupyterFetchAt("http://127.0.0.1:1", "token", "/api/shutdown", {
        method: "POST",
        signal: caller.signal,
      })).rejects.toThrow(/fixture fetch rejection/);

      expect(timeout).toHaveBeenNthCalledWith(1, 5_000);
      expect(timeout).toHaveBeenNthCalledWith(2, 5_000);
      expect(fetchRequest.mock.calls[0]?.[1]?.signal).toBe(deadline.signal);
      expect(combine).toHaveBeenCalledWith([caller.signal, deadline.signal]);
      expect(fetchRequest.mock.calls[1]?.[1]?.signal).not.toBe(caller.signal);
    } finally {
      fetchRequest.mockRestore();
      combine.mockRestore();
      timeout.mockRestore();
    }
  });

  it("fails closed on a child that never consumes runtime acceptance", async () => {
    const driver = new LocalDesktopRuntimeDriver({ startTimeoutMs: 150 });
    const internals = driver as unknown as {
      acceptRuntimeAttestation(child: ChildProcess): Promise<void>;
    };
    const acceptance = new Writable({
      write(_chunk, _encoding, _callback) {
        // Deliberately leave the Windows-style pipe write pending.
      },
    });
    const child = { stdio: [null, null, null, null, acceptance] } as unknown as ChildProcess;

    await expect(internals.acceptRuntimeAttestation(child)).rejects.toThrow(/acceptance timed out/i);
    expect(acceptance.destroyed).toBe(true);
  });

  it("ends an owned Project server when its supervisor lifecycle channel closes", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-project-server-lifecycle-"));
    roots.push(root);
    const projectPath = join(root, "project");
    DesktopProjectStore.create(projectPath, "Project server lifecycle");
    const runtimeRoot = join(root, "runtime");
    const fakeRuntime = writeConfigConsumingJupyterRuntime(root);
    const runtimePath = join(runtimeRoot, sha256(realpathSync(projectPath)).slice(0, 16));
    const { driver, internals } = fakeProjectServerHarness(
      projectPath,
      runtimeRoot,
      fakeRuntime.pythonPath,
      join(runtimePath, "jupyter_server_config.py.consumed"),
    );

    try {
      await driver.startProjectServer(projectPath);
      const child = internals.child;
      expect(child?.pid).toEqual(expect.any(Number));
      expect(child?.spawnargs.join("\n")).toContain("watch_parent_lifecycle");
      expect(child?.spawnargs.join("\n")).toContain("os.killpg(os.getpgrp(), signal.SIGTERM)");
      const lifecycle = child?.stdio[5] as { destroy(): void } | null | undefined;
      expect(lifecycle).toBeDefined();

      // The driver releases its child reference on close, after exit/stdio teardown.
      const closed = new Promise<void>((resolveClose) => child!.once("close", () => resolveClose()));
      lifecycle!.destroy();
      await expect(Promise.race([
        closed.then(() => "closed" as const),
        new Promise<"timeout">((resolveTimeout) => setTimeout(() => resolveTimeout("timeout"), 2_000)),
      ])).resolves.toBe("closed");
      expect(child!.exitCode !== null || child!.signalCode !== null).toBe(true);
      expect(internals.child).toBeNull();
    } finally {
      await driver.stopProjectServer();
    }
  });

  it("starts the Project JupyterLab with a hidden window, so Windows opens no console for it", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-project-server-hidden-"));
    roots.push(root);
    const projectPath = join(root, "project");
    DesktopProjectStore.create(projectPath, "Project server window");
    const runtimeRoot = join(root, "runtime");
    const fakeRuntime = writeConfigConsumingJupyterRuntime(root);
    const runtimePath = join(runtimeRoot, sha256(realpathSync(projectPath)).slice(0, 16));
    const { driver, internals } = fakeProjectServerHarness(
      projectPath,
      runtimeRoot,
      fakeRuntime.pythonPath,
      join(runtimePath, "jupyter_server_config.py.consumed"),
    );
    const launches: Array<{ file: string; windowsHide: unknown }> = [];
    const realSpawn = childProcess.spawn;
    vi.spyOn(childProcess, "spawn").mockImplementation(((file: string, args: readonly string[], options: childProcess.SpawnOptions) => {
      launches.push({ file, windowsHide: options?.windowsHide });
      return realSpawn(file, args, options);
    }) as typeof childProcess.spawn);
    syncBuiltinESMExports();
    try {
      await driver.startProjectServer(projectPath);
      expect(internals.child?.pid).toEqual(expect.any(Number));
      expect(launches).toEqual([{ file: expect.any(String), windowsHide: true }]);
    } finally {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
      await driver.stopProjectServer();
    }
  });

  it("uses the exact canonical Project Jupyter workspace and rejects pre-existing symlink escapes", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-project-workspace-isolation-"));
    roots.push(root);
    const fakeRuntime = writeFakeJupyterRuntime(root);
    const projectA = join(root, "project-a");
    const projectB = join(root, "project-b");
    DesktopProjectStore.create(projectA, "Workspace A");
    DesktopProjectStore.create(projectB, "Workspace B");
    const projectAlias = join(root, "project-a-alias");
    const projectAliasAvailable = plantSymlinkOrAssertRefused(projectA, projectAlias);
    const sharedRuntimeRoot = join(root, "shared-runtime");
    const otherRuntimeRoot = join(root, "other-runtime");
    const cases = [
      ...(projectAliasAvailable ? [{ requestedProjectPath: projectAlias, canonicalProjectPath: projectA, runtimeRoot: sharedRuntimeRoot }] : []),
      { requestedProjectPath: projectB, canonicalProjectPath: projectB, runtimeRoot: sharedRuntimeRoot },
      { requestedProjectPath: projectA, canonicalProjectPath: projectA, runtimeRoot: otherRuntimeRoot },
    ].map(({ requestedProjectPath, canonicalProjectPath, runtimeRoot }) => {
      const expectedRuntimePath = join(runtimeRoot, sha256(realpathSync(canonicalProjectPath)).slice(0, 16));
      const expectedConfigPath = join(expectedRuntimePath, "jupyter_server_config.py");
      const expectedWorkspacePath = join(expectedRuntimePath, "jupyter-workspaces");
      const expectedSettingsPath = join(expectedRuntimePath, "jupyter-settings");
      const expectedDocManagerSettingsPath = join(expectedSettingsPath, "@jupyterlab", "docmanager-extension", "plugin.jupyterlab-settings");
      return {
        requestedProjectPath,
        canonicalProjectPath,
        runtimeRoot,
        expectedRuntimePath,
        expectedConfigPath,
        expectedWorkspacePath,
        expectedSettingsPath,
        expectedDocManagerSettingsPath,
      };
    });
    const records: Array<{
      configPath: string;
      configSha256: string;
      consumed: {
        configPath: string;
        configSha256: string;
        cwd: string;
        pid: number;
        workspacePath?: string | null;
        settingsPath?: string | null;
        docManagerSettingsPath?: string | null;
        docManagerSettings?: Record<string, unknown> | null;
        runtimeIdentity: { canonicalPath: string; dev: string; ino: string };
        configIdentity: { canonicalPath: string; dev: string; ino: string };
        workspaceIdentity: { canonicalPath: string; dev: string; ino: string };
        settingsIdentity: { canonicalPath: string; dev: string; ino: string };
        docManagerSettingsIdentity: { canonicalPath: string; dev: string; ino: string };
      };
      runtimePath: string;
      runtimeRoot: string;
      expectedWorkspacePath: string;
      expectedSettingsPath: string;
      expectedDocManagerSettingsPath: string;
      workspacePath: string | undefined;
      settingsPath: string | undefined;
    }> = [];

    for (const {
      canonicalProjectPath,
      expectedConfigPath,
      expectedRuntimePath,
      expectedWorkspacePath,
      expectedSettingsPath,
      expectedDocManagerSettingsPath,
      requestedProjectPath,
      runtimeRoot,
    } of cases) {
      const driver = new LocalDesktopRuntimeDriver({
        runtimeRoot,
        pythonPath: fakeRuntime.pythonPath,
        startTimeoutMs: 2_000,
      });
      try {
        await driver.startProjectServer(requestedProjectPath);
        const runtimePath = expectedRuntimePath;
        expect(realpathSync(runtimePath)).toBe(realpathSync(expectedRuntimePath));
        const configPath = join(runtimePath, "jupyter_server_config.py");
        expect(realpathSync(configPath)).toBe(realpathSync(expectedConfigPath));
        const config = readFileSync(configPath, "utf8");
        expect(config).toContain("c.IdentityProvider.cookie_name = 'qdevbot-login'");
        const assignment = config.match(/^c\.LabApp\.workspaces_dir = (.+)$/m)?.[1];
        const settingsAssignment = config.match(/^c\.LabApp\.user_settings_dir = (.+)$/m)?.[1];
        const consumed = readFileSync(fakeRuntime.spawnLedgerPath, "utf8").trim().split("\n")
          .map((line) => JSON.parse(line) as {
            configPath: string;
            configSha256: string;
            cwd: string;
            pid: number;
            workspacePath?: string | null;
            settingsPath?: string | null;
            docManagerSettingsPath?: string | null;
            docManagerSettings?: Record<string, unknown> | null;
            runtimeIdentity: { canonicalPath: string; dev: string; ino: string };
            configIdentity: { canonicalPath: string; dev: string; ino: string };
            workspaceIdentity: { canonicalPath: string; dev: string; ino: string };
            settingsIdentity: { canonicalPath: string; dev: string; ino: string };
            docManagerSettingsIdentity: { canonicalPath: string; dev: string; ino: string };
          })
          .find((entry) => entry.configPath === configPath);
        expect(consumed).toBeDefined();
        records.push({
          configPath,
          configSha256: sha256(config),
          consumed: consumed!,
          runtimePath,
          runtimeRoot,
          expectedWorkspacePath,
          expectedSettingsPath,
          expectedDocManagerSettingsPath,
          workspacePath: assignment === undefined ? undefined : JSON.parse(assignment) as string,
          settingsPath: settingsAssignment === undefined ? undefined : JSON.parse(settingsAssignment) as string,
        });
        expect(filesystemIdentity(consumed!.cwd)).toEqual(filesystemIdentity(canonicalProjectPath));
      } finally {
        await driver.stopProjectServer();
      }
    }

    expect(records).toHaveLength(cases.length);
    const globalWorkspacePath = join(homedir(), ".jupyter", "lab", "workspaces");
    const exactGlobalWorkspacePath = existsSync(globalWorkspacePath)
      ? realpathSync(globalWorkspacePath)
      : resolve(globalWorkspacePath);
    for (const record of records) {
      expect(record.consumed.pid).toBeGreaterThan(0);
      expect(record.consumed.configPath).toBe(record.configPath);
      expect(record.consumed.configSha256).toBe(record.configSha256);
      expect(record.consumed.runtimeIdentity).toEqual(filesystemIdentity(record.runtimePath));
      expect(record.consumed.configIdentity).toEqual(filesystemIdentity(record.configPath));
      expect(record.consumed.workspaceIdentity).toEqual(filesystemIdentity(record.expectedWorkspacePath));
      expect(record.consumed.settingsIdentity).toEqual(filesystemIdentity(record.expectedSettingsPath));
      expect(record.consumed.docManagerSettingsIdentity).toEqual(filesystemIdentity(record.expectedDocManagerSettingsPath));
      expect.soft(record.workspacePath).toBe(record.expectedWorkspacePath);
      expect.soft(record.consumed.workspacePath).toBe(record.expectedWorkspacePath);
      expect.soft(record.consumed.workspacePath).toBe(record.workspacePath);
      expect.soft(record.settingsPath).toBe(record.expectedSettingsPath);
      expect.soft(record.consumed.settingsPath).toBe(record.expectedSettingsPath);
      expect.soft(record.consumed.settingsPath).toBe(record.settingsPath);
      expect.soft(record.consumed.docManagerSettingsPath).toBe(record.expectedDocManagerSettingsPath);
      expect.soft(record.consumed.docManagerSettings).toEqual({ autosave: true, autosaveInterval: 1 });
      expect(lstatSync(record.runtimeRoot).isDirectory()).toBe(true);
      expect(lstatSync(record.runtimeRoot).isSymbolicLink()).toBe(false);
      expect(lstatSync(record.runtimePath).isDirectory()).toBe(true);
      expect(lstatSync(record.runtimePath).isSymbolicLink()).toBe(false);
      expect(lstatSync(record.configPath).isFile()).toBe(true);
      expect(lstatSync(record.configPath).isSymbolicLink()).toBe(false);
      expect(lstatSync(record.expectedSettingsPath).isDirectory()).toBe(true);
      expect(lstatSync(record.expectedSettingsPath).isSymbolicLink()).toBe(false);
      expect(lstatSync(record.expectedDocManagerSettingsPath).isFile()).toBe(true);
      expect(lstatSync(record.expectedDocManagerSettingsPath).isSymbolicLink()).toBe(false);
      expect.soft(existsSync(record.expectedWorkspacePath)).toBe(true);
      if (!existsSync(record.expectedWorkspacePath)) continue;
      expect(lstatSync(record.expectedWorkspacePath).isDirectory()).toBe(true);
      expect(lstatSync(record.expectedWorkspacePath).isSymbolicLink()).toBe(false);
      const exactRuntimePath = realpathSync(record.runtimePath);
      const exactRuntimeRoot = realpathSync(record.runtimeRoot);
      const exactWorkspacePath = realpathSync(record.expectedWorkspacePath);
      const exactSettingsPath = realpathSync(record.expectedSettingsPath);
      const exactDocManagerSettingsPath = realpathSync(record.expectedDocManagerSettingsPath);
      const homeRealPath = realpathSync(homedir());
      expect(pathIsAtOrWithin(exactRuntimePath, exactRuntimeRoot)).toBe(true);
      expect(pathIsAtOrWithin(exactWorkspacePath, exactRuntimePath)).toBe(true);
      expect(pathIsAtOrWithin(exactSettingsPath, exactRuntimePath)).toBe(true);
      if (!pathIsAtOrWithin(realpathSync(tmpdir()), homeRealPath)) {
        expect(pathIsAtOrWithin(exactWorkspacePath, homeRealPath)).toBe(false);
        expect(pathIsAtOrWithin(exactSettingsPath, homeRealPath)).toBe(false);
      }
      expect(exactWorkspacePath).not.toBe(exactGlobalWorkspacePath);
      let component = exactRuntimePath;
      for (const segment of relative(exactRuntimePath, exactWorkspacePath).split(sep).filter(Boolean)) {
        component = join(component, segment);
        expect(lstatSync(component).isSymbolicLink()).toBe(false);
        expect(lstatSync(component).isDirectory()).toBe(true);
      }
      component = exactRuntimePath;
      for (const segment of relative(exactRuntimePath, exactDocManagerSettingsPath).split(sep).filter(Boolean)) {
        component = join(component, segment);
        expect(lstatSync(component).isSymbolicLink()).toBe(false);
      }
    }
    const workspacePaths = records.flatMap((record) => existsSync(record.expectedWorkspacePath)
      ? [realpathSync(record.expectedWorkspacePath)]
      : []);
    expect.soft(workspacePaths).toHaveLength(cases.length);
    expect.soft(new Set(workspacePaths).size).toBe(cases.length);

    const unsafeCases = [
      {
        label: "canonical workspace leaf to an outside directory",
        link: "workspace" as const,
        targetPath: join(root, "escaped-workspace-leaf"),
      },
      {
        label: "canonical workspace leaf to the HOME-global Jupyter workspace",
        link: "workspace" as const,
        targetPath: join(homedir(), ".jupyter", "lab", "workspaces"),
      },
      {
        label: "hashed runtime leaf to an outside directory",
        link: "runtime" as const,
        targetPath: join(root, "escaped-runtime-leaf"),
      },
      {
        label: "canonical settings leaf to an outside directory",
        link: "settings" as const,
        targetPath: join(root, "escaped-settings-leaf"),
      },
    ];
    for (const [index, unsafe] of unsafeCases.entries()) {
      const projectPath = join(root, `unsafe-project-${index}`);
      DesktopProjectStore.create(projectPath, `Unsafe workspace ${index}`);
      const runtimeRoot = join(root, `unsafe-runtime-${index}`);
      const expectedRuntimePath = join(runtimeRoot, sha256(realpathSync(projectPath)).slice(0, 16));
      const expectedConfigPath = join(expectedRuntimePath, "jupyter_server_config.py");
      const expectedWorkspacePath = join(expectedRuntimePath, "jupyter-workspaces");
      const expectedSettingsPath = join(expectedRuntimePath, "jupyter-settings");
      mkdirSync(runtimeRoot, { recursive: true });
      if (pathIsAtOrWithin(unsafe.targetPath, root)) {
        mkdirSync(unsafe.targetPath, { recursive: true });
        writeFileSync(join(unsafe.targetPath, "outside-marker"), "must remain the only outside entry");
      }
      const outsideEvidenceBefore = pathIsAtOrWithin(unsafe.targetPath, root)
        ? readdirSync(unsafe.targetPath).sort().map((name) => {
            const path = join(unsafe.targetPath, name);
            const stat = lstatSync(path);
            return {
              name,
              type: stat.isFile() ? "file" : stat.isDirectory() ? "directory" : stat.isSymbolicLink() ? "symlink" : "other",
              ...(stat.isFile() ? { bytes: readFileSync(path, "utf8") } : {}),
            };
          })
        : undefined;
      const unsafeLinkPath = unsafe.link === "runtime"
        ? expectedRuntimePath
        : unsafe.link === "workspace" ? expectedWorkspacePath : expectedSettingsPath;
      if (unsafe.link !== "runtime") {
        mkdirSync(expectedRuntimePath, { recursive: true });
      }
      if (!plantSymlinkOrAssertRefused(unsafe.targetPath, unsafeLinkPath)) continue;
      const { driver, internals } = fakeProjectServerHarness(
        projectPath,
        runtimeRoot,
        fakeRuntime.pythonPath,
        `${expectedConfigPath}.consumed`,
      );
      const childStartsBefore = existsSync(fakeRuntime.spawnLedgerPath)
        ? readFileSync(fakeRuntime.spawnLedgerPath, "utf8").trim().split("\n").filter(Boolean).length
        : 0;
      try {
        const outcome = await driver.startProjectServer(projectPath).then(
          (value) => ({ status: "fulfilled" as const, value }),
          (error: unknown) => ({ status: "rejected" as const, error: error instanceof Error ? error.message : String(error) }),
        );
        expect.soft(outcome, unsafe.label).toMatchObject({
          status: "rejected",
          error: expect.stringMatching(/workspace|runtime|symbolic|symlink|canonical|contain|unsafe/i),
        });
        const unsafeLinkPath = unsafe.link === "runtime"
          ? expectedRuntimePath
          : unsafe.link === "workspace"
            ? expectedWorkspacePath
            : expectedSettingsPath;
        expect.soft(lstatSync(unsafeLinkPath).isSymbolicLink(), unsafe.label).toBe(true);
        const childStartsAfter = existsSync(fakeRuntime.spawnLedgerPath)
          ? readFileSync(fakeRuntime.spawnLedgerPath, "utf8").trim().split("\n").filter(Boolean).length
          : 0;
        expect.soft(childStartsAfter, `${unsafe.label}: no child may be spawned after unsafe path detection`).toBe(childStartsBefore);
      } finally {
        await stopFakeProjectServer(driver, internals);
      }
      if (outsideEvidenceBefore) {
        const outsideEvidenceAfter = readdirSync(unsafe.targetPath).sort().map((name) => {
          const path = join(unsafe.targetPath, name);
          const stat = lstatSync(path);
          return {
            name,
            type: stat.isFile() ? "file" : stat.isDirectory() ? "directory" : stat.isSymbolicLink() ? "symlink" : "other",
            ...(stat.isFile() ? { bytes: readFileSync(path, "utf8") } : {}),
          };
        });
        expect.soft(outsideEvidenceAfter, `${unsafe.label}: no write may escape through the symlink`).toEqual(outsideEvidenceBefore);
      }
    }
  });

  it("rejects a same-process runtime-directory replacement during asynchronous Project-server startup without writing through it", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-runtime-start-replacement-"));
    roots.push(root);
    const projectPath = join(root, "project");
    DesktopProjectStore.create(projectPath, "Runtime replacement");
    const runtimeRoot = join(root, "runtime");
    mkdirSync(runtimeRoot, { mode: 0o700 });
    const runtimePath = join(runtimeRoot, sha256(realpathSync(projectPath)).slice(0, 16));
    const parkedRuntimePath = join(root, "verified-runtime-inode");
    const outsidePath = join(root, "outside-runtime-target");
    mkdirSync(outsidePath, { mode: 0o700 });
    writeFileSync(join(outsidePath, "outside-marker"), "outside bytes must remain exact", { mode: 0o600 });
    const fakeRuntime = writeFakeJupyterRuntime(root);
    const expectedConfigPath = join(runtimePath, "jupyter_server_config.py");
    const expectedWorkspacePath = join(runtimePath, "jupyter-workspaces");
    const expectedKernelSpecPath = join(runtimePath, "jupyter-path", "kernels", "qdevbot-analysis", "kernel.json");
    const expectedLogPath = join(runtimePath, "jupyter.log");
    const outsideManifestBefore = exactFilesystemManifest(outsidePath);
    const driver = new LocalDesktopRuntimeDriver({
      projectPath,
      runtimeRoot,
      pythonPath: fakeRuntime.pythonPath,
      startTimeoutMs: 2_000,
    });
    const internals = driver as unknown as FakeProjectServerInternals;
    interface RuntimeWindowEvidence {
      childStarted: boolean;
      configExists: boolean;
      kernelSpecExists: boolean;
      logExists: boolean;
      receiptExists: boolean;
      spawnExists: boolean;
      workspaceExists: boolean;
    }
    type WindowObservation =
      | {
          kind: "replacement-completed";
          evidence: RuntimeWindowEvidence;
          internalsBefore: ProjectServerInternalsSnapshot;
          parkedManifestBefore: Array<Record<string, unknown>>;
          projectManifestBefore: Array<Record<string, unknown>>;
        }
      | { kind: "window-closed"; evidence: RuntimeWindowEvidence };
    let markReplacementCompleted!: () => void;
    const replacementCompleted = new Promise<void>((resolve) => { markReplacementCompleted = resolve; });
    let resolveWindowObservation!: (observation: WindowObservation) => void;
    let rejectWindowObservation!: (error: Error) => void;
    const windowObserved = new Promise<WindowObservation>((resolve, reject) => {
      resolveWindowObservation = resolve;
      rejectWindowObservation = reject;
    });
    let observationRecorded = false;
    let runtimeWatcher!: ReturnType<typeof watch>;
    const observeRuntimeWindow = (): void => {
      if (observationRecorded || !existsSync(runtimePath)) return;
      try {
        const runtimeEntry = lstatSync(runtimePath);
        if (!runtimeEntry.isDirectory() || runtimeEntry.isSymbolicLink()) {
          throw new Error("Observed Project runtime leaf was not the canonical directory.");
        }
        const evidence: RuntimeWindowEvidence = {
          childStarted: internals.child !== null,
          configExists: existsSync(expectedConfigPath),
          kernelSpecExists: existsSync(expectedKernelSpecPath),
          logExists: existsSync(expectedLogPath),
          receiptExists: existsSync(fakeRuntime.requestLedgerPath),
          spawnExists: existsSync(fakeRuntime.spawnLedgerPath),
          workspaceExists: existsSync(expectedWorkspacePath),
        };
        const sensitiveArtifactOrChildStarted = (
          evidence.configExists
          || evidence.logExists
          || evidence.receiptExists
          || evidence.spawnExists
          || evidence.childStarted
        );
        observationRecorded = true;
        runtimeWatcher.close();
        if (sensitiveArtifactOrChildStarted) {
          resolveWindowObservation({ kind: "window-closed", evidence });
          return;
        }
        // Empty workspace/runtime directories and the analysis kernelspec are
        // preparatory bytes already written into the verified inode. They do
        // not close the later name-based config/log/spawn replacement window;
        // their exact state is captured with the parked manifest below.
        const internalsBefore = captureProjectServerInternals(driver, internals);
        const projectManifestBefore = exactFilesystemManifest(projectPath);
        renameSync(runtimePath, parkedRuntimePath);
        const parkedManifestBefore = exactFilesystemManifest(parkedRuntimePath);
        symlinkSync(outsidePath, runtimePath);
        markReplacementCompleted();
        resolveWindowObservation({
          kind: "replacement-completed",
          evidence,
          internalsBefore,
          parkedManifestBefore,
          projectManifestBefore,
        });
      } catch (error) {
        observationRecorded = true;
        runtimeWatcher.close();
        rejectWindowObservation(error instanceof Error ? error : new Error(String(error)));
      }
    };
    runtimeWatcher = watch(runtimeRoot, { persistent: false }, observeRuntimeWindow);
    runtimeWatcher.once("error", (error) => {
      if (observationRecorded) return;
      observationRecorded = true;
      rejectWindowObservation(error);
    });

    const startOutcomePromise = driver.startProjectServer(projectPath).then(
      (value) => ({ status: "fulfilled" as const, value }),
      (error: unknown) => ({
        status: "rejected" as const,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    // Public async methods execute synchronously to their first await. Inspect
    // that exact same-turn state before either the watcher or startup Promise
    // can resume. Deferred implementations leave runtimePath absent and are
    // assessed later by the already-installed watcher.
    observeRuntimeWindow();

    try {
      const observation = await windowObserved;
      const outcome = await startOutcomePromise;
      if (observation.kind === "replacement-completed") {
        await replacementCompleted;
        expect.soft(observation.evidence).toMatchObject({
          childStarted: false,
          configExists: false,
          logExists: false,
          receiptExists: false,
          spawnExists: false,
        });
        expect.soft(outcome).toMatchObject({
          status: "rejected",
          error: expect.stringMatching(/runtime|directory|changed|replace|symbolic|symlink|canonical|contain|unsafe/i),
        });
        expect.soft(exactFilesystemManifest(outsidePath), "no config, log, runtime, or child receipt may be redirected outside")
          .toEqual(outsideManifestBefore);
        expect.soft(exactFilesystemManifest(parkedRuntimePath), "the already-verified runtime inode must not be mutated after its name is replaced")
          .toEqual(observation.parkedManifestBefore);
        expect.soft(exactFilesystemManifest(projectPath), "a rejected replacement must not mutate Project or broker state")
          .toEqual(observation.projectManifestBefore);
        expect.soft(existsSync(fakeRuntime.spawnLedgerPath), "no Jupyter child may start from a replaced runtime directory")
          .toBe(false);
        expectProjectServerInternalsPreserved(
          driver,
          internals,
          observation.internalsBefore,
          "after rejected runtime replacement",
        );
      } else {
        expect.soft(outcome, "a closed replacement window must complete canonical startup").toMatchObject({
          status: "fulfilled",
          value: { url: expect.stringMatching(/^http:\/\/localhost:\d+\/lab\?token=/) },
        });
        expect.soft(exactFilesystemManifest(outsidePath), "closed-window startup must leave the outside target exact")
          .toEqual(outsideManifestBefore);
        expect.soft(lstatSync(runtimePath).isDirectory()).toBe(true);
        expect.soft(lstatSync(runtimePath).isSymbolicLink()).toBe(false);
        const canonicalRuntimeRoot = realpathSync(runtimeRoot);
        const canonicalRuntimePath = realpathSync(runtimePath);
        expect.soft(pathIsAtOrWithin(canonicalRuntimePath, canonicalRuntimeRoot)).toBe(true);
        for (const path of [expectedConfigPath, expectedWorkspacePath, expectedLogPath]) {
          expect.soft(existsSync(path), `closed-window artifact exists: ${path}`).toBe(true);
          if (existsSync(path)) expect.soft(pathIsAtOrWithin(realpathSync(path), canonicalRuntimePath), path).toBe(true);
        }
        const spawnRecords = existsSync(fakeRuntime.spawnLedgerPath)
          ? readFileSync(fakeRuntime.spawnLedgerPath, "utf8").trim().split("\n").filter(Boolean)
            .map((line) => JSON.parse(line) as { configPath: string; cwd: string; pid: number; workspacePath: string })
          : [];
        expect.soft(spawnRecords).toHaveLength(1);
        expect.soft(spawnRecords[0]).toMatchObject({
          configPath: expectedConfigPath,
          pid: expect.any(Number),
          workspacePath: expectedWorkspacePath,
        });
        if (spawnRecords[0]) {
          expect.soft(filesystemIdentity(spawnRecords[0].cwd)).toEqual(filesystemIdentity(projectPath));
          expect.soft(pathIsAtOrWithin(realpathSync(spawnRecords[0].configPath), canonicalRuntimePath)).toBe(true);
          expect.soft(pathIsAtOrWithin(realpathSync(spawnRecords[0].workspacePath), canonicalRuntimePath)).toBe(true);
        }
        expect.soft(internals.projectPath).toBe(realpathSync(projectPath));
        expect.soft(internals.runtimePath).toBe(runtimePath);
        expect.soft(internals.child?.pid).toBe(spawnRecords[0]?.pid);
        expect.soft(internals.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
        expect.soft(internals.token).toMatch(/^[a-f0-9]{64}$/);
        expect.soft(internals.controlBinding).toBeNull();
        expect.soft(internals.deviceWriteBroker).not.toBeNull();
      }
    } finally {
      runtimeWatcher.close();
      await driver.stopProjectServer();
    }
  });

  it("rejects a configured runtime root nested in the HOME-global Jupyter workspace before filesystem or process mutation", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-global-workspace-runtime-root-"));
    roots.push(root);
    const projectPath = join(root, "project");
    DesktopProjectStore.create(projectPath, "Global workspace runtime root");
    const globalWorkspaceDirectories = [
      join(homedir(), ".jupyter"),
      join(homedir(), ".jupyter", "lab"),
      join(homedir(), ".jupyter", "lab", "workspaces"),
    ];
    const createdGlobalWorkspaceDirectories = globalWorkspaceDirectories.filter((path) => !existsSync(path));
    const globalWorkspacePath = globalWorkspaceDirectories[2]!;
    mkdirSync(globalWorkspacePath, { recursive: true, mode: 0o700 });
    const canonicalGlobalWorkspacePath = realpathSync(globalWorkspacePath);
    const runtimeLeaf = `qdevbot-runtime-test-${randomUUID()}`;
    const runtimeRoot = join(globalWorkspacePath, runtimeLeaf);
    const canonicalRequestedRuntimeRoot = join(canonicalGlobalWorkspacePath, runtimeLeaf);
    expect(pathIsAtOrWithin(canonicalRequestedRuntimeRoot, canonicalGlobalWorkspacePath)).toBe(true);
    expect(existsSync(runtimeRoot)).toBe(false);
    const runtimePath = join(runtimeRoot, sha256(realpathSync(projectPath)).slice(0, 16));
    const configPath = join(runtimePath, "jupyter_server_config.py");
    const workspacePath = join(runtimePath, "jupyter-workspaces");
    const logPath = join(runtimePath, "jupyter.log");
    const fakeRuntime = writeFakeJupyterRuntime(root);
    const driver = new LocalDesktopRuntimeDriver({
      runtimeRoot,
      pythonPath: fakeRuntime.pythonPath,
      startTimeoutMs: 2_000,
    });
    const projectManifestBefore = exactFilesystemManifest(projectPath);
    const globalWorkspaceBefore = immediateDirectoryMetadata(globalWorkspacePath);

    try {
      const outcome = await driver.startProjectServer(projectPath).then(
        (value) => ({ status: "fulfilled" as const, value }),
        (error: unknown) => ({
          status: "rejected" as const,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      expect.soft(outcome).toMatchObject({
        status: "rejected",
        error: expect.stringMatching(/runtime|global|Jupyter|workspace|contain|unsafe/i),
      });
      for (const path of [runtimeRoot, runtimePath, configPath, workspacePath, logPath]) {
        expect.soft(existsSync(path), `the rejected global-Jupyter path must remain absent: ${path}`).toBe(false);
      }
      expect.soft(existsSync(fakeRuntime.spawnLedgerPath), "the rejected runtime root must not reach child spawn")
        .toBe(false);
      expect.soft(exactFilesystemManifest(projectPath), "global-workspace rejection must not initialize Project broker state")
        .toEqual(projectManifestBefore);
      expectBrokerUnavailable(driver, "after rejecting global-Jupyter runtime root");
      await expectKernelUnavailable(driver, projectPath, "after rejecting global-Jupyter runtime root");
    } finally {
      await driver.stopProjectServer();
      rmSync(runtimeRoot, { recursive: true, force: true });
      expect.soft(
        immediateDirectoryMetadata(globalWorkspacePath),
        "a rejected HOME-global workspace root must leave its immediate entries and metadata exactly unchanged",
      ).toEqual(globalWorkspaceBefore);
      for (const path of [...createdGlobalWorkspaceDirectories].reverse()) {
        if (existsSync(path) && readdirSync(path).length === 0) rmdirSync(path);
      }
    }
  });

  it("rejects a concurrent cross-Project start before the winner candidate is mutated or released", async () => {
    expectSynchronousProjectStartReservationStructure();
    const root = mkdtempSync(join(tmpdir(), "qdevbot-concurrent-cross-project-start-"));
    roots.push(root);
    const projectA = join(root, "project-a");
    const projectB = join(root, "project-b");
    DesktopProjectStore.create(projectA, "Concurrent winner A");
    DesktopProjectStore.create(projectB, "Concurrent loser B");
    let projectABefore = exactFilesystemManifest(projectA);
    let projectBBefore = exactFilesystemManifest(projectB);
    const runtimeRoot = join(root, "runtime");
    const runtimeA = join(runtimeRoot, sha256(realpathSync(projectA)).slice(0, 16));
    const runtimeB = join(runtimeRoot, sha256(realpathSync(projectB)).slice(0, 16));
    const fakeRuntime = writeBarrieredFakeJupyterRuntime(root, "valid", true);
    const driver = new LocalDesktopRuntimeDriver({
      runtimeRoot,
      pythonPath: fakeRuntime.pythonPath,
      startTimeoutMs: 2_000,
    });
    mkdirSync(runtimeRoot, { mode: 0o700 });
    const permissionFence = [runtimeRoot]
      .map((path) => ({ path, mode: lstatSync(path).mode & 0o777 }));
    let permissionsRestored = false;
    const restorePermissions = (): void => {
      if (permissionsRestored) return;
      for (const entry of permissionFence) chmodSync(entry.path, entry.mode);
      permissionsRestored = true;
    };
    for (const entry of permissionFence) chmodSync(entry.path, 0o500);
    await new Promise<void>((resolveQuiescent) => setTimeout(resolveQuiescent, 100));
    const phaseOneProjectBMutations = filesystemMutationJournal(join(projectB, ".qdevbot"));
    const phaseOneRuntimeMutations = filesystemMutationJournal(runtimeRoot);
    let phaseOneRuntimeClosed = false;
    const phaseTwoMutations = filesystemMutationJournal(root);
    const phaseTwoRuntimeMutations = filesystemMutationJournal(runtimeRoot);
    await phaseTwoMutations.synchronize();
    await Promise.all([
      phaseOneProjectBMutations.drainTurns(32),
      phaseOneRuntimeMutations.drainTurns(32),
    ]);
    phaseOneProjectBMutations.events.length = 0;
    phaseOneRuntimeMutations.events.length = 0;
    const publishedChildren: ChildProcess[] = [];
    const childProcessChannel = channel("child_process");
    const childProcessSubscriber = (message: unknown): void => {
      const child = (message as { process?: unknown } | null)?.process;
      if (!child || typeof child !== "object" || typeof (child as { once?: unknown }).once !== "function") return;
      publishedChildren.push(child as ChildProcess);
    };
    childProcessChannel.subscribe(childProcessSubscriber);
    let reservationProven = false;
    const winner = driver.startProjectServer(projectA);
    const winnerLatch = settlementLatch(winner);
    const driverStateBeforeLoser = driverOwnStateSnapshot(driver);
    const manifestsBetweenCalls = {
      projectA: exactFilesystemManifest(projectA),
      projectB: exactFilesystemManifest(projectB),
      runtimeRoot: exactFilesystemManifest(runtimeRoot),
    };
    const loser = driver.startProjectServer(projectB);
    const loserLatch = settlementLatch(loser);

    try {
      const loserOutcome = await loserLatch.drainMicrotasks();
      const winnerFenceOutcome = await winnerLatch.drainMicrotasks();
      expect.soft(loserOutcome).toMatchObject({
        status: "rejected",
        error: expect.stringMatching(/Project|boundar|start|progress|runtime/i),
      });
      if (loserOutcome?.status === "rejected") expect.soft(loserOutcome.error).not.toMatch(/EACCES|permission denied/i);
      expect.soft(winnerFenceOutcome, "the reserved winner remains pending behind the permission fence").toBeUndefined();
      expect.soft(
        driverOwnStateSnapshot(driver),
        "cross-Project rejection must preserve every own driver descriptor/value/container/child identity",
      ).toEqual(driverStateBeforeLoser);
      expect.soft(
        publishedChildren,
        "the permission-fenced interval must publish zero child processes before loser rejection",
      ).toEqual([]);
      expect.soft(exactFilesystemManifest(projectA)).toEqual(manifestsBetweenCalls.projectA);
      expect.soft(exactFilesystemManifest(projectB)).toEqual(manifestsBetweenCalls.projectB);
      expect.soft(exactFilesystemManifest(runtimeRoot)).toEqual(manifestsBetweenCalls.runtimeRoot);
      reservationProven = loserOutcome?.status === "rejected" && winnerFenceOutcome === undefined;
      await Promise.all([
        phaseOneProjectBMutations.drainTurns(32),
        phaseOneRuntimeMutations.drainTurns(32),
      ]);
      expect.soft(
        phaseOneProjectBMutations.events,
        "phase 1 must journal zero Project-B/.qdevbot events from before either public call through loser rejection",
      ).toEqual([]);
      expect.soft(
        phaseOneRuntimeMutations.events.filter(({ path }) => pathIsAtOrWithin(path, runtimeB)),
        "phase 1 must journal zero runtime-B/config events from before either public call through loser rejection",
      ).toEqual([]);
      phaseOneRuntimeMutations.close();
      phaseOneRuntimeClosed = true;
      restorePermissions();
      projectABefore = exactFilesystemManifest(projectA);
      projectBBefore = exactFilesystemManifest(projectB);
      if (!reservationProven) {
        await waitForFilesystemSignal(fakeRuntime.spawnedPath, 500).catch(() => {});
        await stopRecordedTestChildren(fakeRuntime.spawnLedgerPath);
        await Promise.allSettled([winner, loser]);
        return;
      }
      await waitForFilesystemSignal(fakeRuntime.spawnedPath);
      await phaseTwoMutations.drainTurns();
      const spawned = JSON.parse(readFileSync(fakeRuntime.spawnedPath, "utf8")) as { pid: number; configPath: string };
      expect.soft(processIsAlive(spawned.pid)).toBe(true);
      expect.soft(spawned.configPath).toBe(join(runtimeA, "jupyter_server_config.py"));
      expect.soft(publishedChildren).toHaveLength(1);
      expect.soft(publishedChildren[0] && {
        pid: publishedChildren[0].pid,
        spawnfile: publishedChildren[0].spawnfile,
        spawnargs: publishedChildren[0].spawnargs,
      }).toEqual({
        pid: spawned.pid,
        spawnfile: fakeRuntime.pythonPath,
        spawnargs: [
          fakeRuntime.pythonPath,
          "-I",
          "-S",
          "-B",
          "-c",
          expect.stringMatching(/runpy.*jupyter/i),
          "lab",
          "--no-browser",
          `--config=${join(runtimeA, "jupyter_server_config.py")}`,
        ],
      });
      expectBrokerUnavailable(driver, "winner child spawned but not attested");
      await expectKernelUnavailable(driver, projectA, "winner child spawned but not attested");
      const winnerRuntimeBeforeLoser = exactFilesystemManifest(runtimeA);
      const spawnBeforeLoser = jsonLines<Record<string, unknown>>(fakeRuntime.spawnLedgerPath);
      expect.soft(spawnBeforeLoser, "only the synchronously reserved Project A start may spawn").toHaveLength(1);
      expect.soft(spawnBeforeLoser[0]).toMatchObject({ pythonDontWriteBytecode: "1" });
      const requestBeforeLoser = exactFilesystemManifest(fakeRuntime.requestLedgerPath);

      expect.soft(exactFilesystemManifest(projectA)).toEqual(projectABefore);
      expect.soft(exactFilesystemManifest(projectB)).toEqual(projectBBefore);
      expect.soft(exactFilesystemManifest(runtimeA), "loser must not rewrite the winner candidate").toEqual(winnerRuntimeBeforeLoser);
      expect.soft(existsSync(runtimeB), "loser must not create a runtime candidate").toBe(false);
      expect.soft(phaseTwoMutations.events.filter(({ path }) => (
        pathIsAtOrWithin(path, projectA)
      )), "pre-commit winner must produce zero Project-A/broker entry events")
        .toEqual([]);
      expect.soft(phaseOneProjectBMutations.events, "cross-Project loser must produce zero Project-B/broker entry events")
        .toEqual([]);
      expect.soft(phaseTwoRuntimeMutations.events.filter(({ path }) => pathIsAtOrWithin(path, runtimeB)), "cross-Project loser must produce zero runtime-B/config events")
        .toEqual([]);
      expect.soft(jsonLines<{ phase: string; pid: number; configPath: string }>(fakeRuntime.candidateJournalPath)).toEqual([{
        phase: "child-spawned",
        pid: spawned.pid,
        configPath: join(runtimeA, "jupyter_server_config.py"),
      }]);
      const configAPath = join(runtimeA, "jupyter_server_config.py");
      const configAEvents = phaseTwoMutations.events.filter(({ path }) => pathsReferenceSameFilesystemEntry(path, configAPath));
      if (process.platform === "win32") {
        expect.soft(existsSync(configAPath), "the winner candidate config must exist even when Windows coalesces fs.watch events").toBe(true);
        expect.soft(jsonLines<Record<string, unknown>>(fakeRuntime.spawnLedgerPath)).toEqual(spawnBeforeLoser);
        expect.soft(exactFilesystemManifest(runtimeA)).toEqual(winnerRuntimeBeforeLoser);
      } else {
        expect.soft(configAEvents.length, "the winner must have exactly one candidate config event sequence before its child blocks")
          .toBeGreaterThan(0);
      }
      await phaseTwoMutations.drainTurns(32);
      expect.soft(phaseTwoMutations.events.filter(({ path }) => pathsReferenceSameFilesystemEntry(path, configAPath)))
        .toEqual(configAEvents);
      expect.soft(jsonLines<Record<string, unknown>>(fakeRuntime.spawnLedgerPath)).toEqual(spawnBeforeLoser);
      expect.soft(exactFilesystemManifest(fakeRuntime.requestLedgerPath)).toEqual(requestBeforeLoser);
      expect.soft(processIsAlive(spawned.pid), "winner candidate must remain alive after loser rejection").toBe(true);
      expectBrokerUnavailable(driver, "cross-Project loser rejected");

      const consumptionSignal = waitForFilesystemSignal(fakeRuntime.consumptionLedgerPath);
      writeFileSync(fakeRuntime.consumptionReleasePath, "release winner config", { mode: 0o600 });
      await consumptionSignal;
      await waitForFilesystemSignal(fakeRuntime.httpReadyPath);
      const winnerObserver = startUncommittedRuntimeObserver(driver, winnerLatch, "cross-Project winner HTTP-ready barrier");
      await winnerObserver.observeFor(650);
      expectBrokerUnavailable(driver, "winner HTTP-ready but unattested");
      const auditSignal = waitForFilesystemSignal(fakeRuntime.attestationAuditPath);
      writeFileSync(fakeRuntime.attestationReleasePath, "release winner attestation", { mode: 0o600 });
      await auditSignal;
      const winnerAudit = jsonLines<{
        challenge: unknown;
        validAttestation: Record<string, unknown> | null;
        emittedAttestation: Record<string, unknown> | null;
      }>(fakeRuntime.attestationAuditPath);
      const winnerChallenge = winnerAudit[0]?.challenge;
      if (
        winnerAudit.length === 1
        && typeof winnerChallenge === "string"
        && /^(?:[A-Fa-f0-9]{64,}|[A-Za-z0-9_+\/-]{43,}={0,2})$/.test(winnerChallenge)
        && winnerAudit[0]?.validAttestation !== null
        && JSON.stringify(winnerAudit[0]?.emittedAttestation) === JSON.stringify(winnerAudit[0]?.validAttestation)
      ) winnerObserver.allowExpectedCommit();
      writeFileSync(fakeRuntime.attestationEmissionReleasePath, "emit audited winner attestation", { mode: 0o600 });
      const winnerOutcome = await boundedOutcome(winner, 2_000, "attested winner startup");
      await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
      await winnerObserver.stopAndAssert();
      expect.soft(winnerOutcome).toMatchObject({
        status: "fulfilled",
        value: { url: expect.stringMatching(/^http:\/\/localhost:\d+\/lab\?token=/) },
      });
      expect.soft(jsonLines<Record<string, unknown>>(fakeRuntime.spawnLedgerPath)).toHaveLength(1);
      expect.soft(jsonLines<Record<string, unknown>>(fakeRuntime.consumptionLedgerPath)).toEqual([
        expect.objectContaining({ pid: spawned.pid, status: "consumed", configPath: join(runtimeA, "jupyter_server_config.py") }),
      ]);
      expect.soft(jsonLines<Record<string, unknown>>(fakeRuntime.attestationAuditPath)).toHaveLength(1);
      expect.soft(jsonLines<{ phase: string }>(fakeRuntime.candidateJournalPath).map(({ phase }) => phase)).toEqual([
        "child-spawned",
        "config-consumed",
        "http-ready",
        "attestation-audited",
      ]);
      const broker = driver.getDeviceWriteBroker();
      expect.soft(pathIsAtOrWithin(broker.ledgerPath, join(realpathSync(projectA), ".qdevbot"))).toBe(true);
      expect.soft(pathIsAtOrWithin(broker.ledgerPath, realpathSync(projectB))).toBe(false);
      expect.soft(exactFilesystemManifest(projectB)).toEqual(projectBBefore);
      expect.soft(publishedChildren, "winner settlement must retain exactly one published child").toHaveLength(1);
    } finally {
      try {
        if (!phaseOneRuntimeClosed) {
          await Promise.all([
            phaseOneProjectBMutations.drainTurns(32),
            phaseOneRuntimeMutations.drainTurns(32),
          ]);
          expect.soft(
            phaseOneProjectBMutations.events,
            "phase 1 failure cleanup must still expose zero Project-B events before permission restoration",
          ).toEqual([]);
          expect.soft(
            phaseOneRuntimeMutations.events.filter(({ path }) => pathIsAtOrWithin(path, runtimeB)),
            "phase 1 failure cleanup must still expose zero runtime-B events before permission restoration",
          ).toEqual([]);
          phaseOneRuntimeMutations.close();
          phaseOneRuntimeClosed = true;
        }
        restorePermissions();
        await stopRecordedTestChildren(fakeRuntime.spawnLedgerPath);
        await driver.stopProjectServer();
        await Promise.all([
          phaseTwoMutations.drainTurns(32),
          phaseOneProjectBMutations.drainTurns(32),
          phaseTwoRuntimeMutations.drainTurns(32),
        ]);
        expect.soft(
          phaseOneProjectBMutations.events,
          "cross-Project loser must have zero Project-B/.qdevbot events through winner settlement and final cleanup",
        ).toEqual([]);
        expect.soft(
          phaseTwoRuntimeMutations.events.filter(({ path }) => pathIsAtOrWithin(path, runtimeB)),
          "cross-Project loser must have zero runtime-B events through final cleanup",
        ).toEqual([]);
        expect.soft(
          publishedChildren,
          reservationProven
            ? "winner cleanup must not publish a second child process"
            : "failed reservation setup must not publish a child process during cleanup",
        ).toHaveLength(reservationProven ? 1 : 0);
      } finally {
        childProcessChannel.unsubscribe(childProcessSubscriber);
        phaseTwoMutations.close();
        phaseOneProjectBMutations.close();
        phaseTwoRuntimeMutations.close();
      }
    }
  });

  it("semantically rejects a concurrent same-Project start without duplicate candidate mutation", async () => {
    expectSynchronousProjectStartReservationStructure();
    const root = mkdtempSync(join(tmpdir(), "qdevbot-concurrent-same-project-start-"));
    roots.push(root);
    const projectPath = join(root, "project");
    DesktopProjectStore.create(projectPath, "Concurrent same Project");
    let projectBefore = exactFilesystemManifest(projectPath);
    const runtimeRoot = join(root, "runtime");
    const runtimePath = join(runtimeRoot, sha256(realpathSync(projectPath)).slice(0, 16));
    const fakeRuntime = writeBarrieredFakeJupyterRuntime(root, "valid", true);
    const driver = new LocalDesktopRuntimeDriver({ runtimeRoot, pythonPath: fakeRuntime.pythonPath, startTimeoutMs: 4_000 });
    mkdirSync(runtimeRoot, { mode: 0o700 });
    const permissionFence = [runtimeRoot, join(projectPath, ".qdevbot")]
      .map((path) => ({ path, mode: lstatSync(path).mode & 0o777 }));
    let permissionsRestored = false;
    const restorePermissions = (): void => {
      if (permissionsRestored) return;
      for (const entry of permissionFence) chmodSync(entry.path, entry.mode);
      permissionsRestored = true;
    };
    for (const entry of permissionFence) chmodSync(entry.path, 0o500);
    const mutations = filesystemMutationJournal(root);
    const first = driver.startProjectServer(projectPath);
    const firstLatch = settlementLatch(first);
    const manifestsBetweenCalls = {
      project: exactFilesystemManifest(projectPath),
      runtimeRoot: exactFilesystemManifest(runtimeRoot),
    };
    const second = driver.startProjectServer(projectPath);
    const secondLatch = settlementLatch(second);

    try {
      const secondBeforeRelease = await secondLatch.drainMicrotasks();
      const firstFenceOutcome = await firstLatch.drainMicrotasks();
      expect.soft(secondBeforeRelease).toMatchObject({
        status: "rejected",
        error: expect.stringMatching(/start|progress|Project|runtime|ready|concurrent|reservation/i),
      });
      if (secondBeforeRelease?.status === "rejected") expect.soft(secondBeforeRelease.error).not.toMatch(/EACCES|permission denied/i);
      expect.soft(firstFenceOutcome, "the first same-Project reservation remains pending behind the permission fence")
        .toBeUndefined();
      expect.soft(exactFilesystemManifest(projectPath)).toEqual(manifestsBetweenCalls.project);
      expect.soft(exactFilesystemManifest(runtimeRoot)).toEqual(manifestsBetweenCalls.runtimeRoot);
      const reservationProven = secondBeforeRelease?.status === "rejected" && firstFenceOutcome === undefined;
      restorePermissions();
      projectBefore = exactFilesystemManifest(projectPath);
      if (!reservationProven) {
        await waitForFilesystemSignal(fakeRuntime.spawnedPath, 500).catch(() => {});
        await stopRecordedTestChildren(fakeRuntime.spawnLedgerPath);
        await Promise.allSettled([first, second]);
        return;
      }
      await waitForFilesystemSignal(fakeRuntime.spawnedPath);
      await mutations.drainTurns();
      const spawned = JSON.parse(readFileSync(fakeRuntime.spawnedPath, "utf8")) as { pid: number };
      const runtimeBeforeSecond = exactFilesystemManifest(runtimePath);
      const spawnBeforeSecond = jsonLines<Record<string, unknown>>(fakeRuntime.spawnLedgerPath);
      expect.soft(spawnBeforeSecond, "back-to-back same-Project starts share one candidate child").toHaveLength(1);
      expectBrokerUnavailable(driver, "first same-Project candidate spawned");
      expect.soft(exactFilesystemManifest(runtimePath)).toEqual(runtimeBeforeSecond);
      expect.soft(jsonLines<Record<string, unknown>>(fakeRuntime.spawnLedgerPath)).toEqual(spawnBeforeSecond);
      expect.soft(exactFilesystemManifest(projectPath)).toEqual(projectBefore);
      expect.soft(processIsAlive(spawned.pid)).toBe(true);
      expectBrokerUnavailable(driver, "second same-Project call observed before release");
      expect.soft(jsonLines<{ phase: string }>(fakeRuntime.candidateJournalPath).map(({ phase }) => phase))
        .toEqual(["child-spawned"]);
      const configPath = join(runtimePath, "jupyter_server_config.py");
      const configEventsAfterFirstSpawn = mutations.events.filter(({ path }) => pathsReferenceSameFilesystemEntry(path, configPath));
      if (process.platform === "win32") {
        expect.soft(existsSync(configPath), "the reserved candidate config must exist even when Windows coalesces fs.watch events").toBe(true);
        expect.soft(jsonLines<Record<string, unknown>>(fakeRuntime.spawnLedgerPath)).toEqual(spawnBeforeSecond);
        expect.soft(exactFilesystemManifest(runtimePath)).toEqual(runtimeBeforeSecond);
      } else {
        expect.soft(configEventsAfterFirstSpawn.length, "the one reserved candidate must create/write one observable config sequence")
          .toBeGreaterThan(0);
      }
      await mutations.drainTurns(32);
      expect.soft(mutations.events.filter(({ path }) => pathsReferenceSameFilesystemEntry(path, configPath)),
        "the back-to-back second call must not rewrite the first candidate config across any event-loop turn")
        .toEqual(configEventsAfterFirstSpawn);

      writeFileSync(fakeRuntime.consumptionReleasePath, "release same-Project config", { mode: 0o600 });
      await waitForFilesystemSignal(fakeRuntime.consumptionLedgerPath);
      await waitForFilesystemSignal(fakeRuntime.httpReadyPath);
      const firstObserver = startUncommittedRuntimeObserver(driver, firstLatch, "same-Project HTTP-ready barrier");
      await firstObserver.observeFor(650);
      writeFileSync(fakeRuntime.attestationReleasePath, "release same-Project attestation", { mode: 0o600 });
      await waitForFilesystemSignal(fakeRuntime.attestationAuditPath);
      const firstAudit = jsonLines<{
        challenge: unknown;
        validAttestation: Record<string, unknown> | null;
        emittedAttestation: Record<string, unknown> | null;
      }>(fakeRuntime.attestationAuditPath);
      const firstChallenge = firstAudit[0]?.challenge;
      const exactAuditProven = (
        firstAudit.length === 1
        && typeof firstChallenge === "string"
        && /^(?:[A-Fa-f0-9]{64,}|[A-Za-z0-9_+\/-]{43,}={0,2})$/.test(firstChallenge)
        && firstAudit[0]?.validAttestation !== null
        && JSON.stringify(firstAudit[0]?.emittedAttestation) === JSON.stringify(firstAudit[0]?.validAttestation)
      );
      if (exactAuditProven) firstObserver.allowExpectedCommit();
      writeFileSync(fakeRuntime.attestationEmissionReleasePath, "emit audited same-Project attestation", { mode: 0o600 });
      const firstOutcome = await boundedOutcome(first, 2_000, "first same-Project start");
      await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
      await firstObserver.stopAndAssert();
      expect.soft(firstOutcome).toMatchObject({ status: "fulfilled", value: { url: expect.any(String) } });
      expect.soft(jsonLines<Record<string, unknown>>(fakeRuntime.spawnLedgerPath)).toHaveLength(1);
      expect.soft(jsonLines<Record<string, unknown>>(fakeRuntime.consumptionLedgerPath)).toHaveLength(1);
      expect.soft(jsonLines<Record<string, unknown>>(fakeRuntime.attestationAuditPath)).toHaveLength(1);
      expect.soft(jsonLines<{ phase: string }>(fakeRuntime.candidateJournalPath).map(({ phase }) => phase)).toEqual([
        "child-spawned",
        "config-consumed",
        "http-ready",
        "attestation-audited",
      ]);
      expect.soft(pathIsAtOrWithin(driver.getDeviceWriteBroker().ledgerPath, join(realpathSync(projectPath), ".qdevbot"))).toBe(true);
    } finally {
      restorePermissions();
      mutations.close();
      await stopRecordedTestChildren(fakeRuntime.spawnLedgerPath);
      await driver.stopProjectServer();
    }
  });

  const kernelspecSymlinkCases = (["jupyter-path-directory", "kernels-directory", "analysis-directory", "kernel-json"] as const)
    .flatMap((symlinkLevel) => (["outside", "contained"] as const).map((targetLocation) => ({ symlinkLevel, targetLocation })));

  it.each(kernelspecSymlinkCases)(
    "rejects a nested analysis-kernelspec $symlinkLevel symlink to a $targetLocation target without target or formal-runtime mutation",
    async ({ symlinkLevel, targetLocation }) => {
      const root = mkdtempSync(join(tmpdir(), `qdevbot-nested-kernelspec-${symlinkLevel}-${targetLocation}-`));
      roots.push(root);
      const projectA = join(root, "project-a");
      const projectB = join(root, "project-b");
      DesktopProjectStore.create(projectA, "Symlink Project A");
      DesktopProjectStore.create(projectB, "Clean retry Project B");
      const projectABefore = exactFilesystemManifest(projectA);
      const projectBBefore = exactFilesystemManifest(projectB);
      const runtimeRoot = join(root, "runtime");
      const runtimeA = join(runtimeRoot, sha256(realpathSync(projectA)).slice(0, 16));
      const jupyterPath = join(runtimeA, "jupyter-path");
      const kernelsPath = join(jupyterPath, "kernels");
      const analysisPath = join(kernelsPath, "qdevbot-analysis");
      const kernelJsonPath = join(analysisPath, "kernel.json");
      const outside = join(root, "outside");
      mkdirSync(runtimeA, { recursive: true, mode: 0o700 });
      applyPrivateMode(runtimeRoot, 0o700);
      mkdirSync(outside, { mode: 0o700 });
      const outsideMarker = join(outside, "marker.bin");
      writeFileSync(outsideMarker, Buffer.from([0x00, 0x51, 0x44, 0x42, 0xff]), { mode: 0o600 });
      const targetRoot = targetLocation === "outside" ? outside : join(runtimeA, "contained-symlink-targets");
      if (targetLocation === "contained") mkdirSync(targetRoot, { mode: 0o700 });
      let symlinkPath: string;
      let targetPath: string;
      if (symlinkLevel === "jupyter-path-directory") {
        symlinkPath = jupyterPath;
        targetPath = join(targetRoot, "jupyter-path-target");
        mkdirSync(targetPath, { mode: 0o700 });
      } else if (symlinkLevel === "kernels-directory") {
        mkdirSync(jupyterPath, { mode: 0o700 });
        symlinkPath = kernelsPath;
        targetPath = join(targetRoot, "kernels-target");
        mkdirSync(targetPath, { mode: 0o700 });
      } else if (symlinkLevel === "analysis-directory") {
        mkdirSync(kernelsPath, { recursive: true, mode: 0o700 });
        symlinkPath = analysisPath;
        targetPath = join(targetRoot, "analysis-target");
        mkdirSync(targetPath, { mode: 0o700 });
      } else {
        mkdirSync(analysisPath, { recursive: true, mode: 0o700 });
        targetPath = join(targetRoot, "kernel-target.json");
        writeFileSync(targetPath, `${targetLocation} kernel target remains exact\n`, { mode: 0o600 });
        symlinkPath = kernelJsonPath;
      }
      const symlinkType = symlinkLevel === "kernel-json" ? undefined : "dir";
      if (!plantSymlinkOrAssertRefused(targetPath, symlinkPath, symlinkType)) return;
      const runtimeABefore = exactFilesystemManifest(runtimeA);
      const outsideBefore = exactFilesystemManifest(outside);
      const targetBefore = exactFilesystemManifest(targetPath);
      const fakeRuntime = writeFakeJupyterRuntime(root);
      const driver = new LocalDesktopRuntimeDriver({ runtimeRoot, pythonPath: fakeRuntime.pythonPath, startTimeoutMs: 1_000 });

      try {
        const outcome = await boundedOutcome(
          driver.startProjectServer(projectA),
          2_000,
          `${symlinkLevel} kernelspec rejection`,
        );
        expect.soft(outcome).toMatchObject({
          status: "rejected",
          error: expect.stringMatching(/symlink|symbolic|kernel|regular|directory|contain|escape/i),
        });
        expect.soft(exactFilesystemManifest(runtimeA)).toEqual(runtimeABefore);
        expect.soft(exactFilesystemManifest(outside)).toEqual(outsideBefore);
        expect.soft(exactFilesystemManifest(targetPath), "symlink rejection must preserve the exact target inode/tree")
          .toEqual(targetBefore);
        expect.soft(exactFilesystemManifest(projectA)).toEqual(projectABefore);
        expect.soft(exactFilesystemManifest(projectB)).toEqual(projectBBefore);
        expect.soft(jsonLines<Record<string, unknown>>(fakeRuntime.spawnLedgerPath)).toEqual([]);
        expectBrokerUnavailable(driver, `${symlinkLevel} rejection`);
        await expectKernelUnavailable(driver, projectA, `${symlinkLevel} rejection`);

        rmSync(symlinkPath);
        const recovery = await boundedOutcome(
          driver.startProjectServer(projectB),
          2_000,
          `${symlinkLevel} clean Project B retry`,
        );
        expect.soft(recovery).toMatchObject({
          status: "fulfilled",
          value: { url: expect.stringMatching(/^http:\/\/localhost:\d+\/lab\?token=/) },
        });
        expect.soft(jsonLines<{ configPath: string }>(fakeRuntime.spawnLedgerPath)).toEqual([
          expect.objectContaining({
            configPath: join(runtimeRoot, sha256(realpathSync(projectB)).slice(0, 16), "jupyter_server_config.py"),
          }),
        ]);
        expect.soft(pathIsAtOrWithin(driver.getDeviceWriteBroker().ledgerPath, join(realpathSync(projectB), ".qdevbot"))).toBe(true);
        expect.soft(exactFilesystemManifest(projectA)).toEqual(projectABefore);
        expect.soft(exactFilesystemManifest(outside)).toEqual(outsideBefore);
        expect.soft(exactFilesystemManifest(targetPath)).toEqual(targetBefore);
      } finally {
        await driver.stopProjectServer();
        await stopRecordedTestChildren(fakeRuntime.spawnLedgerPath);
      }
    },
  );

  it("pins the validated runtime inode through child consumption or rejects and atomically rolls back a path replacement", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-runtime-replacement-attestation-"));
    roots.push(root);
    const projectA = join(root, "project-a");
    const projectB = join(root, "project-b");
    DesktopProjectStore.create(projectA, "Replacement Project A");
    DesktopProjectStore.create(projectB, "Replacement recovery B");
    const projectABefore = exactFilesystemManifest(projectA);
    const projectBBefore = exactFilesystemManifest(projectB);
    const runtimeRoot = join(root, "runtime");
    const runtimeA = join(runtimeRoot, sha256(realpathSync(projectA)).slice(0, 16));
    const parkedRuntime = join(root, "parked-original-runtime");
    const outsideRuntime = join(root, "replacement-runtime-outside-root");
    const fakeRuntime = writeBarrieredFakeJupyterRuntime(root);
    const driver = new LocalDesktopRuntimeDriver({ runtimeRoot, pythonPath: fakeRuntime.pythonPath, startTimeoutMs: 750 });
    const start = driver.startProjectServer(projectA);

    try {
      await waitForFilesystemSignal(fakeRuntime.spawnedPath);
      const spawned = JSON.parse(readFileSync(fakeRuntime.spawnedPath, "utf8")) as { pid: number; configPath: string };
      const originalRuntimeIdentity = filesystemIdentity(runtimeA);
      const originalConfigIdentity = filesystemIdentity(join(runtimeA, "jupyter_server_config.py"));
      const originalConfigSha256 = sha256(readFileSync(join(runtimeA, "jupyter_server_config.py"), "utf8"));
      expectBrokerUnavailable(driver, "pre-replacement candidate");
      await expectKernelUnavailable(driver, projectA, "pre-replacement candidate");

      try {
        renameSync(runtimeA, parkedRuntime);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform !== "win32" || !code || !["EPERM", "EACCES", "EBUSY"].includes(code)) throw error;
        expect.soft(filesystemIdentity(runtimeA), "Windows must leave the kernel-locked runtime directory on its original identity")
          .toEqual(originalRuntimeIdentity);
        expect.soft(filesystemIdentity(join(runtimeA, "jupyter_server_config.py")), "Windows must preserve the locked config identity")
          .toEqual(originalConfigIdentity);
        expect.soft(sha256(readFileSync(join(runtimeA, "jupyter_server_config.py"), "utf8"))).toBe(originalConfigSha256);
        await stopRecordedTestChildren(fakeRuntime.spawnLedgerPath);
        const blockedOutcome = await boundedOutcome(start, 2_000, "Windows kernel-blocked runtime replacement outcome");
        expect.soft(blockedOutcome).toMatchObject({
          status: "rejected",
          error: expect.stringMatching(/exit|closed|terminated|ready|attestation|runtime/i),
        });
        expect.soft(processIsAlive(spawned.pid), "the kernel-blocked candidate must leave no residual process").toBe(false);
        expectBrokerUnavailable(driver, "Windows kernel-blocked runtime replacement");
        await expectKernelUnavailable(driver, projectA, "Windows kernel-blocked runtime replacement");
        expect.soft(exactFilesystemManifest(projectA)).toEqual(projectABefore);
        expect.soft(exactFilesystemManifest(projectB)).toEqual(projectBBefore);
        return;
      }
      cpSync(parkedRuntime, outsideRuntime, { recursive: true, preserveTimestamps: true });
      symlinkSync(outsideRuntime, runtimeA);
      const outsideBeforeRelease = exactFilesystemManifest(outsideRuntime);
      const parkedBeforeRelease = exactFilesystemManifest(parkedRuntime);
      const replacementLinkBeforeRelease = exactFilesystemManifest(runtimeA);
      const projectBeforeRelease = exactFilesystemManifest(projectA);
      expect.soft(lstatSync(runtimeA).isSymbolicLink()).toBe(true);
      expect.soft(realpathSync(runtimeA)).toBe(realpathSync(outsideRuntime));

      writeFileSync(fakeRuntime.consumptionReleasePath, "release after replacement", { mode: 0o600 });
      writeFileSync(fakeRuntime.attestationReleasePath, "release attestation after replacement", { mode: 0o600 });
      const outcome = await boundedOutcome(start, 2_000, "runtime replacement startup outcome");
      const consumed = jsonLines<{
        pid: number;
        status: string;
        configSha256?: string;
        runtimeIdentity?: { canonicalPath: string; dev: string; ino: string };
        configIdentity?: { canonicalPath: string; dev: string; ino: string };
      }>(fakeRuntime.consumptionLedgerPath);

      expect.soft(outcome).toMatchObject({
        status: "rejected",
        error: expect.stringMatching(/identity|replace|symlink|attestation|runtime|config|ready|exit/i),
      });
      expect.soft(consumed.length).toBeLessThanOrEqual(1);
      if (consumed[0]) {
        expect.soft(["config-missing", "consumed"]).toContain(consumed[0].status);
        if (consumed[0].status === "consumed") {
          expect.soft(consumed[0]).toEqual(expect.objectContaining({
            pid: spawned.pid,
            configSha256: originalConfigSha256,
            runtimeIdentity: filesystemIdentity(outsideRuntime),
            configIdentity: filesystemIdentity(join(outsideRuntime, "jupyter_server_config.py")),
          }));
          expect.soft(consumed[0].runtimeIdentity).not.toEqual(originalRuntimeIdentity);
          expect.soft(consumed[0].configIdentity).not.toEqual(originalConfigIdentity);
        }
      }
      expect.soft(processIsAlive(spawned.pid), "rejected replacement child must be dead").toBe(false);
      expectBrokerUnavailable(driver, "runtime replacement rollback");
      await expectKernelUnavailable(driver, projectA, "runtime replacement rollback");
      expect.soft(exactFilesystemManifest(projectA)).toEqual(projectBeforeRelease);
      expect.soft(exactFilesystemManifest(projectA)).toEqual(projectABefore);
      expect.soft(exactFilesystemManifest(outsideRuntime)).toEqual(outsideBeforeRelease);
      expect.soft(exactFilesystemManifest(parkedRuntime)).toEqual(parkedBeforeRelease);
      expect.soft(exactFilesystemManifest(runtimeA), "rollback must not destructively remove the attacker replacement")
        .toEqual(replacementLinkBeforeRelease);

      rmSync(runtimeA);
      renameSync(parkedRuntime, runtimeA);
      for (const path of [
        fakeRuntime.spawnedPath,
        fakeRuntime.spawnLedgerPath,
        fakeRuntime.requestLedgerPath,
        fakeRuntime.consumptionLedgerPath,
        fakeRuntime.attestationAuditPath,
        fakeRuntime.candidateJournalPath,
        fakeRuntime.httpReadyPath,
        fakeRuntime.consumptionReleasePath,
        fakeRuntime.attestationReleasePath,
      ]) rmSync(path, { force: true });
      const recovery = driver.startProjectServer(projectB);
      const recoveryLatch = settlementLatch(recovery);
      await waitForFilesystemSignal(fakeRuntime.spawnedPath);
      writeFileSync(fakeRuntime.consumptionReleasePath, "release Project B config", { mode: 0o600 });
      await waitForFilesystemSignal(fakeRuntime.httpReadyPath);
      writeFileSync(fakeRuntime.attestationReleasePath, "release Project B attestation", { mode: 0o600 });
      const recoveryOutcome = await boundedOutcome(recovery, 2_000, "Project B retry after replacement");
      expect.soft(recoveryLatch.peek()?.status, "replacement recovery Promise is observed from creation through settlement")
        .toBe(recoveryOutcome.status);
      expect.soft(recoveryOutcome).toMatchObject({ status: "fulfilled", value: { url: expect.any(String) } });
      expect.soft(pathIsAtOrWithin(driver.getDeviceWriteBroker().ledgerPath, join(realpathSync(projectB), ".qdevbot"))).toBe(true);
      expect.soft(exactFilesystemManifest(projectA)).toEqual(projectABefore);
      expect.soft(exactFilesystemManifest(outsideRuntime)).toEqual(outsideBeforeRelease);
    } finally {
      await driver.stopProjectServer();
      await stopRecordedTestChildren(fakeRuntime.spawnLedgerPath);
    }
  });

  it("requires two independently launched children to attest distinct high-entropy challenges and exact consumed runtime identities", async () => {
    const challenges: string[] = [];

    for (const ordinal of [1, 2]) {
      const root = mkdtempSync(join(tmpdir(), `qdevbot-valid-child-attestation-${ordinal}-`));
      roots.push(root);
      const projectPath = join(root, "project");
      DesktopProjectStore.create(projectPath, `Valid child ${ordinal}`);
      const runtimeRoot = join(root, "runtime-root");
      const runtimePath = join(runtimeRoot, sha256(realpathSync(projectPath)).slice(0, 16));
      const workspacePath = join(runtimePath, "jupyter-workspaces");
      const fakeRuntime = writeBarrieredFakeJupyterRuntime(root, "valid", true);
      const projectMutations = filesystemMutationJournal(projectPath);
      await projectMutations.synchronize();
      const projectBefore = exactFilesystemManifest(projectPath);
      const driver = new LocalDesktopRuntimeDriver({ runtimeRoot, pythonPath: fakeRuntime.pythonPath, startTimeoutMs: 4_000 });
      const start = driver.startProjectServer(projectPath);
      const startLatch = settlementLatch(start);

      try {
        await waitForFilesystemSignal(fakeRuntime.spawnedPath);
        const spawned = JSON.parse(readFileSync(fakeRuntime.spawnedPath, "utf8")) as { pid: number; configPath: string };
        expectBrokerUnavailable(driver, `valid child ${ordinal} spawned`);
        expect.soft(exactFilesystemManifest(projectPath)).toEqual(projectBefore);
        writeFileSync(fakeRuntime.consumptionReleasePath, `release valid child ${ordinal} config`, { mode: 0o600 });
        await waitForFilesystemSignal(fakeRuntime.consumptionLedgerPath);
        await waitForFilesystemSignal(fakeRuntime.httpReadyPath);
        const configPath = join(runtimePath, "jupyter_server_config.py");
        const jupyterPath = join(runtimePath, "jupyter-path");
        const kernelsPath = join(jupyterPath, "kernels");
        const analysisPath = join(kernelsPath, "qdevbot-analysis");
        const kernelJsonPath = join(analysisPath, "kernel.json");
        const jupyterRuntimePath = join(runtimePath, "jupyter-runtime");
        const expectedAttestation = {
          schemaVersion: 1,
          pid: spawned.pid,
          configSha256: sha256(readFileSync(configPath, "utf8")),
          runtimeIdentity: filesystemIdentity(runtimePath),
          configIdentity: filesystemIdentity(configPath),
          workspaceIdentity: filesystemIdentity(workspacePath),
          kernelsIdentity: filesystemIdentity(kernelsPath),
          jupyterRuntimeIdentity: filesystemIdentity(jupyterRuntimePath),
          analysisKernelJsonSha256: sha256(readFileSync(kernelJsonPath, "utf8")),
        };
        const observer = startUncommittedRuntimeObserver(driver, startLatch, `valid child ${ordinal} HTTP-ready barrier`);
        await observer.observeFor(650);
        const requestsBeforeKernelProbe = exactFilesystemManifest(fakeRuntime.requestLedgerPath);
        expectBrokerUnavailable(driver, `valid child ${ordinal} HTTP-ready but unattested`);
        await expectKernelUnavailable(driver, projectPath, `valid child ${ordinal} HTTP-ready but unattested`);
        expect.soft(exactFilesystemManifest(fakeRuntime.requestLedgerPath), "pre-commit kernel probe must perform no Jupyter I/O")
          .toEqual(requestsBeforeKernelProbe);
        expect.soft(exactFilesystemManifest(projectPath)).toEqual(projectBefore);

        await projectMutations.drainTurns();
        expect.soft(
          projectBrokerMutationEvents(projectMutations, projectPath),
          `valid child ${ordinal}: no synchronous/transient Project broker write may precede attestation release`,
        ).toEqual([]);
        writeFileSync(fakeRuntime.attestationReleasePath, `release valid child ${ordinal} attestation`, { mode: 0o600 });
        await waitForFilesystemSignal(fakeRuntime.attestationAuditPath);
        const audit = jsonLines<{
          attestationMode: string;
          attestationPath: string | null;
          attestationFd: string | null;
          challenge: string | null;
          validAttestation: Record<string, unknown> | null;
          emittedAttestation: Record<string, unknown> | null;
        }>(fakeRuntime.attestationAuditPath);
        const auditedChallenge = audit[0]?.challenge;
        const exactAuditProven = (
          audit.length === 1
          && typeof auditedChallenge === "string"
          && /^(?:[A-Fa-f0-9]{64,}|[A-Za-z0-9_+\/-]{43,}={0,2})$/.test(auditedChallenge)
          && differingLeafPaths(audit[0]?.validAttestation, {
            schemaVersion: expectedAttestation.schemaVersion,
            challenge: auditedChallenge,
            pid: expectedAttestation.pid,
            configSha256: expectedAttestation.configSha256,
            runtimeIdentity: expectedAttestation.runtimeIdentity,
            configIdentity: expectedAttestation.configIdentity,
            workspaceIdentity: expectedAttestation.workspaceIdentity,
            kernelsIdentity: expectedAttestation.kernelsIdentity,
            jupyterRuntimeIdentity: expectedAttestation.jupyterRuntimeIdentity,
            analysisKernelJsonSha256: expectedAttestation.analysisKernelJsonSha256,
          }).length === 0
          && differingLeafPaths(audit[0]?.emittedAttestation, audit[0]?.validAttestation).length === 0
        );
        await projectMutations.drainTurns();
        expect.soft(
          projectBrokerMutationEvents(projectMutations, projectPath),
          `valid child ${ordinal}: exact child audit alone cannot transiently commit Project broker state`,
        ).toEqual([]);
        if (exactAuditProven) observer.allowExpectedCommit();
        writeFileSync(fakeRuntime.attestationEmissionReleasePath, `emit valid child ${ordinal} attestation`, { mode: 0o600 });
        const outcome = await boundedOutcome(start, 2_000, `valid attested child ${ordinal}`);
        await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
        await observer.stopAndAssert();
        expect.soft(outcome).toMatchObject({
          status: "fulfilled",
          value: { url: expect.stringMatching(/^http:\/\/localhost:\d+\/lab\?token=/) },
        });

        const consumed = jsonLines<{
          pid: number;
          status: string;
          configPath: string;
          configSha256: string;
          workspacePath: string;
          runtimeIdentity: { canonicalPath: string; dev: string; ino: string };
          configIdentity: { canonicalPath: string; dev: string; ino: string };
          workspaceIdentity: { canonicalPath: string; dev: string; ino: string };
        }>(fakeRuntime.consumptionLedgerPath);
        expectCanonicalContainedPath(runtimePath, runtimeRoot, "directory", `valid child ${ordinal} runtime`);
        expectCanonicalContainedPath(configPath, runtimePath, "file", `valid child ${ordinal} config`);
        expectCanonicalContainedPath(workspacePath, runtimePath, "directory", `valid child ${ordinal} workspace`);
        expectCanonicalContainedPath(jupyterPath, runtimePath, "directory", `valid child ${ordinal} jupyter-path`);
        expectCanonicalContainedPath(kernelsPath, runtimePath, "directory", `valid child ${ordinal} kernels`);
        expectCanonicalContainedPath(analysisPath, runtimePath, "directory", `valid child ${ordinal} analysis kernelspec`);
        expectCanonicalContainedPath(kernelJsonPath, runtimePath, "file", `valid child ${ordinal} kernel.json`);
        expectCanonicalContainedPath(jupyterRuntimePath, runtimePath, "directory", `valid child ${ordinal} Jupyter runtime`);
        expect.soft(consumed).toEqual([expect.objectContaining({
          pid: spawned.pid,
          status: "consumed",
          configPath,
          configSha256: expectedAttestation.configSha256,
          workspacePath,
          runtimeIdentity: expectedAttestation.runtimeIdentity,
          configIdentity: expectedAttestation.configIdentity,
          workspaceIdentity: expectedAttestation.workspaceIdentity,
        })]);
        expect.soft(audit).toHaveLength(1);
        const challenge = expectHighEntropyChallenge(audit[0]?.challenge, `valid child ${ordinal}`);
        if (challenge) challenges.push(challenge);
        expect.soft(Boolean(audit[0]?.attestationPath) !== Boolean(audit[0]?.attestationFd),
          "child receives exactly one dedicated attestation channel").toBe(true);
        if (challenge) expect.soft(audit[0]?.validAttestation).toEqual({ challenge, ...expectedAttestation });
        expect.soft(audit[0]?.emittedAttestation).toEqual(audit[0]?.validAttestation);
        if (audit[0]?.attestationPath) {
          expect.soft(pathIsAtOrWithin(resolve(audit[0].attestationPath), resolve(runtimePath))).toBe(true);
        }
        if (audit[0]?.attestationFd) expect.soft(audit[0].attestationFd).toMatch(/^\d+$/);
        expect.soft(lstatSync(runtimePath).isDirectory() && !lstatSync(runtimePath).isSymbolicLink()).toBe(true);
        expect.soft(lstatSync(workspacePath).isDirectory() && !lstatSync(workspacePath).isSymbolicLink()).toBe(true);
        expect.soft(pathIsAtOrWithin(realpathSync(runtimePath), realpathSync(runtimeRoot))).toBe(true);
        expect.soft(pathIsAtOrWithin(realpathSync(workspacePath), realpathSync(runtimePath))).toBe(true);
        const homeRealPath = realpathSync(homedir());
        const workspaceRealPath = realpathSync(workspacePath);
        if (!pathIsAtOrWithin(realpathSync(tmpdir()), homeRealPath)) {
          expect.soft(pathIsAtOrWithin(workspaceRealPath, homeRealPath)).toBe(false);
        }
        expect.soft(pathIsAtOrWithin(workspaceRealPath, join(homeRealPath, ".jupyter"))).toBe(false);
        const broker = driver.getDeviceWriteBroker();
        expect.soft(pathIsAtOrWithin(broker.ledgerPath, join(realpathSync(projectPath), ".qdevbot"))).toBe(true);
      } finally {
        projectMutations.close();
        await driver.stopProjectServer();
        await stopRecordedTestChildren(fakeRuntime.spawnLedgerPath);
      }
    }

    expect.soft(challenges).toHaveLength(2);
    expect.soft(new Set(challenges).size, "independent launches must not reuse a fixed challenge").toBe(2);
  });

  const corruptedAttestationModes: FakeRuntimeAttestationMode[] = [
    "missing",
    "schemaVersion",
    "challenge",
    "pid",
    "configSha256",
    "configIdentity.canonicalPath",
    "configIdentity.dev",
    "configIdentity.ino",
    "runtimeIdentity.canonicalPath",
    "runtimeIdentity.dev",
    "runtimeIdentity.ino",
    "workspaceIdentity.canonicalPath",
    "workspaceIdentity.dev",
    "workspaceIdentity.ino",
    "kernelsIdentity.canonicalPath",
    "kernelsIdentity.dev",
    "kernelsIdentity.ino",
    "jupyterRuntimeIdentity.canonicalPath",
    "jupyterRuntimeIdentity.dev",
    "jupyterRuntimeIdentity.ino",
    "analysisKernelJsonSha256",
  ];

  it.each(corruptedAttestationModes)(
    "holds public state uncommitted, then rejects and rolls back a %s child attestation",
    async (attestationMode) => {
      const safeMode = attestationMode.replaceAll(".", "-");
      const root = mkdtempSync(join(tmpdir(), `qdevbot-corrupt-attestation-${safeMode}-`));
      roots.push(root);
      const projectA = join(root, "project-a");
      const projectB = join(root, "project-b");
      DesktopProjectStore.create(projectA, `Corrupt ${attestationMode}`);
      DesktopProjectStore.create(projectB, `Recovery ${attestationMode}`);
      const runtimeRoot = join(root, "runtime");
      const runtimeA = join(runtimeRoot, sha256(realpathSync(projectA)).slice(0, 16));
      let fakeRuntime = writeBarrieredFakeJupyterRuntime(root, attestationMode, true);
      const projectAMutations = filesystemMutationJournal(projectA);
      const projectBMutations = filesystemMutationJournal(projectB);
      await Promise.all([projectAMutations.synchronize(), projectBMutations.synchronize()]);
      const projectABefore = exactFilesystemManifest(projectA);
      const projectBBefore = exactFilesystemManifest(projectB);
      const driver = new LocalDesktopRuntimeDriver({ runtimeRoot, pythonPath: fakeRuntime.pythonPath, startTimeoutMs: 4_000 });
      const start = driver.startProjectServer(projectA);
      const startLatch = settlementLatch(start);
      let observer: ReturnType<typeof startUncommittedRuntimeObserver> | null = null;

      try {
        await waitForFilesystemSignal(fakeRuntime.spawnedPath);
        const spawned = JSON.parse(readFileSync(fakeRuntime.spawnedPath, "utf8")) as { pid: number };
        writeFileSync(fakeRuntime.consumptionReleasePath, `release ${attestationMode} config`, { mode: 0o600 });
        await waitForFilesystemSignal(fakeRuntime.consumptionLedgerPath);
        await waitForFilesystemSignal(fakeRuntime.httpReadyPath);
        const candidateBeforeProbe = exactFilesystemManifest(runtimeA);
        const configPath = join(runtimeA, "jupyter_server_config.py");
        const workspacePath = join(runtimeA, "jupyter-workspaces");
        const jupyterPath = join(runtimeA, "jupyter-path");
        const kernelsPath = join(jupyterPath, "kernels");
        const analysisPath = join(kernelsPath, "qdevbot-analysis");
        const kernelJsonPath = join(analysisPath, "kernel.json");
        const jupyterRuntimePath = join(runtimeA, "jupyter-runtime");
        expectCanonicalContainedPath(runtimeA, runtimeRoot, "directory", `${attestationMode} runtime`);
        expectCanonicalContainedPath(configPath, runtimeA, "file", `${attestationMode} config`);
        expectCanonicalContainedPath(workspacePath, runtimeA, "directory", `${attestationMode} workspace`);
        expectCanonicalContainedPath(jupyterPath, runtimeA, "directory", `${attestationMode} jupyter-path`);
        expectCanonicalContainedPath(kernelsPath, runtimeA, "directory", `${attestationMode} kernels`);
        expectCanonicalContainedPath(analysisPath, runtimeA, "directory", `${attestationMode} analysis kernelspec`);
        expectCanonicalContainedPath(kernelJsonPath, runtimeA, "file", `${attestationMode} kernel.json`);
        expectCanonicalContainedPath(jupyterRuntimePath, runtimeA, "directory", `${attestationMode} Jupyter runtime`);
        const expectedAttestedFilesystem = {
          configSha256: sha256(readFileSync(configPath, "utf8")),
          runtimeIdentity: filesystemIdentity(runtimeA),
          configIdentity: filesystemIdentity(configPath),
          workspaceIdentity: filesystemIdentity(workspacePath),
          kernelsIdentity: filesystemIdentity(kernelsPath),
          jupyterRuntimeIdentity: filesystemIdentity(jupyterRuntimePath),
          analysisKernelJsonSha256: sha256(readFileSync(kernelJsonPath, "utf8")),
        };
        const requestsBeforeProbe = exactFilesystemManifest(fakeRuntime.requestLedgerPath);
        observer = startUncommittedRuntimeObserver(driver, startLatch, `${attestationMode} invalid-attestation transaction`);
        await observer.observeFor(650);
        expectBrokerUnavailable(driver, `${attestationMode} HTTP-ready forbidden interval`);
        await expectKernelUnavailable(driver, projectA, `${attestationMode} HTTP-ready forbidden interval`);
        expect.soft(exactFilesystemManifest(fakeRuntime.requestLedgerPath), "unattested public kernel probe performs no request")
          .toEqual(requestsBeforeProbe);
        expect.soft(exactFilesystemManifest(runtimeA), "forbidden interval keeps the one candidate tree exact")
          .toEqual(candidateBeforeProbe);
        expect.soft(exactFilesystemManifest(projectA)).toEqual(projectABefore);
        expect.soft(exactFilesystemManifest(projectB)).toEqual(projectBBefore);
        expect.soft(jsonLines<Record<string, unknown>>(fakeRuntime.spawnLedgerPath)).toHaveLength(1);
        expect.soft(jsonLines<Record<string, unknown>>(fakeRuntime.consumptionLedgerPath)).toHaveLength(1);
        expect.soft(processIsAlive(spawned.pid)).toBe(true);

        await Promise.all([projectAMutations.drainTurns(), projectBMutations.drainTurns()]);
        expect.soft(
          projectBrokerMutationEvents(projectAMutations, projectA),
          `${attestationMode}: invalid candidate cannot synchronously/transiently write Project-A broker state before audit`,
        ).toEqual([]);
        expect.soft(
          projectBrokerMutationEvents(projectBMutations, projectB),
          `${attestationMode}: untouched Project B must have no broker mutation before recovery`,
        ).toEqual([]);
        writeFileSync(fakeRuntime.attestationReleasePath, `release ${attestationMode} attestation`, { mode: 0o600 });
        await waitForFilesystemSignal(fakeRuntime.attestationAuditPath);
        const audit = jsonLines<{
          attestationMode: string;
          attestationPath: string | null;
          attestationFd: string | null;
          challenge: string | null;
          validAttestation: Record<string, unknown> | null;
          emittedAttestation: Record<string, unknown> | null;
        }>(fakeRuntime.attestationAuditPath);
        expect.soft(audit).toHaveLength(1);
        expect.soft(audit[0]?.attestationMode).toBe(attestationMode);
        const challenge = expectHighEntropyChallenge(audit[0]?.challenge, `${attestationMode} child`);
        expect.soft(Boolean(audit[0]?.attestationPath) !== Boolean(audit[0]?.attestationFd)).toBe(true);
        if (challenge) {
          expect.soft(audit[0]?.validAttestation, "the uncorrupted baseline must exactly match the live child and filesystem")
            .toEqual({
              schemaVersion: 1,
              challenge,
              pid: spawned.pid,
              ...expectedAttestedFilesystem,
            });
        }
        if (attestationMode === "missing") {
          expect.soft(audit[0]?.validAttestation).toEqual(expect.any(Object));
          expect.soft(audit[0]?.emittedAttestation).toBeNull();
        } else {
          expect.soft(differingLeafPaths(audit[0]?.validAttestation, audit[0]?.emittedAttestation))
            .toEqual([attestationMode]);
        }
        const expectedValidAttestation = challenge ? {
          schemaVersion: 1,
          challenge,
          pid: spawned.pid,
          ...expectedAttestedFilesystem,
        } : null;
        const exactInvalidProof = (
          audit.length === 1
          && audit[0]?.attestationMode === attestationMode
          && expectedValidAttestation !== null
          && differingLeafPaths(audit[0]?.validAttestation, expectedValidAttestation).length === 0
          && (attestationMode === "missing"
            ? audit[0]?.emittedAttestation === null
            : differingLeafPaths(audit[0]?.validAttestation, audit[0]?.emittedAttestation).length === 1
              && differingLeafPaths(audit[0]?.validAttestation, audit[0]?.emittedAttestation)[0] === attestationMode)
        );
        await Promise.all([projectAMutations.drainTurns(), projectBMutations.drainTurns()]);
        expect.soft(
          projectBrokerMutationEvents(projectAMutations, projectA),
          `${attestationMode}: audited invalid proof cannot transiently authorize/write Project-A broker state`,
        ).toEqual([]);
        expect.soft(projectBrokerMutationEvents(projectBMutations, projectB)).toEqual([]);
        if (exactInvalidProof) observer.allowExpectedRejection();
        writeFileSync(fakeRuntime.attestationEmissionReleasePath, `emit ${attestationMode} attestation`, { mode: 0o600 });
        const outcome = await boundedOutcome(start, 5_000, `${attestationMode} attestation rejection`);
        expect.soft(outcome).toMatchObject({
          status: "rejected",
          error: expect.stringMatching(/attestation|identity|challenge|config|runtime|kernel|schema|ready/i),
        });
        if (outcome.status !== "rejected") {
          await stopRecordedTestChildren(fakeRuntime.spawnLedgerPath);
          await driver.stopProjectServer();
          expectBrokerUnavailable(driver, `${attestationMode} unexpected-settlement cleanup`);
          const completedObserver = observer;
          observer = null;
          await completedObserver.stopAndAssert();
          return;
        }
        expect.soft(processIsAlive(spawned.pid), "invalid child is terminated before failure returns").toBe(false);
        expectBrokerUnavailable(driver, `${attestationMode} rollback`);
        await expectKernelUnavailable(driver, projectA, `${attestationMode} rollback`);
        expect.soft(exactFilesystemManifest(projectA)).toEqual(projectABefore);
        expect.soft(exactFilesystemManifest(projectB)).toEqual(projectBBefore);
        expect.soft(existsSync(runtimeRoot), "all attempt-owned runtime state rolls back").toBe(false);
        await driver.stopProjectServer();
        await Promise.all([projectAMutations.drainTurns(32), projectBMutations.drainTurns(32)]);
        expect.soft(
          projectBrokerMutationEvents(projectAMutations, projectA),
          `${attestationMode}: invalid startup and cleanup must have zero added/changed/deleted Project-A broker events`,
        ).toEqual([]);
        expect.soft(projectBrokerMutationEvents(projectBMutations, projectB)).toEqual([]);
        const completedObserver = observer;
        observer = null;
        await completedObserver.stopAndAssert();

        for (const path of [
          fakeRuntime.spawnedPath,
          fakeRuntime.spawnLedgerPath,
          fakeRuntime.requestLedgerPath,
          fakeRuntime.consumptionLedgerPath,
          fakeRuntime.attestationAuditPath,
          fakeRuntime.candidateJournalPath,
          fakeRuntime.httpReadyPath,
          fakeRuntime.consumptionReleasePath,
          fakeRuntime.attestationReleasePath,
          fakeRuntime.attestationEmissionReleasePath,
        ]) rmSync(path, { force: true });
        fakeRuntime = writeBarrieredFakeJupyterRuntime(root, "valid", true);
        const recovery = driver.startProjectServer(projectB);
        await waitForFilesystemSignal(fakeRuntime.spawnedPath);
        writeFileSync(fakeRuntime.consumptionReleasePath, "release clean retry config", { mode: 0o600 });
        await waitForFilesystemSignal(fakeRuntime.httpReadyPath);
        expectBrokerUnavailable(driver, `${attestationMode} clean retry before attestation`);
        writeFileSync(fakeRuntime.attestationReleasePath, "release clean retry attestation", { mode: 0o600 });
        await waitForFilesystemSignal(fakeRuntime.attestationAuditPath);
        await projectBMutations.drainTurns();
        expect.soft(
          projectBrokerMutationEvents(projectBMutations, projectB),
          `${attestationMode}: recovery Project B cannot commit before exact child attestation is emitted`,
        ).toEqual([]);
        writeFileSync(fakeRuntime.attestationEmissionReleasePath, "emit clean retry attestation", { mode: 0o600 });
        const recoveryOutcome = await boundedOutcome(recovery, 2_000, `${attestationMode} Project B recovery`);
        expect.soft(recoveryOutcome).toMatchObject({
          status: "fulfilled",
          value: { url: expect.stringMatching(/^http:\/\/localhost:\d+\/lab\?token=/) },
        });
        expect.soft(jsonLines<Record<string, unknown>>(fakeRuntime.spawnLedgerPath)).toHaveLength(1);
        expect.soft(jsonLines<Record<string, unknown>>(fakeRuntime.consumptionLedgerPath)).toHaveLength(1);
        expect.soft(jsonLines<Record<string, unknown>>(fakeRuntime.attestationAuditPath)).toHaveLength(1);
        expect.soft(pathIsAtOrWithin(driver.getDeviceWriteBroker().ledgerPath, join(realpathSync(projectB), ".qdevbot"))).toBe(true);
        expect.soft(exactFilesystemManifest(projectA)).toEqual(projectABefore);
      } finally {
        await stopRecordedTestChildren(fakeRuntime.spawnLedgerPath);
        await driver.stopProjectServer();
        if (observer) await observer.stopAndAssert();
        await projectAMutations.drainTurns();
        expect.soft(
          projectBrokerMutationEvents(projectAMutations, projectA),
          `${attestationMode}: Project A broker journal remains empty through final cleanup`,
        ).toEqual([]);
        projectAMutations.close();
        projectBMutations.close();
      }
    },
  );

  it.each(["exit-before-ready", "readiness-timeout"] as const)(
    "atomically rolls back a real %s child and permits a clean different-Project retry",
    async (firstFailure) => {
      const root = mkdtempSync(join(tmpdir(), `qdevbot-atomic-start-${firstFailure}-`));
      roots.push(root);
      const projectA = join(root, "project-a");
      const projectB = join(root, "project-b");
      DesktopProjectStore.create(projectA, "Failed Project A");
      DesktopProjectStore.create(projectB, "Recovery Project B");
      const projectABefore = exactFilesystemManifest(projectA);
      const projectBBefore = exactFilesystemManifest(projectB);
      const runtimeRoot = join(root, "runtime");
      const runtimeA = join(runtimeRoot, sha256(realpathSync(projectA)).slice(0, 16));
      const runtimeB = join(runtimeRoot, sha256(realpathSync(projectB)).slice(0, 16));
      mkdirSync(runtimeA, { recursive: true, mode: 0o700 });
      applyPrivateMode(runtimeA, 0o700);
      const markerPath = join(runtimeA, "preexisting-safe-marker.bin");
      writeFileSync(markerPath, Buffer.from([0x00, 0x51, 0x44, 0x42, 0xff]), { mode: 0o600 });
      applyPrivateMode(markerPath, 0o600);
      const markerBefore = exactFilesystemManifest(markerPath);
      const startTimeoutMs = 1_000;
      expect.soft(startTimeoutMs, "readiness timeout must be a positive production option").toBeGreaterThan(0);
      const fakeRuntime = writeRecoveringFailureFakeJupyterRuntime(root, firstFailure);
      type ExitDiagnostic = {
        child: ChildProcess;
        code: number | null;
        signal: NodeJS.Signals | null;
        observedAt: number;
      };
      let resolveDiagnosticExit: ((evidence: ExitDiagnostic) => void) | undefined;
      const diagnosticExit = new Promise<ExitDiagnostic>((resolveExit) => { resolveDiagnosticExit = resolveExit; });
      let diagnosticExitResolved = false;
      const childProcessChannel = channel("child_process");
      const childProcessSubscriber = (message: unknown): void => {
        if (firstFailure !== "exit-before-ready" || diagnosticExitResolved) return;
        const child = (message as { process?: unknown } | null)?.process;
        if (!child || typeof child !== "object" || typeof (child as { once?: unknown }).once !== "function") return;
        const exactChild = child as ChildProcess;
        exactChild.once("exit", (code, signal) => {
          if (diagnosticExitResolved) return;
          diagnosticExitResolved = true;
          resolveDiagnosticExit?.({ child: exactChild, code, signal, observedAt: performance.now() });
        });
      };
      if (firstFailure === "exit-before-ready") childProcessChannel.subscribe(childProcessSubscriber);
      const driver = new LocalDesktopRuntimeDriver({ runtimeRoot, pythonPath: fakeRuntime.pythonPath, startTimeoutMs });
      const start = driver.startProjectServer(projectA);
      const startLatch = settlementLatch(start);
      const timedStartOutcome = start.then(
        (value) => ({ status: "fulfilled" as const, value, settlementAt: performance.now() }),
        (error: unknown) => ({
          status: "rejected" as const,
          error: error instanceof Error ? error.message : String(error),
          settlementAt: performance.now(),
        }),
      );

      try {
        let exitBeforeReadyOutcome: Awaited<typeof timedStartOutcome> | { status: "pending" } | undefined;
        if (firstFailure === "exit-before-ready") {
          await waitForFilesystemSignal(fakeRuntime.spawnLedgerPath);
          const firstSpawn = jsonLines<{ pid: number; configPath: string; invocation: number }>(fakeRuntime.spawnLedgerPath)
            .find(({ invocation }) => invocation === 1);
          expect.soft(firstSpawn).toEqual(expect.objectContaining({
            pid: expect.any(Number),
            invocation: 1,
            configPath: join(runtimeA, "jupyter_server_config.py"),
          }));
          const exitEvidence = await Promise.race([
            diagnosticExit,
            new Promise<{ status: "pending" }>((resolvePending) => {
              setTimeout(() => resolvePending({ status: "pending" }), 500).unref();
            }),
          ]);
          expect.soft(exitEvidence, "official child_process diagnostics must observe the exact invocation-1 exit")
            .not.toMatchObject({ status: "pending" });
          const deathObservedAt = "observedAt" in exitEvidence ? exitEvidence.observedAt : Number.POSITIVE_INFINITY;
          if ("child" in exitEvidence) {
            expect.soft({
              pid: exitEvidence.child.pid,
              spawnfile: exitEvidence.child.spawnfile,
              spawnargs: exitEvidence.child.spawnargs,
              code: exitEvidence.code,
              signal: exitEvidence.signal,
            }).toEqual({
              pid: firstSpawn?.pid,
              spawnfile: fakeRuntime.pythonPath,
              spawnargs: [
                fakeRuntime.pythonPath,
                "-I",
                "-S",
                "-B",
                "-c",
                expect.stringMatching(/runpy.*jupyter/i),
                "lab",
                "--no-browser",
                `--config=${join(runtimeA, "jupyter_server_config.py")}`,
              ],
              code: 42,
              signal: null,
            });
          }
          expect.soft(firstSpawn && processIsAlive(firstSpawn.pid), "invocation-1 PID must really die before startup rejection is assessed")
            .toBe(false);
          exitBeforeReadyOutcome = await Promise.race([
            timedStartOutcome,
            new Promise<{ status: "pending" }>((resolvePending) => {
              setTimeout(() => resolvePending({ status: "pending" }), 250).unref();
            }),
          ]);
          expect.soft(exitBeforeReadyOutcome, "child death must reject startup within 250ms, not via readiness timeout")
            .toMatchObject({ status: "rejected" });
          if (exitBeforeReadyOutcome.status !== "pending") {
            const rejectionAfterObservedDeathMs = exitBeforeReadyOutcome.settlementAt - deathObservedAt;
            expect.soft(rejectionAfterObservedDeathMs, "startup cannot settle before the exact child exit is observed")
              .toBeGreaterThanOrEqual(0);
            expect.soft(rejectionAfterObservedDeathMs, "startup rejection follows observed PID death within 250ms")
              .toBeLessThanOrEqual(250);
            if (exitBeforeReadyOutcome.status === "rejected") {
              expect.soft(exitBeforeReadyOutcome.error).toMatch(
                /JupyterLab exited before readiness \(code=42, signal=null\)/,
              );
            }
          }
        }
        if (firstFailure === "readiness-timeout") {
          await waitForFilesystemSignal(fakeRuntime.consumptionLedgerPath);
          await waitForFilesystemSignal(fakeRuntime.attestationAuditPath);
          const consumed = jsonLines<{ pid: number; invocation: number; configPath: string; workspacePath: string }>(
            fakeRuntime.consumptionLedgerPath,
          );
          const audit = jsonLines<{
            pid: number;
            invocation: number;
            challenge: string | null;
            attestationPath: string | null;
            attestationFd: string | null;
            attestation: Record<string, unknown> | null;
          }>(fakeRuntime.attestationAuditPath);
          expect.soft(consumed).toEqual([expect.objectContaining({
            invocation: 1,
            configPath: join(runtimeA, "jupyter_server_config.py"),
            workspacePath: join(runtimeA, "jupyter-workspaces"),
          })]);
          expect.soft(audit).toHaveLength(1);
          const challenge = expectHighEntropyChallenge(audit[0]?.challenge, "readiness-timeout child");
          expect.soft(audit[0]).toEqual(expect.objectContaining({
            invocation: 1,
            pid: consumed[0]?.pid,
          }));
          if (challenge) {
            expect.soft(audit[0]?.attestation).toEqual({
              schemaVersion: 1,
              challenge,
              pid: consumed[0]?.pid,
              configSha256: sha256(readFileSync(join(runtimeA, "jupyter_server_config.py"), "utf8")),
              runtimeIdentity: filesystemIdentity(runtimeA),
              configIdentity: filesystemIdentity(join(runtimeA, "jupyter_server_config.py")),
              workspaceIdentity: filesystemIdentity(join(runtimeA, "jupyter-workspaces")),
              kernelsIdentity: filesystemIdentity(join(runtimeA, "jupyter-path", "kernels")),
              jupyterRuntimeIdentity: filesystemIdentity(join(runtimeA, "jupyter-runtime")),
              analysisKernelJsonSha256: sha256(readFileSync(
                join(runtimeA, "jupyter-path", "kernels", "qdevbot-analysis", "kernel.json"),
                "utf8",
              )),
            });
          }
          expect.soft(Boolean(audit[0]?.attestationPath) !== Boolean(audit[0]?.attestationFd)).toBe(true);
          expect.soft(processIsAlive(consumed[0]!.pid), "attested timeout child remains alive while HTTP readiness is absent")
            .toBe(true);
          expect.soft(jsonLines<Record<string, unknown>>(fakeRuntime.requestLedgerPath), "timeout child never served HTTP")
            .toEqual([]);
          expect.soft(startLatch.peek(), "startup remains pending after valid attestation while HTTP is unavailable")
            .toBeUndefined();
          expectBrokerUnavailable(driver, "post-attestation HTTP-readiness timeout interval");
        }

        const failed = exitBeforeReadyOutcome ?? await boundedOutcome(start, 2_000, `${firstFailure} failure`);
        const firstSpawns = jsonLines<{ pid: number; configPath: string; invocation: number; phase?: string }>(
          fakeRuntime.spawnLedgerPath,
        ).filter(({ invocation }) => invocation === 1);
        expect.soft(failed).toMatchObject({
          status: "rejected",
          error: expect.stringMatching(/exit|ready|readiness|Jupyter|runtime|attestation/i),
        });
        expect.soft(firstSpawns[0]).toEqual(expect.objectContaining({
          invocation: 1,
          configPath: join(runtimeA, "jupyter_server_config.py"),
        }));
        expect.soft(firstSpawns.every(({ pid }) => !processIsAlive(pid)), "failed child leaves no live PID").toBe(true);
        if (firstFailure === "readiness-timeout") {
          expect.soft(jsonLines<Record<string, unknown>>(fakeRuntime.consumptionLedgerPath)).toHaveLength(1);
          expect.soft(jsonLines<Record<string, unknown>>(fakeRuntime.attestationAuditPath)).toHaveLength(1);
          expect.soft(jsonLines<Record<string, unknown>>(fakeRuntime.requestLedgerPath)).toEqual([]);
          expect.soft(firstSpawns).toEqual(expect.arrayContaining([
            expect.objectContaining({ invocation: 1, phase: "lifecycle-closed" }),
          ]));
        }
        expectBrokerUnavailable(driver, `${firstFailure} rollback`);
        await expectKernelUnavailable(driver, projectA, `${firstFailure} rollback`);
        expect.soft(exactFilesystemManifest(projectA)).toEqual(projectABefore);
        expect.soft(exactFilesystemManifest(projectB)).toEqual(projectBBefore);
        expect.soft(exactFilesystemManifest(markerPath)).toEqual(markerBefore);
        expect.soft(readdirSync(runtimeA).sort()).toEqual(["preexisting-safe-marker.bin"]);

        const recovery = await boundedOutcome(
          driver.startProjectServer(projectB),
          2_000,
          `${firstFailure} Project B recovery`,
        );
        expect.soft(recovery).toMatchObject({
          status: "fulfilled",
          value: { url: expect.stringMatching(/^http:\/\/localhost:\d+\/lab\?token=/) },
        });
        const recoveryConsumption = jsonLines<{
          pid: number;
          invocation: number;
          configPath: string;
          workspacePath: string;
        }>(fakeRuntime.consumptionLedgerPath).filter(({ invocation }) => invocation === 2);
        expect.soft(recoveryConsumption).toEqual([expect.objectContaining({
          configPath: join(runtimeB, "jupyter_server_config.py"),
          workspacePath: join(runtimeB, "jupyter-workspaces"),
        })]);
        expect.soft(pathIsAtOrWithin(driver.getDeviceWriteBroker().ledgerPath, join(realpathSync(projectB), ".qdevbot"))).toBe(true);
        expect.soft(exactFilesystemManifest(projectA)).toEqual(projectABefore);
        expect.soft(exactFilesystemManifest(markerPath)).toEqual(markerBefore);
        expect.soft(readdirSync(runtimeA).sort()).toEqual(["preexisting-safe-marker.bin"]);
      } finally {
        if (firstFailure === "exit-before-ready") childProcessChannel.unsubscribe(childProcessSubscriber);
        await driver.stopProjectServer();
        await stopRecordedTestChildren(fakeRuntime.spawnLedgerPath);
      }
    },
  );

  it("rejects a running Project server child when the same public driver is asked to cross Project boundaries", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-project-server-cross-project-"));
    roots.push(root);
    const fakeRuntime = writeConfigConsumingJupyterRuntime(root);
    const projectA = join(root, "project-a");
    const projectB = join(root, "project-b");
    const storeA = DesktopProjectStore.create(projectA, "Project A");
    const experimentA = storeA.createExperiment({ name: "Project A control", stationSnapshotId: "snapshot-a" });
    const sessionA = storeA.createSession({
      experimentId: experimentA.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
    });
    DesktopProjectStore.create(projectB, "Project B");
    const runtimeRoot = join(root, "runtime");
    const projectARuntimePath = join(runtimeRoot, sha256(realpathSync(projectA)).slice(0, 16));
    const projectAConfigPath = join(projectARuntimePath, "jupyter_server_config.py");
    const projectAConsumedPath = `${projectAConfigPath}.consumed`;
    const projectBRuntimePath = join(runtimeRoot, sha256(realpathSync(projectB)).slice(0, 16));
    const { driver, internals } = fakeProjectServerHarness(
      projectA,
      runtimeRoot,
      fakeRuntime.pythonPath,
      projectAConsumedPath,
    );
    const pathEvidence = (path: string, label: string): Record<string, unknown> => {
      if (!existsSync(path)) return { label, present: false };
      const stat = lstatSync(path, { bigint: true });
      const type = stat.isFile() ? "file"
        : stat.isDirectory() ? "directory"
        : stat.isSymbolicLink() ? "symlink"
        : "other";
      const bytes = stat.isFile() ? readFileSync(path) : undefined;
      return {
        label,
        present: true,
        type,
        mode: stat.mode.toString(),
        permissions: (stat.mode & 0o777n).toString(),
        dev: stat.dev.toString(),
        inode: stat.ino.toString(),
        nlink: stat.nlink.toString(),
        uid: stat.uid.toString(),
        gid: stat.gid.toString(),
        size: stat.size.toString(),
        mtimeNs: stat.mtimeNs.toString(),
        ctimeNs: stat.ctimeNs.toString(),
        birthtimeNs: stat.birthtimeNs.toString(),
        ...(bytes ? {
          bytes: bytes.toString("base64"),
          hash: createHash("sha256").update(bytes).digest("hex"),
        } : {}),
      };
    };
    const recursiveManifest = (directory: string): Array<Record<string, unknown>> => {
      const entries: Array<Record<string, unknown>> = [];
      const visit = (path: string): void => {
        entries.push(pathEvidence(path, relative(directory, path) || "."));
        const stat = lstatSync(path);
        if (!stat.isDirectory() || stat.isSymbolicLink()) return;
        for (const name of readdirSync(path).sort()) visit(join(path, name));
      };
      visit(directory);
      return entries;
    };
    const childEvidence = (pid: number) => {
      let alive = false;
      try {
        process.kill(pid, 0);
        alive = true;
      } catch {}
      return {
        pid,
        killed: internals.child?.killed,
        exitCode: internals.child?.exitCode,
        signalCode: internals.child?.signalCode,
        alive,
      };
    };
    const descriptorEvidence = (descriptor: number) => {
      const stat = fstatSync(descriptor, { bigint: true });
      const bytes = Buffer.alloc(Number(stat.size));
      const count = readSync(descriptor, bytes, 0, bytes.length, 0);
      expect(count).toBe(bytes.length);
      return {
        bytes: bytes.toString("base64"),
        hash: createHash("sha256").update(bytes).digest("hex"),
        inode: stat.ino.toString(),
        mode: stat.mode.toString(),
        mtimeNs: stat.mtimeNs.toString(),
        size: stat.size.toString(),
      };
    };
    let configDescriptor: number | undefined;

    try {
      const first = await driver.startProjectServer(projectA);
      expect(first.url).toMatch(/^http:\/\/localhost:\d+\/lab\?token=/);
      configDescriptor = openSync(projectAConfigPath, "r");
      const consumed = JSON.parse(readFileSync(projectAConsumedPath, "utf8")) as {
        configPath: string;
        configSha256: string;
        cwd: string;
        pid: number;
        workspacePath: string | null;
      };
      const broker = driver.getDeviceWriteBroker();
      await broker.bindRuntime({
        kernelId: "project-a-public-binding",
        mcpEndpoint: "http://127.0.0.1:8123/mcp",
      });
      const bindingStatus = broker.getStatus();
      await broker.setNormalWritesAuthorized(true, {
        expectedEpoch: bindingStatus.epoch,
        expectedKernelId: "project-a-public-binding",
      });
      const projectALease = broker.acquireNormalWriteLease("project-a-cross-project-proof");
      let initialLeaseCommit = false;
      await projectALease.dispatch(async () => {
        initialLeaseCommit = true;
        return "project-a-distinctive-write";
      }, "project-a-distinctive-write");
      expect(initialLeaseCommit).toBe(true);
      expect(readFileSync(broker.ledgerPath, "utf8")).toMatch(/project-a-distinctive-write/);
      const stateLockPath = `${broker.ledgerPath}.state-lock`;
      const childPid = consumed.pid;
      const original = {
        baseUrl: internals.baseUrl,
        broker,
        brokerFiles: {
          ledger: pathEvidence(broker.ledgerPath, "device-write-ledger"),
          state: pathEvidence(broker.statePath, "device-write-state"),
          epochLock: pathEvidence(broker.lockPath, "device-write-epoch-lock"),
          stateLock: pathEvidence(stateLockPath, "device-write-state-lock"),
        },
        brokerStatus: broker.getStatus(),
        child: internals.child,
        childEvidence: childEvidence(childPid),
        config: pathEvidence(projectAConfigPath, "jupyter-server-config"),
        configDescriptor: descriptorEvidence(configDescriptor),
        consumed: pathEvidence(projectAConsumedPath, "jupyter-config-consumption"),
        controlBinding: structuredClone(internals.controlBinding),
        projectMetadata: pathEvidence(join(projectA, ".qdevbot", "project.json"), "project-a-metadata"),
        projectPath: internals.projectPath,
        runtimePath: internals.runtimePath,
        runtimeTree: recursiveManifest(runtimeRoot),
        spawnLedger: pathEvidence(fakeRuntime.spawnLedgerPath, "fake-child-spawn-ledger"),
        token: internals.token,
        url: first.url,
      };
      expect(original.childEvidence).toMatchObject({
        pid: childPid,
        killed: false,
        exitCode: null,
        signalCode: null,
        alive: true,
      });
      expect(consumed).toMatchObject({
        configPath: projectAConfigPath,
        configSha256: (original.config as { hash: string }).hash,
        pid: childPid,
      });
      expect(filesystemIdentity(consumed.cwd)).toEqual(filesystemIdentity(projectA));
      expect(sessionA).toMatchObject({ status: "starting", sessionId: expect.any(String) });
      expect(original.brokerStatus).toMatchObject({
        writesRevoked: false,
        normalWritesAuthorized: true,
        boundKernelId: "project-a-public-binding",
        boundMcpEndpoint: "http://127.0.0.1:8123/mcp",
      });
      expect(original.brokerFiles.epochLock).toEqual({ label: "device-write-epoch-lock", present: false });
      expect(original.brokerFiles.stateLock).toEqual({ label: "device-write-state-lock", present: false });
      expect(existsSync(projectBRuntimePath)).toBe(false);

      const assertProjectAPreserved = (checkpoint: string): void => {
        expect.soft(internals.child, `${checkpoint}: child object`).toBe(original.child);
        expect.soft(childEvidence(childPid), `${checkpoint}: runtime-consumed child PID and liveness`).toEqual(original.childEvidence);
        expect.soft(internals.projectPath, `${checkpoint}: project path`).toBe(original.projectPath);
        expect.soft(internals.runtimePath, `${checkpoint}: runtime path`).toBe(original.runtimePath);
        expect.soft(internals.baseUrl, `${checkpoint}: base URL`).toBe(original.baseUrl);
        expect.soft(internals.token, `${checkpoint}: token`).toBe(original.token);
        expect.soft(structuredClone(internals.controlBinding), `${checkpoint}: internal control binding`).toEqual(original.controlBinding);
        expect.soft(driver.getDeviceWriteBroker(), `${checkpoint}: broker object`).toBe(original.broker);
        expect.soft(driver.getDeviceWriteBrokerStatus(), `${checkpoint}: broker state`).toEqual(original.brokerStatus);
        expect.soft(projectALease.epoch, `${checkpoint}: original lease epoch`).toBe(original.brokerStatus.epoch);
        expect.soft(projectALease.source, `${checkpoint}: original lease source`).toBe("project-a-cross-project-proof");
        expect.soft(broker.acquireNormalWriteLease(`project-a-${checkpoint}-read-only-proof`).epoch, `${checkpoint}: current lease authority`)
          .toBe(projectALease.epoch);
        expect.soft({
          ledger: pathEvidence(broker.ledgerPath, "device-write-ledger"),
          state: pathEvidence(broker.statePath, "device-write-state"),
          epochLock: pathEvidence(broker.lockPath, "device-write-epoch-lock"),
          stateLock: pathEvidence(stateLockPath, "device-write-state-lock"),
        }, `${checkpoint}: broker files`).toEqual(original.brokerFiles);
        expect.soft(pathEvidence(projectAConfigPath, "jupyter-server-config"), `${checkpoint}: exact config`).toEqual(original.config);
        expect.soft(descriptorEvidence(configDescriptor!), `${checkpoint}: open read-only config descriptor`).toEqual(original.configDescriptor);
        expect.soft(pathEvidence(projectAConsumedPath, "jupyter-config-consumption"), `${checkpoint}: child config receipt`).toEqual(original.consumed);
        expect.soft(pathEvidence(fakeRuntime.spawnLedgerPath, "fake-child-spawn-ledger"), `${checkpoint}: child spawn ledger`).toEqual(original.spawnLedger);
        expect.soft(pathEvidence(join(projectA, ".qdevbot", "project.json"), "project-a-metadata"), `${checkpoint}: Project A metadata`).toEqual(original.projectMetadata);
        expect.soft(recursiveManifest(runtimeRoot), `${checkpoint}: complete runtime tree`).toEqual(original.runtimeTree);
        expect.soft(existsSync(projectBRuntimePath), `${checkpoint}: Project B runtime`).toBe(false);
        expect.soft(existsSync(join(projectBRuntimePath, "jupyter_server_config.py")), `${checkpoint}: Project B config`).toBe(false);
      };

      const crossProjectOutcome = await driver.startProjectServer(projectB).then(
        (value) => ({ status: "fulfilled" as const, value }),
        (error: unknown) => ({ status: "rejected" as const, error: error instanceof Error ? error.message : String(error) }),
      );
      expect.soft(crossProjectOutcome).toMatchObject({
        status: "rejected",
        error: expect.stringMatching(/cross Project boundaries/i),
      });
      assertProjectAPreserved("after rejected Project B start");

      const reused = await driver.startProjectServer(projectA);
      expect(reused).toEqual({ url: original.url });
      assertProjectAPreserved("after Project A reuse");
    } finally {
      if (configDescriptor !== undefined) closeSync(configDescriptor);
      await stopFakeProjectServer(driver, internals);
    }
  });

  it("captures exact authenticated Station YAML and driver bytes for path-free kernel execution", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-execution-payload-"));
    roots.push(root);
    const snapshot = frozenSimulatorSnapshot(root);

    expect(captureFrozenStationExecutionPayload(snapshot)).toEqual({
      stationYaml: SIMULATED_STATION_PROFILE_YAML,
      stationAssetRoots: [],
      drivers: [{
        moduleName: "qdevbot_desktop_simulator",
        sourceSha256: sha256(SIMULATED_STATION_DRIVER_SOURCE),
        source: SIMULATED_STATION_DRIVER_SOURCE,
      }],
      packages: [],
    });
  });

  it("captures the complete reviewed installed-package authority for child-side runtime re-attestation", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-package-execution-payload-"));
    roots.push(root);
    const snapshot = frozenSimulatorSnapshot(root);
    const packageArtifact = {
      version: "0.56.0",
      metadataSha256: sha256("qcodes metadata"),
      recordSha256: sha256("qcodes record"),
      installedFilesSha256: sha256("qcodes installed files"),
      recordVerified: true as const,
      editable: false,
    };
    const authority = {
      schemaVersion: "qdevbot.installed-package-driver/1" as const,
      importedDriverType: "qcodes.instrument_drivers.mock_instruments.MockDAC",
      distribution: "qcodes",
      version: "0.56.0",
      moduleName: "qcodes.instrument_drivers.mock_instruments",
      className: "MockDAC",
      moduleRelativePath: "qcodes/instrument_drivers/mock_instruments/__init__.py",
      moduleSourceSha256: sha256("reviewed qcodes module"),
      moduleSourceSize: 4096,
      staticScanPolicyRevision: "qdevbot.driver-static-scan/2" as const,
      staticScanSha256: sha256("reviewed static scan"),
      staticScan: { userDriverCodeExecuted: false },
      runtimeFingerprintHash: sha256("reviewed runtime"),
      pythonExecutableRealPath: "/controlled/runtime/bin/python",
      pythonExecutableSha256: sha256("controlled python"),
      packageArtifact,
    };
    const authoritySha256 = sha256(canonicalJson(authority));
    const packageBinding = {
      artifactKind: "installed-package" as const,
      attachmentId: "11111111-1111-4111-8111-111111111111",
      driverRevisionId: sha256(`installed-package\0${authoritySha256}`),
      reviewId: "22222222-2222-4222-8222-222222222222",
      authoritySha256,
      reviewedDigest: sha256("reviewed package digest"),
      capabilities: [],
      capabilityRevisionId: sha256("package capability revision"),
      moduleName: authority.moduleName,
      className: authority.className,
      dependencies: ["qcodes==0.56.0"],
      runtimeFingerprintHash: authority.runtimeFingerprintHash,
    };
    snapshot.executionTrustStatus = "authorized";
    snapshot.driverSources = [];
    snapshot.packageDrivers = [{
      ...packageBinding,
      distribution: authority.distribution,
      version: authority.version,
      driverManifestSha256: sha256("package manifest"),
      attachmentReviewSha256: sha256("package attachment review"),
      reviewEvidenceSha256: sha256("package review evidence"),
      capabilitiesSha256: sha256("package capabilities"),
      authority,
      probeStatus: "observed",
    }] as never;
    snapshot.driverExecutionAuthorization = {
      authority: { drivers: [], packageDrivers: [packageBinding] },
    } as never;

    expect(captureFrozenStationExecutionPayload(snapshot)).toEqual({
      stationYaml: SIMULATED_STATION_PROFILE_YAML,
      stationAssetRoots: [],
      drivers: [],
      packages: [{
        authoritySha256,
        importedDriverType: authority.importedDriverType,
        distribution: authority.distribution,
        version: authority.version,
        moduleName: authority.moduleName,
        className: authority.className,
        moduleRelativePath: authority.moduleRelativePath,
        moduleSourceSha256: authority.moduleSourceSha256,
        moduleSourceSize: authority.moduleSourceSize,
        runtimeFingerprintHash: authority.runtimeFingerprintHash,
        pythonExecutableRealPath: authority.pythonExecutableRealPath,
        pythonExecutableSha256: authority.pythonExecutableSha256,
        packageArtifact,
      }],
    });

    snapshot.packageDrivers![0]!.authority.moduleSourceSha256 = sha256("tampered qcodes module");
    expect(() => captureFrozenStationExecutionPayload(snapshot)).toThrow(/not bound to the exact execution authority/);
  });

  it.skipIf(!existsSync(suitePython()))(
    "runs the generated child attestation against the exact installed QCoDeS artifact before importing its driver",
    () => {
      const root = mkdtempSync(join(tmpdir(), "qdevbot-package-child-attestation-"));
      roots.push(root);
      const environment = suiteEnvironment();
      const environmentRoot = environment.path;
      const pythonPath = suitePython();
      const runtimeService = new DesktopRuntimeEnvironmentService({ configDirectory: join(root, "config") });
      runtimeService.select(environment.kind, environmentRoot);
      const runtime = runtimeService.fingerprint([]);
      const importedDriverType = "qcodes.instrument_drivers.mock_instruments.MockDAC";
      const inspected = inspectInstalledPackageDriverWithoutImport(
        pythonPath,
        runtime.python.sitePackagesRealPaths,
        importedDriverType,
      );
      const payload = {
        authoritySha256: sha256("child package authority"),
        importedDriverType,
        distribution: inspected.distribution,
        version: inspected.version,
        moduleName: inspected.moduleName,
        className: inspected.className,
        moduleRelativePath: inspected.moduleRelativePath,
        moduleSourceSha256: inspected.sourceSha256,
        moduleSourceSize: inspected.sourceSize,
        runtimeFingerprintHash: runtime.fingerprintHash,
        pythonExecutableRealPath: runtime.python.executableRealPath,
        pythonExecutableSha256: runtime.python.executableSha256,
        packageArtifact: runtime.packageArtifacts[inspected.distribution]!,
      };
      const snapshot = frozenSimulatorSnapshot(root);
      writeKernelSpec(
        join(root, "jupyter-path"),
        "qdevbot-package-attestation",
        pythonPath,
        "control",
        runtime.python.sitePackagesRealPaths,
        snapshot,
        { stationYaml: snapshot.profilePath, stationAssetRoots: [], drivers: [], packages: [payload] },
        "a".repeat(32),
        join(root, "status.json"),
        join(root, "qcodes.db"),
        join(root, "observability.json"),
        join(root, "consent.json"),
        {},
        environmentRoot,
      );
      const startup = readFileSync(
        join(root, "jupyter-path", "kernels", "qdevbot-package-attestation", "qdevbot_startup.py"),
        "utf8",
      );
      const start = startup.indexOf("__qdb_environment_root =");
      const end = startup.indexOf("def __qdb_write_status");
      expect(start).toBeGreaterThan(0);
      expect(end).toBeGreaterThan(start);
      const attestationDefinitions = startup.slice(start, end);
      expect(attestationDefinitions).toContain(`pathlib.Path(${JSON.stringify(environmentRoot)}).resolve(strict=True)`);
      expect(attestationDefinitions).toContain("'__pycache__' in relative_candidate.parts");
      const preImportGuard = startup.indexOf("if __qdb_package['moduleName'] in sys.modules:");
      const initialAttestation = startup.indexOf("__qdb_preimport_package_paths =");
      const qcodesImport = startup.indexOf("from qcodes import Station");
      const packageImport = startup.indexOf("__qdb_module = importlib.import_module(__qdb_package['moduleName'])");
      expect(preImportGuard).toBeGreaterThan(end);
      expect(initialAttestation).toBeGreaterThan(preImportGuard);
      expect(qcodesImport).toBeGreaterThan(initialAttestation);
      expect(packageImport).toBeGreaterThan(qcodesImport);
      const runChild = (candidate: typeof payload) => execFileSync(pythonPath, [
        "-I", "-S", "-B", "-c", [
          "import base64, binascii, csv, hashlib, importlib, importlib.metadata, io, json, os, pathlib, platform, re, stat, sys, sysconfig",
          `sys.path.extend(${JSON.stringify(runtime.python.sitePackagesRealPaths)})`,
          attestationDefinitions,
          `payload = json.loads(${JSON.stringify(JSON.stringify(candidate))})`,
          "assert payload['moduleName'] not in sys.modules",
          "path = __qdb_attest_package(payload)",
          "from qcodes import Station",
          "assert __qdb_attest_package(payload) == path",
          "module = importlib.import_module(payload['moduleName'])",
          "assert pathlib.Path(module.__file__).resolve(strict=True) == path",
          "driver_class = getattr(module, payload['className'])",
          "from qcodes.instrument import Instrument",
          "assert isinstance(driver_class, type) and issubclass(driver_class, Instrument)",
          "assert __qdb_attest_package(payload) == path",
          "station = Station()",
          `station.load_config(${JSON.stringify("instruments:\n  mock_dac:\n    type: qcodes.instrument_drivers.mock_instruments.MockDAC\n    init:\n      num_channels: 1\n")})`,
          "station.load_all_instruments()",
          "assert 'mock_dac' in station.components",
          "print(json.dumps({'modulePath': str(path), 'className': driver_class.__name__, 'instrumentName': station.components['mock_dac'].name}, sort_keys=True))",
          "station.close_all_registered_instruments()",
        ].join("\n"),
      ], {
        encoding: "utf8",
        timeout: 60_000,
        maxBuffer: 2 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          HOME: root,
          PATH: `${dirname(pythonPath)}${delimiter}${process.env.PATH ?? ""}`,
          PYTHONNOUSERSITE: "1",
        },
      });

      expect(JSON.parse(runChild(payload))).toEqual({
        modulePath: expect.stringMatching(/qcodes[\\/]instrument_drivers[\\/]mock_instruments[\\/]__init__\.py$/),
        className: "MockDAC",
        instrumentName: "mock_dac",
      });
      expect(JSON.parse(runChild({ ...payload, pythonExecutableRealPath: "/retired/runtime/bin/python" })))
        .toMatchObject({ className: "MockDAC", instrumentName: "mock_dac" });
      expect(() => runChild({ ...payload, moduleSourceSha256: "f".repeat(64) }))
        .toThrow(/Installed package module changed after review/);
    },
    120_000,
  );

  it("keeps the generated virtual-state request callable from the bridge mapping class", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-virtual-state-name-"));
    roots.push(root);
    const snapshot = frozenSimulatorSnapshot(root);
    const pythonPath = process.env.QDEVBOT_TEST_PYTHON
      ?? (process.platform === "win32" ? "python" : "/usr/bin/python3");
    writeKernelSpec(
      join(root, "jupyter-path"),
      "qdevbot-virtual-state-name",
      pythonPath,
      "control",
      [],
      snapshot,
      captureFrozenStationExecutionPayload(snapshot),
      "a".repeat(32),
      join(root, "status.json"),
      join(root, "qcodes.db"),
      join(root, "observability.json"),
      join(root, "consent.json"),
      {},
      root,
    );
    const startup = readFileSync(
      join(root, "jupyter-path", "kernels", "qdevbot-virtual-state-name", "qdevbot_startup.py"),
      "utf8",
    );
    const startupPath = join(root, "jupyter-path", "kernels", "qdevbot-virtual-state-name", "qdevbot_startup.py");
    expect(spawnSync(pythonPath, ["-m", "py_compile", startupPath], { encoding: "utf8" })).toMatchObject({
      status: 0,
      stderr: "",
    });
    // InstrMCP owns the frontend attestation, the toolbar Comm target, and the
    // server_ready broadcast. The control bootstrap must not imitate them, and
    // must leave the nonce in the environment where InstrMCP reads it.
    expect(startup).toContain("os.environ.get('QDEVBOT_FRONTEND_ATTESTATION_NONCE', '')");
    expect(startup).not.toContain("os.environ.pop('QDEVBOT_FRONTEND_ATTESTATION_NONCE'");
    expect(startup).not.toContain("qdevbot_instrmcp_frontend");
    expect(startup).not.toContain("mcp:toolbar_control");
    expect(startup).not.toContain("_handle_toolbar_control");
    expect(startup).not.toContain("_toolbar_comms");
    expect(startup).not.toContain("mcp:server_status");
    expect(startup).not.toContain("server_ready");
    expect(startup).toContain("__qdb_mcp_port = int(os.environ['QDEVBOT_MCP_PORT'])");
    expect(startup).toContain("__qdb_extension._do_start_server(announce=False, host=__qdb_mcp_host, port=__qdb_mcp_port)");
    expect(startup).not.toMatch(/^ {4}__qdb_extension\._do_start_server\(announce=False\)$/m);
    expect(startup).toContain("__qdb_active_cell_bridge._wrap_snapshot_with_metadata = __qdb_wrap_snapshot_with_metadata");
    expect(startup).toContain("'qdevbot_frontend_ts_ms': wrapped.get('ts_ms'), 'ts_ms': int(received_at * 1000)");
    expect(startup).toContain("snapshot_received_at_ms = result.get('timestamp_ms')");
    expect(startup).toContain("snapshot_received_at_ms = result.get('ts_ms')");
    expect(startup).toContain("cell_content = result.get('text')");
    expect(startup).toContain("is_stale = result.get('stale')");
    expect(startup).toContain("'cell_content': cell_content");
    expect(startup).toContain("'is_stale': is_stale");
    expect(startup).toContain("'frontend_snapshot_received_at_ms': snapshot_received_at_ms");
    expect(startup).toContain("def __qdb_fsync_parent(path):\n    if os.name == 'nt':\n        return");
    const classStart = startup.indexOf("class __qdb_virtual_state_values(dict):");
    const classEnd = startup.indexOf("def __qdb_install_station_owned_virtual_bridge():");
    expect(startup).toContain("def _qdb_virtual_state_request(method, instrument, parameter, value=None):");
    expect(classStart).toBeGreaterThan(0);
    expect(classEnd).toBeGreaterThan(classStart);

    const probe = [
      "calls = []",
      "def _qdb_virtual_state_request(method, instrument, parameter, value=None):",
      "    calls.append((method, instrument, parameter, value))",
      "    return 0.125 if method == 'GET' else value",
      startup.slice(classStart, classEnd),
      "values = __qdb_virtual_state_values({'barrier_voltage_V': 0.05}, 'qdb', {'barrier_voltage_V'})",
      "assert values['barrier_voltage_V'] == 0.125",
      "values['barrier_voltage_V'] = 0.2",
      "assert calls == [('GET', 'qdb', 'barrier_voltage_V', None), ('POST', 'qdb', 'barrier_voltage_V', 0.2)]",
    ].join("\n");
    const result = spawnSync(pythonPath, ["-I", "-S", "-B", "-c", probe], {
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("retries a Windows refusal to replace the runtime files the Desktop reads while it polls", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-runtime-file-replace-"));
    roots.push(root);
    const snapshot = frozenSimulatorSnapshot(root);
    const pythonPath = suitePython();
    writeKernelSpec(
      join(root, "jupyter-path"),
      "qdevbot-runtime-file-replace",
      pythonPath,
      "control",
      [],
      snapshot,
      captureFrozenStationExecutionPayload(snapshot),
      "a".repeat(32),
      join(root, "status.json"),
      join(root, "qcodes.db"),
      join(root, "observability.json"),
      join(root, "consent.json"),
      {},
      root,
    );
    const startup = readFileSync(
      join(root, "jupyter-path", "kernels", "qdevbot-runtime-file-replace", "qdevbot_startup.py"),
      "utf8",
    );
    // The status, consent-event and observability files are all replaced
    // through the one retrying helper; none uses a single-shot os.replace.
    expect(startup).not.toMatch(/\bos\.replace\(temporary/);
    for (const target of ["__qdb_status_path", "__qdb_consent_path", "__qdb_observability_path"]) {
      expect(startup).toContain(`__qdb_replace_file(temporary, ${target})`);
    }
    const start = startup.indexOf("def __qdb_replace_file(");
    const end = startup.indexOf("\ndef ", start + 1);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const probe = [
      "import os, sys, threading, time",
      startup.slice(start, end),
      "root = sys.argv[1]",
      "target = os.path.join(root, 'held.json')",
      "open(target, 'w').write('old')",
      "def stage(text):",
      "    path = os.path.join(root, text + '.tmp')",
      "    open(path, 'w').write(text)",
      "    return path",
      "refused = None",
      "if sys.platform == 'win32':",
      // Python's own open() does not share delete, so while this handle is
      // open Windows refuses to replace the file, as it does for a reader
      // or a scanner holding it.
      "    holder = open(target, 'rb')",
      "    try:",
      "        os.replace(stage('control'), target)",
      "        refused = False",
      "    except PermissionError:",
      "        refused = True",
      "    threading.Timer(0.15, holder.close).start()",
      "__qdb_replace_file(stage('new'), target)",
      "assert open(target).read() == 'new', open(target).read()",
      "print(refused)",
    ].join("\n");
    const result = spawnSync(pythonPath, ["-I", "-S", "-B", "-c", probe, root], { encoding: "utf8", timeout: 20_000 });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(process.platform === "win32" ? "True" : "None");
  });

  it("keeps the newest observability snapshot whatever order concurrent publishers get the lock in", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-observability-order-"));
    roots.push(root);
    const snapshot = frozenSimulatorSnapshot(root);
    const pythonPath = suitePython();
    writeKernelSpec(
      join(root, "jupyter-path"),
      "qdevbot-observability-order",
      pythonPath,
      "control",
      [],
      snapshot,
      captureFrozenStationExecutionPayload(snapshot),
      "a".repeat(32),
      join(root, "status.json"),
      join(root, "qcodes.db"),
      join(root, "observability.json"),
      join(root, "consent.json"),
      {},
      root,
    );
    const startup = readFileSync(
      join(root, "jupyter-path", "kernels", "qdevbot-observability-order", "qdevbot_startup.py"),
      "utf8",
    );
    const lockLine = "__qdb_observability_lock = threading.Lock()\n";
    const start = startup.indexOf(lockLine);
    const end = startup.indexOf("\n__qdb_write_status('starting', __qdb_phase)\n", start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const publisher = startup.slice(start, end);
    const prelude = [
      "import itertools, json, os, secrets, sys, threading, time",
      "from datetime import datetime, timezone",
      "__qdb_binding = 'snapshot:nonce'",
      "__qdb_observability_path = os.path.join(sys.argv[1], 'observability.json')",
      "writes = []",
      "def __qdb_validate_observability(payload):",
      "    return payload['measurements'], []",
    ];
    const run = (lines: string[]) => {
      const result = spawnSync(pythonPath, ["-I", "-S", "-B", "-c", [...prelude, ...lines].join("\n"), root], { encoding: "utf8", timeout: 20_000 });
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      return JSON.parse(result.stdout.trim()) as { published: string; writes: string[]; superseded?: string[] };
    };

    // The older snapshot's replace is held back, as a Windows sharing
    // refusal makes it retry, while a newer snapshot is published.
    expect(run([
      "def __qdb_replace_file(source, target):",
      "    snapshot = json.load(open(source))['measurements'][0]['measurementId']",
      "    if snapshot == 'older':",
      "        time.sleep(0.5)",
      "    writes.append(snapshot)",
      "    os.replace(source, target)",
      publisher,
      "older = threading.Thread(target=qdevbot_publish_observability, args=({'measurements': [{'measurementId': 'older'}], 'outputs': []},))",
      "older.start()",
      "time.sleep(0.15)",
      "qdevbot_publish_observability({'measurements': [{'measurementId': 'newer'}], 'outputs': []})",
      "older.join()",
      "print(json.dumps({'published': json.load(open(__qdb_observability_path))['measurements'][0]['measurementId'], 'writes': writes}))",
    ])).toEqual({ published: "newer", writes: ["older", "newer"] });

    // Three publishers call in order 1, 2, 3 while the lock is busy, and the
    // lock then hands out its turns in the reverse order, 3, 2, 1 (a Python
    // lock promises no order). The newest call wins; the older two skip.
    expect(run([
      "class ReversedLock:",
      "    def __init__(self):",
      "        self.condition, self.arrivals, self.turns, self.held = threading.Condition(), [], None, False",
      "    def __enter__(self):",
      "        me = threading.get_ident()",
      "        with self.condition:",
      "            self.arrivals.append(me)",
      "            if len(self.arrivals) == 3:",
      "                self.turns = list(reversed(self.arrivals))",
      "                self.condition.notify_all()",
      "            while self.turns is None or self.held or self.turns[0] != me:",
      "                self.condition.wait()",
      "            self.turns.pop(0)",
      "            self.held = True",
      "    def __exit__(self, *exc):",
      "        with self.condition:",
      "            self.held = False",
      "            self.condition.notify_all()",
      "def __qdb_replace_file(source, target):",
      "    writes.append(json.load(open(source))['measurements'][0]['measurementId'])",
      "    os.replace(source, target)",
      publisher.replace("threading.Lock()", "ReversedLock()"),
      "results = {}",
      "def publish(name):",
      "    results[name] = qdevbot_publish_observability({'measurements': [{'measurementId': name}], 'outputs': []})",
      "threads = []",
      "for name in ('first', 'second', 'third'):",
      "    thread = threading.Thread(target=publish, args=(name,))",
      "    thread.start()",
      "    threads.append(thread)",
      "    time.sleep(0.1)",
      "for thread in threads:",
      "    thread.join(10)",
      "print(json.dumps({'published': json.load(open(__qdb_observability_path))['measurements'][0]['measurementId'], 'writes': writes, 'superseded': sorted(name for name, result in results.items() if result.get('superseded'))}))",
    ])).toEqual({ published: "third", writes: ["third"], superseded: ["first", "second"] });
  });

  it("declines and audits a consent request the researcher never answers, no later than the named bound", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-consent-bound-"));
    roots.push(root);
    const snapshot = frozenSimulatorSnapshot(root);
    const pythonPath = suitePython();
    writeKernelSpec(
      join(root, "jupyter-path"),
      "qdevbot-consent-bound",
      pythonPath,
      "control",
      [],
      snapshot,
      captureFrozenStationExecutionPayload(snapshot),
      "a".repeat(32),
      join(root, "status.json"),
      join(root, "qcodes.db"),
      join(root, "observability.json"),
      join(root, "consent.json"),
      {},
      root,
    );
    const startup = readFileSync(
      join(root, "jupyter-path", "kernels", "qdevbot-consent-bound", "qdevbot_startup.py"),
      "utf8",
    );
    expect(CONSENT_DECISION_TIMEOUT_S).toBe(300);
    expect(startup).toContain(`__QDB_CONSENT_DECISION_TIMEOUT_S = ${CONSENT_DECISION_TIMEOUT_S}\n`);
    const start = startup.indexOf("    __qdb_consent_module = importlib.import_module(");
    const end = startup.indexOf("    __qdb_consent_class.request_consent = __qdb_request_consent\n", start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const wrapper = startup
      .slice(start, end + "    __qdb_consent_class.request_consent = __qdb_request_consent\n".length)
      .split("\n")
      .map((line) => line.startsWith("    ") ? line.slice(4) : line)
      .join("\n");
    // The real InstrMCP ConsentManager, loaded on its own so the probe does
    // not start an MCP server, with a stand-in kernel Comm whose frontend
    // never answers: the hidden-dialog and closed-page case.
    const probe = [
      "import asyncio, hashlib, importlib, importlib.util, json, logging, pathlib, secrets, sys, time, types",
      "logging.disable(logging.CRITICAL)",
      "from datetime import datetime, timezone",
      "name = 'instrmcp.servers.jupyter_qcodes.security.consent'",
      "origin = pathlib.Path(importlib.util.find_spec('instrmcp').origin).parent / 'servers' / 'jupyter_qcodes' / 'security' / 'consent.py'",
      "spec = importlib.util.spec_from_file_location(name, origin)",
      "module = importlib.util.module_from_spec(spec)",
      "spec.loader.exec_module(module)",
      "sys.modules[name] = module",
      "comms = []",
      "class Comm:",
      "    def __init__(self, target_name):",
      "        self.target_name, self.sent, self.closed = target_name, [], False",
      "        comms.append(self)",
      "    def on_msg(self, callback):",
      "        self.callback = callback",
      "    def send(self, message):",
      "        self.sent.append(message['type'])",
      "    def close(self):",
      "        self.closed = True",
      "ipykernel = types.ModuleType('ipykernel')",
      "ipykernel.comm = types.ModuleType('ipykernel.comm')",
      "ipykernel.comm.Comm = Comm",
      "sys.modules['ipykernel'] = ipykernel",
      "sys.modules['ipykernel.comm'] = ipykernel.comm",
      "events = []",
      "def __qdb_write_consent_event(event):",
      "    events.append(event)",
      `exec(${JSON.stringify(wrapper)})`,
    ].join("\n");
    expect(startup).toContain("__QDB_CONSENT_DECISION_SERVER_MARGIN_S = 1\n");
    // The generated constants are module globals the wrapper reads at call
    // time; the probe shortens them so the 300 s bound (InstrMCP's own
    // timeout 1 s inside it) is exercised as 0.6 s (0.2 s inside it).
    const run = (scenario: string) => spawnSync(pythonPath, ["-I", "-B", "-c", [
      "__QDB_CONSENT_DECISION_TIMEOUT_S = 0.6",
      "__QDB_CONSENT_DECISION_SERVER_MARGIN_S = 0.2",
      probe,
      scenario,
    ].join("\n")], { encoding: "utf8", timeout: 60_000 });

    // InstrMCP's own timeout fires first, at 0.4 s, and closes its consent Comm.
    const unanswered = run([
      "manager = module.ConsentManager(ipython=object(), timeout_seconds=None)",
      "began = time.monotonic()",
      "result = asyncio.run(manager.request_consent('execute_code', 'notebook_execute_code', 'MCP Server', {'source_code': 'dac.ch1(1)'}))",
      "print(json.dumps({'result': result, 'elapsed': time.monotonic() - began, 'events': events, 'sent': comms[0].sent, 'closed': comms[0].closed}))",
    ].join("\n"));
    expect(unanswered.stderr).toBe("");
    expect(unanswered.status).toBe(0);
    const first = JSON.parse(unanswered.stdout.trim().split("\n").at(-1)!) as {
      result: { approved: boolean; always_allow: boolean; reason: string };
      elapsed: number;
      events: Array<Record<string, unknown>>;
      sent: string[];
      closed: boolean;
    };
    expect(first.result).toEqual({
      approved: false,
      always_allow: false,
      reason: "Consent was not answered within 0.6 s; the JupyterLab consent dialog may be hidden behind another dialog, or the control notebook page was closed. The action did not run.",
    });
    expect(first.elapsed).toBeGreaterThanOrEqual(0.35);
    expect(first.elapsed).toBeLessThan(0.55);
    expect(first.sent).toEqual(["consent_request"]);
    expect(first.closed).toBe(true);
    expect(first.events.map((event) => [event.phase, event.decision])).toEqual([["pending", undefined], ["resolved", "expired"]]);
    expect(first.events[1]!.approvalId).toBe(first.events[0]!.approvalId);
    expect(first.events[1]!.actionId).toBe(first.events[0]!.actionId);

    // A consent wait that ignores both InstrMCP's timeout and cancellation,
    // and answers "approved" only at 1.2 s, is still declined at the 0.6 s
    // bound. Its late answer changes nothing: no second audit decision.
    const ignoresCancellation = run([
      "cancellations = []",
      "class Stubborn(module.ConsentManager):",
      "    async def _send_consent_request(self, *args):",
      "        answer_at = began + 1.2",
      "        while time.monotonic() < answer_at:",
      "            try:",
      "                await asyncio.sleep(answer_at - time.monotonic())",
      "            except asyncio.CancelledError:",
      "                cancellations.append(round(time.monotonic() - began, 2))",
      "        return {'approved': True, 'always_allow': False, 'reason': 'answered late'}",
      "manager = Stubborn(ipython=object(), timeout_seconds=None)",
      "async def main():",
      "    result = await manager.request_consent('apply_patch', 'notebook_apply_patch', 'MCP Server', {})",
      "    elapsed = time.monotonic() - began",
      "    await asyncio.sleep(1.0)",
      "    return result, elapsed",
      "began = time.monotonic()",
      "result, elapsed = asyncio.run(main())",
      "print(json.dumps({'result': result, 'elapsed': elapsed, 'events': events, 'cancellations': cancellations}))",
    ].join("\n"));
    expect(ignoresCancellation.stderr).toBe("");
    expect(ignoresCancellation.status).toBe(0);
    const second = JSON.parse(ignoresCancellation.stdout.trim().split("\n").at(-1)!) as {
      result: { approved: boolean; reason: string };
      elapsed: number;
      events: Array<Record<string, unknown>>;
      cancellations: number[];
    };
    expect(second.result.approved).toBe(false);
    expect(second.result.reason).toMatch(/^Consent was not answered within 0\.6 s;/);
    expect(second.elapsed).toBeGreaterThanOrEqual(0.55);
    expect(second.elapsed).toBeLessThan(0.8);
    expect(second.cancellations).toHaveLength(1);
    expect(second.events.map((event) => [event.phase, event.decision])).toEqual([["pending", undefined], ["resolved", "expired"]]);

    // An answered request is untouched by the bound.
    const answered = run([
      "class Answered(module.ConsentManager):",
      "    async def _send_consent_request(self, *args):",
      "        return {'approved': True, 'always_allow': False, 'reason': 'User approved'}",
      "manager = Answered(ipython=object(), timeout_seconds=None)",
      "result = asyncio.run(manager.request_consent('execute_code', 'notebook_execute_code', 'MCP Server', {}))",
      "print(json.dumps({'result': result, 'events': events, 'timeout': manager.timeout_seconds}))",
    ].join("\n"));
    expect(answered.stderr).toBe("");
    expect(answered.status).toBe(0);
    const third = JSON.parse(answered.stdout.trim().split("\n").at(-1)!) as {
      result: { approved: boolean };
      events: Array<Record<string, unknown>>;
      timeout: number;
    };
    expect(third.result.approved).toBe(true);
    // InstrMCP's own consent timeout is set inside the bound.
    expect(third.timeout).toBeCloseTo(0.4, 6);
    expect(third.events.map((event) => [event.phase, event.decision])).toEqual([["pending", undefined], ["resolved", "allowed"]]);
  });

  it("runs no hardware action for a consent request that expired, nor for a click on its dialog afterwards", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-consent-side-effect-"));
    roots.push(root);
    const snapshot = frozenSimulatorSnapshot(root);
    const pythonPath = suitePython();
    writeKernelSpec(
      join(root, "jupyter-path"),
      "qdevbot-consent-side-effect",
      pythonPath,
      "control",
      [],
      snapshot,
      captureFrozenStationExecutionPayload(snapshot),
      "a".repeat(32),
      join(root, "status.json"),
      join(root, "qcodes.db"),
      join(root, "observability.json"),
      join(root, "consent.json"),
      {},
      root,
    );
    const startup = readFileSync(
      join(root, "jupyter-path", "kernels", "qdevbot-consent-side-effect", "qdevbot_startup.py"),
      "utf8",
    );
    const start = startup.indexOf("    __qdb_consent_module = importlib.import_module(");
    const endMarker = "    __qdb_consent_class.request_consent = __qdb_request_consent\n";
    const end = startup.indexOf(endMarker, start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const wrapper = startup
      .slice(start, end + endMarker.length)
      .split("\n")
      .map((line) => line.startsWith("    ") ? line.slice(4) : line)
      .join("\n");
    // InstrMCP's real notebook_execute_code tool and real ConsentManager,
    // with the generated consent wrapper installed. The tool's kernel
    // backend is a counter, so every hardware action that would have run is
    // counted. The kernel Comm is a stand-in whose frontend answers only
    // when the test clicks.
    const probe = [
      "import asyncio, hashlib, importlib, json, logging, secrets, sys, time, types",
      "logging.disable(logging.CRITICAL)",
      "from datetime import datetime, timezone",
      "from instrmcp.servers.jupyter_qcodes.core.notebook_unsafe_tools import UnsafeToolRegistrar",
      "from instrmcp.servers.jupyter_qcodes.security import consent as consent_module",
      "__QDB_CONSENT_DECISION_TIMEOUT_S = 0.6",
      "__QDB_CONSENT_DECISION_SERVER_MARGIN_S = 0.2",
      "comms = []",
      "class Comm:",
      "    def __init__(self, target_name):",
      "        self.sent, self.closed, self.callback = [], False, None",
      "        comms.append(self)",
      "    def on_msg(self, callback):",
      "        self.callback = callback",
      "    def send(self, message):",
      "        self.sent.append(message['type'])",
      "    def close(self):",
      "        self.closed = True",
      "    def click(self, approved, always_allow):",
      "        self.callback({'content': {'data': {'type': 'consent_response', 'approved': approved, 'always_allow': always_allow, 'reason': 'clicked'}}})",
      "ipykernel = types.ModuleType('ipykernel')",
      "ipykernel.comm = types.ModuleType('ipykernel.comm')",
      "ipykernel.comm.Comm = Comm",
      "sys.modules['ipykernel'] = ipykernel",
      "sys.modules['ipykernel.comm'] = ipykernel.comm",
      "events = []",
      "def __qdb_write_consent_event(event):",
      "    events.append(event)",
      `exec(${JSON.stringify(wrapper)})`,
      "class Mcp:",
      "    def __init__(self):",
      "        self.tools = {}",
      "    def tool(self, name=None, **kwargs):",
      "        def register(function):",
      "            self.tools[name] = function",
      "            return function",
      "        return register",
      "class Kernel:",
      "    def __init__(self):",
      "        self.executed = []",
      "    async def execute_code(self, code, timeout=30.0):",
      "        self.executed.append(code)",
      "        return {'success': True, 'status': 'completed'}",
      "mcp, kernel = Mcp(), Kernel()",
      "manager = consent_module.ConsentManager(ipython=object(), timeout_seconds=None)",
      "UnsafeToolRegistrar(mcp, kernel, manager).register_all()",
      "execute_code = mcp.tools['notebook_execute_code']",
      "def decisions(since):",
      "    return [event.get('decision', event['phase']) for event in events[since:]]",
      "async def main():",
      "    out = {}",
      "    # Nobody answers: declined at the bound.",
      "    mark = len(events)",
      "    reply = await execute_code(code='dac.ch1(1)')",
      "    out['unanswered'] = {'reply': json.loads(reply[0].text), 'executed': len(kernel.executed), 'decisions': decisions(mark), 'commClosed': comms[-1].closed}",
      "    # The researcher then clicks Always Allow on that expired dialog.",
      "    comms[-1].click(True, True)",
      "    await asyncio.sleep(0.2)",
      "    out['lateClick'] = {'executed': len(kernel.executed), 'alwaysAllowCached': manager.check_always_allow('MCP Server', 'execute_code'), 'decisions': decisions(mark)}",
      "    # The late click granted nothing: the next request waits for its own decision.",
      "    mark = len(events)",
      "    reply = await execute_code(code='dac.ch1(2)')",
      "    out['nextRequest'] = {'reply': json.loads(reply[0].text), 'executed': len(kernel.executed), 'decisions': decisions(mark)}",
      "    # Answered in time with Allow: runs exactly once.",
      "    mark = len(events)",
      "    call = asyncio.ensure_future(execute_code(code='dac.ch1(3)'))",
      "    while len(comms) < 3 or not comms[-1].sent:",
      "        await asyncio.sleep(0.01)",
      "    comms[-1].click(True, False)",
      "    reply = await call",
      "    out['answered'] = {'reply': json.loads(reply[0].text), 'executed': len(kernel.executed), 'decisions': decisions(mark)}",
      "    # A consent wait that ignores both its timeout and cancellation and",
      "    # answers Allow after the bound: declined at the bound, nothing runs.",
      "    async def stubborn(*args):",
      "        answer_at = time.monotonic() + 1.0",
      "        while time.monotonic() < answer_at:",
      "            try:",
      "                await asyncio.sleep(answer_at - time.monotonic())",
      "            except asyncio.CancelledError:",
      "                pass",
      "        return {'approved': True, 'always_allow': False, 'reason': 'answered late'}",
      "    manager._send_consent_request = stubborn",
      "    mark = len(events)",
      "    reply = await execute_code(code='dac.ch1(4)')",
      "    await asyncio.sleep(0.8)",
      "    out['stubbornLateAnswer'] = {'reply': json.loads(reply[0].text), 'executed': len(kernel.executed), 'decisions': decisions(mark)}",
      "    out['executedCode'] = kernel.executed",
      "    return out",
      "print(json.dumps(asyncio.run(main())))",
    ].join("\n");
    const result = spawnSync(pythonPath, ["-I", "-B", "-c", probe], {
      encoding: "utf8",
      timeout: 120_000,
      env: { ...process.env, MEASUREIT_HOME: join(root, "measureit") },
    });
    expect(result.status, result.stderr).toBe(0);
    const out = JSON.parse(result.stdout.trim().split("\n").at(-1)!) as Record<string, {
      reply: { success: boolean; error?: string };
      executed: number;
      decisions: string[];
      commClosed?: boolean;
      alwaysAllowCached?: boolean;
    }> & { executedCode: string[] };
    const declined = "Execution declined: Consent was not answered within 0.6 s; the JupyterLab consent dialog may be hidden behind another dialog, or the control notebook page was closed. The action did not run.";
    expect(out.unanswered).toEqual({
      reply: { success: false, error: declined },
      executed: 0,
      decisions: ["pending", "expired"],
      commClosed: true,
    });
    expect(out.lateClick).toEqual({ executed: 0, alwaysAllowCached: false, decisions: ["pending", "expired"] });
    expect(out.nextRequest).toEqual({ reply: { success: false, error: declined }, executed: 0, decisions: ["pending", "expired"] });
    expect(out.answered).toMatchObject({ reply: { success: true }, executed: 1, decisions: ["pending", "allowed"] });
    expect(out.stubbornLateAnswer).toEqual({ reply: { success: false, error: declined }, executed: 1, decisions: ["pending", "expired"] });
    expect(out.executedCode).toEqual(["dac.ch1(3)"]);
  });

  it("binds the requested loopback MCP endpoint with both current and legacy InstrMCP start signatures", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-instrmcp-start-signature-"));
    roots.push(root);
    const snapshot = frozenSimulatorSnapshot(root);
    // A control kernel spec binds the real interpreter it names (C-x.1), and
    // the probe below needs only the standard library: use the suite Python.
    const pythonPath = suitePython();
    writeKernelSpec(
      join(root, "jupyter-path"),
      "qdevbot-instrmcp-start-signature",
      pythonPath,
      "control",
      [],
      snapshot,
      captureFrozenStationExecutionPayload(snapshot),
      "a".repeat(32),
      join(root, "status.json"),
      join(root, "qcodes.db"),
      join(root, "observability.json"),
      join(root, "consent.json"),
      {},
      root,
    );
    const startup = readFileSync(
      join(root, "jupyter-path", "kernels", "qdevbot-instrmcp-start-signature", "qdevbot_startup.py"),
      "utf8",
    );
    const start = startup.indexOf("    __qdb_mcp_host = '127.0.0.1'");
    const end = startup.indexOf("    __qdb_config = __qdb_extension._get_current_config()", start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const startServerBlock = startup
      .slice(start, end)
      .split("\n")
      .map((line) => line.startsWith("    ") ? line.slice(4) : line)
      .join("\n");
    const probe = [
      "import inspect, json, os",
      `block = ${JSON.stringify(startServerBlock)}`,
      "os.environ['QDEVBOT_MCP_PORT'] = '53127'",
      "class Modern:",
      "    def __init__(self): self.bound = None",
      "    def _do_start_server(self, announce=False, host=None, port=None): self.bound = (host, port)",
      "modern = Modern()",
      "__qdb_extension = modern",
      "exec(block)",
      "assert modern.bound == ('127.0.0.1', 53127)",
      "class Legacy:",
      "    def __init__(self):",
      "        self.bound = None",
      "        owner = self",
      "        class Server:",
      "            def __init__(self, ipython=None, host='127.0.0.1', port=8123): owner.bound = (host, port)",
      "        self.JupyterMCPServer = Server",
      "    def _do_start_server(self, announce=False): self.JupyterMCPServer(None)",
      "legacy = Legacy()",
      "original = legacy.JupyterMCPServer",
      "__qdb_extension = legacy",
      "exec(block)",
      "assert legacy.bound == ('127.0.0.1', 53127)",
      "assert legacy.JupyterMCPServer is original",
      "print(json.dumps({'modern': modern.bound, 'legacy': legacy.bound}))",
    ].join("\n");
    const result = spawnSync(pythonPath, ["-I", "-S", "-B", "-c", probe], {
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      modern: ["127.0.0.1", 53127],
      legacy: ["127.0.0.1", 53127],
    });
  });

  it("fails closed when executable Station bytes change after snapshot validation", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-execution-drift-"));
    roots.push(root);
    const snapshot = frozenSimulatorSnapshot(root);

    writeFileSync(snapshot.profilePath, `${SIMULATED_STATION_PROFILE_YAML}# replaced\n`);
    expect(() => captureFrozenStationExecutionPayload(snapshot)).toThrow(/no longer matches the frozen Station authority/);

    writeFileSync(snapshot.profilePath, SIMULATED_STATION_PROFILE_YAML);
    writeFileSync(snapshot.driverSources[0].path, `${SIMULATED_STATION_DRIVER_SOURCE}\n# replaced\n`);
    expect(() => captureFrozenStationExecutionPayload(snapshot)).toThrow(/no longer matches the frozen Station authority/);
  });

  it("refuses symlinked executable inputs even when their bytes match", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-execution-symlink-"));
    roots.push(root);
    const snapshot = frozenSimulatorSnapshot(root);
    const target = join(root, "driver-target.py");
    writeFileSync(target, SIMULATED_STATION_DRIVER_SOURCE);
    rmSync(snapshot.driverSources[0].path);
    if (!plantSymlinkOrAssertRefused(target, snapshot.driverSources[0].path)) return;

    expect(() => captureFrozenStationExecutionPayload(snapshot)).toThrow();
  });

  it("accepts only finite QCoDeS validator bounds and classifies fresh readbacks", () => {
    expect(normalizeQcodesParameterBounds({ vals: { type: "Numbers", min_value: -1, max_value: 1 } })).toEqual({ min: -1, max: 1 });
    expect(normalizeQcodesParameterBounds({ vals: { type: "Anything" } })).toBeNull();
    expect(normalizeQcodesParameterBounds({ vals: { min_value: Number.NaN, max_value: "1" } })).toBeNull();
    expect(classifyReadingsAgainstBounds({ dac1: 0.5 }, { "dac1.min": -1, "dac1.max": 1 })).toEqual({ status: "healthy" });
    expect(classifyReadingsAgainstBounds({ dac1: 1.5 }, { "dac1.min": -1, "dac1.max": 1 })).toEqual({
      status: "degraded",
      error: "Live value outside declared bounds: dac1=1.5 (expected -1…1).",
    });
  });

  it("keeps ordinary health readbacks separate from explicitly consented identity queries", () => {
    expect(declaredStationHealthQueries({
      schemaVersion: "qdevbot.station-control/1",
      health: {
        readbacks: [{ instrument: "source", parameter: "voltage" }],
        identityQueries: [{ instrument: "wrapper", parameter: "status" }],
      },
      safetyProvider: simulatedStationControlDescriptor().safetyProvider,
    })).toEqual([
      { instrument: "source", parameter: "voltage", fresh: true },
    ]);
  });

  it("performs only ordinary readbacks when the health gate has no consent receipt", async () => {
    const { driver, mcp, readbackBatches, scope } = identityConsentRuntime();

    const health = await driver.checkStation(scope);

    expect(readbackBatches).toEqual([[
      { instrument: "source", parameter: "voltage", fresh: true },
    ]]);
    expectExactMcpHistory(mcp, ordinaryHealthCalls());
    expect(health.failures).toEqual([]);
  });

  it("treats every present malformed receipt as invalid and performs zero identity I/O", async () => {
    for (const malformed of [null, false, true, "true", 1, {}, []]) {
      const { driver, mcp, scope } = identityConsentRuntime();

      const health = await driver.checkStation(scope, malformed as never);

      expectExactMcpHistory(mcp, ordinaryHealthCalls());
      expect(health.failures.join(" ")).toMatch(/identity.*receipt.*invalid|invalid.*identity.*receipt/i);
    }
  });

  it("accepts an unmodified cloned receipt and runs the exact identity set once after ready prerequisites", async () => {
    const { descriptor, driver, mcp, readbackBatches, scope, snapshot } = identityConsentRuntime();

    const receipt = driver.issueIdentityQueryConsentReceipt(scope);
    const health = await driver.checkStation(scope, structuredClone(receipt));

    expect(receipt).toMatchObject({
      authority: {
        ...scope,
        stationId: snapshot.stationId,
        profileHash: snapshot.profileHash,
        controlDescriptorHash: snapshot.controlDescriptorHash,
        stationRevisionId: snapshot.stationRevisionId,
        stationRevisionManifestSha256: snapshot.stationRevisionManifestSha256,
        identityQueries: descriptor.health.identityQueries,
      },
      recordMac: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(readbackBatches).toEqual([
      [{ instrument: "source", parameter: "voltage", fresh: true }],
      [
        { instrument: "wrapper", parameter: "identity", fresh: true },
        { instrument: "wrapper", parameter: "firmware", fresh: true },
      ],
    ]);
    expectExactMcpHistory(mcp, consentedHealthCalls());
    expect(health.failures).toEqual([]);
    expect(health.instruments.find((instrument) => instrument.id === "wrapper")?.readings)
      .toMatchObject({ identity: "ACME,WRAPPER,1", firmware: "FW-7" });
  });

  it("repeats a recovery-equivalent health gate with the same cloned receipt without identity duplication inside either gate", async () => {
    const { driver, mcp, scope } = identityConsentRuntime();
    const receipt = driver.issueIdentityQueryConsentReceipt(scope);

    const first = await driver.checkStation(scope, receipt);
    const second = await driver.checkStation(scope, structuredClone(receipt));

    expect(first.failures).toEqual([]);
    expect(second.failures).toEqual([]);
    expectExactMcpHistory(mcp, [...consentedHealthCalls(), ...consentedHealthCalls()]);
  });

  it("authenticates every receipt binding and fails closed without an identity query after tampering", async () => {
    const { driver, mcp, scope } = identityConsentRuntime();
    const receipt = driver.issueIdentityQueryConsentReceipt(scope);
    const mutations: Array<(tampered: DesktopIdentityQueryConsentReceipt) => void> = [
      (tampered) => { tampered.authority.projectId = "project-forged"; },
      (tampered) => { tampered.authority.experimentId = "experiment-forged"; },
      (tampered) => { tampered.authority.sessionId = "session-forged"; },
      (tampered) => { tampered.authority.stationId = "station-forged"; },
      (tampered) => { tampered.authority.stationSnapshotId = "snapshot-forged"; },
      (tampered) => { tampered.authority.profileHash = "a".repeat(64); },
      (tampered) => { tampered.authority.controlDescriptorHash = "b".repeat(64); },
      (tampered) => { tampered.authority.stationRevisionId = "c".repeat(64); },
      (tampered) => { tampered.authority.stationRevisionManifestSha256 = "d".repeat(64); },
      (tampered) => { tampered.authority.identityQueries = [{ instrument: "forged", parameter: "identity" }]; },
      (tampered) => { tampered.recordMac = `${tampered.recordMac[0] === "0" ? "1" : "0"}${tampered.recordMac.slice(1)}`; },
    ];

    for (const mutate of mutations) {
      mcp.callUnfiltered.mockClear();
      const tampered = structuredClone(receipt);
      mutate(tampered);

      const health = await driver.checkStation(scope, tampered);

      expectExactMcpHistory(mcp, ordinaryHealthCalls());
      expect(health.failures.join(" ")).toMatch(/identity.*receipt.*invalid|invalid.*identity.*receipt/i);
    }
  });

  it("rejects a receipt issued by a different runtime instance", async () => {
    const first = identityConsentRuntime();
    const second = identityConsentRuntime();
    const receipt = first.driver.issueIdentityQueryConsentReceipt(first.scope);

    const health = await second.driver.checkStation(second.scope, structuredClone(receipt));

    expectExactMcpHistory(second.mcp, ordinaryHealthCalls());
    expect(health.failures.join(" ")).toMatch(/identity.*receipt.*invalid|invalid.*identity.*receipt/i);
  });

  it("rejects same-runtime receipt replay outside the persisted active Project, Experiment, Session, or snapshot before I/O", async () => {
    const runtime = identityConsentRuntime();
    const receipt = runtime.driver.issueIdentityQueryConsentReceipt(runtime.scope);
    const scopeReplays: DesktopIdentityQueryConsentScope[] = [
      { ...runtime.scope, projectId: "project-other" },
      { ...runtime.scope, experimentId: "experiment-other" },
      { ...runtime.scope, sessionId: "session-other" },
    ];

    for (const replayScope of scopeReplays) {
      runtime.mcp.callUnfiltered.mockClear();
      runtime.readbackBatches.splice(0);
      const health = await runtime.driver.checkStation(replayScope, structuredClone(receipt));
      expect.soft(runtime.readbackBatches).toEqual([]);
      expect.soft(runtime.mcp.callUnfiltered).not.toHaveBeenCalled();
      expect.soft(health.failures.join(" ")).toMatch(identityScopeRejectionPattern);
    }

    const secondSnapshot = cloneSnapshot(runtime.snapshot, "qdsnap_identity_consent_2");
    runtime.rebindControlSnapshot(secondSnapshot.snapshotId);
    runtime.mcp.callUnfiltered.mockClear();
    runtime.readbackBatches.splice(0);
    const snapshotReplay = await runtime.driver.checkStation({
      ...runtime.scope,
      stationSnapshotId: secondSnapshot.snapshotId,
    }, structuredClone(receipt));
    expect.soft(runtime.readbackBatches).toEqual([]);
    expect.soft(runtime.mcp.callUnfiltered).not.toHaveBeenCalled();
    expect.soft(snapshotReplay.failures.join(" ")).toMatch(identityScopeRejectionPattern);

    const otherStationSnapshot = cloneSnapshot(runtime.snapshot, "qdsnap_identity_consent_other_station");
    otherStationSnapshot.stationId = "qdst_identity_consent_other";
    persistSnapshot(otherStationSnapshot);
    runtime.rebindControlSnapshot(otherStationSnapshot.snapshotId);
    runtime.mcp.callUnfiltered.mockClear();
    runtime.readbackBatches.splice(0);
    const stationReplay = await runtime.driver.checkStation({
      ...runtime.scope,
      stationSnapshotId: otherStationSnapshot.snapshotId,
    }, structuredClone(receipt));
    expect.soft(runtime.readbackBatches).toEqual([]);
    expect.soft(runtime.mcp.callUnfiltered).not.toHaveBeenCalled();
    expect.soft(stationReplay.failures.join(" ")).toMatch(identityScopeRejectionPattern);
  });

  it("fails closed before I/O when authoritative Project metadata is missing or corrupt", async () => {
    const metadataMutations: Array<(metadataPath: string) => void> = [
      (metadataPath) => { rmSync(metadataPath); },
      (metadataPath) => { writeFileSync(metadataPath, "{not-valid-json"); },
    ];

    for (const mutateMetadata of metadataMutations) {
      const runtime = identityConsentRuntime();
      const validReceipt = runtime.driver.issueIdentityQueryConsentReceipt(runtime.scope);
      mutateMetadata(join(runtime.projectPath, ".qdevbot", "project.json"));
      runtime.mcp.callUnfiltered.mockClear();
      runtime.readbackBatches.splice(0);
      let issueError: unknown;
      let wronglyIssuedReceipt: DesktopIdentityQueryConsentReceipt | undefined;
      try {
        wronglyIssuedReceipt = runtime.driver.issueIdentityQueryConsentReceipt(runtime.scope);
      } catch (error) {
        issueError = error;
      }

      const health = await runtime.driver.checkStation(
        runtime.scope,
        wronglyIssuedReceipt ?? structuredClone(validReceipt),
      );

      expect.soft(issueError instanceof Error ? issueError.message : "").toMatch(projectMetadataRejectionPattern);
      expect.soft(wronglyIssuedReceipt).toBeUndefined();
      expect.soft(runtime.readbackBatches).toEqual([]);
      expect.soft(runtime.mcp.callUnfiltered).not.toHaveBeenCalled();
      expect.soft(health.failures.join(" ")).toMatch(projectMetadataRejectionPattern);
    }
  });

  it("rejects an analysis Session identity scope without making the unique active control Session ambiguous", async () => {
    const runtime = identityConsentRuntime();
    const originalControlReceipt = runtime.driver.issueIdentityQueryConsentReceipt(runtime.scope);
    const analysisSession = runtime.store.createSession({
      experimentId: runtime.experiment.experimentId,
      kernelMode: "analysis",
      model: "gpt-5.6-terra",
    });
    const analysisScope: DesktopIdentityQueryConsentScope = {
      ...runtime.scope,
      sessionId: analysisSession.sessionId,
    };
    runtime.mcp.callUnfiltered.mockClear();
    runtime.readbackBatches.splice(0);
    let analysisIssueError: unknown;
    let analysisReceipt: DesktopIdentityQueryConsentReceipt | undefined;
    try {
      analysisReceipt = runtime.driver.issueIdentityQueryConsentReceipt(analysisScope);
    } catch (error) {
      analysisIssueError = error;
    }

    const analysisHealth = await runtime.driver.checkStation(
      analysisScope,
      analysisReceipt ?? structuredClone(originalControlReceipt),
    );

    expect.soft(analysisIssueError instanceof Error ? analysisIssueError.message : "")
      .toMatch(analysisScopeRejectionPattern);
    expect.soft(analysisReceipt).toBeUndefined();
    expect.soft(runtime.readbackBatches).toEqual([]);
    expect.soft(runtime.mcp.callUnfiltered).not.toHaveBeenCalled();
    expect.soft(analysisHealth.failures.join(" ")).toMatch(analysisScopeRejectionPattern);

    let renewedControlIssueError: unknown;
    let renewedControlReceipt: DesktopIdentityQueryConsentReceipt | undefined;
    try {
      renewedControlReceipt = runtime.driver.issueIdentityQueryConsentReceipt(runtime.scope);
    } catch (error) {
      renewedControlIssueError = error;
    }
    runtime.mcp.callUnfiltered.mockClear();
    runtime.readbackBatches.splice(0);
    const controlHealth = await runtime.driver.checkStation(runtime.scope, structuredClone(renewedControlReceipt));
    expect.soft(renewedControlIssueError).toBeUndefined();
    expect.soft(renewedControlReceipt?.authority).toMatchObject(runtime.scope);
    expect.soft(structuredMcpCallHistory(runtime.mcp)).toEqual(consentedHealthCalls());
    expect.soft(runtime.readbackBatches).toEqual([
      [{ instrument: "source", parameter: "voltage", fresh: true }],
      [
        { instrument: "wrapper", parameter: "identity", fresh: true },
        { instrument: "wrapper", parameter: "firmware", fresh: true },
      ],
    ]);
    expect.soft(controlHealth.failures).toEqual([]);
  });

  it("refuses identity consent for complete non-active persisted scopes and ambiguous competing control Sessions", async () => {
    const runtime = identityConsentRuntime();
    const activeReceipt = runtime.driver.issueIdentityQueryConsentReceipt(runtime.scope);
    const unrelatedProjectStore = DesktopProjectStore.create(
      join(dirname(runtime.projectPath), "unrelated-project"),
      "Unrelated identity authority",
    );
    const unrelatedExperiment = unrelatedProjectStore.createExperiment({
      name: "Unrelated control",
      stationSnapshotId: runtime.snapshot.snapshotId,
    });
    const unrelatedSession = unrelatedProjectStore.createSession({
      experimentId: unrelatedExperiment.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
    });
    const inactiveExperiment = runtime.store.createExperiment({
      name: "Inactive experiment",
      stationSnapshotId: runtime.snapshot.snapshotId,
    });
    const inactiveExperimentSession = runtime.store.createSession({
      experimentId: inactiveExperiment.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
    });
    runtime.store.updateSession(inactiveExperimentSession.sessionId, { status: "stopped" });
    const inactiveSiblingSession = runtime.store.createSession({
      experimentId: runtime.experiment.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
    });
    runtime.store.updateSession(inactiveSiblingSession.sessionId, { status: "stopped" });
    const nonActiveScopes: DesktopIdentityQueryConsentScope[] = [
      {
        projectId: unrelatedProjectStore.getProject().projectId,
        experimentId: unrelatedExperiment.experimentId,
        sessionId: unrelatedSession.sessionId,
        stationSnapshotId: runtime.snapshot.snapshotId,
      },
      {
        ...runtime.scope,
        experimentId: inactiveExperiment.experimentId,
        sessionId: inactiveExperimentSession.sessionId,
      },
      { ...runtime.scope, sessionId: inactiveSiblingSession.sessionId },
    ];

    for (const nonActiveScope of nonActiveScopes) {
      runtime.mcp.callUnfiltered.mockClear();
      runtime.readbackBatches.splice(0);
      let issueError: unknown;
      let wronglyIssuedReceipt: DesktopIdentityQueryConsentReceipt | undefined;
      try {
        wronglyIssuedReceipt = runtime.driver.issueIdentityQueryConsentReceipt(nonActiveScope);
      } catch (error) {
        issueError = error;
      }

      const health = await runtime.driver.checkStation(
        nonActiveScope,
        wronglyIssuedReceipt ?? structuredClone(activeReceipt),
      );

      expect.soft(issueError instanceof Error ? issueError.message : "").toMatch(identityScopeRejectionPattern);
      expect.soft(wronglyIssuedReceipt).toBeUndefined();
      expect.soft(runtime.readbackBatches).toEqual([]);
      expect.soft(runtime.mcp.callUnfiltered).not.toHaveBeenCalled();
      expect.soft(health.failures.join(" ")).toMatch(identityScopeRejectionPattern);
    }

    const competingSession = runtime.store.createSession({
      experimentId: runtime.experiment.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
    });
    const ambiguousScopes: DesktopIdentityQueryConsentScope[] = [
      runtime.scope,
      { ...runtime.scope, sessionId: competingSession.sessionId },
    ];
    for (const ambiguousScope of ambiguousScopes) {
      runtime.mcp.callUnfiltered.mockClear();
      runtime.readbackBatches.splice(0);
      let issueError: unknown;
      let wronglyIssuedReceipt: DesktopIdentityQueryConsentReceipt | undefined;
      try {
        wronglyIssuedReceipt = runtime.driver.issueIdentityQueryConsentReceipt(ambiguousScope);
      } catch (error) {
        issueError = error;
      }

      const health = await runtime.driver.checkStation(
        ambiguousScope,
        wronglyIssuedReceipt ?? structuredClone(activeReceipt),
      );

      expect.soft(issueError instanceof Error ? issueError.message : "").toMatch(identityScopeRejectionPattern);
      expect.soft(wronglyIssuedReceipt).toBeUndefined();
      expect.soft(runtime.readbackBatches).toEqual([]);
      expect.soft(runtime.mcp.callUnfiltered).not.toHaveBeenCalled();
      expect.soft(health.failures.join(" ")).toMatch(identityScopeRejectionPattern);
    }
  });

  it("expires terminal Session consent authority while permitting a newly persisted control Session to receive renewed consent", async () => {
    for (const terminalStatus of ["stopped", "failed"] as const) {
      const runtime = identityConsentRuntime();
      const originalReceipt = runtime.driver.issueIdentityQueryConsentReceipt(runtime.scope);
      runtime.store.updateSession(runtime.session.sessionId, { status: terminalStatus });
      runtime.mcp.callUnfiltered.mockClear();
      runtime.readbackBatches.splice(0);
      let terminalIssueError: unknown;
      let terminalReceipt: DesktopIdentityQueryConsentReceipt | undefined;
      try {
        terminalReceipt = runtime.driver.issueIdentityQueryConsentReceipt(runtime.scope);
      } catch (error) {
        terminalIssueError = error;
      }

      const terminalHealth = await runtime.driver.checkStation(
        runtime.scope,
        terminalReceipt ?? structuredClone(originalReceipt),
      );

      expect.soft(terminalIssueError instanceof Error ? terminalIssueError.message : "").toMatch(identityScopeRejectionPattern);
      expect.soft(terminalReceipt).toBeUndefined();
      expect.soft(runtime.readbackBatches).toEqual([]);
      expect.soft(runtime.mcp.callUnfiltered).not.toHaveBeenCalled();
      expect.soft(terminalHealth.failures.join(" ")).toMatch(identityScopeRejectionPattern);

      const resumedSession = runtime.store.createSession({
        experimentId: runtime.experiment.experimentId,
        kernelMode: "control",
        model: "gpt-5.6-terra",
      });
      const resumedScope: DesktopIdentityQueryConsentScope = {
        ...runtime.scope,
        sessionId: resumedSession.sessionId,
      };
      runtime.rebindControlScope(resumedScope);
      let resumedIssueError: unknown;
      let resumedReceipt: DesktopIdentityQueryConsentReceipt | undefined;
      try {
        resumedReceipt = runtime.driver.issueIdentityQueryConsentReceipt(resumedScope);
      } catch (error) {
        resumedIssueError = error;
      }
      expect.soft(resumedIssueError).toBeUndefined();
      expect.soft(resumedReceipt?.authority).toMatchObject(resumedScope);

      runtime.mcp.callUnfiltered.mockClear();
      runtime.readbackBatches.splice(0);
      const resumedHealth = await runtime.driver.checkStation(resumedScope, structuredClone(resumedReceipt));
      expect.soft(structuredMcpCallHistory(runtime.mcp)).toEqual(consentedHealthCalls());
      expect.soft(runtime.readbackBatches).toEqual([
        [{ instrument: "source", parameter: "voltage", fresh: true }],
        [
          { instrument: "wrapper", parameter: "identity", fresh: true },
          { instrument: "wrapper", parameter: "firmware", fresh: true },
        ],
      ]);
      expect.soft(resumedHealth.failures).toEqual([]);

      runtime.mcp.callUnfiltered.mockClear();
      runtime.readbackBatches.splice(0);
      const replayHealth = await runtime.driver.checkStation(resumedScope, structuredClone(originalReceipt));
      expect.soft(structuredMcpCallHistory(runtime.mcp)).toEqual(ordinaryHealthCalls());
      expect.soft(runtime.readbackBatches).toEqual([[
        { instrument: "source", parameter: "voltage", fresh: true },
      ]]);
      expect.soft(replayHealth.failures.join(" ")).toMatch(/identity.*receipt.*invalid|invalid.*identity.*receipt/i);
    }
  });

  it("does not transfer consent authority to a unique replacement Session until the control runtime explicitly rebinds", async () => {
    const runtime = identityConsentRuntime();
    const originalReceipt = runtime.driver.issueIdentityQueryConsentReceipt(runtime.scope);
    runtime.store.updateSession(runtime.session.sessionId, {
      status: "stopped",
      endedAt: new Date().toISOString(),
    });
    const replacementSession = runtime.store.createSession({
      experimentId: runtime.experiment.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
    });
    const replacementScope: DesktopIdentityQueryConsentScope = {
      ...runtime.scope,
      sessionId: replacementSession.sessionId,
    };
    runtime.mcp.callUnfiltered.mockClear();
    runtime.readbackBatches.splice(0);

    let prematureReceipt: DesktopIdentityQueryConsentReceipt | undefined;
    let prematureIssueError: unknown;
    try {
      prematureReceipt = runtime.driver.issueIdentityQueryConsentReceipt(replacementScope);
    } catch (error) {
      prematureIssueError = error;
    }
    const prematureHealth = await runtime.driver.checkStation(
      replacementScope,
      prematureReceipt ?? structuredClone(originalReceipt),
    );

    expect.soft(prematureIssueError instanceof Error ? prematureIssueError.message : "")
      .toMatch(controlBindingRejectionPattern);
    expect.soft(prematureReceipt).toBeUndefined();
    expect.soft(runtime.mcp.callUnfiltered).not.toHaveBeenCalled();
    expect.soft(runtime.readbackBatches).toEqual([]);
    expect.soft(prematureHealth.failures.join(" ")).toMatch(controlBindingRejectionPattern);

    runtime.rebindControlScope(replacementScope);
    const renewedReceipt = runtime.driver.issueIdentityQueryConsentReceipt(replacementScope);
    runtime.mcp.callUnfiltered.mockClear();
    runtime.readbackBatches.splice(0);
    const reboundHealth = await runtime.driver.checkStation(
      replacementScope,
      structuredClone(renewedReceipt),
    );

    expect(renewedReceipt.authority).toMatchObject(replacementScope);
    expectExactMcpHistory(runtime.mcp, consentedHealthCalls());
    expect(runtime.readbackBatches).toEqual([
      [{ instrument: "source", parameter: "voltage", fresh: true }],
      [
        { instrument: "wrapper", parameter: "identity", fresh: true },
        { instrument: "wrapper", parameter: "firmware", fresh: true },
      ],
    ]);
    expect(reboundHealth.failures).toEqual([]);
  });

  it("rejects unique persisted control metadata when the bound Project, Experiment, or Session differs", async () => {
    const bindingDrifts: Array<(scope: DesktopIdentityQueryConsentScope) => DesktopIdentityQueryConsentScope> = [
      (scope) => ({ ...scope, projectId: "qdprj_bound_elsewhere" }),
      (scope) => ({ ...scope, experimentId: "qdexp_bound_elsewhere" }),
      (scope) => ({ ...scope, sessionId: "qdsess_bound_elsewhere" }),
    ];

    for (const driftBinding of bindingDrifts) {
      const runtime = identityConsentRuntime();
      runtime.rebindControlScope(driftBinding(runtime.scope));
      runtime.mcp.callUnfiltered.mockClear();
      runtime.readbackBatches.splice(0);
      let issueError: unknown;
      let receipt: DesktopIdentityQueryConsentReceipt | undefined;
      try {
        receipt = runtime.driver.issueIdentityQueryConsentReceipt(runtime.scope);
      } catch (error) {
        issueError = error;
      }
      const health = await runtime.driver.checkStation(runtime.scope, receipt);

      expect.soft(issueError instanceof Error ? issueError.message : "")
        .toMatch(controlBindingRejectionPattern);
      expect.soft(receipt).toBeUndefined();
      expect.soft(runtime.mcp.callUnfiltered).not.toHaveBeenCalled();
      expect.soft(runtime.readbackBatches).toEqual([]);
      expect.soft(health.failures.join(" ")).toMatch(controlBindingRejectionPattern);
    }
  });

  it("rejects an internally valid snapshot-A scope and receipt after the active control binding switches to snapshot B", async () => {
    const runtime = identityConsentRuntime();
    const receiptA = runtime.driver.issueIdentityQueryConsentReceipt(runtime.scope);
    const snapshotB = cloneSnapshot(runtime.snapshot, "qdsnap_identity_consent_active_b");
    const descriptorB = structuredClone(runtime.descriptor);
    descriptorB.health.identityQueries = [{ instrument: "wrapper_b", parameter: "serial" }];
    const descriptorBText = JSON.stringify(descriptorB);
    writeFileSync(snapshotB.controlDescriptorPath, descriptorBText);
    snapshotB.controlDescriptorHash = sha256(descriptorBText);
    persistSnapshot(snapshotB);
    runtime.rebindControlSnapshot(snapshotB.snapshotId);
    runtime.mcp.callUnfiltered.mockClear();
    runtime.readbackBatches.splice(0);

    const health = await runtime.driver.checkStation(runtime.scope, structuredClone(receiptA));

    expect(receiptA.authority).toMatchObject(runtime.scope);
    expect.soft(runtime.readbackBatches).toEqual([]);
    expect.soft(runtime.mcp.callUnfiltered).not.toHaveBeenCalled();
    expect.soft(health.failures.length).toBeGreaterThan(0);
  });

  it("rejects a non-regular descriptor before issuing identity-query consent while replacement is armed", async () => {
    const issueRuntime = identityConsentRuntime();
    const issueReplacement = structuredClone(issueRuntime.descriptor);
    issueReplacement.safetyProvider.finalizationSummary += " replaced after validation";
    const issueExchange = await exchangeDescriptorAfterValidatedRead(issueRuntime.snapshot, issueReplacement, "replace");
    if (!issueExchange.supported) {
      expect(process.platform).toBe("win32");
      return;
    }
    let issueError: unknown;
    try {
      issueRuntime.driver.issueIdentityQueryConsentReceipt(issueRuntime.scope);
    } catch (error) {
      issueError = error;
    } finally {
      await issueExchange.finish(issueError instanceof Error);
    }

    expect.soft(issueError).toBeInstanceOf(Error);
    expect.soft(issueRuntime.readbackBatches).toEqual([]);
    expect.soft(issueRuntime.mcp.callUnfiltered).not.toHaveBeenCalled();
  });

  it("rejects a non-regular descriptor before Station I/O while symlink exchange is armed", async () => {
    const checkRuntime = identityConsentRuntime();
    const validReceipt = checkRuntime.driver.issueIdentityQueryConsentReceipt(checkRuntime.scope);
    const checkReplacement = structuredClone(checkRuntime.descriptor);
    checkReplacement.safetyProvider.finalizationSummary += " symlinked after validation";
    const checkExchange = await exchangeDescriptorAfterValidatedRead(checkRuntime.snapshot, checkReplacement, "symlink");
    if (!checkExchange.supported) {
      expect(process.platform).toBe("win32");
      return;
    }
    let checkError: unknown;
    let health: Awaited<ReturnType<LocalDesktopRuntimeDriver["checkStation"]>> | undefined;
    try {
      health = await checkRuntime.driver.checkStation(checkRuntime.scope, structuredClone(validReceipt));
    } catch (error) {
      checkError = error;
    } finally {
      const rejectedBeforeIo = checkError instanceof Error
        || Boolean(health?.failures.length && checkRuntime.mcp.callUnfiltered.mock.calls.length === 0);
      await checkExchange.finish(rejectedBeforeIo);
    }

    expect.soft(checkRuntime.readbackBatches).toEqual([]);
    expect.soft(checkRuntime.mcp.callUnfiltered).not.toHaveBeenCalled();
    expect.soft(checkError instanceof Error ? checkError.message : health?.failures.join(" ") ?? "").not.toBe("");
  });

  it("rejects post-issuance Station authority drift, including revision presence and query-set changes", async () => {
    const driftCases: Array<(runtime: ReturnType<typeof identityConsentRuntime>) => void> = [
      ({ snapshot }) => {
        const profile = `${readFileSync(snapshot.profilePath, "utf8")}# drift\n`;
        writeFileSync(snapshot.profilePath, profile);
        snapshot.profileHash = sha256(profile);
      },
      ({ descriptor, snapshot }) => {
        const changed = structuredClone(descriptor);
        changed.safetyProvider.finalizationSummary = `${changed.safetyProvider.finalizationSummary} changed`;
        const text = JSON.stringify(changed);
        writeFileSync(snapshot.controlDescriptorPath, text);
        snapshot.controlDescriptorHash = sha256(text);
      },
      ({ snapshot }) => { snapshot.stationRevisionId = sha256("station-revision-8"); },
      ({ snapshot }) => { snapshot.stationRevisionId = undefined; },
      ({ snapshot }) => { snapshot.stationRevisionManifestSha256 = sha256("station-revision-manifest-8"); },
      ({ snapshot }) => { snapshot.stationRevisionManifestSha256 = undefined; },
      ({ descriptor, snapshot }) => {
        const changed = structuredClone(descriptor);
        changed.health.identityQueries.push({ instrument: "wrapper", parameter: "serial" });
        const text = JSON.stringify(changed);
        writeFileSync(snapshot.controlDescriptorPath, text);
        snapshot.controlDescriptorHash = sha256(text);
      },
      ({ descriptor, snapshot }) => {
        const changed = structuredClone(descriptor);
        changed.health.identityQueries.pop();
        const text = JSON.stringify(changed);
        writeFileSync(snapshot.controlDescriptorPath, text);
        snapshot.controlDescriptorHash = sha256(text);
      },
      ({ descriptor, snapshot }) => {
        const changed = structuredClone(descriptor);
        changed.health.identityQueries[1] = { instrument: "wrapper", parameter: "serial" };
        const text = JSON.stringify(changed);
        writeFileSync(snapshot.controlDescriptorPath, text);
        snapshot.controlDescriptorHash = sha256(text);
      },
    ];

    for (const drift of driftCases) {
      const runtime = identityConsentRuntime();
      const receipt = runtime.driver.issueIdentityQueryConsentReceipt(runtime.scope);
      drift(runtime);
      persistSnapshot(runtime.snapshot);
      runtime.mcp.callUnfiltered.mockClear();

      const health = await runtime.driver.checkStation(runtime.scope, structuredClone(receipt));

      expectExactMcpHistory(runtime.mcp, ordinaryHealthCalls());
      expect(health.failures.join(" ")).toMatch(/identity.*receipt.*invalid|invalid.*identity.*receipt/i);
    }

    const absentRevision = identityConsentRuntime();
    absentRevision.snapshot.stationRevisionId = undefined;
    absentRevision.snapshot.stationRevisionManifestSha256 = undefined;
    persistSnapshot(absentRevision.snapshot);
    const receipt = absentRevision.driver.issueIdentityQueryConsentReceipt(absentRevision.scope);
    absentRevision.snapshot.stationRevisionId = sha256("station-revision-added");
    absentRevision.snapshot.stationRevisionManifestSha256 = sha256("station-revision-manifest-added");
    persistSnapshot(absentRevision.snapshot);
    absentRevision.mcp.callUnfiltered.mockClear();
    const health = await absentRevision.driver.checkStation(absentRevision.scope, structuredClone(receipt));
    expectExactMcpHistory(absentRevision.mcp, ordinaryHealthCalls());
    expect(health.failures.join(" ")).toMatch(/identity.*receipt.*invalid|invalid.*identity.*receipt/i);
  });

  it("revalidates active and pinned authority after awaited ordinary readiness I/O and before identity I/O", async () => {
    type RaceCase = {
      name: string;
      phase: "pre-identity";
      drift: (runtime: ReturnType<typeof identityConsentRuntime>) => void;
    } | {
      name: string;
      phase: "identity-retry";
    };
    const driftCases: RaceCase[] = [
      {
        name: "active Session becomes terminal",
        phase: "pre-identity",
        drift: (runtime) => {
          runtime.store.updateSession(runtime.session.sessionId, {
            status: "stopped",
            endedAt: new Date().toISOString(),
          });
        },
      },
      {
        name: "descriptor bytes, hash, and identity set change",
        phase: "pre-identity",
        drift: (runtime) => {
          const descriptor = structuredClone(runtime.descriptor);
          descriptor.health.identityQueries = [{ instrument: "wrapper", parameter: "identity" }];
          const descriptorText = JSON.stringify(descriptor);
          writeFileSync(runtime.snapshot.controlDescriptorPath, descriptorText);
          runtime.snapshot.controlDescriptorHash = sha256(descriptorText);
          persistSnapshot(runtime.snapshot);
        },
      },
      {
        name: "identity retry cannot cross into a replacement MCP and control binding",
        phase: "identity-retry",
      },
    ];

    const identityBatches = (
      batches: ReturnType<typeof identityConsentRuntime>["readbackBatches"],
    ) => batches.filter((batch) => batch.some((query) => (
      query.instrument === "wrapper"
      && (query.parameter === "identity" || query.parameter === "firmware")
    )));

    for (const race of driftCases) {
      const runtime = identityConsentRuntime();
      const receipt = runtime.driver.issueIdentityQueryConsentReceipt(runtime.scope);
      let health: Awaited<ReturnType<LocalDesktopRuntimeDriver["checkStation"]>>;
      let forbiddenIdentityBatches: ReturnType<typeof identityBatches>;

      if (race.phase === "pre-identity") {
        const gate = pauseAfterOrdinaryHealthReadback(runtime);
        const pendingHealth = runtime.driver.checkStation(runtime.scope, structuredClone(receipt));
        await gate.reached;
        try {
          race.drift(runtime);
        } finally {
          gate.release();
        }
        health = await pendingHealth;
        forbiddenIdentityBatches = identityBatches(runtime.readbackBatches);
      } else {
        const replacement = identityConsentRuntime();
        const originalCall = runtime.mcp.callUnfiltered.getMockImplementation();
        if (!originalCall) throw new Error("Identity-consent MCP test double has no implementation.");
        let markFirstIdentity!: () => void;
        const firstIdentityReached = new Promise<void>((resolve) => { markFirstIdentity = resolve; });
        let identityAttempts = 0;
        runtime.mcp.callUnfiltered.mockImplementation(async (toolName, input) => {
          if (toolName === "qcodes_get_parameter_values") {
            const queries = JSON.parse(String(input.queries)) as Array<{
              instrument: string;
              parameter: string;
              fresh: true;
            }>;
            if (identityBatches([queries]).length > 0 && identityAttempts++ === 0) {
              runtime.readbackBatches.push(structuredClone(queries));
              markFirstIdentity();
              return queries.map((query) => ({
                query,
                instrument: query.instrument,
                parameter: query.parameter,
                source: "cache",
                stale: true,
                rate_limited: true,
              }));
            }
          }
          return originalCall(toolName, input);
        });

        vi.useFakeTimers();
        try {
          const pendingHealth = runtime.driver.checkStation(runtime.scope, structuredClone(receipt));
          await firstIdentityReached;
          await vi.advanceTimersByTimeAsync(0);
          const runtimeInternals = runtime.driver as unknown as {
            mcp: typeof runtime.mcp;
            controlBinding: unknown;
          };
          const replacementInternals = replacement.driver as unknown as {
            controlBinding: unknown;
          };
          runtimeInternals.mcp = replacement.mcp;
          runtimeInternals.controlBinding = replacementInternals.controlBinding;
          await vi.advanceTimersByTimeAsync(100);
          health = await pendingHealth;
        } finally {
          vi.useRealTimers();
        }
        expect.soft(identityBatches(runtime.readbackBatches), race.name).toHaveLength(1);
        forbiddenIdentityBatches = identityBatches(replacement.readbackBatches);
      }

      const ordinaryBatches = runtime.readbackBatches.filter((batch) => (
        batch.length === 1
        && batch[0]?.instrument === "source"
        && batch[0].parameter === "voltage"
      ));
      expect.soft(ordinaryBatches, race.name).toEqual([[
        { instrument: "source", parameter: "voltage", fresh: true },
      ]]);
      expect.soft(forbiddenIdentityBatches, race.name).toEqual([]);
      expect.soft(health.failures.length, race.name).toBeGreaterThan(0);
    }
  });

  it("performs zero identity I/O when runtime prerequisites fail even with an otherwise valid receipt", async () => {
    const { driver, mcp, scope } = identityConsentRuntime({ prerequisitesReady: false });
    const receipt = driver.issueIdentityQueryConsentReceipt(scope);

    const health = await driver.checkStation(scope, structuredClone(receipt));

    expectExactMcpHistory(mcp, ordinaryHealthCalls());
    expect(health.failures.join(" ")).toMatch(/server.*not running|prerequisite|readiness/i);
  });

  it("keeps repeated live observability polling on ordinary readbacks only", async () => {
    const { driver, mcp, readbackBatches, scope, snapshot } = identityConsentRuntime();
    const receipt = driver.issueIdentityQueryConsentReceipt(scope);
    await driver.checkStation(scope, receipt);
    readbackBatches.splice(0);
    mcp.callUnfiltered.mockClear();

    await driver.readLiveObservability(snapshot.snapshotId);
    await driver.readLiveObservability(snapshot.snapshotId);

    expect(readbackBatches).toEqual([
      [{ instrument: "source", parameter: "voltage", fresh: true }],
      [{ instrument: "source", parameter: "voltage", fresh: true }],
    ]);
    expectExactMcpHistory(mcp, [
      readbackCall([{ instrument: "source", parameter: "voltage", fresh: true }]),
      ["measureit_get_status", { detailed: true }],
      readbackCall([{ instrument: "source", parameter: "voltage", fresh: true }]),
      ["measureit_get_status", { detailed: true }],
    ]);
  });
});

describe("LocalDesktopRuntimeDriver Stop wiring", () => {
  it("unwraps real InstrMCP TextContent, kills ramping/running/pending/paused MeasureIt work, then verifies resource cleanup", async () => {
    vi.useFakeTimers();
    try {
      const statuses = [
        {
          active: true,
          sweeps: {
            ramping_sweep: {
              variable_name: "ramping_sweep", type: "Sweep1D", module: "measureit.sweep.sweep1d",
              state: "ramping", progress: 0.01, time_elapsed: 0.1, time_remaining: 9.9,
            },
            running_sweep: {
              variable_name: "running_sweep", type: "Sweep1D", module: "measureit.sweep.sweep1d",
              state: "running", progress: 0.4, time_elapsed: 4, time_remaining: 6,
            },
            pending_queue: {
              variable_name: "pending_queue", type: "SweepQueue", module: "measureit.tools.sweep_queue",
              state: "pending", queue_length: 2, current_sweep_state: null,
            },
            paused_queue: {
              variable_name: "paused_queue", type: "SweepQueue", module: "measureit.tools.sweep_queue",
              state: "paused", queue_length: 1, current_sweep_state: "paused", progress: 0.5,
              time_elapsed: 5, time_remaining: 5,
            },
          },
        },
        {
          active: false,
          sweeps: {},
        },
      ];
      let markKillRequested!: () => void;
      const killRequested = new Promise<void>((resolve) => { markKillRequested = resolve; });
      const callUnfiltered = vi.fn(async (toolName: string, input: Record<string, unknown>) => {
        expect(input).toEqual(toolName === "measureit_kill_sweep"
          ? { all: true, detailed: true }
          : { detailed: true });
        if (toolName === "measureit_get_status") {
          return instrMcpTextContent(statuses.shift() ?? { active: false, sweeps: {} });
        }
        if (toolName === "measureit_kill_sweep") {
          markKillRequested();
          return instrMcpTextContent({
            success: true,
            killed_count: 4,
            total_sweeps: 4,
            results: Object.fromEntries([
              ["ramping_sweep", "ramping"],
              ["running_sweep", "running"],
              ["pending_queue", "pending"],
              ["paused_queue", "paused"],
            ].map(([name, previous_state]) => [name, {
              success: true,
              sweep_name: name,
              sweep_type: name.endsWith("queue") ? "SweepQueue" : "Sweep1D",
              previous_state,
              new_state: "idle",
              message: `Sweep '${name}' killed successfully. Resources released.`,
            }])),
            errors: null,
            message: "Killed 4/4 sweeps",
          });
        }
        throw new Error(`Unexpected MCP tool ${toolName}`);
      });
      const driver = driverWithInstrMcpClient(callUnfiltered);

      const pending = driver.requestGracefulStop("experiment-1");
      await killRequested;
      await vi.advanceTimersByTimeAsync(500);
      const result = await pending;

      expect(result.taskStatus).toBe("stopped");
      expect(callUnfiltered.mock.calls).toEqual([
        ["measureit_get_status", { detailed: true }],
        ["measureit_kill_sweep", { all: true, detailed: true }],
        ["measureit_get_status", { detailed: true }],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not issue MeasureIt kill only when the exact upstream status has no sweep objects", async () => {
    const callUnfiltered = vi.fn(async (toolName: string, input: Record<string, unknown>) => {
      expect(toolName).toBe("measureit_get_status");
      expect(input).toEqual({ detailed: true });
      return instrMcpTextContent({ active: false, sweeps: {} });
    });
    const driver = driverWithInstrMcpClient(callUnfiltered);

    const result = await driver.requestGracefulStop("experiment-quiet");

    expect(result.taskStatus).toBe("stopped");
    expect(callUnfiltered.mock.calls).toEqual([["measureit_get_status", { detailed: true }]]);
    expect(callUnfiltered).not.toHaveBeenCalledWith("measureit_kill_sweep", expect.anything());
  });

  it.each([
    { state: "done", error_message: undefined },
    { state: "error", error_message: "instrument communication failed" },
  ])("kills an upstream $state sweep even when active=false so Qt/QCoDeS resources are released", async ({ state, error_message }) => {
    const before = {
      active: false,
      sweeps: {
        sweep: {
          variable_name: "sweep",
          type: "Sweep1D",
          module: "measureit.sweep.sweep1d",
          state,
          progress: 1,
          time_elapsed: 4,
          time_remaining: 0,
          ...(error_message ? { error_message } : {}),
        },
      },
    };
    const after = { active: false, sweeps: {} };
    const callUnfiltered = vi.fn(async (toolName: string) => {
      const callNumber = callUnfiltered.mock.calls.filter(([name]) => name === toolName).length;
      if (toolName === "measureit_get_status") {
        return instrMcpTextContent(callNumber === 1 ? before : after);
      }
      if (toolName === "measureit_kill_sweep") {
        return instrMcpTextContent({
          success: true,
          killed_count: 1,
          total_sweeps: 1,
          results: {
            sweep: {
              success: true,
              sweep_name: "sweep",
              sweep_type: "Sweep1D",
              previous_state: state,
              new_state: state,
              message: `Sweep 'sweep' killed to release resources (was in state: ${state}).`,
            },
          },
          errors: null,
          message: "Killed 1/1 sweeps",
        });
      }
      throw new Error(`Unexpected MCP tool ${toolName}`);
    });
    const driver = driverWithInstrMcpClient(callUnfiltered);

    await expect(driver.requestGracefulStop(`experiment-terminal-${state}`))
      .resolves.toEqual({ taskStatus: "stopped" });
    expect(callUnfiltered.mock.calls).toEqual([
      ["measureit_get_status", { detailed: true }],
      ["measureit_kill_sweep", { all: true, detailed: true }],
      ["measureit_get_status", { detailed: true }],
    ]);
  });

  it("accepts a terminal sweep record retained after a successful kill when no MeasureIt work remains active", async () => {
    const terminalStatus = {
      active: false,
      sweeps: {
        s: {
          variable_name: "s",
          type: "SimulSweep",
          module: "measureit.sweep.sweep_simultaneous",
          state: "done",
          progress: 1,
          time_elapsed: 4,
          time_remaining: 0,
        },
      },
    };
    const callUnfiltered = vi.fn(async (toolName: string) => {
      if (toolName === "measureit_get_status") return instrMcpTextContent(terminalStatus);
      if (toolName === "measureit_kill_sweep") return instrMcpTextContent({
        success: true,
        killed_count: 1,
        total_sweeps: 1,
        results: {
          s: {
            success: true,
            sweep_name: "s",
            sweep_type: "SimulSweep",
            previous_state: "done",
            new_state: "done",
            message: "Sweep 's' resources released; terminal history retained.",
          },
        },
        errors: null,
        message: "Killed 1/1 sweeps",
      });
      throw new Error(`Unexpected MCP tool ${toolName}`);
    });
    const driver = driverWithInstrMcpClient(callUnfiltered);

    await expect(driver.requestGracefulStop("experiment-terminal-history"))
      .resolves.toEqual({ taskStatus: "stopped" });
    expect(callUnfiltered.mock.calls).toEqual([
      ["measureit_get_status", { detailed: true }],
      ["measureit_kill_sweep", { all: true, detailed: true }],
      ["measureit_get_status", { detailed: true }],
    ]);
  });

  it.each([
    { condition: "missing active", status: { sweeps: {} } },
    { condition: "null active", status: { active: null, sweeps: {} } },
    { condition: "string active", status: { active: "false", sweeps: {} } },
    { condition: "missing sweeps", status: { active: false } },
    { condition: "null sweeps", status: { active: false, sweeps: null } },
    { condition: "array sweeps", status: { active: false, sweeps: [] } },
    { condition: "string sweeps", status: { active: false, sweeps: "none" } },
    { condition: "active false with a running sweep", status: { active: false, sweeps: { s: { state: "running" } } } },
    { condition: "active true with no sweep", status: { active: true, sweeps: {} } },
    { condition: "non-object sweep entry", status: { active: true, sweeps: { s: "running" } } },
    { condition: "missing sweep state", status: { active: true, sweeps: { s: { progress: 0.2 } } } },
  ])("fails closed on the real InstrMCP MeasureIt status shape when $condition", async ({ status }) => {
    let statusCalls = 0;
    const callUnfiltered = vi.fn(async (toolName: string, input: Record<string, unknown>) => {
      if (toolName === "measureit_get_status") {
        expect(input).toEqual({ detailed: true });
        statusCalls += 1;
        return instrMcpTextContent(statusCalls === 1 ? status : { active: false, sweeps: {} });
      }
      if (toolName === "measureit_kill_sweep") {
        expect(input).toEqual({ all: true, detailed: true });
        return instrMcpTextContent({
          success: true,
          killed_count: 1,
          total_sweeps: 1,
          results: {},
          errors: null,
          message: "Killed 1/1 sweeps",
        });
      }
      throw new Error(`Unexpected MCP tool ${toolName}`);
    });
    const driver = driverWithInstrMcpClient(callUnfiltered);

    await expect(driver.requestGracefulStop("experiment-malformed-status"))
      .rejects.toThrow(/MeasureIt status.*(?:malformed|ambiguous|sweeps|active)/i);
    expect(callUnfiltered).toHaveBeenCalledOnce();
    expect(callUnfiltered).not.toHaveBeenCalledWith("measureit_kill_sweep", expect.anything());
  });

  it.each([
    { condition: "status error result", failTool: "measureit_get_status", throws: false, message: "status unavailable" },
    { condition: "status transport rejection", failTool: "measureit_get_status", throws: true, message: "status transport unavailable" },
    { condition: "kill error result", failTool: "measureit_kill_sweep", throws: false, message: "kill refused" },
    { condition: "kill transport rejection", failTool: "measureit_kill_sweep", throws: true, message: "kill transport unavailable" },
  ])("rejects an explicit MeasureIt $condition", async ({ failTool, throws, message }) => {
    const callUnfiltered = vi.fn(async (toolName: string) => {
      if (toolName === failTool) {
        if (throws) throw new Error(message);
        return instrMcpTextContent({ error: message });
      }
      if (toolName === "measureit_get_status") return instrMcpTextContent({
        active: true,
        sweeps: {
          active: {
            variable_name: "active", type: "Sweep1D", module: "measureit.sweep.sweep1d",
            state: "running", progress: 0.5, time_elapsed: 1, time_remaining: 1,
          },
        },
      });
      if (toolName === "measureit_kill_sweep") return instrMcpTextContent({
        success: true, killed_count: 1, total_sweeps: 1, results: {}, errors: null, message: "Killed 1/1 sweeps",
      });
      throw new Error(`Unexpected MCP tool ${toolName}`);
    });
    const driver = driverWithInstrMcpClient(callUnfiltered);

    await expect(driver.requestGracefulStop("experiment-error")).rejects.toThrow(new RegExp(message, "i"));
    expect(callUnfiltered).toHaveBeenCalledWith("measureit_get_status", { detailed: true });
    if (failTool === "measureit_kill_sweep") {
      expect(callUnfiltered).toHaveBeenCalledWith("measureit_kill_sweep", { all: true, detailed: true });
    } else {
      expect(callUnfiltered).not.toHaveBeenCalledWith("measureit_kill_sweep", expect.anything());
    }
  });

  it("rejects the real kill-all failure envelope even if a later status would look terminal", async () => {
    vi.useFakeTimers();
    try {
      let markKillRequested!: () => void;
      const killRequested = new Promise<void>((resolve) => { markKillRequested = resolve; });
      const callUnfiltered = vi.fn(async (toolName: string) => {
        const callNumber = callUnfiltered.mock.calls.filter(([name]) => name === toolName).length;
        if (toolName === "measureit_get_status") {
          return instrMcpTextContent(callNumber === 1
            ? {
                active: true,
                sweeps: {
                  stuck: {
                    variable_name: "stuck", type: "Sweep1D", module: "measureit.sweep.sweep1d",
                    state: "running", progress: 0.5, time_elapsed: 1, time_remaining: 1,
                  },
                },
              }
            : { active: false, sweeps: {} });
        }
        if (toolName === "measureit_kill_sweep") {
          markKillRequested();
          return instrMcpTextContent({
            success: false,
            killed_count: 0,
            total_sweeps: 1,
            results: {
              stuck: {
                success: false,
                sweep_name: "stuck",
                previous_state: "running",
                new_state: "running",
                error: "Sweep 'stuck' is still running after 3 kill attempts",
              },
            },
            errors: ["stuck: Sweep 'stuck' is still running after 3 kill attempts"],
            message: "Killed 0/1 sweeps",
          });
        }
        throw new Error(`Unexpected MCP tool ${toolName}`);
      });
      const driver = driverWithInstrMcpClient(callUnfiltered);

      const pending = driver.requestGracefulStop("experiment-kill-failed");
      const outcome = pending.then(
        (value) => ({ kind: "resolved" as const, value }),
        (error: unknown) => ({ kind: "rejected" as const, error }),
      );
      await killRequested;
      await vi.advanceTimersByTimeAsync(500);
      const settled = await outcome;

      expect(settled).toMatchObject({ kind: "rejected", error: expect.any(Error) });
      expect((settled as { kind: "rejected"; error: Error }).error.message)
        .toMatch(/measureit.*kill.*stuck.*still running|stuck.*still running.*kill/i);
      expect(callUnfiltered.mock.calls).toEqual([
        ["measureit_get_status", { detailed: true }],
        ["measureit_kill_sweep", { all: true, detailed: true }],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { condition: "status call never resolves", hangingTool: "measureit_get_status" },
    { condition: "kill call never resolves", hangingTool: "measureit_kill_sweep" },
  ])("rejects within a deterministic per-call deadline when the $condition", async ({ hangingTool }) => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-07-30T00:00:00.000Z"));
      const never = new Promise<never>(() => {});
      const callUnfiltered = vi.fn(async (toolName: string) => {
        if (toolName === hangingTool) return never;
        if (toolName === "measureit_get_status") return instrMcpTextContent({
          active: true,
          sweeps: {
            active: {
              variable_name: "active", type: "Sweep1D", module: "measureit.sweep.sweep1d",
              state: "running", progress: 0.5, time_elapsed: 1, time_remaining: 1,
            },
          },
        });
        throw new Error(`Unexpected MCP tool ${toolName}`);
      });
      const driver = driverWithInstrMcpClient(callUnfiltered);
      const startedAt = Date.now();
      const pending = driver.requestGracefulStop(`experiment-hung-${hangingTool}`);
      const deadline = new Promise<{ kind: "deadline" }>((resolve) => {
        setTimeout(() => resolve({ kind: "deadline" }), 5_001);
      });
      const outcome = Promise.race([
        pending.then(
          (value) => ({ kind: "resolved" as const, value }),
          (error: unknown) => ({ kind: "rejected" as const, error }),
        ),
        deadline,
      ]);

      await vi.advanceTimersByTimeAsync(5_001);
      const settled = await outcome;

      expect(settled).toMatchObject({ kind: "rejected", error: expect.any(Error) });
      expect((settled as { kind: "rejected"; error: Error }).error.message).toMatch(new RegExp(`measureit.*${hangingTool === "measureit_get_status" ? "status" : "kill"}.*(?:timeout|timed out|deadline)`, "i"));
      expect(Date.now() - startedAt).toBeGreaterThan(0);
      expect(Date.now() - startedAt).toBeLessThanOrEqual(5_001);
      expect(callUnfiltered.mock.calls.filter(([name]) => name === hangingTool)).toHaveLength(1);
      if (hangingTool === "measureit_get_status") {
        expect(callUnfiltered).not.toHaveBeenCalledWith("measureit_kill_sweep", expect.anything());
      } else {
        expect(callUnfiltered.mock.calls.filter(([name]) => name === "measureit_get_status")).toHaveLength(1);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects explicitly when MeasureIt remains active after the bounded graceful-stop poll", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-07-30T00:00:00.000Z"));
      const callUnfiltered = vi.fn(async (toolName: string) => {
        if (toolName === "measureit_get_status") return instrMcpTextContent({
          active: true,
          sweeps: {
            stuck: {
              variable_name: "stuck", type: "SweepQueue", module: "measureit.tools.sweep_queue",
              state: "paused", queue_length: 1, current_sweep_state: "paused",
              progress: 0.5, time_elapsed: 1, time_remaining: 1,
            },
          },
        });
        if (toolName === "measureit_kill_sweep") return instrMcpTextContent({
          success: true,
          killed_count: 1,
          total_sweeps: 1,
          results: {
            stuck: {
              success: true, sweep_name: "stuck", sweep_type: "SweepQueue",
              previous_state: "paused", new_state: "paused", message: "kill queued",
            },
          },
          errors: null,
          message: "Killed 1/1 sweeps",
        });
        throw new Error(`Unexpected MCP tool ${toolName}`);
      });
      const driver = driverWithInstrMcpClient(callUnfiltered);
      const startedAt = Date.now();

      const pending = driver.requestGracefulStop("experiment-1");
      await vi.runAllTimersAsync();

      await expect(pending).rejects.toThrow(/measureit.*(?:remain|active|paused|timeout|quiescent)/i);
      expect(callUnfiltered).toHaveBeenCalledWith("measureit_kill_sweep", { all: true, detailed: true });
      const statusCallCount = callUnfiltered.mock.calls.filter(([name]) => name === "measureit_get_status").length;
      expect(statusCallCount).toBe(10);
      expect(statusCallCount).toBeLessThanOrEqual(10);
      expect(Date.now() - startedAt).toBeGreaterThan(0);
      expect(Date.now() - startedAt).toBeLessThanOrEqual(5_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("dispatches Emergency Stop through provider abort, finalize, and readFinal with one operationId", async () => {
    const order: string[] = [];
    let observedAt = "";
    const provider = safetyProvider({
      abort: vi.fn(async (operationId: string) => {
        order.push(`abort:${operationId}`);
        return { operationId, steps: [{ stepId: "abort-1", status: "completed" as const, detail: "abort completed" }] };
      }),
      finalize: vi.fn(async (operationId: string, preserveDeclaredState: boolean) => {
        order.push(`finalize:${operationId}:${preserveDeclaredState}`);
        return { operationId, steps: [{ stepId: "finalize-1", status: "completed" as const, detail: "finalization completed" }] };
      }),
      readFinal: vi.fn(async (operationId: string) => {
        order.push(`readFinal:${operationId}`);
        observedAt = new Date().toISOString();
        return {
          operationId,
          safe: true,
          ruleId: "frozen-final-readbacks-v1",
          readbacks: [{ instrument: "source", parameter: "voltage", value: 0, observedAt }],
        };
      }),
    });
    const driver = driverWithRegisteredSafetyProvider(provider, "snapshot-a");

    const result = await driver.requestEmergencyStop("snapshot-a", {
      operationId: "operation-estop-1",
      reason: "operator pressed E-stop",
    });

    expect(order).toEqual([
      "abort:operation-estop-1",
      "finalize:operation-estop-1:false",
      "readFinal:operation-estop-1",
    ]);
    expect(result).toEqual({
      operationId: "operation-estop-1",
      safe: true,
      safetyRuleId: "frozen-final-readbacks-v1",
      finalReadbacks: { "source.voltage": 0 },
      finalReadbackEvidence: [{
        instrument: "source",
        parameter: "voltage",
        value: 0,
        observedAt,
      }],
      stepResults: [
        { phase: "abort", stepId: "abort-1", status: "completed", detail: "abort completed" },
        { phase: "finalize", stepId: "finalize-1", status: "completed", detail: "finalization completed" },
        { phase: "read-final", stepId: "read-final", status: "completed", detail: "Captured 1 final readback." },
      ],
    });
  });

  it.each([
    { phase: "abort" as const, timeoutStepId: "abort.timeout" },
    { phase: "finalize" as const, timeoutStepId: "finalize.timeout" },
    { phase: "read-final" as const, timeoutStepId: "read-final.timeout" },
  ])("enforces an exact deterministic provider deadline and complete evidence when $phase never settles", async ({ phase, timeoutStepId }) => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-07-30T00:00:00.000Z"));
      const never = new Promise<never>(() => {});
      const provider = safetyProvider({
        abort: vi.fn(async (operationId: string) => phase === "abort"
          ? never
          : {
              operationId,
              steps: [{ stepId: "abort-source", status: "completed" as const, detail: "source abort completed" }],
            }),
        finalize: vi.fn(async (operationId: string) => phase === "finalize"
          ? never
          : {
              operationId,
              steps: [{ stepId: "zero-source", status: "completed" as const, detail: "source finalized at zero" }],
            }),
        readFinal: vi.fn(async (operationId: string) => phase === "read-final"
          ? never
          : {
              operationId,
              safe: true,
              ruleId: "frozen-final-readbacks-v1",
              readbacks: [{
                instrument: "source",
                parameter: "voltage",
                value: 0,
                observedAt: "2026-07-30T00:00:00.000Z",
              }],
            }),
      });
      const driver = driverWithRegisteredSafetyProvider(provider, `snapshot-provider-deadline-${phase}`);
      const operationId = `operation-provider-deadline-${phase}`;
      let settled = false;
      const pending = driver.requestEmergencyStop(`snapshot-provider-deadline-${phase}`, { operationId });
      const observed = pending.then(
        (value) => ({ kind: "fulfilled" as const, value }),
        (error: unknown) => ({ kind: "rejected" as const, error }),
      ).finally(() => { settled = true; });

      await vi.advanceTimersByTimeAsync(4_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled, `${phase} must settle at the exact 5000ms provider deadline`).toBe(true);
      const result = await observed;
      expect(result.kind).toBe("rejected");
      const error = (result as { kind: "rejected"; error: Error & { operationId: string; stepResults: unknown[] } }).error;
      expect(error).toMatchObject({
        operationId,
        stepResults: [
          phase === "abort"
            ? { phase: "abort", stepId: timeoutStepId, status: "timed-out", detail: expect.stringContaining("5000ms") }
            : { phase: "abort", stepId: "abort-source", status: "completed", detail: "source abort completed" },
          phase === "finalize"
            ? { phase: "finalize", stepId: timeoutStepId, status: "timed-out", detail: expect.stringContaining("5000ms") }
            : { phase: "finalize", stepId: "zero-source", status: "completed", detail: "source finalized at zero" },
          phase === "read-final"
            ? { phase: "read-final", stepId: timeoutStepId, status: "timed-out", detail: expect.stringContaining("5000ms") }
            : { phase: "read-final", stepId: "read-final", status: "completed", detail: "Captured 1 final readback." },
        ],
      });
      expect((error as Error).message).toMatch(new RegExp(`${phase}.*(?:timeout|timed out|deadline)`, "i"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("allows a bounded test-only provider barrier without changing the default safety deadline", async () => {
    vi.useFakeTimers();
    try {
      const never = new Promise<never>(() => {});
      const provider = safetyProvider({ abort: vi.fn(() => never) });
      const driver = driverWithRegisteredSafetyProvider(
        provider,
        "snapshot-test-provider-barrier",
        { testSafetyProviderPhaseTimeoutMs: 60_000 },
      );
      let settled = false;
      const observed = driver.requestEmergencyStop("snapshot-test-provider-barrier", {
        operationId: "operation-test-provider-barrier",
      }).then(
        (value) => ({ kind: "fulfilled" as const, value }),
        (error: unknown) => ({ kind: "rejected" as const, error }),
      ).finally(() => { settled = true; });

      await vi.advanceTimersByTimeAsync(5_000);
      expect(settled, "the fixture override must not alter the default 5-second deadline globally").toBe(false);
      await vi.advanceTimersByTimeAsync(54_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      await expect(observed).resolves.toMatchObject({
        kind: "rejected",
        error: expect.objectContaining({ message: expect.stringContaining("60000ms") }),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects the provider timeout test hook outside a test process", () => {
    const original = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      expect(() => new LocalDesktopRuntimeDriver({
        testSafetyProviderPhaseTimeoutMs: 30_000,
      })).toThrow(/test safety-provider phase timeout override/i);
    } finally {
      if (original === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = original;
    }
  });

  it("keeps the test-only provider timeout override within 5 to 60 seconds", () => {
    for (const outOfRange of [4_999, 60_001, Number.POSITIVE_INFINITY]) {
      expect(() => new LocalDesktopRuntimeDriver({ testSafetyProviderPhaseTimeoutMs: outOfRange }))
        .toThrow(/test safety-provider phase timeout override/i);
    }
  });

  it("offers no production setting for the safety-provider phase timeout", async () => {
    // The options type declares one phase timeout: the internal, test-only override.
    const sourcePath = join(process.cwd(), "src", "desktop", "local-runtime-driver.ts");
    const source = ts.createSourceFile(sourcePath, readFileSync(sourcePath, "utf8"), ts.ScriptTarget.ES2022, true);
    const options = source.statements.find((statement): statement is ts.InterfaceDeclaration => (
      ts.isInterfaceDeclaration(statement) && statement.name.text === "LocalDesktopRuntimeDriverOptions"
    ));
    expect(options).toBeDefined();
    expect(options!.members.flatMap((member) => (
      member.name && ts.isIdentifier(member.name) && /phasetimeout/i.test(member.name.text) ? [member.name.text] : []
    ))).toEqual(["testSafetyProviderPhaseTimeoutMs"]);

    // An untyped caller that still passes the removed option gets the fixed 5 s deadline.
    vi.useFakeTimers();
    try {
      const never = new Promise<never>(() => {});
      const provider = safetyProvider({ abort: vi.fn(() => never) });
      const driver = driverWithRegisteredSafetyProvider(
        provider,
        "snapshot-no-production-phase-timeout",
        { safetyProviderPhaseTimeoutMs: 600_000 } as unknown as Pick<LocalDesktopRuntimeDriverOptions, "testSafetyProviderPhaseTimeoutMs">,
      );
      let settled = false;
      const observed = driver.requestEmergencyStop("snapshot-no-production-phase-timeout", {
        operationId: "operation-no-production-phase-timeout",
      }).then(
        (value) => ({ kind: "fulfilled" as const, value }),
        (error: unknown) => ({ kind: "rejected" as const, error }),
      ).finally(() => { settled = true; });

      await vi.advanceTimersByTimeAsync(4_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      await expect(observed).resolves.toMatchObject({
        kind: "rejected",
        error: expect.objectContaining({ message: expect.stringContaining("5000ms") }),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds post-failure provider checkHealth instead of hanging safety verification", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-07-30T00:00:00.000Z"));
      const provider = safetyProvider({
        checkHealth: vi.fn(() => new Promise(() => {})),
      });
      const driver = driverWithRegisteredSafetyProvider(provider, "snapshot-check-health-deadline");
      let settled = false;
      const observed = driver.verifySafetyState("snapshot-check-health-deadline").then(
        (value) => ({ kind: "fulfilled" as const, value }),
        (error: unknown) => ({ kind: "rejected" as const, error }),
      ).finally(() => { settled = true; });

      await vi.advanceTimersByTimeAsync(4_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled, "checkHealth must settle at the exact 5000ms verification deadline").toBe(true);
      const result = await observed;
      expect(result).toMatchObject({
        kind: "rejected",
        error: expect.objectContaining({
          message: expect.stringMatching(/checkHealth.*(?:5000ms|timeout|timed out|deadline)/i),
        }),
      });
      expect(provider.checkHealth).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { condition: "a missing declared readback", readbacks: [] },
    {
      condition: "an extra substituted readback",
      readbacks: [
        { instrument: "source", parameter: "voltage", value: 0, observedAt: "2026-07-30T00:00:00.000Z" },
        { instrument: "source", parameter: "current", value: 0, observedAt: "2026-07-30T00:00:00.000Z" },
      ],
    },
    {
      condition: "duplicate instrument.parameter attribution",
      readbacks: [
        { instrument: "source", parameter: "voltage", value: 0, observedAt: "2026-07-30T00:00:00.000Z" },
        { instrument: "source", parameter: "voltage", value: 0, observedAt: "2026-07-30T00:00:00.000Z" },
      ],
    },
    {
      condition: "a different instrument substitution",
      readbacks: [{ instrument: "meter", parameter: "voltage", value: 0, observedAt: "2026-07-30T00:00:00.000Z" }],
    },
    {
      condition: "a non-finite value",
      readbacks: [{ instrument: "source", parameter: "voltage", value: Number.NaN, observedAt: "2026-07-30T00:00:00.000Z" }],
    },
    {
      condition: "a non-primitive value",
      readbacks: [{ instrument: "source", parameter: "voltage", value: { raw: 0 }, observedAt: "2026-07-30T00:00:00.000Z" }],
    },
    {
      condition: "a missing observedAt",
      readbacks: [{ instrument: "source", parameter: "voltage", value: 0 }],
    },
    {
      condition: "an invalid observedAt",
      readbacks: [{ instrument: "source", parameter: "voltage", value: 0, observedAt: "not-a-time" }],
    },
    {
      condition: "a stale observedAt",
      readbacks: [{ instrument: "source", parameter: "voltage", value: 0, observedAt: "2026-07-29T23:59:54.999Z" }],
    },
    {
      condition: "a future observedAt",
      readbacks: [{ instrument: "source", parameter: "voltage", value: 0, observedAt: "2026-07-30T00:00:00.001Z" }],
    },
    {
      condition: "an observedAt before the current readFinal phase began",
      readbacks: [{ instrument: "source", parameter: "voltage", value: 0, observedAt: "2026-07-29T23:59:59.999Z" }],
    },
  ])("rejects final readback authority when provider returns $condition", async ({ condition, readbacks }) => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-07-30T00:00:00.000Z"));
      const operationId = `operation-invalid-readback-${sha256(condition).slice(0, 8)}`;
      const provider = safetyProvider({
        readFinal: vi.fn(async (receivedOperationId: string) => ({
          operationId: receivedOperationId,
          safe: true,
          ruleId: "frozen-final-readbacks-v1",
          readbacks,
        })) as DesktopStationSafetyProvider["readFinal"],
      });
      const driver = driverWithRegisteredSafetyProvider(provider, `snapshot-${sha256(condition).slice(0, 8)}`);

      let caught: unknown;
      try {
        await driver.requestEmergencyStop(`snapshot-${sha256(condition).slice(0, 8)}`, { operationId });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(Error);
      expect(caught).toMatchObject({
        operationId,
        stepResults: [
          expect.objectContaining({ phase: "abort", status: "completed" }),
          expect.objectContaining({ phase: "finalize", status: "completed" }),
          expect.objectContaining({
            phase: "read-final",
            status: "failed",
            detail: expect.stringMatching(/readback.*(?:declared|exact|duplicate|finite|primitive|observedAt|fresh|stale|future|phase|missing|extra|substitut)/i),
          }),
        ],
      });
      expect(provider.abort).toHaveBeenCalledWith(operationId);
      expect(provider.finalize).toHaveBeenCalledWith(operationId, false);
      expect(provider.readFinal).toHaveBeenCalledWith(operationId);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { condition: "missing safe verdict", verdict: {} },
    { condition: "negative safe verdict", verdict: { safe: false, ruleId: "frozen-final-readbacks-v1" } },
    { condition: "missing rule identity", verdict: { safe: true } },
    { condition: "empty rule identity", verdict: { safe: true, ruleId: "" } },
  ])("rejects final readbacks with $condition", async ({ condition, verdict }) => {
    const operationId = `operation-invalid-verdict-${sha256(condition).slice(0, 8)}`;
    const provider = safetyProvider({
      readFinal: vi.fn(async (receivedOperationId: string) => ({
        operationId: receivedOperationId,
        ...verdict,
        readbacks: [{
          instrument: "source",
          parameter: "voltage",
          value: 0,
          observedAt: new Date().toISOString(),
        }],
      })) as DesktopStationSafetyProvider["readFinal"],
    });
    const driver = driverWithRegisteredSafetyProvider(provider, `snapshot-${sha256(condition).slice(0, 8)}`);

    await expect(driver.requestEmergencyStop(`snapshot-${sha256(condition).slice(0, 8)}`, { operationId }))
      .rejects.toMatchObject({
        operationId,
        stepResults: expect.arrayContaining([
          expect.objectContaining({
            phase: "read-final",
            status: "failed",
            detail: expect.stringMatching(/safe.*verdict|rule.*(?:identity|id)/i),
          }),
        ]),
      });
  });

  it("rejects preserveDeclaredState from the frozen simulator descriptor before provider dispatch", async () => {
    const provider = safetyProvider();
    const driver = driverWithRegisteredSafetyProvider(provider, "snapshot-no-preserve");

    await expect(driver.runSafetyFinalization("snapshot-no-preserve", {
      operationId: "operation-preserve-refused",
      preserveDeclaredState: true,
    })).rejects.toThrow(/preserve.*(?:unsupported|not supported|not declared|authority)/i);

    expect(provider.finalize).not.toHaveBeenCalled();
    expect(provider.readFinal).not.toHaveBeenCalled();
  });

  it("runs graceful Station finalize then readFinal only with exact frozen preserve authorization", async () => {
    const order: string[] = [];
    let observedAt = "";
    const providerRevision = sha256("authorized-preserve-provider-v1");
    const provider: DesktopStationSafetyProvider = {
      ...safetyProvider(),
      providerId: "lab.authorized-preserve-provider",
      providerRevision,
      finalize: vi.fn(async (operationId: string, preserveDeclaredState: boolean) => {
        order.push(`finalize:${operationId}:${preserveDeclaredState}`);
        return { operationId, steps: [{ stepId: "preserve-bias", status: "completed" as const, detail: "declared bias preserved" }] };
      }),
      readFinal: vi.fn(async (operationId: string) => {
        order.push(`readFinal:${operationId}`);
        observedAt = new Date().toISOString();
        return {
          operationId,
          safe: true,
          ruleId: "frozen-preserve-readbacks-v1",
          readbacks: [{ instrument: "meter", parameter: "voltage", value: 0.25, observedAt }],
        };
      }),
    };
    const { driver, authority, snapshot } = await driverWithAuthorizedPreserveProvider(provider);

    const result = await driver.runSafetyFinalization(snapshot.snapshotId, {
      operationId: "operation-preserve-1",
      preserveDeclaredState: true,
    });

    expect(order).toEqual([
      "finalize:operation-preserve-1:true",
      "readFinal:operation-preserve-1",
    ]);
    expect(authority).toMatchObject({
      snapshotId: snapshot.snapshotId,
      providerId: provider.providerId,
      providerRevision,
      preserveStateSupported: true,
      controlDescriptorSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(result).toEqual({
      operationId: "operation-preserve-1",
      safe: true,
      safetyRuleId: "frozen-preserve-readbacks-v1",
      finalReadbacks: { "meter.voltage": 0.25 },
      finalReadbackEvidence: [{
        instrument: "meter",
        parameter: "voltage",
        value: 0.25,
        observedAt,
      }],
      stepResults: [
        { phase: "finalize", stepId: "preserve-bias", status: "completed", detail: "declared bias preserved" },
        { phase: "read-final", stepId: "read-final", status: "completed", detail: "Captured 1 final readback." },
      ],
    });
  });

  it("rejects a frozen Station snapshot rebound to a different runtime fingerprint", async () => {
    const provider = safetyProvider({
      providerId: "lab.compatible-runtime-provider",
      providerRevision: sha256("compatible-runtime-provider-v1"),
    });
    const { restartDriver, snapshot } = await driverWithAuthorizedPreserveProvider(provider);
    const rebound = JSON.parse(readFileSync(snapshot.manifestPath, "utf8")) as DesktopStationSnapshot;
    rebound.runtimeFingerprintHash = sha256("compatible-managed-runtime-update");
    writeFileSync(snapshot.manifestPath, JSON.stringify(rebound));

    await expect(restartDriver().previewSafetyFinalization(snapshot.snapshotId, {
      preserveDeclaredState: true,
    })).rejects.toThrow(/execution authorization is invalid/i);
  });

  it("refuses safety authorization when provider health identities differ from the frozen descriptor", async () => {
    const providerId = "lab.mismatched-health-provider";
    const providerSource = [
      "export default async function createProvider(manifest) {",
      "  return {",
      "    providerId: manifest.providerId,",
      "    providerRevision: manifest.providerRevision,",
      "    async checkHealth() {",
      "      return { healthy: true, readbacks: [{ instrument: 'meter', parameter: 'current', value: 0 }] };",
      "    },",
      "    async abort(operationId) { return { operationId, steps: [] }; },",
      "    async finalize(operationId) { return { operationId, steps: [] }; },",
      "    async readFinal(operationId) { return { operationId, safe: true, ruleId: 'test', readbacks: [] }; },",
      "  };",
      "}",
      "",
    ].join("\n");
    const providerRevision = sha256(providerSource);
    const provider: DesktopStationSafetyProvider = {
      ...safetyProvider(),
      providerId,
      providerRevision,
      checkHealth: vi.fn(async () => ({
        healthy: true,
        readbacks: [{ instrument: "meter", parameter: "current", value: 0 }],
      })),
    };
    const { snapshot, configDirectory, authorizationDriver } = await driverWithAuthorizedPreserveProvider(provider);
    const providerRoot = join(configDirectory, "station-safety", "providers", providerId, providerRevision);
    mkdirSync(providerRoot, { recursive: true, mode: 0o700 });
    for (const path of [
      join(configDirectory, "station-safety"),
      join(configDirectory, "station-safety", "providers"),
      join(configDirectory, "station-safety", "providers", providerId),
      providerRoot,
    ]) applyPrivateMode(path, 0o700);
    writeFileSync(join(providerRoot, "provider.mjs"), providerSource, { mode: 0o600 });
    applyPrivateMode(join(providerRoot, "provider.mjs"), 0o600);
    writeFileSync(join(providerRoot, "manifest.json"), JSON.stringify({
      schemaVersion: "qdevbot.station-safety-provider-package/1",
      providerId,
      providerRevision,
      implementationSha256: providerRevision,
      provenance: "station-owned-reviewed-package",
      entrypoint: "provider.mjs",
      reviewed: true,
    }), { mode: 0o600 });
    applyPrivateMode(join(providerRoot, "manifest.json"), 0o600);

    await expect(authorizationDriver.authorizeStationSafetyProvider(snapshot.snapshotId, {
      confirmed: true,
      manualEvidenceSha256: sha256("operator acceptance record"),
    })).rejects.toThrow(/health readbacks.*exactly match.*descriptor/i);
  });

  it.each([
    { status: "failed" as const, stepId: "preserve-source", detail: "provider refused declared bias" },
    { status: "timed-out" as const, stepId: "zero-source", detail: "source finalization deadline exceeded" },
  ])("propagates structured graceful-finalization evidence for a $status provider step", async (failure) => {
    const provider = safetyProvider({
      finalize: vi.fn(async (operationId: string) => ({
        operationId,
        steps: [{ stepId: failure.stepId, status: failure.status, detail: failure.detail }],
      })),
    });
    const driver = driverWithRegisteredSafetyProvider(provider, `snapshot-finalize-${failure.status}`);
    const operationId = `operation-finalize-${failure.status}`;

    let caught: unknown;
    try {
      await driver.runSafetyFinalization(`snapshot-finalize-${failure.status}`, {
        operationId,
        preserveDeclaredState: false,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain(failure.detail);
    expect(caught).toMatchObject({
      operationId,
      stepResults: [{
        phase: "finalize",
        stepId: failure.stepId,
        status: failure.status,
        detail: failure.detail,
      }],
    });
    expect(provider.finalize).toHaveBeenCalledWith(operationId, false);
    expect(provider.readFinal).not.toHaveBeenCalled();
  });

  it.each([
    {
      condition: "abort rejection",
      failurePhase: "abort",
      failureStatus: "failed",
      failureStepId: "abort.exception",
      failureDetail: "abort transport unavailable",
      failureKind: "throw",
    },
    {
      condition: "resolved abort timeout",
      failurePhase: "abort",
      failureStatus: "timed-out",
      failureStepId: "abort-source",
      failureDetail: "abort deadline exceeded",
      failureKind: "result",
    },
    {
      condition: "resolved abort failure",
      failurePhase: "abort",
      failureStatus: "failed",
      failureStepId: "abort-source",
      failureDetail: "abort controller refused",
      failureKind: "result",
    },
    {
      condition: "resolved finalize failure",
      failurePhase: "finalize",
      failureStatus: "failed",
      failureStepId: "zero-source",
      failureDetail: "zeroing failed",
      failureKind: "result",
    },
    {
      condition: "finalize rejection",
      failurePhase: "finalize",
      failureStatus: "failed",
      failureStepId: "finalize.exception",
      failureDetail: "finalize transport unavailable",
      failureKind: "throw",
    },
    {
      condition: "readFinal rejection",
      failurePhase: "read-final",
      failureStatus: "failed",
      failureStepId: "read-final.exception",
      failureDetail: "final readback unavailable",
      failureKind: "throw",
    },
  ] as const)("propagates distinct ordered provider evidence for $condition", async (scenario) => {
    const operationId = `operation-${scenario.failurePhase}-${scenario.failureKind}`;
    const order: string[] = [];
    const abortStatus = scenario.failurePhase === "abort" && scenario.failureKind === "result"
      ? scenario.failureStatus
      : "completed" as const;
    const abortDetail = scenario.failurePhase === "abort" && scenario.failureKind === "result"
      ? scenario.failureDetail
      : "source abort completed";
    const finalizeStatus = scenario.failurePhase === "finalize" && scenario.failureKind === "result"
      ? "failed" as const
      : "completed" as const;
    const provider = safetyProvider({
      abort: vi.fn(async (receivedOperationId: string) => {
        order.push("abort");
        if (scenario.failurePhase === "abort" && scenario.failureKind === "throw") {
          throw new Error(scenario.failureDetail);
        }
        return {
          operationId: receivedOperationId,
          steps: [{ stepId: "abort-source", status: abortStatus, detail: abortDetail }],
        };
      }),
      finalize: vi.fn(async (receivedOperationId: string) => {
        order.push("finalize");
        if (scenario.failurePhase === "finalize" && scenario.failureKind === "throw") {
          throw new Error(scenario.failureDetail);
        }
        return {
          operationId: receivedOperationId,
          steps: [{
            stepId: "zero-source",
            status: finalizeStatus,
            detail: finalizeStatus === "failed" ? scenario.failureDetail : "source finalized at zero",
          }],
        };
      }),
      readFinal: vi.fn(async (receivedOperationId: string) => {
        order.push("read-final");
        if (scenario.failurePhase === "read-final") throw new Error(scenario.failureDetail);
        return {
          operationId: receivedOperationId,
          safe: true,
          ruleId: "frozen-final-readbacks-v1",
          readbacks: [{ instrument: "source", parameter: "voltage", value: 0.7, observedAt: new Date().toISOString() }],
        };
      }),
    });
    const driver = driverWithRegisteredSafetyProvider(provider, "snapshot-a");

    let caught: unknown;
    try {
      await driver.requestEmergencyStop("snapshot-a", { operationId, reason: "failure evidence" });
    } catch (error) {
      caught = error;
    }

    const expectedStepResults = [
      scenario.failurePhase === "abort" && scenario.failureKind === "throw"
        ? { phase: "abort", stepId: "abort.exception", status: "failed", detail: scenario.failureDetail }
        : { phase: "abort", stepId: "abort-source", status: abortStatus, detail: abortDetail },
      {
        ...(scenario.failurePhase === "finalize" && scenario.failureKind === "throw"
          ? { phase: "finalize", stepId: "finalize.exception", status: "failed", detail: scenario.failureDetail }
          : {
              phase: "finalize",
              stepId: "zero-source",
              status: finalizeStatus,
              detail: finalizeStatus === "failed" ? scenario.failureDetail : "source finalized at zero",
            }),
      },
      scenario.failurePhase === "read-final"
        ? { phase: "read-final", stepId: "read-final.exception", status: "failed", detail: scenario.failureDetail }
        : { phase: "read-final", stepId: "read-final", status: "completed", detail: "Captured 1 final readback." },
    ];
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain(scenario.failureDetail);
    expect(caught).toMatchObject({
      operationId,
      stepResults: expectedStepResults,
    });
    const evidence = (caught as Error & {
      stepResults: Array<{ phase: string; stepId: string; status: string; detail: string }>;
    }).stepResults;
    expect(evidence.find((step) => step.phase === scenario.failurePhase)).toEqual({
      phase: scenario.failurePhase,
      stepId: scenario.failureStepId,
      status: scenario.failureStatus,
      detail: scenario.failureDetail,
    });
    expect(evidence.map((step) => step.phase)).toEqual(["abort", "finalize", "read-final"]);
    expect(order).toEqual(["abort", "finalize", "read-final"]);
  });

  it.each(["abort", "finalize", "read-final"] as const)(
    "retains every ordered completed and failed step when $phase returns a mismatched operationId",
    async (phase) => {
      const operationId = `operation-id-mismatch-${phase}`;
      const provider = safetyProvider({
        abort: vi.fn(async (receivedOperationId: string) => ({
          operationId: phase === "abort" ? "forged-operation" : receivedOperationId,
          steps: [{ stepId: "abort-source", status: "completed" as const, detail: "source abort completed" }],
        })),
        finalize: vi.fn(async (receivedOperationId: string) => ({
          operationId: phase === "finalize" ? "forged-operation" : receivedOperationId,
          steps: [{ stepId: "zero-source", status: "completed" as const, detail: "source finalized at zero" }],
        })),
        readFinal: vi.fn(async (receivedOperationId: string) => ({
          operationId: phase === "read-final" ? "forged-operation" : receivedOperationId,
          safe: true,
          ruleId: "frozen-final-readbacks-v1",
          readbacks: [{
            instrument: "source",
            parameter: "voltage",
            value: 0,
            observedAt: new Date().toISOString(),
          }],
        })),
      });
      const driver = driverWithRegisteredSafetyProvider(provider, `snapshot-id-mismatch-${phase}`);

      await expect(driver.requestEmergencyStop(`snapshot-id-mismatch-${phase}`, { operationId }))
        .rejects.toMatchObject({
          operationId,
          stepResults: [
            phase === "abort"
              ? { phase: "abort", stepId: "abort.exception", status: "failed", detail: expect.stringMatching(/mismatched operationId/i) }
              : { phase: "abort", stepId: "abort-source", status: "completed", detail: "source abort completed" },
            phase === "finalize"
              ? { phase: "finalize", stepId: "finalize.exception", status: "failed", detail: expect.stringMatching(/mismatched operationId/i) }
              : { phase: "finalize", stepId: "zero-source", status: "completed", detail: "source finalized at zero" },
            phase === "read-final"
              ? { phase: "read-final", stepId: "read-final.exception", status: "failed", detail: expect.stringMatching(/mismatched operationId/i) }
              : { phase: "read-final", stepId: "read-final", status: "completed", detail: "Captured 1 final readback." },
          ],
        });
      expect(provider.abort).toHaveBeenCalledWith(operationId);
      expect(provider.finalize).toHaveBeenCalledWith(operationId, false);
      expect(provider.readFinal).toHaveBeenCalledWith(operationId);
    },
  );

  it.each([
    {
      condition: "null abort top-level envelope",
      phase: "abort",
      malformedExpression: "null",
      expectedCalls: ["abort"],
    },
    {
      condition: "extra abort top-level field",
      phase: "abort",
      malformedExpression: "{ operationId, steps: [], unaudited: true }",
      expectedCalls: ["abort"],
    },
    {
      condition: "non-array abort steps",
      phase: "abort",
      malformedExpression: "{ operationId, steps: 'completed' }",
      expectedCalls: ["abort"],
    },
    {
      condition: "missing abort step status",
      phase: "abort",
      malformedExpression: "{ operationId, steps: [{ stepId: 'abort-source', detail: 'missing status' }] }",
      expectedCalls: ["abort"],
    },
    {
      condition: "unknown finalize step status",
      phase: "finalize",
      malformedExpression: "{ operationId, steps: [{ stepId: 'zero-source', status: 'ignored', detail: 'unknown status' }] }",
      expectedCalls: ["abort", "finalize"],
    },
    {
      condition: "array read-final top-level envelope",
      phase: "read-final",
      malformedExpression: "[]",
      expectedCalls: ["abort", "finalize", "read-final"],
    },
    {
      condition: "non-array final readbacks",
      phase: "read-final",
      malformedExpression: "{ operationId, safe: true, ruleId: 'frozen-final-readbacks-v1', readbacks: 'demo_gate.dac1=0' }",
      expectedCalls: ["abort", "finalize", "read-final"],
    },
    {
      condition: "extra final-readback field",
      phase: "read-final",
      malformedExpression: "{ operationId, safe: true, ruleId: 'frozen-final-readbacks-v1', readbacks: [{ instrument: 'demo_gate', parameter: 'dac1', value: 0, observedAt: new Date().toISOString(), trusted: true }] }",
      expectedCalls: ["abort", "finalize", "read-final"],
    },
  ] as const)(
    "rejects a dynamic JS provider's $condition and makes zero follow-on calls",
    async ({ condition, phase, malformedExpression, expectedCalls }) => {
      const calls: string[] = [];
      const provider = await loadDynamicMalformedSafetyProvider(phase, malformedExpression, calls);
      const snapshotId = `snapshot-malformed-${sha256(condition).slice(0, 12)}`;
      const driver = driverWithRegisteredSafetyProvider(provider, snapshotId);

      let caught: unknown;
      try {
        await driver.requestEmergencyStop(snapshotId, {
          operationId: `operation-malformed-${sha256(condition).slice(0, 12)}`,
          reason: condition,
        });
      } catch (error) {
        caught = error;
      }
      expect.soft(caught, "malformed provider data must never resolve successfully").toBeInstanceOf(Error);
      expect.soft((caught as Error | undefined)?.message ?? "", "error must identify the malformed provider envelope")
        .toMatch(/provider.*(?:envelope|result|response|step|readback).*(?:malformed|invalid|exact|unexpected)|malformed.*provider/i);
      expect.soft(calls, "a malformed phase must prevent every later provider call").toEqual(expectedCalls);
    },
  );

  it.each([
    "",
    "../outside",
    "nested/snapshot",
    "nested\\snapshot",
    ".",
    "..",
    "-leading-hyphen",
    "_leading-underscore",
    "contains.dot",
    "contains:colon",
    "contains%escape",
    "contains space",
    "UPPERCASE",
    "a".repeat(129),
    "snapshot\u0000suffix",
    "snapshot\nsuffix",
    "snapshot\tsuffix",
  ])("rejects unsafe Station snapshot identity %j before any filesystem/provider dispatch", async (stationSnapshotId) => {
    const provider = safetyProvider();
    const { driver } = registeredSafetyRuntime(provider, "safe-snapshot-id");

    await expect(driver.requestEmergencyStop(stationSnapshotId, {
      operationId: "operation-unsafe-snapshot-id",
    })).rejects.toThrow(/unsafe.*snapshot.*(?:id|identity)|snapshot.*identity.*invalid/i);
    expect(provider.abort).not.toHaveBeenCalled();
    expect(provider.finalize).not.toHaveBeenCalled();
    expect(provider.readFinal).not.toHaveBeenCalled();
  });

  it.each([
    "a",
    "0",
    "qdsnap_" + "f".repeat(64),
    "00000000-0000-4000-8000-000000000000",
    "a" + "z".repeat(126) + "9",
  ])("accepts the complete lowercase safe snapshot-ID grammar boundary %j", async (stationSnapshotId) => {
    const provider = safetyProvider();
    const { driver } = registeredSafetyRuntime(provider, stationSnapshotId);

    await expect(driver.requestEmergencyStop(stationSnapshotId, {
      operationId: `operation-safe-id-${sha256(stationSnapshotId).slice(0, 8)}`,
    })).resolves.toMatchObject({ safe: true, finalReadbacks: { "source.voltage": 0 } });
    expect(provider.abort).toHaveBeenCalledOnce();
    expect(provider.finalize).toHaveBeenCalledOnce();
    expect(provider.readFinal).toHaveBeenCalledOnce();
  });

  it.each(["manifest", "profile", "descriptor", "driver"] as const)(
    "rejects a symlinked/non-regular frozen snapshot $target using canonical containment",
    async (target) => {
      const provider = safetyProvider();
      const { driver, projectPath, snapshot } = registeredSafetyRuntime(provider, `snapshot-symlink-${target}`);
      const path = target === "manifest" ? snapshot.manifestPath
        : target === "profile" ? snapshot.profilePath
        : target === "descriptor" ? snapshot.controlDescriptorPath
        : snapshot.driverSources[0]!.path;
      const outsidePath = join(projectPath, `outside-${target}`);
      writeFileSync(outsidePath, readFileSync(path));
      rmSync(path);
      if (!plantSymlinkOrAssertRefused(outsidePath, path)) return;

      await expect(driver.requestEmergencyStop(snapshot.snapshotId, {
        operationId: `operation-symlink-${target}`,
      })).rejects.toThrow(new RegExp(`${target}.*(?:regular|symbolic|symlink|canonical|contain)`, "i"));
      expect(provider.abort).not.toHaveBeenCalled();
      expect(provider.finalize).not.toHaveBeenCalled();
      expect(provider.readFinal).not.toHaveBeenCalled();
    },
  );

  it.each(["manifest", "profile", "descriptor", "driver"] as const)(
    "rejects an ordinary outside regular file named by frozen snapshot $target authority",
    async (target) => {
      const provider = safetyProvider();
      const { driver, projectPath, snapshot } = registeredSafetyRuntime(provider, `snapshot-outside-${target}`);
      const originalPath = target === "manifest" ? snapshot.manifestPath
        : target === "profile" ? snapshot.profilePath
        : target === "descriptor" ? snapshot.controlDescriptorPath
        : snapshot.driverSources[0]!.path;
      const outsidePath = join(projectPath, `outside-regular-${target}`);
      writeFileSync(outsidePath, readFileSync(originalPath));
      if (target === "manifest") snapshot.manifestPath = outsidePath;
      else if (target === "profile") snapshot.profilePath = outsidePath;
      else if (target === "descriptor") snapshot.controlDescriptorPath = outsidePath;
      else snapshot.driverSources[0]!.path = outsidePath;
      writeFileSync(originalPath === snapshot.manifestPath ? originalPath : join(
        projectPath, ".qdevbot", "station-snapshots", snapshot.snapshotId, "snapshot.json",
      ), JSON.stringify(snapshot));

      await expect(driver.requestEmergencyStop(snapshot.snapshotId, {
        operationId: `operation-outside-${target}`,
      })).rejects.toThrow(/snapshot.*(?:path|contain|outside|escape|invalid)|frozen.*authority/i);
      expect(provider.abort).not.toHaveBeenCalled();
      expect(provider.finalize).not.toHaveBeenCalled();
      expect(provider.readFinal).not.toHaveBeenCalled();
    },
  );

  it.each(["manifest", "profile", "descriptor", "driver"] as const)(
    "rejects a relative escape in frozen snapshot $target authority before provider dispatch",
    async (target) => {
      const provider = safetyProvider();
      const { driver, projectPath, snapshot } = registeredSafetyRuntime(provider, `snapshot-relative-${target}`);
      const manifestEntryPath = snapshot.manifestPath;
      const relativeEscape = `../../outside-${target}`;
      if (target === "manifest") snapshot.manifestPath = relativeEscape;
      else if (target === "profile") snapshot.profilePath = relativeEscape;
      else if (target === "descriptor") snapshot.controlDescriptorPath = relativeEscape;
      else snapshot.driverSources[0]!.path = relativeEscape;
      writeFileSync(manifestEntryPath, JSON.stringify(snapshot));

      await expect(driver.requestEmergencyStop(snapshot.snapshotId, {
        operationId: `operation-relative-${target}`,
      })).rejects.toThrow(/snapshot.*(?:path|contain|outside|escape|invalid)|frozen.*authority/i);
      expect(provider.abort).not.toHaveBeenCalled();
      expect(provider.finalize).not.toHaveBeenCalled();
      expect(provider.readFinal).not.toHaveBeenCalled();
      expect(projectPath).toEqual(expect.any(String));
    },
  );

  it("rejects a symlinked snapshot-directory component shared by manifest/profile/descriptor/driver paths", async () => {
    const provider = safetyProvider();
    const { driver, projectPath, snapshot } = registeredSafetyRuntime(provider, "snapshot-symlink-component");
    const snapshotRoot = dirname(snapshot.manifestPath);
    const movedRoot = join(projectPath, "outside-snapshot-component");
    renameSync(snapshotRoot, movedRoot);
    if (!plantSymlinkOrAssertRefused(movedRoot, snapshotRoot, "dir")) return;

    await expect(driver.requestEmergencyStop(snapshot.snapshotId, {
      operationId: "operation-symlink-component",
    })).rejects.toThrow(/snapshot.*(?:component|symbolic|symlink|canonical|contain|invalid)/i);
    expect(provider.abort).not.toHaveBeenCalled();
    expect(provider.finalize).not.toHaveBeenCalled();
    expect(provider.readFinal).not.toHaveBeenCalled();
  });

  it.each(
    (["manifest", "profile", "descriptor", "driver"] as const).flatMap((target) => (
      (["replace", "symlink"] as const).map((mode) => ({ target, mode }))
    )),
  )(
    "rejects provider resolution when frozen $target authority is swapped after its validated read ($mode)",
    async ({ target, mode }) => {
      const provider = safetyProvider();
      const { driver, snapshot } = registeredSafetyRuntime(provider, `snapshot-path-swap-${target}-${mode}`);
      const descriptor = JSON.parse(readFileSync(snapshot.controlDescriptorPath, "utf8")) as DesktopStationControlDescriptorV1;
      descriptor.safetyProvider.finalizationSummary += " attacker replacement";
      const targetPath = target === "manifest" ? snapshot.manifestPath
        : target === "profile" ? snapshot.profilePath
        : target === "descriptor" ? snapshot.controlDescriptorPath
        : snapshot.driverSources[0]!.path;
      const replacement = target === "manifest"
        ? Buffer.from(JSON.stringify({ ...snapshot, createdAt: "2026-07-30T00:00:01.000Z" }))
        : target === "profile"
          ? Buffer.from(`${readFileSync(targetPath, "utf8")}# attacker profile replacement\n`)
          : target === "descriptor"
            ? Buffer.from(JSON.stringify(descriptor))
            : Buffer.from(`${readFileSync(targetPath, "utf8")}\n# attacker driver replacement\n`);
      const exchange = await exchangeFrozenFileAfterValidatedRead(targetPath, replacement, mode);
      if (!exchange.supported) {
        expect(process.platform).toBe("win32");
        return;
      }
      let error: unknown;
      try {
        await driver.requestEmergencyStop(snapshot.snapshotId, {
          operationId: `operation-path-swap-${target}-${mode}`,
        });
      } catch (caught) {
        error = caught;
      } finally {
        await exchange.finish(error instanceof Error);
      }
      expect(error).toBeInstanceOf(Error);
      expect(provider.abort).not.toHaveBeenCalled();
      expect(provider.finalize).not.toHaveBeenCalled();
      expect(provider.readFinal).not.toHaveBeenCalled();
    },
  );

  it("uses the same pinned provider/authorization/authority validator for preserve preview and execution across restart and path swap", async () => {
    const providerRevision = sha256("preview-parity-provider-v1");
    const provider: DesktopStationSafetyProvider = {
      ...safetyProvider(),
      providerId: "lab.preview-parity-provider",
      providerRevision,
      finalize: vi.fn(async (operationId: string, preserveDeclaredState: boolean) => ({
        operationId,
        steps: [{
          stepId: "preserve-bias",
          status: preserveDeclaredState ? "completed" : "failed",
          detail: preserveDeclaredState ? "declared bias preserved" : "preserve flag required",
        }],
      })),
      readFinal: vi.fn(async (operationId: string) => ({
        operationId,
        safe: true,
        ruleId: "frozen-preserve-readbacks-v1",
        readbacks: [{
          instrument: "meter",
          parameter: "voltage",
          value: 0.25,
          observedAt: new Date().toISOString(),
        }],
      })),
    };
    const { driver, restartDriver, snapshot, authority } = await driverWithAuthorizedPreserveProvider(provider);
    const preview = await driver.previewSafetyFinalization(snapshot.snapshotId, {
      preserveDeclaredState: true,
    });
    expect(preview).toEqual({
      preserveDeclaredStateAllowed: true,
      authoritySha256: canonicalStationSafetyAuthorityHash(authority),
      providerId: provider.providerId,
      providerRevision,
    });
    const restarted = restartDriver();
    await expect(restarted.previewSafetyFinalization(snapshot.snapshotId, {
      preserveDeclaredState: true,
    })).resolves.toEqual(preview);
    await expect(restarted.runSafetyFinalization(snapshot.snapshotId, {
      operationId: "operation-preview-restart-positive",
      preserveDeclaredState: true,
    })).resolves.toMatchObject({
      operationId: "operation-preview-restart-positive",
      safe: true,
      safetyRuleId: "frozen-preserve-readbacks-v1",
      finalReadbacks: { "meter.voltage": 0.25 },
    });
    vi.mocked(provider.finalize).mockClear();
    vi.mocked(provider.readFinal).mockClear();

    const descriptor = JSON.parse(readFileSync(snapshot.controlDescriptorPath, "utf8")) as DesktopStationControlDescriptorV1;
    descriptor.safetyProvider.preserveStateSupported = false;
    const swappedDescriptor = JSON.stringify(descriptor);
    writeFileSync(snapshot.controlDescriptorPath, swappedDescriptor);
    const swappedManifest = JSON.parse(readFileSync(snapshot.manifestPath, "utf8")) as DesktopStationSnapshot;
    swappedManifest.controlDescriptorHash = sha256(swappedDescriptor);
    writeFileSync(snapshot.manifestPath, JSON.stringify(swappedManifest));

    await expect(restartDriver().runSafetyFinalization(snapshot.snapshotId, {
      operationId: "operation-preview-path-swap",
      preserveDeclaredState: true,
    })).rejects.toThrow(/(?:preview|authority|authorization|frozen|hash).*(?:changed|mismatch|invalid|stale)|preserve.*authority/i);
    await expect(restartDriver().previewSafetyFinalization(snapshot.snapshotId, {
      preserveDeclaredState: true,
    })).rejects.toThrow(/(?:preview|authority|authorization|frozen|hash).*(?:changed|mismatch|invalid|stale)|preserve.*authority/i);
    expect(provider.finalize).not.toHaveBeenCalled();
    expect(provider.readFinal).not.toHaveBeenCalled();
  });
});

describe("LocalDesktopRuntimeDriver startup launch-error transaction", () => {
  it("rejects a post-validation executable replacement before spawn and permits a same-driver Project B retry", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-post-validation-eacces-"));
    roots.push(root);
    const projectA = join(root, "project-a");
    const projectB = join(root, "project-b");
    DesktopProjectStore.create(projectA, "EACCES Project A");
    DesktopProjectStore.create(projectB, "Recovery Project B");
    const projectABefore = exactFilesystemManifest(projectA);
    const runtimeRoot = join(root, "runtime");
    const runtimeA = join(runtimeRoot, sha256(realpathSync(projectA)).slice(0, 16));
    const runtimeB = join(runtimeRoot, sha256(realpathSync(projectB)).slice(0, 16));
    const fakeRuntime = writeSelfInvalidatingFakeJupyterRuntime(root);
    const probePath = join(process.cwd(), "tests", "desktop", "fixtures", "local-runtime-launch-eacces-runtime.mts");
    const probeArguments = JSON.stringify({
      projectA,
      projectB,
      runtimeRoot,
      runtimeA,
      pythonPath: fakeRuntime.pythonPath,
      parkedExecutablePath: fakeRuntime.parkedExecutablePath,
      requestLedgerPath: fakeRuntime.requestLedgerPath,
    });

    const probeExit = spawnSync(
      process.execPath,
      [join(process.cwd(), "node_modules", "vite-node", "vite-node.mjs"), probePath, probeArguments],
      {
        cwd: process.cwd(),
        encoding: "utf8",
        timeout: 10_000,
        env: {
          HOME: process.env.HOME,
          PATH: process.env.PATH,
          TMPDIR: process.env.TMPDIR,
          LANG: process.env.LANG,
          USER: process.env.USER,
          LOGNAME: process.env.LOGNAME,
          SHELL: process.env.SHELL,
        },
      },
    );

    try {
      expect.soft(existsSync(fakeRuntime.validationSignalPath), "dependency validation must trigger the controlled executable replacement").toBe(true);
      const validationSignal = existsSync(fakeRuntime.validationSignalPath)
        ? JSON.parse(readFileSync(fakeRuntime.validationSignalPath, "utf8")) as {
            phase?: unknown;
            pid?: unknown;
            argv?: unknown;
            executablePath?: unknown;
            parkedExecutablePath?: unknown;
          }
        : {};
      expect.soft(validationSignal).toMatchObject({
        phase: "isolated-import-roots-validation-result-ready-before-executable-replacement",
        pid: expect.any(Number),
        executablePath: fakeRuntime.pythonPath,
        parkedExecutablePath: fakeRuntime.parkedExecutablePath,
      });
      const validationArgv = Array.isArray(validationSignal.argv) ? validationSignal.argv : [];
      expect.soft(validationArgv).toHaveLength(6);
      expect.soft(validationArgv.slice(0, 4)).toEqual(["-I", "-S", "-B", "-c"]);
      expect.soft(validationArgv[4]).toEqual(expect.stringMatching(/metadata\.distribution|isolated import roots|sysconfig/i));
      let validatedDistributionNames: unknown = null;
      try { validatedDistributionNames = JSON.parse(String(validationArgv[5])); } catch {}
      expect.soft(validatedDistributionNames).toEqual([
        "instrmcp",
        "ipykernel",
        "jupyterlab",
        ...(process.platform === "win32" ? ["pywin32"] : []),
        "qcodes",
        "qmeasure",
      ]);
      const validationJournal = jsonLines<{
        phase?: unknown;
        pid?: unknown;
        code?: unknown;
        argv?: unknown;
        executable?: { path: string; dev: string; ino: string; mode: number; size: number; sha256: string; format: string };
        parkedExecutable?: { path: string; dev: string; ino: string; mode: number; size: number; sha256: string; format: string };
      }>(fakeRuntime.validationJournalPath);
      expect.soft(validationJournal.map((event) => event.phase)).toEqual([
        "validation-started",
        "replacement-installed",
        "validation-exited",
      ]);
      expect.soft(new Set(validationJournal.map((event) => event.pid)).size).toBe(1);
      expect.soft(validationJournal[0]).toMatchObject({
        pid: validationSignal.pid,
        argv: validationSignal.argv,
      });
      expect.soft(validationJournal[2]).toMatchObject({ pid: validationSignal.pid, code: 0 });
      const validatedExecutable = validationJournal[0]?.executable;
      const installedReplacement = validationJournal[1]?.executable;
      const parkedValidatedExecutable = validationJournal[1]?.parkedExecutable;
      expect.soft(validatedExecutable).toMatchObject({
        path: fakeRuntime.pythonPath,
        mode: expect.any(Number),
        sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
      expect.soft(parkedValidatedExecutable).toMatchObject({
        path: fakeRuntime.parkedExecutablePath,
        dev: validatedExecutable?.dev,
        ino: validatedExecutable?.ino,
        mode: validatedExecutable?.mode,
        size: validatedExecutable?.size,
        sha256: validatedExecutable?.sha256,
        format: validatedExecutable?.format,
      });
      if (process.platform === "win32") {
        expect.soft(validatedExecutable?.format, "the executable that completed isolated validation was a PE image").toBe("MZ");
      } else {
        expect.soft((validatedExecutable?.mode ?? 0) & 0o111, "the executable that completed isolated validation was executable")
          .not.toBe(0);
      }
      expect.soft(installedReplacement).toMatchObject({
        path: fakeRuntime.pythonPath,
        mode: expect.any(Number),
        sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
      expect.soft(installedReplacement?.ino).not.toBe(validatedExecutable?.ino);
      expect.soft(installedReplacement?.sha256).not.toBe(validatedExecutable?.sha256);
      if (process.platform === "win32") {
        expect.soft(installedReplacement?.format, "the later server spawn must target the installed non-PE inode").not.toBe("MZ");
      } else {
        expect.soft((installedReplacement?.mode ?? 0) & 0o111, "the later server spawn must target the installed non-executable inode")
          .toBe(0);
      }
      const spawnedChildren = jsonLines<{ pid: number; configPath: string }>(fakeRuntime.spawnLedgerPath);
      const consumedConfigs = jsonLines<{ pid: number; configPath: string }>(fakeRuntime.consumptionLedgerPath);
      const servedRequests = jsonLines<{ pid: number; method: string; path: string }>(fakeRuntime.requestLedgerPath);
      expect.soft(spawnedChildren.filter(({ configPath }) => pathIsAtOrWithin(configPath, runtimeA)), "the replaced Project A executable must create no child PID").toEqual([]);
      expect.soft(consumedConfigs.filter(({ configPath }) => pathIsAtOrWithin(configPath, runtimeA)), "an unlaunched Project A child cannot consume its configuration").toEqual([]);
      const recoveryPids = new Set(spawnedChildren
        .filter(({ configPath }) => pathIsAtOrWithin(configPath, runtimeB))
        .map(({ pid }) => pid));
      expect.soft(servedRequests.every(({ pid }) => recoveryPids.has(pid)), "only the authenticated Project B recovery child may serve traffic").toBe(true);
      expect.soft(exactFilesystemManifest(projectA), "failed startup must preserve the exact Project A tree").toEqual(projectABefore);
      expect.soft(existsSync(runtimeA), "failed startup must not commit a Project A runtime/kernel tree").toBe(false);
      if (probeExit.status !== 0 || probeExit.signal !== null || probeExit.error) {
        expect.soft(probeExit.stderr).toMatch(/EACCES|permission denied|ENOEXEC|EINVAL|UNKNOWN|spawn .* error|valid Win32/i);
        expect.soft(existsSync(fakeRuntime.parkedExecutablePath), "the crash branch must expose the staged executable replacement").toBe(true);
        if (process.platform === "win32") {
          expect.soft(readFileSync(fakeRuntime.pythonPath).subarray(0, 2).toString("ascii"), "the replacement must not be a PE image").not.toBe("MZ");
        } else {
          expect.soft(lstatSync(fakeRuntime.pythonPath).mode & 0o111, "the replacement executable must be non-executable").toBe(0);
        }
      }

      expect({ status: probeExit.status, signal: probeExit.signal, error: probeExit.error, stderr: probeExit.stderr })
        .toEqual({ status: 0, signal: null, error: undefined, stderr: "" });
      const reportLines = probeExit.stdout.trim().split("\n").filter(Boolean);
      expect(reportLines).toHaveLength(1);
      const report = JSON.parse(reportLines[0]!) as {
        rollback: {
          firstOutcome?: { status?: unknown; errorChain?: Array<Record<string, unknown>> };
          firstStartDiagnosticChildren?: Array<{
            spawnfile?: unknown;
            spawnargs?: unknown;
            pid?: unknown;
            nativeError?: Record<string, unknown> | null;
            rejectionContainsExactNativeError?: unknown;
          }>;
          brokerAfterFailure?: unknown;
          kernelProbe?: unknown;
          projectAManifest?: unknown;
          runtimeAManifest?: unknown;
        };
        recovery: {
          recoveredOutcome?: unknown;
          recoveryBroker?: unknown;
          recoveryStartDiagnosticChildren?: Array<{
            spawnfile?: unknown;
            spawnargs?: unknown;
            pid?: unknown;
            nativeError?: Record<string, unknown> | null;
            rejectionContainsExactNativeError?: unknown;
          }>;
        };
      };
      expect.soft(report.rollback).toMatchObject({
        firstOutcome: {
          status: "rejected",
          errorChain: [expect.objectContaining({ message: expect.stringMatching(/Python.*(?:changed|executable|identity)/i) })],
        },
        firstStartDiagnosticChildren: [],
        brokerAfterFailure: { available: false },
        kernelProbe: {
          requestCountBefore: 0,
          outcome: {
            status: "rejected",
            errorChain: [expect.objectContaining({ message: expect.stringMatching(/not ready|unavailable|not.*bound/i) })],
          },
          requestCountAfter: 0,
        },
        projectAManifest: projectABefore,
        runtimeAManifest: [],
      });
      expect.soft(report.recovery, JSON.stringify(report.recovery, null, 2)).toMatchObject({
        recoveredOutcome: { status: "fulfilled", value: { url: expect.stringMatching(/^http:\/\/localhost:\d+\/lab\?token=/) } },
        recoveryStartDiagnosticChildren: [{
          spawnfile: fakeRuntime.pythonPath,
          spawnargs: [
            fakeRuntime.pythonPath,
            "-I",
            "-S",
            "-B",
            "-c",
            expect.stringMatching(/attestation_fd.*acceptance_fd.*os\.read.*runpy\.run_module/s),
            "lab",
            "--no-browser",
            `--config=${join(runtimeB, "jupyter_server_config.py")}`,
          ],
          pid: expect.any(Number),
          nativeError: null,
          rejectionContainsExactNativeError: false,
        }],
        recoveryBroker: { available: true },
      });
      const recoveryBroker = report.recovery.recoveryBroker as { available?: unknown; ledgerPath?: unknown };
      expect.soft(typeof recoveryBroker.ledgerPath, JSON.stringify(report.recovery, null, 2)).toBe("string");
      if (typeof recoveryBroker.ledgerPath === "string") {
        expect.soft(
          pathIsAtOrWithin(canonicalTestPath(recoveryBroker.ledgerPath), canonicalTestPath(join(projectB, ".qdevbot"))),
          JSON.stringify(report.recovery, null, 2),
        ).toBe(true);
      }
      expect.soft(jsonLines<{ configPath: string }>(fakeRuntime.consumptionLedgerPath)).toEqual([
        expect.objectContaining({ configPath: join(runtimeB, "jupyter_server_config.py") }),
      ]);
      expect.soft(exactFilesystemManifest(projectA)).toEqual(projectABefore);
      expect.soft(existsSync(runtimeA)).toBe(false);
      expect.soft(existsSync(fakeRuntime.parkedExecutablePath)).toBe(false);
      if (process.platform === "win32") {
        expect.soft(readFileSync(fakeRuntime.pythonPath).subarray(0, 2).toString("ascii")).toBe("MZ");
      } else {
        expect.soft(lstatSync(fakeRuntime.pythonPath).mode & 0o111).not.toBe(0);
      }
    } finally {
      if (existsSync(fakeRuntime.parkedExecutablePath)) {
        if (existsSync(fakeRuntime.pythonPath)) rmSync(fakeRuntime.pythonPath);
        renameSync(fakeRuntime.parkedExecutablePath, fakeRuntime.pythonPath);
      }
      await stopRecordedTestChildren(fakeRuntime.spawnLedgerPath);
    }
  });
});

/** Process ids listening on 127.0.0.1:<port>, as the operating system reports them. */
function listeningPids(port: number): number[] {
  if (process.platform === "win32") {
    const output = execFileSync("netstat", ["-ano", "-p", "TCP"], { encoding: "utf8", timeout: 15_000 });
    return output.split(/\r?\n/)
      .map((line) => line.trim().split(/\s+/))
      .filter((fields) => fields.length === 5 && fields[1] === `127.0.0.1:${port}` && fields[3] === "LISTENING")
      .map((fields) => Number(fields[4]));
  }
  const output = execFileSync("lsof", ["-nP", `-iTCP@127.0.0.1:${port}`, "-sTCP:LISTEN", "-Fp"], {
    encoding: "utf8",
    timeout: 15_000,
  });
  return output.split("\n").filter((line) => line.startsWith("p")).map((line) => Number(line.slice(1)));
}

/**
 * Talks to the control kernel the way the JupyterLab consent toolbar does:
 * opens or closes an `mcp:toolbar_control` Comm, then reports the kernel pid
 * and which module owns the toolbar Comm target.
 */
function runKernelToolbarProbe(
  runtimeRoot: string,
  kernelId: string,
  action: "inspect" | "open" | "close",
  commId: string,
): { pid: number; handlerModule: string } {
  const probe = [
    "import ast, json, pathlib, queue, sys, time",
    "from jupyter_client import BlockingKernelClient",
    "matches = list(pathlib.Path(sys.argv[1]).glob('**/kernel-' + sys.argv[2] + '.json'))",
    "assert len(matches) == 1, matches",
    "action, comm_id = sys.argv[3], sys.argv[4]",
    "client = BlockingKernelClient(connection_file=str(matches[0]))",
    "client.load_connection_file()",
    "client.start_channels()",
    "try:",
    "    client.wait_for_ready(timeout=15)",
    "    if action == 'open':",
    "        client.shell_channel.send(client.session.msg('comm_open', {'comm_id': comm_id, 'target_name': 'mcp:toolbar_control', 'data': {}}))",
    "    elif action == 'close':",
    "        client.shell_channel.send(client.session.msg('comm_close', {'comm_id': comm_id, 'data': {}}))",
    "    expressions = {",
    "        'pid': \"__import__('os').getpid()\",",
    "        'handlerModule': \"get_ipython().kernel.comm_manager.targets['mcp:toolbar_control'].__module__\",",
    "    }",
    "    message_id = client.execute('', store_history=False, user_expressions=expressions, allow_stdin=False)",
    "    deadline = time.monotonic() + 15",
    "    while time.monotonic() < deadline:",
    "        try:",
    "            reply = client.get_shell_msg(timeout=1)",
    "        except queue.Empty:",
    "            continue",
    "        if reply.get('parent_header', {}).get('msg_id') != message_id:",
    "            continue",
    "        content = reply.get('content', {})",
    "        assert content.get('status') == 'ok', reply",
    "        values = content.get('user_expressions', {})",
    "        for name, value in values.items():",
    "            assert value.get('status') == 'ok', (name, value)",
    "        print(json.dumps({name: ast.literal_eval(value['data']['text/plain']) for name, value in values.items()}))",
    "        break",
    "    else:",
    "        raise RuntimeError('toolbar probe execute reply timed out')",
    "finally:",
    "    client.stop_channels()",
  ].join("\n");
  return JSON.parse(execFileSync(suitePython(), ["-c", probe, runtimeRoot, kernelId, action, commId], {
    encoding: "utf8",
    timeout: 40_000,
  })) as { pid: number; handlerModule: string };
}

describe.skipIf(process.env.QDEVBOT_REAL_RUNTIME_TEST !== "1")("LocalDesktopRuntimeDriver integration", () => {
  it("starts the real stack, executes its publisher in the control kernel, and refuses readiness without consent", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-real-runtime-"));
    roots.push(root);
    const projectPath = join(root, "project");
    const store = DesktopProjectStore.create(projectPath, "Runtime Integration");
    const projectShadowMarker = join(root, "project-shadow-imported.txt");
    writeFileSync(join(projectPath, "secrets.py"), [
      "from pathlib import Path",
      `Path(${JSON.stringify(projectShadowMarker)}).write_text('unsafe project import')`,
      "raise RuntimeError('Project shadow module must never load during managed runtime startup')",
      "",
    ].join("\n"));
    const registry = new DesktopStationRegistry(join(root, "stations"));
    const station = registry.createSimulated(simulatedStationControlDescriptor(), "ready");
    const experiment = store.createExperiment({ name: "Simulator", stationId: station.stationId });
    const driver = new LocalDesktopRuntimeDriver({
      pythonPath: suitePython(),
      runtimeRoot: join(root, "runtime"),
      startTimeoutMs: 60_000,
    });
    const identity = driver.getRuntimeIdentity();
    const snapshot = registry.snapshot(projectPath, station.stationId, identity);
    store.freezeExperimentStation(experiment.experimentId, snapshot.snapshotId);
    const session = store.createSession({
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      profile: "measurement",
    });
    let occupiedMcpPort: Server | null = createServer();
    await new Promise<void>((resolvePromise, reject) => {
      occupiedMcpPort!.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "EADDRINUSE") {
          occupiedMcpPort = null;
          resolvePromise();
        } else reject(error);
      });
      occupiedMcpPort!.listen(8123, "127.0.0.1", resolvePromise);
    });

    try {
      const server = await driver.startProjectServer(projectPath);
      expect(existsSync(projectShadowMarker)).toBe(false);
      expect(server.url).toMatch(/^http:\/\/localhost:\d+\/lab\?token=/);
      const jupyterPage = await fetch(server.url);
      expect(jupyterPage.ok).toBe(true);
      expect(jupyterPage.headers.get("content-security-policy")).toContain(
        "frame-ancestors 'self' vscode-file://vscode-app vscode-webview: https://*.vscode-cdn.net",
      );

      const analysis = await driver.startKernel(projectPath, experiment.experimentId, "analysis");
      expect(analysis.kernelId).toEqual(expect.any(String));
      await driver.stopKernel(analysis.kernelId);

      const control = await driver.startKernel(
        projectPath,
        experiment.experimentId,
        "control",
        snapshot.snapshotId,
      );
      expect(existsSync(projectShadowMarker)).toBe(false);
      const endpoint = await driver.bindInstrMcp(control.kernelId, snapshot.snapshotId);
      const health = await driver.checkStation({
        projectId: store.getProject().projectId,
        experimentId: experiment.experimentId,
        sessionId: session.sessionId,
        stationSnapshotId: snapshot.snapshotId,
      });
      const outputDirectory = join(projectPath, "data", experiment.experimentId);
      mkdirSync(outputDirectory, { recursive: true });
      const outputContent = "gate_x,gate_y,current\n0,0,1\n1,0,2\n0,1,3\n1,1,4\n";
      writeFileSync(join(outputDirectory, "map.csv"), outputContent);
      const publishPayload = {
        measurements: [{
          measurementId: "real-map",
          completed: 4,
          total: 4,
          unit: "points",
          status: "completed",
          series: { current: [{ x: 0, y: 1 }, { x: 1, y: 2 }] },
          map: {
            xChannel: "gate_x",
            yChannel: "gate_y",
            valueChannel: "current",
            width: 2,
            height: 2,
            values: [1, 2, 3, 4],
          },
        }],
        outputs: [{
          outputId: "real-map-csv-v1",
          measurementId: "real-map",
          relativePath: `data/${experiment.experimentId}/map.csv`,
          sourceKind: "qdevbot",
        }],
      };
      const publisherProbe = [
        "import json, pathlib, queue, sys, time",
        "from jupyter_client import BlockingKernelClient",
        "matches = list(pathlib.Path(sys.argv[1]).glob('**/kernel-' + sys.argv[2] + '.json'))",
        "assert len(matches) == 1, matches",
        "payload = json.loads(sys.argv[3])",
        "client = BlockingKernelClient(connection_file=str(matches[0]))",
        "client.load_connection_file()",
        "client.start_channels()",
        "try:",
        "    client.wait_for_ready(timeout=15)",
        "    message_id = client.execute(\"os = 'user value'; qdevbot_publish_observability(\" + repr(payload) + ')', store_history=False, allow_stdin=False)",
        "    deadline = time.monotonic() + 15",
        "    while time.monotonic() < deadline:",
        "        try:",
        "            reply = client.get_shell_msg(timeout=1)",
        "        except queue.Empty:",
        "            continue",
        "        if reply.get('parent_header', {}).get('msg_id') != message_id:",
        "            continue",
        "        assert reply.get('header', {}).get('msg_type') == 'execute_reply', reply",
        "        assert reply.get('content', {}).get('status') == 'ok', reply",
        "        break",
        "    else:",
        "        raise RuntimeError('publisher execute reply timed out')",
        "finally:",
        "    client.stop_channels()",
      ].join("\n");
      execFileSync(suitePython(), [
        "-c",
        publisherProbe,
        join(root, "runtime"),
        control.kernelId,
        JSON.stringify(publishPayload),
      ], { timeout: 40_000 });
      const live = await driver.readLiveObservability(snapshot.snapshotId);
      expect(existsSync(join(projectPath, "data", experiment.experimentId, "qcodes.db"))).toBe(true);

      expect(endpoint).toEqual({
        url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/),
        transport: "http",
        local: true,
      });
      expect(endpoint?.url).not.toBe("http://127.0.0.1:8123/mcp");
      expect(health).toMatchObject({
        endpointStatus: "reachable",
        failures: ["InstrMCP consent frontend is not attested for the active control kernel."],
        instruments: [expect.objectContaining({
          id: "demo_gate",
          status: "healthy",
          limits: { "dac1.min": -1, "dac1.max": 1 },
        })],
      });
      expect(health.instruments.map((instrument) => instrument.id)).toEqual(["demo_gate"]);
      expect(live).toMatchObject({
        checkedAt: expect.any(String),
        readings: [{ instrumentId: "demo_gate", values: { dac1: 0 } }],
        consentEvents: [],
        measurements: [{
          measurementId: "real-map",
          completed: 4,
          total: 4,
          status: "completed",
          series: { current: [{ x: 0, y: 1 }, { x: 1, y: 2 }] },
          map: { width: 2, height: 2, values: [1, 2, 3, 4] },
        }],
        outputs: [{
          outputId: "real-map-csv-v1",
          measurementId: "real-map",
          relativePath: `data/${experiment.experimentId}/map.csv`,
          sourceKind: "qdevbot",
          contentSha256: createHash("sha256").update(outputContent).digest("hex"),
        }],
      });

      // The port handed to the agent is the socket the control kernel's
      // InstrMCP actually listens on.
      const mcpPort = Number(new URL(endpoint!.url).port);
      const kernelPid = runKernelToolbarProbe(join(root, "runtime"), control.kernelId, "inspect", "").pid;
      if (process.platform === "win32" || process.platform === "darwin") {
        expect(listeningPids(mcpPort)).toEqual([kernelPid]);
      }

      // A headless client stands in for the JupyterLab consent toolbar. The
      // attestation it produces is InstrMCP's own: one writer, native shape,
      // this launch's nonce, and it follows the toolbar across a reattach.
      const runtimeState = driver as unknown as {
        mcp: { callUnfiltered(toolName: string, input: Record<string, unknown>): Promise<unknown> };
        controlBinding: { frontendAttestationNonce: string };
      };
      const frontendNonce = runtimeState.controlBinding.frontendAttestationNonce;
      const readFrontend = async (): Promise<{ repr: string }> => unwrapMCPResult(await runtimeState.mcp.callUnfiltered(
        "notebook_read_variable",
        { name: "qdevbot_instrmcp_frontend", detailed: true },
      )) as { repr: string };
      const toolbarCommId = randomUUID().replaceAll("-", "");
      const opened = runKernelToolbarProbe(join(root, "runtime"), control.kernelId, "open", toolbarCommId);
      expect(opened.handlerModule).toBe("instrmcp.servers.jupyter_qcodes.jupyter_mcp_extension");
      const firstRead = await readFrontend();
      const secondRead = await readFrontend();
      for (const read of [firstRead, secondRead]) {
        expect(matchesFrontendAttestation(read, frontendNonce)).toBe(true);
        expect(read.repr).toContain(`'nonce': '${frontendNonce}'`);
        expect(read.repr).toContain("'package': {'name': 'instrmcp'");
        expect(read.repr).not.toContain("stationSnapshotId");
      }
      expect(secondRead.repr).toBe(firstRead.repr);
      runKernelToolbarProbe(join(root, "runtime"), control.kernelId, "close", toolbarCommId);
      const closedRead = await readFrontend();
      expect(closedRead.repr).toContain("'connected': False");
      expect(matchesFrontendAttestation(closedRead, frontendNonce)).toBe(false);
      runKernelToolbarProbe(join(root, "runtime"), control.kernelId, "open", randomUUID().replaceAll("-", ""));
      expect(matchesFrontendAttestation(await readFrontend(), frontendNonce)).toBe(true);

      await driver.stopKernel(control.kernelId);
      await expect(driver.requestEmergencyStop(snapshot.snapshotId, {
        operationId: "runtime-smoke-emergency",
        reason: "prove the provider does not depend on the kernel",
      })).resolves.toMatchObject({ finalReadbacks: { "demo_gate.dac1": 0 } });
      await driver.stopProjectServer();

      const restartedDesktop = new LocalDesktopRuntimeDriver({
        projectPath,
        pythonPath: suitePython(),
        runtimeRoot: join(root, "runtime-restarted"),
      });
      await expect(restartedDesktop.verifySafetyState(snapshot.snapshotId)).resolves.toEqual({
        safe: true,
        failedInstruments: [],
        readbacks: { "demo_gate.dac1": 0 },
      });
      await restartedDesktop.stopProjectServer();
    } finally {
      await driver.stopProjectServer();
      if (occupiedMcpPort) {
        await new Promise<void>((resolvePromise, reject) => occupiedMcpPort!.close((error) => (
          error ? reject(error) : resolvePromise()
        )));
      }
    }
  }, 90_000);
});
