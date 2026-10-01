/**
 * A Desktop supervisor from before the shutdown RPC existed: it serves the
 * protocol over the authenticated endpoint, writes the same PID / build / pipe
 * key files, answers "Unknown Desktop method" to desktop.supervisor.shutdown,
 * and has no signal handler, so a signal ends it without any cleanup. Used to
 * exercise the bridge's compatibility path for a build upgrade.
 *
 * Two such supervisors exist, told apart by `refusal`: one whose protocol
 * layer never admits the method name (INVALID_REQUEST, the default), and one
 * whose protocol layer admits it and whose adapter then answers
 * METHOD_NOT_FOUND, as src/desktop/adapter.ts does for an unknown method.
 *
 * Arguments: JSON {runtimeDirectory, buildId, methodsLogPath, refusal?}.
 * The log receives one line per request method seen on the wire and one
 * `response:<code>` line per failed response written.
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { DESKTOP_SCHEMA_VERSION, type DesktopRequest, type DesktopResponse } from "../../../src/desktop/contract.js";
import { applyPrivateMode } from "../../../src/desktop/platform-filesystem.js";
import { runDesktopProtocolConnection } from "../../../src/desktop/server.js";
import { desktopSupervisorEndpoint, DESKTOP_SUPERVISOR_BUILD_FILE } from "../../../src/desktop/supervisor-server.js";
import { authenticateWindowsNamedPipeClient, writeWindowsNamedPipeKey } from "../../../src/desktop/windows-named-pipe-security.js";

const { runtimeDirectory, buildId, methodsLogPath, refusal = "protocol" } = JSON.parse(process.argv[2] ?? "{}") as {
  runtimeDirectory: string;
  buildId: string;
  methodsLogPath: string;
  refusal?: "protocol" | "handler";
};
const SHUTDOWN_METHOD = "desktop.supervisor.shutdown";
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
    const output = new PassThrough();
    output.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        const code = /"ok":false,"error":\{"code":"([^"]+)"/.exec(line);
        if (code) appendFileSync(methodsLogPath, `response:${code[1]}\n`);
      }
    });
    output.pipe(socket);
    await runDesktopProtocolConnection({
      input: socket,
      output,
      errorOutput: process.stderr,
      ...(refusal === "handler" ? { additionalMethods: new Set([SHUTDOWN_METHOD]) } : {}),
      handler: {
        async handle(request: DesktopRequest) {
          if (String(request.method) === SHUTDOWN_METHOD) {
            // What src/desktop/adapter.ts answers for a method it does not know.
            return {
              schemaVersion: DESKTOP_SCHEMA_VERSION,
              requestId: request.requestId,
              sessionId: request.sessionId,
              ok: false,
              error: { code: "METHOD_NOT_FOUND", message: `Unknown Desktop method: ${SHUTDOWN_METHOD}`, recoverable: false },
            } as unknown as DesktopResponse;
          }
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
