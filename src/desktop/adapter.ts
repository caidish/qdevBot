import { createHash, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  readdirSync,
} from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSessionEntries, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { parse as parseYaml } from "yaml";
import { createQdevBotSession, type QdevBotSession } from "../agent.js";
import { qdevbotHome, qdevbotUserHome } from "../qdevbot-home.js";
import { repairMissingZeroTurnSessionFile } from "../session-file-persistence.js";
import type { InstrMCPAdapter } from "../mcp/instrmcp-adapter.js";
import {
  getQdevBotDir,
  getSessionsDir,
  getWorkspaceDir,
  initializeUserDir,
  isInitialized,
  syncWorkspaceFromTemplate,
  type MCPServerConfig,
} from "../config.js";
import { subscribeToSession } from "../events.js";
import { runSessionMaintenance } from "../session-maintenance.js";
import { computeBudgetReport, GoalStore } from "../goal/store.js";
import { readPlanArtifact } from "../planning/plan-artifacts.js";
import { TodoStore } from "../planning/store.js";
import { matchCommandsWithInfo } from "../tui/commands.js";
import {
  DesktopHarnessCommandExecutor,
  type DesktopHarnessStopReconciliation,
} from "./harness-commands.js";
import {
  DESKTOP_REQUEST_METHODS,
  DESKTOP_ADAPTER_CAPABILITIES,
  DESKTOP_SCHEMA_VERSION,
  QDEVBOT_CODE_OSS_REVISION,
  QDEVBOT_DESKTOP_ADAPTER_VERSION,
  type DesktopAgentProfile,
  type DesktopEvent,
  type DesktopEventPayloads,
  type DesktopEventType,
  type DesktopExperimentSummary,
  type DesktopHarnessState,
  type DesktopInstrMcpConfiguration,
  type DesktopInstrMcpParamFilter,
  type DesktopKernelMode,
  type DesktopMcpEndpoint,
  type DesktopObservabilitySnapshot,
  type DesktopRequest,
  type DesktopRequestMethod,
  type DesktopRawLogSource,
  type DesktopResponse,
  type DesktopSessionSummary,
  type DesktopSessionViewItem,
  type DesktopStationAssistantImportPackageBindingV2,
  type DesktopStationControlDescriptorV1,
  type DesktopStationHealth,
  type DesktopStationSummary,
  type DesktopTutorialJourneyState,
} from "./contract.js";
import { DesktopProjectStore, validateDesktopProjectPath } from "./project-store.js";
import { DesktopProjectDataService } from "./project-data-service.js";
import { DesktopConfigService } from "./config-service.js";
import {
  DesktopStationRegistry,
  type DesktopStationDriverProbeReceiptVerifier,
  type DesktopStationDriverProbeRuntimeVerifier,
  type DesktopStationDriverExecutionAuthorizationReceiptVerifier,
  type DesktopStationDriverExecutionAuthorizationRuntimeVerifier,
  type DesktopStationRecord,
  type DesktopStationSnapshot,
} from "./station-registry.js";
import { DesktopStationDraftService } from "./station-draft-service.js";
import { readPinnedStationImportFile } from "./station-import-file.js";
import { DesktopStationImportMigrationService } from "./station-import-migration-service.js";
import { prepareStationImport } from "./station-import-preparation-service.js";
import { DesktopStationDriverAssistantService } from "./station-driver-assistant-service.js";
import { DesktopInstalledPackageDriverService } from "./installed-package-driver-service.js";
import { DesktopStationProfileRevisionService } from "./station-profile-revision-service.js";
import { DesktopStationPromotionService } from "./station-promotion-service.js";
import {
  isReviewedStationSafetyProviderPackageAvailable,
  loadReviewedStationSafetyProviderPackage,
} from "./station-safety-provider-package-loader.js";
import { DesktopStationSafetyProviderPackageService } from "./station-safety-provider-package-service.js";
import { DesktopStationOwnedVirtualStateHost } from "./station-owned-virtual-state.js";
import { DesktopStationDriverProbeService } from "./station-driver-probe-service.js";
import { DesktopStationConnectivityService } from "./station-connectivity-service.js";
import { DesktopStationDriverConnectivityRunner } from "./station-driver-connectivity-runner.js";
import {
  DesktopStationDriverCapabilityService,
  type DesktopStationDriverReviewedCapability,
} from "./station-driver-capability-service.js";
import type { DesktopStructuredStationV1 } from "./station-yaml-builder-service.js";
import {
  createDesktopDriverProbeSandbox,
  type DesktopDriverProbeSandbox,
} from "./macos-driver-probe-sandbox.js";
import { DesktopAuditStore } from "./audit-store.js";
import { DesktopRawLogStore } from "./raw-log-store.js";
import { DesktopRecentProjects } from "./recent-projects.js";
import {
  DesktopLifecycleSupervisor,
  type DesktopRuntimeDriver,
} from "./lifecycle-supervisor.js";
import {
  captureFrozenStationExecutionPayload,
  LocalDesktopRuntimeDriver,
} from "./local-runtime-driver.js";
import {
  SIMULATED_STATION_PROVIDER_ID,
  SIMULATED_STATION_PROVIDER_REVISION,
  simulatedStationControlDescriptor,
} from "./simulated-station-provider.js";
import {
  DECLARATIVE_STATION_SAFETY_PROVIDER_ID,
  DECLARATIVE_STATION_SAFETY_PROVIDER_REVISION,
  DesktopDeclarativeStationSafetyProvider,
  isDeclarativeStationSafetyDescriptor,
} from "./declarative-station-safety.js";
import { runDeclarativeStationSafety } from "./declarative-station-safety-runner.js";
import {
  DesktopRuntimeEnvironmentService,
  frozenSourceAuthorizationRuntimeIsCompatible,
  installedPackageAuthorityMatchesRuntime,
  runtimeFingerprintEvidenceMatches,
} from "./runtime-environment-service.js";
export { frozenSourceAuthorizationRuntimeIsCompatible } from "./runtime-environment-service.js";
import { DesktopManagedRuntimeService } from "./managed-runtime-service.js";
import { resolveFrozenPackageRuntime } from "./frozen-runtime-recovery.js";
import { DesktopStationResourceService } from "./station-resource-service.js";
import { DesktopCredentialStore } from "./credential-store.js";
import { DesktopStationHealthService } from "./station-health-service.js";
import { DesktopDataProvenanceService } from "./data-provenance-service.js";
import { DesktopDiagnosticsService } from "./diagnostics-service.js";
import { DesktopSessionArchiveStore } from "./session-archive-store.js";
import {
  DesktopTutorialJourneyService,
  type DesktopTutorialAuthorityEvent,
} from "./tutorial-journey-service.js";
import { DESKTOP_AGENT_BLOCKED_INSTRMCP_TOOLS } from "../mcp/instrmcp-adapter.js";
import { isToolError } from "../hooks/reflection.js";
import { renameReplaceSync } from "./platform-filesystem.js";

function validateInstrMcpToolName(value: string): string {
  const name = value.trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(name)) {
    throw new Error("InstrMCP tool name is invalid.");
  }
  return name;
}

const AGENT_RAW_LOG_EVENTS = new Set<DesktopEventType>([
  "agent.turn.started",
  "agent.turn.completed",
  "agent.tool.started",
  "agent.tool.completed",
  "agent.error",
  "agent.view.clear",
  "approval.pending",
  "approval.resolved",
  "experiment.exit.requested",
  "desktop.settings.requested",
]);

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function publicTutorialCellSource(journey: DesktopTutorialJourneyState): string {
  const literal = (value: unknown) => JSON.stringify(value);
  return [
    `# qdevbot-tutorial-run: ${journey.runId}`,
    "from pathlib import Path",
    `measurement_id = ${literal(journey.expectedMeasurementId)}`,
    `relative_path = ${literal(journey.expectedOutputPath)}`,
    "output = Path.cwd().parents[1] / relative_path",
    "output.parent.mkdir(parents=True, exist_ok=True)",
    "rows = ['gate,current', '-0.2,-2e-9', '0.0,0.0', '0.2,2e-9']",
    "demo_gate.dac1(-0.2)",
    "qdevbot_publish_observability({'measurements': [{'measurementId': measurement_id, 'completed': 1, 'total': 3, 'unit': 'points', 'status': 'running', 'series': {'current': [{'x': -0.2, 'y': -2e-9}]}}], 'outputs': []})",
    "demo_gate.dac1(0.2)",
    "output.write_bytes((chr(10).join(rows) + chr(10)).encode('utf-8'))",
    "demo_gate.dac1(0.0)",
    "qdevbot_publish_observability({'measurements': [{'measurementId': measurement_id, 'completed': 3, 'total': 3, 'unit': 'points', 'status': 'completed', 'series': {'current': [{'x': -0.2, 'y': -2e-9}, {'x': 0.0, 'y': 0.0}, {'x': 0.2, 'y': 2e-9}]}, 'map': {'xChannel': 'gate', 'yChannel': 'repeat', 'valueChannel': 'current', 'width': 3, 'height': 1, 'values': [-2e-9, 0.0, 2e-9]}}], 'outputs': [{'outputId': measurement_id + '-csv', 'measurementId': measurement_id, 'relativePath': relative_path, 'sourceKind': 'qdevbot'}]})",
    "print('Tutorial simulated scan complete:', measurement_id, relative_path)",
  ].join("\n");
}

function publicTutorialPrompt(journey: DesktopTutorialJourneyState): string {
  const cellSource = publicTutorialCellSource(journey);
  return [
    `QDevBot Desktop guided Tutorial run: ${journey.runId}`,
    "Your first action must be a todo_write tool call that publishes a concise, non-empty multi-step Tutorial task plan. This checklist is Tutorial evidence, not the CLI Plan artifact: do not merely describe it in prose, and do not call any notebook or instrmcp tool until todo_write succeeds.",
    "Keep the Tutorial checklist current with todo_write as work progresses. Do not claim success before every item below has authoritative evidence.",
    `Work only in the already-open control notebook ${journey.notebookPath}. This Tutorial is scripted: do not inspect tools, variables, files, schemas, instruments, or the notebook, and do not redesign the scan.`,
    "After todo_write succeeds, call the instrmcp proxy with exactly tool=notebook_add_cell and args={cell_type:'code', position:'end', content:<the exact source below>}. These are the complete accepted argument names; do not use code, source, execute, or any other field.",
    "Use this Python source byte-for-byte as the content argument (preserve newlines and do not add time.sleep):",
    "```python",
    cellSource,
    "```",
    "Only after notebook_add_cell returns success=true, immediately call the instrmcp proxy with tool=notebook_execute_active_cell and args={}. That call must wait for the existing JupyterLab consent dialog; never use notebook_execute_code or bypass consent.",
    "After the result is saved and visible, stop and wait for the guided recovery step. Do not replay an interrupted cell or measurement.",
  ].join("\n");
}

function validateInstrMcpParamFilter(value: DesktopInstrMcpParamFilter): DesktopInstrMcpParamFilter {
  if (!value || typeof value !== "object" || typeof value.enabled !== "boolean") {
    throw new Error("InstrMCP parameter filter is invalid.");
  }
  if (!value.drivers || typeof value.drivers !== "object" || Array.isArray(value.drivers)) {
    throw new Error("InstrMCP parameter-filter drivers must be an object.");
  }
  const entries = Object.entries(value.drivers);
  if (entries.length > 100) throw new Error("InstrMCP parameter filter may contain at most 100 drivers.");
  const drivers: DesktopInstrMcpParamFilter["drivers"] = {};
  for (const [rawDriver, filter] of entries) {
    const driver = rawDriver.trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(driver)) {
      throw new Error(`InstrMCP driver name is invalid: ${rawDriver}.`);
    }
    if (!filter || !Array.isArray(filter.hidden) || filter.hidden.length > 500) {
      throw new Error(`InstrMCP hidden-parameter list is invalid for driver: ${driver}.`);
    }
    const hidden = filter.hidden.map((rawPattern) => {
      const pattern = rawPattern.trim();
      if (!pattern || pattern.length > 200 || !/^[a-zA-Z0-9_.*:-]+$/.test(pattern)) {
        throw new Error(`InstrMCP parameter pattern is invalid for driver ${driver}: ${rawPattern}.`);
      }
      return pattern;
    });
    drivers[driver] = { hidden: [...new Set(hidden)] };
  }
  return { enabled: value.enabled, drivers };
}

function stationInstrumentInventory(stationYaml: string): DesktopInstrMcpConfiguration["instruments"] {
  const parsed = parseYaml(stationYaml) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Frozen Station Profile must contain a YAML object.");
  }
  const instruments = (parsed as Record<string, unknown>).instruments;
  if (!instruments || typeof instruments !== "object" || Array.isArray(instruments)) {
    throw new Error("Frozen Station Profile does not contain an instrument map.");
  }
  return Object.entries(instruments as Record<string, unknown>).map(([name, rawInstrument]) => {
    if (!rawInstrument || typeof rawInstrument !== "object" || Array.isArray(rawInstrument)) {
      throw new Error(`Frozen Station instrument ${name} is invalid.`);
    }
    const instrument = rawInstrument as Record<string, unknown>;
    const rawParameters = instrument.parameters;
    const parameterEntries = rawParameters && typeof rawParameters === "object" && !Array.isArray(rawParameters)
      ? Object.entries(rawParameters as Record<string, unknown>)
      : [];
    const parameters = parameterEntries.map(([path]) => path);
    const parameterMetadata = Object.fromEntries(parameterEntries.flatMap(([path, rawParameter]) => {
      if (!rawParameter || typeof rawParameter !== "object" || Array.isArray(rawParameter)) return [];
      const parameter = rawParameter as Record<string, unknown>;
      const metadata = {
        ...(typeof parameter.alias === "string" && parameter.alias.trim() ? { alias: parameter.alias.trim() } : {}),
        ...(typeof parameter.label === "string" && parameter.label.trim() ? { label: parameter.label.trim() } : {}),
        ...(typeof parameter.unit === "string" && parameter.unit.trim() ? { unit: parameter.unit.trim() } : {}),
      };
      return Object.keys(metadata).length > 0 ? [[path, metadata] as const] : [];
    }));
    return {
      name,
      ...(typeof instrument.type === "string" && instrument.type.trim()
        ? { type: instrument.type.trim() }
        : {}),
      parameters: [...new Set(parameters)],
      ...(Object.keys(parameterMetadata).length > 0 ? { parameterMetadata } : {}),
    };
  });
}

function mergeInstrumentInventory(
  declared: DesktopInstrMcpConfiguration["instruments"],
  discovered: DesktopInstrMcpConfiguration["instruments"],
): DesktopInstrMcpConfiguration["instruments"] {
  const discoveredByName = new Map(discovered.map((instrument) => [instrument.name, instrument]));
  const merged = declared.map((instrument) => {
    const live = discoveredByName.get(instrument.name);
    discoveredByName.delete(instrument.name);
    const aliases = new Set(Object.values(instrument.parameterMetadata ?? {})
      .map((metadata) => metadata.alias)
      .filter((alias): alias is string => Boolean(alias)));
    return {
      name: instrument.name,
      ...(live?.type || instrument.type ? { type: live?.type ?? instrument.type } : {}),
      parameters: [...new Set([
        ...(instrument.parameters ?? []),
        ...(live?.parameters ?? []).filter((parameter) => !aliases.has(parameter)),
      ])],
      ...(instrument.parameterMetadata || live?.parameterMetadata ? {
        parameterMetadata: {
          ...(live?.parameterMetadata ?? {}),
          ...(instrument.parameterMetadata ?? {}),
        },
      } : {}),
    };
  });
  return [...merged, ...discoveredByName.values()].map((instrument) => structuredClone(instrument));
}

const MAX_SESSION_VIEW_FILE_BYTES = 32 * 1024 * 1024;
const MAX_SESSION_VIEW_ITEMS = 1_000;
const MAX_SESSION_VIEW_VALUE_CHARS = 32_000;

function sessionTimestamp(value: unknown, fallback: string): string {
  const parsed = typeof value === "number" ? new Date(value) : new Date(String(value ?? ""));
  return Number.isNaN(parsed.valueOf()) ? fallback : parsed.toISOString();
}

function sessionContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return String(content ?? "");
  return content.map((part) => {
    if (!part || typeof part !== "object") return "";
    const value = part as Record<string, unknown>;
    if (value.type === "text") return String(value.text ?? "");
    if (value.type === "image") return "[Image omitted from Desktop history]";
    return "";
  }).filter(Boolean).join("\n");
}

function completedAssistantText(message: unknown): string {
  if (!message || typeof message !== "object" || Array.isArray(message)) return "";
  const candidate = message as Record<string, unknown>;
  if (candidate.role !== "assistant" || !Array.isArray(candidate.content)) return "";
  return candidate.content.map((part) => {
    if (!part || typeof part !== "object") return "";
    const value = part as Record<string, unknown>;
    return value.type === "text" ? String(value.text ?? "") : "";
  }).join("");
}

function completedAgentText(messages: unknown[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const text = completedAssistantText(messages[index]);
    if (text) return text;
  }
  return "";
}

function sessionViewValue(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") {
    return value.length <= MAX_SESSION_VIEW_VALUE_CHARS
      ? value
      : `${value.slice(0, MAX_SESSION_VIEW_VALUE_CHARS)}… [truncated]`;
  }
  if (depth >= 6) return "[nested value omitted]";
  if (Array.isArray(value)) return value.slice(0, 100).map((item) => sessionViewValue(item, depth + 1));
  if (!value || typeof value !== "object") return String(value);
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .slice(0, 100)
    .map(([key, item]) => [key, sessionViewValue(item, depth + 1)]));
}

function currentSessionBranch(entries: SessionEntry[], historyLeafId?: string): SessionEntry[] {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const branch: SessionEntry[] = [];
  let cursor = historyLeafId ? byId.get(historyLeafId) : entries.at(-1);
  if (historyLeafId && !cursor) throw new Error("The archived Agent history leaf is unavailable.");
  const visited = new Set<string>();
  while (cursor && !visited.has(cursor.id)) {
    branch.push(cursor);
    visited.add(cursor.id);
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
  }
  return branch.reverse();
}

function plannerArtifactPaths(branch: SessionEntry[]): string[] {
  const plannerDelegateCalls = new Set<string>();
  const paths: string[] = [];
  for (const entry of branch) {
    if (entry.type !== "message") continue;
    const message = entry.message as unknown as Record<string, unknown>;
    if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const rawPart of message.content) {
        if (!rawPart || typeof rawPart !== "object") continue;
        const part = rawPart as Record<string, unknown>;
        if (part.type !== "toolCall" || part.name !== "delegate" || typeof part.id !== "string") continue;
        const args = part.arguments;
        if (!args || typeof args !== "object" || Array.isArray(args)) continue;
        const tasks = (args as Record<string, unknown>).tasks;
        if (Array.isArray(tasks) && tasks.some((task) => (
          task && typeof task === "object" && !Array.isArray(task) && (task as Record<string, unknown>).role === "planner"
        ))) {
          plannerDelegateCalls.add(part.id);
        }
      }
      continue;
    }
    if (
      message.role !== "toolResult"
      || message.isError === true
      || typeof message.toolCallId !== "string"
      || !plannerDelegateCalls.has(message.toolCallId)
    ) continue;
    const text = sessionContentText(message.content);
    try {
      const results = JSON.parse(text) as unknown;
      if (!Array.isArray(results)) continue;
      for (const result of results) {
        if (!result || typeof result !== "object" || Array.isArray(result)) continue;
        const record = result as Record<string, unknown>;
        if (record.role !== "planner" || record.status !== "completed" || !Array.isArray(record.dataPaths)) continue;
        for (const path of record.dataPaths) if (typeof path === "string") paths.push(path);
      }
    } catch {
      // Only the delegate tool's canonical structured planner result is evidence.
    }
  }
  return paths;
}

function sessionPlanFromBranch(workspacePath: string, branch: SessionEntry[]) {
  for (const path of plannerArtifactPaths(branch).reverse()) {
    const plan = readPlanArtifact(workspacePath, path);
    if (plan) return plan;
  }
  return null;
}

function sessionViewItems(entries: SessionEntry[], historyLeafId?: string): { items: DesktopSessionViewItem[]; truncated: boolean } {
  const items: DesktopSessionViewItem[] = [];
  const toolItems = new Map<string, number>();
  for (const entry of currentSessionBranch(entries, historyLeafId)) {
    if (entry.type !== "message" && entry.type !== "custom_message") continue;
    const message = entry.type === "message"
      ? entry.message as unknown as Record<string, unknown>
      : {
          role: "custom",
          content: entry.content,
          display: entry.display,
          timestamp: entry.timestamp,
        };
    const role = message.role;
    const timestamp = sessionTimestamp(message.timestamp, entry.timestamp);
    if (role === "user" || (role === "custom" && message.display === true)) {
      const text = sessionContentText(message.content);
      if (text) items.push({ kind: "user", id: entry.id, text, timestamp });
      continue;
    }
    if (role === "assistant" && Array.isArray(message.content)) {
      for (const [index, rawPart] of message.content.entries()) {
        if (!rawPart || typeof rawPart !== "object") continue;
        const part = rawPart as Record<string, unknown>;
        if (part.type === "text" && String(part.text ?? "")) {
          items.push({ kind: "assistant", id: `${entry.id}:text:${index}`, text: String(part.text), timestamp });
        } else if (part.type === "thinking" && String(part.thinking ?? "")) {
          items.push({ kind: "thinking", id: `${entry.id}:thinking:${index}`, text: String(part.thinking), timestamp });
        } else if (part.type === "toolCall") {
          const toolCallId = String(part.id ?? `${entry.id}:${index}`);
          toolItems.set(toolCallId, items.length);
          items.push({
            kind: "tool",
            id: `${entry.id}:tool:${index}`,
            toolCallId,
            name: String(part.name ?? "tool"),
            input: sessionViewValue(part.arguments),
            status: "running",
            timestamp,
          });
        }
      }
      if (typeof message.errorMessage === "string" && message.errorMessage) {
        items.push({ kind: "assistant", id: `${entry.id}:error`, text: message.errorMessage, timestamp });
      }
      continue;
    }
    if (role === "toolResult") {
      const toolCallId = String(message.toolCallId ?? entry.id);
      const existingIndex = toolItems.get(toolCallId);
      const output = Array.isArray(message.content)
        ? sessionContentText(message.content)
        : sessionViewValue(message.content);
      if (existingIndex !== undefined) {
        const existing = items[existingIndex];
        if (existing?.kind === "tool") {
          items[existingIndex] = { ...existing, output, isError: message.isError === true, status: "done" };
        }
      } else {
        items.push({
          kind: "tool",
          id: entry.id,
          toolCallId,
          name: String(message.toolName ?? "tool"),
          input: null,
          output,
          isError: message.isError === true,
          status: "done",
          timestamp,
        });
      }
      continue;
    }
    if (role === "bashExecution") {
      items.push({
        kind: "tool",
        id: entry.id,
        toolCallId: entry.id,
        name: "bash",
        input: { command: sessionViewValue(message.command) },
        output: sessionViewValue(message.output),
        isError: typeof message.exitCode === "number" && message.exitCode !== 0,
        status: "done",
        timestamp,
      });
    }
  }
  return {
    items: items.slice(-MAX_SESSION_VIEW_ITEMS),
    truncated: items.length > MAX_SESSION_VIEW_ITEMS,
  };
}

function pathWithinOrEqual(candidate: string, root: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!!rel && !rel.startsWith("..") && !isAbsolute(rel));
}

function inferAgentSessionIdFromRef(sessionRef: string): string | null {
  const match = basename(sessionRef).match(/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_(.+)\.jsonl$/);
  return match?.[1] ?? null;
}

function realpathOrNull(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

function isTrustedUnmaterializedSessionRef(sessionRef: string, projectPath: string): boolean {
  if (extname(sessionRef) !== ".jsonl" || !inferAgentSessionIdFromRef(sessionRef)) return false;
  const parent = realpathOrNull(dirname(sessionRef));
  if (!parent) return false;
  const trustedRoots = [realpathOrNull(getSessionsDir()), realpathOrNull(projectPath)]
    .filter((item): item is string => Boolean(item));
  return trustedRoots.some((root) => pathWithinOrEqual(parent, root));
}

function readPersistentSessionHistory(sessionRef: string, projectPath: string, options: {
  allowUnmaterialized?: boolean;
  fallbackAgentSessionId?: string;
} = {}): {
  agentSessionId: string;
  entries: SessionEntry[];
} {
  const path = resolve(sessionRef);
  if (!existsSync(path)) {
    if (options.allowUnmaterialized && isTrustedUnmaterializedSessionRef(path, projectPath)) {
      return {
        agentSessionId: inferAgentSessionIdFromRef(path) ?? options.fallbackAgentSessionId ?? randomUUID(),
        entries: [],
      };
    }
    throw new Error("The persistent Agent history file is unavailable.");
  }
  const stats = lstatSync(path);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error("The persistent Agent history reference is not a regular file.");
  }
  if (stats.size > MAX_SESSION_VIEW_FILE_BYTES) {
    throw new Error("The persistent Agent history is too large to display safely.");
  }
  const parsed = parseSessionEntries(readFileSync(path, "utf8"));
  const header = parsed.find((entry) => entry.type === "session");
  if (!header || resolve(header.cwd) !== resolve(projectPath)) {
    throw new Error("The persistent Agent history does not belong to this Desktop Project.");
  }
  return {
    agentSessionId: header.id,
    entries: parsed.filter((entry): entry is SessionEntry => entry.type !== "session"),
  };
}

function historicalHarnessState(
  session: DesktopSessionSummary,
  entries: SessionEntry[],
  agentSessionId: string,
  agentStateDirectory: string,
): DesktopHarnessState {
  const goalState = new GoalStore(agentSessionId, { goalsDir: join(agentStateDirectory, "goals") }).list();
  const endedAt = session.endedAt ? Date.parse(session.endedAt) : Number.NaN;
  const budgetNow = Number.isFinite(endedAt) ? endedAt : Date.now();
  const goalBudget = goalState.active ? computeBudgetReport(goalState.active, budgetNow) : null;
  const todos = new TodoStore(agentSessionId, { todosDir: join(agentStateDirectory, "todos") }).load();
  const workspacePath = join(agentStateDirectory, "workspace");
  const branch = currentSessionBranch(entries);
  const modelChange = [...branch].reverse().find((entry) => entry.type === "model_change");
  const thinkingChange = [...branch].reverse().find((entry) => entry.type === "thinking_level_change");
  const fallbackSeparator = session.model.indexOf("/");
  return {
    goal: goalState.active ? {
      id: goalState.active.goalId,
      objective: goalState.active.objective,
      completionCriterion: goalState.active.completionCriterion,
      status: session.status !== "starting" && session.status !== "running" && goalState.active.status === "active"
        ? "paused"
        : goalState.active.status,
      turnsUsed: goalState.active.turnsUsed,
      tokensUsed: goalState.active.tokensUsed,
      wallClockMs: goalBudget!.wallClockMs,
      budgetLimits: goalState.active.budgetLimits,
      terminalReason: goalState.active.terminalReason,
      lastRecap: goalState.active.lastRecap,
    } : null,
    queue: goalState.queue.map((item, index) => ({ id: item.id, objective: item.objective, position: index + 1 })),
    loop: { active: false, iteration: 0 },
    todos,
    subagents: [],
    backgroundTasks: [],
    execution: { agentTurnRunning: false, modeRunning: false },
    model: {
      provider: modelChange?.provider ?? (fallbackSeparator >= 0 ? session.model.slice(0, fallbackSeparator) : "unknown"),
      modelId: modelChange?.modelId ?? (fallbackSeparator >= 0 ? session.model.slice(fallbackSeparator + 1) : session.model),
      thinkingLevel: thinkingChange?.thinkingLevel ?? "recorded default",
    },
    context: null,
    memory: { categories: [] },
    mcp: { connected: false, toolNames: [] },
    plan: sessionPlanFromBranch(workspacePath, branch),
    workspace: { path: workspacePath },
    approval: { pending: false },
  };
}

export type DesktopAgentBridgeEvent = {
  [E in DesktopEventType]: { eventType: E; payload: DesktopEventPayloads[E] };
}[DesktopEventType];

