import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { CDPSession, Frame, Page } from "@playwright/test";
import Database from "better-sqlite3";
import { PRIMARY_FRAME_SELECTOR, PRIMARY_MOUNT_SELECTOR, PRIMARY_ROOT_SELECTOR, discoverPrimaryWorkbenchFrame } from "../desktop-release/support/frame-discovery.js";
import { startHeldProviderEndpoint } from "../desktop-release/support/held-provider-endpoint.js";
import { readIsolatedOperationLedger, terminalSafetyOperationsSince } from "../desktop-release/support/native-faults.js";
import { NATIVE_SAFETY_SELECTORS, assertNormalMonacoIsInert } from "../desktop-release/support/primary-workbench.js";
import { ensureActiveTutorialControl } from "../desktop-release/support/tutorial-journey.js";
import { suiteEnvironment } from "../desktop/suite-python.js";
import { killPreparedExtensionHost, launchPreparedSecondary, preparedCodeOssGlobalStorageDatabase, test, expect } from "./support/prepared-codeoss.js";

function cspDirectives(content: string): Map<string, string[]> {
  return new Map(content.split(";").map((part) => part.trim()).filter(Boolean).map((part) => {
    const [name, ...values] = part.split(/\s+/);
    return [name, values];
  }));
}

type BridgeRecord = {
  direction: "acquired" | "inbound" | "outbound";
  documentId: string;
  at: number;
  message?: unknown;
  frameUrl: string;
};

type Random32Candidate = {
  bytes: Uint8Array;
  frameUrl: string;
  outer: boolean;
};

type RunnerBridgeEvidence = {
  page: Page;
  records: BridgeRecord[];
  random32Candidates: Random32Candidate[];
  recordQueueName: string;
  randomBindingName: string;
  session: CDPSession;
  activeFrame?: Frame;
  transportError?: Error;
};

type DesktopProbeRequest = {
  schemaVersion: "1.0.0";
  requestId: string;
  sessionId: null;
  method: string;
  payload: Record<string, unknown>;
};

type BridgeRotationCause = "reload" | "webview-crash" | "extension-host-recovery";

function isProductWindow(page: Page): boolean {
  try {
    return new URL(page.url()).protocol !== "devtools:";
  } catch {
    return true;
  }
}

type BridgeLifecycle = {
  generation: number;
  capabilityCommitmentSha256: string;
  state: "attached" | "rotated";
  cause: "initial" | BridgeRotationCause;
  retired?: {
    generation: number;
    capabilityCommitmentSha256: string;
    rejectionCode: "STALE_BRIDGE_GENERATION";
    rejectedPendingCorrelationSha256: string[];
  };
};

function configRequest(requestId: string): DesktopProbeRequest {
  return { schemaVersion: "1.0.0", requestId, sessionId: null, method: "config.get", payload: {} };
}

function saveProviderRequest(requestId: string, baseUrl: string): DesktopProbeRequest {
  return {
    schemaVersion: "1.0.0",
    requestId,
    sessionId: null,
    method: "config.saveProvider",
    payload: {
      provider: "qdb-openai-bridge-fixture",
      baseUrl,
      apiKey: "qdb-fixture-credential-never-export",
      defaultModel: "qdb-bridge-model",
      thinkingLevel: "xhigh",
    },
  };
}

function verifyProviderRequest(requestId: string): DesktopProbeRequest {
  return {
    schemaVersion: "1.0.0",
    requestId,
    sessionId: null,
    method: "config.verifyProvider",
    payload: { provider: "qdb-openai-bridge-fixture" },
  };
}

async function installRunnerBridgeRecorder(page: Page): Promise<RunnerBridgeEvidence> {
  const suffix = randomBytes(16).toString("hex");
  const recordQueueName = `__qdevbotRunnerBridgeRecords_${suffix}`;
  const randomBindingName = `__qdevbotRunnerRandom32_${suffix}`;
  const session = await page.context().newCDPSession(page);
  const evidence: RunnerBridgeEvidence = {
    page,
    records: [],
    random32Candidates: [],
    recordQueueName,
    randomBindingName,
    session,
  };
  session.on("Runtime.bindingCalled", (event: { name: string; payload: string }) => {
    if (event.name !== randomBindingName) return;
    try {
      const bytes = JSON.parse(event.payload) as unknown;
      if (!Array.isArray(bytes) || bytes.length !== 32 || bytes.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) {
        throw new Error("Runner bridge recorder received malformed random bytes");
      }
      evidence.random32Candidates.push({ bytes: Uint8Array.from(bytes), frameUrl: page.url(), outer: true });
    } catch (error) {
      evidence.transportError = error instanceof Error ? error : new Error(String(error));
    }
  });
  await session.send("Runtime.enable");
  // A raw CDP binding stays on the main renderer target. Unlike
  // page.exposeBinding(), it does not inject into stale Code OSS OOPIFs.
  await session.send("Runtime.addBinding", { name: randomBindingName });
  await page.addInitScript(({ queueName, randomName }) => {
    const scope = globalThis as typeof globalThis & {
      acquireVsCodeApi?: () => { postMessage(message: unknown): void; getState(): unknown; setState(state: unknown): unknown };
      __qdevbotRunnerBridgeProbe?: {
        documentId: string;
        acquired: number;
        api?: { postMessage(message: unknown): void; getState(): unknown; setState(state: unknown): unknown };
      };
      [key: string]: unknown;
    };
    const records: Array<Omit<BridgeRecord, "frameUrl">> = [];
    Object.defineProperty(scope, queueName, { configurable: true, value: records });
    const originalGetRandomValues = crypto.getRandomValues.bind(crypto);
    Object.defineProperty(crypto, "getRandomValues", {
      configurable: true,
      value<T extends ArrayBufferView | null>(array: T): T {
        const result = originalGetRandomValues(array);
        if (scope.top === scope && result instanceof Uint8Array && result.byteLength === 32) {
          const binding = scope[randomName];
          if (typeof binding === "function") (binding as (value: string) => void)(JSON.stringify(Array.from(result)));
        }
        return result;
      },
    });
    const documentId = crypto.randomUUID();
    const probe = { documentId, acquired: 0 } as NonNullable<typeof scope.__qdevbotRunnerBridgeProbe>;
    scope.__qdevbotRunnerBridgeProbe = probe;
    const emit = (direction: BridgeRecord["direction"], message?: unknown): void => {
      const record = { direction, documentId, at: performance.now(), ...(message === undefined ? {} : { message }) };
      records.push(record);
    };
    const nativeAddEventListener = scope.addEventListener.bind(scope);
    let messageObserverInstalled = false;
    scope.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
      if (type === "message" && !messageObserverInstalled) {
        messageObserverInstalled = true;
        nativeAddEventListener("message", (event) => emit("inbound", (event as MessageEvent).data), { capture: true });
      }
      nativeAddEventListener(type, listener, options);
    }) as typeof scope.addEventListener;
    const wrapAcquire = (acquire: NonNullable<typeof scope.acquireVsCodeApi>) => () => {
      const raw = acquire();
      probe.acquired += 1;
      emit("acquired");
      const wrapped = {
        postMessage(message: unknown): void {
          emit("outbound", message);
          raw.postMessage(message);
        },
        getState(): unknown { return raw.getState(); },
        setState(state: unknown): unknown { return raw.setState(state); },
      };
      probe.api = wrapped;
      return wrapped;
    };
    let acquire = scope.acquireVsCodeApi;
    if (typeof acquire === "function") acquire = wrapAcquire(acquire);
    Object.defineProperty(scope, "acquireVsCodeApi", {
      configurable: true,
      get: () => acquire,
      set: (value: unknown) => { acquire = typeof value === "function" ? wrapAcquire(value as NonNullable<typeof scope.acquireVsCodeApi>) : undefined; },
    });
  }, { queueName: recordQueueName, randomName: randomBindingName });
  return evidence;
}

