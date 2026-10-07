import { afterEach, describe, expect, it } from "vitest";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createFilesystemGuard } from "./support/filesystem-guard.js";
import { createTestHome } from "./support/test-home.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "qdevbot-guard-"));
  roots.push(root);
  const state = join(root, "state");
  const drive = join(root, "drive");
  mkdirSync(state);
  mkdirSync(drive);
  return { state, drive };
}

describe("test filesystem guard", () => {
  it("isolates all home lookups, inherits them in children, and restores the caller", () => {
    const keys = ["HOME", "USERPROFILE", "QDEVBOT_HOME", "HOMEDRIVE", "HOMEPATH"] as const;
    const before = keys.map((key) => process.env[key]);
    const isolated = createTestHome();
    try {
      const child = spawnSync(process.execPath, ["-e", "console.log(JSON.stringify([require('os').homedir(), process.env.QDEVBOT_HOME]))"], {
        encoding: "utf8", timeout: 10_000,
      });
      expect(child.status).toBe(0);
      expect(JSON.parse(child.stdout)).toEqual([isolated.home, join(isolated.home, ".qdevbot")]);
    } finally {
      isolated.dispose();
    }
    expect(keys.map((key) => process.env[key])).toEqual(before);
  });

  it("accepts unchanged protected state and root", () => {
    const { state, drive } = fixture();
    expect(createFilesystemGuard(state, drive)).not.toThrow();
  });

  it("detects newly created state without reading its contents", () => {
    const { state, drive } = fixture();
    const verify = createFilesystemGuard(state, drive);
    writeFileSync(join(state, "unexpected.json"), "private content never included in the error");
    expect(verify).toThrow(/created: unexpected.json/);
  });

  it("detects modified and deleted state files", () => {
    const { state, drive } = fixture();
    writeFileSync(join(state, "changed.json"), "before");
    writeFileSync(join(state, "deleted.json"), "before");
    const verify = createFilesystemGuard(state, drive);
    appendFileSync(join(state, "changed.json"), "after");
    rmSync(join(state, "deleted.json"));
    expect(verify).toThrow(/modified: changed.json[\s\S]*deleted: deleted.json/);
  });

  it("detects root entries added or removed, without cleaning them up", () => {
    const { state, drive } = fixture();
    mkdirSync(join(drive, "existing"));
    const verify = createFilesystemGuard(state, drive);
    rmSync(join(drive, "existing"), { recursive: true });
    mkdirSync(join(drive, "unexpected"));
    expect(verify).toThrow(/deleted: existing[\s\S]*created: unexpected/);
  });
});
