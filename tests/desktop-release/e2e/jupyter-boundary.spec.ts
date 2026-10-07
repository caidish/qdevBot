import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { WebSocket } from "undici";
import { findIsolatedProjectRoot, readManagedJupyterProcess } from "../support/native-faults.js";
import { test, expect } from "../support/native-app.js";
import { ensureTutorialResult } from "../support/tutorial-journey.js";

type ProjectMetadata = {
  projectId: string;
  experiments: Array<{
    experimentId: string;
    mainNotebook: string;
    stationSnapshotId?: string;
    sessions: Array<{ sessionId: string; kernelMode: string; status: string }>;
  }>;
};

type JupyterSession = {
  id: string;
  path: string;
  type: string;
  kernel: { id: string; name: string };
};

type JupyterKernel = { id: string; name: string; execution_state: string };

type KernelEvidence = {
  binding: string;
  frontend: { schemaVersion?: unknown; connected?: unknown; target?: unknown; connectionCount?: unknown; nonce?: unknown };
  qcodesVersion: string;
  qcodesParameterClass: string;
  qcodesValue: number;
  stationComponents: string[];
  instrmcpExtensionLoaded: boolean;
  activeCellBridgeLoaded: boolean;
};

const RUNTIME_MARKER = `QDEVBOT_RUNTIME_EVIDENCE_${randomUUID()}:`;

function filesNamed(root: string, wanted: string): string[] {
  const found: string[] = [];
  const visit = (directory: string): void => {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      const info = lstatSync(path);
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) visit(path);
      else if (info.isFile() && name === wanted) found.push(realpathSync(path));
    }
  };
  visit(realpathSync(root));
  return found;
}

