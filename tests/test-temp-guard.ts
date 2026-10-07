import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createRunTempRoot, runTeardownChecks, staleRunRoots } from "./support/temp-guard.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const parent = mkdtempSync(join(tmpdir(), "qdevbot-temp-guard-test-"));
  roots.push(parent);
  return { parent, ...createRunTempRoot(parent) };
}

it("passes the run-owned temp root to workers and their children", () => {
  const root = process.env.QDEVBOT_TEST_TEMP_ROOT;
  expect(root).toBeTruthy();
  expect(tmpdir()).toBe(root);
  for (const key of ["TEMP", "TMP", "TMPDIR"]) expect(process.env[key]).toBe(root);
  const child = JSON.parse(execFileSync(process.execPath, ["-e", `
    const os = require('node:os');
    console.log(JSON.stringify({ temp: os.tmpdir(), values: ['TEMP', 'TMP', 'TMPDIR'].map(key => process.env[key]) }));
  `], { encoding: "utf8", windowsHide: true, timeout: 10_000 }));
  expect(child).toEqual({ temp: root, values: [root, root, root] });
  expect(relative(root!, process.env.HOME!)).not.toMatch(/^\.\./);
});

it("removes a clean root without touching its parent's files", () => {
  const owned = fixture();
  const sibling = join(owned.parent, "not-owned.txt");
  writeFileSync(sibling, "preserve");
  owned.dispose();
  expect(existsSync(owned.root)).toBe(false);
  expect(existsSync(sibling)).toBe(true);
});

it("names every leftover, including forgotten test homes, and still removes the root", () => {
  const owned = fixture();
  mkdirSync(join(owned.root, "qdevbot-test-home-forgotten"));
  writeFileSync(join(owned.root, "qdevbot-test-home-forgotten", "config.json"), "{}");
  writeFileSync(join(owned.root, "leak.txt"), "leak");
  expect(() => owned.dispose()).toThrow(/leak.txt[\s\S]*qdevbot-test-home-forgotten\/config.json/);
  expect(existsSync(owned.root)).toBe(false);
});

it("allows only the documented cache directory, not a similarly named file", () => {
  const owned = fixture();
  mkdirSync(join(owned.root, "node-compile-cache"));
  writeFileSync(join(owned.root, "node-compile-cache", "entry"), "cache");
  owned.dispose();
  expect(existsSync(owned.root)).toBe(false);
  const other = fixture();
  writeFileSync(join(other.root, "node-compile-cache"), "not a directory");
  expect(() => other.dispose()).toThrow("node-compile-cache");
  expect(existsSync(other.root)).toBe(false);
});

it("aggregates temp and filesystem teardown failures", () => {
  expect(() => runTeardownChecks(
    () => { throw new Error("temp residue: leak.txt"); },
    () => { throw new Error("filesystem change: unexpected"); },
  )).toThrow(/Multiple test teardown checks failed/);
  try {
    runTeardownChecks(() => { throw new Error("temp residue: leak.txt"); }, () => { throw new Error("filesystem change"); });
  } catch (error) {
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors.map(String).join("\n")).toMatch(/leak\.txt[\s\S]*filesystem change/);
  }
});

it("identifies a fabricated stale root without deleting it", () => {
  const parent = mkdtempSync(join(tmpdir(), "qdevbot-stale-root-test-"));
  roots.push(parent);
  const stale = join(parent, "qdevbot-vitest-stale");
  mkdirSync(stale);
  writeFileSync(join(stale, ".qdevbot-vitest-run.json"), JSON.stringify({ pid: 2_147_483_647, startedAt: "2026-10-02T00:00:00.000Z" }));
  expect(staleRunRoots(parent)).toEqual([stale]);
  expect(existsSync(stale)).toBe(true);
});