async function refreshRunnerBridgeEvidence(evidence: RunnerBridgeEvidence): Promise<void> {
  if (evidence.transportError) throw evidence.transportError;
  const frames = [evidence.page.mainFrame(), evidence.activeFrame].filter((frame): frame is Frame => Boolean(frame));
  for (const frame of frames) {
    if (frame.isDetached()) continue;
    const records = await frame.evaluate((queueName) => {
      const queue = (globalThis as typeof globalThis & { [key: string]: unknown })[queueName];
      return Array.isArray(queue) ? queue.splice(0, queue.length) as Array<Omit<BridgeRecord, "frameUrl">> : [];
    }, evidence.recordQueueName);
    evidence.records.push(...records.map((record) => ({ ...record, frameUrl: frame.url() })));
  }
  if (evidence.transportError) throw evidence.transportError;
}

async function uninstallRunnerBridgeRecorder(evidence: RunnerBridgeEvidence): Promise<void> {
  await evidence.session.detach().catch(() => undefined);
}

async function bridgeDocument(evidence: RunnerBridgeEvidence, frame: Frame): Promise<{ documentId: string; acquired: number }> {
  evidence.activeFrame = frame;
  await refreshRunnerBridgeEvidence(evidence);
  return await frame.evaluate(() => {
    const probe = (globalThis as typeof globalThis & {
      __qdevbotRunnerBridgeProbe?: { documentId: string; acquired: number };
    }).__qdevbotRunnerBridgeProbe;
    if (!probe) throw new Error("Runner bridge recorder did not initialize in the real WebApp frame");
    return { documentId: probe.documentId, acquired: probe.acquired };
  });
}

async function postRunnerRequests(evidence: RunnerBridgeEvidence, frame: Frame, requests: DesktopProbeRequest[], reload = false): Promise<void> {
  await frame.evaluate(({ requests: values, reload: shouldReload }) => {
    const probe = (globalThis as typeof globalThis & {
      __qdevbotRunnerBridgeProbe?: {
        acquired: number;
        api?: { postMessage(message: unknown): void };
      };
    }).__qdevbotRunnerBridgeProbe;
    if (!probe?.api || probe.acquired !== 1) throw new Error("Real WebApp did not acquire exactly one VS Code API handle");
    for (const request of values) probe.api.postMessage({ channel: "desktop-request", request });
    if (shouldReload) location.reload();
  }, { requests, reload }).catch((error) => {
    if (!reload || !/detached|destroyed|navigation/i.test(String(error))) throw error;
  });
  await refreshRunnerBridgeEvidence(evidence);
}

function outgoingRequestId(record: BridgeRecord): string | null {
  const value = record.message as { channel?: unknown; request?: { requestId?: unknown } } | undefined;
  return record.direction === "outbound" && value?.channel === "desktop-request" && typeof value.request?.requestId === "string"
    ? value.request.requestId
    : null;
}

