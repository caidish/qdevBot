import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const originalHome = process.env.HOME;
const originalUserProfile = process.env.USERPROFILE;
const tempDirs: string[] = [];
let realUserProfileState: { path: string; entries: Map<string, number> } | undefined;

function stateSnapshot(path: string): { path: string; entries: Map<string, number> } {
  if (!existsSync(path)) return { path, entries: new Map() };
  return {
    path,
    entries: new Map(readdirSync(path).map((entry) => [entry, statSync(join(path, entry)).mtimeMs])),
  };
}

afterEach(() => {
  if (realUserProfileState) {
    const after = stateSnapshot(realUserProfileState.path);
    expect([...after.entries]).toEqual([...realUserProfileState.entries]);
    realUserProfileState = undefined;
  }
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = originalUserProfile;
  vi.resetModules();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function fixture() {
  const realUserProfile = originalUserProfile ?? homedir();
  realUserProfileState = stateSnapshot(join(realUserProfile, ".qdevbot"));
  const homeDir = mkdtempSync(join(tmpdir(), "qdevbot-session-home-"));
  const cwd = mkdtempSync(join(tmpdir(), "qdevbot-session-cwd-"));
  tempDirs.push(homeDir, cwd);
  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir;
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

    const first = await createQdevBotSession({ cwd: item.cwd, sessionId: item.sessionId, instrumentAccess: "disabled" });
    first.todoManager.upsert([
      { content: "Configure station", status: "completed" },
      { content: "Measure device", status: "in_progress" },
    ]);
    await first.dispose();

    const resumed = await createQdevBotSession({ cwd: item.cwd, sessionId: item.sessionId, instrumentAccess: "disabled" });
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

  it("restores history for a full session ID without creating a second file", async () => {
    const item = await fixture();
    const { SessionManager } = await import("@earendil-works/pi-coding-agent");
    const config = await import("../src/config.js");
    const prior = SessionManager.create(item.cwd, config.getSessionsDir());
    prior.appendMessage({ role: "user", content: "remember the gate sweep" } as never);
    prior.appendMessage({ role: "assistant", content: [{ type: "text", text: "pinch-off at -1.2V" }] } as never);
    const { createQdevBotSession } = await import("../src/agent.js");
    const resumed = await createQdevBotSession({ cwd: item.cwd, sessionId: prior.getSessionId(), instrumentAccess: "disabled" });
    try {
      expect(resumed.sessionManager.getSessionId()).toBe(prior.getSessionId());
      expect(resumed.sessionManager.getSessionFile()).toBe(prior.getSessionFile());
      const messages = resumed.sessionManager.buildSessionContext().messages.map((message) => JSON.stringify(message));
      expect(messages.some((message) => message.includes("remember the gate sweep"))).toBe(true);
      expect(messages.some((message) => message.includes("pinch-off at -1.2V"))).toBe(true);
      expect(readdirSync(config.getSessionsDir()).filter((name) => name.endsWith(".jsonl"))).toHaveLength(2);
    } finally {
      await resumed.dispose();
    }
  });

  it("keeps ephemeral precedence over --session", async () => {
    const item = await fixture();
    const { createQdevBotSession } = await import("../src/agent.js");
    const ephemeral = await createQdevBotSession({ cwd: item.cwd, ephemeral: true, sessionId: item.sessionId });
    try {
      expect(ephemeral.sessionManager.isPersisted()).toBe(false);
      expect(ephemeral.sessionManager.getSessionId()).not.toBe(item.sessionId);
    } finally {
      await ephemeral.dispose();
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
