import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { DesktopProjectDataService } from "../../src/desktop/project-data-service.js";
import { DesktopProjectStore } from "../../src/desktop/project-store.js";

function fixture() {
  const path = mkdtempSync(join(tmpdir(), "qdevbot-desktop-data-"));
  const store = DesktopProjectStore.create(path, "Project");
  const experiment = store.createExperiment({ name: "Cooldown" });
  return { path, store, experiment, service: new DesktopProjectDataService(store) };
}

describe("DesktopProjectDataService", () => {
  it("lists visible Project files but hides metadata and rejects path traversal", () => {
    const item = fixture();
    const entries = item.service.listFiles();
    expect(entries.map((entry) => entry.name)).toEqual(["artifacts", "data", "experiments"]);
    expect(() => item.service.listFiles("../")).toThrow(/escapes/);
  });

  it("reads notebook cells into compact summaries", () => {
    const item = fixture();
    const notebookPath = join(item.path, item.experiment.mainNotebook);
    const notebook = JSON.parse(readFileSync(notebookPath, "utf8"));
    notebook.cells = [{
      id: "cell-a",
      cell_type: "code",
      source: ["print('ready')\n"],
      execution_count: 1,
      outputs: [{ output_type: "stream", text: ["ready\n"] }],
      metadata: {},
    }];
    writeFileSync(notebookPath, `${JSON.stringify(notebook)}\n`);

    expect(item.service.notebookSummary(item.experiment.experimentId)).toMatchObject({
      cells: [{ cellId: "cell-a", sourcePreview: "print('ready')\n", executionCount: 1, status: "completed" }],
    });
  });

  it("persists Experiment-owned dashboard layouts", () => {
    const item = fixture();
    const saved = item.service.saveDashboardLayout(item.experiment.experimentId, {
      experimentId: item.experiment.experimentId,
      name: "Transport",
      cards: [],
      updatedAt: "old",
    });
    expect(saved.updatedAt).not.toBe("old");
    expect(item.service.getDashboardLayout(item.experiment.experimentId)).toEqual(saved);
  });
});
