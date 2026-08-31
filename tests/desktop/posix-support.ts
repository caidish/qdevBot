import { execFileSync } from "node:child_process";
import { chmodSync, lstatSync, rmSync, statSync, symlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyPrivateMode, windowsSystemExecutable } from "../../src/desktop/platform-filesystem.js";
import { readWindowsPrivateAcl } from "../../src/desktop/windows-private-acl.js";

/** Several guarantees in this codebase are POSIX-only by construction, and the
 * production code says so: it wraps them in `process.platform !== "win32"`.
 * Windows chmod only toggles a read-only attribute, Windows has no Unix domain
 * sockets, and Windows cannot express 0600/0700. Tests must draw the same line,
 * and drawing it through these two names keeps the reason in one place instead
 * of repeating a bare platform check — and its explanation — at every site.
 *
 * See the Windows section of desktop/README.md for the full list. */
export const itPosixOnly = it.runIf(process.platform !== "win32");
export const describePosixOnly = describe.runIf(process.platform !== "win32");

/** Whether this host lets an unprivileged process create a symbolic link.
 *
 * POSIX always does. Windows needs Developer Mode or SeCreateSymbolicLink, so a
 * fixture that plants a link to prove the code refuses it fails on the planting
 * instead — `EPERM: operation not permitted, symlink`, which reads as a product
 * defect and is not one.
 *
 * Gate on this rather than on the platform. Windows is where the no-follow
 * behaviour is hand-rolled instead of enforced by the kernel, so it is the
 * platform most worth exercising wherever the host permits, and a bare
 * `process.platform` check would give up exactly there. Where the link cannot
 * be created the guarantee still holds for the same reason — an attacker cannot
 * plant one either — so the caller should return rather than assert nothing.
 */
type SymlinkType = Parameters<typeof symlinkSync>[2];

export function symlinksAllowed(directory: string, type?: SymlinkType): boolean {
  const probe = join(directory, `.qdevbot-symlink-probe-${randomUUID()}`);
  try {
    symlinkSync(type === "dir" ? directory : join(directory, "probe-target"), probe, type);
    return true;
  } catch {
    return false;
  } finally {
    rmSync(probe, { force: true });
  }
}

/** The other half of `symlinksAllowed`: on a host that cannot plant a link,
 * assert that it genuinely cannot, instead of asserting nothing.
 *
 * The guarantee under test is that a planted link is never followed. Where the
 * host refuses to create one, that guarantee holds because the attack cannot be
 * staged — but only if the refusal is real. Checking it keeps the Windows branch
 * of these tests meaningful rather than vacuous. */
export function expectSymlinkPlantingRefused(target: string, path: string, type?: SymlinkType): void {
  expect(() => symlinkSync(target, path, type), `${path} must not be plantable on a host without symlink privilege`).toThrow();
}

/** Assert a path is private using the native permission model on each host. */
export function expectPrivateMode(path: string, mode: number, follow = true): void {
  if (process.platform === "win32") {
    expect(mode === 0o600 || mode === 0o700).toBe(true);
    expect(readWindowsPrivateAcl(path)).toMatchObject({
      ownedByCurrentUser: true,
      grantsCurrentUser: true,
      grantsOtherPrincipals: false,
      daclProtected: true,
    });
    return;
  }
  expect((follow ? statSync(path) : lstatSync(path)).mode & 0o777).toBe(mode);
}

export function makePrivateModeAccessibleToOthers(path: string, posixMode: number): void {
  if (process.platform === "win32") {
    execFileSync(windowsSystemExecutable("System32\\icacls.exe"), [path, "/grant", "*S-1-1-0:(R)"], { stdio: "ignore" });
    return;
  }
  chmodSync(path, posixMode);
}

export function restorePrivateMode(path: string, mode: number): void {
  applyPrivateMode(path, mode);
}
