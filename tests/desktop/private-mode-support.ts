import { lstatSync, statSync } from "node:fs";
import { expect } from "vitest";

/** Assert a path carries exactly these POSIX permission bits.
 *
 * Windows cannot express them. chmod there only toggles the read-only
 * attribute, so a file written with mode 0600 still reports 0666, and every
 * production check of these bits is guarded by `process.platform !== "win32"`
 * (see the Windows section of desktop/README.md). The tests must draw the same
 * line, and naming it once keeps the reason attached to the assertion instead
 * of scattering a bare platform check across dozens of call sites.
 *
 * Pass follow=false to check the link itself rather than its target. */
export function expectPrivateMode(path: string, mode: number, follow = true): void {
  if (process.platform === "win32") return;
  expect((follow ? statSync(path) : lstatSync(path)).mode & 0o777).toBe(mode);
}
