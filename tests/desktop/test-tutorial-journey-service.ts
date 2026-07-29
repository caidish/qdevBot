import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DesktopTutorialJourneyService,
  type DesktopTutorialAuthorityEvent,
} from "../../src/desktop/tutorial-journey-service.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup() {
  const projectPath = mkdtempSync(join(tmpdir(), "qdevbot-tutorial-"));
  roots.push(projectPath);
  const service = new DesktopTutorialJourneyService(projectPath);
  const state = service.create({
    projectId: "project-1",
    experimentId: "experiment-1",
    stationId: "station-1",
  });
  const correlate = <T extends DesktopTutorialAuthorityEvent>(event: T): T => ({
    ...event,
    projectId: "project-1",
    experimentId: "experiment-1",
  });
  return { projectPath, service, state, correlate };
}

describe("DesktopTutorialJourneyService", () => {
  it("advances only through the complete authoritative tutorial journey", () => {
    const { service, state, correlate } = setup();
    expect(state.phase).toBe("created");

    expect(service.observe(correlate({ type: "control-ready", sessionId: "session-1" })).phase)
      .toBe("control-ready");
    expect(service.observe(correlate({ type: "plan-observed", sessionId: "session-1" })).phase)
      .toBe("plan-observed");
    expect(service.observe(correlate({ type: "approval-pending", sessionId: "session-1", approvalId: "approval-1" })).phase)
      .toBe("approval-pending");
    expect(service.observe(correlate({
      type: "approval-resolved",
      sessionId: "session-1",
      approvalId: "approval-1",
      decision: "allowed",
    })).phase).toBe("approval-resolved");
    expect(service.observe(correlate({
      type: "measurement",
      sessionId: "session-1",
      measurementId: "scan-1",
      status: "running",
    })).phase).toBe("scan-running");
    expect(service.observe(correlate({
      type: "measurement",
      sessionId: "session-1",
      measurementId: "scan-1",
      status: "completed",
    })).phase).toBe("scan-running");
    expect(service.observe(correlate({
      type: "output-recorded",
      sessionId: "session-1",
      measurementId: "scan-1",
      outputId: "output-1",
      relativePath: "data/experiment-1/scan.csv",
      contentSha256: "a".repeat(64),
      provenanceId: "provenance-1",
    })).phase).toBe("result-recorded");
    expect(service.observe(correlate({ type: "runtime-failed", sessionId: "session-1" })).phase)
      .toBe("recovery-required");
    expect(service.observe(correlate({ type: "runtime-recovered", sessionId: "session-1" })).phase)
      .toBe("recovered");
    expect(service.observe(correlate({ type: "experiment-stopped", sessionId: "session-1" })).phase)
      .toBe("completed");

    expect(service.status()).toMatchObject({
      phase: "completed",
      sessionId: "session-1",
      approvalId: "approval-1",
      measurementId: "scan-1",
      output: {
        outputId: "output-1",
        provenanceId: "provenance-1",
        contentSha256: "a".repeat(64),
      },
      recoveryObserved: true,
      stopObserved: true,
    });
  });

  it("persists progress for a reloaded Desktop window and makes create idempotent", () => {
    const { projectPath, service, correlate } = setup();
    service.observe(correlate({ type: "control-ready", sessionId: "session-1" }));
    const again = service.create({
      projectId: "project-1",
      experimentId: "experiment-1",
      stationId: "station-1",
    });
    expect(again.phase).toBe("control-ready");

    const reloaded = new DesktopTutorialJourneyService(projectPath);
    expect(reloaded.status()).toMatchObject({
      phase: "control-ready",
      projectId: "project-1",
      experimentId: "experiment-1",
      sessionId: "session-1",
    });
    expect(reloaded.observe(correlate({ type: "control-ready", sessionId: "session-1" })).phase)
      .toBe("control-ready");
  });

  it("rejects mismatched authority, skipped stages, denial, and inconsistent result evidence", () => {
    const { service, correlate } = setup();
    expect(() => service.observe({
      type: "control-ready",
      projectId: "other-project",
      experimentId: "experiment-1",
      sessionId: "session-1",
    })).toThrow(/does not belong/i);
    expect(() => service.observe(correlate({
      type: "measurement",
      sessionId: "session-1",
      measurementId: "scan-1",
      status: "running",
    }))).toThrow(/created.*approval-resolved/i);

    service.observe(correlate({ type: "control-ready", sessionId: "session-1" }));
    service.observe(correlate({ type: "plan-observed", sessionId: "session-1" }));
    service.observe(correlate({ type: "approval-pending", sessionId: "session-1", approvalId: "approval-1" }));
    expect(() => service.observe(correlate({
      type: "approval-resolved",
      sessionId: "session-1",
      approvalId: "approval-1",
      decision: "denied",
    }))).toThrow(/must be allowed/i);
    expect(service.status().phase).toBe("approval-pending");

    service.observe(correlate({
      type: "approval-resolved",
      sessionId: "session-1",
      approvalId: "approval-1",
      decision: "allowed",
    }));
    service.observe(correlate({
      type: "measurement",
      sessionId: "session-1",
      measurementId: "scan-1",
      status: "running",
    }));
    service.observe(correlate({
      type: "measurement",
      sessionId: "session-1",
      measurementId: "scan-1",
      status: "completed",
    }));
    expect(() => service.observe(correlate({
      type: "output-recorded",
      sessionId: "session-1",
      measurementId: "different-scan",
      outputId: "output-1",
      relativePath: "data/out.csv",
      contentSha256: "a".repeat(64),
      provenanceId: "provenance-1",
    }))).toThrow(/measurement/i);
    expect(() => service.observe(correlate({
      type: "output-recorded",
      sessionId: "session-1",
      measurementId: "scan-1",
      outputId: "output-1",
      relativePath: "../outside.csv",
      contentSha256: "a".repeat(64),
      provenanceId: "provenance-1",
    }))).toThrow(/relative path/i);
  });

  it("requires a real failure and recovery before Stop can complete the journey", () => {
    const { service, correlate } = setup();
    service.observe(correlate({ type: "control-ready", sessionId: "session-1" }));
    service.observe(correlate({ type: "plan-observed", sessionId: "session-1" }));
    service.observe(correlate({ type: "approval-pending", sessionId: "session-1", approvalId: "approval-1" }));
    service.observe(correlate({
      type: "approval-resolved",
      sessionId: "session-1",
      approvalId: "approval-1",
      decision: "allowed",
    }));
    service.observe(correlate({ type: "measurement", sessionId: "session-1", measurementId: "scan-1", status: "running" }));
    service.observe(correlate({ type: "measurement", sessionId: "session-1", measurementId: "scan-1", status: "completed" }));
    service.observe(correlate({
      type: "output-recorded",
      sessionId: "session-1",
      measurementId: "scan-1",
      outputId: "output-1",
      relativePath: "data/out.csv",
      contentSha256: "b".repeat(64),
      provenanceId: "provenance-1",
    }));

    expect(() => service.observe(correlate({ type: "runtime-recovered", sessionId: "session-1" })))
      .toThrow(/result-recorded.*recovery-required/i);
    expect(() => service.observe(correlate({ type: "experiment-stopped", sessionId: "session-1" })))
      .toThrow(/result-recorded.*recovered/i);
  });
});
