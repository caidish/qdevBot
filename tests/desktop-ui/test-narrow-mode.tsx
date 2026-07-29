// @vitest-environment jsdom
/**
 * NARROW-* single-panel mode tests: measured entry/exit around the 900px
 * threshold, hidden (0-width) handling, shared safety controls on every
 * panel, and bidirectional transitions. jsdom has no layout engine, so
 * width is driven through window.innerWidth (the documented fallback).
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../../desktop/webview/src/app/App";
import { DesktopStore, StoreProvider } from "../../desktop/webview/src/state/desktop-store";
import { createMemoryPrefsStore } from "../../desktop/webview/src/state/persistence";
import { DesktopClient } from "../../desktop/webview/src/transport/client";
import { MockTransport } from "../../desktop/webview/src/transport/mock";

let originalWidth = 0;

afterEach(() => {
  cleanup();
  Object.defineProperty(window, "innerWidth", { value: originalWidth, configurable: true, writable: true });
});

function setViewportWidth(width: number) {
  Object.defineProperty(window, "innerWidth", { value: width, configurable: true, writable: true });
  fireEvent(window, new Event("resize"));
}

async function renderWorkspace() {
  originalWidth = window.innerWidth;
  const transport = new MockTransport({ latency: 0 });
  const client = new DesktopClient(transport);
  const store = new DesktopStore(client, { prefs: createMemoryPrefsStore() });
  render(
    <StoreProvider value={store}>
      <App />
    </StoreProvider>,
  );
  await screen.findByTestId("agent-pane");
  return { store };
}

describe("NARROW: single-panel mode", () => {
  it("NARROW-1 unknown width (jsdom default) stays in the wide split layout", async () => {
    await renderWorkspace();
    expect(screen.getByTestId("split-divider")).toBeTruthy();
    expect(screen.queryByTestId("narrow-switcher")).toBeNull();
  });

  it("NARROW-2 below the threshold the switcher appears and safety controls stay mounted on every panel", async () => {
    const { store } = await renderWorkspace();
    setViewportWidth(600);
    await waitFor(() => {
      expect(store.getState().narrowMode).toBe(true);
    });
    expect(screen.getByTestId("narrow-switcher")).toBeTruthy();
    // Safety-critical: E-stop stays mounted on the Agent panel…
    expect(screen.getByTestId("exp-estop")).toBeTruthy();

    // …on the Notebook panel…
    fireEvent.click(screen.getByTestId("narrow-tab-notebook"));
    expect(await screen.findByTestId("notebook-pane")).toBeTruthy();
    expect(screen.getByTestId("exp-estop")).toBeTruthy();

    // …and on the Project panel.
    fireEvent.click(screen.getByTestId("narrow-tab-pm"));
    expect(await screen.findByTestId("project-manager")).toBeTruthy();
    expect(screen.getByTestId("exp-estop")).toBeTruthy();

    // Back to Agent.
    fireEvent.click(screen.getByTestId("narrow-tab-agent"));
    expect(await screen.findByTestId("agent-pane")).toBeTruthy();
  });

  it("NARROW-3 the 899/900 boundary is exact and bidirectional", async () => {
    const { store } = await renderWorkspace();
    setViewportWidth(899);
    await waitFor(() => expect(store.getState().narrowMode).toBe(true));
    setViewportWidth(900);
    await waitFor(() => expect(store.getState().narrowMode).toBe(false));
    expect(screen.getByTestId("split-divider")).toBeTruthy();
  });

  it("NARROW-4 wide → narrow → wide restores both layouts (1280→600→1280)", async () => {
    const { store } = await renderWorkspace();
    setViewportWidth(1280);
    await waitFor(() => expect(store.getState().narrowMode).toBe(false));
    expect(screen.getByTestId("split-divider")).toBeTruthy();

    setViewportWidth(600);
    await waitFor(() => expect(store.getState().narrowMode).toBe(true));
    expect(screen.queryByTestId("split-divider")).toBeNull();
    expect(screen.getByTestId("narrow-switcher")).toBeTruthy();

    setViewportWidth(1280);
    await waitFor(() => expect(store.getState().narrowMode).toBe(false));
    expect(screen.queryByTestId("narrow-switcher")).toBeNull();
    expect(screen.getByTestId("split-divider")).toBeTruthy();
  });

  it("NARROW-5 a hidden (0-width) container does not force a mode flip", async () => {
    const { store } = await renderWorkspace();
    // jsdom clientWidth is 0 → falls back to window.innerWidth (wide here).
    expect(store.getState().narrowMode).toBe(false);
    setViewportWidth(800);
    await waitFor(() => expect(store.getState().narrowMode).toBe(true));
    setViewportWidth(1024);
    await waitFor(() => expect(store.getState().narrowMode).toBe(false));
  });
});
