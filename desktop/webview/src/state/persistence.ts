/**
 * Layout preference persistence with fail-safe validation. Corrupt or
 * out-of-range state never reaches the UI — it is sanitized or dropped.
 * Uses the shared single VS Code API in the real host, localStorage in
 * dev/tests, and is injectable for deterministic tests.
 */

import { getVsCodeApi } from "../transport/vscode-api";
import type { DesktopStructuredStationV1, DesktopStationValueV1 } from "../../../../src/desktop/station-yaml-builder-service";

/** localStorage can be unavailable (opaque origins, private modes): fall
 * back to a process-local map instead of throwing into the UI. */
const memoryFallback = new Map<string, string>();

function storageGet(key: string): string | null {
  try {
    return window.localStorage.getItem(key) ?? memoryFallback.get(key) ?? null;
  } catch {
    return memoryFallback.get(key) ?? null;
  }
}

function storageSet(key: string, value: string): void {
  memoryFallback.set(key, value);
  try {
    window.localStorage.setItem(key, value);
  } catch {
    /* memory fallback already holds it */
  }
}
export interface FloatingWindowPrefs {
  open: boolean;
  minimized: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LayoutPrefs {
  splitRatio: number;
  rightCollapsed: boolean;
  sidebarCollapsed: boolean;
  windows: Record<string, FloatingWindowPrefs>;
  analysisWarningSuppression: { projectIds: string[]; sessionIds: string[] };
  /** Last Station Assistant draft ID, for the wizard's resume-draft row. */
  assistantLastDraftId?: string;
  /**
   * Untrusted, local resume candidates only. Exact draft/attachment bindings
   * are checked before use, then backend capability.list/get must still prove
   * the current model/runtime/source hashes. Never stores credentials.
   */
  assistantModelsByDraft?: Record<string, StationAssistantModelCandidatePrefs>;
  /** Welcome "Run Tutorial" row dismissed by the user (prefs-only, no transport). */
  tutorialSkipped?: boolean;
}

export interface StationAssistantModelCandidatePrefs {
  draftRevision: number;
  attachmentBindings: Array<{
    attachmentId: string;
    driverRevisionId: string;
    sourceSha256: string;
    sourceReviewId: string | null;
  }>;
  model: DesktopStructuredStationV1;
}

export interface PrefsStore {
  load(): Partial<LayoutPrefs>;
  save(prefs: Partial<LayoutPrefs>): void;
}

const PREFS_KEY = "qdevbot.layout.v1";
const MIN_RATIO = 0.3;
const MAX_RATIO = 0.75;
const MAX_ASSISTANT_MODEL_DRAFTS = 16;
const MAX_ASSISTANT_MODEL_BYTES = 128 * 1024;
const MAX_MODEL_VALUE_NODES = 2_048;
const MAX_MODEL_TEXT = 4_096;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const SENSITIVE_KEY_TERMS = new Set([
  "accesskey", "apikey", "auth", "authentication", "authorization", "clientsecret", "cookie",
  "credential", "passwd", "password", "privatekey", "secret", "sessionkey", "token",
]);
const CREDENTIAL_VALUE_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /\b(?:gh[oprsu]_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{20,}|AIza[A-Za-z0-9_-]{20,})\b/,
  /:\/\/[^/@\s]+:[^/@\s]+@/,
];

export interface ViewportBounds {
  width: number;
  height: number;
}

/** Huge default so callers that pass no viewport keep legacy behavior. */
const UNBOUNDED: ViewportBounds = { width: 4000, height: 4000 };

function clampNumber(value: unknown, min: number, max: number): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.min(max, Math.max(min, value));
}

function plainRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null ? value as Record<string, unknown> : null;
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function sensitiveKey(value: string): boolean {
  return SENSITIVE_KEY_TERMS.has(value.toLowerCase().replace(/[^a-z0-9]/g, ""));
}

function safeText(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_MODEL_TEXT &&
    !/[\u0000-\u001f\u007f]/.test(value) && !CREDENTIAL_VALUE_PATTERNS.some((pattern) => pattern.test(value));
}

