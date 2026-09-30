import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { readManagedRuntimeBuildLock } from "../../desktop/runtime/build-managed-runtime.mjs";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function fixture(constraints: string, overrides: Record<string, unknown> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "qdevbot-runtime-lock-"));
  roots.push(root);
  const constraintsPath = join(root, "constraints.txt");
  writeFileSync(constraintsPath, constraints, "utf8");
  const lock = {
    schemaVersion: 1,
    platform: process.platform,
    arch: process.arch,
    python: "3.12.12",
    constraints: "constraints.txt",
    constraintsSha256: sha256(constraints),
    sources: {
      instrmcp: { version: "2.4.4", revision: "1".repeat(40) },
      qmeasure: { version: "1.2.7", revision: "2".repeat(40) },
    },
    ...overrides,
  };
  const lockPath = join(root, "lock.json");
  writeFileSync(lockPath, `${JSON.stringify(lock)}\n`, "utf8");
  return lockPath;
}

const minimumConstraints = [
  "instrmcp==2.4.4",
  "ipykernel==6.31.0",
  "jupyterlab==4.6.2",
  "qcodes==0.56.0",
  "qmeasure==1.2.7",
  "",
].join("\n");

describe("managed runtime build lock", () => {
  it("pins the checked-in macOS runtime, audited QCoDeS, and immutable source revisions", () => {
    const lockPath = fileURLToPath(new URL(
      "../../desktop/runtime/managed-runtime.lock.json",
      import.meta.url,
    ));
    const result = readManagedRuntimeBuildLock(lockPath, { platform: "darwin", arch: "arm64" });

    expect(result.lock).toMatchObject({
      schemaVersion: 1,
      platform: "darwin",
      arch: "arm64",
      python: "3.12.12",
      sources: {
        instrmcp: { version: "2.4.4", revision: expect.stringMatching(/^[a-f0-9]{40}$/) },
        qmeasure: { version: "1.2.7", revision: expect.stringMatching(/^[a-f0-9]{40}$/) },
      },
    });
    expect(result.constraints.size).toBeGreaterThan(100);
    expect(result.constraints.get("qcodes")).toBe("0.56.0");
    expect(result.constraints.get("instrmcp")).toBe("2.4.4");
    expect(result.constraints.get("qmeasure")).toBe("1.2.7");
    // Riverbank ships macOS wheels past 5.15.2; Windows does not. Both hosts
    // must keep resolving their own pin from the one shared constraint file.
    expect(result.constraints.get("pyqt5-qt5")).toBe("5.15.19");
    expect(result.lock.constraintsSha256).toBe(sha256(readFileSync(result.constraintsPath, "utf8")));
  });

  it("pins a separate Windows x64 runtime with only applicable platform dependencies", () => {
    const lockPath = fileURLToPath(new URL(
      "../../desktop/runtime/managed-runtime.win32-x64.lock.json",
      import.meta.url,
    ));
    const result = readManagedRuntimeBuildLock(lockPath, { platform: "win32", arch: "x64" });

    expect(result.lock).toMatchObject({ platform: "win32", arch: "x64", python: "3.12.12" });
    expect(result.constraints.get("pywin32")).toBe("311");
    expect(result.constraints.get("pywinpty")).toBe("3.0.2");
    expect(result.constraints.has("appnope")).toBe(false);
    expect(result.constraints.has("pexpect")).toBe(false);
    expect(result.constraints.has("ptyprocess")).toBe(false);
    // PyQt5-Qt5 has no Windows wheel and no sdist past 5.15.2, so an unpinned
    // or macOS-shaped pin makes the Windows managed runtime unbuildable.
    expect(result.constraints.get("pyqt5-qt5")).toBe("5.15.2");
  });

  it("keeps the macOS and Windows locks identical apart from platform and architecture", () => {
    const read = (name: string) => JSON.parse(readFileSync(
      fileURLToPath(new URL(`../../desktop/runtime/${name}`, import.meta.url)),
      "utf8",
    )) as Record<string, unknown>;
    const { platform: _macosPlatform, arch: _macosArch, ...macos } = read("managed-runtime.lock.json");
    const { platform: _windowsPlatform, arch: _windowsArch, ...windows } = read("managed-runtime.win32-x64.lock.json");

    // Only the constraint file expresses per-platform differences. Everything
    // else — Python version, pinned source revisions, constraints digest — must
    // be mirrored, or a bump applied to one lock silently leaves the other
    // platform building from a different source. Nothing else enforces this,
    // and the two locks touch disjoint lines so a merge will not conflict.
    expect(windows).toEqual(macos);
  });

  it("resolves one version per platform when a distribution is pinned per platform", () => {
    const constraints = [
      "instrmcp==2.4.4",
      "ipykernel==6.31.0",
      "jupyterlab==4.6.2",
      "pywin32==311; sys_platform == \"win32\"",
      "qcodes==0.56.0",
      "qmeasure==1.2.7",
      "split==2.0; sys_platform != \"win32\"",
      "split==1.0; sys_platform == \"win32\"",
      "",
    ].join("\n");

    for (const [platform, arch, expected] of [["darwin", "arm64", "2.0"], ["win32", "x64", "1.0"]] as const) {
      const result = readManagedRuntimeBuildLock(fixture(constraints, { platform, arch }), { platform, arch });
      expect(result.constraints.get("split")).toBe(expected);
    }
  });

  it.each([
    ["an unmarked pin alongside a platform pin", "split==2.0\nsplit==1.0; sys_platform == \"win32\""],
    ["the same platform marker twice", "split==2.0; sys_platform == \"win32\"\nsplit==1.0; sys_platform == \"win32\""],
    ["two markers that both cover one platform", "split==2.0; sys_platform == \"darwin\"\nsplit==1.0; sys_platform != \"win32\""],
  ])("rejects %s", (_label, splitPins) => {
    const constraints = [
      "instrmcp==2.4.4",
      "ipykernel==6.31.0",
      "jupyterlab==4.6.2",
      "qcodes==0.56.0",
      "qmeasure==1.2.7",
      splitPins,
      "",
    ].join("\n");

    const lockPath = fixture(constraints, { platform: "win32", arch: "x64" });
    expect(() => readManagedRuntimeBuildLock(lockPath, { platform: "win32", arch: "x64" })).toThrow(/duplicated/i);
  });

  it("fails closed on a modified constraint set", () => {
    const lockPath = fixture(minimumConstraints);
    writeFileSync(join(lockPath, "..", "constraints.txt"), `${minimumConstraints}extra==1\n`, "utf8");

    expect(() => readManagedRuntimeBuildLock(lockPath)).toThrow(/constraints do not match/i);
  });

  it.each([
    ["version ranges", minimumConstraints.replace("qcodes==0.56.0", "qcodes>=0.56.0"), /exact distribution pin/i],
    ["duplicate distributions", minimumConstraints.replace("qmeasure==1.2.7", "qcodes==0.56.0\nqmeasure==1.2.7"), /duplicated/i],
    ["audited QCoDeS drift", minimumConstraints.replace("qcodes==0.56.0", "qcodes==0.58.0"), /does not pin qcodes/i],
  ])("rejects %s", (_label, constraints, expected) => {
    const lockPath = fixture(constraints);
    expect(() => readManagedRuntimeBuildLock(lockPath)).toThrow(expected as RegExp);
  });

  it("rejects a build for a different architecture before installing anything", () => {
    const lockPath = fixture(minimumConstraints, { arch: process.arch === "arm64" ? "x64" : "arm64" });
    expect(() => readManagedRuntimeBuildLock(lockPath)).toThrow(/invalid or incompatible/i);
  });
});
