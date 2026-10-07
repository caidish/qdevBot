import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { qdevbotHome, qdevbotUserHome } from "../src/qdevbot-home.js";
import { defaultDesktopEnvironment, pythonForEnvironment } from "../src/desktop/runtime-environment-service.js";
import { LocalDesktopRuntimeDriver } from "../src/desktop/local-runtime-driver.js";

const originalQdevbotHome = process.env.QDEVBOT_HOME;

afterEach(() => {
  if (originalQdevbotHome === undefined) delete process.env.QDEVBOT_HOME;
  else process.env.QDEVBOT_HOME = originalQdevbotHome;
});

describe("qdevBot product home", () => {
  it("uses one absolute override for product state and default Projects", () => {
    process.env.QDEVBOT_HOME = join(".", ".tmp", "isolated-qdevbot");

    expect(qdevbotHome()).toBe(resolve(".tmp", "isolated-qdevbot"));
    expect(qdevbotUserHome()).toBe(dirname(resolve(".tmp", "isolated-qdevbot")));
  });

  it("does not split product state back into a homedir-based .qdevbot path", () => {
    const sourceRoot = resolve(import.meta.dirname, "../src");
    const violations: string[] = [];
    const visit = (directory: string): void => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) visit(path);
        else if (entry.isFile() && path.endsWith(".ts")) {
          const source = readFileSync(path, "utf8");
          for (const [index, line] of source.split(/\r?\n/).entries()) {
            if (!/join\(homedir\(\),\s*["']\.qdevbot["']/.test(line)) continue;
            if (!path.endsWith("qdevbot-home.ts")) violations.push(`${path}:${index + 1}`);
          }
        }
      }
    };
    visit(sourceRoot);
    expect(violations).toEqual([]);
  });

  it("uses QDEVBOT_HOME for the default managed runtime instead of the OS home", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-home-routing-"));
    const fakeUserHome = join(root, "fake-user");
    const stateRoot = join(root, "state");
    const managedRoot = join(stateRoot, "runtime", "managed");
    const pythonPath = pythonForEnvironment(managedRoot, "managed");
    mkdirSync(dirname(pythonPath), { recursive: true });
    const previous = {
      QDEVBOT_HOME: process.env.QDEVBOT_HOME,
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
    };
    try {
      process.env.QDEVBOT_HOME = stateRoot;
      process.env.HOME = fakeUserHome;
      process.env.USERPROFILE = fakeUserHome;
      expect(defaultDesktopEnvironment()).toEqual({ kind: "managed", path: managedRoot });
      expect(existsSync(join(fakeUserHome, ".qdevbot"))).toBe(false);
      expect(existsSync(join(homedir(), ".qdevbot"))).toBe(false);
    } finally {
      if (previous.QDEVBOT_HOME === undefined) delete process.env.QDEVBOT_HOME;
      else process.env.QDEVBOT_HOME = previous.QDEVBOT_HOME;
      if (previous.HOME === undefined) delete process.env.HOME;
      else process.env.HOME = previous.HOME;
      if (previous.USERPROFILE === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previous.USERPROFILE;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("roots the Desktop Project runtime under QDEVBOT_HOME instead of the OS home", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-home-project-runtime-"));
    const fakeUserHome = join(root, "fake-user");
    const stateRoot = join(root, "state");
    const previous = {
      QDEVBOT_HOME: process.env.QDEVBOT_HOME,
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
    };
    try {
      process.env.QDEVBOT_HOME = stateRoot;
      process.env.HOME = fakeUserHome;
      process.env.USERPROFILE = fakeUserHome;
      const driver = new LocalDesktopRuntimeDriver({ pythonPath: join(root, "unused-python") });
      expect((driver as unknown as { runtimeRoot: string }).runtimeRoot).toBe(join(stateRoot, "runtime", "desktop"));
      expect(existsSync(join(fakeUserHome, ".qdevbot"))).toBe(false);
      expect(existsSync(join(homedir(), ".qdevbot"))).toBe(false);
    } finally {
      if (previous.QDEVBOT_HOME === undefined) delete process.env.QDEVBOT_HOME;
      else process.env.QDEVBOT_HOME = previous.QDEVBOT_HOME;
      if (previous.HOME === undefined) delete process.env.HOME;
      else process.env.HOME = previous.HOME;
      if (previous.USERPROFILE === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previous.USERPROFILE;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
