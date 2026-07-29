/**
 * NOTIF-* tests for host-native notification mapping (vscode-free) and
 * deep-link routing: curated families only, secret-free bodies, focus-aware
 * policy, and deep-link fan-out to webviews.
 */

import { describe, expect, it } from "vitest";
import {
  mapDesktopEventToNotification,
  shouldNotifyNatively,
} from "../../desktop/extension/src/notifications";
import { AdapterHub } from "../../desktop/extension/src/activation";
import { WebviewRouter } from "../../desktop/extension/src/webview-router";
import type { DesktopChildBridge } from "../../desktop/extension/src/child-bridge";

function envelope(eventType: string, payload: unknown, ids: Record<string, string | null> = {}) {
  return {
    eventType,
    projectId: ids.projectId ?? "proj-1",
    experimentId: ids.experimentId ?? "exp-1",
    sessionId: ids.sessionId ?? "sess-1",
    payload,
  };
}

describe("NOTIF: native notification mapping", () => {
  it("NOTIF-1 approval.pending maps to fixed safe copy and deep-link ids", () => {
    const spec = mapDesktopEventToNotification(
      envelope("approval.pending", { approvalId: "a1", summary: "Consent for sweep", sessionScopedAlwaysAllow: false }),
      { windowFocused: false },
    );
    expect(spec).toMatchObject({
      severity: "warning",
      body: "Open QDevBot to review the pending InstrMCP consent.",
      deepLink: { projectId: "proj-1", experimentId: "exp-1", sessionId: "sess-1" },
    });
  });

  it("NOTIF-2 measurement completion maps info, failure maps error", () => {
    expect(
      mapDesktopEventToNotification(
        envelope("measurement.progress", { measurementId: "vi-sweep", completed: 201, total: 201, status: "completed" }),
        { windowFocused: false },
      )?.severity,
    ).toBe("info");
    expect(
      mapDesktopEventToNotification(
        envelope("measurement.progress", { measurementId: "vi-sweep", completed: 40, total: 201, status: "failed" }),
        { windowFocused: false },
      )?.severity,
    ).toBe("error");
    // Progress updates are not native spam.
    expect(
      mapDesktopEventToNotification(
        envelope("measurement.progress", { measurementId: "vi-sweep", completed: 40, total: 201, status: "running" }),
        { windowFocused: false },
      ),
    ).toBeNull();
  });

  it("NOTIF-3 runtime failure and recovery use fixed product copy", () => {
    const failed = mapDesktopEventToNotification(
      envelope("runtime.failed", { component: "instrMCP", summary: "connection lost", recoverable: true }),
      { windowFocused: false },
    );
    expect(failed).toMatchObject({ severity: "error", title: "QDevBot: runtime failed" });
    const recovered = mapDesktopEventToNotification(
      envelope("runtime.recovered", { component: "instrMCP" }),
      { windowFocused: false },
    );
    expect(recovered?.severity).toBe("info");
  });

  it("NOTIF-4 safety lock exposes only a count of failed instruments", () => {
    const spec = mapDesktopEventToNotification(
      envelope("safety.locked", {
        operationId: "op-1",
        failedInstruments: ["nanonis"],
        lastReadings: { secret: "do-not-leak" },
        details: { huge: "x".repeat(500) },
      }),
      { windowFocused: false },
    );
    expect(spec?.severity).toBe("error");
    expect(spec?.body).toContain("1 instrument");
    expect(spec?.body).not.toContain("nanonis");
    expect(spec?.body).not.toContain("do-not-leak");
    expect(spec?.body).not.toContain("huge");
  });

  it("NOTIF-5 bodies never carry tokens, headers, or error dumps", () => {
    const spec = mapDesktopEventToNotification(
      envelope("runtime.failed", {
        component: "agent",
        summary: `provider returned 401 with token sk-abc${"x".repeat(300)}`,
      }),
      { windowFocused: false },
    );
    expect(spec!.body).not.toContain("sk-abc");
    expect(spec!.body).not.toContain("token");
  });

  it("NOTIF-6 focus policy: info suppressed when focused, error always surfaces", () => {
    const info = mapDesktopEventToNotification(
      envelope("runtime.recovered", { component: "instrMCP" }),
      { windowFocused: true },
    )!;
    expect(shouldNotifyNatively(info, { windowFocused: true })).toBe(false);
    expect(shouldNotifyNatively(info, { windowFocused: false })).toBe(true);
    const error = mapDesktopEventToNotification(
      envelope("runtime.failed", { component: "kernel", summary: "died" }),
      { windowFocused: true },
    )!;
    expect(shouldNotifyNatively(error, { windowFocused: true })).toBe(true);
    // Arbitrary app toasts always stay in-app, even when unfocused.
    expect(
      mapDesktopEventToNotification(envelope("notification", { severity: "error", title: "t", body: "b" }), {
        windowFocused: true,
      }),
    ).toBeNull();
    expect(
      mapDesktopEventToNotification(envelope("notification", { severity: "error", title: "t", body: "b" }), {
        windowFocused: false,
      }),
    ).toBeNull();
  });

  it("NOTIF-7 deep links fan out from the hub to every attached webview", () => {
    const posted: unknown[] = [];
    let receive: ((message: unknown) => void) | undefined;
    const router = new WebviewRouter({
      bridge: {} as DesktopChildBridge,
      webview: { postMessage: (m: unknown) => (posted.push(m), true), onDidReceiveMessage: (listener) => { receive = listener; } },
    });
    const hub = new AdapterHub({ spawnBridge: () => ({}) as DesktopChildBridge });
    hub.attach(router);
    hub.broadcastDeepLink({ experimentId: "exp-1", sessionId: "sess-1" });
    expect(posted).toEqual([]);
    receive?.({ channel: "webview-ready" });
    expect(posted[0]).toEqual({ channel: "deep-link", target: { experimentId: "exp-1", sessionId: "sess-1" } });
  });
});
