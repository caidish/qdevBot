export type PreparedProcessRow = {
  pid: number;
  ppid: number;
  owner: string;
  command: string;
  environment?: string;
};

const WINDOWS_EXTENSION_HOST_ENTRYPOINT = "vs/workbench/api/node/extensionHostProcess";

function hasEnvironmentEntry(environment: string | undefined, name: string, value: string): boolean {
  if (environment === undefined) return false;
  return environment.split("\0").some((entry) => entry === `${name}=${value}`);
}

export function selectPreparedExtensionHosts(
  rows: PreparedProcessRow[],
  rootPid: number,
  owner: string,
  platform: NodeJS.Platform,
): PreparedProcessRow[] {
  const descendants = new Set([rootPid]);
  for (;;) {
    const next = rows.filter((row) => descendants.has(row.ppid) && !descendants.has(row.pid));
    if (next.length === 0) break;
    for (const row of next) descendants.add(row.pid);
  }
  return rows.filter((row) => (
    descendants.has(row.pid) &&
    row.pid !== rootPid &&
    row.owner === owner &&
    (platform === "win32"
      ? hasEnvironmentEntry(row.environment, "VSCODE_ESM_ENTRYPOINT", WINDOWS_EXTENSION_HOST_ENTRYPOINT)
      : /Helper \(Plugin\)|extensionHostProcess|--type=extensionHost/i.test(row.command)) &&
    !/adapter[\\/]cli\.js\s+--mode\s+desktop-supervisor(?:\s|$)/i.test(row.command)
  ));
}
