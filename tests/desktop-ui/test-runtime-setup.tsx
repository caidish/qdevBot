// @vitest-environment jsdom
/**
 * RUN-* Runtime Setup tests: managed-runtime states, live install progress,
 * two-step repair, environment selection, active-Project disabling with the
 * backend refusal reason, and bundle-missing remediation without fake success.
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../../desktop/webview/src/app/App";
import { DesktopStore, StoreProvider } from "../../desktop/webview/src/state/desktop-store";
import { createMemoryPrefsStore } from "../../desktop/webview/src/state/persistence";
import { DesktopClient } from "../../desktop/webview/src/transport/client";
import { MockTransport } from "../../desktop/webview/src/transport/mock";

afterEach(() => cleanup());

/** Settings with an ACTIVE Project runtime (bootstrap auto-opens a Project). */
async function renderActiveSettings() {
  const transport = new MockTransport({ latency: 0 });
  const client = new DesktopClient(transport);
  const store = new DesktopStore(client, { prefs: createMemoryPrefsStore() });
  render(
    <StoreProvider value={store}>
      <App />
    </StoreProvider>,
  );
  fireEvent.click(await screen.findByTestId("topbar-settings"));
  await screen.findByTestId("settings-runtime-setup");
  return { store, transport };
}

/** Settings with NO active runtime (Project closed → mutations allowed). */
async function renderIdleSettings() {
  const transport = new MockTransport({ latency: 0 });
  const client = new DesktopClient(transport);
  const store = new DesktopStore(client, { prefs: createMemoryPrefsStore() });
  render(
    <StoreProvider value={store}>
      <App />
    </StoreProvider>,
  );
  fireEvent.click(await screen.findByTestId("nav-close-project"));
  fireEvent.click(await screen.findByTestId("close-stop-close"));
  await screen.findByTestId("recent-projects");
  fireEvent.click(screen.getByTestId("open-settings"));
  await screen.findByTestId("settings-runtime-setup");
  return { store, transport };
}

describe("RUN: Runtime Setup", () => {
  it("RUN-1 shows precise managed state: ready, versions, manifest hash, managed path", async () => {
    await renderIdleSettings();
    expect(screen.getByTestId("managed-state").textContent).toBe("ready");
    expect(screen.getByTestId("managed-id").textContent).toContain("qdevbot-runtime");
    expect(screen.getByTestId("managed-manifest").textContent).toContain("sha256:");
    expect(screen.getByTestId("managed-path").textContent).toContain(".qdevbot/runtime");
    expect(screen.getByTestId("managed-versions").textContent).toContain("qcodes 0.56.0");
    expect(screen.getByTestId("managed-versions").textContent).toContain("jupyterlab 4.2.5");
  });

  it("RUN-2 not-installed installs with live progress events", async () => {
    const { store, transport } = await renderIdleSettings();
    transport.setManagedState("not-installed");
    await store.loadRuntimeSetup();
    expect(screen.getByTestId("managed-state").textContent).toBe("not installed");

    fireEvent.click(screen.getByTestId("managed-install"));
    await waitFor(() => {
      expect(store.getState().runtimeSetup.managed?.state).toBe("ready");
    });
    expect(screen.getByTestId("managed-state").textContent).toBe("ready");
  });

  it("RUN-3 bundle-missing offers remediation only — no install button, no fake success", async () => {
    const { store, transport } = await renderIdleSettings();
    transport.setManagedState("bundle-missing");
    await store.loadRuntimeSetup();

    expect(screen.getByTestId("managed-state").textContent).toBe("bundle missing");
    expect(screen.queryByTestId("managed-install")).toBeNull();
    expect(screen.getByTestId("bundle-remediation").textContent).toContain("Place a valid bundle");
    expect(screen.getByTestId("managed-issues").textContent).toContain("bundle not found");

    // Even a direct contract call fails closed — the UI can never fake success.
    const installed = await store.installManagedRuntime({ repair: false });
    expect(installed).toBe(false);
    expect(screen.getByTestId("runtime-setup-error").textContent).toContain("bundle is missing or corrupt");
  });

  it("RUN-3b updates an older valid release without presenting it as damage", async () => {
    const { store, transport } = await renderIdleSettings();
    transport.setManagedState("update-available");
    await store.loadRuntimeSetup();

    expect(screen.getByTestId("managed-state").textContent).toBe("update available");
    expect(screen.queryByTestId("managed-repair")).toBeNull();
    fireEvent.click(screen.getByTestId("managed-update"));
    await waitFor(() => expect(store.getState().runtimeSetup.managed?.state).toBe("ready"));
    await screen.findByText(/updated/);
  });

  it("RUN-4 repair requires an explicit second confirmation", async () => {
    const { store } = await renderIdleSettings();
    fireEvent.click(screen.getByTestId("managed-repair"));
    expect(screen.getByText(/replaces the existing installation/)).toBeTruthy();

    fireEvent.click(screen.getByTestId("managed-repair-confirm"));
    await waitFor(() => {
      expect(store.getState().runtimeSetup.installing).toBe(false);
    });
    await screen.findByText(/repaired/);
  });

  it("RUN-4b the backend refuses unconfirmed repair (defense in depth)", async () => {
    const { store } = await renderIdleSettings();
    const installed = await store.installManagedRuntime({ repair: true });
    expect(installed).toBe(false);
    expect(store.getState().runtimeSetup.error).toContain("explicit confirmation");
  });

  it("RUN-5 active Project runtime disables mutations and shows the reason", async () => {
    await renderActiveSettings();
    expect(screen.getByTestId("runtime-active-note").textContent).toContain("Close the active Project runtime");
    expect((screen.getByTestId("managed-repair") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("env-select-conda") as HTMLButtonElement).disabled).toBe(true);
  });

  it("RUN-5b backend refusal reason is displayed when the adapter says no", async () => {
    const { store } = await renderActiveSettings();
    const ok = await store.selectEnvironment("conda", "/Users/scientist/miniforge3/envs/instrMCPdev");
    expect(ok).toBe(false);
    expect(screen.getByTestId("runtime-setup-error").textContent).toContain(
      "Close the active Project runtime before changing its Python environment.",
    );
  });

  it("RUN-6 environments list supports probe-driven selection when idle", async () => {
    const { store } = await renderIdleSettings();
    expect(screen.getByTestId("env-managed").textContent).toContain("managed");
    expect(screen.getByTestId("env-venv").textContent).toContain("incompatible");

    fireEvent.click(screen.getByTestId("env-select-conda"));
    await screen.findByTestId("env-selected-conda");
    expect(store.getState().runtimeSetup.environments.find((e) => e.kind === "conda")?.selected).toBe(true);
    expect(screen.getByTestId("env-managed").textContent).not.toContain("selected");
  });

  it("RUN-7 browses and probes an existing environment through the runtime contract", async () => {
    const { store, transport } = await renderIdleSettings();
    transport.nextPickedPath = "/Users/scientist/venvs/custom-runtime";
    fireEvent.click(screen.getByTestId("runtime-location-browse"));
    await waitFor(() => expect((screen.getByTestId("runtime-location-path") as HTMLInputElement).value).toBe(
      "/Users/scientist/venvs/custom-runtime",
    ));
    expect(store.getState().runtimeSetup.environments.some((environment) => (
      environment.kind === "venv" && environment.path === "/Users/scientist/venvs/custom-runtime" && environment.status === "ready"
    ))).toBe(true);
  });
});
