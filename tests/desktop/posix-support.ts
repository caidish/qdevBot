import { lstatSync, statSync } from "node:fs";
import { describe, expect, it } from "vitest";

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

/** Assert a path carries exactly these POSIX permission bits; a no-op on
 * Windows, where a file written with mode 0600 still reports 0666.
 * Pass follow=false to check the link itself rather than its target. */
export function expectPrivateMode(path: string, mode: number, follow = true): void {
  if (process.platform === "win32") return;
  expect((follow ? statSync(path) : lstatSync(path)).mode & 0o777).toBe(mode);
}
