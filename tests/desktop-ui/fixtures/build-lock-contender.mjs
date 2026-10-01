// One contender in the build-lock race test: acquire, record the held
// interval, hold briefly, release. Exit 0 = held, 2 = refused (live owner).
import { appendFileSync } from "node:fs";
import { acquireDesktopBuildLock } from "../../../desktop/shell/build-lock.mjs";

const [cacheDir, logPath, holdMs] = process.argv.slice(2);
let lock;
try {
  lock = acquireDesktopBuildLock(cacheDir, "race-contender");
} catch (error) {
  if (/already running/i.test(String(error?.message))) process.exit(2);
  console.error(error?.stack ?? String(error));
  process.exit(1);
}
const start = Date.now();
if (!lock.owns()) {
  console.error("acquired a lock it does not own");
  process.exit(1);
}
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(holdMs));
const stillOwned = lock.owns();
const end = Date.now();
lock.release();
appendFileSync(logPath, `${JSON.stringify({ pid: process.pid, start, end, stillOwned })}\n`);
process.exit(stillOwned ? 0 : 1);
