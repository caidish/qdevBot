/**
 * Webview state store. Wires DesktopClient events into immutable state and
 * exposes actions that call contract methods. Components read state through
 * hooks and invoke actions — they never see envelopes, transports, or mocks.
 */

import { createContext, useContext, useSyncExternalStore } from "react";
import type {
  DesktopExperimentSummary,
  DesktopHarnessState,
  DesktopMcpEndpoint,
  DesktopProjectSummary,
  DesktopResponsePayloads,
  DesktopRuntimeStatus,
  DesktopSafetyState,
  DesktopSessionSummary,
  DesktopStationSummary,
} from "../../../../src/desktop/contract";
import { DesktopClient, DesktopRequestError } from "../transport/client";

export type Screen = "welcome" | "settings" | "workspace";
export type StreamItem =
  | { kind: "user"; id: number; text: string }
  | { kind: "assistant"; id: number; text: string }
  | { kind: "thinking"; id: number; text: string }
  | {
      kind: "tool";
      id: number;
      toolCallId: string;
      name: string;
      input: unknown;
      partialResult?: unknown;
      output?: unknown;
      isError?: boolean;
      status: "running" | "done";
    };

export interface Toast {
  id: number;
  severity: "info" | "success" | "warning" | "error";
  title: string;
  body: string;
}

export type DesktopThinkingLevel = DesktopResponsePayloads["config.get"]["thinkingLevel"];

export interface SettingsState {
  loading: boolean;
  saving: boolean;
  error: string | null;
  providers: Array<{ provider: string; baseUrl?: string; hasCredential: boolean }>;
  defaultModel?: string;
  thinkingLevel: DesktopThinkingLevel;
  environment?: DesktopResponsePayloads["config.get"]["environment"];
  models: DesktopResponsePayloads["model.list"]["models"];
  modelFilter?: string;
}

export type RecentProject = DesktopResponsePayloads["project.recent.list"]["projects"][number];

// ---------- observability (instruments + measurements) ----------

export interface InstrumentReadingState {
  /** Last instrument.readings event timestamp. */
  checkedAt: string | null;
  /** Latest values per instrument, merged with station.health metadata. */
  byId: Record<
    string,
    {
      name?: string;
      health?: "healthy" | "degraded" | "failed" | "unknown";
      values: Record<string, string | number | boolean | null>;
      limits?: Record<string, string | number | boolean | null>;
      error?: string;
    }
  >;
}

export interface MeasurementState {
  [measurementId: string]: {
    progress?: {
      completed: number;
      total: number;
      unit?: string;
      status: "queued" | "running" | "completed" | "failed" | "aborted";
      updatedAt: string;
    };
    series: Record<string, Array<{ x: number; y: number }>>;
    map?: {
      xChannel: string;
      yChannel: string;
      valueChannel: string;
      width: number;
      height: number;
      values: number[];
    };
  };
}

// ---------- floating windows ----------

export type FloatingWindowId = "instrument" | "dashboard";

export interface FloatingWindowState {
  open: boolean;
  minimized: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
}

// ---------- dashboard layout ----------

export type DashboardCard = DesktopResponsePayloads["dashboard.layout.get"]["layout"] extends infer L
  ? L extends { cards: Array<infer C> }
    ? C
    : never
  : never;

export interface DashboardState {
  experimentId: string | null;
  name: string;
  cards: DashboardCard[];
  templateName?: string;
  updatedAt: string | null;
  dirty: boolean;
  loading: boolean;
  saving: boolean;
}

// ---------- station assistant ----------

export type StationCatalog = DesktopResponsePayloads["station.assistant.catalog"]["catalog"];
export type StationDraftValidation = DesktopResponsePayloads["station.draft.validate"]["validation"];

export interface StationAssistantState {
  catalog: StationCatalog | null;
  catalogLoading: boolean;
  draft: { name: string; stationYaml: string; controlDescriptorJson: string };
  validation: StationDraftValidation | null;
  validating: boolean;
  creating: boolean;
}

export interface DesktopState {
  screen: Screen;
  history: Screen[];
  bootstrapped: boolean;
  restoreNotice: string | null;
  busy: boolean;
  project: DesktopProjectSummary | null;
  runtime: DesktopRuntimeStatus | null;
  selection: { experimentId: string | null; sessionId: string | null };
  expandedExperiments: string[];
  sidebarCollapsed: boolean;
  agentSessionId: string | null;
  stream: StreamItem[];
  turnActive: boolean;
  agentError: string | null;
  harness: DesktopHarnessState | null;
  toasts: Toast[];
  settings: SettingsState;
  recents: RecentProject[];
  recentsLoading: boolean;
  tutorialBusy: boolean;
  stations: DesktopStationSummary[];
  stationsLoading: boolean;
  instruments: InstrumentReadingState;
  measurements: MeasurementState;
  windows: Record<FloatingWindowId, FloatingWindowState>;
  dashboard: DashboardState;
  exitRequested: { source: "slash-command" } | null;
  assistant: StationAssistantState;
  safety: DesktopSafetyState | null;
  recoveryNotice: { component: string; summary: string; recoverable: boolean } | null;
  notebook: DesktopResponsePayloads["notebook.summary"]["notebook"] | null;
  notebookLoading: boolean;
  files: DesktopResponsePayloads["project.files.list"]["entries"];
  filesLoading: boolean;
  discovery: {
    result: DesktopResponsePayloads["station.resource.discover"]["discovery"] | null;
    loading: boolean;
    identities: Record<string, { identity: string; operationId: string }>;
    confirming: string | null;
  };
  runtimeSetup: {
    managed: DesktopResponsePayloads["runtime.managed.status"]["runtime"] | null;
    loading: boolean;
    installing: boolean;
    progress: { phase: string; completed: number; total: number; summary: string } | null;
    environments: DesktopResponsePayloads["runtime.environment.list"]["environments"];
    error: string | null;
  };
  audit: {
    experimentId: string | null;
    entries: DesktopResponsePayloads["audit.list"]["entries"];
    loading: boolean;
    error: string | null;
    next?: string;
  };
  agentUnavailable: boolean;
}

const initialSettings: SettingsState = {
  loading: false,
  saving: false,
  error: null,
  providers: [],
  thinkingLevel: "medium",
  models: [],
};

