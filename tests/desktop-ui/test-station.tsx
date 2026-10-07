// @vitest-environment jsdom
/**
 * STA component tests (UI-only mock): Builder renders the real catalog shape
 * (source identity, verified drivers, safety policy), the validate → create
 * flow with TOCTOU guard, and per-field issues. Real validation proof lives
 * in test-adapter-integration.ts — never here.
 */

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../../desktop/webview/src/app/App";
import { DesktopStore, StoreProvider } from "../../desktop/webview/src/state/desktop-store";
import { createMemoryPrefsStore } from "../../desktop/webview/src/state/persistence";
import { DesktopClient } from "../../desktop/webview/src/transport/client";
import { fixtureStationCatalog } from "../../desktop/webview/src/transport/fixtures";
import { MockTransport } from "../../desktop/webview/src/transport/mock";
import type { DesktopStationAssistantCatalog } from "../../src/desktop/contract";

afterEach(() => cleanup());

async function renderBuilder(stationCatalog?: DesktopStationAssistantCatalog) {
  const transport = new MockTransport({ latency: 0, stationCatalog });
  const client = new DesktopClient(transport);
  const store = new DesktopStore(client, { prefs: createMemoryPrefsStore() });
  render(
    <StoreProvider value={store}>
      <App />
    </StoreProvider>,
  );
  await screen.findByTestId("agent-pane");
  fireEvent.click(screen.getByTestId("nav-home"));
  await screen.findByTestId("recent-projects");
  fireEvent.click(screen.getByTestId("action-stations"));
  const panel = await screen.findByTestId("welcome-stations");
  fireEvent.click(within(panel).getByText("Advanced: raw Station YAML"));
  const builder = await within(panel).findByTestId("station-builder");
  return { store, panel, builder };
}

describe("STA: Station Builder (component, UI-only mock)", () => {
  it("STA-1 shows the real catalog identity: revision, schema, verified drivers, safety policy", async () => {
    const { builder } = await renderBuilder();
    const source = await within(builder).findByTestId("builder-source");
    expect(source.textContent).toContain("instrMCP:origin/main@7f5d854");
    expect(within(builder).getByTestId("builder-source-hash").textContent).toBe("e09aa4f05e73");
    expect(within(builder).getByTestId("builder-schema").textContent).toContain("schema.json");
    expect(within(builder).getByTestId("builder-drivers").textContent).toContain("mock_dac1");
    expect(within(builder).getByTestId("builder-policy").textContent).toContain("initial_value");

    // The draft is pre-filled from the SAFE starter — no implicit hardware writes.
    const yaml = within(builder).getByTestId("builder-yaml") as HTMLTextAreaElement;
    expect(yaml.value).toContain("my_dac");
    expect(yaml.value).not.toMatch(/initial_value:\s*\d/);

    // Canonical example is available read-only and clearly marked as hardware-writing.
    fireEvent.click(within(builder).getByTestId("builder-show-canonical"));
    expect(within(builder).getByTestId("builder-canonical").textContent).toContain("initial_value");
  });

  it("STA-1b labels the bundled audited fallback without implying a live local ref", async () => {
    const stationCatalog = fixtureStationCatalog();
    stationCatalog.source = {
      ...stationCatalog.source,
      sourceKind: "bundled-fallback",
      repositoryPath: "bundled:instrMCP",
      fallbackReason: "The pinned local Git object was unavailable or untrusted.",
    };
    const { builder } = await renderBuilder(stationCatalog);

    expect(within(builder).getByTestId("builder-revision").textContent).toBe("Bundled audited snapshot@7f5d854");
    expect(within(builder).getByTestId("builder-source-fallback").textContent).toContain("unavailable or untrusted");
  });

  it("STA-2 validate reports per-field issues for an invalid draft", async () => {
    const { builder } = await renderBuilder();
    await within(builder).findByTestId("builder-source");
    fireEvent.change(within(builder).getByTestId("builder-name"), { target: { value: "Broken Station" } });
    fireEvent.change(within(builder).getByTestId("builder-yaml"), { target: { value: "instruments: {}\n" } });
    fireEvent.click(within(builder).getByTestId("builder-validate"));

    const validation = await within(builder).findByTestId("builder-validation");
    expect(within(validation).getByTestId("builder-issues").textContent).toContain("NO_INSTRUMENTS");
    expect(within(validation).getByTestId("builder-importable").textContent).toBe("not importable");
    expect((within(builder).getByTestId("builder-create") as HTMLButtonElement).disabled).toBe(true);
    expect(within(validation).getByTestId("builder-noexec").textContent).toContain("no user driver code was executed");
  });

  it("STA-3 validate → create persists the Station and editing re-invalidates (TOCTOU)", async () => {
    const { store, builder } = await renderBuilder();
    await within(builder).findByTestId("builder-source");
    fireEvent.change(within(builder).getByTestId("builder-name"), { target: { value: "Lab Station" } });
    fireEvent.click(within(builder).getByTestId("builder-validate"));

    await within(builder).findByTestId("builder-importable");
    expect(within(builder).getByTestId("builder-readiness").textContent).toBe("missing-safety");
    expect(within(builder).getByTestId("builder-hash").textContent).toContain("hash");

    // Editing after validation clears the validation (must re-validate).
    fireEvent.change(within(builder).getByTestId("builder-yaml"), {
      target: { value: "instruments:\n  my_dac:\n    type: qcodes.instrument_drivers.mock_instruments.MockDAC\n" },
    });
    expect(store.getState().assistant.validation).toBeNull();

    fireEvent.click(within(builder).getByTestId("builder-validate"));
    await within(builder).findByTestId("builder-importable");
    fireEvent.click(within(builder).getByTestId("builder-create"));

    await screen.findByTestId("toast-success");
    expect(store.getState().stations.some((station) => station.name === "Lab Station")).toBe(true);
  });
});
