import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join, parse, resolve } from "node:path";
import { userInfo } from "node:os";

export type StateSnapshot = Map<string, string>;

/** Metadata only: never read file contents or follow links out of the state tree. */
export function snapshotState(root: string): StateSnapshot {
  const entries: StateSnapshot = new Map();
  const visit = (path: string, relativePath: string): void => {
    const info = lstatSync(path);
    const kind = info.isSymbolicLink() ? "link" : info.isDirectory() ? "directory" : "file";
    entries.set(relativePath, JSON.stringify({ kind, size: info.size, mtimeMs: info.mtimeMs }));
    if (kind === "directory") {
      for (const name of readdirSync(path).sort()) visit(join(path, name), relativePath === "." ? name : `${relativePath}/${name}`);
    }
  };
  if (existsSync(root)) visit(root, ".");
  return entries;
}

export function snapshotRoot(root: string): StateSnapshot {
  return new Map(readdirSync(root).sort().map((name) => [name, "present"]));
}

export function changedEntries(before: StateSnapshot, after: StateSnapshot): string[] {
  return [...new Set([...before.keys(), ...after.keys()])].sort().flatMap((path) => {
    if (!before.has(path)) return [`created: ${path}`];
    if (!after.has(path)) return [`deleted: ${path}`];
    return before.get(path) === after.get(path) ? [] : [`modified: ${path}`];
  });
}

export function createFilesystemGuard(stateRoot: string, driveRoot: string): () => void {
  const beforeState = snapshotState(stateRoot);
  const beforeRoot = snapshotRoot(driveRoot);
  return () => {
    const stateChanges = changedEntries(beforeState, snapshotState(stateRoot));
    const rootChanges = changedEntries(beforeRoot, snapshotRoot(driveRoot));
    if (stateChanges.length || rootChanges.length) {
      throw new Error([
        `Test filesystem guard detected changes (possibly concurrent activity; never auto-delete):`,
        ...stateChanges.map((change) => `${stateRoot}: ${change}`),
        ...rootChanges.map((change) => `${driveRoot}: ${change}`),
      ].join("\n"));
    }
  };
}

export default function setup(): () => void {
  // userInfo uses the OS account profile, not HOME/USERPROFILE/QDEVBOT_HOME.
  // In particular, callers may already have redirected all three before Vitest.
  const stateRoot = join(userInfo().homedir, ".qdevbot");
  const driveRoot = parse(resolve(process.cwd())).root;
  console.log(`[test filesystem guard] protecting ${stateRoot} and ${driveRoot}`);
  const verify = createFilesystemGuard(stateRoot, driveRoot);
  return () => {
    try {
      verify();
      console.log("[test filesystem guard] protected state and drive-root entries unchanged");
    }
    catch (error) {
      // Vitest can log a global-teardown error yet exit zero. This guard must
      // make the command fail even when all test assertions passed.
      process.exitCode = 1;
      throw error;
    }
  };
}
