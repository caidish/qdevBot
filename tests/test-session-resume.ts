import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

const originalHome = process.env.HOME;
const originalUserProfile = process.env.USERPROFILE;
const originalQdevbotHome = process.env.QDEVBOT_HOME;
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
  if (originalQdevbotHome === undefined) delete process.env.QDEVBOT_HOME;
  else process.env.QDEVBOT_HOME = originalQdevbotHome;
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
  process.env.QDEVBOT_HOME = join(homeDir, ".qdevbot");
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

  it("resolves sessions across folders and runs in the recorded folder with one warning", async () => {
    const item = await fixture();
    const otherCwd = mkdtempSync(join(tmpdir(), "qdevbot-session-other-cwd-"));
    tempDirs.push(otherCwd);
    const { SessionManager } = await import("@earendil-works/pi-coding-agent");
    const config = await import("../src/config.js");
    const prior = SessionManager.create(item.cwd, config.getSessionsDir());
    prior.appendMessage({ role: "assistant", content: [{ type: "text", text: "recorded history" }] } as never);
    const { createQdevBotSession } = await import("../src/agent.js");
    const writes: string[] = [];
    const stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    const resumed = await createQdevBotSession({ cwd: otherCwd, sessionId: prior.getSessionId(), instrumentAccess: "disabled" });
    try {
      expect(resumed.sessionManager.getCwd()).toBe(item.cwd);
      expect(writes).toHaveLength(1);
      expect(writes[0]).toContain(item.cwd);
      expect(writes[0]).toContain(otherCwd);
      expect(writes[0]).toMatch(/Warning:/);
      expect(resumed.sessionManager.buildSessionContext().messages.some((message) => JSON.stringify(message).includes("recorded history"))).toBe(true);
      const writeTool = resumed.session.getToolDefinition("write")!;
      await writeTool.execute("recorded-write", { path: "recorded-tool.txt", content: "recorded" }, undefined, undefined, undefined as never);
      expect(existsSync(join(item.cwd, "recorded-tool.txt"))).toBe(true);
      const readTool = resumed.session.getToolDefinition("read")!;
      await readTool.execute("recorded-read", { path: "recorded-tool.txt" }, undefined, undefined, undefined as never);
      const bashTool = resumed.session.getToolDefinition("bash")!;
      await bashTool.execute("recorded-bash", { command: "node -e \"require('fs').writeFileSync('recorded-shell.txt','shell')\"" }, undefined, undefined, undefined as never);
      expect(existsSync(join(item.cwd, "recorded-shell.txt"))).toBe(true);
    } finally {
      stderrWrite.mockRestore();
      await resumed.dispose();
    }
  });

  it("accepts unique prefixes, file names, and jsonl paths, while --cwd overrides recorded cwd", async () => {
    const item = await fixture();
    const overrideCwd = mkdtempSync(join(tmpdir(), "qdevbot-session-override-cwd-"));
    tempDirs.push(overrideCwd);
    const { SessionManager } = await import("@earendil-works/pi-coding-agent");
    const config = await import("../src/config.js");
    const prior = SessionManager.create(item.cwd, config.getSessionsDir());
    prior.appendMessage({ role: "assistant", content: [{ type: "text", text: "forms" }] } as never);
    const file = prior.getSessionFile()!;
    const fileName = basename(file);
    const { createQdevBotSession } = await import("../src/agent.js");
    const relativePath = `./${fileName}`;
    writeFileSync(join(item.cwd, fileName), `${JSON.stringify({ type: "session", version: 3, id: prior.getSessionId(), timestamp: new Date(0).toISOString(), cwd: item.cwd })}\n`);
    for (const reference of [prior.getSessionId().slice(0, 12), fileName, file]) {
      const resumed = await createQdevBotSession({ cwd: item.cwd, sessionId: reference, instrumentAccess: "disabled" });
      expect(resumed.sessionManager.getSessionId()).toBe(prior.getSessionId());
      await resumed.dispose();
    }
    const shellCwd = vi.spyOn(process, "cwd").mockReturnValue(item.cwd);
    try {
      const relativeResumed = await createQdevBotSession({ cwd: item.cwd, sessionId: relativePath, instrumentAccess: "disabled" });
      try {
        expect(relativeResumed.sessionManager.getSessionId()).toBe(prior.getSessionId());
      } finally {
        await relativeResumed.dispose();
      }
    } finally {
      shellCwd.mockRestore();
    }
    const bareSessionName = "bare-session.jsonl";
    writeFileSync(join(config.getSessionsDir(), bareSessionName), `${JSON.stringify({ type: "session", version: 3, id: "bare-session", timestamp: new Date(0).toISOString(), cwd: item.cwd })}\n`);
    const bareResumed = await createQdevBotSession({ cwd: item.cwd, sessionId: bareSessionName, instrumentAccess: "disabled" });
    expect(bareResumed.sessionManager.getSessionId()).toBe("bare-session");
    await bareResumed.dispose();
    const writes: string[] = [];
    const stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    const overridden = await createQdevBotSession({ cwd: overrideCwd, cwdOverride: true, sessionId: prior.getSessionId(), instrumentAccess: "disabled" });
    try {
      expect(overridden.sessionManager.getCwd()).toBe(overrideCwd);
      expect(writes).toHaveLength(1);
      expect(writes[0]).toContain("--cwd override");
      const writeTool = overridden.session.getToolDefinition("write")!;
      await writeTool.execute("override-write", { path: "override-tool.txt", content: "override" }, undefined, undefined, undefined as never);
      expect(existsSync(join(overrideCwd, "override-tool.txt"))).toBe(true);
    } finally {
      stderrWrite.mockRestore();
      await overridden.dispose();
    }
  });

  it("resolves relative session paths from the shell folder independently of --cwd", async () => {
    const item = await fixture();
    const overrideCwd = mkdtempSync(join(tmpdir(), "qdevbot-session-path-override-"));
    tempDirs.push(overrideCwd);
    const name = "shell-session.jsonl";
    for (const [folder, id] of [[item.cwd, "shell-history"], [overrideCwd, "override-decoy"]]) {
      writeFileSync(join(folder, name), `${JSON.stringify({
        type: "session", version: 3, id, timestamp: new Date(0).toISOString(), cwd: folder,
      })}\n`);
    }
    const { createQdevBotSession } = await import("../src/agent.js");
    const shellCwd = vi.spyOn(process, "cwd").mockReturnValue(item.cwd);
    try {
      for (const reference of [`./${name}`, name]) {
        const resumed = await createQdevBotSession({
          cwd: overrideCwd, cwdOverride: true, sessionId: reference, instrumentAccess: "disabled",
        });
        try {
          expect(resumed.sessionManager.getSessionId()).toBe("shell-history");
          expect(resumed.sessionManager.getSessionFile()).toBe(join(item.cwd, name));
          expect(resumed.sessionManager.getCwd()).toBe(overrideCwd);
        } finally {
          await resumed.dispose();
        }
      }
    } finally {
      shellCwd.mockRestore();
    }
  });

  it("prefers an exact ID over a longer ID that shares its prefix", async () => {
    const item = await fixture();
    const config = await import("../src/config.js");
    for (const id of ["abc", "abcdef"]) {
      writeFileSync(join(config.getSessionsDir(), `${id}.jsonl`), `${JSON.stringify({ type: "session", version: 3, id, timestamp: new Date(0).toISOString(), cwd: item.cwd })}\n`);
    }
    const { createQdevBotSession } = await import("../src/agent.js");
    const exact = await createQdevBotSession({ cwd: item.cwd, sessionId: "abc", instrumentAccess: "disabled" });
    expect(exact.sessionManager.getSessionId()).toBe("abc");
    await exact.dispose();
  });

  // Drive-letter casing is Windows-specific; report a skip on other platforms.
  it.skipIf(process.platform !== "win32")("does not warn when Windows folder spelling differs only by drive-letter case", async () => {
    const item = await fixture();
    const { SessionManager } = await import("@earendil-works/pi-coding-agent");
    const config = await import("../src/config.js");
    const prior = SessionManager.create(item.cwd, config.getSessionsDir());
    prior.appendMessage({ role: "assistant", content: [{ type: "text", text: "case" }] } as never);
    const { createQdevBotSession } = await import("../src/agent.js");
    const writes: string[] = [];
    const stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    const resumed = await createQdevBotSession({ cwd: item.cwd.replace(/^([A-Z]):/, (_match, drive) => `${String(drive).toLowerCase()}:`), sessionId: prior.getSessionId(), instrumentAccess: "disabled" });
    try {
      expect(writes).toHaveLength(0);
      expect(resumed.sessionManager.getCwd().toLowerCase()).toBe(item.cwd.toLowerCase());
    } finally {
      stderrWrite.mockRestore();
      await resumed.dispose();
    }
  });

  it("rejects a missing recorded folder and suggests --cwd", async () => {
    const item = await fixture();
    const config = await import("../src/config.js");
    const missingFolder = join(item.homeDir, "removed-project");
    const path = join(config.getSessionsDir(), "2026-07-29T00-00-00-000Z_missing-folder.jsonl");
    writeFileSync(path, `${JSON.stringify({ type: "session", version: 3, id: "missing-folder", timestamp: new Date(0).toISOString(), cwd: missingFolder })}\n`);
    const { createQdevBotSession } = await import("../src/agent.js");
    await expect(createQdevBotSession({ cwd: item.cwd, sessionId: "missing-folder", instrumentAccess: "disabled" })).rejects.toThrow(/recorded session folder.*--cwd/i);
  });

  it("rejects an ambiguous ID prefix and lists the candidate folders", async () => {
    const item = await fixture();
    const config = await import("../src/config.js");
    for (const [index, folder] of [item.cwd, item.homeDir].entries()) {
      writeFileSync(join(config.getSessionsDir(), `2026-07-29T00-00-0${index}-000Z_prefix-${index}.jsonl`), `${JSON.stringify({
        type: "session", version: 3, id: "prefix-shared-" + index, timestamp: new Date(0).toISOString(), cwd: folder,
      })}\n`);
    }
    const { createQdevBotSession } = await import("../src/agent.js");
    await expect(createQdevBotSession({ cwd: item.cwd, sessionId: "prefix-shared", instrumentAccess: "disabled" })).rejects.toThrow(
      /ambiguous.*prefix-shared-0.*prefix-shared-1/s,
    );
  });

  it("fails with an actionable error when the requested ID does not exist", async () => {
    const item = await fixture();
    const { resolveSessionFileById } = await import("../src/agent.js");

    await expect(resolveSessionFileById("missing-session", item.cwd)).rejects.toThrow(
      /Session 'missing-session' was not found.*sessions/s,
    );
  });
});
