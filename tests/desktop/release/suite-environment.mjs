import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

export function isolateSourceSuiteEnvironment({ environment, suite, stateRoot, platform = process.platform }) {
  if (suite.packageRequired) return { ...environment };

  const profile = resolve(stateRoot, suite.id, "profile");
  const temporary = join(profile, "tmp");
  const qdevbotHome = join(profile, ".qdevbot");
  const isolated = {
    ...environment,
    HOME: profile,
    QDEVBOT_HOME: qdevbotHome,
    TEMP: temporary,
    TMP: temporary,
    TMPDIR: temporary,
  };
  mkdirSync(temporary, { recursive: true, mode: 0o700 });

  if (platform === "win32") {
    isolated.USERPROFILE = profile;
    isolated.APPDATA = join(profile, "AppData", "Roaming");
    isolated.LOCALAPPDATA = join(profile, "AppData", "Local");
    mkdirSync(isolated.APPDATA, { recursive: true, mode: 0o700 });
    mkdirSync(isolated.LOCALAPPDATA, { recursive: true, mode: 0o700 });
  } else {
    isolated.XDG_CONFIG_HOME = join(profile, ".config");
    isolated.XDG_CACHE_HOME = join(profile, ".cache");
    mkdirSync(isolated.XDG_CONFIG_HOME, { recursive: true, mode: 0o700 });
    mkdirSync(isolated.XDG_CACHE_HOME, { recursive: true, mode: 0o700 });
  }

  return isolated;
}
