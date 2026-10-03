import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DesktopTutorialJourneyService,
  type DesktopTutorialAuthorityEvent,
} from "../../src/desktop/tutorial-journey-service.js";

const roots: string[] = [];
const PLAN_SHA256 = "1".repeat(64);
const ACTION_ID = "2".repeat(64);
const DETAILS_SHA256 = "3".repeat(64);
const approvalPending = (approvalId: string) => ({
  type: "approval-pending" as const,
  sessionId: "session-1",
  approvalId,
  actionId: ACTION_ID,
  operation: "execute_cell",
  toolName: "notebook_execute_active_cell",
  detailsSha256: DETAILS_SHA256,
});
const approvalResolved = (approvalId: string, decision: "denied" | "allowed" | "always-allowed-session" | "expired") => ({
  type: "approval-resolved" as const,
  sessionId: "session-1",
  approvalId,
  actionId: ACTION_ID,
  decision,
});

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
    notebookPath: "experiments/experiment-1/experiment.ipynb",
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
    service.recordPrompt("0".repeat(64));
    expect(service.observe(correlate({ type: "plan-observed", sessionId: "session-1", planSha256: PLAN_SHA256 })).phase)
      .toBe("plan-observed");
    expect(service.observe(correlate(approvalPending("approval-1"))).phase)
      .toBe("approval-pending");
    expect(service.observe(correlate(approvalResolved("approval-1", "allowed"))).phase).toBe("approval-resolved");
    expect(service.observe(correlate({
      type: "plan-observed",
      sessionId: "session-1",
      planSha256: "e".repeat(64),
    }))).toMatchObject({
      phase: "approval-resolved",
      planSha256: "e".repeat(64),
      approvalId: "approval-1",
    });
    expect(service.observe(correlate({
      type: "measurement",
      sessionId: "session-1",
      measurementId: state.expectedMeasurementId,
      status: "running",
    })).phase).toBe("scan-running");
    expect(service.observe(correlate({
      type: "measurement",
      sessionId: "session-1",
      measurementId: state.expectedMeasurementId,
      status: "completed",
    })).phase).toBe("scan-running");
    expect(service.observe(correlate({
      type: "output-recorded",
      sessionId: "session-1",
      measurementId: state.expectedMeasurementId,
      outputId: "output-1",
      relativePath: state.expectedOutputPath,
      contentSha256: "a".repeat(64),
      provenanceId: "provenance-1",
    })).phase).toBe("scan-running");
    expect(service.observe(correlate({
      type: "notebook-recorded",
      sessionId: "session-1",
      relativePath: state.notebookPath,
      contentSha256: "c".repeat(64),
      executedCodeCells: 1,
      outputCount: 1,
      errorOutputCount: 0,
      tutorialRunIds: [state.runId],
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
      measurementId: state.expectedMeasurementId,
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
      notebookPath: "experiments/experiment-1/experiment.ipynb",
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

  it("buffers real execution evidence until consent resolves and discards it on denial", () => {
    const { service, state, correlate } = setup();
    service.observe(correlate({ type: "control-ready", sessionId: "session-1" }));
    service.recordPrompt("0".repeat(64));
    service.observe(correlate({ type: "plan-observed", sessionId: "session-1", planSha256: PLAN_SHA256 }));
    const recordPendingExecution = (approvalId: string) => {
      service.observe(correlate(approvalPending(approvalId)));
      service.observe(correlate({
        type: "measurement",
        sessionId: "session-1",
        measurementId: state.expectedMeasurementId,
        status: "completed",
      }));
      service.observe(correlate({
        type: "output-recorded",
        sessionId: "session-1",
        measurementId: state.expectedMeasurementId,
        outputId: `output-${approvalId}`,
        relativePath: state.expectedOutputPath,
        contentSha256: "a".repeat(64),
        provenanceId: `provenance-${approvalId}`,
      }));
      return service.observe(correlate({
        type: "notebook-recorded",
        sessionId: "session-1",
        relativePath: state.notebookPath,
        contentSha256: "c".repeat(64),
        executedCodeCells: 1,
        outputCount: 1,
        errorOutputCount: 0,
        tutorialRunIds: [state.runId],
      }));
    };

    expect(recordPendingExecution("approval-1")).toMatchObject({
      phase: "approval-pending",
      measurementCompleted: true,
      output: { outputId: "output-approval-1" },
      notebook: { errorOutputCount: 0 },
    });
    expect(service.observe(correlate(approvalResolved("approval-1", "denied")))).toMatchObject({
      phase: "plan-observed",
      measurementId: undefined,
      output: undefined,
      notebook: undefined,
    });

    // An unanswered request that expired at the consent bound is no approval.
    recordPendingExecution("approval-expired");
    expect(service.observe(correlate(approvalResolved("approval-expired", "expired")))).toMatchObject({
      phase: "plan-observed",
      measurementId: undefined,
      output: undefined,
      notebook: undefined,
    });

    recordPendingExecution("approval-2");
    expect(service.observe(correlate(approvalResolved("approval-2", "allowed")))).toMatchObject({
      phase: "result-recorded",
      measurementCompleted: true,
      output: { outputId: "output-approval-2" },
      notebook: { errorOutputCount: 0 },
    });
  });

  it("rejects mismatched authority, skipped stages, denial, and inconsistent result evidence", () => {
    const { service, correlate, state } = setup();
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
    service.recordPrompt("0".repeat(64));
    service.observe(correlate({ type: "plan-observed", sessionId: "session-1", planSha256: PLAN_SHA256 }));
    service.observe(correlate(approvalPending("approval-1")));
    expect(service.observe(correlate(approvalResolved("approval-1", "denied"))))
      .toMatchObject({ phase: "plan-observed", approvalId: undefined });
    expect(() => service.observe(correlate(approvalResolved("approval-1", "allowed"))))
      .toThrow(/plan-observed.*approval-pending/i);

    service.observe(correlate(approvalPending("approval-2")));
    service.observe(correlate(approvalResolved("approval-2", "allowed")));
    expect(() => service.observe(correlate({
      type: "notebook-recorded",
      sessionId: "session-1",
      relativePath: state.notebookPath,
      contentSha256: "c".repeat(64),
      executedCodeCells: 1,
      outputCount: 1,
      errorOutputCount: 1,
      tutorialRunIds: [state.runId],
    }))).toThrow(/error-free/i);
    expect(service.status().notebook).toBeUndefined();
    service.observe(correlate({
      type: "measurement",
      sessionId: "session-1",
      measurementId: state.expectedMeasurementId,
      status: "running",
    }));
    service.observe(correlate({
      type: "measurement",
      sessionId: "session-1",
      measurementId: state.expectedMeasurementId,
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
      measurementId: state.expectedMeasurementId,
      outputId: "output-1",
      relativePath: "../outside.csv",
      contentSha256: "a".repeat(64),
      provenanceId: "provenance-1",
    }))).toThrow(/relative path/i);
  });

  it("requires a real failure and recovery before Stop can complete the journey", () => {
    const { service, correlate, state } = setup();
    service.observe(correlate({ type: "control-ready", sessionId: "session-1" }));
    service.recordPrompt("0".repeat(64));
    service.observe(correlate({ type: "plan-observed", sessionId: "session-1", planSha256: PLAN_SHA256 }));
    service.observe(correlate(approvalPending("approval-1")));
    service.observe(correlate(approvalResolved("approval-1", "allowed")));
    service.observe(correlate({ type: "measurement", sessionId: "session-1", measurementId: state.expectedMeasurementId, status: "running" }));
    service.observe(correlate({ type: "measurement", sessionId: "session-1", measurementId: state.expectedMeasurementId, status: "completed" }));
    service.observe(correlate({
      type: "output-recorded",
      sessionId: "session-1",
      measurementId: state.expectedMeasurementId,
      outputId: "output-1",
      relativePath: state.expectedOutputPath,
      contentSha256: "b".repeat(64),
      provenanceId: "provenance-1",
    }));
    service.observe(correlate({
      type: "notebook-recorded",
      sessionId: "session-1",
      relativePath: state.notebookPath,
      contentSha256: "c".repeat(64),
      executedCodeCells: 1,
      outputCount: 1,
      errorOutputCount: 0,
      tutorialRunIds: [state.runId],
    }));

    expect(() => service.observe(correlate({ type: "runtime-recovered", sessionId: "session-1" })))
      .toThrow(/result-recorded.*recovery-required/i);
    expect(() => service.observe(correlate({ type: "experiment-stopped", sessionId: "session-1" })))
      .toThrow(/result-recorded.*recovered/i);
  });
});
