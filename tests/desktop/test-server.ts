import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  DESKTOP_SCHEMA_VERSION,
  type DesktopEvent,
  type DesktopRequest,
  type DesktopResponse,
} from "../../src/desktop/contract.js";
import { startDesktopAdapterServer } from "../../src/desktop/server.js";

function request(overrides: Partial<DesktopRequest> = {}): DesktopRequest {
  return {
    schemaVersion: DESKTOP_SCHEMA_VERSION,
    requestId: "request-1",
    sessionId: null,
    method: "runtime.status",
    payload: { projectId: "project-1" },
    ...overrides,
  } as DesktopRequest;
}

async function runServer(lines: string[], handler?: (value: DesktopRequest) => Promise<DesktopResponse>) {
  const input = new PassThrough();
  const output = new PassThrough();
  const errors = new PassThrough();
  let stdout = "";
  let stderr = "";
  output.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
  errors.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  const running = startDesktopAdapterServer({
    input,
    output,
    errorOutput: errors,
    createAdapter: () => ({
      handle: handler ?? (async (value) => ({
        schemaVersion: DESKTOP_SCHEMA_VERSION,
        requestId: value.requestId,
        sessionId: value.sessionId,
        ok: true,
        payload: { runtime: { projectServer: "stopped", agent: "stopped", kernel: "stopped", instrMcp: "disconnected", safetyLock: false } },
      })),
    }),
  });
  input.end(`${lines.join("\n")}\n`);
  await running;
  return {
    messages: stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as DesktopResponse | DesktopEvent),
    stderr,
  };
}

describe("Desktop adapter JSONL server", () => {
  it("processes valid requests in arrival order", async () => {
    const seen: string[] = [];
    const result = await runServer(
      [JSON.stringify(request({ requestId: "one" })), JSON.stringify(request({ requestId: "two" }))],
      async (value) => {
        seen.push(value.requestId);
        return {
          schemaVersion: DESKTOP_SCHEMA_VERSION,
          requestId: value.requestId,
          sessionId: null,
          ok: true,
          payload: { runtime: { projectServer: "stopped", agent: "stopped", kernel: "stopped", instrMcp: "disconnected", safetyLock: false } },
        };
      },
    );

    expect(seen).toEqual(["one", "two"]);
    expect(result.messages.map((message) => message.requestId)).toEqual(["one", "two"]);
    expect(result.stderr).toBe("");
  });

  it("does not queue abort behind a long-running prompt", async () => {
    let releasePrompt!: () => void;
    const promptFinished = new Promise<void>((resolve) => { releasePrompt = resolve; });
    const result = await runServer(
      [
        JSON.stringify(request({ requestId: "prompt", method: "prompt", payload: { text: "measure" } })),
        JSON.stringify(request({ requestId: "abort", method: "abort", payload: {} })),
      ],
      async (value) => {
        if (value.method === "prompt") await promptFinished;
        if (value.method === "abort") releasePrompt();
        return {
          schemaVersion: DESKTOP_SCHEMA_VERSION,
          requestId: value.requestId,
          sessionId: null,
          ok: true,
          payload: value.method === "abort" ? { aborted: true } : { accepted: true },
        } as DesktopResponse;
      },
    );

    expect(result.messages.map((message) => message.requestId)).toEqual(["abort", "prompt"]);
  });

  it("returns protocol errors for invalid JSON and malformed envelopes", async () => {
    const result = await runServer([
      "{broken",
      JSON.stringify({ schemaVersion: DESKTOP_SCHEMA_VERSION, requestId: "bad", sessionId: null, method: "missing", payload: {} }),
    ]);

    expect(result.messages).toMatchObject([
      { requestId: "__invalid__", ok: false, error: { code: "INVALID_JSON" } },
      { requestId: "bad", ok: false, error: { code: "INVALID_REQUEST" } },
    ]);
  });

  it("passes unsupported schema versions to the adapter for an explicit version error", async () => {
    const result = await runServer(
      [JSON.stringify(request({ schemaVersion: "0.9.0" as typeof DESKTOP_SCHEMA_VERSION }))],
      async (value) => ({
        schemaVersion: DESKTOP_SCHEMA_VERSION,
        requestId: value.requestId,
        sessionId: null,
        ok: false,
        error: { code: "UNSUPPORTED_SCHEMA_VERSION", message: `Unsupported: ${value.schemaVersion}`, recoverable: false },
      }),
    );

    expect(result.messages[0]).toMatchObject({
      requestId: "request-1",
      ok: false,
      error: { code: "UNSUPPORTED_SCHEMA_VERSION" },
    });
  });

  it("keeps thrown handler diagnostics off the protocol stream", async () => {
    const result = await runServer([JSON.stringify(request())], async () => {
      throw new Error("sensitive internal detail");
    });

    expect(result.messages[0]).toMatchObject({ ok: false, error: { code: "INTERNAL_ERROR" } });
    expect(JSON.stringify(result.messages[0])).not.toContain("sensitive internal detail");
    expect(result.stderr).toContain("sensitive internal detail");
  });
});
