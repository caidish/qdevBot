import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const cliPath = resolve(__dirname, "../dist/cli.js");

describe("qdevbot index CLI", () => {
  let homeDir: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), "qdev-cli-index-"));
    // Create a minimal ~/.qdevbot/ structure to pass isInitialized()
    mkdirSync(join(homeDir, ".qdevbot/config"), { recursive: true });
    mkdirSync(join(homeDir, ".qdevbot/workspace/agents"), { recursive: true });
    writeFileSync(join(homeDir, ".qdevbot/config/model.json"), "{}");
    writeFileSync(join(homeDir, ".qdevbot/workspace/SOUL.md"), "# SOUL\nI am qdevBot.");
    writeFileSync(join(homeDir, ".qdevbot/workspace/agents/scout.md"), "---\nrole: scout\n---\n# Scout\nI explore.");
    env = { ...process.env, HOME: homeDir, QDEVBOT_HOME: homeDir };
  });

  afterEach(() => {
    rmSync(homeDir, { recursive: true, force: true });
  });

  it("'qdevbot index' rebuilds the index", () => {
    if (!existsSync(cliPath)) return;  // skip if not built
    const out = execFileSync("node", [cliPath, "index"], { env, encoding: "utf8" });
    expect(out).toMatch(/Indexed \d+ files, \d+ sections in \d+ms/);
    expect(existsSync(join(homeDir, ".qdevbot/workspace/index.sqlite"))).toBe(true);
  });

  it("'qdevbot index --status' shows stats", () => {
    if (!existsSync(cliPath)) return;
    // First build
    execFileSync("node", [cliPath, "index"], { env, encoding: "utf8" });
    // Then status
    const out = execFileSync("node", [cliPath, "index", "--status"], { env, encoding: "utf8" });
    expect(out).toContain("Workspace index:");
    expect(out).toContain("Files indexed:");
    expect(out).toContain("Sections indexed:");
    expect(out).toContain("Last reindex:");
    expect(out).not.toContain("never");
  });

  it("'qdevbot index --status' on fresh dir reports 'never'", () => {
    if (!existsSync(cliPath)) return;
    const out = execFileSync("node", [cliPath, "index", "--status"], { env, encoding: "utf8" });
    expect(out).toContain("Last reindex:     never");
    expect(out).toMatch(/Files indexed:\s+0/);
    expect(out).toMatch(/Sections indexed:\s+0/);
  });

  it("'qdevbot index' fails when ~/.qdevbot/ does not exist", () => {
    if (!existsSync(cliPath)) return;
    const empty = mkdtempSync(join(tmpdir(), "qdev-empty-"));
    try {
      let threw = false;
      try {
        execFileSync("node", [cliPath, "index"], {
          env: { ...process.env, HOME: empty, QDEVBOT_HOME: empty },
          encoding: "utf8",
        });
      } catch (e: any) {
        threw = true;
        expect(e.status).toBe(1);
        expect(e.stderr || e.message).toContain("run 'qdevbot onboard' first");
      }
      expect(threw).toBe(true);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});
