import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const originalHome = process.env.HOME;
const tempDirs: string[] = [];

afterEach(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  vi.resetModules();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function fixture() {
  const homeDir = mkdtempSync(join(tmpdir(), "qdevbot-session-home-"));
  const cwd = mkdtempSync(join(tmpdir(), "qdevbot-session-cwd-"));
  tempDirs.push(homeDir, cwd);
  process.env.HOME = homeDir;
  vi.resetModules();

  const config = await import("../src/config.js");
  config.initializeUserDir(resolve("workspace"));

  const sessionId = "session-resume-test";
  const sessionFile = join(config.getSessionsDir(), `2026-07-29T00-00-00-000Z_${sessionId}.jsonl`);
  writeFileSync(sessionFile, `${JSON.stringify({
    type: "session",
    version: 3,
    id: sessionId,
    timestamp: "2026-07-29T00:00:00.000Z",
    cwd,
  })}\n`);

  return { homeDir, cwd, sessionId, sessionFile };
}

describe("persistent Session resume by ID", () => {
  it("never executes project-local Pi extensions or creates Pi auth storage", async () => {
    const item = await fixture();
    const marker = join(item.cwd, "extension-executed.txt");
    const extensionDirectory = join(item.cwd, ".pi", "extensions");
    mkdirSync(extensionDirectory, { recursive: true });
    writeFileSync(join(extensionDirectory, "untrusted.ts"), [
      'import { writeFileSync } from "node:fs";',
      `writeFileSync(${JSON.stringify(marker)}, "executed");`,
      "export default function () {}",
    ].join("\n"));
    const { createQdevBotSession } = await import("../src/agent.js");

    const bot = await createQdevBotSession({ cwd: item.cwd, instrumentAccess: "disabled" });
    await bot.dispose();

    expect(existsSync(marker)).toBe(false);
    expect(existsSync(join(item.homeDir, ".qdevbot", "auth.json"))).toBe(false);
  });

  it("resolves the exact persisted JSONL and opens it in createQdevBotSession", async () => {
    const item = await fixture();
    const { createQdevBotSession } = await import("../src/agent.js");

    const bot = await createQdevBotSession({ cwd: item.cwd, sessionId: item.sessionId });
    try {
      expect(bot.sessionManager.getSessionId()).toBe(item.sessionId);
      expect(bot.sessionManager.getSessionFile()).toBe(item.sessionFile);
    } finally {
      await bot.dispose();
    }
  });

  it("restores Plan/Todo state before the resumed Session is returned", async () => {
    const item = await fixture();
    const { createQdevBotSession } = await import("../src/agent.js");

    const first = await createQdevBotSession({
      cwd: item.cwd,
      sessionId: item.sessionId,
      instrumentAccess: "disabled",
    });
    first.todoManager.upsert([
      { content: "Configure station", status: "completed" },
      { content: "Measure device", status: "in_progress" },
    ]);
    await first.dispose();

    const resumed = await createQdevBotSession({
      cwd: item.cwd,
      sessionId: item.sessionId,
      instrumentAccess: "disabled",
    });
    try {
      expect(resumed.session.sessionId).toBe(item.sessionId);
      expect(resumed.todoManager.getAll()).toEqual([
        { content: "Configure station", status: "completed" },
        { content: "Measure device", status: "in_progress" },
      ]);
    } finally {
      await resumed.dispose();
    }
  });

  it("fails with an actionable error when the requested ID does not exist", async () => {
    const item = await fixture();
    const { resolveSessionFileById } = await import("../src/agent.js");

    await expect(resolveSessionFileById("missing-session", item.cwd)).rejects.toThrow(
      /Session 'missing-session' was not found.*\.qdevbot\/sessions/s,
    );
  });
});
