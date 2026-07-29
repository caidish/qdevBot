import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DesktopAuditStore } from "../../src/desktop/audit-store.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
describe("DesktopAuditStore", () => {
  it("appends and reads a durable experiment timeline", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-desktop-audit-"));
    roots.push(root);
    const store = new DesktopAuditStore(root, "experiment-1");

    const first = store.append({ category: "station", summary: "Health check passed" });
    const second = store.append({ category: "consent", summary: "Measurement approved" });

    expect(store.list().map((entry) => entry.auditId)).toEqual([first.auditId, second.auditId]);
    expect(store.list({ after: first.auditId })).toEqual([second]);
  });

  it("redacts credentials recursively before writing logs", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-desktop-audit-"));
    roots.push(root);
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
    const root = mkdtempSync(join(tmpdir(), "qdevbot-desktop-audit-"));
    roots.push(root);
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
});