const initialState: DesktopState = {
  screen: "welcome",
  history: [],
  bootstrapped: false,
  restoreNotice: null,
  busy: false,
  project: null,
  runtime: null,
  selection: { experimentId: null, sessionId: null },
  expandedExperiments: [],
  sidebarCollapsed: false,
  agentSessionId: null,
  stream: [],
  turnActive: false,
  agentError: null,
  harness: null,
  toasts: [],
  settings: initialSettings,
  recents: [],
  recentsLoading: false,
  tutorialBusy: false,
  stations: [],
  stationsLoading: false,
  instruments: { checkedAt: null, byId: {} },
  measurements: {},
  windows: {
    instrument: { open: false, minimized: false, x: 80, y: 90, width: 380, height: 420 },
    dashboard: { open: false, minimized: false, x: 140, y: 120, width: 560, height: 440 },
  },
  dashboard: {
    experimentId: null,
    name: "Default layout",
    cards: [],
    updatedAt: null,
    dirty: false,
    loading: false,
    saving: false,
  },
  assistant: {
    catalog: null,
    catalogLoading: false,
    draft: { name: "", stationYaml: "", controlDescriptorJson: "" },
    validation: null,
    validating: false,
    creating: false,
  },
  exitRequested: null,
  safety: null,
  recoveryNotice: null,
  notebook: null,
  notebookLoading: false,
  files: [],
  filesLoading: false,
  discovery: { result: null, loading: false, identities: {}, confirming: null },
  runtimeSetup: {
    managed: null,
    loading: false,
    installing: false,
    progress: null,
    environments: [],
    error: null,
  },
  audit: { experimentId: null, entries: [], loading: false, error: null },
  agentUnavailable: false,
};

let streamSeq = 0;
let toastSeq = 0;

export class DesktopStore {
  private state: DesktopState = initialState;
  private readonly listeners = new Set<() => void>();
  private auditLoadSequence = 0;

