import {
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DesktopStationDriverAssistantService } from "../../src/desktop/station-driver-assistant-service.js";
import { WindowsPinnedDirectory } from "../../src/desktop/windows-handle-filesystem.js";
import { expectSymlinkPlantingRefused, symlinksAllowed } from "./posix-support.js";

const describeWindows = describe.runIf(process.platform === "win32");

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

describeWindows("Windows handle filesystem", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "qdevbot-windows-handle-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(`${root}-moved`, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it("pins an ordinary directory against rename while its handle is open", () => {
    const directory = WindowsPinnedDirectory.open(root);
    try {
      expect(() => renameSync(root, `${root}-moved`)).toThrow();
      directory.assertUnchanged();
    } finally {
      directory.close();
    }

    renameSync(root, `${root}-moved`);
    renameSync(`${root}-moved`, root);
  });

  it("creates, reads, and atomically replaces a child relative to the pinned directory", () => {
    const directory = WindowsPinnedDirectory.open(root);
    try {
      const first = directory.createFile(".candidate-first.tmp");
      expect(first).not.toBeNull();
      first!.lockExclusive();
      first!.replaceContents("first");
      expect(first!.rename("candidate.json", false)).toBe(true);
      expect(first!.readBytes(16).toString("utf8")).toBe("first");
      first!.close();

      const existing = directory.openExistingFile("candidate.json");
      expect(existing?.readBytes(16).toString("utf8")).toBe("first");
      existing?.close();

      const second = directory.createFile(".candidate-second.tmp");
      expect(second).not.toBeNull();
      second!.lockExclusive();
      second!.replaceContents("second");
      expect(second!.rename("candidate.json", false)).toBe(false);
      expect(readFileSync(join(root, "candidate.json"), "utf8")).toBe("first");
      expect(second!.rename("candidate.json", true)).toBe(true);
      second!.close();

      expect(readFileSync(join(root, "candidate.json"), "utf8")).toBe("second");
    } finally {
      directory.close();
    }
  });

  it("removes a relative child through its verified open handle", () => {
    const directory = WindowsPinnedDirectory.open(root);
    try {
      const file = directory.createFile("temporary.json");
      expect(file).not.toBeNull();
      file!.replaceContents("temporary");
      file!.removeOnClose();
      file!.close();
      expect(existsSync(join(root, "temporary.json"))).toBe(false);
    } finally {
      directory.close();
    }
  });

  it("pins an existing file against replacement and writes", () => {
    const path = join(root, "pinned.exe");
    const movedPath = join(root, "moved.exe");
    writeFileSync(path, "pinned", "utf8");
    const directory = WindowsPinnedDirectory.open(root);
    const file = directory.openExistingFile("pinned.exe", { shareWrite: false });
    expect(file).not.toBeNull();
    try {
      expect(() => writeFileSync(path, "changed", "utf8")).toThrow();
      expect(() => renameSync(path, movedPath)).toThrow();
      expect(file!.readBytes(16).toString("utf8")).toBe("pinned");
    } finally {
      file?.close();
      directory.close();
    }
    writeFileSync(path, "changed", "utf8");
    expect(readFileSync(path, "utf8")).toBe("changed");
  });

  it("creates a staging file without sharing writes or deletion", () => {
    const path = join(root, ".private-staging.tmp");
    const movedPath = join(root, ".displaced-staging.tmp");
    const directory = WindowsPinnedDirectory.open(root);
    const file = directory.createFile(".private-staging.tmp", { shareWrite: false });
    expect(file).not.toBeNull();
    try {
      file!.replaceContents("pinned staging");
      expect(() => writeFileSync(path, "changed", "utf8")).toThrow();
      expect(() => renameSync(path, movedPath)).toThrow();
      expect(file!.rename("published.json", false)).toBe(true);
    } finally {
      file?.close();
      directory.close();
    }
    expect(readFileSync(join(root, "published.json"), "utf8")).toBe("pinned staging");
  });

  it("opens neither a final-component reparse point nor its target", () => {
    const target = join(root, "target.json");
    const linked = join(root, "linked.json");
    writeFileSync(target, "target stays unchanged", "utf8");
    if (!symlinksAllowed(root)) {
      expectSymlinkPlantingRefused(target, linked);
      return;
    }
    symlinkSync(target, linked);

    const directory = WindowsPinnedDirectory.open(root);
    try {
      expect(() => directory.openExistingFile("linked.json")).toThrow(/ordinary file/i);
      expect(directory.createFile("linked.json")).toBeNull();
      expect(readFileSync(target, "utf8")).toBe("target stays unchanged");
    } finally {
      directory.close();
    }
  });

  it("rejects path traversal and alternate-stream child names before native lookup", () => {
    const directory = WindowsPinnedDirectory.open(root);
    try {
      for (const name of [
        "../outside", "subdir/file", "subdir\\file", "secret:stream", "wildcard*.json",
        "trailing.", "trailing ", "CON", "NUL.json",
      ]) {
        expect(() => directory.openExistingFile(name)).toThrow(/invalid or unsafe/i);
      }
    } finally {
      directory.close();
    }
  });

  it("persists and replaces a Station profile candidate through the Windows handle path", () => {
    const service = new DesktopStationDriverAssistantService(join(root, "stations"), () => process.execPath);
    const draft = service.saveDraft({ name: "Windows candidate storage" });
    const storage = service as unknown as {
      writeProfileCandidate(draftId: string, contents: string): void;
      readProfileCandidate(draftId: string): Record<string, unknown> | null;
    };
    const authority = {
      schemaVersion: "qdevbot.station-assistant-candidate/2",
      draftId: draft.draftId,
      draftRevision: draft.revision,
      candidateRevision: 1,
      model: {
        schemaVersion: "qdevbot.station-yaml-builder/1",
        instruments: [{
          name: "meter",
          driverRevisionId: "a".repeat(64),
          init: [],
          parameters: [{ path: "voltage" }],
        }],
      },
      controlDescriptor: null,
      importAuthority: null,
      updatedAt: new Date().toISOString(),
    };
    const candidate = {
      ...authority,
      candidateSha256: createHash("sha256").update(canonicalJson(authority)).digest("hex"),
    };

    try {
      storage.writeProfileCandidate(draft.draftId, `${JSON.stringify(candidate)}\n`);
    } catch (error) {
      const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : "no native cause";
      throw new Error(`Windows profile candidate write failed: ${cause}`, { cause: error });
    }
    expect(storage.readProfileCandidate(draft.draftId)).toEqual(candidate);

    const replacementAuthority = { ...authority, candidateRevision: 2, updatedAt: new Date(Date.now() + 1_000).toISOString() };
    const replacement = {
      ...replacementAuthority,
      candidateSha256: createHash("sha256").update(canonicalJson(replacementAuthority)).digest("hex"),
    };
    storage.writeProfileCandidate(draft.draftId, `${JSON.stringify(replacement)}\n`);
    expect(storage.readProfileCandidate(draft.draftId)).toEqual(replacement);
  });
});