function tokenFromManagedConfig(releaseHome: string, processCommand: string): string {
  const home = realpathSync(releaseHome);
  const configs = filesNamed(home, "jupyter_server_config.py");
  const configArgument = processCommand.match(/(?:^|\s)--config=(\S+)/)?.[1];
  if (!configArgument) throw new Error("Live managed Jupyter process omitted its configuration argument");
  const path = realpathSync(configArgument);
  if (!configs.includes(path)) {
    throw new Error("Live managed Jupyter process configuration was not found inside isolated HOME");
  }
  const back = relative(home, path);
  if (back === "" || back === ".." || back.startsWith(`..${sep}`) || back.startsWith(sep)) {
    throw new Error("Managed Jupyter config escapes isolated HOME");
  }
  const info = lstatSync(path);
  if (!info.isFile() || info.isSymbolicLink() || (process.platform !== "win32" && (info.mode & 0o077) !== 0)) {
    throw new Error("Managed Jupyter config must be a private regular non-symlink file");
  }
  const matches = [...readFileSync(path, "utf8").matchAll(/^c\.IdentityProvider\.token\s*=\s*("(?:[^"\\]|\\.)*")\s*$/gm)];
  if (matches.length !== 1) throw new Error(`Managed Jupyter config must contain one literal identity token; found ${matches.length}`);
  let token: unknown;
  try {
    token = JSON.parse(matches[0][1]);
  } catch {
    throw new Error("Managed Jupyter config identity token is not a JSON string literal");
  }
  if (typeof token !== "string" || !/^[A-Za-z0-9._~-]{16,}$/.test(token)) {
    throw new Error("Managed Jupyter config identity token is malformed");
  }
  return token;
}

async function authenticatedJson<T>(origin: string, path: string, token: string): Promise<T> {
  const response = await fetch(new URL(path, origin), {
    headers: { Authorization: `token ${token}` },
    cache: "no-store",
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`Authenticated managed-Jupyter request failed with HTTP ${response.status}`);
  return await response.json() as T;
}

async function readActualKernelEvidence(origin: string, token: string, kernelId: string): Promise<KernelEvidence> {
  const channelSession = randomUUID().replaceAll("-", "");
  const messageId = randomUUID().replaceAll("-", "");
  const url = new URL(`/api/kernels/${encodeURIComponent(kernelId)}/channels`, origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("session_id", channelSession);
  url.searchParams.set("token", token);

  const code = [
    "import json as _qdb_json, sys as _qdb_sys, qcodes as _qdb_qcodes",
    "_qdb_station_evidence = globals().get('station')",
    "_qdb_parameter_evidence = _qdb_station_evidence.components['demo_gate'].parameters['dac1']",
    "_qdb_runtime_evidence = {",
    "  'binding': globals().get('qdevbot_binding'),",
    "  'frontend': globals().get('qdevbot_instrmcp_frontend'),",
    "  'qcodesVersion': str(getattr(_qdb_qcodes, '__version__', 'unknown')),",
    "  'qcodesParameterClass': type(_qdb_parameter_evidence).__module__ + '.' + type(_qdb_parameter_evidence).__name__,",
    "  'qcodesValue': float(_qdb_parameter_evidence.get()),",
    "  'stationComponents': sorted(str(name) for name in _qdb_station_evidence.components.keys()),",
    "  'instrmcpExtensionLoaded': 'instrmcp.servers.jupyter_qcodes.jupyter_mcp_extension' in _qdb_sys.modules,",
    "  'activeCellBridgeLoaded': 'instrmcp.servers.jupyter_qcodes.active_cell_bridge' in _qdb_sys.modules,",
    "}",
    `print(${JSON.stringify(RUNTIME_MARKER)} + _qdb_json.dumps(_qdb_runtime_evidence, separators=(',', ':'), sort_keys=True))`,
  ].join("\n");

  return await new Promise<KernelEvidence>((resolve, reject) => {
    const socket = new WebSocket(url);
    let stream = "";
    let executeReply: Record<string, unknown> | null = null;
    let idle = false;
    let settled = false;
    const timeout = setTimeout(() => finish(new Error("Timed out waiting for independent managed-kernel evidence")), 30_000);
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.close();
      if (error) {
        reject(error);
        return;
      }
      if ((executeReply as { status?: unknown } | null)?.status !== "ok") {
        reject(new Error("Independent managed-kernel execute_request did not succeed"));
        return;
      }
      const marker = stream.indexOf(RUNTIME_MARKER);
      if (marker < 0) {
        reject(new Error("Independent managed-kernel output omitted its runner marker"));
        return;
      }
      const line = stream.slice(marker + RUNTIME_MARKER.length).split(/\r?\n/, 1)[0];
      try {
        resolve(JSON.parse(line) as KernelEvidence);
      } catch {
        reject(new Error("Independent managed-kernel evidence was not valid JSON"));
      }
    };
    socket.addEventListener("error", () => finish(new Error("Independent managed-kernel channel failed")), { once: true });
    socket.addEventListener("open", () => {
      socket.send(JSON.stringify({
        header: {
          msg_id: messageId,
          username: "qdevbot-release-runner",
          session: channelSession,
          date: new Date().toISOString(),
          msg_type: "execute_request",
          version: "5.3",
        },
        parent_header: {},
        metadata: {},
        content: {
          code,
          silent: false,
          store_history: false,
          user_expressions: {},
          allow_stdin: false,
          stop_on_error: true,
        },
        channel: "shell",
        buffers: [],
      }));
    }, { once: true });
    socket.addEventListener("message", async (event) => {
      let text: string;
      if (typeof event.data === "string") text = event.data;
      else if (event.data instanceof Blob) text = await event.data.text();
      else if (event.data instanceof ArrayBuffer) text = Buffer.from(event.data).toString("utf8");
      else return;
      let message: {
        header?: { msg_type?: unknown };
        parent_header?: { msg_id?: unknown };
        content?: Record<string, unknown>;
      };
      try {
        message = JSON.parse(text) as typeof message;
      } catch {
        finish(new Error("Managed-kernel channel emitted invalid JSON"));
        return;
      }
      if (message.parent_header?.msg_id !== messageId) return;
      if (message.header?.msg_type === "stream" && typeof message.content?.text === "string") stream += message.content.text;
      if (message.header?.msg_type === "execute_reply") executeReply = message.content ?? {};
      if (message.header?.msg_type === "status" && message.content?.execution_state === "idle") idle = true;
      if (executeReply && idle) finish();
    });
  });
}

test("WB-PKG-JUPYTER-01 proves the real attested JupyterLab, kernel, InstrMCP consent, and QCoDeS result", async ({
  qdevbotWebview,
  releaseHome,
}) => {
  let result: Awaited<ReturnType<typeof ensureTutorialResult>>;
  try {
    result = await ensureTutorialResult(qdevbotWebview);
  } catch (error) {
    const logs = [
      ...filesNamed(releaseHome, "agent.jsonl"),
      ...filesNamed(releaseHome, "instrmcp.jsonl"),
      ...filesNamed(releaseHome, "experiment.ipynb"),
      ...filesNamed(releaseHome, "jupyter.log"),
      ...filesNamed(releaseHome, "plugin.jupyterlab-settings"),
    ]
      .sort()
      .map((path) => ({ path: relative(realpathSync(releaseHome), path), content: readFileSync(path, "utf8") }));
    throw new Error(`${error instanceof Error ? error.message : String(error)}\nAuthoritative raw logs:\n${JSON.stringify(logs, null, 2)}`);
  }
  const jupyter = result.jupyter;
  const frameUrl = new URL(jupyter.url());
  expect(["127.0.0.1", "localhost", "::1", "[::1]"]).toContain(frameUrl.hostname);
  expect(frameUrl.pathname.split("/")).toContain("doc");
  const requestedFrameSource = await qdevbotWebview.getByTestId("jupyter-iframe").getAttribute("src");
  if (!requestedFrameSource) throw new Error("Managed Jupyter iframe omitted its requested source URL");
  const requestedFrameUrl = new URL(requestedFrameSource, qdevbotWebview.url());
  expect(requestedFrameUrl.origin).toBe(frameUrl.origin);
  const frameToken = requestedFrameUrl.searchParams.get("token");
  expect(typeof frameToken === "string" && /^[A-Za-z0-9._~-]{16,}$/.test(frameToken)).toBe(true);
  if (!frameToken) throw new Error("Managed Jupyter frame omitted its identity token");

  const process = readManagedJupyterProcess(releaseHome);
  const configToken = tokenFromManagedConfig(releaseHome, process.command);
  expect(createHash("sha256").update(frameToken).digest("hex"))
    .toBe(createHash("sha256").update(configToken).digest("hex"));

  expect(process.pid).toBeGreaterThan(1);
  const processUrl = new URL(process.url);
  expect(["127.0.0.1", "localhost", "::1", "[::1]"]).toContain(processUrl.hostname);
  expect(processUrl.protocol).toBe(frameUrl.protocol);
  expect(processUrl.port).toBe(frameUrl.port);
  expect(realpathSync(process.rootDirectory)).toMatch(/qdevbot-release-home-/);
  expect(process.command).not.toMatch(/(?:desktop\/webview|vite|fixture|mock)/i);

  const projectRoot = findIsolatedProjectRoot(releaseHome);
  expect(realpathSync(projectRoot)).toBe(realpathSync(process.rootDirectory));
  const project = JSON.parse(readFileSync(join(projectRoot, ".qdevbot", "project.json"), "utf8")) as ProjectMetadata;
  const uiSessionId = (await qdevbotWebview.getByTestId("session-id").innerText()).trim();
  const owning = project.experiments.flatMap((experiment) => experiment.sessions
    .filter((session) => session.sessionId === uiSessionId)
    .map((session) => ({ experiment, session })));
  expect(owning).toHaveLength(1);
  const active = owning[0];
  expect(active.session.kernelMode).toBe("control");
  expect(["starting", "running"]).toContain(active.session.status);
  expect(active.experiment.stationSnapshotId).toMatch(/^[a-z0-9][a-z0-9_-]{0,127}$/);
  const serverSessions = await authenticatedJson<JupyterSession[]>(frameUrl.origin, "/api/sessions", configToken);
  const notebookSessions = serverSessions.filter((session) => (
    session.path === active.experiment.mainNotebook
    && session.type === "notebook"
    && typeof session.kernel?.id === "string"
  ));
  expect(notebookSessions).toHaveLength(1);
  const managedSession = notebookSessions[0];
  expect(frameUrl.pathname).toBe(
    `/doc/workspaces/qdevbot-kernel-${managedSession.kernel.id}/tree/${active.experiment.mainNotebook}`,
  );
  const kernels = await authenticatedJson<JupyterKernel[]>(frameUrl.origin, "/api/kernels", configToken);
  const kernel = kernels.filter((candidate) => candidate.id === managedSession.kernel.id);
  expect(kernel).toHaveLength(1);
  expect(kernel[0].name).toMatch(/^qdevbot-control-/);
  expect(["idle", "busy"]).toContain(kernel[0].execution_state);

  const runtime = await readActualKernelEvidence(frameUrl.origin, configToken, managedSession.kernel.id);
  expect(runtime.binding).toMatch(new RegExp(`^${active.experiment.stationSnapshotId}:[a-f0-9]{32}$`));
  expect(runtime.frontend).toMatchObject({
    schemaVersion: 1,
    connected: true,
    target: "mcp:toolbar_control",
  });
  expect(runtime.frontend.connectionCount).toEqual(expect.any(Number));
  expect(runtime.frontend.connectionCount as number).toBeGreaterThanOrEqual(1);
  expect(runtime.frontend.nonce).toMatch(/^[a-f0-9]{32}$/);
  expect(runtime.instrmcpExtensionLoaded).toBe(true);
  expect(runtime.activeCellBridgeLoaded).toBe(true);
  expect(runtime.stationComponents).toContain("demo_gate");
  expect(runtime.qcodesVersion).toMatch(/^\d+\.\d+/);
  expect(runtime.qcodesParameterClass).toMatch(/^qcodes(?:\.|$)/);
  expect(Number.isFinite(runtime.qcodesValue)).toBe(true);

  await expect(jupyter.locator("body")).toHaveAttribute("data-jp-theme-name", /.+/);
  await expect(jupyter.locator("#jp-main-dock-panel, .jp-LabShell").first()).toBeVisible();
  await expect(jupyter.locator(".jp-NotebookPanel")).toHaveCount(1);
  await expect(jupyter.locator(".jp-NotebookPanel .jp-CodeCell")).not.toHaveCount(0);
  await expect(jupyter.locator(".jp-NotebookPanel .jp-OutputArea-output")).toContainText(/Tutorial simulated scan complete/i);
  await expect(jupyter.locator("#jp-left-stack")).toHaveCount(1);
  await expect(jupyter.locator("#jp-left-stack")).toBeHidden();
  await expect(jupyter.locator(".jp-FileBrowser")).toHaveCount(1);
  await expect(jupyter.locator(".jp-FileBrowser")).toBeHidden();

  const savedNotebook = JSON.parse(readFileSync(join(projectRoot, active.experiment.mainNotebook), "utf8")) as {
    cells?: unknown[];
  };
  expect(savedNotebook.cells?.length).toBeGreaterThan(0);
  const initialCellCount = savedNotebook.cells!.length;
  const liveCells = jupyter.locator(".jp-NotebookPanel .jp-Cell");
  await liveCells.last().click();
  await liveCells.last().press("Escape");
  await liveCells.last().press("b");
  await expect(liveCells).toHaveCount(initialCellCount + 1);
  const unsavedMarker = `compact-flow-live-${randomUUID()}`;
  const newCellEditor = liveCells.last().locator(".cm-content");
  await newCellEditor.click();
  await newCellEditor.fill(unsavedMarker);
  expect(readFileSync(join(projectRoot, active.experiment.mainNotebook), "utf8")).not.toContain(unsavedMarker);

  await expect(qdevbotWebview.getByTestId("notebook-bound-path")).toHaveText(active.experiment.mainNotebook);
  const embeddedNotebook = qdevbotWebview.getByTestId("jupyter-iframe");
  const embeddedSource = await embeddedNotebook.getAttribute("src");
  await qdevbotWebview.getByTestId("notebook-expand").click();
  const compactFlow = qdevbotWebview.getByTestId("cell-flow");
  await expect(compactFlow).toBeVisible();
  await expect(compactFlow.locator(".qdb-cellcard")).toHaveCount(initialCellCount + 1);
  await expect(compactFlow).toContainText(/Tutorial simulated scan complete/i);
  await expect(compactFlow).toContainText(unsavedMarker);
  expect(readFileSync(join(projectRoot, active.experiment.mainNotebook), "utf8")).toContain(unsavedMarker);
  await expect(embeddedNotebook).toHaveAttribute("aria-hidden", "true");
  expect(jupyter.isDetached()).toBe(false);

  await compactFlow.locator(".qdb-cellcard").first().click();
  await expect(embeddedNotebook).toHaveAttribute("aria-hidden", "false");
  expect(await embeddedNotebook.getAttribute("src")).toBe(embeddedSource);
  expect(jupyter.isDetached()).toBe(false);

  await expect(qdevbotWebview.getByTestId("tutorial-detail-approvalId")).toHaveText(/\S+/);
  await expect(qdevbotWebview.getByTestId("tutorial-detail-approvalActionId")).toHaveText(/^[a-f0-9]{64}$/);
  await expect(qdevbotWebview.getByTestId("tutorial-detail-approvalToolName")).toHaveText("notebook_execute_active_cell");
  await expect(qdevbotWebview.getByTestId("tutorial-detail-measurementId")).toHaveText(/\S+/);
  await expect(qdevbotWebview.getByTestId("tutorial-detail-output-sha256")).toHaveText(/^[a-f0-9]{64}$/);
});