function sanitizeStationValue(value: unknown, budget: { nodes: number }, depth = 0): DesktopStationValueV1 | null {
  if (depth > 6 || (budget.nodes += 1) > MAX_MODEL_VALUE_NODES) return null;
  const record = plainRecord(value);
  if (!record || typeof record.kind !== "string") return null;
  switch (record.kind) {
    case "null":
      return exactKeys(record, ["kind"]) ? { kind: "null" } : null;
    case "boolean":
      return exactKeys(record, ["kind", "value"]) && typeof record.value === "boolean"
        ? { kind: "boolean", value: record.value } : null;
    case "number":
      return exactKeys(record, ["kind", "value"]) && typeof record.value === "number" && Number.isFinite(record.value)
        ? { kind: "number", value: record.value } : null;
    case "string":
      return exactKeys(record, ["kind", "value"]) && safeText(record.value)
        ? { kind: "string", value: record.value } : null;
    case "list": {
      if (!exactKeys(record, ["kind", "items"]) || !Array.isArray(record.items) || record.items.length > 256) return null;
      const items: DesktopStationValueV1[] = [];
      for (const child of record.items) {
        const sanitized = sanitizeStationValue(child, budget, depth + 1);
        if (!sanitized) return null;
        items.push(sanitized);
      }
      return { kind: "list", items };
    }
    case "map": {
      if (!exactKeys(record, ["kind", "entries"]) || !Array.isArray(record.entries) || record.entries.length > 256) return null;
      const entries: Array<{ key: string; value: DesktopStationValueV1 }> = [];
      const seen = new Set<string>();
      for (const candidate of record.entries) {
        const entry = plainRecord(candidate);
        if (!entry || !exactKeys(entry, ["key", "value"]) || !safeText(entry.key) || sensitiveKey(entry.key) || seen.has(entry.key)) return null;
        const child = sanitizeStationValue(entry.value, budget, depth + 1);
        if (!child) return null;
        seen.add(entry.key);
        entries.push({ key: entry.key, value: child });
      }
      return { kind: "map", entries };
    }
    default:
      return null;
  }
}

function sanitizeStationModel(value: unknown): DesktopStructuredStationV1 | null {
  let encoded: string;
  try {
    encoded = JSON.stringify(value);
  } catch {
    return null;
  }
  if (new TextEncoder().encode(encoded).length > MAX_ASSISTANT_MODEL_BYTES) return null;
  const record = plainRecord(value);
  if (
    !record || !exactKeys(record, ["schemaVersion", "instruments"]) ||
    record.schemaVersion !== "qdevbot.station-yaml-builder/1" ||
    !Array.isArray(record.instruments) || record.instruments.length < 1 || record.instruments.length > 64
  ) return null;
  const instruments: DesktopStructuredStationV1["instruments"] = [];
  const names = new Set<string>();
  const budget = { nodes: 0 };
  for (const candidate of record.instruments) {
    const instrument = plainRecord(candidate);
    if (
      !instrument ||
      !exactKeys(instrument, ["name", "driverRevisionId", "address", "port", "init", "parameters"]) ||
      typeof instrument.name !== "string" || !IDENTIFIER_PATTERN.test(instrument.name) || names.has(instrument.name) ||
      typeof instrument.driverRevisionId !== "string" || !SHA256_PATTERN.test(instrument.driverRevisionId) ||
      (instrument.address !== undefined && !safeText(instrument.address)) ||
      (instrument.port !== undefined && (typeof instrument.port !== "number" || !Number.isInteger(instrument.port) || instrument.port < 1 || instrument.port > 65_535)) ||
      !Array.isArray(instrument.init) || instrument.init.length > 256 ||
      !Array.isArray(instrument.parameters) || instrument.parameters.length > 512
    ) return null;
    const init: DesktopStructuredStationV1["instruments"][number]["init"] = [];
    const initNames = new Set<string>();
    for (const candidateInit of instrument.init) {
      const entry = plainRecord(candidateInit);
      if (
        !entry || !exactKeys(entry, ["name", "value"]) ||
        typeof entry.name !== "string" || !IDENTIFIER_PATTERN.test(entry.name) || sensitiveKey(entry.name) || initNames.has(entry.name)
      ) return null;
      const sanitizedValue = sanitizeStationValue(entry.value, budget);
      if (!sanitizedValue) return null;
      initNames.add(entry.name);
      init.push({ name: entry.name, value: sanitizedValue });
    }
    const parameters: DesktopStructuredStationV1["instruments"][number]["parameters"] = [];
    const paths = new Set<string>();
    for (const candidateParameter of instrument.parameters) {
      const parameter = plainRecord(candidateParameter);
      if (
        !parameter || !exactKeys(parameter, ["path", "alias", "label", "unit", "limits", "interDelay", "postDelay", "offset", "scale", "step"]) ||
        !safeText(parameter.path) || !parameter.path || paths.has(parameter.path) ||
        (parameter.alias !== undefined && !safeText(parameter.alias)) ||
        (parameter.label !== undefined && !safeText(parameter.label)) ||
        (parameter.unit !== undefined && !safeText(parameter.unit))
      ) return null;
      const numericKeys = ["interDelay", "postDelay", "offset", "scale", "step"] as const;
      if (numericKeys.some((key) => parameter[key] !== undefined && (typeof parameter[key] !== "number" || !Number.isFinite(parameter[key])))) return null;
      if (
        parameter.limits !== undefined &&
        (!Array.isArray(parameter.limits) || parameter.limits.length !== 2 || parameter.limits.some((item) => typeof item !== "number" || !Number.isFinite(item)))
      ) return null;
      paths.add(parameter.path);
      parameters.push({
        path: parameter.path,
        ...(parameter.alias !== undefined ? { alias: parameter.alias as string } : {}),
        ...(parameter.label !== undefined ? { label: parameter.label as string } : {}),
        ...(parameter.unit !== undefined ? { unit: parameter.unit as string } : {}),
        ...(parameter.limits !== undefined ? { limits: [parameter.limits[0] as number, parameter.limits[1] as number] as [number, number] } : {}),
        ...(parameter.interDelay !== undefined ? { interDelay: parameter.interDelay as number } : {}),
        ...(parameter.postDelay !== undefined ? { postDelay: parameter.postDelay as number } : {}),
        ...(parameter.offset !== undefined ? { offset: parameter.offset as number } : {}),
        ...(parameter.scale !== undefined ? { scale: parameter.scale as number } : {}),
        ...(parameter.step !== undefined ? { step: parameter.step as number } : {}),
      });
    }
    names.add(instrument.name);
    instruments.push({
      name: instrument.name,
      driverRevisionId: instrument.driverRevisionId,
      ...(instrument.address !== undefined ? { address: instrument.address as string } : {}),
      ...(instrument.port !== undefined ? { port: instrument.port as number } : {}),
      init,
      parameters,
    });
  }
  return { schemaVersion: "qdevbot.station-yaml-builder/1", instruments };
}

