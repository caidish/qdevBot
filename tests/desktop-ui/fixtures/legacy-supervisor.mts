/**
 * A Desktop supervisor from before the shutdown RPC existed: it serves the
 * protocol over the authenticated endpoint, writes the same PID / build / pipe
 * key files, answers "Unknown Desktop method" to desktop.supervisor.shutdown,
 * and has no signal handler, so a signal ends it without any cleanup. Used to
 * exercise the bridge's compatibility path for a build upgrade.
 *
 * Arguments: JSON {runtimeDirectory, buildId, methodsLogPath}.
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { DESKTOP_SCHEMA_VERSION, type DesktopRequest, type DesktopResponse } from "../../../src/desktop/contract.js";
import { applyPrivateMode } from "../../../src/desktop/platform-filesystem.js";
import { runDesktopProtocolConnection } from "../../../src/desktop/server.js";
import { desktopSupervisorEndpoint, DESKTOP_SUPERVISOR_BUILD_FILE } from "../../../src/desktop/supervisor-server.js";
import { authenticateWindowsNamedPipeClient, writeWindowsNamedPipeKey } from "../../../src/desktop/windows-named-pipe-security.js";

const { runtimeDirectory, buildId, methodsLogPath } = JSON.parse(process.argv[2] ?? "{}") as {
  runtimeDirectory: string;
  buildId: string;
  methodsLogPath: string;
};
mkdirSync(runtimeDirectory, { recursive: true, mode: 0o700 });
applyPrivateMode(runtimeDirectory, 0o700);
const socketPath = desktopSupervisorEndpoint(runtimeDirectory);
const pidPath = join(runtimeDirectory, "qdevbot-desktop.pid");
const buildPath = join(runtimeDirectory, DESKTOP_SUPERVISOR_BUILD_FILE);
const pipeKey = process.platform === "win32" ? writeWindowsNamedPipeKey(runtimeDirectory) : undefined;

const server = createServer((socket) => {
  void (async () => {
    if (pipeKey) await authenticateWindowsNamedPipeClient(socket, pipeKey.value);
    // Every method name that reaches the wire, including the ones the
    // protocol layer refuses before any handler sees them.
    socket.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        const method = /"method":"([^"]+)"/.exec(line)?.[1];
        if (method) appendFileSync(methodsLogPath, `${method}\n`);
      }
    });
    await runDesktopProtocolConnection({
      input: socket,
      output: socket,
      errorOutput: process.stderr,
      handler: {
        async handle(request: DesktopRequest) {
          return {
            schemaVersion: DESKTOP_SCHEMA_VERSION,
            requestId: request.requestId,
            sessionId: request.sessionId,
            ok: true,
            payload: request.method === "desktop.state.get" ? { project: null, runtime: {} } : { projects: [] },
          } as unknown as DesktopResponse;
        },
      },
    });
  })().catch(() => socket.destroy());
});
server.listen({ path: socketPath, readableAll: false, writableAll: false }, () => {
  if (process.platform !== "win32") applyPrivateMode(socketPath, 0o600);
  writeFileSync(buildPath, `${JSON.stringify({ schemaVersion: 1, buildId, pid: process.pid })}\n`, { encoding: "utf8", mode: 0o600 });
  applyPrivateMode(buildPath, 0o600);
  // The PID file last: the bridge treats its presence as "supervisor up".
  writeFileSync(pidPath, `${process.pid}\n`, { encoding: "utf8", mode: 0o600 });
  applyPrivateMode(pidPath, 0o600);
  process.stdout.write(`${JSON.stringify({ ready: true, pid: process.pid })}\n`);
});
