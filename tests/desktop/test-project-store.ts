import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DesktopProjectStore } from "../../src/desktop/project-store.js";

const roots: string[] = [];

function tempProject(): string {
  const path = mkdtempSync(join(tmpdir(), "qdevbot-desktop-project-"));
  roots.push(path);
  return path;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("DesktopProjectStore", () => {
  it("initializes the visible project layout and durable metadata", () => {
    const path = tempProject();
    const store = DesktopProjectStore.create(path, "SQUID Runs");

    expect(store.getProject().name).toBe("SQUID Runs");
    for (const directory of ["experiments", "data", "artifacts", ".qdevbot"]) {
      expect(existsSync(join(path, directory))).toBe(true);
    }

    const reopened = DesktopProjectStore.open(path);
    expect(reopened.getProject().projectId).toBe(store.getProject().projectId);
  });

  it("requires explicit confirmation before initializing an existing directory", () => {
    const path = tempProject();
    writeFileSync(join(path, "existing.txt"), "lab data", "utf8");

    expect(() => DesktopProjectStore.create(path, "Existing Lab")).toThrow(/confirm/i);
    const store = DesktopProjectStore.create(path, "Existing Lab", { confirmExisting: true });
    expect(store.getProject().name).toBe("Existing Lab");
    expect(readFileSync(join(path, "existing.txt"), "utf8")).toBe("lab data");
  });

  it("creates an experiment with its notebook and artifact directories", () => {
    const path = tempProject();
    const store = DesktopProjectStore.create(path, "Transport");
    const experiment = store.createExperiment({ name: "Cooldown 01" });

    expect(experiment.name).toBe("Cooldown 01");
    expect(experiment.mainNotebook).toMatch(/\.ipynb$/);
    expect(existsSync(join(path, experiment.mainNotebook))).toBe(true);
    expect(existsSync(join(path, "data", experiment.experimentId))).toBe(true);
    expect(existsSync(join(path, "artifacts", experiment.experimentId))).toBe(true);
  });

  it("persists control and analysis session metadata", () => {
    const path = tempProject();
    const store = DesktopProjectStore.create(path, "Transport");
    const experiment = store.createExperiment({ name: "Cooldown 01" });
    const control = store.createSession({
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      qdevbotSessionRef: "/tmp/session.jsonl",
    });
    const analysis = store.createSession({
      experimentId: experiment.experimentId,
      kernelMode: "analysis",
      model: "gpt-5.6-terra",
    });

    store.updateSession(control.sessionId, { status: "running" });
    const reopened = DesktopProjectStore.open(path).getProject();
    const sessions = reopened.experiments[0].sessions;
    expect(sessions.map((session) => session.kernelMode)).toEqual(["control", "analysis"]);
    expect(sessions.find((session) => session.sessionId === control.sessionId)?.status).toBe("running");
    expect(sessions.find((session) => session.sessionId === analysis.sessionId)?.status).toBe("starting");
  });

  it("freezes a Station snapshot once and rejects in-place replacement", () => {
    const path = tempProject();
    const store = DesktopProjectStore.create(path, "Station Freeze");
    const experiment = store.createExperiment({ name: "Cooldown", stationId: "station-1" });

    expect(store.freezeExperimentStation(experiment.experimentId, "snapshot-r1").stationSnapshotId).toBe("snapshot-r1");
    expect(() => store.freezeExperimentStation(experiment.experimentId, "snapshot-r2")).toThrow(/cannot be replaced/);
    expect(DesktopProjectStore.open(path).getProject().experiments[0]).toMatchObject({
      stationId: "station-1",
      stationSnapshotId: "snapshot-r1",
    });
  });
});
