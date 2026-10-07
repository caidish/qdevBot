import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { prepareStationImport } from "../../src/desktop/station-import-preparation-service.js";

describe("prepareStationImport", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it("detects a dotted local driver and freezes a relative data_file", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-import-"));
    roots.push(root);
    const moduleDirectory = join(root, "generations", "devices", "QDB_TEST");
    mkdirSync(moduleDirectory, { recursive: true });
    const source = [
      "import numpy as np",
      "import pandas as pd",
      "from scipy.interpolate import interp1d",
      "class Device:",
      "    def __init__(self, name, data_file=None): pass",
      "",
    ].join("\n");
    writeFileSync(join(moduleDirectory, "device.py"), source);
    mkdirSync(join(root, ".data"));
    const csv = Buffer.from("x,y\n0,1\n", "utf8");
    writeFileSync(join(root, ".data", "values.csv"), csv);
    const stationPath = join(root, "station.yaml");
    writeFileSync(stationPath, "instruments:\n  qdb:\n    type: generations.devices.QDB_TEST.device.Device\n    init:\n      name: qdb\n      data_file: .data/values.csv\n");
    const result = prepareStationImport({
      sourcePath: stationPath,
      stationYaml: readFileSync(stationPath, "utf8"),
      assetRoot: join(root, "frozen-assets"),
    });
    expect(result.driverCandidates).toEqual([expect.objectContaining({
      driverType: "generations.devices.QDB_TEST.device.Device",
      moduleName: "generations.devices.QDB_TEST.device",
      className: "Device",
      sourceFileName: "generations.devices.QDB_TEST.device.py",
      dependencies: ["numpy", "pandas", "scipy"],
    })]);
    const digest = createHash("sha256").update(csv).digest("hex");
    expect(result.assets).toEqual([expect.objectContaining({ sha256: digest, size: csv.length })]);
    const parsed = parse(result.stationYaml) as any;
    const frozenPath = parsed.instruments.qdb.init.data_file as string;
    expect(frozenPath).toBe(join(root, "frozen-assets", digest, "values.csv"));
    expect(readFileSync(frozenPath)).toEqual(csv);
  });
});
