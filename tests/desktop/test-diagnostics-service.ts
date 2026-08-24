import { gunzipSync } from "node:zlib";
import {
  chmodSync,
  linkSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DesktopDiagnosticsService } from "../../src/desktop/diagnostics-service.js";
import { DesktopProjectStore } from "../../src/desktop/project-store.js";
import { DesktopRawLogStore } from "../../src/desktop/raw-log-store.js";
import { expectPrivateMode, expectSymlinkPlantingRefused, restorePrivateMode, symlinksAllowed } from "./posix-support.js";

const roots: string[] = [];

function fixture() {
  const projectPath = mkdtempSync(join(tmpdir(), "qdevbot-diagnostics-project-"));
  const destinationRoot = mkdtempSync(join(tmpdir(), "qdevbot-diagnostics-export-"));
  roots.push(projectPath, destinationRoot);
  const store = DesktopProjectStore.create(projectPath, "Project");
  const experiment = store.createExperiment({ name: "Cooldown" });
  const service = new DesktopDiagnosticsService(store, {
    adapterVersion: "0.1.0",
    codeOssRevision: "fabdb6a30b49f79a7aba0f2ad9df9b399473380f",
    runtime: {
      kind: "conda",
      path: "/opt/qdevbot/runtime",
      pythonPath: "/opt/qdevbot/runtime/bin/python",
      selected: true,
      status: "ready",
      versions: { python: "3.12.2", instrmcp: "0.4.0", qcodes: "0.56.0", jupyterlab: "4.4.0" },
      issues: [],
    },
  });
  return { projectPath, destinationRoot, store, experiment, service };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("DesktopDiagnosticsService", () => {
  it("reports local-only privacy and exact runtime identity", () => {
    const item = fixture();

    expect(item.service.summary()).toMatchObject({
      privacy: {
        telemetryEnabled: false,
        supportBackendConfigured: false,
        automaticUpdatesEnabled: false,
        exportIsLocalOnly: true,
      },
      adapter: { version: "0.1.0" },
      codeOss: { revision: "fabdb6a30b49f79a7aba0f2ad9df9b399473380f" },
      runtime: { status: "ready", versions: { qcodes: "0.56.0" } },
    });
  });

  it("exports allowlisted raw logs locally with credentials redacted", () => {
    const item = fixture();
    const auditPath = join(item.projectPath, ".qdevbot", "audit", `${item.experiment.experimentId}.jsonl`);
    const auditDirectory = join(item.projectPath, ".qdevbot", "audit");
    mkdirSync(auditDirectory, { recursive: true, mode: 0o700 });
    restorePrivateMode(auditDirectory, 0o700);
    writeFileSync(auditPath, [
      JSON.stringify({ summary: "Bearer raw-secret", details: { OPENAI_API_KEY: "sk-live-secret-value" } }),
      JSON.stringify({ endpoint: "https://example.test/mcp?token=query-secret", password: "password-secret" }),
      "",
    ].join("\n"), { encoding: "utf8", mode: 0o600 });
    restorePrivateMode(auditPath, 0o600);
    new DesktopRawLogStore(item.projectPath, item.experiment.experimentId).append({
      source: "agent",
      event: "tool.failed",
      payload: { authorization: "Bearer raw-agent-secret", message: "token=agent-secret" },
    });
    const destinationPath = join(item.destinationRoot, "qdevbot-diagnostics.json.gz");

    const result = item.service.export({ destinationPath });
    const raw = gunzipSync(readFileSync(destinationPath)).toString("utf8");
    const bundle = JSON.parse(raw) as { logs: Array<{ relativePath: string; content: string }> };

    expect(result).toMatchObject({
      path: destinationPath,
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      logCount: 2,
      uploaded: false,
    });
    expectPrivateMode(destinationPath, 0o600);
    expect(bundle.logs[0]?.relativePath).toBe(`audit/${item.experiment.experimentId}.jsonl`);
    expect(bundle.logs[1]?.relativePath).toBe(`raw-logs/${item.experiment.experimentId}/agent.jsonl`);
    expect(raw).not.toContain("raw-secret");
    expect(raw).not.toContain("sk-live-secret-value");
    expect(raw).not.toContain("query-secret");
    expect(raw).not.toContain("password-secret");
    expect(raw).not.toContain("raw-agent-secret");
    expect(raw).not.toContain("agent-secret");
    expect(raw).toContain("[REDACTED]");
  });

  it("fails closed on overwrite, symlink destinations, and symlink log sources", () => {
    const item = fixture();
    const destinationPath = join(item.destinationRoot, "diagnostics.json.gz");
    writeFileSync(destinationPath, "existing", "utf8");
    expect(() => item.service.export({ destinationPath })).toThrow(/already exists/i);
    expect(readFileSync(destinationPath, "utf8")).toBe("existing");

    // Wrapped per block rather than returning early: the overwrite and
    // hard-link assertions around these two are valid on Windows and should
    // keep running there.
    const linkDestination = join(item.destinationRoot, "link.json.gz");
    if (symlinksAllowed(item.destinationRoot)) {
      symlinkSync(destinationPath, linkDestination);
      expect(() => item.service.export({ destinationPath: linkDestination, confirmOverwrite: true })).toThrow(/symbolic link/i);
    } else {
      expectSymlinkPlantingRefused(destinationPath, linkDestination);
    }

    const outside = join(item.destinationRoot, "outside.log");
    writeFileSync(outside, "outside", "utf8");
    const auditLink = join(item.projectPath, ".qdevbot", "operations.jsonl");
    if (symlinksAllowed(item.destinationRoot)) {
      symlinkSync(outside, auditLink);
      expect(() => item.service.export({ destinationPath: join(item.destinationRoot, "second.json.gz") })).toThrow(/log.*symbolic link/i);
      rmSync(auditLink);
    } else {
      expectSymlinkPlantingRefused(outside, auditLink);
    }
    chmodSync(outside, 0o600);
    linkSync(outside, auditLink);
    expect(() => item.service.export({ destinationPath: join(item.destinationRoot, "third.json.gz") }))
      .toThrow(/private|one link|single.link/i);
  });
});
