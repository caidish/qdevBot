import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";

const originalHome = process.env.HOME;
const originalUserProfile = process.env.USERPROFILE;
const originalQdevbotHome = process.env.QDEVBOT_HOME;
const tempDirs: string[] = [];

afterEach(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = originalUserProfile;
  if (originalQdevbotHome === undefined) delete process.env.QDEVBOT_HOME;
  else process.env.QDEVBOT_HOME = originalQdevbotHome;
  vi.resetModules();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function initializedHome(): Promise<string> {
  const homeDir = mkdtempSync(join(tmpdir(), "qdevbot-standalone-home-"));
  const cwd = mkdtempSync(join(tmpdir(), "qdevbot-standalone-cwd-"));
  tempDirs.push(homeDir, cwd);
  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir;
  process.env.QDEVBOT_HOME = join(homeDir, ".qdevbot");
  vi.resetModules();
  const config = await import("../src/config.js");
  config.initializeUserDir(resolve("workspace"));
  return cwd;
}

describe("standalone Agent surface on a real Session", () => {
  it("exposes exactly instrmcp, station_onboard and safety_check, with no Pi built-in tools", async () => {
    const cwd = await initializedHome();
    const { createQdevBotSession } = await import("../src/agent.js");
    const bot = await createQdevBotSession({ cwd, ephemeral: true, instrumentAccess: "disabled", surface: "standalone" });
    try {
      const expected = ["instrmcp", "safety_check", "station_onboard"];
      expect([...bot.session.getActiveToolNames()].sort()).toEqual(expected);
      expect(bot.session.getAllTools().map((tool) => tool.name).sort()).toEqual(expected);
    } finally {
      await bot.dispose();
    }
  });

  it("keeps the full surface by default and never offers station_onboard there", async () => {
    const cwd = await initializedHome();
    const { createQdevBotSession } = await import("../src/agent.js");
    const bot = await createQdevBotSession({ cwd, ephemeral: true, instrumentAccess: "disabled" });
    try {
      const names = bot.session.getAllTools().map((tool) => tool.name);
      expect(names).toEqual(expect.arrayContaining(["read", "bash", "write", "memory_save", "safety_check"]));
      expect(names).not.toContain("station_onboard");
    } finally {
      await bot.dispose();
    }
  });

  it("propagates the surface through the real injected-stream RPC path", async () => {
    await initializedHome();
    const { startRPCServer } = await import("../src/rpc.js");

    async function initialize(surface?: "standalone" | "full"): Promise<string[]> {
      const input = new PassThrough();
      const output = new PassThrough();
      const lines = createInterface({ input: output });
      const response = new Promise<any>((resolveResponse, rejectResponse) => {
        const timer = setTimeout(() => rejectResponse(new Error("RPC initialize timed out")), 30_000);
        const handleLine = (line: string) => {
          const message = JSON.parse(line);
          if (message.id !== 1) return;
          clearTimeout(timer);
          lines.off("line", handleLine);
          resolveResponse(message);
        };
        lines.on("line", handleLine);
      });
      void startRPCServer({ input, output, exit: () => {}, surface });
      input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
      const result = await response;
      input.end();
      lines.close();
      expect(result).toMatchObject({ result: { status: "initialized" } });
      return result.result.tools;
    }

    const standaloneTools = await initialize("standalone");
    expect(standaloneTools.sort()).toEqual(["instrmcp", "safety_check", "station_onboard"]);

    const fullTools = await initialize();
    expect(fullTools).toEqual(expect.arrayContaining(["read", "bash", "write", "memory_save", "safety_check"]));
    expect(fullTools).not.toContain("station_onboard");
  });
});
