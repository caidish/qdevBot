import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DesktopAuditStore } from "../../src/desktop/audit-store.js";
import { expectSymlinkPlantingRefused, symlinksAllowed } from "./posix-support.js";

const roots: string[] = [];

function auditRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "qdevbot-desktop-audit-"));
  mkdirSync(join(root, ".qdevbot"), { mode: 0o700 });
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
describe("DesktopAuditStore", () => {
  it("appends and reads a durable experiment timeline", () => {
    const root = auditRoot();
    const store = new DesktopAuditStore(root, "experiment-1");

    const first = store.append({ category: "station", summary: "Health check passed" });
    const second = store.append({ category: "consent", summary: "Measurement approved" });

    expect(store.list().map((entry) => entry.auditId)).toEqual([first.auditId, second.auditId]);
    expect(store.list({ after: first.auditId })).toEqual([second]);
    expect(store.page({ limit: 1 })).toEqual({ entries: [first], next: first.auditId });
    expect(store.page({ after: first.auditId, limit: 1 })).toEqual({ entries: [second] });
  });

  it("filters before paginating without returning a false end cursor", () => {
    const root = auditRoot();
    const store = new DesktopAuditStore(root, "experiment-1");
    store.append({ category: "agent", summary: "Plan proposed", sessionId: "session-a" });
    store.append({ category: "station", summary: "Health passed", sessionId: "session-a" });
    const matched = store.append({ category: "agent", summary: "Recovery plan proposed", sessionId: "session-b" });

    expect(store.page({ categories: ["agent"], query: "recovery", limit: 1 })).toEqual({ entries: [matched] });
    expect(store.page({ sessionId: "session-a", limit: 1 })).toMatchObject({
      entries: [{ summary: "Plan proposed" }],
      next: expect.any(String),
    });
    expect(() => store.page({ categories: ["unknown" as "agent"] })).toThrow(/category/i);
    expect(() => store.page({ query: "x".repeat(201) })).toThrow(/query/i);
  });

  it("redacts credentials recursively before writing logs", () => {
    const root = auditRoot();
    const store = new DesktopAuditStore(root, "experiment-1");

    store.append({
      category: "lifecycle",
      summary: "Remote endpoint token=summary-secret configured",
      requestId: "request-1",
      sessionId: "session-1",
      operationId: "operation-1",
      details: {
        url: "http://127.0.0.1:9000",
        headers: { Authorization: "Bearer secret-token" },
        OPENAI_API_KEY: "sk-private",
        failure: "request failed with password=error-secret",
      },
    });

    const raw = readFileSync(store.path, "utf8");
    expect(raw).not.toContain("secret-token");
    expect(raw).not.toContain("sk-private");
    expect(raw).not.toContain("summary-secret");
    expect(raw).not.toContain("error-secret");
    expect(raw).toContain("[REDACTED]");
    expect(store.list()[0]).toMatchObject({
      requestId: "request-1",
      sessionId: "session-1",
      operationId: "operation-1",
    });
  });

  it("fails closed on traversal IDs, invalid pagination, oversized details, and corrupt records", () => {
    const root = auditRoot();
    expect(() => new DesktopAuditStore(root, "../../outside")).toThrow(/ID is invalid/i);

    const store = new DesktopAuditStore(root, "experiment-1");
    store.append({ category: "agent", summary: "Started" });
    expect(() => store.list({ after: "foreign-cursor" })).toThrow(/cursor/i);
    expect(() => store.list({ limit: 0 })).toThrow(/1 to 1000/i);
    expect(() => store.append({
      category: "tool",
      summary: "Oversized",
      details: { output: "x".repeat(70 * 1024) },
    })).toThrow(/64 KiB/i);

    writeFileSync(store.path, "{broken\n", { flag: "a" });
    expect(() => store.list()).toThrow(/record 2/i);
  });

  it("refuses to append through a symbolic-link audit log", () => {
    const root = auditRoot();
    const outside = join(root, "outside.log");
    writeFileSync(outside, "preserve\n", "utf8");
    const store = new DesktopAuditStore(root, "experiment-1");
    if (!symlinksAllowed(root)) {
      // Nothing to follow where nothing can be planted — but say so, rather
      // than leaving the Windows branch of this test asserting nothing.
      expectSymlinkPlantingRefused(outside, store.path);
      return;
    }
    symlinkSync(outside, store.path);

    expect(() => store.append({ category: "agent", summary: "Must not escape" })).toThrow(/symbolic link/i);
    expect(readFileSync(outside, "utf8")).toBe("preserve\n");
  });
});
