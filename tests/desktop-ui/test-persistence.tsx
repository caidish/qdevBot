// @vitest-environment jsdom
/**
 * PERSIST/SPLIT tests: preference sanitization, reload restore, corrupt
 * state fail-safe, the single VS Code API acquisition, and splitter keyboard
 * interaction — with an injected in-memory PrefsStore (no cross-test leaks).
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../desktop/webview/src/app/App";
import { DesktopStore, StoreProvider } from "../../desktop/webview/src/state/desktop-store";
import {
  createMemoryPrefsStore,
  sanitizeLayoutPrefs,
} from "../../desktop/webview/src/state/persistence";
import { DesktopClient } from "../../desktop/webview/src/transport/client";
import { MockTransport } from "../../desktop/webview/src/transport/mock";
import { getVsCodeApi, __resetVsCodeApiForTests } from "../../desktop/webview/src/transport/vscode-api";

afterEach(() => {
  cleanup();
  __resetVsCodeApiForTests();
  vi.unstubAllGlobals();
});

function memoryStore(initial = {}) {
  const transport = new MockTransport({ latency: 0 });
  const client = new DesktopClient(transport);
  const prefs = createMemoryPrefsStore(initial);
  const store = new DesktopStore(client, { prefs });
  return { store, prefs, client };
}

describe("PERSIST: layout preference sanitization and restore", () => {
  it("PERSIST-1 sanitizes out-of-range ratios, non-boolean flags, and corrupt windows", () => {
    const sanitized = sanitizeLayoutPrefs({
      splitRatio: 0.99, // clamped into [0.3, 0.75]
      rightCollapsed: "yes", // not a boolean → dropped
      sidebarCollapsed: true,
      windows: {
        instrument: { open: true, minimized: false, x: -50, y: 10, width: 99999, height: 20 },
        dashboard: "garbage",
      },
    });
    expect(sanitized.splitRatio).toBe(0.75);
    expect(sanitized.rightCollapsed).toBeUndefined();
    expect(sanitized.sidebarCollapsed).toBe(true);
    expect(sanitized.windows?.instrument).toMatchObject({ x: 0, y: 40, width: 1600, height: 200 });
    expect(sanitized.windows?.dashboard).toBeUndefined();
    expect(sanitizeLayoutPrefs("not json")).toEqual({});
    expect(sanitizeLayoutPrefs(null)).toEqual({});
  });

  it("PERSIST-2 persists and restores ratio, collapse, and window geometry across reloads", () => {
    const prefs = createMemoryPrefsStore();
    const transport = new MockTransport({ latency: 0 });
    const client = new DesktopClient(transport);

    const first = new DesktopStore(client, { prefs });
    first.setSplitRatio(0.5);
    first.toggleRightCollapsed();
    first.toggleSidebar();
    first.moveWindow("instrument", 222, 111);
    first.resizeWindow("dashboard", 700, 500);

    // Simulate a reload: a NEW store over the same prefs.
    const second = new DesktopStore(client, { prefs });
    expect(second.getState().splitRatio).toBe(0.5);
    expect(second.getState().rightCollapsed).toBe(true);
    expect(second.getState().sidebarCollapsed).toBe(true);
    expect(second.getState().windows.instrument).toMatchObject({ x: 222, y: 111 });
    expect(second.getState().windows.dashboard).toMatchObject({ width: 700, height: 500 });
  });

  it("PERSIST-6 windows saved on a big screen reopen inside a small viewport", () => {
    const saved = sanitizeLayoutPrefs(
      {
        windows: {
          instrument: { open: true, minimized: false, x: 2600, y: 1400, width: 1400, height: 900 },
        },
      },
      { width: 800, height: 600 },
    );
    const window = saved.windows!.instrument;
    // Title bar and an operable strip stay visible; size fits the viewport.
    expect(window.x).toBeLessThanOrEqual(800 - 80);
    expect(window.y).toBeLessThanOrEqual(600 - 60);
    expect(window.width).toBeLessThanOrEqual(800);
    expect(window.height).toBeLessThanOrEqual(600);
  });

  it("PERSIST-8 accepts only bounded, exact Station-model candidates and caps the draft set", () => {
    const candidate = {
      draftRevision: 3,
      attachmentBindings: [{
        attachmentId: "attachment-1",
        driverRevisionId: "1".repeat(64),
        sourceSha256: "2".repeat(64),
        sourceReviewId: "review-1",
      }],
      model: {
        schemaVersion: "qdevbot.station-yaml-builder/1",
        instruments: [{
          name: "dmm",
          driverRevisionId: "1".repeat(64),
          address: "USB0::1::INSTR",
          init: [{ name: "timeout", value: { kind: "number", value: 2 } }],
          parameters: [{ path: "voltage", label: "Voltage", unit: "V", limits: [-10, 10] }],
        }],
      },
    };
    const many = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`draft-${index}`, candidate]));
    const sanitized = sanitizeLayoutPrefs({ assistantModelsByDraft: many });
    expect(Object.keys(sanitized.assistantModelsByDraft ?? {})).toHaveLength(16);
    expect(sanitized.assistantModelsByDraft?.["draft-0"]).toEqual(candidate);
  });

  it("PERSIST-9 rejects malformed, oversized, credential-key, and credential-value model candidates", () => {
    const base = {
      draftRevision: 1,
      attachmentBindings: [{
        attachmentId: "attachment-1",
        driverRevisionId: "a".repeat(64),
        sourceSha256: "b".repeat(64),
        sourceReviewId: "review-1",
      }],
      model: {
        schemaVersion: "qdevbot.station-yaml-builder/1",
        instruments: [{
          name: "meter",
          driverRevisionId: "a".repeat(64),
          init: [{ name: "timeout", value: { kind: "number", value: 1 } }],
          parameters: [{ path: "voltage" }],
        }],
      },
    };
    const sanitizeOne = (value: unknown) =>
      sanitizeLayoutPrefs({ assistantModelsByDraft: { draft: value } }).assistantModelsByDraft?.draft;

    expect(sanitizeOne({ ...base, forged: true })).toBeUndefined();
    expect(sanitizeOne({
      ...base,
      model: { ...base.model, instruments: [{ ...base.model.instruments[0], label: "x" }] },
    })).toBeUndefined();
    expect(sanitizeOne({
      ...base,
      model: {
        ...base.model,
        instruments: [{
          ...base.model.instruments[0],
          init: [{ name: "api_key", value: { kind: "string", value: "not-even-a-real-key" } }],
        }],
      },
    })).toBeUndefined();
    expect(sanitizeOne({
      ...base,
      model: {
        ...base.model,
        instruments: [{
          ...base.model.instruments[0],
          init: [{ name: "timeout", value: { kind: "string", value: `sk-${"x".repeat(24)}` } }],
        }],
      },
    })).toBeUndefined();
    expect(sanitizeOne({
      ...base,
      model: {
        ...base.model,
        instruments: [{
          ...base.model.instruments[0],
          parameters: [{ path: "voltage", label: "x".repeat(140_000) }],
        }],
      },
    })).toBeUndefined();
  });

  it("PERSIST-3 corrupt stored state fails safe to defaults, never throws", () => {
    const prefs = createMemoryPrefsStore({ splitRatio: Number.NaN, windows: { instrument: { x: "bad" } } as never });
    const store = new DesktopStore(new DesktopClient(new MockTransport({ latency: 0 })), { prefs });
    expect(store.getState().splitRatio).toBe(0.62); // default
    expect(store.getState().windows.instrument.x).toBe(80); // default
  });

  it("PERSIST-4 the VS Code API is acquired exactly once across consumers", () => {
    const api = { postMessage: vi.fn(), getState: vi.fn(() => ({})), setState: vi.fn() };
    const acquire = vi.fn(() => api);
    vi.stubGlobal("acquireVsCodeApi", acquire);
    expect(getVsCodeApi()).toBe(api);
    expect(getVsCodeApi()).toBe(api);
    expect(acquire).toHaveBeenCalledTimes(1);
    __resetVsCodeApiForTests();
    expect(getVsCodeApi()).toBe(api);
    expect(acquire).toHaveBeenCalledTimes(2);
  });

  it("PERSIST-5 acquisition failure fails loudly — never a silent mock fallback", () => {
    __resetVsCodeApiForTests();
    vi.stubGlobal("acquireVsCodeApi", () => {
      throw new Error("An object can only be acquired once");
    });
    expect(() => getVsCodeApi()).toThrow("only be acquired once");
    // And with no API present at all, null is the honest answer.
    vi.unstubAllGlobals();
    __resetVsCodeApiForTests();
    expect(getVsCodeApi()).toBeNull();
  });
});

describe("SPLIT: splitter keyboard and collapse behavior", () => {
  it("SPLIT-1 divider adjusts by keyboard with separator semantics and toggles collapse", async () => {
    const { store } = memoryStore();
    render(
      <StoreProvider value={store}>
        <App />
      </StoreProvider>,
    );
    await screen.findByTestId("agent-pane");

    const toggle = screen.getByTestId("split-toggle");
    const notebook = screen.getByTestId("notebook-pane");
    expect(Boolean(toggle.compareDocumentPosition(notebook) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);

    const divider = screen.getByTestId("split-divider");
    expect(divider.getAttribute("role")).toBe("separator");
    expect(divider.getAttribute("aria-orientation")).toBe("vertical");

    const before = store.getState().splitRatio;
    fireEvent.keyDown(divider, { key: "ArrowRight" });
    expect(store.getState().splitRatio).toBeCloseTo(before + 0.02, 5);
    fireEvent.keyDown(divider, { key: "Home" });
    expect(store.getState().splitRatio).toBe(0.3);

    fireEvent.keyDown(divider, { key: "Enter" });
    await waitFor(() => {
      expect(store.getState().rightCollapsed).toBe(true);
    });
    // Collapsed: no focusable separator remains — only the restore control.
    expect(screen.queryByTestId("split-divider")).toBeNull();
    expect(screen.queryByRole("separator")).toBeNull();
    expect(screen.getByTestId("split-toggle").getAttribute("aria-label")).toContain("Restore");
    fireEvent.click(screen.getByTestId("split-toggle"));
    expect(store.getState().rightCollapsed).toBe(false);
    await screen.findByTestId("split-divider");
  });

  it("SPLIT-2 pointercancel releases the drag state", async () => {
    const { store } = memoryStore();
    render(
      <StoreProvider value={store}>
        <App />
      </StoreProvider>,
    );
    await screen.findByTestId("agent-pane");
    const divider = screen.getByTestId("split-divider");

    fireEvent.pointerDown(divider, { clientX: 600 });
    fireEvent.pointerMove(divider, { clientX: 500 });
    const dragged = store.getState().splitRatio;
    fireEvent.pointerCancel(divider);
    // After cancel, further moves do nothing (drag state was released).
    fireEvent.pointerMove(divider, { clientX: 100 });
    expect(store.getState().splitRatio).toBe(dragged);
  });
});

describe("SPLIT-3: focus follows the collapse transition, never the mount", () => {
  it("initial mount keeps focus put; collapse moves it to Restore; restore returns it", async () => {
    const { store } = memoryStore();
    render(
      <StoreProvider value={store}>
        <App />
      </StoreProvider>,
    );
    await screen.findByTestId("agent-pane");

    // Mount: focus is NOT stolen onto the divider.
    expect(document.activeElement).not.toBe(screen.getByTestId("split-divider"));

    const divider = screen.getByTestId("split-divider") as HTMLElement;
    divider.focus();
    fireEvent.keyDown(divider, { key: "Enter" });
    await waitFor(() => expect(store.getState().rightCollapsed).toBe(true));
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByTestId("split-toggle"));
    });

    fireEvent.click(screen.getByTestId("split-toggle"));
    await waitFor(() => expect(store.getState().rightCollapsed).toBe(false));
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByTestId("split-divider"));
    });
  });
});

describe("PERSIST-7: reclamp keeps every window inside the viewport, closed ones included", () => {
  it("closed window off-screen on a big display reopens inside the small one", () => {
    const prefs = createMemoryPrefsStore();
    const client = new DesktopClient(new MockTransport({ latency: 0 }));
    const store = new DesktopStore(client, { prefs });

    // Big screen: place and close a window far right.
    store.moveWindow("instrument", 2600, 300);
    store.closeWindow("instrument");
    // Shrink: reclamp must fix closed geometry too.
    store.reclampWindows({ width: 800, height: 600 });
    const clamped = store.getState().windows.instrument;
    expect(clamped.x + clamped.width).toBeLessThanOrEqual(800);
    // Reopen: still inside.
    store.toggleWindow("instrument");
    const reopened = store.getState().windows.instrument;
    expect(reopened.open).toBe(true);
    expect(reopened.x + reopened.width).toBeLessThanOrEqual(800);
  });
});
