/**
 * Whether anybody can see an InstrMCP consent dialog, for clients other than
 * the qdevBot Desktop: the CLI, a STDIO server, an own-readwrite subagent.
 *
 * InstrMCP shows its consent dialog in the JupyterLab page that runs the
 * server's notebook, through the InstrMCP toolbar. With no such page attached
 * nobody can answer, and a consent-gated call waits for a decision that never
 * comes. The Desktop checks its own nonce-bound attestation; other clients
 * use what InstrMCP reports to any MCP client:
 *
 * - `notebook_server_status` reports the server's mode. InstrMCP asks for
 *   consent only in "unsafe" mode: in "safe" mode its consent-gated tools are
 *   not registered, and in "dangerous" mode it approves every request itself
 *   (the qdevbench Docker sidecar runs dangerous mode).
 * - InstrMCP 2.5.0 publishes its toolbar's page liveness (the page heartbeats;
 *   the kernel drops a silent page) in the kernel variable
 *   `qdevbot_instrmcp_frontend`, readable with `notebook_read_variable`.
 *
 * Anything that cannot be read or understood refuses the call: refusing once
 * too often is better than letting one through (PM ruling 2026-10-03).
 */

export const CONSENT_PAGE_NOT_ATTACHED_REFUSAL =
  "JupyterLab consent page is not attached; open the notebook that runs the InstrMCP server in JupyterLab, with the InstrMCP toolbar showing, then try again. This call was not sent.";

export const CONSENT_PAGE_UNKNOWN_REFUSAL =
  "The InstrMCP server did not report whether a JupyterLab consent page is attached, so nobody may see the consent dialog. Either no page has attached since the server started, or the server is older than InstrMCP 2.5.0 or did not answer. Open the notebook that runs the InstrMCP server in JupyterLab, with the InstrMCP toolbar showing, then try again. This call was not sent.";

/** The kernel variable InstrMCP 2.5.0 publishes its toolbar page liveness in. */
export const INSTRMCP_PAGE_LIVENESS_VARIABLE = "qdevbot_instrmcp_frontend";

/** Reads one InstrMCP tool and returns its unwrapped JSON result. */
export type InstrMcpReader = (toolName: string, args: Record<string, unknown>) => Promise<unknown>;

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** InstrMCP's toolbar page attestation, read from INSTRMCP_PAGE_LIVENESS_VARIABLE. */
export interface ToolbarAttestation {
  /** The page is connected and InstrMCP has counted at least one connection. */
  attached: boolean;
  /** InstrMCP reports the page disconnected. */
  detached: boolean;
  /** The whole Python repr, for checks a caller adds (the Desktop's launch nonce). */
  repr: string;
}

/**
 * Parses a `notebook_read_variable(INSTRMCP_PAGE_LIVENESS_VARIABLE, detailed: true)`
 * result. Returns null unless it is the whole repr of a schemaVersion 1
 * toolbar attestation whose `connected` flag can be read. The one parser for
 * both the Desktop gate (which adds its nonce check) and the gate for other
 * clients.
 */
export function parseToolbarAttestation(value: unknown): ToolbarAttestation | null {
  const variable = record(value);
  if (!variable || variable.type !== "dict" || variable.repr_truncated !== false || typeof variable.repr !== "string") {
    return null;
  }
  const repr = variable.repr;
  // Each value must end at the next key or the end of the dict: schemaVersion 10 is not 1.
  if (
    !/['"]schemaVersion['"]\s*:\s*1\s*[,}]/.test(repr)
    || !/['"]target['"]\s*:\s*['"]mcp:toolbar_control['"]\s*[,}]/.test(repr)
  ) return null;
  const connected = /['"]connected['"]\s*:\s*(True|False)\s*[,}]/.exec(repr)?.[1];
  if (connected === undefined) return null;
  const connectionCount = Number(/['"]connectionCount['"]\s*:\s*(\d+)\s*[,}]/.exec(repr)?.[1] ?? 0);
  return {
    attached: connected === "True" && connectionCount >= 1,
    detached: connected === "False",
    repr,
  };
}

/**
 * The toolbar page state in a `notebook_read_variable` result for
 * INSTRMCP_PAGE_LIVENESS_VARIABLE: "attached", "detached", or "unknown" when
 * the variable is missing (no page has attached since the server started, or
 * an InstrMCP older than 2.5.0) or does not have the expected shape.
 */
export function instrMcpConsentPageState(value: unknown): "attached" | "detached" | "unknown" {
  const attestation = parseToolbarAttestation(value);
  if (attestation?.attached) return "attached";
  return attestation?.detached ? "detached" : "unknown";
}

/**
 * How long the gate waits for one read of the server. A read that has not
 * answered by then counts as a server that did not report its state, and the
 * call is refused. The reads have no side effects.
 */
export const CONSENT_GATE_READ_TIMEOUT_MS = 10_000;

async function readWithinLimit(read: InstrMcpReader, toolName: string, args: Record<string, unknown>): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read(toolName, args),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${toolName} did not answer within ${CONSENT_GATE_READ_TIMEOUT_MS} ms`)),
          CONSENT_GATE_READ_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The consent gate for an InstrMCP adapter outside the Desktop. Returns null
 * when the call may be sent, else the refusal; reads the server fresh on
 * every call.
 */
export function createInstrMcpConsentPageGate(read: InstrMcpReader): (toolName: string) => Promise<string | null> {
  return async () => {
    let mode: unknown;
    try {
      mode = record(await readWithinLimit(read, "notebook_server_status", {}))?.mode;
    } catch {
      return CONSENT_PAGE_UNKNOWN_REFUSAL;
    }
    if (mode === "dangerous" || mode === "safe") return null;
    if (mode !== "unsafe") return CONSENT_PAGE_UNKNOWN_REFUSAL;
    let page: ReturnType<typeof instrMcpConsentPageState>;
    try {
      page = instrMcpConsentPageState(await readWithinLimit(read, "notebook_read_variable", {
        name: INSTRMCP_PAGE_LIVENESS_VARIABLE,
        detailed: true,
      }));
    } catch {
      return CONSENT_PAGE_UNKNOWN_REFUSAL;
    }
    if (page === "attached") return null;
    return page === "detached" ? CONSENT_PAGE_NOT_ATTACHED_REFUSAL : CONSENT_PAGE_UNKNOWN_REFUSAL;
  };
}
