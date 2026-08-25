import { linkSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { pinStationImportFile, readPinnedStationImportFile } from "../../src/desktop/station-import-file.js";
import { expectSymlinkPlantingRefused, symlinksAllowed } from "./posix-support.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe("Station import file pin", () => {
  it("reads one bounded regular file and keeps its exact directory and file identity pinned", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-station-import-pin-"));
    roots.push(root);
    const path = join(root, "station.yaml");
    writeFileSync(path, "instruments: {}\n", "utf8");

    expect(readPinnedStationImportFile(path, 1024, "Station Profile")).toBe("instruments: {}\n");
    const pinned = pinStationImportFile(path, 1024, "Station Profile", realpathSync(root));
    try {
      expect(pinned.text).toBe("instruments: {}\n");
      pinned.assertUnchanged();
      writeFileSync(path, "instruments:\n  changed: true\n", "utf8");
      expect(() => pinned.assertUnchanged()).toThrow(/changed/i);
    } finally {
      pinned.close();
    }
  });

  it("rejects hard links and refuses a planted final-component symlink", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-station-import-link-"));
    roots.push(root);
    const source = join(root, "source.yaml");
    const hardlink = join(root, "hardlink.yaml");
    const linked = join(root, "linked.yaml");
    writeFileSync(source, "instruments: {}\n", "utf8");
    linkSync(source, hardlink);
    expect(() => readPinnedStationImportFile(hardlink, 1024, "Station Profile")).toThrow(/regular file|linked|unsafe/i);

    if (!symlinksAllowed(root)) {
      expectSymlinkPlantingRefused(source, linked);
      return;
    }
    symlinkSync(source, linked);
    expect(() => readPinnedStationImportFile(linked, 1024, "Station Profile")).toThrow(/linked|unsafe/i);
  });
});