  constructor(readonly client: DesktopClient) {
    const deepLinker = (client.transportWithPicker as unknown as {
      onDeepLink?: (listener: (target: { projectId?: string | null; experimentId?: string | null; sessionId?: string | null }) => void) => void;
    } | null)?.onDeepLink;
    deepLinker?.((target) => this.applyDeepLink(target));

    client.on("agent.turn.started", () => {
      this.set({ turnActive: true, agentError: null, agentUnavailable: false });
    });
    client.on("agent.turn.completed", () => {
      this.set({ turnActive: false });
    });
    client.on("agent.message.delta", (payload) => {
      this.appendStreamText("assistant", payload.text);
    });
    client.on("agent.thinking.delta", (payload) => {
      this.appendStreamText("thinking", payload.text);
    });
    client.on("agent.tool.started", (payload) => {
      this.set({
        stream: [
          ...this.state.stream,
          {
            kind: "tool",
            id: (streamSeq += 1),
            toolCallId: payload.toolCallId,
            name: payload.name,
            input: payload.input,
            status: "running",
          },
        ],
      });
    });
    client.on("agent.tool.updated", (payload) => {
      this.patchTool(payload.toolCallId, { partialResult: payload.partialResult });
    });
    client.on("agent.tool.completed", (payload) => {
      this.patchTool(payload.toolCallId, {
        output: payload.output,
        isError: payload.isError,
        status: "done",
      });
    });
    client.on("agent.error", (payload) => {
      this.set({ agentError: payload.message, turnActive: false, agentUnavailable: true });
    });
    client.on("harness.state", (payload) => {
      this.set({ harness: payload });
    });
    client.on("project.updated", (payload) => {
      this.set({ project: payload.project });
    });
    client.on("notification", (payload) => {
      this.pushToast(payload.severity, payload.title, payload.body);
    });
    client.on("runtime.failed", (payload) => {
      this.set({ recoveryNotice: { component: payload.component, summary: payload.summary, recoverable: payload.recoverable } });
      this.pushToast("error", "Runtime failure", payload.summary);
    });
    client.on("runtime.recovered", (payload) => {
      this.set({ recoveryNotice: null });
      this.pushToast("success", "Runtime recovered", `${payload.component} is back.`);
    });
    client.on("agent.view.clear", () => {
      this.set({ stream: [], agentError: null });
    });
    client.on("experiment.exit.requested", (payload) => {
      this.set({ exitRequested: payload });
    });
    client.on("approval.pending", (payload) => {
      const harness = this.state.harness;
      if (!harness) return;
      this.set({
        harness: {
          ...harness,
          approval: {
            pending: true,
            approvalId: payload.approvalId,
            summary: payload.summary,
            sessionScopedAlwaysAllow: payload.sessionScopedAlwaysAllow,
          },
        },
      });
    });
    client.on("approval.resolved", (payload) => {
      const harness = this.state.harness;
      if (!harness) return;
      this.set({
        harness: {
          ...harness,
          approval: { pending: false, sessionScopedAlwaysAllow: payload.decision === "always-allowed-session" },
        },
      });
    });
    client.on("audit.appended", (payload, event) => {
      if (!event.experimentId || event.experimentId !== this.state.audit.experimentId) return;
      if (this.state.audit.entries.some((entry) => entry.auditId === payload.entry.auditId)) return;
      this.set({ audit: { ...this.state.audit, entries: [...this.state.audit.entries, payload.entry] } });
    });
    client.on("instrument.readings", (payload, event) => {
      const byId = { ...this.state.instruments.byId };
      for (const reading of payload.readings) {
        const existing = byId[reading.instrumentId] ?? { values: {} };
        byId[reading.instrumentId] = { ...existing, values: { ...existing.values, ...reading.values } };
      }
      this.set({ instruments: { checkedAt: event.occurredAt, byId } });
    });
    client.on("station.health", (payload) => {
      const byId = { ...this.state.instruments.byId };
      for (const instrument of payload.instruments) {
        const existing = byId[instrument.id] ?? { values: {} };
        byId[instrument.id] = {
          ...existing,
          name: instrument.name,
          health: instrument.status,
          values: { ...existing.values, ...(instrument.readings ?? {}) },
          limits: instrument.limits,
          error: instrument.error,
        };
      }
      const runtime = this.state.runtime;
      this.set({
        instruments: { checkedAt: payload.checkedAt, byId },
        ...(runtime ? { runtime: { ...runtime, safetyLock: payload.safetyLock } } : {}),
      });
    });
    client.on("measurement.progress", (payload, event) => {
      const current = this.state.measurements[payload.measurementId] ?? { series: {} };
      this.set({
        measurements: {
          ...this.state.measurements,
          [payload.measurementId]: {
            ...current,
            progress: {
              completed: payload.completed,
              total: payload.total,
              unit: payload.unit,
              status: payload.status,
              updatedAt: event.occurredAt,
            },
          },
        },
      });
    });
    client.on("measurement.series", (payload) => {
      const current = this.state.measurements[payload.measurementId] ?? { series: {} };
      const previous = payload.append ? (current.series[payload.channel] ?? []) : [];
      this.set({
        measurements: {
          ...this.state.measurements,
          [payload.measurementId]: {
            ...current,
            series: { ...current.series, [payload.channel]: [...previous, ...payload.points] },
          },
        },
      });
    });
    client.on("measurement.map", (payload) => {
      const current = this.state.measurements[payload.measurementId] ?? { series: {} };
      this.set({
        measurements: {
          ...this.state.measurements,
          [payload.measurementId]: {
            ...current,
            map: {
              xChannel: payload.xChannel,
              yChannel: payload.yChannel,
              valueChannel: payload.valueChannel,
              width: payload.width,
              height: payload.height,
              values: payload.values,
            },
          },
        },
      });
    });
    client.on("runtime.setup.progress", (payload) => {
      this.set({
        runtimeSetup: {
          ...this.state.runtimeSetup,
          progress:
            payload.phase === "complete"
              ? null
              : { phase: payload.phase, completed: payload.completed, total: payload.total, summary: payload.summary },
        },
      });
    });
    client.onAny((event) => {
      if (event.sessionId && event.sessionId !== this.state.agentSessionId) {
        this.set({ agentSessionId: event.sessionId });
      }
    });
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getState = (): DesktopState => this.state;

  private set(patch: Partial<DesktopState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  private appendStreamText(kind: "assistant" | "thinking", text: string): void {
    const stream = [...this.state.stream];
    const last = stream[stream.length - 1];
    if (last && last.kind === kind) {
      stream[stream.length - 1] = { ...last, text: last.text + text };
    } else {
      stream.push({ kind, id: (streamSeq += 1), text });
    }
    this.set({ stream });
  }

  private patchTool(
    toolCallId: string,
    patch: Partial<Extract<StreamItem, { kind: "tool" }>>,
  ): void {
    this.set({
      stream: this.state.stream.map((item) =>
        item.kind === "tool" && item.toolCallId === toolCallId ? { ...item, ...patch } : item,
      ),
    });
  }

  private pushToast(severity: Toast["severity"], title: string, body: string): void {
    const id = (toastSeq += 1);
    this.set({ toasts: [...this.state.toasts, { id, severity, title, body }] });
    setTimeout(() => this.dismissToast(id), 8000);
  }

  dismissToast = (id: number): void => {
    this.set({ toasts: this.state.toasts.filter((toast) => toast.id !== id) });
  };

  dismissAgentError = (): void => {
    this.set({ agentError: null });
  };

  // ---------- navigation ----------

  private pushHistory(screen: Screen): void {
    this.set({ history: [...this.state.history, this.state.screen], screen });
  }

  /**
   * App boot: reopen the last available Project (PRD launch restore).
   * Falls back to Welcome with an explicit recovery notice when the last
   * Project's path is unavailable.
   */
  bootstrap = async (): Promise<void> => {
    if (this.state.bootstrapped) return;
    this.set({ bootstrapped: true, recentsLoading: true, stationsLoading: true });
    let recents: RecentProject[] = [];
    try {
      const { projects } = await this.client.call("project.recent.list", {});
      recents = projects;
      this.set({ recents: projects, recentsLoading: false });
    } catch (error) {
      this.set({ recentsLoading: false, restoreNotice: "Recent Projects are unavailable; open a Project manually." });
      this.pushToast("error", "Launch restore failed", describeError(error));
      return;
    }
    void this.loadStations();
    const last = recents.find((entry) => entry.available);
    if (!last) return; // nothing to restore — stay on Welcome
    try {
      await this.openProject(last.path);
    } catch {
      this.set({
        restoreNotice: `Could not reopen “${last.name}” (${last.path}). It may have moved — pick another Project below.`,
      });
    }
  };

  goHome = (): void => {
    this.set({ screen: "welcome", history: [], restoreNotice: null });
    void this.loadWelcome();
  };

  goBack = (): void => {
    const history = [...this.state.history];
    const previous = history.pop();
    if (previous) this.set({ screen: previous, history });
  };

  /** Close the current Project via the contract and return to Welcome. */
  closeProjectAndGoHome = async (): Promise<void> => {
    const project = this.state.project;
    if (project) {
      try {
        await this.client.call("project.close", { projectId: project.projectId });
      } catch (error) {
        this.pushToast("warning", "Project close reported an error", describeError(error));
      }
    }
    this.set({
      project: null,
      runtime: null,
      selection: { experimentId: null, sessionId: null },
      stream: [],
      harness: null,
      measurements: {},
      instruments: { checkedAt: null, byId: {} },
      screen: "welcome",
      history: [],
    });
    void this.loadWelcome();
  };

  showSettings = (): void => {
    this.pushHistory("settings");
    void this.loadSettings();
  };

  showWelcome = (): void => {
    this.goBack();
  };

  toggleSidebar = (): void => {
    this.set({ sidebarCollapsed: !this.state.sidebarCollapsed });
  };

  // ---------- floating windows ----------

  toggleWindow = (id: FloatingWindowId): void => {
    const window = this.state.windows[id];
    this.set({
      windows: { ...this.state.windows, [id]: { ...window, open: !window.open, minimized: false } },
    });
  };

  closeWindow = (id: FloatingWindowId): void => {
    const window = this.state.windows[id];
    this.set({ windows: { ...this.state.windows, [id]: { ...window, open: false } } });
  };

  minimizeWindow = (id: FloatingWindowId): void => {
    const window = this.state.windows[id];
    this.set({ windows: { ...this.state.windows, [id]: { ...window, minimized: !window.minimized } } });
  };

  moveWindow = (id: FloatingWindowId, x: number, y: number): void => {
    const window = this.state.windows[id];
    this.set({ windows: { ...this.state.windows, [id]: { ...window, x, y } } });
  };

  resizeWindow = (id: FloatingWindowId, width: number, height: number): void => {
    const window = this.state.windows[id];
    this.set({
      windows: { ...this.state.windows, [id]: { ...window, width: Math.max(280, width), height: Math.max(200, height) } },
    });
  };

  // ---------- dashboard layout (Experiment-scoped) ----------

  loadDashboardLayout = async (experimentId: string): Promise<void> => {
    const project = this.state.project;
    if (!project) return;
    this.set({ dashboard: { ...this.state.dashboard, loading: true } });
    try {
      const { layout } = await this.client.call("dashboard.layout.get", {
        projectId: project.projectId,
        experimentId,
      });
      this.set({
        dashboard: {
          experimentId,
          name: layout?.name ?? "Default layout",
          cards: layout?.cards ?? [],
          templateName: layout?.templateName,
          updatedAt: layout?.updatedAt ?? null,
          dirty: false,
          loading: false,
          saving: false,
        },
      });
    } catch (error) {
      this.set({ dashboard: { ...this.state.dashboard, experimentId, loading: false } });
      this.pushToast("error", "Dashboard layout unavailable", describeError(error));
    }
  };

  saveDashboardLayout = async (name?: string, templateName?: string): Promise<void> => {
    const project = this.state.project;
    const dashboard = this.state.dashboard;
    if (!project || !dashboard.experimentId) return;
    this.set({ dashboard: { ...dashboard, saving: true } });
    try {
      const { layout } = await this.client.call("dashboard.layout.save", {
        projectId: project.projectId,
        experimentId: dashboard.experimentId,
        layout: {
          experimentId: dashboard.experimentId,
          name: name ?? dashboard.name,
          cards: dashboard.cards,
          templateName: templateName ?? dashboard.templateName,
          updatedAt: new Date().toISOString(),
        },
      });
      this.set({
        dashboard: {
          ...dashboard,
          name: layout.name,
          cards: layout.cards,
          templateName: layout.templateName,
          updatedAt: layout.updatedAt,
          dirty: false,
          saving: false,
          loading: false,
        },
      });
      this.pushToast("success", "Dashboard layout saved", templateName ? `Template “${templateName}” stored.` : layout.name);
    } catch (error) {
      this.set({ dashboard: { ...this.state.dashboard, saving: false } });
      this.pushToast("error", "Saving layout failed", describeError(error));
    }
  };

  renameDashboardLayout = (name: string): void => {
    this.set({ dashboard: { ...this.state.dashboard, name, dirty: true } });
  };

  addDashboardCard = (kind: DashboardCard["kind"], title: string, source: string): void => {
    const dashboard = this.state.dashboard;
    const card: DashboardCard = {
      cardId: `card-${Date.now().toString(36)}-${dashboard.cards.length}`,
      kind,
      title,
      source,
      position: { x: 0, y: dashboard.cards.length, width: 1, height: 1 },
    };
    this.set({ dashboard: { ...dashboard, cards: [...dashboard.cards, card], dirty: true } });
  };

  removeDashboardCard = (cardId: string): void => {
    const dashboard = this.state.dashboard;
    this.set({
      dashboard: { ...dashboard, cards: dashboard.cards.filter((card) => card.cardId !== cardId), dirty: true },
    });
  };

  // ---------- deep link (native notification click) ----------

  /** Select the Experiment/Session a native notification pointed at. */
  applyDeepLink = (target: { projectId?: string | null; experimentId?: string | null; sessionId?: string | null }): void => {
    const project = this.state.project;
    if (!project || !target.experimentId) return;
    if (target.projectId && target.projectId !== project.projectId) return;
    const experiment = project.experiments.find((candidate) => candidate.experimentId === target.experimentId);
    if (!experiment) return;
    const session = target.sessionId
      ? experiment.sessions.find((candidate) => candidate.sessionId === target.sessionId)
      : undefined;
    if (session) this.selectSession(experiment, session);
    else this.selectExperiment(experiment);
    this.set({ screen: "workspace" });
  };

  // ---------- experiment lifecycle ----------

  createExperiment = async (input: { name: string; mainNotebook?: string; stationId?: string }): Promise<boolean> => {
    const project = this.state.project;
    if (!project) return false;
    try {
      const { experiment } = await this.client.call("experiment.create", {
        projectId: project.projectId,
        name: input.name,
        mainNotebook: input.mainNotebook,
        stationId: input.stationId,
      });
      const updated = {
        ...project,
        experiments: [...project.experiments, experiment],
      };
      this.set({ project: updated, selection: { experimentId: experiment.experimentId, sessionId: null } });
      void this.loadDashboardLayout(experiment.experimentId);
      this.pushToast("success", "Experiment created", experiment.name);
      return true;
    } catch (error) {
      this.pushToast("error", "Create Experiment failed", describeError(error));
      return false;
    }
  };

  startExperiment = async (
    experiment: DesktopExperimentSummary,
    kernelMode: "control" | "analysis",
    model?: string,
  ): Promise<boolean> => {
    const project = this.state.project;
    if (!project) return false;
    const harnessModel = this.state.harness?.model;
    const effectiveModel =
      model ?? (harnessModel ? `${harnessModel.provider}/${harnessModel.modelId}` : "anthropic/claude-sonnet-4");
    try {
      const { session, runtime } = await this.client.call("experiment.start", {
        projectId: project.projectId,
        experimentId: experiment.experimentId,
        kernelMode,
        model: effectiveModel,
        thinkingLevel: (this.state.harness?.model.thinkingLevel as never) ?? "medium",
      });
      const updated = {
        ...project,
        experiments: project.experiments.map((candidate) =>
          candidate.experimentId === experiment.experimentId
            ? { ...candidate, sessions: [...candidate.sessions, session] }
            : candidate,
        ),
      };
      this.set({
        project: updated,
        runtime,
        selection: { experimentId: experiment.experimentId, sessionId: session.sessionId },
      });
      void this.loadDashboardLayout(experiment.experimentId);
      return true;
    } catch (error) {
      this.pushToast("error", `Start ${kernelMode} failed`, describeError(error));
      return false;
    }
  };

  previewStop = async (experimentId: string) => {
    const project = this.state.project;
    if (!project) return null;
    try {
      return await this.client.call("experiment.stop.preview", { projectId: project.projectId, experimentId });
    } catch (error) {
      this.pushToast("error", "Stop preview failed", describeError(error));
      return null;
    }
  };

  stopExperiment = async (experimentId: string, preserveDeclaredState?: boolean): Promise<void> => {
    const project = this.state.project;
    if (!project) return;
    try {
      const { finalReadbacks } = await this.client.call("experiment.stop", {
        projectId: project.projectId,
        experimentId,
        ...(preserveDeclaredState !== undefined ? { preserveDeclaredState } : {}),
      });
      this.pushToast("info", "Experiment stopped", `Final readbacks: ${JSON.stringify(finalReadbacks)}`);
    } catch (error) {
      this.pushToast("error", "Stop failed", describeError(error));
    }
  };

  emergencyStop = async (experimentId: string, reason?: string): Promise<void> => {
    const project = this.state.project;
    if (!project) return;
    try {
      const result = await this.client.call("experiment.emergencyStop", {
        projectId: project.projectId,
        experimentId,
        ...(reason ? { reason } : {}),
      });
      this.pushToast(
        result.safetyLock ? "error" : "warning",
        "Emergency Stop executed",
        result.safetyLock
          ? "Safety state unknown — hardware writes blocked until reconciliation."
          : `Final readbacks: ${JSON.stringify(result.finalReadbacks)}`,
      );
      await this.loadSafety();
    } catch (error) {
      this.pushToast("error", "Emergency Stop failed", describeError(error));
    }
  };

  // ---------- safety ----------

  loadSafety = async (): Promise<void> => {
    const project = this.state.project;
    if (!project) return;
    try {
      const { safety } = await this.client.call("safety.status", { projectId: project.projectId });
      this.set({ safety });
    } catch (error) {
      this.pushToast("error", "Safety status unavailable", describeError(error));
    }
  };

  resolveSafety = async (): Promise<void> => {
    const project = this.state.project;
    const experimentId = this.state.selection.experimentId;
    if (!project || !experimentId) return;
    try {
      const { safety, verificationReadbacks } = await this.client.call("safety.resolve", {
        projectId: project.projectId,
        experimentId,
        confirmVerifiedRecovery: true,
      });
      this.set({ safety });
      this.pushToast("success", "Safety lock reconciled", `Verified readbacks: ${JSON.stringify(verificationReadbacks)}`);
    } catch (error) {
      this.pushToast("error", "Reconcile failed", describeError(error));
    }
  };

  // ---------- runtime recovery ----------

  recoverRuntime = async (): Promise<void> => {
    const project = this.state.project;
    const notice = this.state.recoveryNotice;
    const experimentId = this.state.selection.experimentId;
    if (!project || !notice || !experimentId) return;
    try {
      const { runtime } = await this.client.call("runtime.recover", {
        projectId: project.projectId,
        experimentId,
        component: notice.component,
      });
      this.set({ runtime, recoveryNotice: null });
    } catch (error) {
      this.pushToast("error", "Recovery failed", describeError(error));
    }
  };

  // ---------- audit & data ----------

  loadAudit = async (experimentId: string, options: { append?: boolean } = {}): Promise<void> => {
    const project = this.state.project;
    if (!project) return;
    const sequence = (this.auditLoadSequence += 1);
    const append = options.append === true && this.state.audit.experimentId === experimentId;
    const after = append ? this.state.audit.next : undefined;
    this.set({
      audit: append
        ? { ...this.state.audit, loading: true, error: null }
        : { experimentId, entries: [], loading: true, error: null },
    });
    try {
      const { entries, next } = await this.client.call("audit.list", {
        projectId: project.projectId,
        experimentId,
        ...(after ? { after } : {}),
        limit: 50,
      });
      if (sequence !== this.auditLoadSequence || this.state.audit.experimentId !== experimentId) return;
      const combined = append ? [...this.state.audit.entries, ...entries] : [...entries, ...this.state.audit.entries];
      const seen = new Set<string>();
      this.set({
        audit: {
          experimentId,
          entries: combined.filter((entry) => !seen.has(entry.auditId) && Boolean(seen.add(entry.auditId))),
          loading: false,
          error: null,
          next,
        },
      });
    } catch (error) {
      if (sequence !== this.auditLoadSequence || this.state.audit.experimentId !== experimentId) return;
      this.set({ audit: { ...this.state.audit, loading: false, error: describeError(error) } });
    }
  };

  // ---------- notebook & files ----------

  loadNotebook = async (experimentId: string): Promise<void> => {
    const project = this.state.project;
    if (!project) return;
    this.set({ notebookLoading: true });
    try {
      const { notebook } = await this.client.call("notebook.summary", {
        projectId: project.projectId,
        experimentId,
      });
      this.set({ notebook, notebookLoading: false });
    } catch (error) {
      this.set({ notebookLoading: false, notebook: null });
      this.pushToast("error", "Notebook summary unavailable", describeError(error));
    }
  };

  loadFiles = async (relativePath?: string): Promise<void> => {
    const project = this.state.project;
    if (!project) return;
    this.set({ filesLoading: true });
    try {
      const { entries } = await this.client.call("project.files.list", {
        projectId: project.projectId,
        ...(relativePath ? { relativePath } : {}),
      });
      this.set({ files: entries, filesLoading: false });
    } catch (error) {
      this.set({ filesLoading: false });
      this.pushToast("error", "File list unavailable", describeError(error));
    }
  };

  /** List one Project directory without replacing the Files tab's shared state. */
  listProjectDirectory = async (
    relativePath: string,
  ): Promise<DesktopResponsePayloads["project.files.list"]["entries"]> => {
    const project = this.state.project;
    if (!project) return [];
    const { entries } = await this.client.call("project.files.list", {
      projectId: project.projectId,
      relativePath,
    });
    return entries;
  };

  /** Read a Project file for preview (contract project.files.read). */
  readProjectFile = async (
    relativePath: string,
  ): Promise<DesktopResponsePayloads["project.files.read"]["file"] | null> => {
    const project = this.state.project;
    if (!project) return null;
    try {
      const { file } = await this.client.call("project.files.read", {
        projectId: project.projectId,
        relativePath,
      });
      return file;
    } catch (error) {
      this.pushToast("error", "Cannot read file", describeError(error));
      return null;
    }
  };

  // ---------- runtime setup (managed runtime + environments) ----------

  loadRuntimeSetup = async (): Promise<void> => {
    this.set({ runtimeSetup: { ...this.state.runtimeSetup, loading: true, error: null } });
    try {
      const [{ runtime }, { environments }] = await Promise.all([
        this.client.call("runtime.managed.status", {}),
        this.client.call("runtime.environment.list", {}),
      ]);
      this.set({ runtimeSetup: { ...this.state.runtimeSetup, managed: runtime, environments, loading: false } });
    } catch (error) {
      this.set({ runtimeSetup: { ...this.state.runtimeSetup, loading: false, error: describeError(error) } });
    }
  };

  /** Install (or repair) the managed runtime. Repair always carries the
   * explicit confirmation; the backend refuses without it. */
  installManagedRuntime = async (options: { repair: boolean; confirmRepair?: boolean }): Promise<boolean> => {
    this.set({ runtimeSetup: { ...this.state.runtimeSetup, installing: true, error: null } });
    try {
      const { runtime, environment } = await this.client.call("runtime.managed.install", {
        repair: options.repair || undefined,
        confirmRepair: options.confirmRepair || undefined,
      });
      this.set({
        runtimeSetup: {
          ...this.state.runtimeSetup,
          managed: runtime,
          installing: false,
          environments: this.state.runtimeSetup.environments.map((env) =>
            env.kind === "managed" ? environment : { ...env, selected: false },
          ),
        },
      });
      this.pushToast("success", options.repair ? "Runtime repaired" : "Runtime installed", runtime.runtimeId ?? runtime.managedPath);
      return true;
    } catch (error) {
      this.set({ runtimeSetup: { ...this.state.runtimeSetup, installing: false, error: describeError(error) } });
      return false;
    }
  };

  selectEnvironment = async (kind: "managed" | "conda" | "venv", path: string): Promise<boolean> => {
    try {
      const { environment } = await this.client.call("runtime.environment.select", { kind, path });
      this.set({
        runtimeSetup: {
          ...this.state.runtimeSetup,
          environments: this.state.runtimeSetup.environments.map((env) => ({
            ...env,
            selected: env.kind === environment.kind && env.path === environment.path,
          })),
          error: null,
        },
      });
      this.pushToast("success", "Environment selected", environment.path);
      return true;
    } catch (error) {
      // The refusal reason (e.g. active Project runtime) is shown, not hidden.
      this.set({ runtimeSetup: { ...this.state.runtimeSetup, error: describeError(error) } });
      return false;
    }
  };

  discoverResources = async (explicitTcp?: { host: string; port: number }): Promise<void> => {
    this.set({ discovery: { ...this.state.discovery, loading: true } });
    try {
      const { discovery } = await this.client.call("station.resource.discover", explicitTcp ? { explicitTcp } : {});
      this.set({ discovery: { ...this.state.discovery, result: discovery, loading: false } });
    } catch (error) {
      this.set({ discovery: { ...this.state.discovery, loading: false } });
      this.pushToast("error", "Resource discovery failed", describeError(error));
    }
  };

  /** Per-resource, individually confirmed fixed *IDN? query. */
  confirmIdentityQuery = async (resourceId: string): Promise<void> => {
    const discovery = this.state.discovery.result;
    if (!discovery) return;
    this.set({ discovery: { ...this.state.discovery, confirming: resourceId } });
    try {
      const result = await this.client.call("station.resource.identityQuery", {
        discoveryId: discovery.discoveryId,
        resourceId,
        confirmed: true,
      });
      this.set({
        discovery: {
          ...this.state.discovery,
          confirming: null,
          identities: {
            ...this.state.discovery.identities,
            [resourceId]: { identity: result.identity, operationId: result.operationId },
          },
        },
      });
    } catch (error) {
      this.set({ discovery: { ...this.state.discovery, confirming: null } });
      this.pushToast("error", "Identity query failed", describeError(error));
    }
  };

  dismissExitRequest = (): void => {
    this.set({ exitRequested: null });
  };

  /** The Agent approved /exit: run the Experiment stop lifecycle. */
  confirmExitRequest = async (): Promise<void> => {
    const project = this.state.project;
    const experimentId = this.state.selection.experimentId;
    this.set({ exitRequested: null });
    if (!project || !experimentId) return;
    try {
      await this.client.call("experiment.stop", { projectId: project.projectId, experimentId });
      this.pushToast("info", "Experiment stopped", "The control combination was shut down by /exit.");
    } catch (error) {
      this.pushToast("error", "Stop failed", describeError(error));
    }
  };

  // ---------- project lifecycle ----------

  private async enterWorkspace(project: DesktopProjectSummary): Promise<void> {
    this.set({ project, busy: true, agentError: null });
    try {
      const result = await this.client.call("initialize", { projectPath: project.path });
      const firstExperiment = result.project.experiments[0];
      this.set({
        project: result.project,
        runtime: result.runtime,
        screen: "workspace",
        history: ["welcome"],
        expandedExperiments: result.project.experiments.map((e) => e.experimentId),
        selection: {
          experimentId: firstExperiment?.experimentId ?? null,
          sessionId: null,
        },
      });
      if (firstExperiment) {
        void this.loadDashboardLayout(firstExperiment.experimentId);
        void this.loadNotebook(firstExperiment.experimentId);
      }
      void this.loadFiles();
      void this.loadSafety();
    } catch (error) {
      this.set({ agentError: describeError(error) });
      throw error;
    } finally {
      this.set({ busy: false });
    }
  }

  openProject = async (path: string, options: { initializeIfNeeded?: boolean } = {}): Promise<void> => {
    this.set({ busy: true });
    try {
      const { project } = await this.client.call("project.open", {
        path,
        ...(options.initializeIfNeeded ? { initializeIfNeeded: true } : {}),
      });
      await this.enterWorkspace(project);
    } finally {
      this.set({ busy: false });
    }
  };

  createProject = async (path: string, name: string): Promise<void> => {
    this.set({ busy: true });
    try {
      const { project } = await this.client.call("project.create", { path, name });
      await this.enterWorkspace(project);
    } finally {
      this.set({ busy: false });
    }
  };

  // ---------- welcome: recents, tutorial, stations ----------

  /** Load everything the Welcome screen shows: recent Projects and Stations. */
  loadWelcome = async (): Promise<void> => {
    await Promise.all([this.loadRecents(), this.loadStations()]);
  };

  loadRecents = async (): Promise<void> => {
    this.set({ recentsLoading: true });
    try {
      const { projects } = await this.client.call("project.recent.list", {});
      this.set({ recents: projects, recentsLoading: false });
    } catch (error) {
      this.set({ recentsLoading: false });
      this.pushToast("error", "Recent Projects unavailable", describeError(error));
    }
  };

  loadStations = async (): Promise<void> => {
    this.set({ stationsLoading: true });
    try {
      const { stations } = await this.client.call("station.list", {});
      this.set({ stations, stationsLoading: false });
    } catch (error) {
      this.set({ stationsLoading: false });
      this.pushToast("error", "Station list unavailable", describeError(error));
    }
  };

  /** Reopen a recent Project. Unavailable paths are refused before any call. */
  openRecentProject = async (entry: RecentProject): Promise<void> => {
    if (!entry.available) {
      this.pushToast("warning", "Project unavailable", `${entry.path} is missing or not an initialized Project.`);
      return;
    }
    await this.openProject(entry.path);
  };

  /** Create the guided tutorial Project with its simulated Station, then open it. */
  runTutorial = async (path?: string): Promise<void> => {
    this.set({ tutorialBusy: true });
    try {
      const { project, station } = await this.client.call("tutorial.create", path ? { path } : {});
      this.pushToast("success", "Tutorial ready", `Sample Project created with simulated Station “${station.name}”.`);
      await this.enterWorkspace(project);
    } catch (error) {
      this.pushToast("error", "Tutorial failed", describeError(error));
    } finally {
      this.set({ tutorialBusy: false });
    }
  };

  /** Import an existing station.yaml into the global Station Registry. */
  importStation = async (input: { sourcePath: string; name?: string }): Promise<boolean> => {
    try {
      const { station } = await this.client.call("station.import", {
        sourcePath: input.sourcePath,
        name: input.name,
      });
      this.set({ stations: [...this.state.stations, station] });
      this.pushToast("success", "Station imported", station.name);
      return true;
    } catch (error) {
      this.pushToast("error", "Station import failed", describeError(error));
      return false;
    }
  };

  /** Native directory picker when the host supports it (VS Code transport);
   * null when cancelled or unsupported (typed-path fallback stays primary). */
  pickDirectory = async (title: string): Promise<string | null> => {
    const transport = this.client.transportWithPicker;
    if (!transport) return null;
    return transport.pickDirectory(title);
  };

  /** Native single-file picker when the host supports it (Station import). */
  pickFile = async (title: string, filters?: Array<{ name: string; extensions: string[] }>): Promise<string | null> => {
    const transport = this.client.transportWithPicker;
    if (!transport?.pickFile) return null;
    return transport.pickFile(title, filters);
  };

  // ---------- station assistant (Builder) ----------

  loadAssistantCatalog = async (): Promise<void> => {
    this.set({ assistant: { ...this.state.assistant, catalogLoading: true } });
    try {
      const { catalog } = await this.client.call("station.assistant.catalog", {});
      this.set({
        assistant: {
          ...this.state.assistant,
          catalog,
          catalogLoading: false,
          // Pre-fill the draft from the catalog's SAFE starter — never the
          // canonical example, whose initial_value writes hardware at load.
          draft: {
            ...this.state.assistant.draft,
            stationYaml: this.state.assistant.draft.stationYaml || catalog.safeStarterYaml,
          },
        },
      });
    } catch (error) {
      this.set({ assistant: { ...this.state.assistant, catalogLoading: false } });
      this.pushToast("error", "Assistant catalog unavailable", describeError(error));
    }
  };

  setAssistantDraft = (patch: Partial<StationAssistantState["draft"]>): void => {
    this.set({
      assistant: {
        ...this.state.assistant,
        draft: { ...this.state.assistant.draft, ...patch },
        validation: null, // edits invalidate the previous validation (TOCTOU)
      },
    });
  };

  validateAssistantDraft = async (): Promise<StationDraftValidation | null> => {
    const { draft } = this.state.assistant;
    if (!draft.name.trim()) {
      this.pushToast("warning", "Station name required", "Name the Station before validating.");
      return null;
    }
    this.set({ assistant: { ...this.state.assistant, validating: true } });
    try {
      const { validation } = await this.client.call("station.draft.validate", {
        name: draft.name.trim(),
        stationYaml: draft.stationYaml,
        ...(draft.controlDescriptorJson.trim() ? { controlDescriptorJson: draft.controlDescriptorJson } : {}),
      });
      this.set({ assistant: { ...this.state.assistant, validation, validating: false } });
      return validation;
    } catch (error) {
      this.set({ assistant: { ...this.state.assistant, validating: false } });
      this.pushToast("error", "Validation failed", describeError(error));
      return null;
    }
  };

  createAssistantStation = async (): Promise<boolean> => {
    const { draft, validation } = this.state.assistant;
    if (!validation?.importable || !validation.validatedHash) return false;
    this.set({ assistant: { ...this.state.assistant, creating: true } });
    try {
      const { station } = await this.client.call("station.create", {
        name: draft.name.trim(),
        stationYaml: draft.stationYaml,
        ...(draft.controlDescriptorJson.trim() ? { controlDescriptorJson: draft.controlDescriptorJson } : {}),
        validatedHash: validation.validatedHash,
      });
      this.set({
        stations: [...this.state.stations, station],
        assistant: {
          ...this.state.assistant,
          creating: false,
          validation: null,
          draft: { name: "", stationYaml: this.state.assistant.catalog?.safeStarterYaml ?? "", controlDescriptorJson: "" },
        },
      });
      this.pushToast("success", "Station created", `${station.name} (${station.controlReadiness})`);
      return true;
    } catch (error) {
      this.set({ assistant: { ...this.state.assistant, creating: false } });
      this.pushToast("error", "Create failed", describeError(error));
      return false;
    }
  };

  /** Register a remote InstrMCP endpoint as a Station. */
  addStationEndpoint = async (input: { name: string; endpoint: DesktopMcpEndpoint }): Promise<boolean> => {
    try {
      const { station } = await this.client.call("station.endpoint.add", input);
      this.set({ stations: [...this.state.stations, station] });
      this.pushToast("success", "Endpoint added", station.name);
      return true;
    } catch (error) {
      this.pushToast("error", "Adding endpoint failed", describeError(error));
      return false;
    }
  };

  refreshRuntime = async (): Promise<void> => {
    const project = this.state.project;
    if (!project) return;
    const { runtime } = await this.client.call("runtime.status", { projectId: project.projectId });
    this.set({ runtime });
  };

  // ---------- Project → Experiment → Session selection ----------

  toggleExperiment = (experimentId: string): void => {
    const expanded = this.state.expandedExperiments.includes(experimentId)
      ? this.state.expandedExperiments.filter((id) => id !== experimentId)
      : [...this.state.expandedExperiments, experimentId];
    this.set({ expandedExperiments: expanded });
  };

  selectExperiment = (experiment: DesktopExperimentSummary): void => {
    this.set({ selection: { experimentId: experiment.experimentId, sessionId: null } });
    void this.loadDashboardLayout(experiment.experimentId);
    void this.loadNotebook(experiment.experimentId);
  };

  selectSession = (experiment: DesktopExperimentSummary, session: DesktopSessionSummary): void => {
    this.set({ selection: { experimentId: experiment.experimentId, sessionId: session.sessionId } });
    if (this.state.dashboard.experimentId !== experiment.experimentId) {
      void this.loadDashboardLayout(experiment.experimentId);
    }
    void this.loadNotebook(experiment.experimentId);
  };

  // ---------- agent interaction ----------

  sendPrompt = async (text: string): Promise<void> => {
    const trimmed = text.trim();
    if (!trimmed || this.state.turnActive) return;
    this.set({
      stream: [...this.state.stream, { kind: "user", id: (streamSeq += 1), text: trimmed }],
      turnActive: true,
      agentError: null,
    });
    try {
      await this.client.call("prompt", { text: trimmed });
    } catch (error) {
      this.set({ agentError: describeError(error), turnActive: false });
    }
  };

  abort = async (): Promise<void> => {
    try {
      await this.client.call("abort", {});
    } catch (error) {
      this.set({ agentError: describeError(error) });
    }
  };

  requestCompletion = async (text: string, cursor: number): Promise<Array<{ value: string; description: string }>> => {
    try {
      const { candidates } = await this.client.call("complete", { text, cursor });
      return candidates;
    } catch {
      return [];
    }
  };

  // ---------- settings (BYOK) ----------

  loadSettings = async (): Promise<void> => {
    this.set({ settings: { ...this.state.settings, loading: true, error: null } });
    try {
      const [config, models] = await Promise.all([
        this.client.call("config.get", {}),
        this.client.call("model.list", {}),
      ]);
      this.set({
        settings: {
          ...this.state.settings,
          loading: false,
          providers: config.configuredProviders,
          defaultModel: config.defaultModel,
          thinkingLevel: config.thinkingLevel,
          environment: config.environment,
          models: models.models,
        },
      });
    } catch (error) {
      this.set({ settings: { ...this.state.settings, loading: false, error: describeError(error) } });
    }
  };

  saveProvider = async (input: {
    provider: string;
    baseUrl?: string;
    apiKey: string;
    defaultModel: string;
    thinkingLevel: DesktopThinkingLevel;
  }): Promise<boolean> => {
    this.set({ settings: { ...this.state.settings, saving: true, error: null } });
    try {
      const result = await this.client.call("config.saveProvider", input);
      await this.loadSettings();
      this.set({
        settings: {
          ...this.state.settings,
          defaultModel: result.defaultModel,
          thinkingLevel: result.thinkingLevel,
        },
      });
      this.pushToast(
        "success",
        "Provider saved",
        `${result.provider} → ${result.defaultModel} (effort: ${result.thinkingLevel}). Stored in ~/.qdevbot/config/.`,
      );
      return true;
    } catch (error) {
      this.set({
        settings: { ...this.state.settings, saving: false, error: describeError(error) },
      });
      return false;
    } finally {
      this.set({ settings: { ...this.state.settings, saving: false } });
    }
  };

  verifyProvider = async (provider: string): Promise<DesktopResponsePayloads["config.verifyProvider"] | null> => {
    try {
      const result = await this.client.call("config.verifyProvider", { provider });
      if (result.credentialAccepted && result.reachable) {
        this.pushToast("success", "Provider verified", `${provider}: ${result.message} (${result.latencyMs} ms)`);
      } else {
        this.pushToast("warning", "Verification issue", `${provider}: ${result.message}`);
      }
      return result;
    } catch (error) {
      this.pushToast("error", "Verification failed", describeError(error));
      return null;
    }
  };

  removeProvider = async (provider: string): Promise<boolean> => {
    try {
      await this.client.call("config.removeProvider", { provider, confirm: true });
      await this.loadSettings();
      this.pushToast("info", "Provider removed", `${provider} credentials deleted from ~/.qdevbot/config/.`);
      return true;
    } catch (error) {
      this.pushToast("error", "Removal failed", describeError(error));
      return false;
    }
  };

  filterModels = async (provider?: string): Promise<void> => {
    try {
      const { models } = await this.client.call("model.list", provider ? { provider } : {});
      this.set({ settings: { ...this.state.settings, models, modelFilter: provider } });
    } catch (error) {
      this.set({ settings: { ...this.state.settings, error: describeError(error) } });
    }
  };
}

function describeError(error: unknown): string {
  if (error instanceof DesktopRequestError) {
    return error.recoverable ? error.message : `${error.message} (not recoverable)`;
  }
  return error instanceof Error ? error.message : String(error);
}

// ---------- React bindings ----------

const StoreContext = createContext<DesktopStore | null>(null);

export const StoreProvider = StoreContext.Provider;

export function useDesktopStore(): DesktopStore {
  const store = useContext(StoreContext);
  if (!store) throw new Error("Desktop store is not provided.");
  return store;
}

export function useDesktopState(): DesktopState {
  const store = useDesktopStore();
  return useSyncExternalStore(store.subscribe, store.getState);
}
