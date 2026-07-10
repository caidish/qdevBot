/**
 * Regression tests for GitHub issue #61:
 * "fix: wire CLI --session to persistent session resume"
 *
 * `qdevbot --session <id>` passes `sessionId` into createQdevBotSession(),
 * which must resolve the ID to the persisted session file and resume it via
 * SessionManager.open() — not silently create a new session.
 *
 * All qdevBot path getters are redirected to a temp dir so the real
 * ~/.qdevbot is never touched.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, readdirSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { AgentMessage } from "@mariozechner/pi-agent-core";

const paths = vi.hoisted(() => ({
  root: "",
  qdevbotDir: "",
  sessionsDir: "",
  workspaceDir: "",
}));

vi.mock("../src/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/config.js")>();
  return {
    ...actual,
    isInitialized: () => true,
    getQdevBotDir: () => paths.qdevbotDir,
    getSessionsDir: () => paths.sessionsDir,
    getWorkspaceDir: () => paths.workspaceDir,
    loadConfig: () =>
      ({
        models: { providers: {} },
        agent: {
          defaultModel: "anthropic/claude-test",
          workspace: paths.workspaceDir,
          thinkingLevel: "off",
        },
        mcp: {},
      }) as import("../src/config.js").QdevBotConfig,
  };
});

import { SessionManager } from "@mariozechner/pi-coding-agent";
import { createQdevBotSession } from "../src/agent.js";

function messageText(message: AgentMessage): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && typeof part === "object" && "text" in part ? String(part.text) : ""))
    .join("");
}

describe("persistent session resume (--session, issue #61)", () => {
  let cwd: string;

  beforeEach(() => {
    paths.root = mkdtempSync(join(tmpdir(), "qdevbot-session-resume-"));
    paths.qdevbotDir = join(paths.root, ".qdevbot");
    paths.sessionsDir = join(paths.qdevbotDir, "sessions");
    paths.workspaceDir = join(paths.qdevbotDir, "workspace");
    cwd = join(paths.root, "project");
    mkdirSync(paths.sessionsDir, { recursive: true });
    mkdirSync(paths.workspaceDir, { recursive: true });
    mkdirSync(cwd, { recursive: true });
  });

  afterEach(() => {
    rmSync(paths.root, { recursive: true, force: true });
  });

  it("resumes the persisted session matching sessionId and restores its history", async () => {
    // Persist a prior session with one exchange.
    const prior = SessionManager.create(cwd, paths.sessionsDir);
    prior.appendMessage({ role: "user", content: "remember the gate sweep" } as AgentMessage);
    prior.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "pinch-off at -1.2V" }],
    } as AgentMessage);
    const priorId = prior.getSessionId();
    const priorFile = prior.getSessionFile();
    expect(priorFile && existsSync(priorFile)).toBe(true);

    const qbs = await createQdevBotSession({ cwd, sessionId: priorId });
    try {
      // Same session record, not a new one.
      expect(qbs.sessionManager.getSessionId()).toBe(priorId);
      expect(qbs.sessionManager.getSessionFile()).toBe(priorFile);

      // Prior conversation history is restored.
      const texts = qbs.sessionManager.buildSessionContext().messages.map(messageText);
      expect(texts).toContain("remember the gate sweep");
      expect(texts).toContain("pinch-off at -1.2V");

      // No second session file was created.
      expect(readdirSync(paths.sessionsDir).filter((f) => f.endsWith(".jsonl"))).toHaveLength(1);
    } finally {
      await qbs.dispose();
    }
  });

  it("keeps ephemeral precedence: ephemeral + sessionId stays in-memory", async () => {
    // tests/e2e/support/harness.ts passes ephemeral: true alongside sessionId;
    // ephemeral must win and never open the persisted session.
    const prior = SessionManager.create(cwd, paths.sessionsDir);
    prior.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "persisted" }],
    } as AgentMessage);
    const priorId = prior.getSessionId();

    const qbs = await createQdevBotSession({ cwd, ephemeral: true, sessionId: priorId });
    try {
      expect(qbs.sessionManager.isPersisted()).toBe(false);
      expect(qbs.sessionManager.getSessionId()).not.toBe(priorId);
    } finally {
      await qbs.dispose();
    }
  });

  it("fails loudly when sessionId prefix is ambiguous", async () => {
    // Two sessions created back-to-back share a UUIDv7 timestamp prefix.
    // A session file is only flushed to disk once it has an assistant message.
    const a = SessionManager.create(cwd, paths.sessionsDir);
    a.appendMessage({ role: "assistant", content: [{ type: "text", text: "first" }] } as AgentMessage);
    const b = SessionManager.create(cwd, paths.sessionsDir);
    b.appendMessage({ role: "assistant", content: [{ type: "text", text: "second" }] } as AgentMessage);

    const idA = a.getSessionId();
    const idB = b.getSessionId();
    let commonPrefix = "";
    for (let i = 0; i < Math.min(idA.length, idB.length) && idA[i] === idB[i]; i++) {
      commonPrefix += idA[i];
    }
    expect(commonPrefix.length).toBeGreaterThan(0);

    await expect(createQdevBotSession({ cwd, sessionId: commonPrefix })).rejects.toThrow(
      /ambiguous/i,
    );
  });

  it("fails loudly when sessionId matches no persisted session", async () => {
    // SessionManager.open() on a bogus path would silently start a NEW
    // session — the exact symptom of #61 — so an unknown ID must throw.
    await expect(
      createQdevBotSession({ cwd, sessionId: "no-such-session-id" }),
    ).rejects.toThrow(/session/i);
  });
});
