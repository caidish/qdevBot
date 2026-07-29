import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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
      summary: "Remote endpoint configured",
      details: {
        url: "http://127.0.0.1:9000",
        headers: { Authorization: "Bearer secret-token" },
        OPENAI_API_KEY: "sk-private",
      },
    });

    const raw = readFileSync(store.path, "utf8");
    expect(raw).not.toContain("secret-token");
    expect(raw).not.toContain("sk-private");
    expect(raw).toContain("[REDACTED]");
  });
});
