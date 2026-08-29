import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionManager, parseSessionEntries } from "@earendil-works/pi-coding-agent";
import {
  persistSessionFileImmediately,
  repairMissingZeroTurnSessionFile,
} from "../src/session-file-persistence.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("Desktop Session file persistence", () => {
  it("materializes a zero-turn Session and keeps later writes appendable", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-zero-turn-session-"));
    roots.push(root);
    const project = join(root, "project");
    const sessions = join(root, "sessions");
    const manager = SessionManager.create(project, sessions);
    const sessionFile = manager.getSessionFile();

    expect(sessionFile).toBeTruthy();
    expect(existsSync(sessionFile!)).toBe(false);

    persistSessionFileImmediately(manager);
    expect(existsSync(sessionFile!)).toBe(true);
    expect(parseSessionEntries(readFileSync(sessionFile!, "utf8"))).toEqual([
      expect.objectContaining({ type: "session", id: manager.getSessionId(), cwd: project }),
    ]);

    manager.appendSessionInfo("after persistence");
    expect(parseSessionEntries(readFileSync(sessionFile!, "utf8"))).toEqual([
      expect.objectContaining({ type: "session", id: manager.getSessionId(), cwd: project }),
      expect.objectContaining({ type: "session_info", name: "after persistence" }),
    ]);
  });

  it("repairs a legacy missing zero-turn file only inside the Session directory", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-legacy-zero-turn-"));
    roots.push(root);
    const project = join(root, "project");
    const sessions = join(root, "sessions");
    const legacyFile = join(sessions, "legacy.jsonl");

    repairMissingZeroTurnSessionFile(legacyFile, project, sessions);
    expect(parseSessionEntries(readFileSync(legacyFile, "utf8"))).toEqual([
      expect.objectContaining({ type: "session", cwd: project }),
    ]);
    expect(() => repairMissingZeroTurnSessionFile(
      join(root, "outside.jsonl"),
      project,
      sessions,
    )).toThrow(/outside the QDevBot Session directory/i);
  });
});
