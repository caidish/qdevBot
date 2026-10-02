import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DesktopFaultInjector, DesktopOperationLedger } from "../../src/desktop/operation-ledger.js";

const roots = new Set<string>();
afterEach(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); roots.clear(); });
function ledgerRoot(): string { const root = mkdtempSync(join(tmpdir(), "qdevbot-ledger-")); roots.add(root); return root; }

describe("DesktopOperationLedger", () => {
  it("keeps independent append-only ledgers for every no-replay boundary", () => {
    const ledger = new DesktopOperationLedger(join(ledgerRoot(), "operations.jsonl"));
    for (const [kind, operationId] of [
      ["cell-execution", "cell-1"],
      ["tool-enqueue", "tool-1"],
      ["measurement-run", "measurement-1"],
      ["hardware-operation", "write-1"],
    ] as const) {
      ledger.append({ kind, operationId, phase: "before-send" });
      ledger.append({ kind, operationId, phase: "committed" });
    }

    expect(ledger.list()).toHaveLength(8);
    expect(ledger.list("cell-execution")).toHaveLength(2);
    expect(ledger.count("write-1", "committed")).toBe(1);
    expect(() => ledger.assertNotCommitted("measurement-1", "measurement-run")).toThrow(/replay is forbidden/);
  });

  it("redacts credentials before appending evidence", () => {
    const ledger = new DesktopOperationLedger(join(ledgerRoot(), "operations.jsonl"));
    ledger.append({
      kind: "tool-enqueue",
      operationId: "tool-1",
      phase: "sent",
      details: { Authorization: "Bearer secret", tool: "qcodes_set_parameter" },
    });
    expect(readFileSync(ledger.path, "utf8")).not.toContain("Bearer secret");
  });
});

describe("DesktopFaultInjector", () => {
  it("injects each armed recovery window exactly the configured number of times", () => {
    const injector = new DesktopFaultInjector();
    injector.arm("after-commit-before-ack", 2);
    expect(() => injector.trigger("after-commit-before-ack")).toThrow(/Injected/);
    expect(() => injector.trigger("after-commit-before-ack")).toThrow(/Injected/);
    expect(() => injector.trigger("after-commit-before-ack")).not.toThrow();
  });
});
