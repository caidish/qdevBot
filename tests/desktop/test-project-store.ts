import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DesktopProjectStore, validateDesktopProjectPath } from "../../src/desktop/project-store.js";
import { expectSymlinkPlantingRefused, symlinksAllowed } from "./posix-support.js";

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
  it("keeps archived and recently deleted Experiments and Sessions recoverable", () => {
    const root = tempProject();
    const store = DesktopProjectStore.create(root, "Managed");
    const experiment = store.createExperiment({ name: "Sweep" });
    const session = store.createSession({ experimentId: experiment.experimentId, kernelMode: "analysis", model: "gpt-test" });

    expect(store.manageExperiment(experiment.experimentId, "pin").pinned).toBe(true);
    expect(store.manageSession(experiment.experimentId, session.sessionId, "archive").archivedAt).toEqual(expect.any(String));
    expect(store.manageExperiment(experiment.experimentId, "delete").deletedAt).toEqual(expect.any(String));
    const restoredExperiment = store.manageExperiment(experiment.experimentId, "restore");
    expect(restoredExperiment.archivedAt).toBeUndefined();
    expect(restoredExperiment.deletedAt).toBeUndefined();
    const restoredSession = store.manageSession(experiment.experimentId, session.sessionId, "restore");
    expect(restoredSession.archivedAt).toBeUndefined();
    expect(restoredSession.deletedAt).toBeUndefined();
  });
  it("rejects root, HOME, private state, and user-selected symlinks before Project mutation", () => {
    expect(() => validateDesktopProjectPath("/")).toThrow(/root or HOME/i);
    expect(() => validateDesktopProjectPath(homedir())).toThrow(/root or HOME/i);
    expect(() => validateDesktopProjectPath(join(homedir(), ".qdevbot", "workspace"))).toThrow(/private state/i);

    const root = tempProject();
    const escaped = join(root, "escaped");
    if (!symlinksAllowed(root)) {
      expectSymlinkPlantingRefused(root, escaped);
      return;
    }
    const outside = tempProject();
    symlinkSync(outside, escaped, "dir");
    expect(() => validateDesktopProjectPath(escaped)).toThrow(/symbolic link/i);
    expect(existsSync(join(escaped, ".qdevbot", "project.json"))).toBe(false);
  });

  it("rejects explicitly isolated HOME and QDevBot state boundaries", () => {
    const isolatedHome = tempProject();
    const isolatedState = join(tempProject(), "private-state");
    const previousHome = process.env.HOME;
    const previousQdevbotHome = process.env.QDEVBOT_HOME;
    mkdirSync(join(isolatedState, "workspace"), { recursive: true });
    try {
      process.env.HOME = isolatedHome;
      process.env.QDEVBOT_HOME = isolatedState;
      expect(() => validateDesktopProjectPath(isolatedHome)).toThrow(/root or HOME/i);
      expect(() => validateDesktopProjectPath(join(isolatedState, "workspace"))).toThrow(/private state/i);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousQdevbotHome === undefined) delete process.env.QDEVBOT_HOME;
      else process.env.QDEVBOT_HOME = previousQdevbotHome;
    }
  });

  it("creates a bound notebook with one usable initial code cell", () => {
    const path = tempProject();
    const store = DesktopProjectStore.create(path, "Project");
    const experiment = store.createExperiment({ name: "Cooldown" });
    const notebook = JSON.parse(readFileSync(join(path, experiment.mainNotebook), "utf8")) as {
      cells: Array<Record<string, unknown>>;
    };

    expect(notebook.cells).toEqual([{
      id: "qdevbot-start",
      cell_type: "code",
      source: [],
      metadata: {},
      execution_count: null,
      outputs: [],
    }]);
  });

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
      profile: "coding",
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
    expect(sessions.find((session) => session.sessionId === control.sessionId)?.profile).toBe("coding");
    expect(sessions.find((session) => session.sessionId === analysis.sessionId)?.status).toBe("starting");
    expect(sessions.find((session) => session.sessionId === analysis.sessionId)?.profile).toBe("measurement");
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

  it("reloads under a Project lock so two open stores cannot lose each other's Experiments", () => {
    const path = tempProject();
    const first = DesktopProjectStore.create(path, "Concurrent Project");
    const second = DesktopProjectStore.open(path);

    first.createExperiment({ name: "Cooldown A" });
    second.createExperiment({ name: "Cooldown B" });

    expect(first.getProject().experiments.map((experiment) => experiment.name)).toEqual([
      "Cooldown A",
      "Cooldown B",
    ]);
    expect(second.getProject().experiments).toHaveLength(2);
  });

  it("recovers a dead-owner lock but refuses a live-owner lock", () => {
    const path = tempProject();
    const store = DesktopProjectStore.create(path, "Locked Project");
    const lockPath = join(path, ".qdevbot", "project.lock");

    writeFileSync(lockPath, `${JSON.stringify({ pid: 999_999_999, createdAt: "2020-01-01T00:00:00.000Z" })}\n`, "utf8");
    expect(store.createExperiment({ name: "Recovered" }).name).toBe("Recovered");

    writeFileSync(lockPath, `${JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() })}\n`, "utf8");
    expect(() => store.createExperiment({ name: "Blocked" })).toThrow(/another Desktop process/i);
    rmSync(lockPath);
  });

  it("rejects duplicate names, empty names, and terminal Session state rollback", () => {
    const path = tempProject();
    const store = DesktopProjectStore.create(path, "Validated Project");
    const experiment = store.createExperiment({ name: "Cooldown" });
    expect(() => store.createExperiment({ name: "cooldown" })).toThrow(/already exists/i);
    expect(() => store.createExperiment({ name: "  " })).toThrow(/1 to 200/i);

    const session = store.createSession({
      experimentId: experiment.experimentId,
      kernelMode: "analysis",
      model: "gpt-5.6-terra",
    });
    store.updateSession(session.sessionId, { status: "running" });
    store.updateSession(session.sessionId, { status: "completed", endedAt: new Date().toISOString() });
    expect(() => store.updateSession(session.sessionId, { status: "running" })).toThrow(/cannot transition/i);
  });

  it("fails closed on malformed Project, Experiment, and Session metadata", () => {
    const path = tempProject();
    const store = DesktopProjectStore.create(path, "Corruption Test");
    const metadataPath = join(path, ".qdevbot", "project.json");
    const project = store.getProject();

    writeFileSync(metadataPath, JSON.stringify({
      ...project,
      metadataVersion: 1,
      experiments: [{ experimentId: "broken", name: "Broken", mainNotebook: "broken.ipynb", createdAt: "now", sessions: [{}] }],
    }), "utf8");
    expect(() => DesktopProjectStore.open(path)).toThrow(/Session metadata/i);

    mkdirSync(join(path, ".qdevbot"), { recursive: true });
    writeFileSync(metadataPath, "{not-json", "utf8");
    expect(() => DesktopProjectStore.open(path)).toThrow();
  });

  it.each([
    "",
    "../outside",
    "nested/snapshot",
    "nested\\snapshot",
    ".",
    "..",
    "-leading-hyphen",
    "_leading-underscore",
    "contains.dot",
    "contains:colon",
    "contains%escape",
    "contains space",
    "UPPERCASE",
    "a".repeat(129),
    "snapshot\u0000suffix",
    "snapshot\nsuffix",
    "snapshot\tsuffix",
  ])("fails closed while parsing Project-controlled unsafe stationSnapshotId %j", (stationSnapshotId) => {
    const path = tempProject();
    const store = DesktopProjectStore.create(path, "Unsafe Snapshot Metadata");
    const experiment = store.createExperiment({ name: "Control" });
    const metadataPath = join(path, ".qdevbot", "project.json");
    const project = store.getProject();
    writeFileSync(metadataPath, JSON.stringify({
      ...project,
      metadataVersion: 1,
      experiments: project.experiments.map((candidate) => candidate.experimentId === experiment.experimentId
        ? { ...candidate, stationSnapshotId }
        : candidate),
    }), "utf8");

    expect(() => DesktopProjectStore.open(path))
      .toThrow(/unsafe.*stationSnapshotId|stationSnapshotId.*invalid/i);
  });

  it.each([
    "a",
    "0",
    "qdsnap_" + "f".repeat(64),
    "00000000-0000-4000-8000-000000000000",
    "a" + "z".repeat(126) + "9",
  ])("parses the complete lowercase safe stationSnapshotId grammar boundary %j", (stationSnapshotId) => {
    const path = tempProject();
    const store = DesktopProjectStore.create(path, "Safe Snapshot Metadata");
    const experiment = store.createExperiment({ name: "Control" });
    store.freezeExperimentStation(experiment.experimentId, stationSnapshotId);

    expect(DesktopProjectStore.open(path).getProject().experiments[0]?.stationSnapshotId).toBe(stationSnapshotId);
  });
});
