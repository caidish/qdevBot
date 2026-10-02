import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";

const HOME_KEYS = ["HOME", "USERPROFILE", "QDEVBOT_HOME", "HOMEDRIVE", "HOMEPATH"] as const;

export function testHomeEnvironment(home: string, environment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = { ...environment, HOME: home, USERPROFILE: home, QDEVBOT_HOME: join(home, ".qdevbot") };
  if (process.platform === "win32") {
    result.HOMEDRIVE = parse(home).root.replace(/[\\/]$/, "");
    result.HOMEPATH = home.slice(result.HOMEDRIVE.length);
  }
  return result;
}

/** Point every home lookup (and inherited child environment) at one owned home. */
export function useTestHome(home: string): () => void {
  const previous = HOME_KEYS.map((key) => [key, process.env[key]] as const);
  const isolated = testHomeEnvironment(home);
  for (const key of HOME_KEYS) {
    if (isolated[key] !== undefined) process.env[key] = isolated[key];
  }
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

export function createTestHome(parent = process.env.QDEVBOT_TEST_HOME_ROOT ?? tmpdir()): { home: string; dispose: () => void } {
  const home = mkdtempSync(join(parent, "qdevbot-test-home-"));
  // Some runtime checks canonicalize the home and product directories.
  mkdirSync(join(home, ".qdevbot"));
  const restore = useTestHome(home);
  return { home, dispose: () => {
    restore();
    rmSync(home, { recursive: true, force: true });
  } };
}
