import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DesktopProjectDataService } from "../../src/desktop/project-data-service.js";
import { DesktopProjectStore } from "../../src/desktop/project-store.js";

const roots: string[] = [];

function fixture() {
  const path = mkdtempSync(join(tmpdir(), "qdevbot-desktop-data-"));
  roots.push(path);
  const store = DesktopProjectStore.create(path, "Project");
  const experiment = store.createExperiment({ name: "Cooldown" });
  return { path, store, experiment, service: new DesktopProjectDataService(store) };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("DesktopProjectDataService", () => {
  it("lists visible Project files but hides metadata and rejects path traversal", () => {
    const item = fixture();
    const entries = item.service.listFiles();
    expect(entries.map((entry) => entry.name)).toEqual(["artifacts", "data", "experiments"]);
    expect(() => item.service.listFiles("../")).toThrow(/escapes/);
    expect(() => item.service.listFiles(".qdevbot")).toThrow(/private Desktop metadata/i);
  });

  it("reads only bounded UTF-8 Project files with stable provenance", () => {
    const item = fixture();
    const content = "voltage,current\n0.1,2e-9\n";
    writeFileSync(join(item.path, "data", "sample.txt"), content, "utf8");

    const file = item.service.readTextFile("data/sample.txt");

    expect(file).toMatchObject({
      path: "data/sample.txt",
      content,
      encoding: "utf8",
      size: Buffer.byteLength(content),
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(new Date(file.modifiedAt).toString()).not.toBe("Invalid Date");
  });

  it("rejects metadata, traversal, symlinks, binary data, directories, and oversized previews", () => {
    const item = fixture();
    const outside = join(tmpdir(), `qdevbot-outside-${process.pid}-${Date.now()}.txt`);
    writeFileSync(outside, "outside", "utf8");
    symlinkSync(outside, join(item.path, "data", "outside-link"));
    writeFileSync(join(item.path, "data", "binary.bin"), Buffer.from([0xff, 0xfe, 0xfd]));
    writeFileSync(join(item.path, "data", "nul.bin"), Buffer.from([0x61, 0x00, 0x62]));
    writeFileSync(join(item.path, "data", "large.txt"), Buffer.alloc(2 * 1024 * 1024 + 1, 0x61));
    try {
      expect(() => item.service.readTextFile(".qdevbot/project.json")).toThrow(/private Desktop metadata/i);
      expect(() => item.service.readTextFile("data/../.qdevbot/project.json")).toThrow(/private Desktop metadata/i);
      expect(() => item.service.readTextFile("../outside")).toThrow(/escapes/i);
      expect(() => item.service.readTextFile("data/outside-link")).toThrow(/non-symbolic-link/i);
      expect(() => item.service.readTextFile("data/binary.bin")).toThrow(/not valid UTF-8/i);
      expect(() => item.service.readTextFile("data/nul.bin")).toThrow(/binary/i);
      expect(() => item.service.readTextFile("data")).toThrow(/regular non-symbolic-link file/i);
      expect(() => item.service.readTextFile("data/large.txt")).toThrow(/2 MiB/i);
    } finally {
      rmSync(outside, { force: true });
    }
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