function sanitizeAssistantModelCandidate(value: unknown): StationAssistantModelCandidatePrefs | null {
  const record = plainRecord(value);
  if (
    !record || !exactKeys(record, ["draftRevision", "attachmentBindings", "model"]) ||
    typeof record.draftRevision !== "number" || !Number.isInteger(record.draftRevision) || record.draftRevision < 1 ||
    !Array.isArray(record.attachmentBindings) || record.attachmentBindings.length > 64
  ) return null;
  const attachmentBindings: StationAssistantModelCandidatePrefs["attachmentBindings"] = [];
  const seen = new Set<string>();
  for (const candidate of record.attachmentBindings) {
    const binding = plainRecord(candidate);
    if (
      !binding || !exactKeys(binding, ["attachmentId", "driverRevisionId", "sourceSha256", "sourceReviewId"]) ||
      typeof binding.attachmentId !== "string" || !binding.attachmentId || binding.attachmentId.length > 128 || seen.has(binding.attachmentId) ||
      typeof binding.driverRevisionId !== "string" || !SHA256_PATTERN.test(binding.driverRevisionId) ||
      typeof binding.sourceSha256 !== "string" || !SHA256_PATTERN.test(binding.sourceSha256) ||
      (binding.sourceReviewId !== null && (typeof binding.sourceReviewId !== "string" || !binding.sourceReviewId || binding.sourceReviewId.length > 128))
    ) return null;
    seen.add(binding.attachmentId);
    attachmentBindings.push({
      attachmentId: binding.attachmentId,
      driverRevisionId: binding.driverRevisionId,
      sourceSha256: binding.sourceSha256,
      sourceReviewId: binding.sourceReviewId as string | null,
    });
  }
  const model = sanitizeStationModel(record.model);
  return model ? { draftRevision: record.draftRevision, attachmentBindings, model } : null;
}

function sanitizeWindow(value: unknown, viewport: ViewportBounds): FloatingWindowPrefs | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Record<string, unknown>;
  // Size first, then position: the whole width and the title bar / control
  // strip must end up inside the current viewport on any screen.
  const maxWidth = Math.max(280, Math.min(1600, viewport.width));
  const maxHeight = Math.max(200, Math.min(1200, viewport.height));
  const width = clampNumber(candidate.width, 280, maxWidth);
  const height = clampNumber(candidate.height, 200, maxHeight);
  if (width === null || height === null) return null;
  const x = clampNumber(candidate.x, 0, Math.max(0, viewport.width - width));
  const y = clampNumber(candidate.y, 40, Math.max(40, viewport.height - 60));
  if (x === null || y === null) return null;
  return {
    open: candidate.open === true,
    minimized: candidate.minimized === true,
    x,
    y,
    width,
    height,
  };
}

