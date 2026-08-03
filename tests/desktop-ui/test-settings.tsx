// @vitest-environment jsdom
/**
 * BYOK Settings interaction tests: providers, model selection, thinking
 * effort persistence — all through config.get / config.saveProvider /
 * model.list. Mirrors the paid-E2E path: choose gpt-5.6-terra + xhigh in the
 * UI and have it persisted.
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../../desktop/webview/src/app/App";
import { DesktopStore, StoreProvider } from "../../desktop/webview/src/state/desktop-store";
import { createMemoryPrefsStore } from "../../desktop/webview/src/state/persistence";
import { DesktopClient } from "../../desktop/webview/src/transport/client";
import { MockTransport } from "../../desktop/webview/src/transport/mock";

afterEach(() => cleanup());

async function renderSettings(options: ConstructorParameters<typeof MockTransport>[0] = {}) {
  const transport = new MockTransport({ latency: 0, ...options });
  const client = new DesktopClient(transport);
  const store = new DesktopStore(client, { prefs: createMemoryPrefsStore() });
  render(
    <StoreProvider value={store}>
      <App />
    </StoreProvider>,
  );
  // Launch restore lands in the workspace; open Settings from the topbar.
  fireEvent.click(await screen.findByTestId("topbar-settings"));
  await screen.findByTestId("save-provider-form");
  return { store, transport, client };
}

describe("Settings (BYOK)", () => {
  it("loads configured providers, default model, and thinking level from config.get", async () => {
    await renderSettings();
    expect(screen.getByTestId("provider-anthropic").textContent).toContain("stored");
    expect(screen.getByTestId("settings-current").textContent).toContain("anthropic/claude-sonnet-4");
    expect(screen.getByTestId("settings-current").textContent).toContain("medium");
  });

  it("lists models from model.list including gpt-5.6-terra", async () => {
    await renderSettings();
    const options = screen.getByTestId("settings-model-options").querySelectorAll("option");
    expect([...options].some((option) => option.value === "openai/gpt-5.6-terra")).toBe(true);
  });

  it("allows the first provider to use a custom model when the catalog is empty", async () => {
    await renderSettings({ models: [] });
    fireEvent.change(screen.getByLabelText("Provider"), { target: { value: "compatible" } });
    fireEvent.change(screen.getByLabelText("API key"), { target: { value: "sk-compatible" } });
    fireEvent.change(screen.getByTestId("settings-model-select"), { target: { value: "compatible/custom-model" } });
    fireEvent.click(screen.getByText("Save provider"));
    await screen.findByTestId("provider-compatible");
    expect(screen.getByTestId("settings-current").textContent).toContain("compatible/custom-model");
  });

  it("persists provider + gpt-5.6-terra + xhigh through config.saveProvider", async () => {
    await renderSettings();

    // Select the model from the UI; provider is filled from the selection.
    fireEvent.change(screen.getByTestId("settings-model-select"), {
      target: { value: "openai/gpt-5.6-terra" },
    });
    expect((screen.getByLabelText("Provider") as HTMLInputElement).value).toBe("openai");

    fireEvent.change(screen.getByLabelText("API key"), { target: { value: "sk-terra-key" } });
    fireEvent.change(screen.getByTestId("settings-effort-select"), { target: { value: "xhigh" } });
    fireEvent.click(screen.getByText("Save provider"));

    // After save, config is reloaded and the summary shows the persisted values.
    await screen.findByTestId("provider-openai");
    expect(screen.getByTestId("settings-current").textContent).toContain("openai/gpt-5.6-terra");
    expect(screen.getByTestId("settings-current").textContent).toContain("xhigh");
  });

  it("validates required fields before calling the backend", async () => {
    await renderSettings();
    fireEvent.click(screen.getByText("Save provider"));
    await screen.findByTestId("settings-form-error");
    expect(screen.getByTestId("settings-form-error").textContent).toContain("required");
  });
});

describe("SET: Settings information architecture", () => {
  it("SET-1 verify checks the provider through config.verifyProvider", async () => {
    await renderSettings();
    fireEvent.click(screen.getByTestId("verify-anthropic"));
    await screen.findByText(/credential accepted/i);
  });

  it("SET-4 remove requires an explicit second confirm and then persists", async () => {
    const { store } = await renderSettings();
    expect(store.getState().settings.providers.some((p) => p.provider === "anthropic")).toBe(true);
    fireEvent.click(screen.getByTestId("remove-anthropic"));
    fireEvent.click(await screen.findByTestId("remove-confirm-anthropic"));
    await screen.findByTestId("toast-info");
    expect(store.getState().settings.providers.some((p) => p.provider === "anthropic")).toBe(false);
  });

  it("SET-2 edit fills the form without echoing the stored key", async () => {
    await renderSettings();
    fireEvent.click(screen.getByText("Edit"));
    expect((screen.getByLabelText("Provider") as HTMLInputElement).value).toBe("anthropic");
    expect((screen.getByLabelText("Base URL") as HTMLInputElement).value).toContain("anthropic");
    // Credentials are never echoed back.
    expect((screen.getByLabelText("API key") as HTMLInputElement).value).toBe("");
  });

  it("SET-3 runtime setup, InstrMCP diagnostics, and privacy sections render real data", async () => {
    await renderSettings();
    expect(screen.getByTestId("managed-state").textContent).toBe("ready");
    expect(screen.getByTestId("managed-versions").textContent).toContain("qcodes 0.56.0");
    expect(screen.getByTestId("env-managed").textContent).toContain("managed");
    expect(screen.getByTestId("settings-station-station-sim-01").textContent).toContain("simulated");
    expect(screen.getByTestId("settings-station-station-sim-01").textContent).toContain("ready");
    expect(screen.getByTestId("settings-diagnostics").textContent).toContain("no telemetry");
    expect(screen.getByTestId("settings-schema-version").textContent).toContain("1.0.0");
    expect((await screen.findByTestId("instrmcp-config")).textContent).toContain("connected");
    expect((await screen.findByTestId("diagnostics-codeoss-revision")).textContent).toContain("fabdb6a");
  });

  it("SET-4 controls InstrMCP tool and parameter visibility through the real contract", async () => {
    const { store } = await renderSettings();
    const tool = await screen.findByTestId("instrmcp-tool-get_parameter") as HTMLInputElement;
    expect(tool.checked).toBe(true);
    fireEvent.click(tool);
    await waitFor(() => expect(store.getState().instrMcpConfig.config?.tools.find((item) => item.name === "get_parameter")?.enabled).toBe(false));

    const parameter = screen.getByTestId("instrmcp-param-vi-mapper-field_T") as HTMLInputElement;
    expect(parameter.checked).toBe(true);
    fireEvent.click(parameter);
    await waitFor(() => expect(store.getState().instrMcpConfig.config?.paramFilter.drivers["qcodes.instrument_drivers.mock.MockParabola"]?.hidden).toContain("field_T"));
  });

  it("SET-5 exports a local-only diagnostics bundle with explicit destination", async () => {
    const { transport } = await renderSettings();
    transport.nextPickedPath = "/tmp/qdevbot-diagnostics";
    fireEvent.click(screen.getByTestId("diagnostics-export-browse"));
    await waitFor(() => expect((screen.getByTestId("diagnostics-export-path") as HTMLInputElement).value).toBe(
      "/tmp/qdevbot-diagnostics/qdevbot-diagnostics.json.gz",
    ));
    fireEvent.change(await screen.findByTestId("diagnostics-export-path"), { target: { value: "/tmp/qdevbot-diagnostics.json.gz" } });
    fireEvent.click(screen.getByTestId("diagnostics-export"));
    const result = await screen.findByTestId("diagnostics-export-result");
    expect(result.textContent).toContain("/tmp/qdevbot-diagnostics.json.gz");
    expect(result.textContent).toContain("never uploaded");
  });
});