function incomingResponseId(record: BridgeRecord): string | null {
  const value = record.message as { channel?: unknown; response?: { requestId?: unknown } } | undefined;
  return record.direction === "inbound" && value?.channel === "desktop-response" && typeof value.response?.requestId === "string"
    ? value.response.requestId
    : null;
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function windowsCmdLiteral(value: string): string {
  if (/[\r\n"]/.test(value)) throw new Error(`Unsafe Windows command literal: ${value}`);
  return `"${value}"`;
}

function hasExactKeys(value: object, expected: readonly string[]): boolean {
  return JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...expected].sort());
}

function bridgeLifecycle(record: BridgeRecord): BridgeLifecycle | null {
  const value = record.message as { channel?: unknown; lifecycle?: Partial<BridgeLifecycle> } | undefined;
  if (record.direction !== "inbound" || value?.channel !== "qdevbot-bridge-lifecycle") return null;
  const lifecycle = value.lifecycle;
  if (
    !lifecycle
    || !Number.isSafeInteger(lifecycle.generation)
    || (lifecycle.generation ?? 0) < 1
    || !/^[a-f0-9]{64}$/.test(String(lifecycle.capabilityCommitmentSha256))
    || !["attached", "rotated"].includes(String(lifecycle.state))
    || !["initial", "reload", "webview-crash", "extension-host-recovery"].includes(String(lifecycle.cause))
  ) throw new Error("Prepared host emitted a malformed bridge lifecycle record");
  if (lifecycle.cause === "initial") {
    if (!hasExactKeys(lifecycle, ["generation", "capabilityCommitmentSha256", "state", "cause"])) {
      throw new Error("Initial bridge lifecycle must use the exact nonsecret operational shape");
    }
  } else {
    const retired = lifecycle.retired;
    if (
      !hasExactKeys(lifecycle, ["generation", "capabilityCommitmentSha256", "state", "cause", "retired"])
      || !retired
      || !hasExactKeys(retired, ["generation", "capabilityCommitmentSha256", "rejectionCode", "rejectedPendingCorrelationSha256"])
      || !Number.isSafeInteger(retired.generation)
      || retired.generation! < 1
      || !/^[a-f0-9]{64}$/.test(String(retired.capabilityCommitmentSha256))
      || retired.rejectionCode !== "STALE_BRIDGE_GENERATION"
      || !Array.isArray(retired.rejectedPendingCorrelationSha256)
      || retired.rejectedPendingCorrelationSha256.some((digest) => !/^[a-f0-9]{64}$/.test(digest))
    ) throw new Error("Prepared host emitted an incomplete retired bridge lifecycle record");
  }
  return lifecycle as BridgeLifecycle;
}

async function waitForLifecycle(
  evidence: RunnerBridgeEvidence,
  cause: BridgeLifecycle["cause"],
  afterGeneration = 0,
): Promise<{ lifecycle: BridgeLifecycle; record: BridgeRecord }> {
  await expect.poll(async () => {
    await refreshRunnerBridgeEvidence(evidence);
    return evidence.records.filter((record) => {
      const lifecycle = bridgeLifecycle(record);
      return lifecycle?.cause === cause && lifecycle.generation > afterGeneration;
    }).length;
  }, { timeout: 90_000 }).toBe(1);
  const record = evidence.records.find((candidate) => {
    const lifecycle = bridgeLifecycle(candidate);
    return lifecycle?.cause === cause && lifecycle.generation > afterGeneration;
  });
  if (!record) throw new Error(`Missing ${cause} bridge lifecycle record`);
  return { lifecycle: bridgeLifecycle(record)!, record };
}

async function waitForAnyLifecycle(evidence: RunnerBridgeEvidence): Promise<{ lifecycle: BridgeLifecycle; record: BridgeRecord }> {
  await expect.poll(async () => {
    await refreshRunnerBridgeEvidence(evidence);
    return evidence.records.filter((record) => bridgeLifecycle(record) !== null).length;
  }, { timeout: 90_000 }).toBe(1);
  const record = evidence.records.find((candidate) => bridgeLifecycle(candidate) !== null);
  if (!record) throw new Error("Missing initial observable bridge lifecycle record");
  return { lifecycle: bridgeLifecycle(record)!, record };
}

async function waitForSuccessfulResponse(evidence: RunnerBridgeEvidence, requestId: string): Promise<BridgeRecord> {
  await expect.poll(async () => {
    await refreshRunnerBridgeEvidence(evidence);
    return evidence.records.filter((record) => incomingResponseId(record) === requestId).length;
  }).toBe(1);
  const record = evidence.records.find((candidate) => incomingResponseId(candidate) === requestId);
  const value = record?.message as { channel?: unknown; response?: { ok?: unknown; payload?: unknown } } | undefined;
  expect(value?.channel).toBe("desktop-response");
  expect(value?.response?.ok, `Desktop response failed: ${JSON.stringify(value?.response)}`).toBe(true);
  expect(value?.response?.payload).toBeDefined();
  return record!;
}

function successfulPayload<T>(record: BridgeRecord): T {
  const value = record.message as { channel?: unknown; response?: { ok?: unknown; payload?: unknown } } | undefined;
  if (value?.channel !== "desktop-response" || value.response?.ok !== true) {
    throw new Error("Expected a successful Desktop response record");
  }
  return value.response.payload as T;
}

async function matchedOuterCapability(
  evidence: RunnerBridgeEvidence,
  lifecycle: BridgeLifecycle,
): Promise<Uint8Array> {
  await expect.poll(async () => {
    await refreshRunnerBridgeEvidence(evidence);
    return evidence.random32Candidates.filter((candidate) => (
      candidate.outer && sha256(candidate.bytes) === lifecycle.capabilityCommitmentSha256
    )).length;
  }).toBe(1);
  return evidence.random32Candidates.find((candidate) => (
    candidate.outer && sha256(candidate.bytes) === lifecycle.capabilityCommitmentSha256
  ))!.bytes;
}

function expectCapabilityAbsent(capabilities: Uint8Array[], corpus: unknown): void {
  const text = typeof corpus === "string" ? corpus : JSON.stringify(corpus);
  const compact = text.replace(/\s+/g, "");
  for (const capability of capabilities) {
    const encoded = [
      Buffer.from(capability).toString("hex"),
      Buffer.from(capability).toString("base64"),
      Buffer.from(capability).toString("base64url"),
      JSON.stringify(Array.from(capability)),
    ];
    for (const representation of encoded) {
      expect(
        text.includes(representation) || (representation.startsWith("[") && compact.includes(representation)),
        "a raw bridge capability representation leaked into the observable corpus",
      ).toBe(false);
    }
  }
}

function assertRotationLifecycle(
  previous: BridgeLifecycle,
  current: BridgeLifecycle,
  cause: BridgeRotationCause,
  pendingRequestId: string,
): void {
  expect(current.cause).toBe(cause);
  expect(current.state).toBe("rotated");
  expect(current.generation).toBe(previous.generation + 1);
  expect(current.capabilityCommitmentSha256).not.toBe(previous.capabilityCommitmentSha256);
  expect(current.retired).toEqual(expect.objectContaining({
    generation: previous.generation,
    capabilityCommitmentSha256: previous.capabilityCommitmentSha256,
    rejectionCode: "STALE_BRIDGE_GENERATION",
  }));
  expect(current.retired!.rejectedPendingCorrelationSha256).toContain(sha256(pendingRequestId));
}

function staleResponse(record: BridgeRecord, requestId: string): boolean {
  const value = record.message as {
    channel?: unknown;
    response?: { requestId?: unknown; ok?: unknown; error?: { code?: unknown } };
  } | undefined;
  return record.direction === "inbound"
    && value?.channel === "desktop-response"
    && value.response?.requestId === requestId
    && value.response.ok === false
    && value.response.error?.code === "STALE_BRIDGE_GENERATION";
}

function isPriorityBridgeFailure(record: BridgeRecord): boolean {
  const value = record.message as {
    channel?: unknown;
    diagnostics?: { phase?: unknown };
    event?: { eventType?: unknown };
  } | undefined;
  return record.direction === "inbound" && (
    (value?.channel === "adapter-diagnostics" && ["failed", "restarting", "stopped"].includes(String(value.diagnostics?.phase)))
    || (value?.channel === "desktop-event" && value.event?.eventType === "runtime.failed")
  );
}

test("WB-MAC-CHROME-FIX-01 exposes a drag region without making safety buttons draggable", async ({ codeossWindow }) => {
  const chrome = codeossWindow.locator("[data-qdevbot-safety-chrome]");
  // First test in the file: it pays the Workbench cold start, like every other
  // startup-dependent first wait in this suite.
  await expect(chrome).toBeVisible({ timeout: 90_000 });
  if (process.platform === "darwin") {
    await expect(chrome).toHaveCSS("-webkit-app-region", "drag");
    await expect(chrome).toHaveCSS("padding-left", "84px");
    await expect(chrome).not.toHaveAttribute("data-qdevbot-window-controls", "overlay");
    for (const selector of ["[data-qdevbot-advanced-terminal]", NATIVE_SAFETY_SELECTORS.stop, NATIVE_SAFETY_SELECTORS.estop]) {
      await expect(codeossWindow.locator(selector)).toHaveCSS("-webkit-app-region", "no-drag");
    }
  } else {
    await expect(chrome).not.toHaveAttribute("data-qdevbot-macos-titlebar", "true");
  }
});

test("WB-SAFETY-HINT-FIX-01 visibly explains disabled safety actions on hover", async ({ codeossWindow }) => {
  await expect(codeossWindow.locator(NATIVE_SAFETY_SELECTORS.state)).toHaveAttribute("data-qdevbot-safety-state", "idle", { timeout: 90_000 });
  for (const selector of [NATIVE_SAFETY_SELECTORS.stop, NATIVE_SAFETY_SELECTORS.estop]) {
    const button = codeossWindow.locator(selector);
    await expect(button).toBeDisabled();
    await expect(button).toHaveCSS("cursor", "not-allowed");
    await button.hover({ force: true });
    const hint = codeossWindow.getByRole("tooltip");
    await expect(hint).toBeVisible();
    await expect(hint).toHaveText("No Experiment holds control");
    await expect(hint).toHaveCSS("pointer-events", "none");
    await expect(button).toBeDisabled();
    // Keep this hover transition in the native Workbench document. A raw
    // main-frame mouse coordinate over the separate Webview is not its input.
    await codeossWindow.locator("[data-qdevbot-advanced-terminal]").hover();
    await expect(hint).not.toBeVisible();
  }
});

test.describe.serial("real prepared Code OSS 1.96.2 behavioral fixture", () => {
  test("WB-FIX-PREP-01 launches the compiled 2.6GB pinned tree on actual Electron 32.2.6", async ({ codeossApp, codeossWindow, preparedTree }) => {
    expect(await codeossApp.evaluate(() => process.versions.electron)).toBe("32.2.6");
    expect(await codeossApp.evaluate(({ app }) => app.getAppPath())).toBe(preparedTree);
    const product = JSON.parse(readFileSync(join(preparedTree, "product.json"), "utf8"));
    const prepared = JSON.parse(readFileSync(join(preparedTree, "..", "PREPARED.json"), "utf8"));
    expect(prepared.commit).toBe("fabdb6a30b49f79a7aba0f2ad9df9b399473380f");
    expect(product).toMatchObject({ applicationName: "qdevbot-desktop", nameLong: "QDevBot Desktop" });
    await expect(codeossWindow).toHaveTitle(/QDevBot Desktop/, { timeout: 90_000 });
  });

  test("WB-FIX-MOUNT-01 proves upstream mountTo overwrites only the inner slot ID", async ({ codeossWindow }) => {
    const root = codeossWindow.locator(PRIMARY_ROOT_SELECTOR);
    await expect(root).toHaveCount(1);
    const outerIdentity = await root.evaluate((node) => ({ id: node.id, marker: node.getAttribute("data-qdevbot-primary-workbench") }));
    const slot = root.locator(PRIMARY_MOUNT_SELECTOR);
    const frameElement = root.locator(PRIMARY_FRAME_SELECTOR);
    await expect(slot).toHaveCount(1);
    // A cold Windows pipe-helper attestation can consume most of the normal
    // startup budget under Defender load; the oracle still requires the real frame.
    await discoverPrimaryWorkbenchFrame(codeossWindow, { timeoutMs: 180_000 });
    await expect(frameElement).toHaveCount(1);
    const slotId = await slot.getAttribute("id");
    expect(slotId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(slotId).toBe(await frameElement.getAttribute("name"));
    expect(slotId).not.toBe(outerIdentity.id);
    expect(await root.evaluate((node) => ({ id: node.id, marker: node.getAttribute("data-qdevbot-primary-workbench") }))).toEqual(outerIdentity);
  });

  test("WB-FIX-IVW-01 keeps the genuine internal webview in body root → slot → iframe ancestry only", async ({ codeossWindow }) => {
    const root = codeossWindow.locator(PRIMARY_ROOT_SELECTOR);
    const frame = await discoverPrimaryWorkbenchFrame(codeossWindow, { timeoutMs: 90_000 });
    expect(frame.url()).toMatch(/^vscode-webview:/);
    await expect(root.locator(`:scope > ${PRIMARY_MOUNT_SELECTOR.replace(/^:scope\s*>\s*/, "")} > iframe.webview`)).toHaveCount(1);
    await expect(codeossWindow.locator(".monaco-workbench [data-qdevbot-primary-workbench], .monaco-workbench [data-qdevbot-webview-mount]")).toHaveCount(0);
  });

  test("WB-FIX-SKEL-01 records branded skeleton paint before asynchronous Workbench startup", async ({ codeossWindow }) => {
    const evidence = await codeossWindow.evaluate(() => ({
      state: document.querySelector("#qdevbot-primary-workbench")?.getAttribute("data-qdevbot-state"),
      skeleton: performance.getEntriesByName("qdevbot-skeleton-painted")[0]?.startTime,
      startup: performance.getEntriesByName("qdevbot-workbench-startup")[0]?.startTime,
      stockSplash: [...document.querySelectorAll(".monaco-workbench .part.editor, .monaco-workbench .welcomePage")]
        .filter((element) => element.getClientRects().length > 0).length,
    }));
    expect(typeof evidence.skeleton, "host must expose runner-observable first-frame evidence").toBe("number");
    expect(typeof evidence.startup, "host must expose runner-observable startup evidence").toBe("number");
    expect(evidence.skeleton!).toBeLessThan(evidence.startup!);
    expect(evidence.stockSplash).toBe(0);
    expect(evidence.state).toMatch(/^(?:skeleton|live|fatal)$/);
  });

  test("WB-FIX-STOCK-01 blocks the real command service, menu, cold argv, and seeded stock restore", async ({ codeossApp, codeossWindow, codeossHome, preparedTree }) => {
    const forbiddenFile = join(codeossHome, "argv-corpus", "forbidden.txt");
    const coldArgv = launchPreparedSecondary(preparedTree, codeossHome, [
      forbiddenFile,
      join(codeossHome, "argv-corpus", "forbidden.code-workspace"),
      "--goto", `${forbiddenFile}:1:1`,
      "--profile", "Forbidden",
    ]);
    expect(coldArgv.status, `secondary cold argv stderr: ${coldArgv.stderr}`).toBe(0);
    const extensionInjection = launchPreparedSecondary(preparedTree, codeossHome, [
      "--extensions-dir", join(codeossHome, "argv-corpus", "extensions"),
    ]);
    expect(extensionInjection.status).toBe(64);
    expect(extensionInjection.stderr).toContain("does not permit extension injection or mutation: --extensions-dir");
    await assertNormalMonacoIsInert(codeossWindow);
    const modifier = process.platform === "win32" ? "Control" : "Meta";
    for (const sequence of [
      ["F1"], [`${modifier}+Shift+P`], [`${modifier}+P`], [`${modifier}+B`], [`${modifier}+J`],
      [`${modifier}+Shift+E`], [`${modifier}+Shift+X`], [`${modifier}+O`],
      [`${modifier}+K`, `${modifier}+S`], [`${modifier}+K`, `${modifier}+T`],
    ]) {
      await codeossWindow.keyboard.press("Escape");
      for (const key of sequence) await codeossWindow.keyboard.press(key);
      await expect(codeossWindow.locator(".quick-input-widget:visible, .monaco-workbench .sidebar:visible, .monaco-workbench .panel:visible")).toHaveCount(0);
      await expect(codeossWindow.locator(PRIMARY_ROOT_SELECTOR)).toBeVisible();
    }
    const menu = await codeossApp.evaluate(({ Menu }) => {
      type MenuItem = NonNullable<ReturnType<typeof Menu.getApplicationMenu>>["items"][number];
      const flatten = (items: MenuItem[]): string[] => items.flatMap((item) => [
        ...(item.type === "separator" ? [] : [item.label]),
        ...(item.submenu ? flatten(item.submenu.items) : []),
      ]);
      return flatten(Menu.getApplicationMenu()?.items ?? []);
    });
    for (const required of ["Home", "Stations", "Settings", "Close Window", "Stop Experiment", "Emergency Stop", "Advanced Terminal", "Zoom In", "Zoom Out", "Reset Zoom", "Quit QDevBot Desktop"]) {
      expect(menu.filter((label) => label === required)).toHaveLength(1);
    }
    expect(menu.join("\n")).not.toMatch(/Open (?:File|Folder|Workspace)|Profiles|Extensions|Command Palette|Developer|Tasks|^Run$|^Go$|^View$/m);
    const argvWindows = codeossApp.windows().filter(isProductWindow);
    expect(argvWindows.length, "the original product window must remain open after secondary argv delivery").toBeGreaterThan(0);
    for (const window of argvWindows) {
      await expect(window.locator(PRIMARY_ROOT_SELECTOR)).toBeVisible();
      await assertNormalMonacoIsInert(window);
      await expect(window.locator('.monaco-workbench [title*="forbidden.txt"], .monaco-workbench [title*="forbidden.code-workspace"]')).toHaveCount(0);
      await expect(window.locator(".monaco-workbench .editor-instance:visible, .monaco-workbench .welcomePage:visible, .monaco-workbench .panel:visible")).toHaveCount(0);
    }
    for (const window of argvWindows) {
      if (window !== codeossWindow) await window.close();
    }
    await expect.poll(() => codeossApp.windows().filter(isProductWindow).length).toBe(1);
    const state = new Database(preparedCodeOssGlobalStorageDatabase(codeossHome), { readonly: true });
    try {
      const restored = state.prepare("SELECT key FROM ItemTable WHERE key=?")
        .get("qdevbot.primaryWorkbench.restore");
      expect(restored, "legacy qdevbot.workspace restore must be consumed rather than retained for stock restore").toBeUndefined();
    } finally {
      state.close();
    }
  });

  test("WB-FIX-BRIDGE-01 generates real attach/request/detach/stale-generation/priority-failure evidence without replay", async ({ codeossApp, codeossWindow, codeossHome }) => {
    const endpoint = await startHeldProviderEndpoint();
    let evidence: RunnerBridgeEvidence | undefined;
    try {
      evidence = await installRunnerBridgeRecorder(codeossWindow);
      const { records } = evidence;
      await codeossWindow.reload({ waitUntil: "domcontentloaded" });
      let frame = await discoverPrimaryWorkbenchFrame(codeossWindow, { timeoutMs: 90_000 });
      let document = await bridgeDocument(evidence, frame);
      expect(document.acquired, "real WebApp must acquire exactly one prepared-host API handle").toBe(1);
      await expect.poll(async () => {
        await refreshRunnerBridgeEvidence(evidence!);
        return records.filter((record) => record.documentId === document.documentId && record.direction === "acquired").length;
      }).toBe(1);
      await expect.poll(async () => {
        await refreshRunnerBridgeEvidence(evidence!);
        return records.filter((record) => {
          const message = record.message as { channel?: unknown } | undefined;
          return record.documentId === document.documentId && record.direction === "outbound" && message?.channel === "webview-ready";
        }).length;
      }).toBe(1);

      let observed = await waitForAnyLifecycle(evidence);
      expect(observed.lifecycle).toMatchObject({ cause: "initial", state: "attached" });
      expect(observed.record.documentId).toBe(document.documentId);
      const capabilities = [await matchedOuterCapability(evidence, observed.lifecycle)];

      const configureRequestId = `runner-configure-${Date.now()}`;
      await postRunnerRequests(evidence, frame, [saveProviderRequest(configureRequestId, endpoint.baseUrl)]);
      await waitForSuccessfulResponse(evidence, configureRequestId);
      expect(records.filter((record) => outgoingRequestId(record) === configureRequestId)).toHaveLength(1);

      const attachedRequestId = `runner-attached-${Date.now()}`;
      await postRunnerRequests(evidence, frame, [configRequest(attachedRequestId)]);
      await waitForSuccessfulResponse(evidence, attachedRequestId);
      expect(records.filter((record) => outgoingRequestId(record) === attachedRequestId)).toHaveLength(1);

      const environment = suiteEnvironment();
      const runtimeRequestId = `runner-runtime-${Date.now()}`;
      await postRunnerRequests(evidence, frame, [{
        schemaVersion: "1.0.0",
        requestId: runtimeRequestId,
        sessionId: null,
        method: "runtime.environment.select",
        payload: environment,
      }]);
      await waitForSuccessfulResponse(evidence, runtimeRequestId);
      const canonicalBridgeProject = join(codeossHome, "bridge-project-real");
      mkdirSync(canonicalBridgeProject, { mode: 0o700 });
      const projectRequestId = `runner-project-${Date.now()}`;
      await postRunnerRequests(evidence, frame, [{
        schemaVersion: "1.0.0",
        requestId: projectRequestId,
        sessionId: null,
        method: "project.create",
        payload: { path: canonicalBridgeProject, name: "Bridge Fixture" },
      }]);
      const projectPayload = successfulPayload<{ project: { projectId: string; path: string } }>(await waitForSuccessfulResponse(evidence, projectRequestId));
      expect(projectPayload.project.path).toBe(realpathSync(canonicalBridgeProject));
      const experimentRequestId = `runner-experiment-${Date.now()}`;
      await postRunnerRequests(evidence, frame, [{
        schemaVersion: "1.0.0",
        requestId: experimentRequestId,
        sessionId: null,
        method: "experiment.create",
        payload: { projectId: projectPayload.project.projectId, name: "Bridge continuity" },
      }]);
      const experimentPayload = successfulPayload<{ experiment: { experimentId: string } }>(await waitForSuccessfulResponse(evidence, experimentRequestId));
      const auditPayload = (): DesktopProbeRequest => ({
        schemaVersion: "1.0.0",
        requestId: `runner-audit-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        sessionId: null,
        method: "audit.list",
        payload: {
          projectId: projectPayload.project.projectId,
          experimentId: experimentPayload.experiment.experimentId,
          limit: 100,
        },
      });
      const beforeAuditRequest = auditPayload();
      await postRunnerRequests(evidence, frame, [beforeAuditRequest]);
      const auditBefore = successfulPayload<{ entries: Array<{ auditId: string }> }>(await waitForSuccessfulResponse(evidence, beforeAuditRequest.requestId)).entries;

      const renderedCorpus = await frame.locator('[data-testid]').evaluateAll((nodes) => nodes.map((node) => ({
        id: (node as HTMLElement).dataset.testid,
        text: node.textContent,
      })));
      expect(renderedCorpus.length, "fixture must establish non-empty rendered product state before rotation").toBeGreaterThan(0);
      expect(new Set(renderedCorpus.map((item) => item.id)).size).toBe(renderedCorpus.length);
      expect(auditBefore.length, "fixture must establish authoritative public audit evidence before rotation").toBeGreaterThan(0);
      expect(new Set(auditBefore.map((entry) => entry.auditId)).size).toBe(auditBefore.length);

      const extensionRequestId = `runner-pending-extension-recovery-${Date.now()}`;
      const extensionBarrier = endpoint.plan();
      await postRunnerRequests(evidence, frame, [verifyProviderRequest(extensionRequestId)]);
      expect(await extensionBarrier.reached).toEqual({ method: "GET", url: "/v1/models" });
      expect(records.filter((record) => outgoingRequestId(record) === extensionRequestId)).toHaveLength(1);
      const killRecordIndex = records.length;
      expect(await killPreparedExtensionHost(codeossApp)).toBeGreaterThan(1);
      await expect(codeossWindow.locator(NATIVE_SAFETY_SELECTORS.chrome)).toBeVisible();
      await expect.poll(async () => {
        await refreshRunnerBridgeEvidence(evidence!);
        return records.slice(killRecordIndex).filter(isPriorityBridgeFailure).length;
      }, { timeout: 30_000 }).toBeGreaterThan(0);
      const afterExtensionRecovery = await waitForLifecycle(evidence, "extension-host-recovery", observed.lifecycle.generation);
      assertRotationLifecycle(observed.lifecycle, afterExtensionRecovery.lifecycle, "extension-host-recovery", extensionRequestId);
      capabilities.push(await matchedOuterCapability(evidence, afterExtensionRecovery.lifecycle));
      await expect.poll(async () => {
        await refreshRunnerBridgeEvidence(evidence!);
        return records.slice(killRecordIndex).filter((record) => staleResponse(record, extensionRequestId)).length;
      }, { timeout: 90_000 }).toBe(1);
      const priorityIndex = records.findIndex((record, index) => index >= killRecordIndex && isPriorityBridgeFailure(record));
      const staleIndex = records.findIndex((record, index) => index >= killRecordIndex && staleResponse(record, extensionRequestId));
      expect(priorityIndex, "runtime failure or adapter failure must be observed after the extension-host kill barrier").toBeGreaterThanOrEqual(killRecordIndex);
      expect(staleIndex, "the latched pending RPC must terminate with an explicit stale-generation rejection").toBeGreaterThan(priorityIndex);
      extensionBarrier.release();

      await expect(codeossWindow.locator(PRIMARY_ROOT_SELECTOR)).toHaveAttribute("data-qdevbot-bridge-state", "attached", { timeout: 90_000 });
      frame = await discoverPrimaryWorkbenchFrame(codeossWindow, { timeoutMs: 90_000 });
      document = await bridgeDocument(evidence, frame);
      expect(afterExtensionRecovery.record.documentId).toBe(document.documentId);
      const recoveredRequestId = `runner-recovered-${Date.now()}`;
      await postRunnerRequests(evidence, frame, [configRequest(recoveredRequestId)]);
      await waitForSuccessfulResponse(evidence, recoveredRequestId);
      expect(records.filter((record) => outgoingRequestId(record) === recoveredRequestId)).toHaveLength(1);
      await expect(frame.locator('[data-testid="toast-error"]')).toHaveCount(0, { timeout: 15_000 });
      expect(await frame.locator('[data-testid]').evaluateAll((nodes) => nodes.map((node) => ({
        id: (node as HTMLElement).dataset.testid,
        text: node.textContent,
      })))).toEqual(renderedCorpus);
      const afterAuditRequest = auditPayload();
      await postRunnerRequests(evidence, frame, [afterAuditRequest]);
      const auditAfter = successfulPayload<{ entries: Array<{ auditId: string }> }>(await waitForSuccessfulResponse(evidence, afterAuditRequest.requestId)).entries;
      expect(auditAfter, "runner RPCs and stale generations cannot mutate or duplicate the authoritative audit").toEqual(auditBefore);

      expect(new Set(capabilities.map((capability) => sha256(capability))).size, "every observed lifecycle must bind a distinct 256-bit capability").toBe(capabilities.length);
      const browserCorpus = await Promise.all([codeossWindow.mainFrame(), frame].map((context) => context.evaluate(() => ({
        dom: document.documentElement.outerHTML,
        localStorage: Object.fromEntries(Object.keys(localStorage).map((key) => [key, localStorage.getItem(key)])),
        sessionStorage: Object.fromEntries(Object.keys(sessionStorage).map((key) => [key, sessionStorage.getItem(key)])),
      }))));
      expectCapabilityAbsent(capabilities, { records, browserCorpus, renderedCorpus, audit: auditAfter });
    } finally {
      if (evidence) await uninstallRunnerBridgeRecorder(evidence);
      await endpoint.close();
    }
  });

  test("WB-FIX-RESTORE-01 consumes seeded legacy and stock state without an editor, panel, or placeholder", async ({ codeossWindow }) => {
    await expect(codeossWindow.locator('.monaco-workbench .tabs-container [aria-label*="QDevBot"], .monaco-workbench .editor-instance [aria-label*="QDevBot"], .monaco-workbench .panel [aria-label*="QDevBot"]')).toHaveCount(0);
    await expect(codeossWindow.getByText(/unable to resolve.*qdevbot\.workspace|unknown editor/i)).toHaveCount(0);
  });

  test("WB-FIX-TERM-01 exposes only the real Terminal and preserves its PTY", async ({ codeossWindow, codeossHome }) => {
    const otherCanonicalDirectory = join(codeossHome, "terminal-other-canonical-directory");
    mkdirSync(otherCanonicalDirectory, { mode: 0o700 });
    await expect(codeossWindow.locator(".monaco-workbench .terminal-instance")).toHaveCount(0);
    await expect.poll(async () => codeossWindow.evaluate(async (path) => {
      try {
        const globals = (globalThis as unknown as { vscode: { ipcRenderer: { invoke(channel: string, input: string): Promise<unknown> } } }).vscode;
        await globals.ipcRenderer.invoke("vscode:qdevbotCanonicalProjectPath", path);
        return "accepted";
      } catch (error) {
        return String((error as Error).message ?? error);
      }
    }, realpathSync(otherCanonicalDirectory)), {
      message: "main-process terminal Project canonicalization must reach the live supervisor",
      timeout: 90_000,
    }).toContain("not the active Project");
    await expect(codeossWindow.locator(".monaco-workbench .terminal-instance")).toHaveCount(0);
    await codeossWindow.locator("[data-qdevbot-advanced-terminal]").click();
    await expect(codeossWindow.locator(PRIMARY_ROOT_SELECTOR)).toHaveAttribute("data-qdevbot-state", "terminal");
    const input = codeossWindow.locator(".monaco-workbench .terminal-outer-container .xterm textarea");
    await expect(input).toBeFocused();
    const firstEvidence = join(codeossHome, "terminal-first.txt");
    if (process.platform === "win32") {
      await input.pressSequentially(`set "QDB_FIXTURE_PTY=preserved" && (echo %CD%& if defined QDEVBOT_CAPABILITY (echo set) else (echo unset)& if defined PYTHONPATH (echo set) else (echo unset)) > ${windowsCmdLiteral(firstEvidence)}`);
    } else {
      await input.pressSequentially(`QDB_FIXTURE_PTY=preserved; printf '%s\\n%s\\n%s\\n' "$PWD" "\${QDEVBOT_CAPABILITY-unset}" "\${PYTHONPATH-unset}" > ${JSON.stringify(firstEvidence)}`);
    }
    await input.press("Enter");
    await expect.poll(() => {
      try { return readFileSync(firstEvidence, "utf8"); } catch { return ""; }
    }).toBe([
      realpathSync(join(codeossHome, "bridge-project-real")),
      "unset",
      "unset",
      "",
    ].join(process.platform === "win32" ? "\r\n" : "\n"));
    await codeossWindow.locator("[data-qdevbot-terminal-back]").click();
    await assertNormalMonacoIsInert(codeossWindow);
    await codeossWindow.locator("[data-qdevbot-advanced-terminal]").click();
    await expect(codeossWindow.locator(PRIMARY_ROOT_SELECTOR)).toHaveAttribute("data-qdevbot-state", "terminal");
    await expect(input).toBeFocused();
    const secondEvidence = join(codeossHome, "terminal-second.txt");
    await input.pressSequentially(process.platform === "win32"
      ? `<nul set /p "=%QDB_FIXTURE_PTY%" > ${windowsCmdLiteral(secondEvidence)}`
      : `printf %s \"$QDB_FIXTURE_PTY\" > ${JSON.stringify(secondEvidence)}`);
    await input.press("Enter");
    await expect.poll(() => {
      try { return readFileSync(secondEvidence, "utf8"); } catch { return ""; }
    }).toBe("preserved");
    await codeossWindow.locator("[data-qdevbot-terminal-back]").click();
    await assertNormalMonacoIsInert(codeossWindow);
  });

  test("WB-CSP-FIX-01 enforces the exact Electron 32.2.6 policy with one deliberate violation", async ({ codeossWindow }) => {
    const frame = await discoverPrimaryWorkbenchFrame(codeossWindow, { timeoutMs: 90_000 });
    const policy = await frame.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute("content");
    const directives = cspDirectives(policy!);
    const scriptNonce = directives.get("script-src")?.find((value) => value.startsWith("'nonce-"));
    const styleNonce = directives.get("style-src-elem")?.find((value) => value.startsWith("'nonce-"));
    expect(scriptNonce).toBeDefined();
    expect(styleNonce).toBe(scriptNonce);
    const contentSources = directives.get("style-src-elem")?.filter((value) => value !== styleNonce);
    expect(contentSources).toEqual(["'self'", "https://*.vscode-cdn.net"]);
    expect([...directives.entries()]).toEqual([
      ["default-src", ["'none'"]],
      ["script-src", [scriptNonce]],
      ["style-src-elem", [...contentSources!, scriptNonce]],
      ["style-src-attr", ["'unsafe-inline'"]],
      ["img-src", [...contentSources!, "data:"]],
      ["font-src", contentSources!],
      ["frame-src", ["http://127.0.0.1:*", "http://localhost:*"]],
      ["connect-src", ["'none'"]],
      ["form-action", ["'none'"]],
      ["base-uri", ["'none'"]],
      ["object-src", ["'none'"]],
    ]);
    expect(policy).not.toMatch(/(?:^|;)\s*style-src\s|'unsafe-eval'|(?:^|\s)\*(?:\s|;|$)/i);
    const violation = frame.evaluate(() => new Promise<Record<string, string>>((resolve) => {
      addEventListener("securitypolicyviolation", (event) => resolve({
        directive: event.effectiveDirective,
        blocked: event.blockedURI,
        disposition: event.disposition,
      }), { once: true });
      const style = document.createElement("style");
      style.textContent = "html { --qdb-unnonced-style: applied; }";
      document.head.append(style);
    }));
    await expect(violation).resolves.toMatchObject({ directive: "style-src-elem", disposition: "enforce" });
    expect(await frame.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--qdb-unnonced-style").trim())).toBe("");
  });

  test("WB-CSP-FIX-02 uses an identical _defaultStyles nonce, form-capable sandbox, and zero unexpected violations", async ({ codeossWindow }) => {
    await codeossWindow.addInitScript(() => {
      const scope = globalThis as typeof globalThis & { __qdevbotUnexpectedCspViolations?: Array<Record<string, string>> };
      scope.__qdevbotUnexpectedCspViolations = [];
      addEventListener("securitypolicyviolation", (event) => scope.__qdevbotUnexpectedCspViolations!.push({
        effectiveDirective: event.effectiveDirective,
        blockedURI: event.blockedURI,
        disposition: event.disposition,
      }));
    });
    await codeossWindow.reload({ waitUntil: "domcontentloaded" });
    const frame = await discoverPrimaryWorkbenchFrame(codeossWindow, { timeoutMs: 90_000 });
    const policyElement = frame.locator('meta[http-equiv="Content-Security-Policy"]');
    await expect(policyElement).toHaveCount(1);
    const policy = cspDirectives((await policyElement.getAttribute("content"))!);
    const nonce = policy.get("script-src")?.find((value) => value.startsWith("'nonce-"))?.slice(7, -1);
    await expect(frame.locator("style#_defaultStyles")).toHaveAttribute("nonce", nonce!);
    const sandbox = await codeossWindow.locator(PRIMARY_ROOT_SELECTOR).locator(PRIMARY_FRAME_SELECTOR).getAttribute("sandbox");
    expect(sandbox?.split(/\s+/)).toContain("allow-scripts");
    expect(sandbox?.split(/\s+/)).toContain("allow-forms");
    await frame.evaluate(() => {
      document.documentElement.style.setProperty("--qdb-csp-attr-probe", "1");
    });
    expect(await frame.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--qdb-csp-attr-probe").trim())).toBe("1");
    await frame.waitForTimeout(250);
    expect(await frame.evaluate(() => (globalThis as typeof globalThis & { __qdevbotUnexpectedCspViolations?: unknown[] }).__qdevbotUnexpectedCspViolations ?? [])).toEqual([]);
  });

  test("WB-SAFE-FIX-01 deterministically withholds upstream mountTo and executes both native Stop and E-stop", async ({ codeossWindow, codeossHome }) => {
    let frame = await discoverPrimaryWorkbenchFrame(codeossWindow, { timeoutMs: 90_000 });
    await ensureActiveTutorialControl(frame);
    await codeossWindow.addInitScript(() => {
      if (sessionStorage.getItem("qdevbot-withhold-mount") !== "1") return;
      const original = Node.prototype.appendChild;
      Node.prototype.appendChild = function <T extends Node>(child: T): T {
        if (child instanceof HTMLIFrameElement && child.classList.contains("webview")) {
          (globalThis as typeof globalThis & { __qdevbotWithheldWebview?: HTMLIFrameElement }).__qdevbotWithheldWebview = child;
          return child;
        }
        return original.call(this, child) as T;
      };
    });

    for (const action of ["stop", "estop"] as const) {
      const before = readIsolatedOperationLedger(codeossHome, { allowAbsent: true });
      const previous = new Set(before.map((entry) => entry.ledgerEntryId));
      await codeossWindow.evaluate(() => sessionStorage.setItem("qdevbot-withhold-mount", "1"));
      await codeossWindow.reload({ waitUntil: "domcontentloaded" });
      await expect(codeossWindow.locator(PRIMARY_ROOT_SELECTOR).locator(PRIMARY_FRAME_SELECTOR)).toHaveCount(0);
      const selector = action === "stop" ? NATIVE_SAFETY_SELECTORS.stop : NATIVE_SAFETY_SELECTORS.estop;
      const dialogSelector = action === "stop" ? NATIVE_SAFETY_SELECTORS.stopDialog : NATIVE_SAFETY_SELECTORS.estopDialog;
      await expect(codeossWindow.locator(NATIVE_SAFETY_SELECTORS.state), `native safety state after withholding mount for ${action}`)
        .toHaveAttribute("data-qdevbot-safety-state", "control");
      await expect(codeossWindow.locator(selector)).toBeEnabled();
      await codeossWindow.locator(selector).click();
      await codeossWindow.locator(dialogSelector).getByRole("button", { name: action === "stop" ? /Stop and run safety finalization/i : /Emergency Stop now/i }).click();
      await expect.poll(async () => {
        const terminal = terminalSafetyOperationsSince(readIsolatedOperationLedger(codeossHome, { allowAbsent: true }), previous).length;
        if (terminal > 0) return terminal;
        const safetyState = await codeossWindow.locator(NATIVE_SAFETY_SELECTORS.state).getAttribute("data-qdevbot-safety-state");
        if (safetyState === "degraded") {
          throw new Error(`Native ${action} was rejected before supervisor ledger dispatch: ${(await codeossWindow.locator(NATIVE_SAFETY_SELECTORS.state).innerText()).trim()}`);
        }
        return terminal;
      }, { timeout: 180_000 }).toBe(1);
      await codeossWindow.evaluate(() => sessionStorage.removeItem("qdevbot-withhold-mount"));
      await codeossWindow.reload({ waitUntil: "domcontentloaded" });
      frame = await discoverPrimaryWorkbenchFrame(codeossWindow, { timeoutMs: 90_000 });
      if (action === "stop") await ensureActiveTutorialControl(frame);
    }
  });
});
