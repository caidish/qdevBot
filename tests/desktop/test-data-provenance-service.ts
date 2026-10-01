import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DesktopDataProvenanceService } from "../../src/desktop/data-provenance-service.js";
import { DesktopProjectStore } from "../../src/desktop/project-store.js";
import { expectSymlinkPlantingRefused, symlinksAllowed } from "./posix-support.js";

const roots: string[] = [];

function fixture() {
  const projectPath = mkdtempSync(join(tmpdir(), "qdevbot-data-project-"));
  const externalPath = mkdtempSync(join(tmpdir(), "qdevbot-data-external-"));
  roots.push(projectPath, externalPath);
  const store = DesktopProjectStore.create(projectPath, "Project");
  const experiment = store.createExperiment({ name: "Cooldown" });
  const session = store.createSession({
    experimentId: experiment.experimentId,
    kernelMode: "analysis",
    model: "openai/gpt-5.6-terra",
  });
  return {
    projectPath,
    externalPath,
    store,
    experiment,
    session,
    service: new DesktopDataProvenanceService(store),
  };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("DesktopDataProvenanceService", () => {
  it("distinguishes discover, read-in-place, and copy provenance", () => {
    const item = fixture();
    const source = join(item.externalPath, "trace.csv");
    const content = "gate,current\n0.1,2e-9\n";
    writeFileSync(source, content, "utf8");

    const discovered = item.service.discoverExternal({
      experimentId: item.experiment.experimentId,
      sessionId: item.session.sessionId,
      sourcePath: realpathSync(source),
    });
    const read = item.service.readExternalText({
      experimentId: item.experiment.experimentId,
      sessionId: item.session.sessionId,
      sourcePath: source,
    });
    const copied = item.service.copyExternal({
      experimentId: item.experiment.experimentId,
      sessionId: item.session.sessionId,
      sourcePath: source,
      destinationKind: "data",
    });

    expect(discovered.provenance).toMatchObject({
      operation: "discover",
      sourcePath: realpathSync(source),
      sessionId: item.session.sessionId,
    });
    expect(discovered.provenance).not.toHaveProperty("destinationPath");
    expect(discovered.provenance).not.toHaveProperty("sha256");
    expect(read.file).toMatchObject({ content, encoding: "utf8" });
    expect(read.provenance).toMatchObject({ operation: "read", sourcePath: realpathSync(source) });
    expect(read.provenance).not.toHaveProperty("destinationPath");
    expect(read.provenance).not.toHaveProperty("sha256");
    expect(copied.provenance).toMatchObject({
      operation: "copy",
      sourcePath: realpathSync(source),
      destinationPath: `data/${item.experiment.experimentId}/trace.csv`,
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      copiedAt: expect.any(String),
    });
    expect(readFileSync(source, "utf8")).toBe(content);
    expect(readFileSync(join(item.projectPath, copied.provenance.destinationPath!), "utf8")).toBe(content);
    expect(item.service.list(item.experiment.experimentId).map((entry) => entry.operation)).toEqual([
      "discover",
      "read",
      "copy",
    ]);
  });

  it("copies without overwrite and leaves no artifact or provenance on failure", () => {
    const item = fixture();
    const source = join(item.externalPath, "trace.csv");
    writeFileSync(source, "new", "utf8");
    const destination = join(item.projectPath, "data", item.experiment.experimentId, "trace.csv");
    writeFileSync(destination, "existing", "utf8");

    expect(() => item.service.copyExternal({
      experimentId: item.experiment.experimentId,
      sourcePath: source,
      destinationKind: "data",
    })).toThrow(/already exists/i);

    expect(readFileSync(destination, "utf8")).toBe("existing");
    expect(item.service.list(item.experiment.experimentId)).toEqual([]);
    expect(existsSync(`${destination}.tmp`)).toBe(false);
  });

  it("correlates Project-owned runtime output revisions to their Experiment and Session", () => {
    const item = fixture();
    const relativePath = `artifacts/${item.experiment.experimentId}/scan-summary.json`;
    writeFileSync(join(item.projectPath, relativePath), '{"complete":true}\n', "utf8");

    const output = item.service.recordProjectOutput({
      experimentId: item.experiment.experimentId,
      sessionId: item.session.sessionId,
      sourceKind: "qdevbot",
      relativePath,
      outputId: "scan-summary-v1",
      measurementId: "scan",
    });

    expect(output).toMatchObject({
      operation: "output",
      sourceKind: "qdevbot",
      sourcePath: relativePath,
      experimentId: item.experiment.experimentId,
      sessionId: item.session.sessionId,
      outputId: "scan-summary-v1",
      measurementId: "scan",
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    const restartedService = new DesktopDataProvenanceService(item.store);
    expect(restartedService.recordProjectOutput({
      experimentId: item.experiment.experimentId,
      sessionId: item.session.sessionId,
      sourceKind: "qdevbot",
      relativePath,
      outputId: "scan-summary-v1",
      measurementId: "scan",
    }).provenanceId).toBe(output.provenanceId);
    expect(restartedService.list(item.experiment.experimentId)).toHaveLength(1);
    writeFileSync(join(item.projectPath, relativePath), '{"complete":false}\n', "utf8");
    const revised = restartedService.recordProjectOutput({
      experimentId: item.experiment.experimentId,
      sessionId: item.session.sessionId,
      sourceKind: "qdevbot",
      relativePath,
      outputId: "scan-summary-v1",
      measurementId: "scan",
    });
    expect(revised.provenanceId).not.toBe(output.provenanceId);
    expect(restartedService.list(item.experiment.experimentId)).toHaveLength(2);
    expect(() => item.service.recordProjectOutput({
      experimentId: item.experiment.experimentId,
      sourceKind: "measureit",
      relativePath: item.experiment.mainNotebook,
    })).toThrow(/data or artifact directory/i);
  });

  it("rejects project-internal sources, symlinks, directories, unsafe names, and foreign Sessions", () => {
    const item = fixture();
    const source = join(item.externalPath, "trace.csv");
    const link = join(item.externalPath, "trace-link.csv");
    writeFileSync(source, "safe", "utf8");
    const linkable = symlinksAllowed(item.externalPath);
    if (linkable) symlinkSync(source, link);
    const otherExperiment = item.store.createExperiment({ name: "Other" });
    const foreignSession = item.store.createSession({
      experimentId: otherExperiment.experimentId,
      kernelMode: "analysis",
      model: "model",
    });

    expect(() => item.service.discoverExternal({
      experimentId: item.experiment.experimentId,
      sourcePath: join(item.projectPath, item.experiment.mainNotebook),
    })).toThrow(/outside the Project/i);
    if (linkable) {
      expect(() => item.service.readExternalText({
        experimentId: item.experiment.experimentId,
        sourcePath: link,
      })).toThrow(/symbolic link/i);
    } else {
      expectSymlinkPlantingRefused(source, link);
    }
    expect(() => item.service.readExternalText({
      experimentId: item.experiment.experimentId,
      sourcePath: item.externalPath,
    })).toThrow(/regular file/i);
    expect(() => item.service.copyExternal({
      experimentId: item.experiment.experimentId,
      sourcePath: source,
      destinationKind: "artifacts",
      destinationName: "../escape.csv",
    })).toThrow(/file name/i);
    expect(() => item.service.discoverExternal({
      experimentId: item.experiment.experimentId,
      sessionId: foreignSession.sessionId,
      sourcePath: source,
    })).toThrow(/does not belong/i);
    rmSync(join(item.projectPath, "data"), { recursive: true });
    if (linkable) {
      symlinkSync(item.externalPath, join(item.projectPath, "data"));
      expect(() => item.service.copyExternal({
        experimentId: item.experiment.experimentId,
        sourcePath: source,
        destinationKind: "data",
      })).toThrow(/non-symbolic-link directory/i);
    } else {
      expectSymlinkPlantingRefused(item.externalPath, join(item.projectPath, "data"));
    }
    expect(item.service.list(item.experiment.experimentId)).toEqual([]);
  });

  it("fails closed on corrupt provenance records", () => {
    const item = fixture();
    const source = join(item.externalPath, "trace.csv");
    writeFileSync(source, "safe", "utf8");
    item.service.discoverExternal({ experimentId: item.experiment.experimentId, sourcePath: source });
    writeFileSync(item.service.pathFor(item.experiment.experimentId), "{broken\n", { flag: "a" });

    expect(() => item.service.list(item.experiment.experimentId)).toThrow(/record 2/i);
  });
});
