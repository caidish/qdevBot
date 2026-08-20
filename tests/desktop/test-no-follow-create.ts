import { closeSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { constants } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openCreateNoFollowSync } from "../../src/desktop/platform-filesystem.js";
import { expectPrivateMode } from "./posix-support.js";

/**
 * Whether this host lets an unprivileged process create a symbolic link.
 * POSIX always does; Windows needs Developer Mode or SeCreateSymbolicLink. The
 * symlink cases below are gated on the capability rather than on the platform,
 * because Windows is the platform whose protection is hand-rolled and therefore
 * the one most worth exercising wherever the host permits it.
 */
function symlinksAllowed(root: string): boolean {
  try {
    symlinkSync(join(root, "probe-target"), join(root, "probe-link"));
    rmSync(join(root, "probe-link"), { force: true });
    return true;
  } catch {
    return false;
  }
}

describe("openCreateNoFollowSync", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "qdb-nofollow-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("creates a file that does not exist yet", () => {
    const path = join(root, "fresh.log");
    const descriptor = openCreateNoFollowSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND, 0o600);
    try {
      writeFileSync(descriptor, "first\n", "utf8");
    } finally {
      closeSync(descriptor);
    }

    expect(readFileSync(path, "utf8")).toBe("first\n");
    expectPrivateMode(path, 0o600);
  });

  it("appends to an existing regular file instead of replacing it", () => {
    const path = join(root, "ledger.log");
    writeFileSync(path, "existing\n", { encoding: "utf8", mode: 0o600 });

    const descriptor = openCreateNoFollowSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND, 0o600);
    try {
      writeFileSync(descriptor, "added\n", "utf8");
    } finally {
      closeSync(descriptor);
    }

    expect(readFileSync(path, "utf8")).toBe("existing\nadded\n");
  });

  it("truncates an existing regular file when asked to", () => {
    const path = join(root, "config.py");
    writeFileSync(path, "stale contents that must not survive\n", { encoding: "utf8", mode: 0o600 });

    const descriptor = openCreateNoFollowSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, 0o600);
    try {
      writeFileSync(descriptor, "fresh\n", "utf8");
    } finally {
      closeSync(descriptor);
    }

    expect(readFileSync(path, "utf8")).toBe("fresh\n");
  });

  it("refuses a path that is already a symbolic link, and leaves its target alone", () => {
    if (!symlinksAllowed(root)) {
      // Windows without Developer Mode. The guarantee still holds here — an
      // attacker equally cannot plant the link — so there is nothing to assert.
      return;
    }
    const target = join(root, "secret.txt");
    const link = join(root, "jupyter_config.py");
    writeFileSync(target, "token=original\n", { encoding: "utf8", mode: 0o600 });
    symlinkSync(target, link);

    expect(() => openCreateNoFollowSync(link, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, 0o600)).toThrow();
    // The point of the guard is the target, not the error: before this helper
    // existed, Windows truncated and rewrote the file the link pointed at.
    expect(readFileSync(target, "utf8")).toBe("token=original\n");
    expect(statSync(target).size).toBe("token=original\n".length);
  });

  it("rejects flags without O_CREAT so the create and open paths cannot be confused", () => {
    const path = join(root, "present.log");
    writeFileSync(path, "", { encoding: "utf8", mode: 0o600 });

    expect(() => openCreateNoFollowSync(path, constants.O_WRONLY, 0o600))
      .toThrow(/use openNoFollowSync for existing ones/);
  });
});