/** Drop or repair anything that is not a well-formed layout preference. */
export function sanitizeLayoutPrefs(raw: unknown, viewport: ViewportBounds = UNBOUNDED): Partial<LayoutPrefs> {
  if (!raw || typeof raw !== "object") return {};
  const input = raw as Record<string, unknown>;
  const out: Partial<LayoutPrefs> = {};
  const ratio = typeof input.splitRatio === "number" && Number.isFinite(input.splitRatio)
    ? clampNumber(input.splitRatio, MIN_RATIO, MAX_RATIO)
    : null;
  if (ratio !== null) out.splitRatio = ratio;
  if (typeof input.rightCollapsed === "boolean") out.rightCollapsed = input.rightCollapsed;
  if (typeof input.sidebarCollapsed === "boolean") out.sidebarCollapsed = input.sidebarCollapsed;
  if (input.windows && typeof input.windows === "object") {
    const windows: Record<string, FloatingWindowPrefs> = {};
    for (const [id, value] of Object.entries(input.windows as Record<string, unknown>)) {
      const sanitized = sanitizeWindow(value, viewport);
      if (sanitized) windows[id] = sanitized;
    }
    if (Object.keys(windows).length > 0) out.windows = windows;
  }
  if (input.analysisWarningSuppression && typeof input.analysisWarningSuppression === "object") {
    const value = input.analysisWarningSuppression as Record<string, unknown>;
    const clean = (items: unknown): string[] =>
      Array.isArray(items)
        ? [...new Set(items.filter((item): item is string => typeof item === "string" && item.length > 0 && item.length <= 200))]
        : [];
    out.analysisWarningSuppression = {
      projectIds: clean(value.projectIds),
      sessionIds: clean(value.sessionIds),
    };
  }
  if (typeof input.assistantLastDraftId === "string" && input.assistantLastDraftId.length > 0 && input.assistantLastDraftId.length <= 64) {
    out.assistantLastDraftId = input.assistantLastDraftId;
  }
  if (input.assistantModelsByDraft && typeof input.assistantModelsByDraft === "object" && !Array.isArray(input.assistantModelsByDraft)) {
    const candidates: Record<string, StationAssistantModelCandidatePrefs> = {};
    for (const [draftId, value] of Object.entries(input.assistantModelsByDraft as Record<string, unknown>).slice(0, MAX_ASSISTANT_MODEL_DRAFTS)) {
      if (!draftId || draftId.length > 128) continue;
      const candidate = sanitizeAssistantModelCandidate(value);
      if (candidate) candidates[draftId] = candidate;
    }
    out.assistantModelsByDraft = candidates;
  }
  if (typeof input.tutorialSkipped === "boolean") out.tutorialSkipped = input.tutorialSkipped;
  return out;
}

/** In-memory store for deterministic tests and non-host environments. */
export function createMemoryPrefsStore(initial: Partial<LayoutPrefs> = {}): PrefsStore & { dump(): Partial<LayoutPrefs> } {
  let state = { ...initial };
  return {
    load: () => ({ ...state }),
    save(prefs) {
      state = { ...state, ...prefs };
    },
    dump: () => ({ ...state }),
  };
}

export function createPrefsStore(): PrefsStore {
  const vsApi = getVsCodeApi();
  if (vsApi) {
    return {
      load() {
        const state = vsApi.getState() as { [PREFS_KEY]?: unknown } | undefined;
        return sanitizeLayoutPrefs(state?.[PREFS_KEY]);
      },
      save(prefs) {
        const previous = (vsApi.getState() as Record<string, unknown> | undefined) ?? {};
        vsApi.setState({ ...previous, [PREFS_KEY]: { ...this.load(), ...prefs } });
      },
    };
  }
  return {
    load() {
      try {
        return sanitizeLayoutPrefs(JSON.parse(storageGet(PREFS_KEY) ?? "{}"));
      } catch {
        return {};
      }
    },
    save(prefs) {
      const next = { ...this.load(), ...prefs };
      storageSet(PREFS_KEY, JSON.stringify(next));
    },
  };
}
