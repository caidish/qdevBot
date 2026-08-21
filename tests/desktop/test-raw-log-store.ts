import { afterEach, describe, expect, it, vi } from "vitest";
import {
  chmodSync,
  mkdirSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DesktopRawLogStore } from "../../src/desktop/raw-log-store.js";
import { expectSymlinkPlantingRefused, itPosixOnly, symlinksAllowed } from "./posix-support.js";

const fsInterposition = vi.hoisted(() => ({
  afterWrite: undefined as undefined | (() => void),
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
      const result = (actual.writeFileSync as (...values: unknown[]) => void)(...args);
      const afterWrite = fsInterposition.afterWrite;
      fsInterposition.afterWrite = undefined;
      afterWrite?.();
      return result;
    },
  };
});

const roots: string[] = [];

function projectRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "qdevbot-desktop-raw-log-"));
  mkdirSync(join(root, ".qdevbot"), { mode: 0o700 });
  roots.push(root);
  return root;
}

afterEach(() => {
  fsInterposition.afterWrite = undefined;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("DesktopRawLogStore", () => {
  it("persists separate, pageable raw event streams for one Experiment", () => {
    const store = new DesktopRawLogStore(projectRoot(), "experiment-1");
    const first = store.append({
      source: "agent",
      event: "turn.started",
      sessionId: "session-1",
      payload: { promptSha256: "a".repeat(64) },
    });
    const second = store.append({
      source: "agent",
      event: "tool.completed",
      sessionId: "session-1",
      payload: { toolName: "qcodes_get" },
    });
    store.append({ source: "jupyter", event: "kernel.stderr", payload: "warning" });

    expect(store.list()).toEqual([
      expect.objectContaining({ source: "agent", recordCount: 2, size: expect.any(Number) }),
      expect.objectContaining({ source: "jupyter", recordCount: 1, size: expect.any(Number) }),
    ]);
    expect(store.page({ source: "agent", limit: 1 })).toEqual({ records: [first], next: first.recordId });
    expect(store.page({ source: "agent", after: first.recordId, limit: 1 })).toEqual({ records: [second] });
  });

  it("redacts credential-shaped keys and values before durable append", () => {
    const root = projectRoot();
    const store = new DesktopRawLogStore(root, "experiment-1");
    store.append({
      source: "instrmcp",
      event: "request.failed",
      payload: {
        authorization: "Bearer top-secret",
        OPENAI_API_KEY: "sk-private-value",
        refresh_token: "refresh-private-value",
        nested: { message: "endpoint failed password=plain-secret" },
        url: "https://alice:hunter2@example.test/path?access_token=query-secret&client_secret=client-private",
        alternateUrl: "https://userinfo@example.test/path?OPENAI_API_KEY=url-private",
        headers: "Authorization: Bearer bearer-private",
      },
    });

    const path = join(root, ".qdevbot", "raw-logs", "experiment-1", "instrmcp.jsonl");
    const raw = readFileSync(path, "utf8");
    for (const secret of [
      "top-secret",
      "sk-private-value",
      "refresh-private-value",
      "plain-secret",
      "hunter2",
      "query-secret",
      "client-private",
      "userinfo",
      "url-private",
      "bearer-private",
    ]) {
      expect(raw).not.toContain(secret);
    }
    expect(raw).toContain("[REDACTED]");
    expect(store.page({ source: "instrmcp" }).records).toHaveLength(1);
  });

  it("fails closed on path injection, unknown sources, invalid cursors, and oversized records", () => {
    const root = projectRoot();
    expect(() => new DesktopRawLogStore(root, "../../outside")).toThrow(/Experiment ID is invalid/i);
    const store = new DesktopRawLogStore(root, "experiment-1");
    expect(() => store.append({
      source: "arbitrary" as "agent",
      event: "escape",
      payload: {},
    })).toThrow(/source/i);
    expect(() => store.append({
      source: "runtime",
      event: "x".repeat(201),
      payload: {},
    })).toThrow(/event/i);
    expect(() => store.append({
      source: "runtime",
      event: "oversized",
      payload: "x".repeat(1024 * 1024 + 1),
    })).toThrow(/1 MiB/i);
    store.append({ source: "runtime", event: "started", payload: {} });
    expect(() => store.page({ source: "runtime", after: "foreign" })).toThrow(/cursor/i);
    expect(() => store.page({ source: "runtime", limit: 0 })).toThrow(/1 to 1000/i);
  });

  it("rejects a cursor issued by another Experiment even when the target stream does not exist", () => {
    const root = projectRoot();
    const first = new DesktopRawLogStore(root, "experiment-1");
    const second = new DesktopRawLogStore(root, "experiment-2");
    const foreign = first.append({ source: "runtime", event: "started", payload: {} });

    expect(() => second.page({ source: "runtime", after: foreign.recordId })).toThrow(/cursor/i);
  });

  it("requires exact record schemas, UUID record IDs, present payloads, and unique IDs", () => {
    const root = projectRoot();
    const store = new DesktopRawLogStore(root, "experiment-1");
    const record = store.append({ source: "agent", event: "valid", payload: null });
    const stream = join(root, ".qdevbot", "raw-logs", "experiment-1", "agent.jsonl");
    const original = JSON.parse(readFileSync(stream, "utf8")) as Record<string, unknown>;

    writeFileSync(stream, `${JSON.stringify({ ...original, unexpected: true })}\n`, "utf8");
    expect(() => store.page({ source: "agent" })).toThrow(/record 1/i);

    writeFileSync(stream, `${JSON.stringify({ ...original, recordId: "not-a-uuid" })}\n`, "utf8");
    expect(() => store.page({ source: "agent" })).toThrow(/record 1/i);

    const { payload: _payload, ...withoutPayload } = original;
    writeFileSync(stream, `${JSON.stringify(withoutPayload)}\n`, "utf8");
    expect(() => store.page({ source: "agent" })).toThrow(/record 1/i);

    writeFileSync(stream, `${JSON.stringify(original)}\n${JSON.stringify({ ...original, event: "duplicate" })}\n`, "utf8");
    expect(() => store.page({ source: "agent" })).toThrow(/record 2/i);

    expect(record.recordId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(() => store.append({ source: "agent", event: "missing-payload", payload: undefined })).toThrow(/payload/i);
  });

  // POSIX-only: raw-log-store's 0600/0700 enforcement is guarded by
  // process.platform !== "win32", because Windows chmod cannot express these
  // modes. See desktop/README.md on the weakened Windows guarantees.
  itPosixOnly("requires current-user 0700 directories and 0600 regular single-link streams", () => {
    const root = projectRoot();
    const store = new DesktopRawLogStore(root, "experiment-1");
    const stream = join(root, ".qdevbot", "raw-logs", "experiment-1", "runtime.jsonl");
    store.append({ source: "runtime", event: "started", payload: {} });

    chmodSync(stream, 0o640);
    expect(() => store.page({ source: "runtime" })).toThrow(/0600|private/i);
    expect(() => store.append({ source: "runtime", event: "continued", payload: {} })).toThrow(/0600|private/i);

    chmodSync(stream, 0o600);
    chmodSync(store.directory, 0o750);
    expect(() => store.list()).toThrow(/0700|private/i);
    expect(() => store.append({ source: "runtime", event: "continued", payload: {} })).toThrow(/0700|private/i);
  });

  // POSIX-only: raw-log-store's 0600/0700 enforcement is guarded by
  // process.platform !== "win32", because Windows chmod cannot express these
  // modes. See desktop/README.md on the weakened Windows guarantees.
  itPosixOnly("detects stream permission and identity changes after an append write", () => {
    const root = projectRoot();
    const store = new DesktopRawLogStore(root, "experiment-1");
    const runtimeStream = join(root, ".qdevbot", "raw-logs", "experiment-1", "runtime.jsonl");

    fsInterposition.afterWrite = () => chmodSync(runtimeStream, 0o640);
    expect(() => store.append({ source: "runtime", event: "permission-race", payload: {} })).toThrow(/changed|private|0600/i);

    const agentStream = join(root, ".qdevbot", "raw-logs", "experiment-1", "agent.jsonl");
    const displaced = join(root, "displaced.jsonl");
    fsInterposition.afterWrite = () => {
      renameSync(agentStream, displaced);
      writeFileSync(agentStream, "replacement\n", { encoding: "utf8", mode: 0o600 });
    };
    expect(() => store.append({ source: "agent", event: "identity-race", payload: {} })).toThrow(/changed/i);
  });

  it("fails the whole list safely when any one source is corrupt", () => {
    const root = projectRoot();
    const store = new DesktopRawLogStore(root, "experiment-1");
    store.append({ source: "agent", event: "valid", payload: {} });
    const corrupt = join(root, ".qdevbot", "raw-logs", "experiment-1", "jupyter.jsonl");
    writeFileSync(corrupt, "{secret-token-that-must-not-leak\n", { encoding: "utf8", mode: 0o600 });

    let message = "";
    try {
      store.list();
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toMatch(/corrupted at record 1/i);
    expect(message).not.toContain("secret-token-that-must-not-leak");
  });

  it("rejects symlink streams and corrupt records without following them", () => {
    const root = projectRoot();
    const store = new DesktopRawLogStore(root, "experiment-1");
    const outside = join(root, "outside.jsonl");
    writeFileSync(outside, "preserve\n", "utf8");
    const stream = join(root, ".qdevbot", "raw-logs", "experiment-1", "agent.jsonl");
    if (!symlinksAllowed(root)) {
      // A link that cannot be planted cannot be followed — assert the refusal
      // so the Windows branch still checks something.
      expectSymlinkPlantingRefused(outside, stream);
      return;
    }
    symlinkSync(outside, stream);

    expect(() => store.append({ source: "agent", event: "must-not-escape", payload: {} })).toThrow(/symbolic link/i);
    expect(readFileSync(outside, "utf8")).toBe("preserve\n");

    rmSync(stream);
    linkSync(outside, stream);
    expect(() => store.append({ source: "agent", event: "must-not-hardlink", payload: {} })).toThrow(/private regular file/i);
    expect(readFileSync(outside, "utf8")).toBe("preserve\n");

    rmSync(stream);
    store.append({ source: "agent", event: "valid", payload: {} });
    writeFileSync(stream, "{broken\n", { flag: "a" });
    expect(() => store.page({ source: "agent" })).toThrow(/record 2/i);
  });
});