export interface DesktopAgentBridge {
  readonly sessionRef?: string;
  prompt(text: string): Promise<void>;
  abort(): Promise<void>;
  reconcileForStop(timeoutMs: number): Promise<DesktopHarnessStopReconciliation>;
  dispose(): Promise<void>;
  continueAfterResume(health?: DesktopStationHealth): Promise<void>;
  subscribe(listener: (event: DesktopAgentBridgeEvent) => void): () => void;
  getHarnessState(): DesktopHarnessState;
  getInstrMcpConfiguration(): DesktopInstrMcpConfiguration;
  setInstrMcpToolEnabled(toolName: string, enabled: boolean): DesktopInstrMcpConfiguration;
  setInstrMcpParamFilter(paramFilter: DesktopInstrMcpParamFilter): DesktopInstrMcpConfiguration;
}

export interface CreateDesktopAgentBridgeOptions {
  cwd: string;
  model?: string;
  thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
  profile?: DesktopAgentProfile;
  resumeSession?: string;
  instrMcpConfig?: MCPServerConfig;
  instrMcpAdapter?: InstrMCPAdapter;
  instrumentAccess: "disabled" | "required";
}

export type DesktopAgentBridgeFactory = (
  options: CreateDesktopAgentBridgeOptions,
) => Promise<DesktopAgentBridge>;

interface DesktopAgentBinding {
  readonly agent: DesktopAgentBridge;
  readonly experimentId: string | null;
  readonly sessionId: string | null;
  readonly mode: DesktopKernelMode | "project";
  unsubscribe: () => void;
}

export interface DesktopAdapterOptions {
  createAgentBridge?: DesktopAgentBridgeFactory;
  emitEvent?: (event: DesktopEvent) => void;
  configService?: DesktopConfigService;
  runtimeEnvironmentService?: DesktopRuntimeEnvironmentService;
  managedRuntimeService?: DesktopManagedRuntimeService;
  stationResourceService?: DesktopStationResourceService;
  credentialStore?: DesktopCredentialStore;
  stationRegistry?: DesktopStationRegistry;
  stationDraftService?: DesktopStationDraftService;
  stationDriverAssistantService?: DesktopStationDriverAssistantService;
  installedPackageDriverService?: DesktopInstalledPackageDriverService;
  stationDriverCapabilityService?: DesktopStationDriverCapabilityService;
  stationProfileRevisionService?: DesktopStationProfileRevisionService;
  stationPromotionService?: DesktopStationPromotionService;
  stationDriverProbeService?: DesktopStationDriverProbeService;
  stationConnectivityService?: DesktopStationConnectivityService;
  stationDriverConnectivityRunner?: DesktopStationDriverConnectivityRunner;
  driverProbeSandbox?: DesktopDriverProbeSandbox;
  checkStation?: (station: DesktopStationRecord, allowIdentityQueries: boolean) => Promise<DesktopStationHealth>;
  recentProjects?: DesktopRecentProjects;
  agentStateDirectory?: string;
  createRuntimeDriver?: (project: DesktopProjectStore) => DesktopRuntimeDriver;
  allowHeadlessSafetyProviderOnlyControl?: boolean;
  adapterVersion?: string;
  codeOssRevision?: string;
}

function controlDescriptorCandidates(profilePath: string): string[] {
  const extension = extname(profilePath);
  const base = extension ? profilePath.slice(0, -extension.length) : profilePath;
  return [...new Set([join(dirname(profilePath), "station.control.json"), `${base}.control.json`])];
}

function pathEntryExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export class QdevBotDesktopAgentBridge implements DesktopAgentBridge {
  readonly sessionRef?: string;
  private readonly listeners = new Set<(event: DesktopAgentBridgeEvent) => void>();
  private readonly unsubscribers: Array<() => void> = [];
  private lastUsage: Record<string, number> | undefined;
  private loopState: DesktopHarnessState["loop"] = { active: false, iteration: 0 };
  private readonly commands: DesktopHarnessCommandExecutor;

  constructor(private readonly bot: QdevBotSession) {
    this.sessionRef = bot.sessionManager.getSessionFile();
    this.commands = new DesktopHarnessCommandExecutor(bot, {
      emitText: (text) => this.publish({ eventType: "agent.message.delta", payload: { text } }),
      emitState: () => this.publishHarnessState(),
      clearView: () => this.publish({ eventType: "agent.view.clear", payload: {} }),
      requestExit: () => this.publish({ eventType: "experiment.exit.requested", payload: { source: "slash-command" } }),
      requestSettings: (section) => this.publish({ eventType: "desktop.settings.requested", payload: { section } }),
      setLoopState: (state) => { this.loopState = state; },
    });
    this.unsubscribers.push(subscribeToSession(bot.session, {
      onTextDelta: (text) => {
        this.commands.observeTextDelta(text);
        this.publish({ eventType: "agent.message.delta", payload: { text } });
      },
      onThinkingDelta: (text) => this.publish({ eventType: "agent.thinking.delta", payload: { text } }),
      onToolStartWithId: (toolCallId, name, input) => this.publish({
        eventType: "agent.tool.started",
        payload: { toolCallId, name, input },
      }),
      onToolUpdate: (toolCallId, name, partialResult) => this.publish({
        eventType: "agent.tool.updated",
        payload: { toolCallId, name, partialResult },
      }),
      onToolEndWithId: (toolCallId, name, output, isError) => this.publish({
        eventType: "agent.tool.completed",
        payload: { toolCallId, name, output, isError: isError || isToolError(output) },
      }),
      onAgentStart: () => {
        this.commands.setAgentTurnRunning(true);
        this.publish({ eventType: "agent.turn.started", payload: {} });
      },
      onTurnEnd: () => {
        this.publishHarnessState();
      },
      onAgentEnd: (messages) => {
        this.commands.setAgentTurnRunning(false);
        const finalText = completedAgentText(messages);
        this.publish({
          eventType: "agent.turn.completed",
          payload: { usage: this.lastUsage, ...(finalText ? { finalText } : {}) },
        });
        this.publishHarnessState();
        void this.runMaintenance();
      },
      onUsageUpdate: (usage) => {
        this.lastUsage = usage;
      },
    }));
    this.unsubscribers.push(bot.todoManager.subscribe(() => this.publishHarnessState()));
    if (bot.bgManager) this.unsubscribers.push(bot.bgManager.subscribe((event) => {
      this.publishHarnessState();
      if (event.type === "completed" && !this.commands.getExecutionState().agentTurnRunning) {
        void this.runMaintenance();
      }
    }));
    if (bot.subagentRunner) {
      this.unsubscribers.push(bot.subagentRunner.subscribeActivity(() => this.publishHarnessState()));
    }
  }

  async prompt(text: string): Promise<void> {
    await this.commands.submit(text);
  }

  async abort(): Promise<void> {
    const result = await this.commands.reconcileForStop(5_000);
    const remaining = [
      ...(result.agentTurnRemaining ? ["Agent turn"] : []),
      ...(result.modeRemaining ? ["Agent mode"] : []),
      ...result.background.remainingIds.map((id) => `background task ${id}`),
      ...result.subagents.remainingIds.map((id) => `subagent ${id}`),
    ];
    if (result.sessionAbortError || remaining.length > 0) {
      throw new Error([
        result.sessionAbortError,
        remaining.length > 0 ? `Still running: ${remaining.join(", ")}.` : null,
      ].filter(Boolean).join(" "));
    }
    this.publishHarnessState();
  }

  async reconcileForStop(timeoutMs: number): Promise<DesktopHarnessStopReconciliation> {
    return this.commands.reconcileForStop(timeoutMs);
  }

  async dispose(): Promise<void> {
    for (const unsubscribe of this.unsubscribers.splice(0)) unsubscribe();
    await this.bot.dispose();
  }

  async continueAfterResume(health?: DesktopStationHealth): Promise<void> {
    const summary = [
      "QDevBot Desktop resumed this persistent Session.",
      health
        ? `Fresh Station health: ${JSON.stringify(health)}.`
        : "This is an analysis Session. No Station, QCoDeS instrument, or InstrMCP access is attached.",
      "Continue from the current Station state. Do not replay an interrupted notebook cell, tool call, or hardware action.",
      "Any new hardware action must use the existing consent flow.",
    ].join("\n");
    await this.bot.session.sendCustomMessage({
      customType: "qdevbot-desktop-resume",
      content: summary,
      display: false,
      details: { stationHealthAttached: Boolean(health) },
    }, { triggerTurn: false });
  }

  private async runMaintenance(): Promise<void> {
    await runSessionMaintenance(this.bot, {
      shouldContinue: () => !this.commands.getExecutionState().agentTurnRunning,
      onCompactionStart: (percent) => this.publish({
        eventType: "agent.message.delta",
        payload: { text: `\nContext at ${Math.round(percent)}% — auto-compacting...\n` },
      }),
      onCompactionComplete: () => {
        this.publish({ eventType: "agent.message.delta", payload: { text: "Auto-compaction complete.\n" } });
        this.publishHarnessState();
      },
      onCompactionError: (error) => this.publish({
        eventType: "agent.message.delta",
        payload: { text: `Auto-compaction failed: ${error.message}\n` },
      }),
    });
  }

  subscribe(listener: (event: DesktopAgentBridgeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getHarnessState(): DesktopHarnessState {
    const goalState = this.bot.goalController.listQueue();
    const goalBudget = goalState.active ? computeBudgetReport(goalState.active, Date.now()) : null;
    const model = this.bot.session.model;
    const context = this.bot.getContextUsage() ?? null;
    const todos = this.bot.todoManager.getAll();
    const memory = this.bot.memoryManager.status();
    let indexedFiles: number | undefined;
    try {
      indexedFiles = this.bot.workspaceIndexer?.status().filesIndexed;
    } catch {
      // An unavailable optional native index must not hide the rest of the
      // Agent harness state.
    }
    return {
      goal: goalState.active ? {
        id: goalState.active.goalId,
        objective: goalState.active.objective,
        completionCriterion: goalState.active.completionCriterion,
        status: goalState.active.status,
        turnsUsed: goalState.active.turnsUsed,
        tokensUsed: goalState.active.tokensUsed,
        wallClockMs: goalBudget!.wallClockMs,
        budgetLimits: goalState.active.budgetLimits,
        terminalReason: goalState.active.terminalReason,
        lastRecap: goalState.active.lastRecap,
      } : null,
      queue: goalState.queue.map((item, position) => ({
        id: item.id,
        objective: item.objective,
        position: position + 1,
      })),
      loop: this.loopState,
      todos,
      subagents: this.bot.subagentRunner?.getActiveRuns().map((run) => ({
        id: run.id,
        role: run.role,
        task: run.task,
        status: run.status,
      })) ?? [],
      backgroundTasks: this.bot.bgManager?.getSummaries().map((task) => ({
        id: task.id,
        toolName: task.toolName,
        status: task.status,
        startedAt: task.startedAt,
      })) ?? [],
      execution: this.commands.getExecutionState(),
      model: {
        provider: model?.provider ?? "unknown",
        modelId: model?.id ?? "unknown",
        thinkingLevel: this.bot.session.thinkingLevel,
      },
      context,
      memory,
      mcp: {
        connected: this.bot.instrMCPAdapter?.isConnected() ?? false,
        toolNames: this.bot.instrMCPAdapter?.getToolNames() ?? [],
      },
      plan: sessionPlanFromBranch(this.bot.workspaceDir, this.bot.sessionManager.getBranch()),
      workspace: { path: this.bot.workspaceDir, indexedFiles },
      approval: { pending: false },
    };
  }

  getInstrMcpConfiguration(): DesktopInstrMcpConfiguration {
    const adapter = this.bot.instrMCPAdapter;
    if (!adapter) {
      return { available: false, connected: false, tools: [], instruments: [], paramFilter: { enabled: true, drivers: {} } };
    }
    const mandatory = new Set<string>(DESKTOP_AGENT_BLOCKED_INSTRMCP_TOOLS);
    return {
      available: true,
      connected: adapter.isConnected(),
      tools: adapter.searchAll("").map((tool) => ({
        name: tool.name,
        description: tool.description,
        enabled: !adapter.isToolDisabled(tool.name),
        policyLocked: mandatory.has(tool.name),
      })),
      instruments: adapter.getInstrumentInventory(),
      paramFilter: structuredClone(adapter.getParamFilter()),
    };
  }

  setInstrMcpToolEnabled(toolName: string, enabled: boolean): DesktopInstrMcpConfiguration {
    const adapter = this.bot.instrMCPAdapter;
    if (!adapter) throw new Error("InstrMCP is not available in the current Agent Session.");
    adapter.setToolEnabled(toolName, enabled);
    return this.getInstrMcpConfiguration();
  }

  setInstrMcpParamFilter(paramFilter: DesktopInstrMcpParamFilter): DesktopInstrMcpConfiguration {
    const adapter = this.bot.instrMCPAdapter;
    if (!adapter) throw new Error("InstrMCP is not available in the current Agent Session.");
    adapter.setParamFilter(structuredClone(paramFilter));
    return this.getInstrMcpConfiguration();
  }

  private publish(event: DesktopAgentBridgeEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  private publishHarnessState(): void {
    this.publish({ eventType: "harness.state", payload: this.getHarnessState() });
  }
}

async function createDefaultAgentBridge(
  options: CreateDesktopAgentBridgeOptions,
): Promise<DesktopAgentBridge> {
  const templateDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "workspace");
  if (!existsSync(templateDirectory)) {
    throw new Error("QDevBot Desktop workspace template is missing from the application package.");
  }
  if (isInitialized()) {
    syncWorkspaceFromTemplate(templateDirectory, getWorkspaceDir());
  } else {
    initializeUserDir(templateDirectory);
  }
  const bot = await createQdevBotSession({
    cwd: options.cwd,
    model: options.model,
    modelResolution: "exact",
    thinkingLevel: options.thinkingLevel,
    profile: options.profile,
    resumeSession: options.resumeSession,
    instrMcpConfig: options.instrMcpConfig,
    instrMcpAdapter: options.instrMcpAdapter,
    instrumentAccess: options.instrumentAccess,
    desktopObservability: options.instrumentAccess === "required",
    persistSessionImmediately: true,
    ephemeral: false,
  });
  return new QdevBotDesktopAgentBridge(bot);
}

export class DesktopAdapter {
  private readonly createAgentBridge: DesktopAgentBridgeFactory;
  private readonly eventSink: (event: DesktopEvent) => void;
  private readonly configService: DesktopConfigService;
  private readonly runtimeEnvironmentService: DesktopRuntimeEnvironmentService;
  private readonly managedRuntimeService: DesktopManagedRuntimeService;
  private readonly stationResourceService: DesktopStationResourceService;
  private readonly credentialStore: DesktopCredentialStore;
  private readonly stationDraftService: DesktopStationDraftService;
  private readonly stationDriverAssistantService: DesktopStationDriverAssistantService;
  private readonly installedPackageDriverService: DesktopInstalledPackageDriverService;
  private readonly stationDriverCapabilityService: DesktopStationDriverCapabilityService;
  private readonly stationProfileRevisionService: DesktopStationProfileRevisionService;
  private readonly stationImportMigrationService: DesktopStationImportMigrationService;
  private readonly stationSafetyProviderPackageService: DesktopStationSafetyProviderPackageService;
  private readonly stationOwnedVirtualStateHost: DesktopStationOwnedVirtualStateHost;
  private readonly stationDriverProbeReceiptVerifier: DesktopStationDriverProbeReceiptVerifier;
  private readonly stationDriverProbeRuntimeVerifier: DesktopStationDriverProbeRuntimeVerifier;
  private readonly stationDriverExecutionAuthorizationReceiptVerifier: DesktopStationDriverExecutionAuthorizationReceiptVerifier;
  private readonly stationDriverExecutionAuthorizationRuntimeVerifier: DesktopStationDriverExecutionAuthorizationRuntimeVerifier;
  private stationPromotionService: DesktopStationPromotionService | null;
  private stationDriverProbeService: DesktopStationDriverProbeService | null;
  private stationConnectivityService: DesktopStationConnectivityService | null;
  private readonly stationDriverConnectivityRunner: DesktopStationDriverConnectivityRunner;
  private driverProbeSandbox: DesktopDriverProbeSandbox | null;
  private readonly stationHealthService: DesktopStationHealthService;
  private stationRegistry: DesktopStationRegistry | null;
  private readonly checkStation: NonNullable<DesktopAdapterOptions["checkStation"]>;
  private readonly recentProjects: DesktopRecentProjects;
  private readonly agentStateDirectory: string;
  private readonly createRuntimeDriver: NonNullable<DesktopAdapterOptions["createRuntimeDriver"]>;
  private readonly adapterVersion: string;
  private readonly codeOssRevision: string;
  private projectAgent: DesktopAgentBinding | null = null;
  private readonly agentsBySession = new Map<string, DesktopAgentBinding>();
  private readonly tutorialPromptOperations = new Map<string, Promise<void>>();
  private readonly completedControlTurns = new Set<string>();
  private readonly tutorialNotebookFlushes = new Map<string, Promise<void>>();
  private readonly approvalsBySession = new Map<string, DesktopHarnessState["approval"]>();
  private project: DesktopProjectStore | null = null;
  private projectData: DesktopProjectDataService | null = null;
  private dataProvenance: DesktopDataProvenanceService | null = null;
  private tutorialJourney: DesktopTutorialJourneyService | null = null;
  private experimentId: string | null = null;
  private sessionId: string | null = null;
  private readonly requestContext = new AsyncLocalStorage<string>();
  private lifecycle: DesktopLifecycleSupervisor | null = null;
  private runtimeDriver: DesktopRuntimeDriver | null = null;
  private mcpEndpoint: DesktopMcpEndpoint | null = null;
  private readonly auditedMeasurementStates = new Set<string>();
  private observabilitySnapshot: DesktopObservabilitySnapshot | null = null;
  private observabilityRevision = 0;

  constructor(options: DesktopAdapterOptions = {}) {
    this.createAgentBridge = options.createAgentBridge ?? createDefaultAgentBridge;
    this.eventSink = options.emitEvent ?? (() => {});
    this.configService = options.configService ?? new DesktopConfigService();
    this.runtimeEnvironmentService = options.runtimeEnvironmentService ?? new DesktopRuntimeEnvironmentService({
      configDirectory: this.configService.configDirectory,
    });
    this.managedRuntimeService = options.managedRuntimeService ?? new DesktopManagedRuntimeService({
      managedPath: this.runtimeEnvironmentService.managedEnvironmentPath,
    });
    this.managedRuntimeService.subscribeProgress((progress) => this.emit("runtime.setup.progress", progress));
    this.stationResourceService = options.stationResourceService ?? new DesktopStationResourceService({
      pythonPath: () => this.runtimeEnvironmentService.getSelectedPythonPath(),
      ledgerPath: join(this.configService.configDirectory, "station-assistant-operations.jsonl"),
    });
    this.credentialStore = options.credentialStore ?? new DesktopCredentialStore(this.configService.configDirectory);
    this.stationOwnedVirtualStateHost = new DesktopStationOwnedVirtualStateHost(
      join(this.configService.configDirectory, "virtual-station-library-state"),
    );
    this.stationHealthService = new DesktopStationHealthService({
      credentialStore: this.credentialStore,
      declarativeProviderLoader: async ({ station, descriptor }) => {
        if (
          !isDeclarativeStationSafetyDescriptor(descriptor)
          || !station.stationRevisionId
          || station.executionTrustStatus !== "authorized"
          || !station.driverExecutionAuthorization
        ) {
          throw new Error("The built-in Station safety authority is incomplete.");
        }
        const executionPayload = captureFrozenStationExecutionPayload({
          profilePath: station.profilePath,
          profileHash: station.profileHash,
          driverSources: station.driverSources ?? [],
          packageDrivers: station.packageDrivers,
          executionTrustStatus: "authorized",
          driverExecutionAuthorization: station.driverExecutionAuthorization,
        });
        return new DesktopDeclarativeStationSafetyProvider(
          station.stationRevisionId,
          (mode, operationId) => runDeclarativeStationSafety({
            pythonPath: this.controlPythonPathForStation(station),
            executionPayload,
            descriptor,
            mode,
            operationId,
          }),
        );
      },
      localProviderLoader: async (input) => (
        await loadReviewedStationSafetyProviderPackage({
          configDirectory: this.configService.configDirectory,
          ...input,
          host: this.stationOwnedVirtualStateHost.providerHost,
        })
      ).provider,
    });
    this.stationDraftService = options.stationDraftService ?? new DesktopStationDraftService(
      () => this.runtimeEnvironmentService.getSelectedPythonPath(),
      undefined,
      (providerId, providerRevision) => (
        providerId === SIMULATED_STATION_PROVIDER_ID
        && providerRevision === SIMULATED_STATION_PROVIDER_REVISION
      ) || (
        providerId === DECLARATIVE_STATION_SAFETY_PROVIDER_ID
        && providerRevision === DECLARATIVE_STATION_SAFETY_PROVIDER_REVISION
      ) || this.hasReviewedStationSafetyProviderPackage(providerId, providerRevision),
    );
    this.stationDriverAssistantService = options.stationDriverAssistantService ?? new DesktopStationDriverAssistantService(
      join(this.configService.configDirectory, "stations"),
      () => this.runtimeEnvironmentService.getSelectedPythonPath(),
    );
    this.installedPackageDriverService = options.installedPackageDriverService ?? new DesktopInstalledPackageDriverService({
      driverAssistant: this.stationDriverAssistantService,
      runtimeEnvironmentService: this.runtimeEnvironmentService,
    });
    this.stationDriverCapabilityService = options.stationDriverCapabilityService ?? new DesktopStationDriverCapabilityService({
      storagePath: join(this.configService.configDirectory, "stations", ".capabilities"),
      isPackagedManagedRuntime: (runtime) => this.runtimeEnvironmentService.isPackagedManagedRuntime(runtime),
    });
    if (typeof this.stationDriverAssistantService.setInstalledPackageCapabilityVerifier === "function") {
      this.stationDriverAssistantService.setInstalledPackageCapabilityVerifier(({
        binding, model, runtimeFingerprintHash, draftId, draftRevision,
      }) => {
      if (
        !binding.capabilityInventoryId || !binding.capabilityReviewId ||
        !binding.reviewedParameterPathsSha256 || !binding.structuredModelSha256 || !binding.capabilityContextSha256 ||
        createHash("sha256").update(canonicalJson(model)).digest("hex") !== binding.structuredModelSha256
      ) return null;
      const reviewed = this.stationDriverCapabilityService.findReviewedInstalledPackageParameterCapability({
        driverRevisionId: binding.driverRevisionId,
        authoritySha256: binding.authoritySha256,
        attachmentReviewId: binding.reviewId,
        draftId,
        draftRevision,
        capabilityContextSha256: binding.capabilityContextSha256,
        runtimeFingerprintHash,
        structuredModelSha256: binding.structuredModelSha256,
        instrumentName: binding.instrumentName,
        inventoryId: binding.capabilityInventoryId,
        capabilityReviewId: binding.capabilityReviewId,
      });
      return (
        reviewed && reviewed.inventory.inventoryId === binding.capabilityInventoryId &&
        reviewed.review.reviewId === binding.capabilityReviewId &&
        reviewed.review.reviewedParameterPathsSha256 === binding.reviewedParameterPathsSha256
      ) ? {
        capabilityRevisionId: reviewed.review.reviewId,
        allowedParameterPaths: [...reviewed.review.allowedParameterPaths],
      } : null;
      });
    }
    this.stationImportMigrationService = new DesktopStationImportMigrationService({
      stationRegistry: () => this.requireStationRegistry(),
      stationDraftService: this.stationDraftService,
      driverAssistant: this.stationDriverAssistantService,
      driverCapabilityService: this.stationDriverCapabilityService,
    });
    this.stationProfileRevisionService = options.stationProfileRevisionService ?? new DesktopStationProfileRevisionService({
      storagePath: join(this.configService.configDirectory, "stations"),
      driverAssistant: this.stationDriverAssistantService,
      stationDraftService: this.stationDraftService,
      runtimeEnvironmentService: this.runtimeEnvironmentService,
      driverCapabilityService: this.stationDriverCapabilityService,
      assertImportedCandidateAuthority: (draftId, expectedDraftRevision) =>
        this.stationImportMigrationService.assertCurrentCandidate(draftId, expectedDraftRevision),
    });
    this.stationSafetyProviderPackageService = new DesktopStationSafetyProviderPackageService({
      configDirectory: this.configService.configDirectory,
    });
    this.stationDriverProbeReceiptVerifier = (evidence, receipt) =>
      this.stationProfileRevisionService.verifyDriverProbeReceipt(evidence, receipt);
    const stationAuthorizationRuntimeVerifier = (station: DesktopStationRecord) => {
      try {
        const dependencies = [...new Set([
          ...(station.drivers ?? []).flatMap((driver) => driver.dependencies),
          ...(station.packageDrivers ?? []).flatMap((driver) => driver.dependencies),
        ])].sort();
        if (!station.stationRevisionId || !station.runtimeFingerprintHash) return false;
        const bundle = this.stationProfileRevisionService.getVerifiedCommittedRevisionBundle(station.stationRevisionId);
        const current = this.runtimeEnvironmentService.fingerprint(dependencies);
        const currentPackageRuntimeCompatible = (bundle.packageDrivers?.length ?? 0) > 0 &&
          (bundle.packageDrivers ?? []).every((driver) => installedPackageAuthorityMatchesRuntime({
            authority: driver.driverManifest.authority,
            currentRuntime: current,
            currentRuntimeIsPackagedManaged: this.runtimeEnvironmentService.isPackagedManagedRuntime(current),
          }));
        return station.runtimeFingerprintHash === bundle.runtimeFingerprint.fingerprintHash && (
          ((station.packageDrivers?.length ?? 0) > 0
            ? this.retainedPackageRuntimeForStation(station) !== null ||
              runtimeFingerprintEvidenceMatches(current, bundle.runtimeFingerprint) ||
              currentPackageRuntimeCompatible
            : runtimeFingerprintEvidenceMatches(current, bundle.runtimeFingerprint)) ||
          frozenSourceAuthorizationRuntimeIsCompatible({
            authorizedRuntimeKind: bundle.runtimeFingerprint.environment.kind,
            authorizedRuntimeFingerprintHash: bundle.runtimeFingerprint.fingerprintHash,
            currentRuntimeFingerprintHash: current.fingerprintHash,
            selectedRuntimeKind: current.environment.kind,
            selectedRuntimeIsPackagedManaged: this.runtimeEnvironmentService.isPackagedManagedRuntime(current),
            snapshotRuntimeFingerprintHash: station.runtimeFingerprintHash,
            sourceOnlyAuthorization: (station.packageDrivers?.length ?? 0) === 0,
          })
        );
      } catch {
        return false;
      }
    };
    this.stationDriverProbeRuntimeVerifier = stationAuthorizationRuntimeVerifier;
    this.stationDriverExecutionAuthorizationReceiptVerifier = (authorization, receipt) =>
      this.stationProfileRevisionService.verifyDriverExecutionAuthorizationReceipt(authorization, receipt);
    this.stationDriverExecutionAuthorizationRuntimeVerifier = stationAuthorizationRuntimeVerifier;
    this.stationPromotionService = options.stationPromotionService ?? null;
    this.stationDriverProbeService = options.stationDriverProbeService ?? null;
    this.stationConnectivityService = options.stationConnectivityService ?? null;
    this.stationDriverConnectivityRunner = options.stationDriverConnectivityRunner ?? new DesktopStationDriverConnectivityRunner({
      revisionService: this.stationProfileRevisionService,
      runtimeEnvironmentService: this.runtimeEnvironmentService,
      ledgerPath: join(this.configService.configDirectory, "station-assistant-operations.jsonl"),
    });
    this.driverProbeSandbox = options.driverProbeSandbox ?? null;
    this.stationRegistry = options.stationRegistry ?? null;
    if (this.stationRegistry && !this.stationRegistry.hasDriverProbeReceiptVerifier()) {
      this.stationRegistry.configureDriverProbeReceiptVerifier(this.stationDriverProbeReceiptVerifier);
    }
    if (this.stationRegistry && !this.stationRegistry.hasDriverProbeRuntimeVerifier()) {
      this.stationRegistry.configureDriverProbeRuntimeVerifier(this.stationDriverProbeRuntimeVerifier);
    }
    if (this.stationRegistry && !this.stationRegistry.hasDriverExecutionAuthorizationReceiptVerifier()) {
      this.stationRegistry.configureDriverExecutionAuthorizationReceiptVerifier(
        this.stationDriverExecutionAuthorizationReceiptVerifier,
      );
    }
    if (this.stationRegistry && !this.stationRegistry.hasDriverExecutionAuthorizationRuntimeVerifier()) {
      this.stationRegistry.configureDriverExecutionAuthorizationRuntimeVerifier(
        this.stationDriverExecutionAuthorizationRuntimeVerifier,
      );
    }
    this.checkStation = options.checkStation ?? ((station, allowIdentityQueries) => this.stationHealthService.check(
      station,
      this.requireProject().projectPath,
      allowIdentityQueries,
    ));
    this.recentProjects = options.recentProjects ?? (
      options.configService
        ? new DesktopRecentProjects(join(this.configService.configDirectory, "recent-projects.json"))
        : new DesktopRecentProjects()
    );
    this.agentStateDirectory = options.agentStateDirectory ?? getQdevBotDir();
    this.createRuntimeDriver = options.createRuntimeDriver
      ?? ((project) => new LocalDesktopRuntimeDriver({
        projectPath: project.projectPath,
        configDirectory: this.configService.configDirectory,
        allowHeadlessSafetyProviderOnlyControl: options.allowHeadlessSafetyProviderOnlyControl,
        pythonPath: this.runtimeEnvironmentService.getSelectedPythonPath(),
        stationSnapshotExecutionAuthorizationVerifier: (authorization, receipt, snapshot) => {
          if (!this.stationDriverExecutionAuthorizationReceiptVerifier(authorization, receipt)) return false;
          if (!snapshot.runtimeFingerprintHash) return false;
          try {
            const dependencies = [...new Set([
              ...authorization.authority.drivers.flatMap((driver) => driver.dependencies),
              ...(authorization.authority.packageDrivers ?? []).flatMap((driver) => driver.dependencies),
            ])].sort();
            const runtime = this.runtimeEnvironmentService.fingerprint(dependencies);
            const bundle = this.stationProfileRevisionService.getVerifiedCommittedRevisionBundle(
              authorization.authority.stationRevisionId,
            );
            const currentPackageRuntimeCompatible = (bundle.packageDrivers?.length ?? 0) > 0 &&
              (bundle.packageDrivers ?? []).every((driver) => installedPackageAuthorityMatchesRuntime({
                authority: driver.driverManifest.authority,
                currentRuntime: runtime,
                currentRuntimeIsPackagedManaged: this.runtimeEnvironmentService.isPackagedManagedRuntime(runtime),
              }));
            const runtimeCompatible = (authorization.authority.packageDrivers?.length ?? 0) > 0
              ? this.retainedPackageRuntimeForStation(snapshot) !== null ||
                runtimeFingerprintEvidenceMatches(runtime, bundle.runtimeFingerprint) ||
                currentPackageRuntimeCompatible
              : frozenSourceAuthorizationRuntimeIsCompatible({
              authorizedRuntimeKind: bundle.runtimeFingerprint.environment.kind,
              authorizedRuntimeFingerprintHash: authorization.authority.runtimeFingerprintHash,
              currentRuntimeFingerprintHash: runtime.fingerprintHash,
              selectedRuntimeKind: runtime.environment.kind,
              selectedRuntimeIsPackagedManaged: this.runtimeEnvironmentService.isPackagedManagedRuntime(runtime),
              snapshotRuntimeFingerprintHash: snapshot.runtimeFingerprintHash,
              sourceOnlyAuthorization: true,
            });
            return runtimeCompatible &&
              bundle.manifestSha256 === authorization.authority.manifestSha256 &&
              bundle.revision.stationYamlSha256 === authorization.authority.stationYamlSha256 &&
              bundle.revision.controlDescriptorSha256 === authorization.authority.controlDescriptorSha256;
          } catch {
            return false;
          }
        },
        resolveControlPythonPath: (snapshot) => this.controlPythonPathForStation(snapshot),
      }));
    this.adapterVersion = options.adapterVersion ?? QDEVBOT_DESKTOP_ADAPTER_VERSION;
    this.codeOssRevision = options.codeOssRevision ?? QDEVBOT_CODE_OSS_REVISION;
  }

  /** Release every Project-owned Agent, kernel, simulator, and Jupyter process. */
  async dispose(): Promise<void> {
    await this.closeCurrentProject(true);
    await this.stationOwnedVirtualStateHost.stopAll();
  }

  async shutdownIfIdle(): Promise<void> {
    const lifecycle = this.lifecycle;
    if (lifecycle?.getStatus().safetyLock || lifecycle?.getControlSession()) {
      throw new Error("An active control Experiment or unresolved safety lock still owns the runtime.");
    }
  }

  async handle<M extends DesktopRequestMethod>(request: DesktopRequest<M>): Promise<DesktopResponse<M>> {
    return await this.requestContext.run(request.requestId, () => this.handleRequest(request));
  }

  private async handleRequest<M extends DesktopRequestMethod>(request: DesktopRequest<M>): Promise<DesktopResponse<M>> {
    if (request.schemaVersion !== DESKTOP_SCHEMA_VERSION) {
      return this.failure(request, "UNSUPPORTED_SCHEMA_VERSION", `Unsupported Desktop schema: ${request.schemaVersion}`, false);
    }
    if (!(request.method in DESKTOP_REQUEST_METHODS)) {
      return this.failure(request, "METHOD_NOT_FOUND", `Unknown Desktop method: ${request.method}`, false);
    }

    let failureContext: { experimentId: string | null; sessionId: string | null } | null = null;
    try {
      switch (request.method) {
        case "initialize":
          return await this.initialize(request as DesktopRequest<"initialize">) as DesktopResponse<M>;
        case "prompt": {
          if (this.lifecycle?.getStatus().safetyLock) {
            throw new Error("Hardware writes are blocked by the safety lock until cleanup and Station state are explicitly verified.");
          }
          const binding = this.requireAgentBinding(request.sessionId);
          failureContext = { experimentId: binding.experimentId, sessionId: binding.sessionId };
          const text = (request.payload as { text: string }).text;
          const execution = binding.agent.prompt(text);
          void execution.catch((error) => {
            this.emitForBinding(binding, "agent.error", {
              message: error instanceof Error ? error.message : String(error),
              recoverable: true,
            }, request.requestId);
          });
          this.appendAudit("agent", "Agent input submitted", {
            kind: text.startsWith("/") ? "slash-command" : "natural-language",
            command: text.startsWith("/") ? text.split(/\s+/, 1)[0] : undefined,
            characterCount: text.length,
          }, binding.experimentId, binding.sessionId);
          this.emitHarnessState(binding, request.requestId);
          return this.success(request, { accepted: true }) as DesktopResponse<M>;
        }
        case "complete": {
          const { text, cursor } = request.payload as { text: string; cursor: number };
          const prefix = text.slice(0, Math.max(0, Math.min(cursor, text.length))).trimStart();
          return this.success(request, {
            candidates: matchCommandsWithInfo(prefix).map((candidate) => ({
              value: candidate.name,
              description: candidate.description,
            })),
          }) as DesktopResponse<M>;
        }
        case "abort": {
          const binding = this.requireAgentBinding(request.sessionId);
          failureContext = { experimentId: binding.experimentId, sessionId: binding.sessionId };
          await binding.agent.abort();
          return this.success(request, { aborted: true }) as DesktopResponse<M>;
        }
        case "dispose": {
          const binding = this.getAgentBinding(request.sessionId);
          failureContext = binding
            ? { experimentId: binding.experimentId, sessionId: binding.sessionId }
            : null;
          await this.disposeAgentBinding(request.sessionId);
          return this.success(request, { disposed: true }) as DesktopResponse<M>;
        }
        case "desktop.state.get": {
          const authoritativeSessionId = request.sessionId ?? this.sessionId;
          const binding = this.getAgentBinding(authoritativeSessionId);
          return this.success(request, {
            project: this.project?.getProject() ?? null,
            runtime: this.runtimeStatus(),
            selection: { experimentId: this.experimentId, sessionId: this.sessionId },
            harness: binding ? this.harnessStateForBinding(binding) : null,
            safety: this.lifecycle?.getSafetyState() ?? null,
            observability: this.observabilitySnapshot ? structuredClone(this.observabilitySnapshot) : null,
            tutorial: this.tutorialJourney?.statusOrNull() ?? null,
          }, authoritativeSessionId) as DesktopResponse<M>;
        }
        case "session.view.get": {
          const payload = request.payload as DesktopRequest<"session.view.get">["payload"];
          if (request.sessionId !== payload.sessionId) {
            throw new Error("Session view request context does not match the requested Session.");
          }
          const project = this.requireProject(payload.projectId);
          const experiment = project.getProject().experiments.find(
            (candidate) => candidate.experimentId === payload.experimentId,
          );
          const session = experiment?.sessions.find(
            (candidate) => candidate.sessionId === payload.sessionId,
          );
          if (!session) throw new Error("Session does not belong to this Desktop Experiment.");
          if (!session.qdevbotSessionRef) throw new Error("This Session has no persistent Agent history.");
          const archive = new DesktopSessionArchiveStore(project.projectPath).read(session.sessionId);
          if (archive) {
            if (archive.projectId !== project.getProject().projectId || archive.experimentId !== payload.experimentId) {
              throw new Error("Desktop Session archive does not belong to this Project and Experiment.");
            }
            return this.success(request, {
              sessionId: session.sessionId,
              items: archive.items,
              truncated: archive.truncated,
              harness: archive.harness,
            }, session.sessionId) as DesktopResponse<M>;
          }
          const history = readPersistentSessionHistory(session.qdevbotSessionRef, project.projectPath);
          const entries = history.entries;
          const view = sessionViewItems(entries);
          return this.success(request, {
            sessionId: session.sessionId,
            items: view.items,
            truncated: view.truncated,
            harness: historicalHarnessState(session, entries, history.agentSessionId, this.agentStateDirectory),
          }, session.sessionId) as DesktopResponse<M>;
        }
        case "session.resume":
          return await this.resume(request as DesktopRequest<"session.resume">) as DesktopResponse<M>;
        case "session.stop": {
          const payload = request.payload as DesktopRequest<"session.stop">["payload"];
          const requestBinding = this.getAgentBinding(request.sessionId);
          failureContext = requestBinding
            ? { experimentId: requestBinding.experimentId, sessionId: requestBinding.sessionId }
            : { experimentId: payload.experimentId, sessionId: request.sessionId };
          if (request.sessionId !== payload.sessionId) {
            throw new Error("Analysis stop request context does not match the requested Session.");
          }
          const project = this.requireProject(payload.projectId);
          const experiment = project.getProject().experiments.find(
            (candidate) => candidate.experimentId === payload.experimentId,
          );
          const session = experiment?.sessions.find((candidate) => candidate.sessionId === payload.sessionId);
          if (!session || session.kernelMode !== "analysis") {
            throw new Error(`Analysis Session ${payload.sessionId} does not belong to Experiment ${payload.experimentId}.`);
          }
          const binding = this.agentsBySession.get(payload.sessionId);
          failureContext = { experimentId: payload.experimentId, sessionId: payload.sessionId };
          await binding?.agent.abort().catch(() => {});
          let result;
          try {
            result = await this.requireLifecycle().stopAnalysisSession(
              payload.sessionId,
              payload.source ?? "user",
            );
          } finally {
            if (binding) await this.disposeBinding(binding);
          }
          this.appendAudit(
            "lifecycle",
            payload.source === "exit" ? "Analysis Session stopped by /exit" : "Analysis Session stopped",
            {},
            payload.experimentId,
            payload.sessionId,
          );
          return this.success(request, result, payload.sessionId) as DesktopResponse<M>;
        }
        case "project.create": {
          const payload = request.payload as { path: string; name: string };
          validateDesktopProjectPath(payload.path);
          await this.closeCurrentProject(false);
          this.setProject(DesktopProjectStore.create(payload.path, payload.name));
          await this.requireLifecycle().openProject();
          this.recentProjects.record(this.requireProject().getProject());
          return this.success(request, { project: this.requireProject().getProject() }) as DesktopResponse<M>;
        }
        case "project.open": {
          const payload = request.payload as { path: string; initializeIfNeeded?: boolean };
          validateDesktopProjectPath(payload.path);
          await this.closeCurrentProject(false);
          this.setProject(payload.initializeIfNeeded
            ? DesktopProjectStore.create(payload.path, basename(payload.path), { confirmExisting: true })
            : DesktopProjectStore.open(payload.path));
          await this.requireLifecycle().openProject();
          this.recentProjects.record(this.requireProject().getProject());
          return this.success(request, { project: this.requireProject().getProject() }) as DesktopResponse<M>;
        }
        case "project.close": {
          const payload = request.payload as { projectId: string; confirmStop?: boolean };
          this.requireProject(payload.projectId);
          await this.closeCurrentProject(payload.confirmStop ?? false);
          return this.success(request, { closed: true }) as DesktopResponse<M>;
        }
        case "project.recent.list":
          return this.success(request, { projects: this.recentProjects.list() }) as DesktopResponse<M>;
        case "project.recent.manage": {
          const payload = request.payload as DesktopRequest<"project.recent.manage">["payload"];
          if (this.project?.getProject().projectId === payload.projectId && ["archive", "delete"].includes(payload.action)) {
            throw new Error("Close the active Project before archiving or removing it from QDevBot.");
          }
          return this.success(request, {
            project: this.recentProjects.manage(payload.projectId, payload.path, payload.action),
          }) as DesktopResponse<M>;
        }
        case "tutorial.create": {
          const payload = request.payload as { path?: string };
          const projectPath = payload.path ?? join(qdevbotUserHome(), "QDevBot Projects", "QDevBot Tutorial");
          const requestedPath = resolve(projectPath);
          if (existsSync(requestedPath)) {
            const requestedStats = lstatSync(requestedPath);
            if (requestedStats.isSymbolicLink() || !requestedStats.isDirectory()) {
              throw new Error("The Tutorial requires a dedicated ordinary directory, not a file or symbolic link.");
            }
            const initialized = existsSync(join(requestedPath, ".qdevbot", "project.json"));
            const unrelatedEntries = readdirSync(requestedPath).filter((entry) => entry !== ".DS_Store");
            if (!initialized && unrelatedEntries.length > 0) {
              throw new Error("The Tutorial requires a new or empty dedicated directory; existing files were not changed.");
            }
          }
          if (this.project && resolve(this.project.projectPath) !== resolve(projectPath)) {
            // Fail before creating or mutating the Tutorial target when the
            // current control Project cannot be closed without confirmation.
            await this.closeCurrentProject(false);
          }
          const project = DesktopProjectStore.create(projectPath, "QDevBot Tutorial");
          const existingJourney = new DesktopTutorialJourneyService(project.projectPath).statusOrNull();
          let station: DesktopStationRecord;
          let experiment: DesktopExperimentSummary;
          let journey: DesktopTutorialJourneyState;
          if (existingJourney) {
            if (existingJourney.projectId !== project.getProject().projectId) {
              throw new Error("The persisted Tutorial does not belong to this Project.");
            }
            const persistedExperiment = project.getProject().experiments.find(
              (candidate) => candidate.experimentId === existingJourney.experimentId,
            );
            if (!persistedExperiment || persistedExperiment.stationId !== existingJourney.stationId) {
              throw new Error("The persisted Tutorial Project no longer matches its Experiment and Station.");
            }
            experiment = persistedExperiment;
            station = this.requireStationRegistry().get(existingJourney.stationId);
            this.assertBundledTutorialStation(station);
            journey = existingJourney;
          } else {
            if (project.getProject().experiments.length > 0) {
              throw new Error("An existing non-Tutorial Project cannot be converted into the public Tutorial.");
            }
            station = this.getOrCreateBundledTutorialStation();
            experiment = project.createExperiment({
              name: "Simulated gate scan",
              stationId: station.stationId,
            });
            journey = new DesktopTutorialJourneyService(project.projectPath).create({
              projectId: project.getProject().projectId,
              experimentId: experiment.experimentId,
              stationId: station.stationId,
              notebookPath: experiment.mainNotebook,
            });
          }
          const alreadyOpen = this.project?.getProject().projectId === project.getProject().projectId;
          if (!alreadyOpen) {
            await this.closeCurrentProject(false);
            this.setProject(project);
            await this.requireLifecycle().openProject();
          }
          this.recentProjects.record(project.getProject());
          if (!existingJourney) {
            this.appendAudit("lifecycle", "Tutorial Project created", {
              tutorialId: journey.tutorialId,
              stationId: station.stationId,
              publicSimulator: true,
            }, experiment.experimentId);
            this.emit("tutorial.updated", { journey });
          }
          return this.success(request, {
            project: project.getProject(),
            experiment,
            station: this.stationSummary(station),
            journey,
          }) as DesktopResponse<M>;
        }
        case "tutorial.status": {
          const payload = request.payload as DesktopRequest<"tutorial.status">["payload"];
          const journey = this.requireTutorialJourney(payload.projectId);
          return this.success(request, { journey }) as DesktopResponse<M>;
        }
        case "tutorial.prompt": {
          const payload = request.payload as DesktopRequest<"tutorial.prompt">["payload"];
          const journey = this.requireTutorialJourney(payload.projectId, payload.tutorialId);
          const binding = journey.sessionId ? this.agentsBySession.get(journey.sessionId) : undefined;
          if (!binding || binding.mode !== "control" || binding.experimentId !== journey.experimentId) {
            throw new Error("Start or resume the Tutorial control Session before sending its guided Agent prompt.");
          }
          if (
            this.tutorialPromptOperations.has(journey.tutorialId)
            || binding.agent.getHarnessState().execution?.agentTurnRunning === true
          ) {
            throw new Error("The Tutorial guided Agent prompt is already running.");
          }
          const prompt = publicTutorialPrompt(journey);
          const promptSha256 = createHash("sha256").update(prompt).digest("hex");
          const prompted = this.tutorialJourney!.recordPrompt(promptSha256);
          this.emitWithContext(
            "tutorial.updated",
            { journey: prompted },
            { experimentId: prompted.experimentId, sessionId: prompted.sessionId ?? null },
          );
          this.appendAudit("agent", "Guided Tutorial prompt submitted", {
            tutorialId: prompted.tutorialId,
            runId: prompted.runId,
            promptSha256,
          }, prompted.experimentId, prompted.sessionId);
          const operation = Promise.resolve().then(() => binding.agent.prompt(prompt));
          this.tutorialPromptOperations.set(prompted.tutorialId, operation);
          void operation.catch((error: unknown) => {
            const message = error instanceof Error ? error.message : String(error);
            try {
              this.emitForBinding(binding, "agent.error", { message, recoverable: true });
              this.appendAudit("agent", "Guided Tutorial prompt failed", {
                tutorialId: prompted.tutorialId,
                runId: prompted.runId,
                promptSha256,
                message,
              }, prompted.experimentId, prompted.sessionId);
            } catch {
              // The background Agent rejection is already contained; reporting
              // failures must never create an unhandled rejection.
            }
          }).finally(() => {
            if (this.tutorialPromptOperations.get(prompted.tutorialId) === operation) {
              this.tutorialPromptOperations.delete(prompted.tutorialId);
            }
          });
          return this.success(request, {
            accepted: true,
            runId: prompted.runId,
            promptSha256,
          }, prompted.sessionId) as DesktopResponse<M>;
        }
        case "tutorial.recovery.demonstrate": {
          const payload = request.payload as DesktopRequest<"tutorial.recovery.demonstrate">["payload"];
          const journey = this.requireTutorialJourney(payload.projectId, payload.tutorialId);
          if (journey.phase !== "result-recorded") {
            throw new Error("Tutorial recovery can begin only after the simulated scan result has recorded provenance.");
          }
          const control = this.requireLifecycle().getControlSession();
          if (!control || control.experimentId !== journey.experimentId || control.sessionId !== journey.sessionId) {
            throw new Error("Tutorial recovery does not own the active control Session.");
          }
          const runtime = await this.requireLifecycle().demonstrateRecoverableControlFailure(journey.experimentId);
          if (this.requireTutorialJourney(payload.projectId, payload.tutorialId).phase !== "recovery-required") {
            throw new Error("Tutorial recovery failure evidence was not recorded.");
          }
          return this.success(request, { runtime }, control.sessionId) as DesktopResponse<M>;
        }
        case "tutorial.delete": {
          const payload = request.payload as DesktopRequest<"tutorial.delete">["payload"];
          if (payload.confirmDelete !== true) throw new Error("Deleting the Tutorial sample requires explicit confirmation.");
          const journey = this.requireTutorialJourney(payload.projectId, payload.tutorialId);
          if (this.agentsBySession.size > 0 || this.requireLifecycle().getControlSession()) {
            throw new Error("Stop every active Tutorial Session before deleting the sample Project.");
          }
          const project = this.requireProject(payload.projectId);
          const projectPath = project.projectPath;
          const projectSummary = project.getProject();
          if (payload.confirmProjectPath !== projectPath) {
            throw new Error("Tutorial deletion confirmation does not match the exact Project directory.");
          }
          const persistedActiveSessions = projectSummary.experiments.flatMap((experiment) => (
            experiment.sessions.filter((session) => session.status === "starting" || session.status === "running")
          ));
          if (persistedActiveSessions.length > 0) {
            throw new Error("Reconcile or stop every persisted active Tutorial Session before deleting the sample Project.");
          }
          if (lstatSync(projectPath).isSymbolicLink() || !lstatSync(projectPath).isDirectory()) {
            throw new Error("The Tutorial Project directory is unsafe to move.");
          }
          const trashRoot = join(dirname(projectPath), ".qdevbot-trash");
          if (existsSync(trashRoot) && (!lstatSync(trashRoot).isDirectory() || lstatSync(trashRoot).isSymbolicLink())) {
            throw new Error("The recoverable Tutorial trash location is unsafe.");
          }
          mkdirSync(trashRoot, { recursive: true, mode: 0o700 });
          const recoveryPath = join(
            trashRoot,
            `${basename(projectPath)}-${journey.tutorialId.slice(0, 8)}-${Date.now()}`,
          );
          if (existsSync(recoveryPath)) throw new Error("The recoverable Tutorial trash destination already exists.");
          await this.closeCurrentProject(false);
          renameReplaceSync(projectPath, recoveryPath);
          this.recentProjects.remove(projectSummary.projectId, projectSummary.path);
          return this.success(request, { deleted: true, recoverable: true, recoveryPath }) as DesktopResponse<M>;
        }
        case "experiment.create": {
          const payload = request.payload as {
            projectId: string;
            name: string;
            mainNotebook?: string;
            stationId?: string;
          };
          if (payload.stationId) {
            const station = this.requireStationRegistry().get(payload.stationId);
            if (station.archivedAt || station.deletedAt) {
              throw new Error("Restore this Station before using it in a new Experiment.");
            }
          }
          const experiment = this.requireProject(payload.projectId).createExperiment(payload);
          this.appendAudit("lifecycle", "Experiment created", {
            experimentId: experiment.experimentId,
            stationId: experiment.stationId,
          }, experiment.experimentId);
          return this.success(request, { experiment }) as DesktopResponse<M>;
        }
        case "experiment.manage": {
          const payload = request.payload as DesktopRequest<"experiment.manage">["payload"];
          const project = this.requireProject(payload.projectId);
          const experiment = project.getProject().experiments.find((candidate) => candidate.experimentId === payload.experimentId);
          if (!experiment) throw new Error(`Unknown Desktop Experiment: ${payload.experimentId}`);
          if (["archive", "delete"].includes(payload.action)) {
            const active = new Set(this.requireLifecycle().getActiveSessionIds());
            if (experiment.sessions.some((session) => active.has(session.sessionId))) {
              throw new Error("Stop the Experiment before archiving or removing it.");
            }
          }
          return this.success(request, {
            experiment: project.manageExperiment(payload.experimentId, payload.action),
          }) as DesktopResponse<M>;
        }
        case "session.manage": {
          const payload = request.payload as DesktopRequest<"session.manage">["payload"];
          const project = this.requireProject(payload.projectId);
          if (["archive", "delete"].includes(payload.action)
            && this.requireLifecycle().getActiveSessionIds().includes(payload.sessionId)) {
            throw new Error("Stop the Session before archiving or removing it.");
          }
          return this.success(request, {
            session: project.manageSession(payload.experimentId, payload.sessionId, payload.action),
          }) as DesktopResponse<M>;
        }
        case "experiment.start": {
          const payload = request.payload as DesktopRequest<"experiment.start">["payload"];
          const project = this.requireProject(payload.projectId);
          const lifecycle = this.requireLifecycle();
          let experiment = project.getProject().experiments.find((item) => item.experimentId === payload.experimentId);
          if (!experiment) throw new Error(`Unknown Desktop Experiment: ${payload.experimentId}`);
          if (experiment.archivedAt || experiment.deletedAt) {
            throw new Error("Restore this Experiment before starting a Session.");
          }
          const tutorial = this.tutorialJourney?.statusOrNull();
          if (
            payload.kernelMode === "control" &&
            tutorial?.experimentId === payload.experimentId &&
            tutorial.sessionId &&
            tutorial.phase !== "completed" &&
            tutorial.phase !== "failed"
          ) {
            throw new Error("Resume the current Tutorial Session; starting an unrelated control segment would break its evidence lineage.");
          }
          if (payload.kernelMode === "control" && !experiment.stationSnapshotId) {
            if (!experiment.stationId) throw new Error("A control Experiment requires a Station Profile.");
            const identity = this.runtimeDriver?.getRuntimeIdentity?.();
            if (!identity) throw new Error("The Desktop runtime cannot freeze a Station identity.");
            const snapshot = this.requireStationRegistry().snapshot(
              project.projectPath,
              experiment.stationId,
              identity,
            );
            experiment = project.freezeExperimentStation(experiment.experimentId, snapshot.snapshotId);
            this.appendAudit("station", "Station snapshot frozen", {
              stationId: snapshot.stationId,
              stationSnapshotId: snapshot.snapshotId,
              profileHash: snapshot.profileHash,
              interpreter: snapshot.interpreter,
              dependencies: snapshot.dependencies,
              endpoint: snapshot.endpoint,
            }, experiment.experimentId);
          }
          if (payload.kernelMode === "control" && experiment.stationSnapshotId) {
            const libraryProvider = experiment.stationId
              ? this.requireStationRegistry().get(experiment.stationId).safetyProvider
              : undefined;
            if (libraryProvider?.providerId !== undefined && libraryProvider.providerId !== SIMULATED_STATION_PROVIDER_ID) {
              const provider = this.frozenSafetyProviderTuple(experiment.experimentId);
              if (
                provider.providerId !== libraryProvider.providerId
                || provider.providerRevision !== libraryProvider.providerRevision
              ) {
                throw new Error("The frozen Station safety Provider no longer matches its Station Library authority.");
              }
              const authorize = this.runtimeDriver?.authorizeStationSafetyProvider;
              if (!authorize) {
                throw new Error("The Desktop runtime cannot record Station safety acceptance.");
              }
              let confirmation: { confirmed: true; manualEvidenceSha256: string } | undefined;
              if (payload.confirmSafetyProvider === true) {
                if (typeof payload.manualSafetyEvidence !== "string") {
                  throw new Error("Enter the safety acceptance record before starting control.");
                }
                const manualEvidence = payload.manualSafetyEvidence.trim();
                if (
                  manualEvidence.length === 0
                  || manualEvidence.length > 500
                  || /[\u0000-\u001f\u007f]/.test(manualEvidence)
                ) {
                  throw new Error("The safety acceptance record must be 1–500 printable characters.");
                }
                confirmation = {
                  confirmed: true,
                  manualEvidenceSha256: createHash("sha256").update(manualEvidence).digest("hex"),
                };
              }
              const authorization = await authorize.call(
                this.runtimeDriver,
                experiment.stationSnapshotId,
                confirmation,
              );
              if (authorization.issued) {
                this.appendAudit("consent", "Station safety acceptance authorized", {
                  stationSnapshotId: experiment.stationSnapshotId,
                  authorizationId: authorization.authorizationId,
                  authoritySha256: authorization.authoritySha256,
                  manualEvidenceSha256: authorization.manualEvidenceSha256,
                  providerId: provider.providerId,
                  providerRevision: provider.providerRevision,
                  plainEvidenceStored: false,
                }, experiment.experimentId);
              }
            }
          }
          const existingSessionIds = new Set(experiment.sessions.map((session) => session.sessionId));
          const emitAuthoritativeProject = (sessionId: string | null): void => {
            this.emitWithContext(
              "project.updated",
              { project: project.getProject() },
              { experimentId: payload.experimentId, sessionId },
            );
          };
          const result = await lifecycle.startExperiment({
            experimentId: payload.experimentId,
            kernelMode: payload.kernelMode,
            model: payload.model,
            thinkingLevel: payload.thinkingLevel,
            profile: payload.profile ?? "measurement",
            confirmConcurrentAnalysis: payload.confirmConcurrentAnalysis,
            confirmIdentityQueries: payload.confirmIdentityQueries === true,
            deferAgentAttachment: true,
          }).catch((error) => {
            const failedSession = project.getProject().experiments
              .find((item) => item.experimentId === payload.experimentId)
              ?.sessions.find((session) => !existingSessionIds.has(session.sessionId));
            emitAuthoritativeProject(failedSession?.sessionId ?? null);
            throw error;
          });
          this.experimentId = payload.experimentId;
          this.sessionId = result.session.sessionId;
          if (payload.kernelMode === "control") {
            this.mcpEndpoint = result.mcpEndpoint ?? null;
          }
          let binding: DesktopAgentBinding | null = null;
          const safetyOnly = payload.kernelMode === "control"
            && result.runtime.controlFrontend?.phase === "safety-only";
          try {
            if (!safetyOnly) {
              binding = await this.createSessionAgent({
                cwd: project.projectPath,
                model: payload.model,
                thinkingLevel: payload.thinkingLevel,
                profile: payload.profile ?? "measurement",
                instrMcpConfig: result.mcpEndpoint ? { url: result.mcpEndpoint.url } : undefined,
                instrMcpAdapter: payload.kernelMode === "control"
                  ? this.requireAgentInstrMcpAdapter()
                  : undefined,
                instrumentAccess: payload.kernelMode === "control" ? "required" : "disabled",
              }, payload.experimentId, result.session.sessionId, payload.kernelMode);
              if (binding.agent.sessionRef) {
                result.session = project.updateSession(result.session.sessionId, {
                  qdevbotSessionRef: binding.agent.sessionRef,
                });
              }
            }
            const committed = lifecycle.commitExperimentStart(result.session.sessionId);
            result.session = committed.session;
            result.runtime = committed.runtime;
            if (payload.kernelMode === "control") {
              this.observeTutorialAuthority({
                type: "control-ready",
                projectId: project.getProject().projectId,
                experimentId: payload.experimentId,
                sessionId: result.session.sessionId,
              });
            }
          } catch (error) {
            if (binding) await this.disposeBinding(binding).catch(() => {});
            if (payload.kernelMode === "control") {
              await lifecycle.stopExperiment(payload.experimentId, "user").catch(() => {});
            } else {
              await lifecycle.stopAnalysisSession(result.session.sessionId, "user").catch(() => {});
            }
            emitAuthoritativeProject(result.session.sessionId);
            throw error;
          }
          this.appendAudit("lifecycle", "Experiment Session started", {
            sessionId: result.session.sessionId,
            kernelMode: result.session.kernelMode,
            stationSnapshotId: experiment.stationSnapshotId,
            stationHealth: result.stationHealth,
            callerHealthIgnored: "stationHealth" in (payload as object),
            callerReceiptIgnored: Object.prototype.hasOwnProperty.call(payload, "identityQueryConsentReceipt"),
            profile: result.session.profile ?? "measurement",
          }, payload.experimentId, result.session.sessionId);
          const authoritativeProject = project.getProject();
          const authoritativeExperiment = authoritativeProject.experiments.find(
            (item) => item.experimentId === payload.experimentId,
          )!;
          emitAuthoritativeProject(result.session.sessionId);
          return this.success(request, {
            session: result.session,
            runtime: this.runtimeStatus(),
            experiment: authoritativeExperiment,
            harness: binding ? this.harnessStateForBinding(binding) : null,
          }, result.session.sessionId) as DesktopResponse<M>;
        }
        case "experiment.stop.preview": {
          const payload = request.payload as DesktopRequest<"experiment.stop.preview">["payload"];
          const project = this.requireProject(payload.projectId);
          const experiment = project.getProject().experiments.find(
            (candidate) => candidate.experimentId === payload.experimentId,
          );
          if (!experiment?.stationSnapshotId) throw new Error("The Experiment has no frozen Station snapshot to preview.");
          const declaredPreserveAllowed = this.preserveDeclaredStateAllowed(payload.experimentId);
          const frozenProvider = this.frozenSafetyProviderTuple(payload.experimentId);
          const runtimeSafetyProvider = await this.runtimeDriver?.previewSafetyFinalization?.(
            experiment.stationSnapshotId,
            { preserveDeclaredState: false },
          );
          const safetyProvider = runtimeSafetyProvider ?? {
            preserveDeclaredStateAllowed: declaredPreserveAllowed,
            authoritySha256: "unavailable",
            ...frozenProvider,
          };
          const harness = this.getControlAgent(payload.experimentId)?.agent.getHarnessState();
          const affectedTasks = [
            ...(harness?.execution.agentTurnRunning
              ? [{ id: "agent-turn", label: "Agent turn", status: "running" }]
              : []),
            ...(harness?.goal
              ? [{ id: harness.goal.id, label: harness.goal.objective, status: harness.goal.status }]
              : []),
            ...(harness?.loop.active
              ? [{ id: "agent-loop", label: `Loop iteration ${harness.loop.iteration}`, status: "running" }]
              : []),
            ...(harness?.backgroundTasks ?? [])
              .filter((task) => task.status === "running")
              .map((task) => ({ id: task.id, label: task.toolName, status: task.status })),
            ...(harness?.subagents ?? []).map((task) => ({ id: task.id, label: task.task, status: task.status })),
            ...(this.observabilitySnapshot?.experimentId === payload.experimentId
              ? this.observabilitySnapshot.measurements.flatMap((measurement) => (
                measurement.progress && ["queued", "running"].includes(measurement.progress.status)
                  ? [{
                      id: measurement.measurementId,
                      label: measurement.measurementId,
                      status: measurement.progress.status,
                    }]
                  : []
              ))
              : []),
          ];
          return this.success(request, {
            affectedTasks,
            preserveDeclaredStateAllowed: safetyProvider.preserveDeclaredStateAllowed,
            safetyFinalizationSummary: "Stop active work, run the frozen Station safety-finalization plan, verify fresh readbacks, then tear down control runtime.",
            ...(runtimeSafetyProvider ? {
              safetyProvider: {
                providerId: safetyProvider.providerId,
                providerRevision: safetyProvider.providerRevision,
                authorization: "verified",
                packageIntegrity: "verified",
              },
            } : {}),
            finalReadbacks: this.frozenFinalReadbacks(payload.experimentId),
          }) as DesktopResponse<M>;
        }
        case "experiment.stop": {
          const payload = request.payload as DesktopRequest<"experiment.stop">["payload"];
          this.requireProject(payload.projectId);
          const binding = this.getControlAgent(payload.experimentId);
          const control = this.requireLifecycle().getControlSession();
          failureContext = {
            experimentId: control?.experimentId ?? payload.experimentId,
            sessionId: control?.sessionId ?? binding?.sessionId ?? null,
          };
          const preserveDeclaredState = payload.preserveDeclaredState ?? false;
          if (preserveDeclaredState && !this.preserveDeclaredStateAllowed(payload.experimentId)) {
            throw new Error("preserveDeclaredState is unsupported by the frozen Station safety provider.");
          }
          let reconciliationError: Error | undefined;
          if (binding) {
            const reconciliation = await binding.agent.reconcileForStop(30_000);
            if (reconciliation.sessionAbortError) {
              reconciliationError = new Error(`Agent session abort failed during Stop reconciliation: ${reconciliation.sessionAbortError}`);
            } else if (reconciliation.agentTurnRemaining) {
              reconciliationError = new Error("Agent turn remains active after Stop reconciliation.");
            } else if (reconciliation.modeRemaining) {
              reconciliationError = new Error("Agent goal or loop mode remains active after Stop reconciliation.");
            } else if (reconciliation.background.remainingIds.length > 0) {
              reconciliationError = new Error(`Background work remains after Stop reconciliation: ${reconciliation.background.remainingIds.join(", ")}.`);
            } else if (reconciliation.subagents.remainingIds.length > 0) {
              reconciliationError = new Error(`Subagent work remains after Stop reconciliation: ${reconciliation.subagents.remainingIds.join(", ")}.`);
            }
          }
          const result = await this.requireLifecycle().stopExperiment(
            payload.experimentId,
            "user",
            preserveDeclaredState,
            reconciliationError,
          );
          if (binding) await this.disposeBinding(binding);
          this.mcpEndpoint = null;
          if (reconciliationError) throw reconciliationError;
          this.appendAudit("lifecycle", "Experiment stopped", {
            sessionId: result.session.sessionId,
            finalReadbacks: result.finalReadbacks,
            safetyLock: result.runtime.safetyLock,
          }, payload.experimentId, result.session.sessionId);
          return this.success(request, {
            session: result.session,
            runtime: result.runtime,
            finalReadbacks: result.finalReadbacks,
          }, result.session.sessionId) as DesktopResponse<M>;
        }
        case "experiment.emergencyStop": {
          const payload = request.payload as DesktopRequest<"experiment.emergencyStop">["payload"];
          this.requireProject(payload.projectId);
          const binding = this.getControlAgent(payload.experimentId);
          const control = this.requireLifecycle().getControlSession();
          failureContext = {
            experimentId: control?.experimentId ?? payload.experimentId,
            sessionId: control?.sessionId ?? binding?.sessionId ?? null,
          };
          let result;
          try {
            result = await this.requireLifecycle().emergencyStop(
              payload.experimentId,
              payload.reason,
              binding
                ? async () => {
                    let abort: Promise<void>;
                    try {
                      abort = binding.agent.abort();
                    } catch (error) {
                      abort = Promise.reject(error);
                    }
                    const dispose = this.disposeBinding(binding);
                    const results = await Promise.allSettled([abort, dispose]);
                    const failure = results.find((candidate) => candidate.status === "rejected");
                    if (failure?.status === "rejected") throw failure.reason;
                  }
                : undefined,
            );
          } finally {
            this.mcpEndpoint = null;
          }
          this.appendAudit("safety", "Emergency Stop requested", {
            reason: payload.reason,
            finalReadbacks: result.finalReadbacks,
            safetyLock: result.runtime.safetyLock,
          }, payload.experimentId, result.session.sessionId);
          return this.success(request, {
            operationId: result.operationId,
            session: result.session,
            runtime: result.runtime,
            safetyLock: result.runtime.safetyLock,
            ...(result.safetyRuleId ? { safetyRuleId: result.safetyRuleId } : {}),
            finalReadbacks: result.finalReadbacks,
            ...(result.finalReadbackEvidence
              ? { finalReadbackEvidence: result.finalReadbackEvidence }
              : {}),
            ...(result.stepResults
              ? { stepResults: result.stepResults.filter((step) => step.phase !== "cleanup") }
              : {}),
          }, result.session.sessionId) as DesktopResponse<M>;
        }
        case "runtime.status":
          this.requireProject((request.payload as { projectId: string }).projectId);
          return this.success(request, { runtime: this.runtimeStatus() }) as DesktopResponse<M>;
        case "runtime.recover": {
          const payload = request.payload as DesktopRequest<"runtime.recover">["payload"];
          const project = this.requireProject(payload.projectId);
          const experiment = project.getProject().experiments.find((item) => item.experimentId === payload.experimentId);
          const control = this.requireLifecycle().getControlSession();
          if (!control || control.experimentId !== payload.experimentId) {
            throw new Error(`Experiment ${payload.experimentId} is not the active control Experiment.`);
          }
          failureContext = { experimentId: control.experimentId, sessionId: control.sessionId };
          const reconnected = await this.requireLifecycle().reconnectActiveObservability(
            payload.experimentId,
            payload.component,
          );
          if (reconnected) {
            this.mcpEndpoint = reconnected.mcpEndpoint ?? this.mcpEndpoint;
            this.appendAudit("recovery", "Runtime connection restored in place", {
              component: payload.component,
              stationHealth: reconnected.stationHealth,
            }, payload.experimentId, control.sessionId);
            return this.success(request, {
              runtime: reconnected.runtime,
              stationHealth: reconnected.stationHealth,
            }, control.sessionId) as DesktopResponse<M>;
          }
          const session = experiment?.sessions.find((item) => item.sessionId === control.sessionId);
          if (!session?.qdevbotSessionRef) {
            throw new Error("Runtime recovery requires the persistent Agent Session reference.");
          }
          const binding = this.agentsBySession.get(control.sessionId);
          await binding?.agent.abort().catch(() => {});
          if (binding) await this.disposeBinding(binding);
          this.mcpEndpoint = null;
          const recovered = await this.requireLifecycle().recoverExperiment(payload.experimentId, payload.component);
          this.mcpEndpoint = recovered.mcpEndpoint ?? null;
          let recoveredBinding: DesktopAgentBinding | null = null;
          try {
            recoveredBinding = await this.createSessionAgent({
              cwd: project.projectPath,
              resumeSession: session.qdevbotSessionRef,
              instrMcpConfig: this.mcpEndpoint ? { url: this.mcpEndpoint.url } : undefined,
              instrMcpAdapter: this.requireAgentInstrMcpAdapter(),
              instrumentAccess: "required",
            }, payload.experimentId, session.sessionId, "control");
            await recoveredBinding.agent.continueAfterResume(recovered.stationHealth);
          } catch (error) {
            if (recoveredBinding) await this.disposeBinding(recoveredBinding).catch(() => {});
            throw error;
          }
          this.observeTutorialAuthority({
            type: "runtime-recovered",
            projectId: project.getProject().projectId,
            experimentId: payload.experimentId,
            sessionId: control.sessionId,
          });
          this.appendAudit("recovery", "Runtime recovered without replay", {
            component: payload.component,
            stationHealth: recovered.stationHealth,
          }, payload.experimentId, control.sessionId);
          return this.success(request, {
            runtime: recovered.runtime,
            stationHealth: recovered.stationHealth,
          }, control.sessionId) as DesktopResponse<M>;
        }
        case "safety.status": {
          const payload = request.payload as DesktopRequest<"safety.status">["payload"];
          this.requireProject(payload.projectId);
          return this.success(request, { safety: this.requireLifecycle().getSafetyState() }) as DesktopResponse<M>;
        }
        case "safety.resolve": {
          const payload = request.payload as DesktopRequest<"safety.resolve">["payload"];
          const project = this.requireProject(payload.projectId);
          let recoveryAuthority: {
            stationSnapshotId: string;
            stationId: string;
            stationRevisionId?: string;
            profileHash: string;
            controlDescriptorHash: string;
          } | undefined;
          if (payload.recoveryStationId) {
            const experiment = this.requireExperiment(project, payload.experimentId);
            if (!experiment.stationSnapshotId) throw new Error("The Experiment has no frozen Station snapshot to recover.");
            if (payload.recoveryStationId === experiment.stationId) {
              throw new Error("Choose a newer compatible Station revision for recovery, not the frozen failed Station.");
            }
            const snapshotRoot = resolve(project.projectPath, ".qdevbot", "station-snapshots", experiment.stationSnapshotId);
            const manifest = JSON.parse(readPinnedStationImportFile(
              join(snapshotRoot, "snapshot.json"),
              1024 * 1024,
              "Frozen Station manifest",
            )) as {
              snapshotId?: unknown;
              profileHash?: unknown;
              runtimeFingerprintHash?: unknown;
            };
            if (
              manifest.snapshotId !== experiment.stationSnapshotId
              || typeof manifest.profileHash !== "string"
              || typeof manifest.runtimeFingerprintHash !== "string"
            ) throw new Error("The frozen Station recovery identity is incomplete.");
            const recoveryStation = this.requireStationRegistry().get(payload.recoveryStationId);
            if (recoveryStation.profileHash !== manifest.profileHash) {
              throw new Error("The selected recovery Station is not the same physical Station profile.");
            }
            const identity = this.runtimeDriver?.getRuntimeIdentity?.();
            if (!identity) throw new Error("The Desktop runtime cannot freeze a recovery Station identity.");
            const recoverySnapshot = this.requireStationRegistry().snapshot(
              project.projectPath,
              recoveryStation.stationId,
              identity,
            );
            const authorize = this.runtimeDriver?.authorizeStationSafetyProvider;
            if (!authorize) throw new Error("The Desktop runtime cannot record recovery Station safety acceptance.");
            let confirmation: { confirmed: true; manualEvidenceSha256: string } | undefined;
            if (payload.confirmSafetyProvider === true) {
              if (typeof payload.manualSafetyEvidence !== "string") {
                throw new Error("Enter the recovery Station safety acceptance record.");
              }
              const manualEvidence = payload.manualSafetyEvidence.trim();
              if (
                manualEvidence.length === 0
                || manualEvidence.length > 500
                || /[\u0000-\u001f\u007f]/.test(manualEvidence)
              ) throw new Error("The safety acceptance record must be 1–500 printable characters.");
              confirmation = {
                confirmed: true,
                manualEvidenceSha256: createHash("sha256").update(manualEvidence).digest("hex"),
              };
            }
            const authorization = await authorize.call(
              this.runtimeDriver,
              recoverySnapshot.snapshotId,
              confirmation,
            );
            if (authorization.issued) {
              this.appendAudit("consent", "Recovery Station safety acceptance authorized", {
                stationSnapshotId: recoverySnapshot.snapshotId,
                recoveryStationId: recoverySnapshot.stationId,
                authorizationId: authorization.authorizationId,
                authoritySha256: authorization.authoritySha256,
                manualEvidenceSha256: authorization.manualEvidenceSha256,
                providerId: authorization.providerId,
                providerRevision: authorization.providerRevision,
                plainEvidenceStored: false,
              }, experiment.experimentId);
            }
            recoveryAuthority = {
              stationSnapshotId: recoverySnapshot.snapshotId,
              stationId: recoverySnapshot.stationId,
              ...(recoverySnapshot.stationRevisionId
                ? { stationRevisionId: recoverySnapshot.stationRevisionId }
                : {}),
              profileHash: recoverySnapshot.profileHash,
              controlDescriptorHash: recoverySnapshot.controlDescriptorHash,
            };
          }
          const result = await this.requireLifecycle().resolveSafetyLock(
            payload.experimentId,
            payload.confirmVerifiedRecovery,
            recoveryAuthority,
          );
          const recoveryEvidence = this.requireLifecycle().getLastRecoveryEvidence();
          if (!recoveryEvidence) throw new Error("Verified safety recovery evidence is unavailable.");
          this.appendAudit(
            "safety",
            "Safety-state-unknown lock resolved after provider verification",
            recoveryEvidence,
            payload.experimentId,
          );
          this.emit("notification", {
            severity: "success",
            title: "Station safety state verified",
            body: "Hardware writes may resume in a new control Session.",
          }, request.requestId);
          return this.success(request, result) as DesktopResponse<M>;
        }
        case "runtime.environment.list":
          return this.success(request, { environments: this.runtimeEnvironmentService.list() }) as DesktopResponse<M>;
        case "runtime.environment.probe": {
          const payload = request.payload as DesktopRequest<"runtime.environment.probe">["payload"];
          return this.success(request, {
            environment: this.runtimeEnvironmentService.probe(payload.kind, payload.path),
          }) as DesktopResponse<M>;
        }
        case "runtime.environment.select": {
          const payload = request.payload as DesktopRequest<"runtime.environment.select">["payload"];
          this.assertRuntimeInactive("changing its Python environment");
          const environment = this.runtimeEnvironmentService.select(payload.kind, payload.path);
          this.revalidateStationProbeRuntime();
          return this.success(request, {
            environment,
          }) as DesktopResponse<M>;
        }
        case "runtime.environment.fingerprint": {
          const payload = request.payload as DesktopRequest<"runtime.environment.fingerprint">["payload"];
          return this.success(request, {
            fingerprint: this.runtimeEnvironmentService.fingerprint(payload.dependencies ?? []),
          }) as DesktopResponse<M>;
        }
        case "runtime.managed.status":
          return this.success(request, { runtime: await this.managedRuntimeService.status() }) as DesktopResponse<M>;
        case "runtime.managed.install": {
          this.assertRuntimeInactive("installing or repairing the managed runtime");
          const payload = request.payload as DesktopRequest<"runtime.managed.install">["payload"];
          const runtime = await this.managedRuntimeService.install(payload);
          const environment = this.runtimeEnvironmentService.select("managed", runtime.managedPath);
          this.revalidateStationProbeRuntime();
          return this.success(request, { runtime, environment }) as DesktopResponse<M>;
        }
        case "station.import": {
          const payload = request.payload as { projectId?: string; sourcePath: string; name?: string };
          if (
            Object.keys(payload).some((key) => !["projectId", "sourcePath", "name"].includes(key)) ||
            typeof payload.sourcePath !== "string" ||
            (payload.projectId !== undefined && typeof payload.projectId !== "string") ||
            (payload.name !== undefined && typeof payload.name !== "string")
          ) throw new Error("Station import request contains unknown or invalid fields.");
          if (payload.projectId) this.requireProject(payload.projectId);
          if (!isAbsolute(payload.sourcePath)) throw new Error("Station Profile path must be absolute.");
          let canonicalSourcePath: string;
          try {
            canonicalSourcePath = join(realpathSync(dirname(payload.sourcePath)), basename(payload.sourcePath));
          } catch {
            throw new Error("Station Profile parent is unavailable or unsafe.");
          }
          const sourceStationYaml = readPinnedStationImportFile(canonicalSourcePath, 256 * 1024, "Station Profile");
          const safeStationYaml = await this.stationDraftService.sanitizeImportedProfile(sourceStationYaml);
          const registry = this.requireStationRegistry();
          const preparedImport = prepareStationImport({
            sourcePath: canonicalSourcePath,
            stationYaml: safeStationYaml,
            assetRoot: join(registry.registryPath, ".assets"),
          });
          const stationYaml = preparedImport.stationYaml;
          const descriptorPaths = controlDescriptorCandidates(canonicalSourcePath).filter(pathEntryExists);
          if (descriptorPaths.length > 1) {
            throw new Error("Station import found multiple companion control descriptors; keep exactly one unambiguous station.control.json.");
          }
          const controlDescriptorJson = descriptorPaths[0]
            ? readPinnedStationImportFile(descriptorPaths[0], 256 * 1024, "Station control descriptor")
            : undefined;
          const descriptorPathsAfterRead = controlDescriptorCandidates(canonicalSourcePath).filter(pathEntryExists);
          if (JSON.stringify(descriptorPathsAfterRead) !== JSON.stringify(descriptorPaths)) {
            throw new Error("Station control descriptor candidates changed while the import was read.");
          }
          const name = payload.name ?? basename(payload.sourcePath, extname(payload.sourcePath));
          const validation = await this.stationDraftService.validate({ name, stationYaml, controlDescriptorJson });
          if (!validation.importable || !validation.validatedHash) {
            throw new Error(`Station import validation failed: ${validation.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ")}`);
          }
          const controlDescriptor = this.stationDraftService.parseValidatedControlDescriptor({
            name,
            stationYaml,
            controlDescriptorJson,
            validatedHash: validation.validatedHash,
            instrumentNames: validation.instruments.map((instrument) => instrument.name),
          });
          const station = registry.persistValidatedProfile({
            name,
            stationYaml,
            stationType: "local",
            origin: "import",
            controlReadiness: validation.controlReadiness,
            controlDescriptor,
            importedDriverCandidates: preparedImport.driverCandidates,
          });
          if (safeStationYaml !== sourceStationYaml) {
            this.emit("notification", {
              severity: "warning",
              title: "Automatic Station actions removed",
              body: "QDevBot removed initial_value and monitor entries so importing this Station cannot write hardware or start background reads.",
            }, request.requestId);
          }
          if (preparedImport.driverCandidates.length > 0 || preparedImport.assets.length > 0) {
            this.emit("notification", {
              severity: "info",
              title: "Station package prepared",
              body: `Found ${preparedImport.driverCandidates.length} local driver${preparedImport.driverCandidates.length === 1 ? "" : "s"} and froze ${preparedImport.assets.length} relative data file${preparedImport.assets.length === 1 ? "" : "s"}. Review the physical summary before enabling control.`,
            }, request.requestId);
          }
          return this.success(request, { station: this.stationSummary(station) }) as DesktopResponse<M>;
        }
        case "station.list":
          return this.success(request, {
            stations: this.requireStationRegistry().list().map((station) => this.stationSummary(station)),
          }) as DesktopResponse<M>;
        case "station.manage": {
          const payload = request.payload as DesktopRequest<"station.manage">["payload"];
          if (["archive", "delete"].includes(payload.action)) {
            const control = this.lifecycle?.getControlSession();
            const activeExperiment = control
              ? this.project?.getProject().experiments.find((candidate) => candidate.experimentId === control.experimentId)
              : undefined;
            if (activeExperiment?.stationId === payload.stationId) {
              throw new Error("Stop the active Experiment before archiving or removing its Station.");
            }
          }
          return this.success(request, {
            station: this.stationSummary(this.requireStationRegistry().manage(payload.stationId, payload.action)),
          }) as DesktopResponse<M>;
        }
        case "station.endpoint.add": {
          const payload = request.payload as { name: string; endpoint: Parameters<DesktopStationRegistry["addEndpoint"]>[1] };
          if (payload.endpoint.headers && payload.endpoint.credentialRef) {
            throw new Error("Provide new endpoint headers or an existing credential reference, not both.");
          }
          let createdCredentialRef: string | undefined;
          let credentialRef = payload.endpoint.credentialRef;
          if (payload.endpoint.headers && Object.keys(payload.endpoint.headers).length > 0) {
            const endpointUrl = new URL(payload.endpoint.url);
            const loopback = ["127.0.0.1", "localhost", "::1"].includes(endpointUrl.hostname);
            if (endpointUrl.protocol !== "https:" && !(loopback && endpointUrl.protocol === "http:")) {
              throw new Error("Authenticated remote Station endpoints require HTTPS except for loopback testing.");
            }
            credentialRef = this.credentialStore.putStationEndpoint(payload.endpoint.headers);
            createdCredentialRef = credentialRef;
          } else if (credentialRef && !this.credentialStore.hasStationEndpoint(credentialRef)) {
            throw new Error("Station endpoint credential reference is unavailable.");
          }
          let station;
          try {
            station = this.requireStationRegistry().addEndpoint(payload.name, {
              ...payload.endpoint,
              headers: undefined,
              credentialRef,
            });
          } catch (error) {
            if (createdCredentialRef) this.credentialStore.removeStationEndpoint(createdCredentialRef);
            throw error;
          }
          return this.success(request, { station: this.stationSummary(station) }) as DesktopResponse<M>;
        }
        case "station.assistant.catalog":
          return this.success(request, { catalog: await this.stationDraftService.catalog() }) as DesktopResponse<M>;
        case "station.assistant.draft.save": {
          const payload = request.payload as DesktopRequest<"station.assistant.draft.save">["payload"];
          const draft = this.stationDriverAssistantService.saveDraft(payload);
          this.appendAudit("station", payload.draftId ? "Station Assistant draft saved" : "Station Assistant draft created", {
            draftId: draft.draftId,
            draftRevision: draft.revision,
          });
          return this.success(request, { draft }) as DesktopResponse<M>;
        }
        case "station.assistant.import.open": {
          const payload = request.payload as DesktopRequest<"station.assistant.import.open">["payload"];
          if (Object.keys(payload).length !== 1 || typeof payload.stationId !== "string") {
            throw new Error("Imported Station Assistant request contains unknown or invalid fields.");
          }
          const registry = this.requireStationRegistry();
          const station = registry.get(payload.stationId);
          if (station.stationType !== "local" || station.origin !== "import" || station.promotion) {
            throw new Error("Only an imported local Library Station can open an import Assistant draft.");
          }
          const expectedStationRoot = join(registry.registryPath, station.stationId);
          const expectedProfilePath = join(expectedStationRoot, "station.yaml");
          const expectedDescriptorPath = join(expectedStationRoot, "station.control.json");
          if (
            station.profilePath !== expectedProfilePath ||
            (station.controlDescriptorPath !== undefined && station.controlDescriptorPath !== expectedDescriptorPath) ||
            (station.controlDescriptorPath === undefined) !== (station.controlDescriptorHash === undefined)
          ) throw new Error("Imported Station Library paths are inconsistent.");
          const stationYaml = readPinnedStationImportFile(station.profilePath, 256 * 1024, "Imported Library Station Profile");
          if (createHash("sha256").update(stationYaml).digest("hex") !== station.profileHash) {
            throw new Error("Imported Station Profile changed after Library validation.");
          }
          const controlDescriptorJson = station.controlDescriptorPath
            ? readPinnedStationImportFile(station.controlDescriptorPath, 256 * 1024, "Imported Library Station control descriptor")
            : undefined;
          if (
            controlDescriptorJson !== undefined &&
            createHash("sha256").update(controlDescriptorJson).digest("hex") !== station.controlDescriptorHash
          ) throw new Error("Imported Station control descriptor changed after Library validation.");
          const validation = await this.stationDraftService.validate({
            name: station.name,
            stationYaml,
            controlDescriptorJson,
          });
          if (
            !validation.importable ||
            validation.controlReadiness !== station.controlReadiness ||
            validation.instruments.length < 1
          ) throw new Error("Imported Station no longer matches its validated Library record.");
          let draft = this.stationDriverAssistantService.openImportedDraft({
            name: station.name,
            source: {
              schemaVersion: "qdevbot.station-assistant-import/1",
              stationId: station.stationId,
              stationProfileSha256: station.profileHash,
              importedAt: station.importedAt,
              controlReadiness: station.controlReadiness,
              instruments: validation.instruments.map(({ name, driverType }) => ({ name, driverType })),
            },
          });
          if (station.importedDriverCandidates?.length) {
            const stagedTypes = new Set(this.stationDriverAssistantService.listDriverAttachments(draft.draftId).attachments
              .map(({ driver }) => `${driver.moduleName}.${driver.className}`));
            for (const candidate of station.importedDriverCandidates) {
              if (stagedTypes.has(candidate.driverType)) continue;
              const staged = await this.stationDriverAssistantService.stageDriverAttachment({
                draftId: draft.draftId,
                expectedRevision: draft.revision,
                target: { kind: "add" },
                sourceOrigin: "imported",
                sourceFileName: candidate.sourceFileName,
                source: candidate.source,
                moduleName: candidate.moduleName,
                className: candidate.className,
                dependencies: candidate.dependencies,
                evidence: candidate.evidence,
              });
              draft = staged.draft;
              stagedTypes.add(candidate.driverType);
            }
          }
          this.appendAudit("station", "Imported Station opened in Station Assistant", {
            stationId: station.stationId,
            stationProfileSha256: station.profileHash,
            draftId: draft.draftId,
            draftRevision: draft.revision,
          });
          return this.success(request, { draft }) as DesktopResponse<M>;
        }
        case "station.assistant.import.migration.get": {
          const payload = request.payload as DesktopRequest<"station.assistant.import.migration.get">["payload"];
          if (
            !payload || typeof payload !== "object" || Array.isArray(payload) ||
            Object.keys(payload).length !== 1 || Object.keys(payload)[0] !== "draftId" ||
            typeof payload.draftId !== "string"
          ) throw new Error("Imported Station migration get request is invalid or contains unknown fields.");
          const result = await this.stationImportMigrationService.inspect(payload.draftId);
          const packageBindings = result.migration.schemaVersion === "qdevbot.station-import-migration/2"
            ? result.migration.bindings.filter((binding): binding is DesktopStationAssistantImportPackageBindingV2 => Boolean(
                binding.artifactKind === "installed-package" &&
                binding.capabilityInventoryId && binding.capabilityReviewId &&
                binding.reviewedParameterPathsSha256 && binding.structuredModelSha256 &&
                binding.capabilityContextSha256
              ))
            : [];
          const reviewedPackageCapabilities = this.stationDriverCapabilityService
            .listReviewedInstalledPackageParameterCapabilities()
            .filter(({ inventory, review }) => {
              const binding = packageBindings.find((candidate) => candidate.instrumentName === inventory.instrumentName);
              return Boolean(binding &&
                inventory.draftId === result.draft.draftId &&
                inventory.draftRevision === result.draft.revision &&
                inventory.inventoryId === binding.capabilityInventoryId &&
                inventory.driverRevisionId === binding.driverRevisionId &&
                inventory.authoritySha256 === binding.authoritySha256 &&
                inventory.attachmentReviewId === binding.reviewId &&
                inventory.structuredModelSha256 === binding.structuredModelSha256 &&
                inventory.capabilityContextSha256 === binding.capabilityContextSha256 &&
                review.reviewId === binding.capabilityReviewId &&
                review.reviewedParameterPathsSha256 === binding.reviewedParameterPathsSha256);
            })
            .sort((left, right) => left.inventory.instrumentName.localeCompare(right.inventory.instrumentName));
          return this.success(request, { ...result, reviewedPackageCapabilities }) as DesktopResponse<M>;
        }
        case "station.assistant.import.migration.apply": {
          const payload = request.payload as DesktopRequest<"station.assistant.import.migration.apply">["payload"];
          const result = await this.stationImportMigrationService.apply(payload);
          this.appendAudit("station", "Imported Station migration applied", {
            stationId: result.migration.stationId,
            draftId: result.draft.draftId,
            draftRevision: result.draft.revision,
            migrationSha256: result.migration.migrationSha256,
            candidateSha256: result.candidate.candidateSha256,
            userDriverCodeExecuted: false,
          });
          return this.success(request, result) as DesktopResponse<M>;
        }
        case "station.assistant.candidate.get": {
          const payload = request.payload as DesktopRequest<"station.assistant.candidate.get">["payload"];
          if (
            !payload || typeof payload !== "object" || Array.isArray(payload) ||
            Object.keys(payload).length !== 1 || Object.keys(payload)[0] !== "draftId" ||
            typeof payload.draftId !== "string"
          ) throw new Error("Station profile candidate get request is invalid or contains unknown fields.");
          return this.success(request, this.stationDriverAssistantService.getProfileCandidate(payload.draftId)) as DesktopResponse<M>;
        }
        case "station.assistant.candidate.save": {
          const payload = request.payload as DesktopRequest<"station.assistant.candidate.save">["payload"];
          if (
            !payload || typeof payload !== "object" || Array.isArray(payload) ||
            Object.keys(payload).length !== 5 ||
            Object.keys(payload).some((key) => ![
              "draftId", "expectedDraftRevision", "expectedCandidateRevision", "model", "controlDescriptor",
            ].includes(key)) ||
            typeof payload.draftId !== "string" ||
            !Number.isInteger(payload.expectedDraftRevision) ||
            (payload.expectedCandidateRevision !== null && !Number.isInteger(payload.expectedCandidateRevision)) ||
            !payload.model || typeof payload.model !== "object" || Array.isArray(payload.model) ||
            (payload.controlDescriptor !== null && (
              !payload.controlDescriptor || typeof payload.controlDescriptor !== "object" || Array.isArray(payload.controlDescriptor)
            ))
          ) throw new Error("Station profile candidate save request is invalid or contains unknown fields.");
          const result = this.stationDriverAssistantService.saveProfileCandidate(payload);
          this.appendAudit("station", "Station profile candidate saved", {
            draftId: result.draft.draftId,
            draftRevision: result.draft.revision,
            candidateRevision: result.candidate.candidateRevision,
            candidateSha256: result.candidate.candidateSha256,
            controlDescriptorPresent: result.candidate.controlDescriptor !== null,
            userDriverCodeExecuted: false,
          });
          return this.success(request, result) as DesktopResponse<M>;
        }
        case "station.assistant.draft.list": {
          const payload = request.payload as Record<string, unknown>;
          if (Object.keys(payload).length > 0) throw new Error("Station Assistant draft list request contains unknown fields.");
          return this.success(request, { drafts: this.stationDriverAssistantService.listDrafts() }) as DesktopResponse<M>;
        }
        case "station.assistant.draft.get": {
          const payload = request.payload as DesktopRequest<"station.assistant.draft.get">["payload"];
          return this.success(request, { draft: this.stationDriverAssistantService.getDraft(payload.draftId) }) as DesktopResponse<M>;
        }
        case "station.assistant.audit.list": {
          const payload = request.payload as DesktopRequest<"station.assistant.audit.list">["payload"];
          return this.success(request, { entries: this.stationDriverAssistantService.listAudit(payload.draftId) }) as DesktopResponse<M>;
        }
        case "station.assistant.driver.stage": {
          const payload = request.payload as DesktopRequest<"station.assistant.driver.stage">["payload"];
          const result = await this.stationDriverAssistantService.stageDriver(payload);
          this.appendAudit("station", "Station driver source staged without execution", {
            draftId: result.draft.draftId,
            draftRevision: result.draft.revision,
            driverRevisionId: result.driver.driverRevisionId,
            sourceSha256: result.driver.sourceSha256,
            sourceOrigin: result.driver.sourceOrigin,
            userDriverCodeExecuted: false,
          });
          return this.success(request, result) as DesktopResponse<M>;
        }
        case "station.assistant.driver.get": {
          const payload = request.payload as DesktopRequest<"station.assistant.driver.get">["payload"];
          return this.success(request, this.stationDriverAssistantService.getDraftWithDriver(payload.draftId)) as DesktopResponse<M>;
        }
        case "station.assistant.driver.attachment.stage": {
          const payload = request.payload as DesktopRequest<"station.assistant.driver.attachment.stage">["payload"];
          const result = await this.stationDriverAssistantService.stageDriverAttachment(payload);
          this.appendAudit("station", "Station driver attachment staged without execution", {
            draftId: result.draft.draftId,
            draftRevision: result.draft.revision,
            attachmentId: result.attachment.attachmentId,
            driverRevisionId: result.driver.driverRevisionId,
            sourceSha256: result.driver.sourceSha256,
            sourceOrigin: result.driver.sourceOrigin,
            userDriverCodeExecuted: false,
          });
          return this.success(request, result) as DesktopResponse<M>;
        }
        case "station.assistant.driver.attachment.detach": {
          const payload = request.payload as DesktopRequest<"station.assistant.driver.attachment.detach">["payload"];
          const draft = this.stationDriverAssistantService.detachDriverAttachment(payload);
          this.appendAudit("station", "Station driver attachment detached", {
            draftId: draft.draftId,
            draftRevision: draft.revision,
            attachmentId: payload.attachmentId,
            driverRevisionId: payload.expectedDriverRevisionId,
          });
          return this.success(request, { draft }) as DesktopResponse<M>;
        }
        case "station.assistant.driver.attachment.list": {
          const payload = request.payload as DesktopRequest<"station.assistant.driver.attachment.list">["payload"];
          if (Object.keys(payload).some((key) => key !== "draftId")) {
            throw new Error("Driver attachment list request contains unknown fields.");
          }
          return this.success(request, this.stationDriverAssistantService.listDriverAttachments(payload.draftId)) as DesktopResponse<M>;
        }
        case "station.assistant.driver.package.review": {
          const payload = request.payload as DesktopRequest<"station.assistant.driver.package.review">["payload"];
          const review = await this.installedPackageDriverService.review(payload);
          this.appendAudit("station", "Installed package driver reviewed without import", {
            draftId: review.draftId,
            draftRevision: review.draftRevision,
            importedDriverType: review.authority.importedDriverType,
            distribution: review.authority.distribution,
            distributionVersion: review.authority.version,
            moduleSourceSha256: review.authority.moduleSourceSha256,
            runtimeFingerprintHash: review.authority.runtimeFingerprintHash,
            userDriverCodeExecuted: false,
          });
          return this.success(request, { review }) as DesktopResponse<M>;
        }
        case "station.assistant.driver.package.attach": {
          const payload = request.payload as DesktopRequest<"station.assistant.driver.package.attach">["payload"];
          const result = await this.installedPackageDriverService.attach(payload);
          this.appendAudit("station", "Installed package driver attached with exact reviewed authority", {
            draftId: result.draft.draftId,
            draftRevision: result.draft.revision,
            attachmentId: result.attachment.attachmentId,
            driverRevisionId: result.attachment.driverRevisionId,
            authoritySha256: result.attachment.driver.authoritySha256,
            importedDriverType: result.attachment.driver.authority.importedDriverType,
            userDriverCodeExecuted: false,
          });
          return this.success(request, result) as DesktopResponse<M>;
        }
        case "station.assistant.driver.package.capability.inspect": {
          const payload = request.payload as DesktopRequest<"station.assistant.driver.package.capability.inspect">["payload"];
          if (
            !payload || typeof payload !== "object" || Array.isArray(payload) ||
            Object.keys(payload).some((key) => ![
              "draftId", "expectedRevision", "expectedMigrationSha256", "instrumentName",
            ].includes(key)) || typeof payload.draftId !== "string" ||
            !Number.isInteger(payload.expectedRevision) || payload.expectedRevision < 1 ||
            typeof payload.expectedMigrationSha256 !== "string" || !/^[a-f0-9]{64}$/.test(payload.expectedMigrationSha256) ||
            typeof payload.instrumentName !== "string"
          ) throw new Error("Installed package capability inspection request is invalid or contains unknown fields.");
          const inventory = await this.stationImportMigrationService.withInstalledPackageCapabilityInspection(
            {
              draftId: payload.draftId,
              expectedDraftRevision: payload.expectedRevision,
              expectedMigrationSha256: payload.expectedMigrationSha256,
              instrumentName: payload.instrumentName,
            },
            async (inspection) => {
              const requirement = `${inspection.driver.authority.distribution}==${inspection.driver.authority.version}`;
              const { createdAt: _createdAt, ...runtimeFingerprint } = this.runtimeEnvironmentService.fingerprint([requirement]);
              const observed = await this.stationDriverCapabilityService.inspectInstalledPackage({
                ...inspection,
                runtimeFingerprint,
              });
              const currentRuntime = this.runtimeEnvironmentService.fingerprint([requirement]);
              if (currentRuntime.fingerprintHash !== runtimeFingerprint.fingerprintHash) {
                throw new Error("Installed package runtime changed during capability inspection.");
              }
              return observed;
            },
          );
          this.appendAudit("station", inventory.observationStatus === "observed"
            ? "Installed package driver ran in the macOS capability sandbox; explicit parameter review remains required"
            : "Installed package driver capability sandbox observation failed closed", {
            inventoryId: inventory.inventoryId,
            artifactKind: inventory.artifactKind,
            driverRevisionId: inventory.driverRevisionId,
            authoritySha256: inventory.authoritySha256,
            attachmentReviewId: inventory.attachmentReviewId,
            runtimeFingerprintHash: inventory.runtimeFingerprintHash,
            structuredModelSha256: inventory.structuredModelSha256,
            instrumentName: inventory.instrumentName,
            observationStatus: inventory.observationStatus,
            candidatePackageCodeExecuted: true,
            trustedInventoryCompletion: false,
            runtimeVerified: false,
            externalIoAllowed: false,
          });
          return this.success(request, { inventory }) as DesktopResponse<M>;
        }
        case "station.assistant.driver.package.capability.review.confirm": {
          const payload = request.payload as DesktopRequest<"station.assistant.driver.package.capability.review.confirm">["payload"];
          if (
            !payload || typeof payload !== "object" || Array.isArray(payload) ||
            Object.keys(payload).some((key) => ![
              "expectedInventoryId", "expectedSuggestedParameterPathsSha256", "confirmed",
            ].includes(key)) || typeof payload.expectedInventoryId !== "string" ||
            typeof payload.expectedSuggestedParameterPathsSha256 !== "string" || typeof payload.confirmed !== "boolean"
          ) throw new Error("Installed package capability review request is invalid or contains unknown fields.");
          const review = this.stationDriverCapabilityService.confirmInstalledPackageObservedParameterReview(payload);
          this.appendAudit("station", "Observed installed package Station parameter paths explicitly reviewed", {
            inventoryId: review.inventoryId,
            reviewId: review.reviewId,
            artifactKind: review.artifactKind,
            driverRevisionId: review.driverRevisionId,
            authoritySha256: review.authoritySha256,
            attachmentReviewId: review.attachmentReviewId,
            runtimeFingerprintHash: review.runtimeFingerprintHash,
            structuredModelSha256: review.structuredModelSha256,
            reviewedParameterPathsSha256: review.reviewedParameterPathsSha256,
            trustedInventoryCompletion: false,
            runtimeVerified: false,
          });
          return this.success(request, { review }) as DesktopResponse<M>;
        }
        case "station.assistant.driver.capability.inspect": {
          const payload = request.payload as DesktopRequest<"station.assistant.driver.capability.inspect">["payload"];
          if (
            !payload || typeof payload !== "object" || Array.isArray(payload) ||
            Object.keys(payload).some((key) => !["draftId", "expectedRevision", "model", "instrumentName"].includes(key)) ||
            typeof payload.draftId !== "string" || !Number.isInteger(payload.expectedRevision) ||
            typeof payload.instrumentName !== "string" ||
            !payload.model || typeof payload.model !== "object" || Array.isArray(payload.model) ||
            !Array.isArray(payload.model.instruments)
          ) throw new Error("Station driver capability inspection request is invalid or contains unknown fields.");
          const matchingInstruments = payload.model.instruments.filter((instrument) => (
            instrument && typeof instrument === "object" && instrument.name === payload.instrumentName
          ));
          if (matchingInstruments.length !== 1) throw new Error("Station capability instrument selection is invalid.");
          const selectedInstrument = matchingInstruments[0]!;
          const driverRevisionIds = [...new Set(payload.model.instruments.map((instrument) => instrument.driverRevisionId))];
          const capabilities = this.stationDriverAssistantService.resolveReviewedStaticCapabilities({
            draftId: payload.draftId,
            expectedRevision: payload.expectedRevision,
            driverRevisionIds,
          });
          const capability = capabilities.find((candidate) => (
            candidate.driver.driverRevisionId === selectedInstrument.driverRevisionId
          ));
          if (!capability) throw new Error("Station capability instrument does not use a reviewed attached driver.");
          const dependencies = [...new Set(capabilities.flatMap((candidate) => candidate.driver.dependencies))].sort();
          const { createdAt: _createdAt, ...runtimeFingerprint } = this.runtimeEnvironmentService.fingerprint(dependencies);
          const structuredModelSha256 = createHash("sha256").update(canonicalJson(payload.model)).digest("hex");
          const inventory = await this.stationDriverCapabilityService.inspect({
            runtimeFingerprint,
            driver: {
              driverRevisionId: capability.driver.driverRevisionId,
              sourceSha256: capability.driver.sourceSha256,
              moduleName: capability.driver.moduleName,
              className: capability.driver.className,
              source: capability.driver.source,
            },
            review: {
              reviewId: capability.review.reviewId,
              driverRevisionId: capability.review.driverRevisionId,
              sourceSha256: capability.review.sourceSha256,
              confirmed: true,
            },
            model: payload.model,
            structuredModelSha256,
            instrumentName: payload.instrumentName,
          });
          this.appendAudit("station", inventory.observationStatus === "observed"
            ? "Station driver capability candidate ran in the macOS sandbox; inventory completion remains unauthenticated"
            : "Station driver capability sandbox observation failed closed", {
            inventoryId: inventory.inventoryId,
            driverRevisionId: inventory.driverRevisionId,
            sourceSha256: inventory.sourceSha256,
            reviewId: inventory.reviewId,
            runtimeFingerprintHash: inventory.runtimeFingerprintHash,
            structuredModelSha256: inventory.structuredModelSha256,
            instrumentName: inventory.instrumentName,
            observationStatus: inventory.observationStatus,
            trustedInventoryCompletion: false,
            runtimeVerified: false,
            candidateSourceExecuted: true,
            instrumentInstantiated: inventory.instrumentInstantiated,
            externalIoAllowed: false,
          });
          return this.success(request, { inventory }) as DesktopResponse<M>;
        }
        case "station.assistant.driver.capability.review.confirm": {
          const payload = request.payload as DesktopRequest<"station.assistant.driver.capability.review.confirm">["payload"];
          if (
            !payload || typeof payload !== "object" || Array.isArray(payload) ||
            Object.keys(payload).some((key) => ![
              "expectedInventoryId", "expectedSuggestedParameterPathsSha256", "confirmed",
            ].includes(key)) ||
            typeof payload.expectedInventoryId !== "string" ||
            typeof payload.expectedSuggestedParameterPathsSha256 !== "string" ||
            typeof payload.confirmed !== "boolean"
          ) throw new Error("Station driver capability review request is invalid or contains unknown fields.");
          const review = this.stationDriverCapabilityService.confirmObservedParameterReview(payload);
          this.appendAudit("station", "Observed Station driver parameter paths explicitly reviewed by the local user", {
            inventoryId: review.inventoryId,
            reviewId: review.reviewId,
            driverRevisionId: review.driverRevisionId,
            sourceSha256: review.sourceSha256,
            runtimeFingerprintHash: review.runtimeFingerprintHash,
            structuredModelSha256: review.structuredModelSha256,
            reviewedParameterPathsSha256: review.reviewedParameterPathsSha256,
            trustedInventoryCompletion: false,
            runtimeVerified: false,
          });
          return this.success(request, { review }) as DesktopResponse<M>;
        }
        case "station.assistant.driver.capability.list": {
          const payload = request.payload as DesktopRequest<"station.assistant.driver.capability.list">["payload"];
          if (Object.keys(payload).some((key) => !["draftId", "expectedRevision", "model"].includes(key))) {
            throw new Error("Station driver capability list request contains unknown fields.");
          }
          const capabilities = this.reviewedCapabilitiesForModel(payload).map(({ inventory, review }) => ({
            inventoryId: inventory.inventoryId,
            capabilityReviewId: review.reviewId,
            sourceReviewId: inventory.reviewId,
            driverRevisionId: inventory.driverRevisionId,
            sourceSha256: inventory.sourceSha256,
            runtimeFingerprintHash: inventory.runtimeFingerprintHash,
            structuredModelSha256: inventory.structuredModelSha256,
            instrumentName: inventory.instrumentName,
            reviewedParameterPathsSha256: review.reviewedParameterPathsSha256,
            parameterCount: review.allowedParameterPaths.length,
            confirmedAt: review.confirmedAt,
            observationStatus: "observed" as const,
            trustedInventoryCompletion: false as const,
            complete: false as const,
            runtimeVerified: false as const,
          }));
          return this.success(request, { capabilities }) as DesktopResponse<M>;
        }
        case "station.assistant.driver.capability.get": {
          const payload = request.payload as DesktopRequest<"station.assistant.driver.capability.get">["payload"];
          if (
            Object.keys(payload).some((key) => !["draftId", "expectedRevision", "model", "inventoryId"].includes(key)) ||
            typeof payload.inventoryId !== "string" || !/^[a-f0-9]{64}$/.test(payload.inventoryId)
          ) throw new Error("Station driver capability get request is invalid or contains unknown fields.");
          const matches = this.reviewedCapabilitiesForModel(payload)
            .filter(({ inventory }) => inventory.inventoryId === payload.inventoryId);
          if (matches.length !== 1) {
            throw new Error("Reviewed Station capability is unavailable or stale for the current draft, model, and Driver source.");
          }
          return this.success(request, { capability: matches[0]! }) as DesktopResponse<M>;
        }
        case "station.assistant.profile.preview": {
          const payload = request.payload as DesktopRequest<"station.assistant.profile.preview">["payload"];
          if (
            !payload || typeof payload !== "object" || Array.isArray(payload) ||
            Object.keys(payload).some((key) => !["draftId", "expectedRevision", "expectedRuntimeFingerprintHash"].includes(key)) ||
            Object.keys(payload).length < 2 || Object.keys(payload).length > 3 ||
            typeof payload.draftId !== "string" || !Number.isInteger(payload.expectedRevision) ||
            (payload.expectedRuntimeFingerprintHash !== undefined && typeof payload.expectedRuntimeFingerprintHash !== "string")
          ) throw new Error("Station profile preview request is invalid or contains unknown fields.");
          const preview = await this.stationImportMigrationService.withCurrentCandidateGuard(
            payload.draftId,
            payload.expectedRevision,
            (assertSourceCurrent) => assertSourceCurrent
              ? this.stationProfileRevisionService.preview(payload, { assertSourceCurrent })
              : this.stationProfileRevisionService.preview(payload),
          );
          this.appendAudit("station", preview.validationToken ? "Station profile preview validated" : "Station profile preview rejected", {
            draftId: preview.draft.draftId,
            draftRevision: preview.draft.revision,
            stationYamlSha256: preview.stationYamlSha256,
            normalizedModelSha256: preview.normalizedModelSha256,
            proposedStationRevisionId: preview.proposedStationRevisionId,
            runtimeFingerprintHash: preview.runtimeFingerprint?.fingerprintHash,
            importable: preview.readiness.importable,
            userDriverCodeExecuted: false,
          });
          return this.success(request, { preview }) as DesktopResponse<M>;
        }
        case "station.assistant.revision.commit": {
          const payload = request.payload as DesktopRequest<"station.assistant.revision.commit">["payload"];
          const revision = await this.stationImportMigrationService.withCurrentCandidateGuard(
            payload.draftId,
            payload.expectedRevision,
            (assertSourceCurrent) => assertSourceCurrent
              ? this.stationProfileRevisionService.commit(payload, { assertSourceCurrent })
              : this.stationProfileRevisionService.commit(payload),
          );
          this.appendAudit("station", "Immutable Station revision committed", {
            draftId: revision.draftId,
            draftRevision: revision.draftRevision,
            stationRevisionId: revision.stationRevisionId,
            stationYamlSha256: revision.stationYamlSha256,
            runtimeFingerprintHash: revision.runtimeFingerprintHash,
            userDriverCodeExecuted: false,
          });
          return this.success(request, { revision }) as DesktopResponse<M>;
        }
        case "station.revision.list": {
          const payload = request.payload as Record<string, unknown>;
          if (Object.keys(payload).length > 0) throw new Error("Station revision list request contains unknown fields.");
          return this.success(request, {
            revisions: this.stationProfileRevisionService.listVerifiedCommittedRevisions(),
          }) as DesktopResponse<M>;
        }
        case "station.revision.get": {
          const payload = request.payload as DesktopRequest<"station.revision.get">["payload"];
          if (Object.keys(payload).some((key) => key !== "stationRevisionId")) {
            throw new Error("Station revision get request contains unknown fields.");
          }
          const revision = this.stationProfileRevisionService
            .getVerifiedCommittedRevisionBundle(payload.stationRevisionId).revision;
          return this.success(request, { revision }) as DesktopResponse<M>;
        }
        case "station.safetyProvider.package.review": {
          const payload = request.payload as Record<string, unknown>;
          if (
            !payload || typeof payload !== "object" || Array.isArray(payload)
            || Object.keys(payload).length !== 1
            || Object.keys(payload)[0] !== "sourcePath"
            || typeof payload.sourcePath !== "string"
          ) throw new Error("Station safety provider package review request is invalid or contains unknown fields.");
          const review = this.stationSafetyProviderPackageService.review(payload.sourcePath);
          return this.success(request, { review }) as DesktopResponse<M>;
        }
        case "station.safetyProvider.package.install": {
          const payload = request.payload as Record<string, unknown>;
          if (
            !payload || typeof payload !== "object" || Array.isArray(payload)
            || Object.keys(payload).length !== 2
            || Object.keys(payload).some((key) => !["reviewToken", "confirmed"].includes(key))
            || typeof payload.reviewToken !== "string"
            || payload.confirmed !== true
          ) throw new Error("Station safety provider package install requires exact fields and literal confirmation.");
          const installedPackage = this.stationSafetyProviderPackageService.install(payload.reviewToken);
          return this.success(request, { package: installedPackage }) as DesktopResponse<M>;
        }
        case "station.safetyProvider.package.list": {
          const payload = request.payload as Record<string, unknown>;
          if (!payload || typeof payload !== "object" || Array.isArray(payload) || Object.keys(payload).length !== 0) {
            throw new Error("Station safety provider package list request is invalid or contains unknown fields.");
          }
          return this.success(request, {
            packages: this.stationSafetyProviderPackageService.list(),
          }) as DesktopResponse<M>;
        }
        case "station.revision.executionTrust.review": {
          const payload = request.payload as DesktopRequest<"station.revision.executionTrust.review">["payload"];
          const review = this.stationProfileRevisionService.reviewDriverExecutionTrust(payload);
          return this.success(request, { review }) as DesktopResponse<M>;
        }
        case "station.revision.executionTrust.confirm": {
          const payload = request.payload as DesktopRequest<"station.revision.executionTrust.confirm">["payload"];
          const authorization = this.stationProfileRevisionService.confirmDriverExecutionTrust(payload);
          this.appendAudit("station", "Exact Station driver execution authorized by the local user", {
            authorizationId: authorization.authorizationId,
            stationRevisionId: authorization.authority.stationRevisionId,
            manifestSha256: authorization.authority.manifestSha256,
            runtimeFingerprintHash: authorization.authority.runtimeFingerprintHash,
            authoritySha256: authorization.authoritySha256,
            driverRevisionIds: authorization.authority.drivers.map((driver) => driver.driverRevisionId),
            driverSourceSha256: authorization.authority.drivers.map((driver) => driver.sourceSha256),
            userDriverCodeExecuted: false,
            trustedImportCompletionClaimed: false,
          });
          return this.success(request, { authorization }) as DesktopResponse<M>;
        }
        case "station.revision.promote": {
          const result = await this.requireStationPromotionService().promote(
            request.payload as DesktopRequest<"station.revision.promote">["payload"],
          );
          this.appendAudit("station", "Committed Station revision promoted to the Station Library", {
            stationId: result.station.stationId,
            stationRevisionId: result.promotion.stationRevisionId,
            manifestSha256: result.promotion.manifestSha256,
            runtimeFingerprintHash: result.promotion.runtimeFingerprintHash,
            controlReadiness: result.promotion.controlReadiness,
            providerResolved: result.promotion.providerResolved,
            userDriverCodeExecuted: false,
          });
          return this.success(request, {
            station: this.stationSummary(result.station),
            promotion: result.promotion,
          }) as DesktopResponse<M>;
        }
        case "station.driver.probe": {
          const payload = request.payload as DesktopRequest<"station.driver.probe">["payload"];
          if (
            !payload || typeof payload !== "object" || Array.isArray(payload) ||
            Object.keys(payload).some((key) => !["stationId", "stationRevisionId"].includes(key)) ||
            !/^qdst_[a-f0-9]{64}$/.test(payload.stationId) || !/^[a-f0-9]{64}$/.test(payload.stationRevisionId) ||
            payload.stationId !== `qdst_${payload.stationRevisionId}`
          ) throw new Error("Station driver probe request is invalid or contains unknown fields.");
          const result = await this.requireStationDriverProbeService().probe(
            payload,
          );
          this.appendAudit("station", result.probe.status === "observed"
            ? "Station driver sandbox run exited cleanly; import completion remains unauthenticated"
            : "Station driver probe failed closed", {
            probeId: result.probe.probeId,
            stationId: result.probe.stationId,
            stationRevisionId: result.probe.stationRevisionId,
            manifestSha256: result.probe.manifestSha256,
            runtimeFingerprintHash: result.probe.runtimeFingerprintHash,
            status: result.probe.status,
            trustedImportCompletion: result.probe.trustedImportCompletion,
            failureCode: result.probe.failureCode,
            driverRevisionIds: result.probe.drivers.map((driver) => driver.driverRevisionId),
            driverSourceSha256: result.probe.drivers
              .filter((driver) => driver.artifactKind !== "installed-package")
              .map((driver) => driver.sourceSha256),
            packageDriverAuthoritySha256: result.probe.drivers
              .filter((driver) => driver.artifactKind === "installed-package")
              .map((driver) => driver.authoritySha256),
            userDriverCodeExecuted: result.probe.userDriverCodeExecuted,
            connectivityChecked: false,
          });
          return this.success(request, {
            station: this.stationSummary(result.station),
            probe: result.probe,
          }) as DesktopResponse<M>;
        }
        case "station.connectivity.review": {
          const payload = request.payload as DesktopRequest<"station.connectivity.review">["payload"];
          const review = this.requireStationConnectivityService().review(payload);
          return this.success(request, { review }) as DesktopResponse<M>;
        }
        case "station.connectivity.confirm": {
          const payload = request.payload as DesktopRequest<"station.connectivity.confirm">["payload"];
          const evidence = await this.requireStationConnectivityService().confirm(payload);
          const visaEvidence = evidence.schemaVersion === "qdevbot.station-connectivity-evidence/1";
          this.appendAudit("station", "Confirmed exact-revision read-only Station connectivity query completed", {
            operationId: evidence.operationId,
            stationId: evidence.authority.stationId,
            stationRevisionId: evidence.authority.stationRevisionId,
            manifestSha256: evidence.authority.manifestSha256,
            driverRevisionId: evidence.authority.driverRevisionId,
            driverArtifactKind: evidence.authority.artifactKind,
            driverArtifactSha256: evidence.authority.artifactKind === "source"
              ? evidence.authority.sourceSha256 : evidence.authority.authoritySha256,
            operation: visaEvidence ? evidence.query : `${evidence.parameter.instrument}.${evidence.parameter.path}`,
            responseLength: visaEvidence ? evidence.identity.length : evidence.value.length,
            driverCodeExecuted: evidence.driverCodeExecuted,
            settingCommandRequested: false,
            resetCommandRequested: false,
            networkScanRequested: false,
          });
          return this.success(request, { evidence }) as DesktopResponse<M>;
        }
        case "station.assistant.driver.review.confirm": {
          const payload = request.payload as DesktopRequest<"station.assistant.driver.review.confirm">["payload"];
          const draft = this.stationDriverAssistantService.confirmDriverReview(payload);
          const reviewedAttachment = draft.driverAttachments.find((attachment) => (
            attachment.driverRevisionId === payload.driverRevisionId &&
            (payload.attachmentId === undefined || attachment.attachmentId === payload.attachmentId)
          ));
          this.appendAudit("station", "Station driver source review confirmed", {
            draftId: draft.draftId,
            draftRevision: draft.revision,
            attachmentId: reviewedAttachment?.attachmentId,
            driverRevisionId: reviewedAttachment?.driverReview?.driverRevisionId,
            sourceSha256: reviewedAttachment?.driverReview?.sourceSha256,
            reviewId: reviewedAttachment?.driverReview?.reviewId,
          });
          return this.success(request, { draft }) as DesktopResponse<M>;
        }
        case "station.resource.discover": {
          const payload = request.payload as DesktopRequest<"station.resource.discover">["payload"];
          return this.success(request, {
            discovery: this.stationResourceService.discover(payload.explicitTcp),
          }) as DesktopResponse<M>;
        }
        case "station.resource.identityQuery": {
          const payload = request.payload as DesktopRequest<"station.resource.identityQuery">["payload"];
          const result = this.stationResourceService.identityQuery(payload);
          this.appendAudit("station", "Confirmed Station identity query completed", {
            operationId: result.operationId,
            resourceId: result.resource.resourceId,
            resourceKind: result.resource.kind,
            query: result.query,
            responseLength: result.identity.length,
          });
          return this.success(request, result) as DesktopResponse<M>;
        }
        case "station.draft.validate": {
          const payload = request.payload as DesktopRequest<"station.draft.validate">["payload"];
          return this.success(request, { validation: await this.stationDraftService.validate(payload) }) as DesktopResponse<M>;
        }
        case "station.create": {
          const payload = request.payload as DesktopRequest<"station.create">["payload"];
          const validation = await this.stationDraftService.validate(payload);
          if (!validation.importable || !validation.validatedHash || validation.validatedHash !== payload.validatedHash) {
            throw new Error("Station draft is invalid or changed after validation; validate the current preview again.");
          }
          const controlDescriptor = this.stationDraftService.parseValidatedControlDescriptor({
            ...payload,
            instrumentNames: validation.instruments.map((instrument) => instrument.name),
          });
          const station = this.requireStationRegistry().persistValidatedProfile({
            name: validation.stationName,
            stationYaml: payload.stationYaml,
            stationType: "local",
            origin: "legacy-create",
            controlReadiness: validation.controlReadiness,
            controlDescriptor,
          });
          return this.success(request, { station: this.stationSummary(station) }) as DesktopResponse<M>;
        }
        case "station.detail.get": {
          const payload = request.payload as DesktopRequest<"station.detail.get">["payload"];
          if (
            Object.keys(payload).some((key) => key !== "stationId") ||
            typeof payload.stationId !== "string"
          ) throw new Error("Station detail request is invalid or contains unknown fields.");
          const station = this.stationSummary(this.requireStationRegistry().get(payload.stationId));
          return this.success(request, {
            station,
            health: {
              registry: {
                authority: "registry-summary" as const,
                status: station.health,
                safetyLock: station.safetyLock,
                checkedAt: null,
                liveVerified: false as const,
              },
              live: {
                authority: "project-runtime-health" as const,
                status: "project-context-required" as const,
                projectIdRequired: true as const,
                health: null,
                reason: "A fresh Station health check requires Project-scoped runtime or simulator state and Project audit context. Open a Project and call station.health.",
              },
            },
          }) as DesktopResponse<M>;
        }
        case "station.health": {
          const payload = request.payload as { projectId: string; stationId: string; allowIdentityQueries: boolean };
          this.requireProject(payload.projectId);
          const station = this.requireStationRegistry().get(payload.stationId);
          const activeControl = this.lifecycle?.getControlSession();
          const activeExperiment = activeControl
            ? this.requireProject().getProject().experiments.find((candidate) => candidate.experimentId === activeControl.experimentId)
            : undefined;
          const health = activeControl && activeExperiment?.stationId === station.stationId
            ? await this.lifecycle!.checkActiveControlStation(activeControl.experimentId, payload.allowIdentityQueries)
            : await this.checkStation(station, payload.allowIdentityQueries);
          const frozenExperiment = this.requireProject().getProject().experiments.find(
            (candidate) => candidate.stationId === station.stationId && candidate.stationSnapshotId,
          );
          // Built-in safety verification writes the declared safe values and
          // therefore must never run as part of an ordinary health refresh.
          // External providers expose a read-only checkHealth operation whose
          // verified provider identity remains useful in this response.
          let providerVerification: Awaited<ReturnType<DesktopRuntimeDriver["verifySafetyState"]>> | undefined;
          if (frozenExperiment?.stationSnapshotId) {
            const frozenProvider = this.frozenSafetyProviderTuple(frozenExperiment.experimentId);
            if (
              frozenProvider.providerId !== SIMULATED_STATION_PROVIDER_ID &&
              frozenProvider.providerId !== DECLARATIVE_STATION_SAFETY_PROVIDER_ID
            ) {
              providerVerification = await this.runtimeDriver?.verifySafetyState(frozenExperiment.stationSnapshotId);
            }
          }
          const status = health.endpointStatus !== "reachable" || health.failures.length > 0
            ? "failed" as const
            : health.instruments.some((instrument) => instrument.status === "degraded")
              ? "degraded" as const
              : "healthy" as const;
          const updated = this.requireStationRegistry().updateHealth(station.stationId, status, health.safetyLock);
          this.emit("station.health", health, request.requestId);
          this.appendAudit("station", "Station health checked", {
            stationId: station.stationId,
            endpointStatus: health.endpointStatus,
            failures: health.failures,
            safetyLock: health.safetyLock,
          });
          return this.success(request, {
            station: this.stationSummary(updated),
            health,
            ...(providerVerification?.provider
              ? { safetyProvider: providerVerification.provider }
              : {}),
          }) as DesktopResponse<M>;
        }
        case "project.files.list": {
          const payload = request.payload as { projectId: string; relativePath?: string };
          this.requireProject(payload.projectId);
          return this.success(request, { entries: this.requireProjectData().listFiles(payload.relativePath) }) as DesktopResponse<M>;
        }
        case "project.files.read": {
          const payload = request.payload as DesktopRequest<"project.files.read">["payload"];
          this.requireProject(payload.projectId);
          return this.success(request, { file: this.requireProjectData().readTextFile(payload.relativePath) }) as DesktopResponse<M>;
        }
        case "notebook.flush": {
          const payload = request.payload as { projectId: string; experimentId: string };
          this.requireProject(payload.projectId);
          if (!this.lifecycle) throw new Error("Desktop lifecycle is not initialized.");
          return this.success(request, await this.lifecycle.flushNotebook(payload.experimentId)) as DesktopResponse<M>;
        }
        case "notebook.summary": {
          const payload = request.payload as { projectId: string; experimentId: string };
          this.requireProject(payload.projectId);
          return this.success(request, { notebook: this.requireProjectData().notebookSummary(payload.experimentId) }) as DesktopResponse<M>;
        }
        case "dashboard.layout.get": {
          const payload = request.payload as { projectId: string; experimentId: string };
          this.requireProject(payload.projectId);
          return this.success(request, { layout: this.requireProjectData().getDashboardLayout(payload.experimentId) }) as DesktopResponse<M>;
        }
        case "dashboard.layout.save": {
          const payload = request.payload as Extract<DesktopRequest<"dashboard.layout.save">["payload"], object>;
          this.requireProject(payload.projectId);
          const layout = this.requireProjectData().saveDashboardLayout(payload.experimentId, payload.layout);
          this.appendAudit("data", "Dashboard layout saved", {
            layoutName: layout.name,
            cardCount: layout.cards.length,
            templateName: layout.templateName,
          }, payload.experimentId);
          return this.success(request, { layout }) as DesktopResponse<M>;
        }
        case "dashboard.readbacks.set": {
          const payload = request.payload as DesktopRequest<"dashboard.readbacks.set">["payload"];
          this.requireProject(payload.projectId);
          if (!this.lifecycle) throw new Error("Desktop lifecycle is not initialized.");
          const result = this.lifecycle.configureDashboardReadbacks(payload.experimentId, payload.readbacks);
          return this.success(request, result) as DesktopResponse<M>;
        }
        case "dashboard.template.list": {
          const payload = request.payload as DesktopRequest<"dashboard.template.list">["payload"];
          this.requireProject(payload.projectId);
          return this.success(request, {
            templates: this.requireProjectData().listDashboardTemplates(),
          }) as DesktopResponse<M>;
        }
        case "dashboard.template.save": {
          const payload = request.payload as DesktopRequest<"dashboard.template.save">["payload"];
          this.requireProject(payload.projectId);
          const result = this.requireProjectData().saveDashboardTemplate(
            payload.name,
            payload.cards,
            payload.confirmOverwrite ?? false,
          );
          if (result.template) {
            this.appendAudit("data", "Reusable Dashboard template saved", {
              templateId: result.template.templateId,
              templateName: result.template.name,
              cardCount: result.template.cards.length,
              overwritten: payload.confirmOverwrite === true,
            });
          }
          return this.success(request, result) as DesktopResponse<M>;
        }
        case "dashboard.template.apply": {
          const payload = request.payload as DesktopRequest<"dashboard.template.apply">["payload"];
          this.requireProject(payload.projectId);
          const layout = this.requireProjectData().applyDashboardTemplate(payload.experimentId, payload.templateId);
          this.appendAudit("data", "Dashboard template applied", {
            templateId: payload.templateId,
            templateName: layout.templateName,
            cardCount: layout.cards.length,
          }, payload.experimentId);
          return this.success(request, { layout }) as DesktopResponse<M>;
        }
        case "config.get":
          return this.success(request, {
            ...this.configService.get(),
            environment: this.runtimeEnvironmentService.getSelected(),
          }) as DesktopResponse<M>;
        case "config.saveProvider":
          return this.success(request, this.configService.saveProvider(
            request.payload as DesktopRequest<"config.saveProvider">["payload"],
          )) as DesktopResponse<M>;
        case "config.verifyProvider":
          return this.success(request, await this.configService.verifyProvider(
            (request.payload as DesktopRequest<"config.verifyProvider">["payload"]).provider,
          )) as DesktopResponse<M>;
        case "config.removeProvider": {
          const payload = request.payload as DesktopRequest<"config.removeProvider">["payload"];
          return this.success(request, this.configService.removeProvider(
            payload.provider,
            payload.confirm,
          )) as DesktopResponse<M>;
        }
        case "instrmcp.config.get": {
          const binding = this.requireAgentBinding(request.sessionId);
          return this.success(request, {
            config: this.instrMcpConfigurationForBinding(binding),
          }) as DesktopResponse<M>;
        }
        case "instrmcp.tool.setEnabled": {
          const payload = request.payload as DesktopRequest<"instrmcp.tool.setEnabled">["payload"];
          const binding = this.requireAgentBinding(request.sessionId);
          const toolName = validateInstrMcpToolName(payload.toolName);
          const current = binding.agent.getInstrMcpConfiguration();
          const tool = current.tools.find((candidate) => candidate.name === toolName);
          if (!tool) throw new Error(`Unknown InstrMCP tool: ${toolName}.`);
          if (tool.policyLocked && payload.enabled) {
            throw new Error(`Tool is disabled by Desktop safety policy and cannot be enabled: ${toolName}.`);
          }
          const config = this.instrMcpConfigurationForBinding(
            binding,
            binding.agent.setInstrMcpToolEnabled(toolName, payload.enabled),
          );
          this.appendAudit(
            "tool",
            "InstrMCP tool visibility changed",
            { toolName, enabled: payload.enabled },
            binding.experimentId,
            binding.sessionId,
          );
          return this.success(request, { config }) as DesktopResponse<M>;
        }
        case "instrmcp.paramFilter.save": {
          const payload = request.payload as DesktopRequest<"instrmcp.paramFilter.save">["payload"];
          const binding = this.requireAgentBinding(request.sessionId);
          const paramFilter = validateInstrMcpParamFilter(payload.paramFilter);
          const config = this.instrMcpConfigurationForBinding(
            binding,
            binding.agent.setInstrMcpParamFilter(paramFilter),
          );
          this.appendAudit("tool", "InstrMCP parameter visibility changed", {
            enabled: paramFilter.enabled,
            driverCount: Object.keys(paramFilter.drivers).length,
            hiddenPatternCount: Object.values(paramFilter.drivers)
              .reduce((count, driver) => count + driver.hidden.length, 0),
          }, binding.experimentId, binding.sessionId);
          return this.success(request, { config }) as DesktopResponse<M>;
        }
        case "model.list":
          return this.success(request, {
            models: this.configService.listModels((request.payload as { provider?: string }).provider),
          }) as DesktopResponse<M>;
        case "audit.list": {
          const payload = request.payload as DesktopRequest<"audit.list">["payload"];
          const project = this.requireProject(payload.projectId);
          if (!project.getProject().experiments.some((experiment) => experiment.experimentId === payload.experimentId)) {
            throw new Error(`Unknown Desktop Experiment: ${payload.experimentId}`);
          }
          return this.success(
            request,
            new DesktopAuditStore(project.projectPath, payload.experimentId).page(payload),
          ) as DesktopResponse<M>;
        }
        case "rawLog.list": {
          const payload = request.payload as DesktopRequest<"rawLog.list">["payload"];
          const project = this.requireProject(payload.projectId);
          this.requireExperiment(project, payload.experimentId);
          return this.success(request, {
            logs: new DesktopRawLogStore(project.projectPath, payload.experimentId).list(),
          }) as DesktopResponse<M>;
        }
        case "rawLog.read": {
          const payload = request.payload as DesktopRequest<"rawLog.read">["payload"];
          const project = this.requireProject(payload.projectId);
          this.requireExperiment(project, payload.experimentId);
          return this.success(request, new DesktopRawLogStore(project.projectPath, payload.experimentId).page({
            source: payload.source,
            ...(payload.after ? { after: payload.after } : {}),
            ...(payload.limit !== undefined ? { limit: payload.limit } : {}),
          })) as DesktopResponse<M>;
        }
        case "data.external.discover": {
          const payload = request.payload as DesktopRequest<"data.external.discover">["payload"];
          this.requireProject(payload.projectId);
          const result = this.requireDataProvenance().discoverExternal(payload);
          this.appendAudit("data", "External data source discovered", {
            provenanceId: result.provenance.provenanceId,
            sourcePath: result.provenance.sourcePath,
            sourceType: result.sourceType,
          }, payload.experimentId, payload.sessionId);
          return this.success(request, result) as DesktopResponse<M>;
        }
        case "data.external.read": {
          const payload = request.payload as DesktopRequest<"data.external.read">["payload"];
          this.requireProject(payload.projectId);
          const result = this.requireDataProvenance().readExternalText(payload);
          this.appendAudit("data", "External data read in place", {
            provenanceId: result.provenance.provenanceId,
            sourcePath: result.provenance.sourcePath,
            sourceSize: result.provenance.sourceSize,
          }, payload.experimentId, payload.sessionId);
          return this.success(request, result) as DesktopResponse<M>;
        }
        case "data.external.copy": {
          const payload = request.payload as DesktopRequest<"data.external.copy">["payload"];
          this.requireProject(payload.projectId);
          const result = this.requireDataProvenance().copyExternal(payload);
          this.appendAudit("data", "External data copied into the Project", {
            provenanceId: result.provenance.provenanceId,
            sourcePath: result.provenance.sourcePath,
            destinationPath: result.provenance.destinationPath,
            sha256: result.provenance.sha256,
          }, payload.experimentId, payload.sessionId);
          return this.success(request, result) as DesktopResponse<M>;
        }
        case "data.output.record": {
          const payload = request.payload as DesktopRequest<"data.output.record">["payload"];
          this.requireProject(payload.projectId);
          const provenance = this.requireDataProvenance().recordProjectOutput(payload);
          this.appendAudit("data", "Project-owned measurement output recorded", {
            provenanceId: provenance.provenanceId,
            sourceKind: provenance.sourceKind,
            relativePath: provenance.sourcePath,
            sha256: provenance.sha256,
          }, payload.experimentId, payload.sessionId);
          return this.success(request, { provenance }) as DesktopResponse<M>;
        }
        case "data.provenance.list": {
          const payload = request.payload as DesktopRequest<"data.provenance.list">["payload"];
          this.requireProject(payload.projectId);
          return this.success(request, {
            entries: this.requireDataProvenance().list(payload.experimentId),
          }) as DesktopResponse<M>;
        }
        case "diagnostics.summary": {
          const payload = request.payload as DesktopRequest<"diagnostics.summary">["payload"];
          this.requireProject(payload.projectId);
          return this.success(request, {
            diagnostics: this.createDiagnosticsService().summary(),
          }) as DesktopResponse<M>;
        }
        case "diagnostics.export": {
          const payload = request.payload as DesktopRequest<"diagnostics.export">["payload"];
          this.requireProject(payload.projectId);
          const result = this.createDiagnosticsService().export(payload);
          this.appendAudit("data", "Local diagnostic bundle exported", {
            destinationPath: result.path,
            sha256: result.sha256,
            size: result.size,
            uploaded: result.uploaded,
          });
          return this.success(request, result) as DesktopResponse<M>;
        }
        default:
          return this.failure(request, "NOT_IMPLEMENTED", `Desktop method is not implemented yet: ${request.method}`, true);
      }
    } catch (error) {
      const payload = {
        message: error instanceof Error ? error.message : String(error),
        recoverable: true,
      };
      if (failureContext) {
        this.emitWithContext("agent.error", payload, failureContext, request.requestId);
      }
      const failure = this.failure(
        request,
        "DESKTOP_OPERATION_FAILED",
        error instanceof Error ? error.message : String(error),
        true,
        error && typeof error === "object" && "details" in error
          ? (error as { details?: unknown }).details
          : undefined,
      );
      if (failure.sessionId === null && failureContext?.sessionId) {
        failure.sessionId = failureContext.sessionId;
      }
      return failure;
    }
  }

  private async initialize(request: DesktopRequest<"initialize">): Promise<DesktopResponse<"initialize">> {
    const payload = request.payload;
    if (payload.mcpEndpoint) {
      throw new Error("Desktop initialization cannot enable instrument access before a Station health gate.");
    }
    const current = this.project;
    if (current?.projectPath === payload.projectPath && this.lifecycle?.getStatus().controlExperimentId) {
      throw new Error("This Project already has an active control Experiment; reattach with desktop.state.get instead of initialize.");
    }
    if (current?.projectPath !== payload.projectPath) {
      await this.closeCurrentProject(false);
      this.setProject(DesktopProjectStore.open(payload.projectPath));
    }
    await this.requireLifecycle().openProject();
    this.recentProjects.record(this.requireProject().getProject());
    this.experimentId = payload.experimentId ?? null;
    this.sessionId = payload.sessionId ?? null;
    try {
      const binding = await this.replaceProjectAgent({
        cwd: payload.projectPath,
        model: payload.modelOverride,
        thinkingLevel: payload.thinkingLevel,
        profile: payload.profile ?? "measurement",
        instrumentAccess: "disabled",
      }, payload.experimentId ?? null);
      this.emitHarnessState(binding, request.requestId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const expectedConfigurationFailure = /^Exact model .* is not configured and available; fallback is disabled/.test(message)
        || /^Exact model provider .* has no configured credential; cross-provider credential fallback is disabled/.test(message);
      if (!expectedConfigurationFailure) throw error;
      this.emit("agent.error", { message, recoverable: true }, request.requestId);
      this.emit("notification", {
        severity: "warning",
        title: "Agent unavailable",
        body: "The local Project remains available. Configure an exact model in Settings before starting Agent work.",
      }, request.requestId);
    }
    return this.success(request, {
      capabilities: [...DESKTOP_ADAPTER_CAPABILITIES],
      project: this.requireProject().getProject(),
      runtime: this.runtimeStatus(),
      safety: this.requireLifecycle().getSafetyState(),
    });
  }

  private async resume(request: DesktopRequest<"session.resume">): Promise<DesktopResponse<"session.resume">> {
    const payload = request.payload;
    if (this.project?.projectPath !== payload.projectPath) {
      await this.closeCurrentProject(false);
      this.setProject(DesktopProjectStore.open(payload.projectPath));
    }
    const project = this.requireProject();
    const lifecycle = this.requireLifecycle();
    await lifecycle.openProject();
    const experiment = project.getProject().experiments.find(
      (item) => item.experimentId === payload.experimentId,
    );
    let sourceSession = experiment?.sessions.find((item) => item.sessionId === payload.sourceSessionId);
    if (!sourceSession) {
      throw new Error("The exact source Desktop Session is not linked to this Experiment.");
    }
    const sourceSessionRef = sourceSession.qdevbotSessionRef;
    if (sourceSessionRef !== payload.sessionRef) {
      throw new Error("The source Desktop Session does not match the persistent Agent Session reference.");
    }
    const tutorial = this.tutorialJourney?.statusOrNull();
    const tutorialActive = Boolean(
      tutorial && tutorial.phase !== "completed" && tutorial.phase !== "failed",
    );
    if (
      tutorialActive &&
      tutorial?.experimentId === payload.experimentId &&
      tutorial.sessionId !== sourceSession.sessionId
    ) {
      throw new Error("Only the current Tutorial Session can be resumed as a new run segment.");
    }
    if (this.agentsBySession.has(sourceSession.sessionId)) {
      throw new Error("This Session is already active; reattach with desktop.state.get instead of resuming it again.");
    }
    if (sourceSession.status === "starting" || sourceSession.status === "running") {
      const previousStatus = sourceSession.status;
      sourceSession = project.updateSession(sourceSession.sessionId, {
        status: "interrupted",
        endedAt: new Date().toISOString(),
      });
      this.appendAudit("recovery", "Stale persisted Session reconciled before resume", {
        sourceSessionId: sourceSession.sessionId,
        previousStatus,
        reason: "No live Session binding exists in the authoritative Desktop supervisor.",
      }, payload.experimentId, sourceSession.sessionId);
    } else if (!sourceSession.endedAt) {
      sourceSession = project.updateSession(sourceSession.sessionId, { endedAt: new Date().toISOString() });
    }
    // TODO(ledger:S01): Windows side kept pending PM ruling. Desktop side: when the history file is missing, fail if the audit holds prior Agent activity, otherwise repair a header-only zero-turn history file (repairMissingZeroTurnSessionFile) and audit "Missing zero-turn Agent history repaired before resume".
    if (!sourceSessionRef) throw new Error("The source Session lost its persistent Agent history reference.");
    const sourceHistory = readPersistentSessionHistory(sourceSessionRef, project.projectPath, {
      allowUnmaterialized: true,
      fallbackAgentSessionId: sourceSession.sessionId,
    });
    const archiveStore = new DesktopSessionArchiveStore(project.projectPath);
    if (!archiveStore.read(sourceSession.sessionId)) {
      const sourceView = sessionViewItems(sourceHistory.entries);
      archiveStore.write({
        projectId: project.getProject().projectId,
        experimentId: payload.experimentId,
        sessionId: sourceSession.sessionId,
        agentSessionId: sourceHistory.agentSessionId,
        historyLeafId: sourceHistory.entries.at(-1)?.id ?? sourceHistory.agentSessionId,
        items: sourceView.items,
        truncated: sourceView.truncated,
        harness: historicalHarnessState(
          sourceSession,
          sourceHistory.entries,
          sourceHistory.agentSessionId,
          this.agentStateDirectory,
        ),
      });
    }
    const profile = payload.profile ?? sourceSession.profile ?? "measurement";
    const currentConfig = this.configService.get();
    const currentProvider = currentConfig.defaultModel.split("/", 1)[0] ?? "";
    const currentModelIsUsable = currentConfig.configuredProviders.some(
      (provider) => provider.provider === currentProvider && provider.hasCredential,
    );
    const resumeModel = currentModelIsUsable ? currentConfig.defaultModel : sourceSession.model;
    const result = await lifecycle.startExperiment({
      experimentId: payload.experimentId,
      kernelMode: sourceSession.kernelMode,
      model: resumeModel,
      thinkingLevel: currentConfig.thinkingLevel,
      profile,
      confirmConcurrentAnalysis: payload.confirmConcurrentAnalysis,
      confirmIdentityQueries: payload.confirmIdentityQueries === true,
      deferAgentAttachment: true,
    });
    this.experimentId = payload.experimentId;
    this.sessionId = result.session.sessionId;
    if (sourceSession.kernelMode === "control") this.mcpEndpoint = result.mcpEndpoint ?? null;
    let binding: DesktopAgentBinding | null = null;
    try {
      binding = await this.createSessionAgent({
        cwd: payload.projectPath,
        model: resumeModel,
        thinkingLevel: currentConfig.thinkingLevel,
        resumeSession: sourceSessionRef,
        profile,
        instrMcpConfig: result.mcpEndpoint ? { url: result.mcpEndpoint.url } : undefined,
        instrMcpAdapter: sourceSession.kernelMode === "control"
          ? this.requireAgentInstrMcpAdapter()
          : undefined,
        instrumentAccess: sourceSession.kernelMode === "control" ? "required" : "disabled",
      }, payload.experimentId, result.session.sessionId, sourceSession.kernelMode);
      await binding.agent.continueAfterResume(result.stationHealth);
      result.session = project.updateSession(result.session.sessionId, {
        qdevbotSessionRef: binding.agent.sessionRef ?? sourceSessionRef,
      });
      const committed = lifecycle.commitExperimentStart(result.session.sessionId);
      result.session = committed.session;
      result.runtime = committed.runtime;
      if (tutorialActive && tutorial?.experimentId === payload.experimentId) {
        const next = this.tutorialJourney!.resumeSession({
          projectId: project.getProject().projectId,
          experimentId: payload.experimentId,
          sourceSessionId: sourceSession.sessionId,
          resumedSessionId: result.session.sessionId,
        });
        this.emitWithContext(
          "tutorial.updated",
          { journey: next },
          { experimentId: next.experimentId, sessionId: next.sessionId ?? null },
        );
      }
    } catch (error) {
      if (binding) await this.disposeBinding(binding).catch(() => {});
      if (sourceSession.kernelMode === "control") {
        await lifecycle.stopExperiment(payload.experimentId, "user").catch(() => {});
        this.mcpEndpoint = null;
      } else {
        await lifecycle.stopAnalysisSession(result.session.sessionId, "user").catch(() => {});
      }
      throw error;
    }
    this.appendAudit("recovery", "Persistent Agent Session resumed as a new run segment", {
      sourceSessionId: sourceSession.sessionId,
      resumedSessionId: result.session.sessionId,
      kernelMode: sourceSession.kernelMode,
      sourceModel: sourceSession.model,
      resumedModel: resumeModel,
      modelUpdatedToCurrentConfig: resumeModel !== sourceSession.model,
      stationHealth: result.stationHealth,
      callerHealthIgnored: "stationHealth" in (payload as object),
      callerReceiptIgnored: Object.prototype.hasOwnProperty.call(payload, "identityQueryConsentReceipt"),
    }, payload.experimentId, result.session.sessionId);
    this.emitHarnessState(binding, request.requestId);
    return this.success(request, {
      session: result.session,
      runtime: this.runtimeStatus(),
    }, result.session.sessionId);
  }

  private async replaceProjectAgent(
    options: CreateDesktopAgentBridgeOptions,
    experimentId: string | null,
  ): Promise<DesktopAgentBinding> {
    if (this.projectAgent) await this.disposeBinding(this.projectAgent);
    const binding = await this.createAgentBinding(options, experimentId, null, "project");
    this.projectAgent = binding;
    return binding;
  }

  private async createSessionAgent(
    options: CreateDesktopAgentBridgeOptions,
    experimentId: string,
    sessionId: string,
    mode: DesktopKernelMode,
  ): Promise<DesktopAgentBinding> {
    const previous = this.agentsBySession.get(sessionId);
    if (previous) await this.disposeBinding(previous);
    const binding = await this.createAgentBinding(options, experimentId, sessionId, mode);
    this.agentsBySession.set(sessionId, binding);
    return binding;
  }

  private async createAgentBinding(
    options: CreateDesktopAgentBridgeOptions,
    experimentId: string | null,
    sessionId: string | null,
    mode: DesktopKernelMode | "project",
  ): Promise<DesktopAgentBinding> {
    const agent = await this.createAgentBridge(options);
    const binding: DesktopAgentBinding = {
      agent,
      experimentId,
      sessionId,
      mode,
      unsubscribe: () => {},
    };
    binding.unsubscribe = agent.subscribe((event) => {
      try {
        if (AGENT_RAW_LOG_EVENTS.has(event.eventType)) {
          this.appendRawLog("agent", event.eventType, event.payload, binding.experimentId, binding.sessionId);
        }
        if (
          (event.eventType === "agent.tool.started" || event.eventType === "agent.tool.completed")
          && (event.payload as { name?: unknown }).name === "instrmcp"
        ) {
          this.appendRawLog("instrmcp", event.eventType, event.payload, binding.experimentId, binding.sessionId);
        }
      } catch (error) {
        this.emitForBinding(binding, "agent.error", {
          message: `Raw log record failed: ${error instanceof Error ? error.message : String(error)}`,
          recoverable: true,
        });
      }
      if (binding.sessionId && event.eventType === "approval.pending") {
        const payload = event.payload as DesktopEventPayloads["approval.pending"];
        this.approvalsBySession.set(binding.sessionId, { pending: true, ...payload });
      } else if (binding.sessionId && event.eventType === "approval.resolved") {
        const payload = event.payload as DesktopEventPayloads["approval.resolved"];
        this.approvalsBySession.set(binding.sessionId, {
          pending: false,
          sessionScopedAlwaysAllow: payload.decision === "always-allowed-session",
        });
      }
      if (event.eventType === "harness.state") {
        this.emitForBinding(binding, "harness.state", this.harnessStateForBinding(binding));
      } else {
        this.emitForBinding(binding, event.eventType, event.payload);
      }
      if (binding.mode === "control" && binding.experimentId && binding.sessionId) {
        const projectId = this.project?.getProject().projectId ?? "";
        if (event.eventType === "agent.turn.completed") {
          this.completedControlTurns.add(binding.sessionId);
          const journey = this.tutorialJourney?.statusOrNull();
          if (journey) this.maybeFlushTutorialNotebook(journey);
        }
        const harness = event.eventType === "harness.state"
          ? event.payload as DesktopHarnessState
          : event.eventType === "agent.tool.completed"
            && (event.payload as DesktopEventPayloads["agent.tool.completed"]).name === "todo_write"
            && !(event.payload as DesktopEventPayloads["agent.tool.completed"]).isError
            ? binding.agent.getHarnessState()
            : null;
        const planSteps = harness?.plan?.steps
          .filter((step) => step.text.trim().length > 0)
          .map((step) => ({ text: step.text.trim(), status: step.status })) ?? [];
        const tutorialChecklist = harness?.todos
          .filter((todo) => todo.content.trim().length > 0)
          .map((todo) => ({ text: todo.content.trim(), status: todo.status })) ?? [];
        const steps = planSteps.length > 0 ? planSteps : tutorialChecklist;
        if (steps.length > 0) {
          this.observeTutorialAuthority({
            type: "plan-observed",
            projectId,
            experimentId: binding.experimentId,
            sessionId: binding.sessionId,
            planSha256: createHash("sha256").update(canonicalJson({ steps })).digest("hex"),
          });
        }
      }
      try {
        if (event.eventType === "approval.pending") {
          const payload = event.payload as DesktopEventPayloads["approval.pending"];
          this.appendAudit("consent", "Instrument approval requested", {
            approvalId: payload.approvalId,
            summary: payload.summary,
            sessionScopedAlwaysAllow: payload.sessionScopedAlwaysAllow,
          }, binding.experimentId, binding.sessionId);
        } else if (event.eventType === "agent.tool.completed") {
          const payload = event.payload as DesktopEventPayloads["agent.tool.completed"];
          this.appendAudit("tool", "Agent tool completed", {
            toolCallId: payload.toolCallId,
            name: payload.name,
            isError: payload.isError,
          }, binding.experimentId, binding.sessionId);
        } else if (event.eventType === "approval.resolved") {
          const payload = event.payload as DesktopEventPayloads["approval.resolved"];
          this.appendAudit("consent", "Consent decision recorded", {
            approvalId: payload.approvalId,
            decision: payload.decision,
          }, binding.experimentId, binding.sessionId);
        } else if (event.eventType === "agent.turn.completed") {
          const payload = event.payload as DesktopEventPayloads["agent.turn.completed"];
          this.appendAudit("agent", "Agent turn completed", {
            usage: payload.usage,
            plan: binding.agent.getHarnessState().plan,
          }, binding.experimentId, binding.sessionId);
        } else if (event.eventType === "agent.error") {
          const payload = event.payload as DesktopEventPayloads["agent.error"];
          this.appendAudit("agent", "Agent operation failed", {
            recoverable: payload.recoverable,
            message: payload.message,
          }, binding.experimentId, binding.sessionId);
        }
      } catch (error) {
        this.emitForBinding(binding, "agent.error", {
          message: `Audit record failed: ${error instanceof Error ? error.message : String(error)}`,
          recoverable: true,
        });
      }
    });
    return binding;
  }

  private async disposeBinding(binding: DesktopAgentBinding): Promise<void> {
    binding.unsubscribe();
    if (binding.sessionId) {
      if (this.agentsBySession.get(binding.sessionId) === binding) {
        this.agentsBySession.delete(binding.sessionId);
      }
    } else if (this.projectAgent === binding) {
      this.projectAgent = null;
    }
    await binding.agent.dispose();
  }

  private async disposeAgentBinding(sessionId: string | null): Promise<void> {
    const binding = this.getAgentBinding(sessionId);
    if (binding) await this.disposeBinding(binding);
  }

  private async disposeAllAgents(): Promise<void> {
    const bindings = [
      ...(this.projectAgent ? [this.projectAgent] : []),
      ...this.agentsBySession.values(),
    ];
    await Promise.all(bindings.map((binding) => this.disposeBinding(binding)));
  }

  private getAgentBinding(sessionId: string | null): DesktopAgentBinding | null {
    return sessionId ? this.agentsBySession.get(sessionId) ?? null : this.projectAgent;
  }

  private requireAgentBinding(sessionId: string | null): DesktopAgentBinding {
    const binding = this.getAgentBinding(sessionId);
    if (!binding) {
      throw new Error(sessionId
        ? `Desktop Agent Session is not active: ${sessionId}.`
        : "Desktop Adapter is not initialized.");
    }
    return binding;
  }

  private getControlAgent(experimentId?: string): DesktopAgentBinding | null {
    const control = this.lifecycle?.getControlSession();
    if (!control || experimentId && control.experimentId !== experimentId) return null;
    return this.agentsBySession.get(control.sessionId) ?? null;
  }

  private instrMcpConfigurationForBinding(
    binding: DesktopAgentBinding,
    config = binding.agent.getInstrMcpConfiguration(),
  ): DesktopInstrMcpConfiguration {
    if (!binding.experimentId || !this.project) return config;
    const experiment = this.project.getProject().experiments.find(
      (candidate) => candidate.experimentId === binding.experimentId,
    );
    if (!experiment?.stationSnapshotId) return config;
    const snapshotRoot = resolve(
      this.project.projectPath,
      ".qdevbot",
      "station-snapshots",
      experiment.stationSnapshotId,
    );
    const manifestPath = join(snapshotRoot, "snapshot.json");
    const manifest = JSON.parse(
      readPinnedStationImportFile(manifestPath, 1024 * 1024, "Frozen Station manifest"),
    ) as { snapshotId?: unknown; profilePath?: unknown; profileHash?: unknown };
    const profilePath = join(snapshotRoot, "station.yaml");
    if (
      manifest.snapshotId !== experiment.stationSnapshotId
      || manifest.profilePath !== profilePath
      || typeof manifest.profileHash !== "string"
      || !/^[a-f0-9]{64}$/.test(manifest.profileHash)
    ) {
      throw new Error("Frozen Station manifest does not match this Experiment.");
    }
    const stationYaml = readPinnedStationImportFile(profilePath, 256 * 1024, "Frozen Station Profile");
    if (createHash("sha256").update(stationYaml).digest("hex") !== manifest.profileHash) {
      throw new Error("Frozen Station Profile no longer matches its immutable snapshot.");
    }
    return {
      ...config,
      instruments: mergeInstrumentInventory(stationInstrumentInventory(stationYaml), config.instruments),
    };
  }

  private preserveDeclaredStateAllowed(experimentId: string): boolean {
    const project = this.requireProject();
    const experiment = project.getProject().experiments.find(
      (candidate) => candidate.experimentId === experimentId,
    );
    if (!experiment?.stationSnapshotId) return false;
    const snapshotRoot = resolve(
      project.projectPath,
      ".qdevbot",
      "station-snapshots",
      experiment.stationSnapshotId,
    );
    const manifestPath = join(snapshotRoot, "snapshot.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      snapshotId?: unknown;
      controlDescriptorPath?: unknown;
      controlDescriptorHash?: unknown;
      safetyProvider?: { providerId?: unknown; providerRevision?: unknown };
      executionTrustStatus?: unknown;
    };
    if (
      manifest.snapshotId !== experiment.stationSnapshotId
      || typeof manifest.controlDescriptorPath !== "string"
      || typeof manifest.controlDescriptorHash !== "string"
    ) throw new Error("Frozen Station safety authority is invalid.");
    const descriptorPath = resolve(manifest.controlDescriptorPath);
    const descriptorRelation = relative(snapshotRoot, descriptorPath);
    if (
      descriptorRelation === "" || descriptorRelation === ".." ||
      descriptorRelation.startsWith(`..${sep}`) || isAbsolute(descriptorRelation)
    ) {
      throw new Error("Frozen Station safety descriptor escaped its snapshot authority.");
    }
    const descriptorBytes = readFileSync(descriptorPath);
    if (createHash("sha256").update(descriptorBytes).digest("hex") !== manifest.controlDescriptorHash) {
      throw new Error("Frozen Station safety descriptor no longer matches its authority hash.");
    }
    const descriptor = JSON.parse(descriptorBytes.toString("utf8")) as DesktopStationControlDescriptorV1;
    if (
      descriptor.schemaVersion !== "qdevbot.station-control/1"
      || descriptor.safetyProvider.providerId !== manifest.safetyProvider?.providerId
      || descriptor.safetyProvider.providerRevision !== manifest.safetyProvider?.providerRevision
      || typeof descriptor.safetyProvider.preserveStateSupported !== "boolean"
    ) throw new Error("Frozen Station safety provider authority is invalid.");
    if (
      descriptor.safetyProvider.providerId === SIMULATED_STATION_PROVIDER_ID
      && (
        descriptor.safetyProvider.providerRevision !== SIMULATED_STATION_PROVIDER_REVISION
        || manifest.executionTrustStatus !== "bundled-pinned"
        || canonicalJson(descriptor) !== canonicalJson(simulatedStationControlDescriptor())
      )
    ) {
      throw new Error("Frozen simulated Station authority does not match the exact bundled provider revision.");
    }
    return descriptor.safetyProvider.preserveStateSupported;
  }

  private frozenFinalReadbacks(experimentId: string): Array<{ instrument: string; parameter: string }> {
    this.preserveDeclaredStateAllowed(experimentId);
    const project = this.requireProject();
    const experiment = project.getProject().experiments.find(
      (candidate) => candidate.experimentId === experimentId,
    );
    if (!experiment?.stationSnapshotId) return [];
    const snapshotRoot = resolve(project.projectPath, ".qdevbot", "station-snapshots", experiment.stationSnapshotId);
    const manifest = JSON.parse(readFileSync(join(snapshotRoot, "snapshot.json"), "utf8")) as {
      controlDescriptorPath: string;
    };
    const descriptor = JSON.parse(readFileSync(manifest.controlDescriptorPath, "utf8")) as DesktopStationControlDescriptorV1;
    return structuredClone(descriptor.safetyProvider.finalReadbacks);
  }

  private frozenSafetyProviderTuple(experimentId: string): { providerId: string; providerRevision: string } {
    this.preserveDeclaredStateAllowed(experimentId);
    const project = this.requireProject();
    const experiment = project.getProject().experiments.find(
      (candidate) => candidate.experimentId === experimentId,
    );
    if (!experiment?.stationSnapshotId) throw new Error("The Experiment has no frozen Station snapshot.");
    const snapshotRoot = resolve(project.projectPath, ".qdevbot", "station-snapshots", experiment.stationSnapshotId);
    const manifest = JSON.parse(readFileSync(join(snapshotRoot, "snapshot.json"), "utf8")) as {
      controlDescriptorPath: string;
    };
    const descriptor = JSON.parse(readFileSync(manifest.controlDescriptorPath, "utf8")) as DesktopStationControlDescriptorV1;
    return {
      providerId: descriptor.safetyProvider.providerId,
      providerRevision: descriptor.safetyProvider.providerRevision,
    };
  }

  private requireProject(projectId?: string): DesktopProjectStore {
    if (!this.project) throw new Error("No Desktop Project is open.");
    if (projectId && this.project.getProject().projectId !== projectId) {
      throw new Error(`Desktop Project is not open: ${projectId}`);
    }
    return this.project;
  }

  private requireExperiment(project: DesktopProjectStore, experimentId: string): DesktopExperimentSummary {
    const experiment = project.getProject().experiments.find((candidate) => candidate.experimentId === experimentId);
    if (!experiment) throw new Error(`Unknown Desktop Experiment: ${experimentId}`);
    return experiment;
  }

  private requireProjectData(): DesktopProjectDataService {
    if (!this.projectData) throw new Error("No Desktop Project is open.");
    return this.projectData;
  }

  private requireDataProvenance(): DesktopDataProvenanceService {
    if (!this.dataProvenance) throw new Error("No Desktop Project is open.");
    return this.dataProvenance;
  }

  private createDiagnosticsService(): DesktopDiagnosticsService {
    return new DesktopDiagnosticsService(this.requireProject(), {
      adapterVersion: this.adapterVersion,
      codeOssRevision: this.codeOssRevision,
      runtime: this.runtimeEnvironmentService.getSelected(),
    });
  }

  private requireStationRegistry(): DesktopStationRegistry {
    if (!this.stationRegistry) {
      this.stationRegistry = new DesktopStationRegistry(join(qdevbotHome(), "stations"), {
        driverProbeReceiptVerifier: this.stationDriverProbeReceiptVerifier,
        driverProbeRuntimeVerifier: this.stationDriverProbeRuntimeVerifier,
        driverExecutionAuthorizationReceiptVerifier: this.stationDriverExecutionAuthorizationReceiptVerifier,
        driverExecutionAuthorizationRuntimeVerifier: this.stationDriverExecutionAuthorizationRuntimeVerifier,
      });
    }
    return this.stationRegistry;
  }

  private revalidateStationProbeRuntime(): void {
    const unreadableStationIds = this.requireStationRegistry().revalidateDriverProbeEvidence();
    if (unreadableStationIds.length > 0) {
      this.emit("notification", {
        severity: "warning",
        title: "Some Station records need repair",
        body: `${unreadableStationIds.length} Station record(s) could not be revalidated after the runtime changed.`,
      });
    }
  }

  private requireStationPromotionService(): DesktopStationPromotionService {
    if (!this.stationPromotionService) {
      this.stationPromotionService = new DesktopStationPromotionService({
        revisionService: this.stationProfileRevisionService,
        stationDraftService: this.stationDraftService,
        runtimeEnvironmentService: this.runtimeEnvironmentService,
        stationRegistry: this.requireStationRegistry(),
        providerResolver: (providerId, providerRevision) =>
          (
            providerId === DECLARATIVE_STATION_SAFETY_PROVIDER_ID
            && providerRevision === DECLARATIVE_STATION_SAFETY_PROVIDER_REVISION
          ) || this.hasReviewedStationSafetyProviderPackage(providerId, providerRevision),
      });
    }
    return this.stationPromotionService;
  }

  private hasReviewedStationSafetyProviderPackage(providerId: string, providerRevision: string): boolean {
    return isReviewedStationSafetyProviderPackageAvailable({
      configDirectory: this.configService.configDirectory,
      providerId,
      providerRevision,
      implementationSha256: providerRevision,
    });
  }

  private requireStationDriverProbeService(): DesktopStationDriverProbeService {
    if (!this.stationDriverProbeService) {
      if (!this.driverProbeSandbox) {
        this.driverProbeSandbox = createDesktopDriverProbeSandbox({
          storagePath: join(this.configService.configDirectory, "driver-probe-assets"),
        });
      }
      this.stationDriverProbeService = new DesktopStationDriverProbeService({
        revisionService: this.stationProfileRevisionService,
        runtimeEnvironmentService: this.runtimeEnvironmentService,
        stationRegistry: this.requireStationRegistry(),
        sandbox: this.driverProbeSandbox,
        receiptVerifier: this.stationDriverProbeReceiptVerifier,
        runtimeVerifier: this.stationDriverProbeRuntimeVerifier,
      });
    }
    return this.stationDriverProbeService;
  }

  private requireStationConnectivityService(): DesktopStationConnectivityService {
    if (!this.stationConnectivityService) {
      this.stationConnectivityService = new DesktopStationConnectivityService({
        revisionService: this.stationProfileRevisionService,
        stationRegistry: this.requireStationRegistry(),
        queryReviewedVisaIdentity: (input) => this.stationResourceService.queryReviewedVisaIdentity(input),
        queryReviewedDriverParameter: (input) => this.stationDriverConnectivityRunner.query(input),
        sourceCapabilityStore: this.stationDriverCapabilityService,
      });
    }
    return this.stationConnectivityService;
  }

  private setProject(project: DesktopProjectStore): void {
    this.auditedMeasurementStates.clear();
    this.completedControlTurns.clear();
    this.tutorialNotebookFlushes.clear();
    this.observabilitySnapshot = null;
    this.observabilityRevision = 0;
    this.project = project;
    this.projectData = new DesktopProjectDataService(project);
    this.dataProvenance = new DesktopDataProvenanceService(project);
    this.tutorialJourney = new DesktopTutorialJourneyService(project.projectPath);
    this.runtimeDriver = this.createRuntimeDriver(project);
    this.lifecycle = new DesktopLifecycleSupervisor(project, this.runtimeDriver, (rawEvent) => {
      const event = this.captureObservability(rawEvent);
      if (event.sessionId && event.eventType === "approval.pending") {
        const payload = event.payload as DesktopEventPayloads["approval.pending"];
        this.approvalsBySession.set(event.sessionId, { pending: true, ...payload });
      } else if (event.sessionId && event.eventType === "approval.resolved") {
        const payload = event.payload as DesktopEventPayloads["approval.resolved"];
        this.approvalsBySession.set(event.sessionId, {
          pending: false,
          sessionScopedAlwaysAllow: payload.decision === "always-allowed-session",
        });
      }
      if (event.eventType === "experiment.control.ready") {
        this.mcpEndpoint = (event.payload as DesktopEventPayloads["experiment.control.ready"]).instrMcpEndpoint;
      }
      if (event.eventType === "data.output.created") {
        const payload = event.payload as DesktopEventPayloads["data.output.created"];
        if (!event.experimentId || !event.sessionId) throw new Error("Automatic output provenance requires Experiment and Session ownership.");
        const provenance = this.requireDataProvenance().recordProjectOutput({
          experimentId: event.experimentId,
          sessionId: event.sessionId,
          sourceKind: payload.sourceKind,
          relativePath: payload.relativePath,
          outputId: payload.outputId,
          measurementId: payload.measurementId,
        });
        this.appendAudit("data", "Measurement output recorded automatically", {
          outputId: payload.outputId,
          measurementId: payload.measurementId,
          sourceKind: payload.sourceKind,
          relativePath: provenance.sourcePath,
          sha256: provenance.sha256,
          publishedSha256: payload.contentSha256,
        }, event.experimentId, event.sessionId);
        this.observeTutorialAuthority({
          type: "output-recorded",
          projectId: event.projectId ?? "",
          experimentId: event.experimentId,
          sessionId: event.sessionId,
          measurementId: payload.measurementId,
          outputId: payload.outputId,
          relativePath: provenance.sourcePath,
          contentSha256: provenance.sha256!,
          provenanceId: provenance.provenanceId,
        });
      }
      if (event.eventType === "notebook.evidence") {
        const payload = event.payload as DesktopEventPayloads["notebook.evidence"];
        this.observeTutorialAuthority({
          type: "notebook-recorded",
          projectId: event.projectId ?? "",
          experimentId: event.experimentId ?? "",
          sessionId: event.sessionId ?? "",
          relativePath: payload.relativePath,
          contentSha256: payload.contentSha256,
          executedCodeCells: payload.executedCodeCells,
          outputCount: payload.outputCount,
          errorOutputCount: payload.errorOutputCount,
          tutorialRunIds: payload.tutorialRunIds,
        });
      }
      if (event.eventType === "measurement.progress") {
        const payload = event.payload as DesktopEventPayloads["measurement.progress"];
        if (["running", "completed", "failed", "aborted"].includes(payload.status)) {
          this.observeTutorialAuthority({
            type: "measurement",
            projectId: event.projectId ?? "",
            experimentId: event.experimentId ?? "",
            sessionId: event.sessionId ?? "",
            measurementId: payload.measurementId,
            status: payload.status as "running" | "completed" | "failed" | "aborted",
          });
        }
      } else if (event.eventType === "approval.pending") {
        const payload = event.payload as DesktopEventPayloads["approval.pending"];
        if (payload.authority?.source === "jupyter-runtime") {
          this.observeTutorialAuthority({
            type: "approval-pending",
            projectId: event.projectId ?? "",
            experimentId: event.experimentId ?? "",
            sessionId: event.sessionId ?? "",
            approvalId: payload.approvalId,
            actionId: payload.authority.actionId,
            operation: payload.authority.operation,
            toolName: payload.authority.toolName,
            detailsSha256: payload.authority.detailsSha256,
          });
        }
      } else if (event.eventType === "approval.resolved") {
        const payload = event.payload as DesktopEventPayloads["approval.resolved"];
        if (payload.authority?.source === "jupyter-runtime") {
          this.observeTutorialAuthority({
            type: "approval-resolved",
            projectId: event.projectId ?? "",
            experimentId: event.experimentId ?? "",
            sessionId: event.sessionId ?? "",
            approvalId: payload.approvalId,
            actionId: payload.authority.actionId,
            decision: payload.decision,
          });
        }
      } else if (event.eventType === "runtime.failed") {
        this.observeTutorialAuthority({
          type: "runtime-failed",
          projectId: event.projectId ?? "",
          experimentId: event.experimentId ?? "",
          sessionId: event.sessionId ?? "",
        });
      } else if (event.eventType === "experiment.stopped") {
        this.observeTutorialAuthority({
          type: "experiment-stopped",
          projectId: event.projectId ?? "",
          experimentId: event.experimentId ?? "",
          sessionId: event.sessionId ?? "",
        });
      }
      try {
        this.appendLifecycleRawLog(event);
      } catch (error) {
        this.eventSink({
          schemaVersion: DESKTOP_SCHEMA_VERSION,
          eventId: randomUUID(),
          requestId: event.requestId,
          sessionId: event.sessionId,
          projectId: event.projectId,
          experimentId: event.experimentId,
          eventType: "runtime.failed",
          occurredAt: new Date().toISOString(),
          payload: {
            component: "raw-log-store",
            summary: error instanceof Error ? error.message : String(error),
            recoverable: true,
            affectedSessionId: event.sessionId ?? undefined,
          },
        });
      }
      this.eventSink(event);
      try {
        this.auditLifecycleEvent(event);
      } catch (error) {
        this.eventSink({
          schemaVersion: DESKTOP_SCHEMA_VERSION,
          eventId: randomUUID(),
          requestId: event.requestId,
          sessionId: event.sessionId,
          projectId: event.projectId,
          experimentId: event.experimentId,
          eventType: "runtime.failed",
          occurredAt: new Date().toISOString(),
          payload: {
            component: "audit-store",
            summary: error instanceof Error ? error.message : String(error),
            recoverable: true,
            affectedSessionId: event.sessionId ?? undefined,
          },
        });
      }
    });
  }

  private captureObservability(event: DesktopEvent): DesktopEvent {
    if (!event.experimentId || !event.sessionId) return event;
    if (event.eventType === "experiment.stopped") {
      if (this.observabilitySnapshot?.sessionId === event.sessionId) this.observabilitySnapshot = null;
      return event;
    }
    if (![
      "station.health",
      "instrument.readings",
      "measurement.progress",
      "measurement.series",
      "measurement.map",
      "notebook.evidence",
    ].includes(event.eventType)) return event;

    if (
      !this.observabilitySnapshot ||
      this.observabilitySnapshot.experimentId !== event.experimentId ||
      this.observabilitySnapshot.sessionId !== event.sessionId
    ) {
      this.observabilityRevision = 0;
      this.observabilitySnapshot = {
        experimentId: event.experimentId,
        sessionId: event.sessionId,
        revision: 0,
        checkedAt: event.occurredAt,
        stationHealth: null,
        readings: [],
        measurements: [],
      };
    }
    const snapshot = this.observabilitySnapshot;
    const revision = (this.observabilityRevision += 1);
    snapshot.revision = revision;
    const payload = { ...(event.payload as Record<string, unknown>), revision };

    if (event.eventType === "notebook.evidence") {
      snapshot.notebook = structuredClone(event.payload as DesktopEventPayloads["notebook.evidence"]);
    } else if (event.eventType === "station.health") {
      const health = event.payload as DesktopEventPayloads["station.health"];
      snapshot.checkedAt = health.checkedAt;
      snapshot.stationHealth = structuredClone({ ...health, revision });
    } else if (event.eventType === "instrument.readings") {
      const readings = event.payload as DesktopEventPayloads["instrument.readings"];
      snapshot.checkedAt = readings.checkedAt;
      snapshot.readings = structuredClone(readings.readings);
    } else {
      const measurementId = String((event.payload as { measurementId: string }).measurementId);
      let measurement = snapshot.measurements.find((candidate) => candidate.measurementId === measurementId);
      if (!measurement) {
        if (snapshot.measurements.length >= 256) {
          snapshot.measurements.shift();
          snapshot.measurementsTruncated = true;
        }
        measurement = { measurementId, series: {} };
        snapshot.measurements.push(measurement);
      }
      if (event.eventType === "measurement.progress") {
        const progress = event.payload as DesktopEventPayloads["measurement.progress"];
        measurement.progress = {
          completed: progress.completed,
          total: progress.total,
          unit: progress.unit,
          status: progress.status,
          updatedAt: event.occurredAt,
        };
      } else if (event.eventType === "measurement.series") {
        const series = event.payload as DesktopEventPayloads["measurement.series"];
        if (!(series.channel in measurement.series) && Object.keys(measurement.series).length >= 512) {
          const oldestChannel = Object.keys(measurement.series)[0];
          if (oldestChannel) delete measurement.series[oldestChannel];
          measurement.seriesRetentionTruncated = true;
        }
        const previous = series.append ? (measurement.series[series.channel] ?? []) : [];
        const combined = [...previous, ...series.points];
        measurement.series[series.channel] = combined.slice(-10_000);
        if (combined.length > 10_000) {
          measurement.truncatedSeries = [...new Set([...(measurement.truncatedSeries ?? []), series.channel])];
        }
      } else {
        const map = event.payload as DesktopEventPayloads["measurement.map"];
        measurement.map = {
          xChannel: map.xChannel,
          yChannel: map.yChannel,
          valueChannel: map.valueChannel,
          width: map.width,
          height: map.height,
          values: [...map.values],
        };
      }
    }
    return { ...event, payload } as DesktopEvent;
  }

  private auditLifecycleEvent(event: DesktopEvent): void {
    // Lifecycle envelopes carry their own correlation. Observability timers
    // created during experiment.start must not retain that start request ID
    // forever through AsyncLocalStorage inheritance.
    if (this.requestContext.getStore() !== undefined) {
      this.requestContext.exit(() => this.auditLifecycleEvent(event));
      return;
    }
    const context = [event.experimentId, event.sessionId] as const;
    switch (event.eventType) {
      case "approval.pending": {
        const payload = event.payload as DesktopEventPayloads["approval.pending"];
        this.appendAudit("consent", "Instrument approval requested by the attached Jupyter frontend", {
          approvalId: payload.approvalId,
          summary: payload.summary,
          sessionScopedAlwaysAllow: payload.sessionScopedAlwaysAllow,
        }, ...context);
        break;
      }
      case "approval.resolved": {
        const payload = event.payload as DesktopEventPayloads["approval.resolved"];
        this.appendAudit("consent", "Jupyter consent decision recorded", {
          approvalId: payload.approvalId,
          decision: payload.decision,
        }, ...context);
        break;
      }
      case "notebook.evidence": {
        const payload = event.payload as DesktopEventPayloads["notebook.evidence"];
        this.appendAudit("data", "Saved notebook execution evidence recorded", {
          relativePath: payload.relativePath,
          contentSha256: payload.contentSha256,
          executedCodeCells: payload.executedCodeCells,
          outputCount: payload.outputCount,
          errorOutputCount: payload.errorOutputCount,
          tutorialRunIds: payload.tutorialRunIds,
        }, ...context);
        break;
      }
      case "station.health": {
        const payload = event.payload as DesktopEventPayloads["station.health"];
        this.appendAudit("station", "Station health and current state recorded", {
          checkedAt: payload.checkedAt,
          endpointStatus: payload.endpointStatus,
          failures: payload.failures,
          safetyLock: payload.safetyLock,
        }, ...context);
        break;
      }
      case "runtime.failed": {
        const payload = event.payload as DesktopEventPayloads["runtime.failed"];
        this.appendAudit("recovery", "Runtime component failed", {
          component: payload.component,
          summary: payload.summary,
          recoverable: payload.recoverable,
          affectedSessionId: payload.affectedSessionId,
          operationId: payload.operationId,
          timeoutMs: payload.timeoutMs,
          detail: payload.detail,
        }, ...context);
        break;
      }
      case "runtime.recovered": {
        const payload = event.payload as DesktopEventPayloads["runtime.recovered"];
        this.appendAudit("recovery", "Runtime component recovered after fresh Station check", {
          component: payload.component,
          checkedAt: payload.stationHealth.checkedAt,
          failures: payload.stationHealth.failures,
        }, ...context);
        break;
      }
      case "safety.locked": {
        const payload = event.payload as DesktopEventPayloads["safety.locked"];
        this.appendAudit("safety", "Safety state became unknown and hardware writes were locked", {
          operationId: payload.operationId,
          failedInstruments: payload.failedInstruments,
          lastReadings: payload.lastReadings,
          summary: payload.summary,
        }, ...context);
        break;
      }
      case "safety.resolved": {
        // The request handler appends the single durable recovery audit with
        // the original operation, provider verification, and final evidence.
        break;
      }
      case "experiment.stopped": {
        const payload = event.payload as DesktopEventPayloads["experiment.stopped"];
        this.appendAudit("lifecycle", "Experiment control combination stopped", {
          source: payload.source,
          taskStatus: payload.taskStatus,
          safetyFinalization: payload.safetyFinalization,
          finalReadbacks: payload.finalReadbacks,
        }, ...context);
        break;
      }
      case "measurement.progress": {
        const payload = event.payload as DesktopEventPayloads["measurement.progress"];
        if (!["completed", "failed", "aborted"].includes(payload.status)) break;
        const key = `${event.sessionId ?? "none"}:${payload.measurementId}:${payload.status}`;
        if (this.auditedMeasurementStates.has(key)) break;
        this.auditedMeasurementStates.add(key);
        this.appendAudit("data", `Measurement ${payload.status}`, {
          measurementId: payload.measurementId,
          completed: payload.completed,
          total: payload.total,
          unit: payload.unit,
        }, ...context);
        break;
      }
    }
  }

  private requireLifecycle(): DesktopLifecycleSupervisor {
    if (!this.lifecycle) throw new Error("No Desktop Project lifecycle is active.");
    return this.lifecycle;
  }

  private assertRuntimeInactive(action: string): void {
    const runtime = this.lifecycle?.getStatus();
    if (runtime && (runtime.projectServer !== "stopped" || runtime.controlExperimentId)) {
      throw new Error(`Close the active Project runtime before ${action}.`);
    }
  }

  private async closeCurrentProject(confirmStop: boolean): Promise<void> {
    if (!this.project) return;
    if (confirmStop) await this.getControlAgent()?.agent.abort().catch(() => {});
    await this.lifecycle?.closeProject(confirmStop);
    await this.disposeAllAgents();
    this.project = null;
    this.projectData = null;
    this.dataProvenance = null;
    this.tutorialJourney = null;
    this.lifecycle = null;
    this.runtimeDriver = null;
    this.mcpEndpoint = null;
    this.observabilitySnapshot = null;
    this.observabilityRevision = 0;
    this.completedControlTurns.clear();
    this.tutorialNotebookFlushes.clear();
    this.approvalsBySession.clear();
    this.experimentId = null;
    this.sessionId = null;
  }

  private getOrCreateBundledTutorialStation(): DesktopStationRecord {
    const registry = this.requireStationRegistry();
    const existing = registry.list().find((station) => {
      try {
        this.assertBundledTutorialStation(station);
        return true;
      } catch {
        return false;
      }
    });
    return existing ?? registry.createSimulated(simulatedStationControlDescriptor(), "ready");
  }

  private assertBundledTutorialStation(station: DesktopStationRecord): void {
    if (
      station.stationType !== "simulated" ||
      station.controlReadiness !== "ready" ||
      station.executionTrustStatus !== "bundled-pinned" ||
      station.safetyProvider?.providerId !== SIMULATED_STATION_PROVIDER_ID ||
      station.safetyProvider.providerRevision !== SIMULATED_STATION_PROVIDER_REVISION
    ) {
      throw new Error("The Tutorial Station is not the exact bundled, pinned simulator revision.");
    }
  }

  private requireTutorialJourney(projectId: string, tutorialId?: string): DesktopTutorialJourneyState {
    const project = this.requireProject(projectId);
    const journey = this.tutorialJourney?.status();
    if (!journey || journey.projectId !== projectId || (tutorialId !== undefined && journey.tutorialId !== tutorialId)) {
      throw new Error("The Tutorial request does not match the active sample Project.");
    }
    const experiment = project.getProject().experiments.find(
      (candidate) => candidate.experimentId === journey.experimentId,
    );
    if (!experiment || experiment.stationId !== journey.stationId) {
      throw new Error("The Tutorial Project no longer matches its Experiment and Station.");
    }
    this.assertBundledTutorialStation(this.requireStationRegistry().get(journey.stationId));
    return journey;
  }

  private observeTutorialAuthority(event: DesktopTutorialAuthorityEvent): void {
    const journey = this.tutorialJourney?.statusOrNull();
    if (
      !journey ||
      event.projectId !== journey.projectId ||
      event.experimentId !== journey.experimentId ||
      (journey.sessionId !== undefined && event.sessionId !== journey.sessionId)
    ) return;
    try {
      const next = this.tutorialJourney!.observe(event);
      this.emitWithContext(
        "tutorial.updated",
        { journey: next },
        { experimentId: next.experimentId, sessionId: next.sessionId ?? null },
      );
      this.maybeFlushTutorialNotebook(next);
    } catch (error) {
      this.emitWithContext(
        "notification",
        {
          severity: "warning",
          title: "Tutorial evidence was not accepted",
          body: error instanceof Error ? error.message : String(error),
        },
        { experimentId: journey.experimentId, sessionId: journey.sessionId ?? null },
      );
    }
  }

  private maybeFlushTutorialNotebook(journey: DesktopTutorialJourneyState): void {
    const sessionId = journey.sessionId;
    const lifecycle = this.lifecycle;
    if (
      !sessionId
      || !lifecycle
      || !this.completedControlTurns.has(sessionId)
      || journey.phase !== "scan-running"
      || journey.measurementCompleted !== true
      || !journey.output
      || journey.notebook
      || this.tutorialNotebookFlushes.has(sessionId)
    ) return;

    // The turn boundary guarantees the executed cell has finished updating
    // Jupyter's model before the backend asks its frontend to save once.
    const operation = lifecycle.flushNotebook(journey.experimentId).then(() => undefined).catch((error) => {
      const current = this.tutorialJourney?.statusOrNull();
      if (current?.projectId === journey.projectId && current.sessionId === sessionId && !current.notebook) {
        this.emitWithContext(
          "notification",
          {
            severity: "warning",
            title: "Tutorial notebook synchronization failed",
            body: error instanceof Error ? error.message : String(error),
          },
          { experimentId: journey.experimentId, sessionId },
        );
      }
    });
    this.tutorialNotebookFlushes.set(sessionId, operation);
  }

  private retainedPackageRuntimeForStation(
    station: Pick<
      DesktopStationRecord | DesktopStationSnapshot,
      "stationRevisionId" | "runtimeFingerprintHash" | "packageDrivers" | "driverExecutionAuthorization"
    >,
  ): { environmentPath: string; pythonPath: string } | null {
    if (
      !station.stationRevisionId
      || !station.runtimeFingerprintHash
      || !station.packageDrivers?.length
      || !station.driverExecutionAuthorization?.authority.packageDrivers?.length
    ) return null;
    try {
      const bundle = this.stationProfileRevisionService.getVerifiedCommittedRevisionBundle(station.stationRevisionId);
      if (
        bundle.runtimeFingerprint.fingerprintHash !== station.runtimeFingerprintHash
        || station.driverExecutionAuthorization.authority.runtimeFingerprintHash !== station.runtimeFingerprintHash
      ) return null;
      const dependencies = [...new Set([
        ...station.driverExecutionAuthorization.authority.drivers.flatMap((driver) => driver.dependencies),
        ...station.driverExecutionAuthorization.authority.packageDrivers.flatMap((driver) => driver.dependencies),
      ])].sort();
      return resolveFrozenPackageRuntime({
        authorities: station.packageDrivers.map((driver) => driver.authority),
        dependencies,
        expectedRuntime: bundle.runtimeFingerprint,
        managedRuntimeService: this.managedRuntimeService,
        runtimeEnvironmentService: this.runtimeEnvironmentService,
      });
    } catch {
      return null;
    }
  }

  private controlPythonPathForStation(
    station: Pick<
      DesktopStationRecord | DesktopStationSnapshot,
      "stationRevisionId" | "runtimeFingerprintHash" | "packageDrivers" | "driverExecutionAuthorization"
    >,
  ): string {
    if (!station.packageDrivers?.length) return this.runtimeEnvironmentService.getSelectedPythonPath();
    const retained = this.retainedPackageRuntimeForStation(station);
    if (retained) return retained.pythonPath;
    if (station.stationRevisionId && station.driverExecutionAuthorization?.authority.packageDrivers?.length) {
      try {
        const bundle = this.stationProfileRevisionService.getVerifiedCommittedRevisionBundle(station.stationRevisionId);
        const dependencies = [...new Set([
          ...station.driverExecutionAuthorization.authority.drivers.flatMap((driver) => driver.dependencies),
          ...station.driverExecutionAuthorization.authority.packageDrivers.flatMap((driver) => driver.dependencies),
        ])].sort();
        const current = this.runtimeEnvironmentService.fingerprint(dependencies);
        if (
          this.runtimeEnvironmentService.isPackagedManagedRuntime(current) &&
          (bundle.packageDrivers ?? []).length === station.packageDrivers.length &&
          (bundle.packageDrivers ?? []).every((driver) => installedPackageAuthorityMatchesRuntime({
            authority: driver.driverManifest.authority,
            currentRuntime: current,
            currentRuntimeIsPackagedManaged: true,
          }))
        ) return this.runtimeEnvironmentService.getSelectedPythonPath();
      } catch {
        // Fall through to the actionable recovery message below.
      }
    }
    throw new Error(
      "This Station's reviewed Python or Driver package content changed. Open Station setup, review the current package, run its isolated Driver check, and commit a new Station revision before starting control.",
    );
  }

  private stationSummary(station: DesktopStationRecord): DesktopStationSummary {
    return {
      stationId: station.stationId,
      name: station.name,
      snapshotId: station.snapshotId,
      profilePath: station.profilePath,
      profileHash: station.profileHash,
      stationType: station.stationType,
      origin: station.origin,
      health: station.health,
      safetyLock: station.safetyLock,
      controlReadiness: station.controlReadiness,
      controlDescriptorHash: station.controlDescriptorHash,
      safetyProvider: station.safetyProvider ? structuredClone(station.safetyProvider) : undefined,
      stationRevisionId: station.stationRevisionId,
      stationRevisionManifestSha256: station.stationRevisionManifestSha256,
      runtimeFingerprintHash: station.runtimeFingerprintHash,
      drivers: station.drivers ? structuredClone(station.drivers) : undefined,
      packageDrivers: station.packageDrivers ? structuredClone(station.packageDrivers) : undefined,
      promotion: station.promotion ? structuredClone(station.promotion) : undefined,
      driverProbe: station.driverProbe ? structuredClone(station.driverProbe) : undefined,
      executionTrustStatus: station.executionTrustStatus,
      driverExecutionAuthorization: station.driverExecutionAuthorization
        ? structuredClone(station.driverExecutionAuthorization) : undefined,
      pinned: station.pinned,
      archivedAt: station.archivedAt,
      deletedAt: station.deletedAt,
    };
  }

  private reviewedCapabilitiesForModel(input: {
    draftId: string;
    expectedRevision: number;
    model: DesktopStructuredStationV1;
  }): DesktopStationDriverReviewedCapability[] {
    if (
      typeof input.draftId !== "string" || !Number.isInteger(input.expectedRevision) || input.expectedRevision < 1 ||
      !input.model || typeof input.model !== "object" || Array.isArray(input.model) ||
      input.model.schemaVersion !== "qdevbot.station-yaml-builder/1" ||
      !Array.isArray(input.model.instruments) || input.model.instruments.length < 1 || input.model.instruments.length > 256
    ) throw new Error("Station driver capability recovery request is invalid.");
    const instrumentNames = new Set<string>();
    const driverRevisionIds: string[] = [];
    for (const instrument of input.model.instruments) {
      if (
        !instrument || typeof instrument !== "object" ||
        typeof instrument.name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(instrument.name) ||
        typeof instrument.driverRevisionId !== "string" || !/^[a-f0-9]{64}$/.test(instrument.driverRevisionId) ||
        instrumentNames.has(instrument.name)
      ) throw new Error("Station driver capability recovery model is invalid.");
      instrumentNames.add(instrument.name);
      if (!driverRevisionIds.includes(instrument.driverRevisionId)) driverRevisionIds.push(instrument.driverRevisionId);
    }
    const reviewedDrivers = this.stationDriverAssistantService.resolveReviewedStaticCapabilities({
      draftId: input.draftId,
      expectedRevision: input.expectedRevision,
      driverRevisionIds,
    });
    const drivers = new Map(reviewedDrivers.map((candidate) => [candidate.driver.driverRevisionId, candidate]));
    const dependencies = [...new Set(reviewedDrivers.flatMap((candidate) => candidate.driver.dependencies))].sort();
    const runtimeFingerprint = this.runtimeEnvironmentService.fingerprint(dependencies);
    const runtimeFingerprintHash = runtimeFingerprint.fingerprintHash;
    const acceptsManagedRuntimeUpdate = runtimeFingerprint.environment.kind === "managed" &&
      this.runtimeEnvironmentService.isPackagedManagedRuntime(runtimeFingerprint);
    const structuredModelSha256 = createHash("sha256").update(canonicalJson(input.model)).digest("hex");
    return this.stationDriverCapabilityService.listReviewedParameterCapabilities().filter(({ inventory, review }) => {
      const instrument = input.model.instruments.find((candidate) => candidate.name === inventory.instrumentName);
      const driver = instrument ? drivers.get(instrument.driverRevisionId) : undefined;
      return Boolean(
        instrument && driver && inventory.driverRevisionId === instrument.driverRevisionId &&
        inventory.sourceSha256 === driver.driver.sourceSha256 && inventory.reviewId === driver.review.reviewId &&
        (inventory.runtimeFingerprintHash === runtimeFingerprintHash || acceptsManagedRuntimeUpdate) &&
        inventory.structuredModelSha256 === structuredModelSha256 &&
        inventory.observationStatus === "observed" && inventory.trustedInventoryCompletion === false &&
        inventory.complete === false && inventory.runtimeVerified === false &&
        review.inventoryId === inventory.inventoryId && review.allowedParameterPaths.length === inventory.suggestedParameterPaths.length
      );
    });
  }

  private appendAudit(
    category: Parameters<DesktopAuditStore["append"]>[0]["category"],
    summary: string,
    details?: Record<string, unknown>,
    experimentId = this.experimentId,
    sessionId = this.sessionId,
  ): void {
    if (!this.project || !experimentId) return;
    const entry = new DesktopAuditStore(this.project.projectPath, experimentId).append({
      category,
      summary,
      details,
      requestId: this.requestContext.getStore(),
      sessionId: sessionId ?? undefined,
      operationId: typeof details?.operationId === "string" ? details.operationId : undefined,
    });
    this.eventSink({
      schemaVersion: DESKTOP_SCHEMA_VERSION,
      eventId: randomUUID(),
      requestId: this.requestContext.getStore() ?? null,
      sessionId,
      projectId: this.project.getProject().projectId,
      experimentId,
      eventType: "audit.appended",
      occurredAt: new Date().toISOString(),
      payload: { entry },
    });
  }

  private appendRawLog(
    source: DesktopRawLogSource,
    event: string,
    payload: unknown,
    experimentId = this.experimentId,
    sessionId = this.sessionId,
  ): void {
    if (!this.project || !experimentId) return;
    new DesktopRawLogStore(this.project.projectPath, experimentId).append({
      source,
      event,
      ...(sessionId ? { sessionId } : {}),
      payload,
    });
  }

  private appendLifecycleRawLog(event: DesktopEvent): void {
    if (!event.experimentId) return;
    let source: DesktopRawLogSource | undefined;
    if ([
      "approval.pending",
      "approval.resolved",
      "experiment.control.frontend.required",
      "experiment.control.frontend.attested",
      "experiment.control.frontend.safety-only",
      "experiment.control.ready",
      "experiment.control.safety-only.ready",
      "experiment.analysis.ready",
      "notebook.evidence",
      "data.output.created",
    ].includes(event.eventType)) source = "jupyter";
    else if (event.eventType === "measurement.progress") {
      const status = (event.payload as DesktopEventPayloads["measurement.progress"]).status;
      if (["completed", "failed", "aborted"].includes(status)) source = "jupyter";
    } else if (event.eventType === "station.health") source = "instrmcp";
    else if (event.eventType === "safety.locked" || event.eventType === "safety.resolved") source = "safety-provider";
    else if (
      event.eventType === "project.server.ready"
      || event.eventType === "runtime.failed"
      || event.eventType === "runtime.recovered"
      || event.eventType === "experiment.stopped"
    ) source = "runtime";
    if (source) this.appendRawLog(source, event.eventType, event.payload, event.experimentId, event.sessionId);
  }

  private emitHarnessState(
    binding: DesktopAgentBinding,
    requestId = this.requestContext.getStore() ?? null,
  ): void {
    this.emitForBinding(binding, "harness.state", this.harnessStateForBinding(binding), requestId);
  }

  private harnessStateForBinding(binding: DesktopAgentBinding): DesktopHarnessState {
    const harness = binding.agent.getHarnessState();
    const approval = binding.sessionId ? this.approvalsBySession.get(binding.sessionId) : undefined;
    return approval ? { ...harness, approval: structuredClone(approval) } : harness;
  }

  private emitForBinding<E extends DesktopEventType>(
    binding: DesktopAgentBinding,
    eventType: E,
    payload: DesktopEventPayloads[E],
    requestId = this.requestContext.getStore() ?? null,
  ): void {
    this.eventSink({
      schemaVersion: DESKTOP_SCHEMA_VERSION,
      eventId: randomUUID(),
      requestId,
      sessionId: binding.sessionId,
      projectId: this.project?.getProject().projectId ?? null,
      experimentId: binding.experimentId,
      eventType,
      occurredAt: new Date().toISOString(),
      payload,
    } as DesktopEvent);
  }

  private emitWithContext<E extends DesktopEventType>(
    eventType: E,
    payload: DesktopEventPayloads[E],
    context: { experimentId: string | null; sessionId: string | null },
    requestId = this.requestContext.getStore() ?? null,
  ): void {
    this.eventSink({
      schemaVersion: DESKTOP_SCHEMA_VERSION,
      eventId: randomUUID(),
      requestId,
      sessionId: context.sessionId,
      projectId: this.project?.getProject().projectId ?? null,
      experimentId: context.experimentId,
      eventType,
      occurredAt: new Date().toISOString(),
      payload,
    } as DesktopEvent);
  }

  private emit<E extends DesktopEventType>(
    eventType: E,
    payload: DesktopEventPayloads[E],
    requestId = this.requestContext.getStore() ?? null,
  ): void {
    this.eventSink({
      schemaVersion: DESKTOP_SCHEMA_VERSION,
      eventId: randomUUID(),
      requestId,
      sessionId: this.sessionId,
      projectId: this.project?.getProject().projectId ?? null,
      experimentId: this.experimentId,
      eventType,
      occurredAt: new Date().toISOString(),
      payload,
    } as DesktopEvent);
  }

  private runtimeStatus() {
    const lifecycle = this.lifecycle?.getStatus();
    const hasAgent = Boolean(this.projectAgent || this.agentsBySession.size > 0);
    if (!lifecycle) return {
      projectServer: "stopped" as const,
      agent: hasAgent ? "ready" as const : "stopped" as const,
      kernel: "stopped" as const,
      instrMcp: "disconnected" as const,
      safetyLock: false,
    };
    return {
      ...lifecycle,
      agent: lifecycle.safetyLock
        ? lifecycle.agent
        : lifecycle.agent === "failed"
        ? "failed" as const
        : hasAgent ? lifecycle.agent === "busy" ? "busy" as const : "ready" as const : lifecycle.agent,
    };
  }

  private requireAgentInstrMcpAdapter(): InstrMCPAdapter {
    const adapter = this.runtimeDriver?.getAgentInstrMcpAdapter?.();
    if (!adapter?.isConnected()) {
      throw new Error("The Desktop-owned InstrMCP control connection is unavailable for the Agent.");
    }
    return adapter;
  }

  private success<M extends DesktopRequestMethod>(
    request: DesktopRequest<M>,
    payload: unknown,
    sessionId = request.sessionId,
  ): DesktopResponse<M> {
    return {
      schemaVersion: DESKTOP_SCHEMA_VERSION,
      requestId: request.requestId,
      sessionId,
      ok: true,
      payload: payload as DesktopResponse<M>["payload"],
    };
  }

  private failure<M extends DesktopRequestMethod>(
    request: DesktopRequest<M>,
    code: string,
    message: string,
    recoverable: boolean,
    details?: unknown,
  ): DesktopResponse<M> {
    return {
      schemaVersion: DESKTOP_SCHEMA_VERSION,
      requestId: request.requestId,
      sessionId: request.sessionId,
      ok: false,
      error: { code, message, recoverable, ...(details === undefined ? {} : { details }) },
    };
  }
}
