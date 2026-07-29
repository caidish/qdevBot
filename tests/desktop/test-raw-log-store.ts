import { afterEach, describe, expect, it } from "vitest";
import {
  mkdirSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DesktopRawLogStore } from "../../src/desktop/raw-log-store.js";

const roots: string[] = [];

function projectRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "qdevbot-desktop-raw-log-"));
  mkdirSync(join(root, ".qdevbot"), { mode: 0o700 });
  roots.push(root);
  return root;
}

afterEach(() => {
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
        nested: { message: "endpoint failed password=plain-secret" },
        url: "https://alice:hunter2@example.test/path?access_token=query-secret",
      },
    });

    const path = join(root, ".qdevbot", "raw-logs", "experiment-1", "instrmcp.jsonl");
    const raw = readFileSync(path, "utf8");
    for (const secret of ["top-secret", "sk-private-value", "plain-secret", "hunter2", "query-secret"]) {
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

  it("rejects symlink streams and corrupt records without following them", () => {
    const root = projectRoot();
    const store = new DesktopRawLogStore(root, "experiment-1");
    const outside = join(root, "outside.jsonl");
    writeFileSync(outside, "preserve\n", "utf8");
    const stream = join(root, ".qdevbot", "raw-logs", "experiment-1", "agent.jsonl");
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
