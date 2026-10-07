// @vitest-environment jsdom
/**
 * BYOK Settings interaction tests: providers, model selection, thinking
 * effort persistence — all through config.get / config.saveProvider /
 * model.list. Mirrors the paid-E2E path: choose gpt-5.6-terra + xhigh in the
 * UI and have it persisted.
 */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../desktop/webview/src/app/App";
import { DesktopStore, StoreProvider } from "../../desktop/webview/src/state/desktop-store";
import { createMemoryPrefsStore } from "../../desktop/webview/src/state/persistence";
import { DesktopClient } from "../../desktop/webview/src/transport/client";
import { MockTransport } from "../../desktop/webview/src/transport/mock";
import { DESKTOP_SCHEMA_VERSION } from "../../src/desktop/contract";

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

  it("keeps an existing credential when only the provider model is changed", async () => {
    await renderSettings();
    fireEvent.click(screen.getByText("Edit"));
    fireEvent.change(screen.getByTestId("settings-model-select"), {
      target: { value: "anthropic/claude-opus-4-1" },
    });
    expect((screen.getByLabelText("API key") as HTMLInputElement).value).toBe("");

    fireEvent.click(screen.getByText("Save provider"));

    await waitFor(() => {
      expect(screen.getByTestId("settings-current").textContent).toContain("anthropic/claude-opus-4-1");
    });
    expect(screen.queryByTestId("settings-form-error")).toBeNull();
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
    transport.nextPickedPath = "C:\\Users\\release\\diagnostics";
    fireEvent.click(screen.getByTestId("diagnostics-export-browse"));
    await waitFor(() => expect((screen.getByTestId("diagnostics-export-path") as HTMLInputElement).value).toBe(
      "C:\\Users\\release\\diagnostics\\qdevbot-diagnostics.json.gz",
    ));
    fireEvent.change(await screen.findByTestId("diagnostics-export-path"), { target: { value: "/tmp/qdevbot-diagnostics.json.gz" } });
    fireEvent.click(screen.getByTestId("diagnostics-export"));
    const result = await screen.findByTestId("diagnostics-export-result");
    expect(result.textContent).toContain("/tmp/qdevbot-diagnostics.json.gz");
    expect(result.textContent).toContain("never uploaded");
  });

  it("SET-6 lists valid and invalid reviewed safety providers without presenting damaged packages as available", async () => {
    const providerRevision = "a".repeat(64);
    await renderSettings({
      safetyProviderPackages: [
        {
          providerId: "valid-local",
          providerRevision,
          implementationSha256: providerRevision,
          provenance: "station-owned-reviewed-package",
          packageRelativePath: `station-safety/providers/valid-local/${providerRevision}`,
          valid: true,
          activeResolvable: true,
          issues: [],
        },
        {
          providerId: "damaged-local",
          providerRevision: "b".repeat(64),
          implementationSha256: "b".repeat(64),
          provenance: "station-owned-reviewed-package",
          packageRelativePath: `station-safety/providers/damaged-local/${"b".repeat(64)}`,
          valid: false,
          activeResolvable: false,
          issues: ["Reviewed provider manifest is missing."],
        },
        {
          providerId: "inactive-local",
          providerRevision: "c".repeat(64),
          implementationSha256: "c".repeat(64),
          provenance: "station-owned-reviewed-package",
          packageRelativePath: `station-safety/providers/inactive-local/${"c".repeat(64)}`,
          valid: true,
          activeResolvable: false,
          issues: ["Runtime loader is unavailable."],
        },
        {
          providerId: "contradictory-local",
          providerRevision: "d".repeat(64),
          implementationSha256: "d".repeat(64),
          provenance: "station-owned-reviewed-package",
          packageRelativePath: `station-safety/providers/contradictory-local/${"d".repeat(64)}`,
          valid: false,
          activeResolvable: true,
          issues: ["Invalid package must fail closed."],
        },
      ],
    });

    expect((await screen.findByTestId(`safety-provider-valid-local-${providerRevision}`)).textContent).toContain("available");
    const damaged = screen.getByTestId(`safety-provider-damaged-local-${"b".repeat(64)}`);
    expect(damaged.textContent).toContain("invalid");
    expect(damaged.textContent).toContain("manifest is missing");
    expect(damaged.textContent).not.toContain("available");
    const inactive = screen.getByTestId(`safety-provider-inactive-local-${"c".repeat(64)}`);
    expect(inactive.textContent).toContain("valid · inactive");
    expect(inactive.textContent).toContain("Runtime loader is unavailable");
    const contradictory = screen.getByTestId(`safety-provider-contradictory-local-${"d".repeat(64)}`);
    expect(contradictory.textContent).toContain("invalid");
    expect(contradictory.textContent).not.toContain("available");
  });

  it("SET-7 browses, reviews without installation, then sends one literal confirmed install and refreshes the list", async () => {
    const { transport, store } = await renderSettings();
    const requestSpy = vi.spyOn(transport, "request");
    transport.nextPickedPath = "/Users/scientist/reviewed/safety-provider";

    fireEvent.click(screen.getByTestId("safety-provider-browse"));
    await waitFor(() => expect((screen.getByTestId("safety-provider-source-path") as HTMLInputElement).value)
      .toBe(transport.nextPickedPath));
    fireEvent.click(screen.getByTestId("safety-provider-review"));

    const review = await screen.findByTestId("safety-provider-review-result");
    expect(review.textContent).toContain("reviewed-local");
    expect(review.textContent).toContain("station-safety/providers/reviewed-local/");
    const exactReview = store.getState().safetyProviderPackages.review!;
    expect(review.textContent).toContain(exactReview.providerRevision);
    expect(review.textContent).toContain(exactReview.implementationSha256);
    expect(review.textContent).toContain(exactReview.source.manifestSha256);
    expect(review.textContent).toContain(exactReview.source.entrypointSha256);
    expect(review.textContent).toContain(exactReview.source.packageRealPath);
    expect(review.textContent).toContain(exactReview.provenance);
    expect(review.textContent).toContain(exactReview.entrypoint);
    expect(review.textContent).not.toContain(exactReview.reviewToken);
    expect((screen.getByTestId("safety-provider-install") as HTMLButtonElement).disabled).toBe(true);
    expect(requestSpy.mock.calls.filter(([request]) => request.method === "station.safetyProvider.package.install"))
      .toHaveLength(0);

    fireEvent.click(screen.getByTestId("safety-provider-confirm"));
    fireEvent.click(screen.getByTestId("safety-provider-install"));
    await waitFor(() => expect(store.getState().safetyProviderPackages.packages).toHaveLength(1));
    const installed = store.getState().safetyProviderPackages.packages[0]!;
    await screen.findByTestId(`safety-provider-reviewed-local-${installed?.providerRevision}`);

    const installCalls = requestSpy.mock.calls.filter(
      ([request]) => request.method === "station.safetyProvider.package.install",
    );
    expect(installCalls).toHaveLength(1);
    expect(installCalls[0]![0].payload).toEqual({
      reviewToken: expect.any(String),
      confirmed: true,
    });
    expect(store.getState().safetyProviderPackages.review).toBeNull();
    expect(store.getState().safetyProviderPackages.packages[0]?.activeResolvable).toBe(true);
  });

  it("SET-8 clears stale review confirmation when the selected package path changes", async () => {
    const { transport } = await renderSettings();
    const requestSpy = vi.spyOn(transport, "request");
    const source = screen.getByTestId("safety-provider-source-path");
    fireEvent.change(source, { target: { value: "/Users/scientist/reviewed/first" } });
    fireEvent.click(screen.getByTestId("safety-provider-review"));
    await screen.findByTestId("safety-provider-review-result");
    fireEvent.click(screen.getByTestId("safety-provider-confirm"));
    expect((screen.getByTestId("safety-provider-install") as HTMLButtonElement).disabled).toBe(false);

    fireEvent.change(source, { target: { value: "/Users/scientist/reviewed/second" } });
    expect(screen.queryByTestId("safety-provider-review-result")).toBeNull();
    expect(requestSpy.mock.calls.filter(([request]) => request.method === "station.safetyProvider.package.install"))
      .toHaveLength(0);
  });

  it("SET-9 consumes a failed install review and requires a fresh review", async () => {
    const { transport, store } = await renderSettings();
    transport.nextSafetyProviderInstallFailure = "Provider publication failed.";
    fireEvent.change(screen.getByTestId("safety-provider-source-path"), {
      target: { value: "/Users/scientist/reviewed/failing" },
    });
    fireEvent.click(screen.getByTestId("safety-provider-review"));
    await screen.findByTestId("safety-provider-review-result");
    fireEvent.click(screen.getByTestId("safety-provider-confirm"));
    fireEvent.click(screen.getByTestId("safety-provider-install"));

    const error = await screen.findByTestId("safety-provider-error");
    expect(error.textContent).toContain("Provider publication failed");
    expect(error.textContent).toContain("Review the package again");
    expect(store.getState().safetyProviderPackages.review).toBeNull();
    expect(screen.queryByTestId("safety-provider-install")).toBeNull();
  });

  it("SET-10 never restores a late review after the user clears it", async () => {
    const { transport, store } = await renderSettings();
    const originalRequest = transport.request.bind(transport);
    let release: (() => void) | null = null;
    vi.spyOn(transport, "request").mockImplementation((request) => {
      if (request.method !== "station.safetyProvider.package.review") return originalRequest(request);
      return new Promise((resolve) => {
        release = () => void originalRequest(request).then(resolve);
      });
    });
    fireEvent.change(screen.getByTestId("safety-provider-source-path"), {
      target: { value: "/Users/scientist/reviewed/slow" },
    });
    fireEvent.click(screen.getByTestId("safety-provider-review"));
    await waitFor(() => expect(store.getState().safetyProviderPackages.reviewing).toBe(true));
    store.clearSafetyProviderPackageReview();
    release?.();
    await waitFor(() => expect(store.getState().safetyProviderPackages.reviewing).toBe(false));
    expect(store.getState().safetyProviderPackages.review).toBeNull();
    expect(screen.queryByTestId("safety-provider-review-result")).toBeNull();
  });

  it("SET-11 disables installation when an initially valid review expires while Settings stays open", async () => {
    const { transport } = await renderSettings();
    const requestSpy = vi.spyOn(transport, "request");
    vi.useFakeTimers();
    try {
      transport.nextSafetyProviderReviewTtlMs = 1_000;
      fireEvent.change(screen.getByTestId("safety-provider-source-path"), {
        target: { value: "/Users/scientist/reviewed/expiring" },
      });
      await act(async () => {
        fireEvent.click(screen.getByTestId("safety-provider-review"));
        await Promise.resolve();
        await Promise.resolve();
      });
      fireEvent.click(screen.getByTestId("safety-provider-confirm"));
      expect((screen.getByTestId("safety-provider-install") as HTMLButtonElement).disabled).toBe(false);

      await act(async () => vi.advanceTimersByTimeAsync(1_001));
      expect(screen.getByText(/review expired/i)).toBeTruthy();
      expect((screen.getByTestId("safety-provider-install") as HTMLButtonElement).disabled).toBe(true);
      expect(requestSpy.mock.calls.filter(([request]) => request.method === "station.safetyProvider.package.install"))
        .toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("SET-12 keeps state unchanged when the native package picker is cancelled", async () => {
    const { transport, store } = await renderSettings();
    transport.nextPickedPath = null;
    fireEvent.change(screen.getByTestId("safety-provider-source-path"), {
      target: { value: "/Users/scientist/reviewed/typed" },
    });
    const before = store.getState().safetyProviderPackages;
    fireEvent.click(screen.getByTestId("safety-provider-browse"));
    await waitFor(() => expect((screen.getByTestId("safety-provider-source-path") as HTMLInputElement).value)
      .toBe("/Users/scientist/reviewed/typed"));
    expect(store.getState().safetyProviderPackages).toBe(before);
  });

  it("SET-12B fences path edits and review while the native picker is pending", async () => {
    const { transport } = await renderSettings();
    let resolvePicker: ((path: string | null) => void) | null = null;
    vi.spyOn(transport, "pickDirectory").mockReturnValue(new Promise((resolve) => {
      resolvePicker = resolve;
    }));
    fireEvent.click(screen.getByTestId("safety-provider-browse"));
    expect((screen.getByTestId("safety-provider-source-path") as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByTestId("safety-provider-browse") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("safety-provider-review") as HTMLButtonElement).disabled).toBe(true);

    await act(async () => resolvePicker?.(null));
    expect((screen.getByTestId("safety-provider-source-path") as HTMLInputElement).disabled).toBe(false);
    expect((screen.getByTestId("safety-provider-source-path") as HTMLInputElement).value).toBe("");
  });

  it("SET-13 refreshes explicitly and preserves the last good package list when revalidation fails", async () => {
    const revision = "e".repeat(64);
    const { transport } = await renderSettings({
      safetyProviderPackages: [{
        providerId: "retained-local",
        providerRevision: revision,
        implementationSha256: revision,
        provenance: "station-owned-reviewed-package",
        packageRelativePath: `station-safety/providers/retained-local/${revision}`,
        valid: true,
        activeResolvable: true,
        issues: [],
      }],
    });
    await screen.findByTestId(`safety-provider-retained-local-${revision}`);
    const requestSpy = vi.spyOn(transport, "request");
    transport.nextSafetyProviderListFailure = "Provider catalog changed while read.";
    fireEvent.click(screen.getByTestId("safety-provider-refresh"));

    expect((await screen.findByTestId("safety-provider-error")).textContent).toContain("changed while read");
    expect(screen.getByTestId(`safety-provider-retained-local-${revision}`)).toBeTruthy();
    expect(requestSpy.mock.calls.filter(([request]) => request.method === "station.safetyProvider.package.list"))
      .toHaveLength(1);
  });

  it("SET-14 discards the previous review and confirmation when a new review fails", async () => {
    const { transport, store } = await renderSettings();
    const source = screen.getByTestId("safety-provider-source-path");
    fireEvent.change(source, { target: { value: "/Users/scientist/reviewed/good" } });
    fireEvent.click(screen.getByTestId("safety-provider-review"));
    await screen.findByTestId("safety-provider-review-result");
    fireEvent.click(screen.getByTestId("safety-provider-confirm"));

    fireEvent.change(source, { target: { value: "/Users/scientist/reviewed/bad" } });
    transport.nextSafetyProviderReviewFailure = "Selected package permissions are unsafe.";
    fireEvent.click(screen.getByTestId("safety-provider-review"));
    expect((await screen.findByTestId("safety-provider-error")).textContent).toContain("permissions are unsafe");
    expect(store.getState().safetyProviderPackages.review).toBeNull();
    expect(screen.queryByTestId("safety-provider-confirm")).toBeNull();
  });

  it("SET-15 revalidates after a stale list resolves instead of losing a just-installed package", async () => {
    const { transport, store } = await renderSettings();
    await screen.findByTestId("safety-provider-empty");
    const originalRequest = transport.request.bind(transport);
    let listCalls = 0;
    let releaseStaleList: (() => void) | null = null;
    vi.spyOn(transport, "request").mockImplementation((request) => {
      if (request.method !== "station.safetyProvider.package.list") return originalRequest(request);
      listCalls += 1;
      if (listCalls !== 1) return originalRequest(request);
      return new Promise((resolve) => {
        releaseStaleList = () => resolve({
          schemaVersion: DESKTOP_SCHEMA_VERSION,
          requestId: request.requestId,
          sessionId: null,
          ok: true,
          payload: { packages: [] },
        });
      });
    });

    void store.loadSafetyProviderPackages(true);
    await waitFor(() => expect(store.getState().safetyProviderPackages.loading).toBe(true));
    fireEvent.change(screen.getByTestId("safety-provider-source-path"), {
      target: { value: "/Users/scientist/reviewed/concurrent" },
    });
    fireEvent.click(screen.getByTestId("safety-provider-review"));
    await screen.findByTestId("safety-provider-review-result");
    fireEvent.click(screen.getByTestId("safety-provider-confirm"));
    fireEvent.click(screen.getByTestId("safety-provider-install"));
    await waitFor(() => expect(store.getState().safetyProviderPackages.packages).toHaveLength(1));
    expect(store.getState().safetyProviderPackages.installing).toBe(false);

    releaseStaleList?.();
    await waitFor(() => expect(listCalls).toBe(2));
    await waitFor(() => expect(store.getState().safetyProviderPackages.packages).toHaveLength(1));
    expect(store.getState().safetyProviderPackages.packages[0]?.providerId).toBe("reviewed-local");
  });
});
