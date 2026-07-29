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
import { ADAPTER_CAPABILITIES } from "../../desktop/webview/src/transport/fixtures";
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
  it("advertise exactly the adapter's implemented capability set", () => {
    expect(new Set(ADAPTER_CAPABILITIES)).toEqual(new Set(DESKTOP_ADAPTER_CAPABILITIES));
  });
});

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

  it("routes events to typed subscribers and ignores other families", async () => {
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
