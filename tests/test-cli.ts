import { afterEach, describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { testHomeEnvironment } from "./support/test-home.js";

const CLI = "dist/cli.js"; // built JS path
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("CLI --profile flag", () => {
  it("accepts --profile coding", () => {
    const r = spawnSync("node", [CLI, "--profile", "coding", "--help"], { encoding: "utf-8" });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("--profile");
  });

  it("accepts --profile measurement", () => {
    const r = spawnSync("node", [CLI, "--profile", "measurement", "--help"], { encoding: "utf-8" });
    expect(r.status).toBe(0);
  });

  it("rejects --profile foo", () => {
    const r = spawnSync("node", [CLI, "--profile", "foo", "-m", "x"], { encoding: "utf-8" });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("unknown profile: foo");
    expect(r.stderr).toContain("expected: measurement, coding");
  });

  it("help text includes --profile description", () => {
    const r = spawnSync("node", [CLI, "--help"], { encoding: "utf-8" });
    expect(r.stdout).toMatch(/--profile.*Agent profile.*measurement.*coding/);
  });

  it("documents the explicit standalone switch", () => {
    const r = spawnSync("node", [CLI, "--help"], { encoding: "utf-8" });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("--standalone");
  });
});

describe("CLI fail-closed argument parsing", () => {
  it("rejects an unknown command instead of entering interactive mode", () => {
    const r = spawnSync("node", [CLI, "measure-now"], { encoding: "utf-8" });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("unknown command: measure-now");
    expect(r.stderr).toContain("qdevbot help");
    expect(r.stdout).not.toContain("qdevbot>");
  });

  it("rejects an unknown mode instead of entering interactive mode", () => {
    const r = spawnSync("node", [CLI, "--mode", "batch"], { encoding: "utf-8" });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("unknown mode: batch");
    expect(r.stderr).toContain("interactive, json, rpc, desktop, desktop-supervisor");
  });

  it("rejects an invalid thinking level", () => {
    const r = spawnSync("node", [CLI, "--thinking", "maximum", "--help"], { encoding: "utf-8" });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("unknown thinking level: maximum");
    expect(r.stderr).toContain("off, minimal, low, medium, high, xhigh");
  });

  it("rejects standalone with Desktop modes", () => {
    for (const mode of ["desktop", "desktop-supervisor"]) {
      const homeDir = mkdtempSync(join(tmpdir(), "qdevbot-cli-standalone-desktop-home-"));
      tempDirs.push(homeDir);
      const r = spawnSync("node", [CLI, "--standalone", "--mode", mode], {
        env: testHomeEnvironment(homeDir),
        encoding: "utf-8",
        timeout: 30_000,
      });
      expect(r.error).toBeUndefined();
      expect(r.status).toBe(2);
      expect(r.stderr).toContain("--standalone cannot be combined with Desktop modes");
    }
  });

  it("rejects standalone with setup, onboard, and uninstall commands", () => {
    const homeDir = mkdtempSync(join(tmpdir(), "qdevbot-cli-standalone-home-"));
    const runDir = mkdtempSync(join(tmpdir(), "qdevbot-cli-standalone-run-"));
    tempDirs.push(homeDir, runDir);
    // A disposable home: if the refusal ever regressed, onboard/uninstall must
    // still never reach the real ~/.qdevbot.
    const env = testHomeEnvironment(homeDir);
    for (const args of [["setup", runDir], ["onboard"], ["uninstall"]]) {
      const r = spawnSync("node", [CLI, "--standalone", ...args], {
        env,
        encoding: "utf-8",
        timeout: 30_000,
      });
      expect(r.error).toBeUndefined();
      expect(r.status).toBe(2);
      expect(r.stderr).toContain(`--standalone cannot be combined with the ${args[0]} command`);
    }
  });

  it("rejects a missing setup run directory", () => {
    const r = spawnSync("node", [CLI, "setup"], { encoding: "utf-8" });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("missing run directory for setup");
  });

  it("preserves and uses the setup run-directory positional", () => {
    const homeDir = mkdtempSync(join(tmpdir(), "qdevbot-cli-home-"));
    const runDir = mkdtempSync(join(tmpdir(), "qdevbot-cli-run-"));
    tempDirs.push(homeDir, runDir);

    const r = spawnSync("node", [resolve(CLI), "setup", runDir], {
      cwd: "/",
      env: testHomeEnvironment(homeDir),
      encoding: "utf-8",
    });

    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`Setup complete in ${runDir}`);
  });

  it("forwards --session to persistent Session lookup", () => {
    const homeDir = mkdtempSync(join(tmpdir(), "qdevbot-cli-session-home-"));
    const runDir = mkdtempSync(join(tmpdir(), "qdevbot-cli-session-run-"));
    tempDirs.push(homeDir, runDir);
    const env = testHomeEnvironment(homeDir);
    const cli = resolve(CLI);
    expect(spawnSync("node", [cli, "setup", runDir], { env, encoding: "utf-8" }).status).toBe(0);

    const r = spawnSync("node", [cli, "--session", "missing-session", "--plain"], {
      env,
      input: "/exit\n",
      encoding: "utf-8",
    });

    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Session 'missing-session' was not found");
  });
});
