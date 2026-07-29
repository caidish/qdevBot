/**
 * Layout preference persistence with fail-safe validation. Corrupt or
 * out-of-range state never reaches the UI — it is sanitized or dropped.
 * Uses the shared single VS Code API in the real host, localStorage in
 * dev/tests, and is injectable for deterministic tests.
 */

import { getVsCodeApi } from "../transport/vscode-api";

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
}

export interface PrefsStore {
  load(): Partial<LayoutPrefs>;
  save(prefs: Partial<LayoutPrefs>): void;
}

const PREFS_KEY = "qdevbot.layout.v1";
const MIN_RATIO = 0.3;
const MAX_RATIO = 0.75;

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
