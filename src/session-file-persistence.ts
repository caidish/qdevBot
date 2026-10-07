import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";

type PersistableSessionManager = Pick<
  SessionManager,
  "getEntries" | "getHeader" | "getSessionFile" | "setSessionFile"
>;

/**
 * Pi delays creating a Session file until the first Agent response. Desktop
 * must persist it sooner because a zero-turn control Session can still be
 * stopped, closed, and resumed later.
 */
export function persistSessionFileImmediately(sessionManager: PersistableSessionManager): void {
  const sessionFile = sessionManager.getSessionFile();
  if (!sessionFile || existsSync(sessionFile)) return;

  const header = sessionManager.getHeader();
  if (!header) throw new Error("The Agent Session has no persistent history header.");

  const contents = [header, ...sessionManager.getEntries()]
    .map((entry) => JSON.stringify(entry))
    .join("\n");
  try {
    writeFileSync(sessionFile, `${contents}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }

  // Reloading the exact same file marks it flushed, so later Pi writes append
  // instead of trying to create the already materialized file again.
  sessionManager.setSessionFile(sessionFile);
}

/** Rebuild the empty history header used by Desktop versions before 0f293b05. */
export function repairMissingZeroTurnSessionFile(
  sessionFile: string,
  projectPath: string,
  sessionsDirectory: string,
): void {
  const resolvedFile = resolve(sessionFile);
  const resolvedDirectory = resolve(sessionsDirectory);
  if (realpathSync(dirname(resolvedFile)) !== realpathSync(resolvedDirectory)) {
    throw new Error("The missing Agent history path is outside the QDevBot Session directory.");
  }
  if (existsSync(resolvedFile)) return;
  const manager = SessionManager.open(resolvedFile, resolvedDirectory, resolve(projectPath));
  persistSessionFileImmediately(manager);
}
