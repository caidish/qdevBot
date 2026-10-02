import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";

const HOME_KEYS = ["HOME", "USERPROFILE", "QDEVBOT_HOME", "HOMEDRIVE", "HOMEPATH"] as const;

/** Point every home lookup (and inherited child environment) at one owned home. */
export function useTestHome(home: string): () => void {
  const previous = HOME_KEYS.map((key) => [key, process.env[key]] as const);
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.QDEVBOT_HOME = join(home, ".qdevbot");
  if (process.platform === "win32") {
    process.env.HOMEDRIVE = parse(home).root.replace(/[\\/]$/, "");
    process.env.HOMEPATH = home.slice(process.env.HOMEDRIVE.length);
  }
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

export function createTestHome(): { home: string; dispose: () => void } {
  const home = mkdtempSync(join(tmpdir(), "qdevbot-test-home-"));
  // Some runtime checks canonicalize the home and product directories.
  mkdirSync(join(home, ".qdevbot"));
  const restore = useTestHome(home);
  return { home, dispose: () => {
    restore();
    rmSync(home, { recursive: true, force: true });
  } };
}
