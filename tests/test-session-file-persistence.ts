import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionManager, parseSessionEntries } from "@earendil-works/pi-coding-agent";
import {
  persistSessionFileImmediately,
  repairMissingZeroTurnSessionFile,
} from "../src/session-file-persistence.js";

const roots: string[] = [];

afterEach(() => {
  vi.useRealTimers();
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

  it("opens and continues an existing Session after 31 days", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-07-01T00:00:00.000Z"));
    const root = mkdtempSync(join(tmpdir(), "qdevbot-month-old-session-"));
    roots.push(root);
    const project = join(root, "project");
    const sessions = join(root, "sessions");
    const original = SessionManager.create(project, sessions);
    const sessionFile = original.getSessionFile()!;
    persistSessionFileImmediately(original);
    original.appendSessionInfo("created by an older Desktop release");

    vi.setSystemTime(new Date("2026-08-01T00:00:00.000Z"));
    const reopened = SessionManager.open(sessionFile, sessions, project);
    reopened.appendSessionInfo("continued after 31 days");

    expect(reopened.getSessionId()).toBe(original.getSessionId());
    expect(parseSessionEntries(readFileSync(sessionFile, "utf8"))).toEqual([
      expect.objectContaining({ type: "session", id: original.getSessionId(), cwd: project }),
      expect.objectContaining({ type: "session_info", name: "created by an older Desktop release" }),
      expect.objectContaining({ type: "session_info", name: "continued after 31 days" }),
    ]);
  });
});
