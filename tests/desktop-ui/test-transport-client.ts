/**
 * Unit tests for the typed webview client and the UI-only mock transport.
 * The mock's advertised capabilities and the mirrored schema version are
 * pinned against the real backend contract — never hard-coded counts.
 */

import { describe, expect, it } from "vitest";
import {
  DESKTOP_ADAPTER_CAPABILITIES,
  DESKTOP_SCHEMA_VERSION,
  type DesktopEvent,
  type DesktopRequest,
  type DesktopResponse,
} from "../../src/desktop/contract.js";
import { DesktopClient, DesktopRequestError } from "../../desktop/webview/src/transport/client";
import { ADAPTER_CAPABILITIES, fixtureStationHealth } from "../../desktop/webview/src/transport/fixtures";
import { MockTransport } from "../../desktop/webview/src/transport/mock";
import { DESKTOP_SCHEMA_VERSION as WEBVIEW_SCHEMA_VERSION } from "../../desktop/webview/src/transport/types";

/** Capturing fake transport: records requests, returns scripted responses. */
function fakeTransport(handler: (request: DesktopRequest) => DesktopResponse) {
  const sent: DesktopRequest[] = [];
  const listeners = new Set<(event: DesktopEvent) => void>();
  return {
    sent,
    listeners,
    transport: {
      request: async (request: DesktopRequest) => {
        sent.push(request);
        return handler(request);
      },
      onEvent(listener: (event: DesktopEvent) => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  };
}

function okResponse(request: DesktopRequest, payload: unknown): DesktopResponse {
  return {
    schemaVersion: DESKTOP_SCHEMA_VERSION,
    requestId: request.requestId,
    sessionId: null,
    ok: true,
    payload: payload as DesktopResponse["payload"],
  };
}

describe("webview schema mirror", () => {
  it("matches the backend contract schema version", () => {
    expect(WEBVIEW_SCHEMA_VERSION).toBe(DESKTOP_SCHEMA_VERSION);
  });
});

describe("mock capabilities", () => {
  it("advertise a subset of the adapter's real capability set", () => {
    const advertised = new Set(ADAPTER_CAPABILITIES);
    const real = new Set(DESKTOP_ADAPTER_CAPABILITIES);
    for (const method of advertised) {
      expect(real.has(method), `mock advertises unhandled-by-adapter method: ${method}`).toBe(true);
    }
  });

  it("initialize advertises exactly what the mock handles", async () => {
    const mock = new MockTransport({ latency: 0 });
    const client = new DesktopClient(mock);
    const init = await client.call("initialize", { projectPath: "/tmp/fixture" });
    expect(new Set(init.capabilities)).toEqual(new Set(ADAPTER_CAPABILITIES));
  });

  it("never advertises a method it cannot answer (probe every advertised method)", async () => {
    const mock = new MockTransport({ latency: 0 });
    for (const method of ADAPTER_CAPABILITIES) {
      const response = await mock.request({
        schemaVersion: DESKTOP_SCHEMA_VERSION,
        requestId: `probe-${method}`,
        sessionId: null,
        method,
        payload: PROBE_PAYLOADS[method] ?? {},
      } as never);
      expect(
        (response as { error?: { code?: string } }).error?.code,
        `mock advertises but does not handle: ${method}`,
      ).not.toBe("NOT_IMPLEMENTED");
    }
  });
});

/** Minimal payloads so probes exercise the handler, not a schema failure. */
const PROBE_PAYLOADS: Record<string, unknown> = {
  initialize: { projectPath: "/tmp/fixture" },
  prompt: { text: "probe" },
  complete: { text: "/", cursor: 1 },
  "session.resume": { sessionRef: "x", sourceSessionId: "x", projectPath: "/tmp/fixture", experimentId: "x", stationHealth: fixtureStationHealth() },
  "project.create": { path: "/tmp/fixture", name: "probe" },
  "project.open": { path: "/tmp/fixture" },
  "project.close": { projectId: "proj-fixture-0001" },
  "experiment.create": { projectId: "proj-fixture-0001", name: "probe" },
  "experiment.start": {
    projectId: "proj-fixture-0001",
    experimentId: "squid-tip-vi-sweep-a1b2c3d4",
    kernelMode: "analysis",
    model: "anthropic/claude-sonnet-4",
    thinkingLevel: "medium",
  },
  "experiment.stop": { projectId: "proj-fixture-0001", experimentId: "squid-tip-vi-sweep-a1b2c3d4" },
  "experiment.stop.preview": { projectId: "proj-fixture-0001", experimentId: "squid-tip-vi-sweep-a1b2c3d4" },
  "experiment.emergencyStop": { projectId: "proj-fixture-0001", experimentId: "squid-tip-vi-sweep-a1b2c3d4" },
  "runtime.status": { projectId: "proj-fixture-0001" },
  "runtime.recover": { projectId: "proj-fixture-0001", experimentId: "squid-tip-vi-sweep-a1b2c3d4", component: "kernel" },
  "safety.status": { projectId: "proj-fixture-0001" },
  "safety.resolve": { projectId: "proj-fixture-0001", experimentId: "squid-tip-vi-sweep-a1b2c3d4", confirmVerifiedRecovery: true },
  "runtime.environment.probe": { kind: "venv", path: "/tmp/env" },
  "runtime.environment.select": { kind: "venv", path: "/tmp/env" },
  "station.safetyProvider.package.review": { sourcePath: "/tmp/reviewed-provider" },
  "station.safetyProvider.package.install": { reviewToken: "probe-token", confirmed: true },
  "station.import": { sourcePath: "/tmp/station.yaml" },
  "station.endpoint.add": { name: "probe", endpoint: { url: "http://127.0.0.1:3000", transport: "http", local: false } },
  "station.health": { projectId: "proj-fixture-0001", stationId: "station-sim-01", allowIdentityQueries: false },
  "station.draft.validate": { name: "probe", stationYaml: "instruments: {}\n" },
  "station.create": { name: "probe", stationYaml: "instruments: {}\n", validatedHash: "x" },
  "station.resource.identityQuery": { discoveryId: "d", resourceId: "r", confirmed: true },
  "station.connectivity.review": { stationId: `qdst_${"a".repeat(64)}`, stationRevisionId: "a".repeat(64), driverRevisionId: "b".repeat(64) },
  "station.connectivity.confirm": {
    stationId: `qdst_${"a".repeat(64)}`,
    stationRevisionId: "a".repeat(64),
    driverRevisionId: "b".repeat(64),
    confirmationToken: `qdsct1_${"A".repeat(43)}`,
    confirmed: true,
  },
  "notebook.summary": { projectId: "proj-fixture-0001", experimentId: "squid-tip-vi-sweep-a1b2c3d4" },
  "project.files.list": { projectId: "proj-fixture-0001" },
  "project.files.read": { projectId: "proj-fixture-0001", relativePath: "readme.md" },
  "dashboard.layout.get": { projectId: "proj-fixture-0001", experimentId: "squid-tip-vi-sweep-a1b2c3d4" },
  "dashboard.layout.save": {
    projectId: "proj-fixture-0001",
    experimentId: "squid-tip-vi-sweep-a1b2c3d4",
    layout: { experimentId: "squid-tip-vi-sweep-a1b2c3d4", name: "probe", cards: [], updatedAt: new Date().toISOString() },
  },
  "config.saveProvider": { provider: "probe", apiKey: "sk-probe", defaultModel: "probe-model" },
  "config.verifyProvider": { provider: "anthropic" },
  "config.removeProvider": { provider: "probe", confirm: true },
  "model.list": {},
  "audit.list": { projectId: "proj-fixture-0001", experimentId: "squid-tip-vi-sweep-a1b2c3d4" },
};

describe("DesktopClient", () => {
  it("builds contract envelopes and unwraps typed payloads", async () => {
    const { sent, transport } = fakeTransport((request) =>
      okResponse(request, { candidates: [{ value: "/goal", description: "Goal mode" }] }),
    );
    const client = new DesktopClient(transport);
    const result = await client.call("complete", { text: "/go", cursor: 3 });

    expect(result.candidates[0]?.value).toBe("/goal");
    expect(sent).toHaveLength(1);
    const envelope = sent[0]!;
    expect(envelope.schemaVersion).toBe(DESKTOP_SCHEMA_VERSION);
    expect(envelope.method).toBe("complete");
    expect(envelope.payload).toEqual({ text: "/go", cursor: 3 });
    expect(envelope.requestId).toMatch(/^wv-\d+$/);
  });

  it("normalizes optional undefined fields to the JSON wire shape before reaching any transport", async () => {
    const { sent, transport } = fakeTransport((request) => okResponse(request, { station: {} }));
    const client = new DesktopClient(transport);

    await client.call("station.endpoint.add", {
      name: "Remote Station",
      endpoint: {
        url: "http://192.168.1.20:3000",
        transport: "http",
        local: false,
        headers: undefined,
      },
    });

    expect(sent[0]?.payload).toEqual({
      name: "Remote Station",
      endpoint: {
        url: "http://192.168.1.20:3000",
        transport: "http",
        local: false,
      },
    });
  });

  it("throws DesktopRequestError with code and recoverability on error envelopes", async () => {
    const { transport } = fakeTransport((request) => ({
      schemaVersion: DESKTOP_SCHEMA_VERSION,
      requestId: request.requestId,
      sessionId: null,
      ok: false,
      error: { code: "NOT_IMPLEMENTED", message: "nope", recoverable: true },
    }));
    const client = new DesktopClient(transport);

    const failure = await client.call("runtime.recover", { projectId: "p", experimentId: "e", component: "kernel" }).catch((e) => e);
    expect(failure).toBeInstanceOf(DesktopRequestError);
    expect(failure.code).toBe("NOT_IMPLEMENTED");
    expect(failure.recoverable).toBe(true);
  });

  it("routes events to typed subscribers and never lets events steer the session target", async () => {
    const { listeners, transport } = fakeTransport((request) => okResponse(request, {}));
    const client = new DesktopClient(transport);
    const seen: string[] = [];
    client.on("agent.message.delta", (payload) => seen.push(payload.text));

    const make = (eventType: string, payload: unknown): DesktopEvent => ({
      schemaVersion: DESKTOP_SCHEMA_VERSION,
      eventId: "e1",
      requestId: null,
      sessionId: "s1",
      projectId: null,
      experimentId: null,
      eventType: eventType as DesktopEvent["eventType"],
      occurredAt: new Date().toISOString(),
      payload: payload as DesktopEvent["payload"],
    });
    for (const listener of listeners) listener(make("agent.thinking.delta", { text: "hmm" }));
    for (const listener of listeners) listener(make("agent.message.delta", { text: "hello" }));

    expect(seen).toEqual(["hello"]);
    // Explicit context is the ONLY way routing changes.
    expect(client.sessionId).toBeNull();
    client.setSessionContext("s1");
    expect(client.sessionId).toBe("s1");
    // A late event from another session cannot steal the target.
    for (const listener of listeners) listener(make("agent.message.delta", { text: "other" }));
    expect(client.sessionId).toBe("s1");
    // Responses don't steer either: envelopes keep the explicit context.
    await client.call("abort", {});
    expect(client.sessionId).toBe("s1");
  });
});

describe("MockTransport", () => {
  it("rejects wrong schema versions", async () => {
    const mock = new MockTransport({ latency: 0 });
    const response = await mock.request({
      schemaVersion: "0.0.1",
      requestId: "x",
      sessionId: null,
      method: "initialize",
      payload: { projectPath: "/tmp/nowhere" },
    } as DesktopRequest);
    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe("UNSUPPORTED_SCHEMA_VERSION");
  });

  it("consumes and rejects an expired reviewed safety-provider token", async () => {
    const mock = new MockTransport({ latency: 0 });
    const client = new DesktopClient(mock);
    mock.nextSafetyProviderReviewTtlMs = -1;
    const { review } = await client.call("station.safetyProvider.package.review", {
      sourcePath: "/tmp/expired-reviewed-provider",
    });

    const expired = await client.call("station.safetyProvider.package.install", {
      reviewToken: review.reviewToken,
      confirmed: true,
    }).catch((error) => error as DesktopRequestError);
    expect(expired).toBeInstanceOf(DesktopRequestError);
    expect(expired.code).toBe("REVIEW_EXPIRED");

    const replay = await client.call("station.safetyProvider.package.install", {
      reviewToken: review.reviewToken,
      confirmed: true,
    }).catch((error) => error as DesktopRequestError);
    expect(replay.code).toBe("INVALID_REVIEW");
  });

  it("streams a full agent turn for prompt and stops on abort", async () => {
    const mock = new MockTransport({ latency: 0 });
    const client = new DesktopClient(mock);
    const events: string[] = [];
    client.onAny((event) => events.push(event.eventType));

    await client.call("prompt", { text: "run a sweep" });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(events).toContain("agent.turn.started");
    expect(events).toContain("agent.message.delta");
    expect(events).toContain("agent.tool.started");
    expect(events).toContain("agent.tool.completed");
    expect(events).toContain("agent.turn.completed");

    await client.call("abort", {});
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events.filter((type) => type === "agent.turn.completed").length).toBeGreaterThanOrEqual(2);
  });
});
