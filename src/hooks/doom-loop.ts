/**
 * Doom-loop detector: a transformContext stage that identifies repeating
 * tool-call patterns and appends a synthetic reminder when the model is
 * stuck. Port of ForgeCode's algorithm with one physics-aware addition:
 * an error-correlation guard that suppresses detection when matched
 * calls were successful (legitimate polling).
 */

/**
 * Produce a stable JSON string for tool-call args, sorting object keys
 * recursively so that key-order differences do not produce different
 * signatures. Returns an empty string for null/undefined or input that
 * cannot be stringified (e.g., circular references).
 */
export function canonicalizeArgs(args: unknown): string {
  if (args === null || args === undefined) return "";
  try {
    return JSON.stringify(sortKeys(args));
  } catch {
    return "";
  }
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(obj).sort()) {
      out[k] = sortKeys(obj[k]);
    }
    return out;
  }
  return value;
}

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { hasStructuredError } from "./internal/structured-error.js";

export interface Signature {
  toolName: string;
  canonicalArgs: string;
  callId: string;
}

/**
 * Walk the conversation in chronological order. For each assistant
 * tool_use block, emit a Signature. Skips malformed entries that
 * lack a tool name.
 */
export function extractSignatures(messages: AgentMessage[]): Signature[] {
  const out: Signature[] = [];
  for (const msg of messages) {
    const m = msg as unknown as Record<string, unknown>;
    if (m.role !== "assistant") continue;
    const content = m.content;
    if (!Array.isArray(content)) continue;
    for (const block of content as Array<Record<string, unknown>>) {
      if (block.type !== "toolCall") continue;
      const toolName = block.name as string | undefined;
      const callId = block.id as string | undefined;
      if (!toolName || !callId) continue;
      out.push({
        toolName,
        canonicalArgs: canonicalizeArgs(block.arguments),
        callId,
      });
    }
  }
  return out;
}

/**
 * Build a Map<callId, isError> from tool-role messages so detection can
 * look up the outcome of each call referenced in a candidate pattern.
 *
 * Recognizes both Pi-Agent's SDK-level isError flag AND Phase 1's
 * "structured error in content" convention ({ ok: false, error: {...} }
 * JSON inside content text), since Phase 1 tools never throw — they
 * report failures as successful results with structured payloads.
 */
export function extractErrorMap(messages: AgentMessage[]): Map<string, boolean> {
  const map = new Map<string, boolean>();
  for (const msg of messages) {
    const m = msg as unknown as Record<string, unknown>;
    if (m.role !== "toolResult") continue;
    const callId = m.toolCallId as string | undefined;
    if (!callId) continue;
    const isError = Boolean(m.isError) || hasStructuredError(m.content);
    map.set(callId, isError);
  }
  return map;
}

/**
 * Extract the textual content of each tool result, keyed by call ID. Used by
 * the notebook-bridge-degraded detector, which keys on result CONTENT (timeout
 * / stale markers) rather than the SDK isError flag — instrMCP reports bridge
 * timeouts as "successful" tool calls carrying a `{success:false, error:...}`
 * payload, so they never set isError.
 */
export function extractResultTextMap(messages: AgentMessage[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const msg of messages) {
    const m = msg as unknown as Record<string, unknown>;
    if (m.role !== "toolResult") continue;
    const callId = m.toolCallId as string | undefined;
    if (!callId) continue;
    map.set(callId, resultTextOf(m.content));
  }
  return map;
}

function resultTextOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return (content as Array<Record<string, unknown>>)
      .map((b) => (typeof b.text === "string" ? b.text : ""))
      .join("");
  }
  return "";
}

/**
 * instrMCP notebook tools that round-trip through the JupyterLab frontend bridge
 * (and therefore fail when it degrades). Excludes kernel/server-side tools like
 * notebook_list_variables / notebook_kernel_status / notebook_server_status,
 * which keep working when only the frontend bridge is down.
 */
const NOTEBOOK_BRIDGE_TOOLS = [
  "notebook_add_cell",
  "notebook_execute_active_cell",
  "notebook_apply_patch",
  "notebook_move_cursor",
  "notebook_delete_cell",
  "notebook_read_active_cell",
  "notebook_read_active_cell_output",
  "notebook_read_content",
];

/**
 * True if this signature is a frontend-bridge notebook-control call. qdevbot
 * routes instrMCP through the `instrmcp` proxy, so the real tool name lives in
 * the canonicalized args as `"tool":"notebook_..."`.
 */
export function isNotebookBridgeCall(sig: Signature): boolean {
  if (sig.toolName !== "instrmcp") return false;
  return NOTEBOOK_BRIDGE_TOOLS.some((t) => sig.canonicalArgs.includes(`"tool":"${t}"`));
}

/**
 * True if a notebook-control result shows the bridge-degradation signature:
 * a frontend round-trip timeout, an execution-wait timeout, a stale active-cell
 * snapshot, or a dead/absent frontend comm.
 */
export function isBridgeDegradedResult(text: string): boolean {
  if (!text) return false;
  const t = text.toLowerCase();
  return (
    t.includes("timeout waiting for frontend response") ||
    t.includes("timeout after") || // "Timeout after 30.0s waiting for execution to complete"
    t.includes('"status": "timeout"') ||
    t.includes('"status":"timeout"') ||
    t.includes('"is_stale": true') ||
    t.includes('"is_stale":true') ||
    t.includes("no active frontend connection") ||
    t.includes("stale_reason")
  );
}

/**
 * Find a degraded JupyterLab notebook-frontend bridge: among the notebook-control
 * calls (in order, ignoring interspersed non-notebook calls), count the trailing
 * run whose results show the degradation signature. Fire when that run is
 * ≥ `threshold`. Once the bridge dies every subsequent control call degrades, so
 * the run grows quickly; the threshold filters out a single transient stale read.
 */
export function findNotebookBridgeDegraded(
  signatures: Signature[],
  resultTextMap: Map<string, string>,
  threshold: number,
): { count: number } | null {
  const bridgeCalls = signatures.filter(isNotebookBridgeCall);
  if (bridgeCalls.length < threshold) return null;
  let count = 0;
  for (let i = bridgeCalls.length - 1; i >= 0; i--) {
    const text = resultTextMap.get(bridgeCalls[i].callId) ?? "";
    if (isBridgeDegradedResult(text)) count += 1;
    else break;
  }
  if (count < threshold) return null;
  return { count };
}

/**
 * Find a repeating pattern at the suffix of the sequence. For each pattern
 * length L = 1..sequence.length, count how many times the last-L slice
 * repeats consecutively walking backwards. Return the FIRST hit (smallest L)
 * that meets `threshold` repetitions; null if none.
 *
 * Direct port of ForgeCode's check_repeating_pattern (.ref_forgecode/
 * crates/forge_app/src/hooks/doom_loop.rs).
 */
export function findRepeatingPattern<T>(
  sequence: T[],
  threshold: number,
): { patternLength: number; repetitions: number } | null {
  if (sequence.length === 0) return null;
  if (sequence.length < threshold) return null;

  for (let L = 1; L < sequence.length; L++) {
    const reps = countSuffixPatternRepetitions(sequence, L);
    if (reps >= threshold) return { patternLength: L, repetitions: reps };
  }
  return null;
}

/**
 * Count how many times a pattern of length `L` repeats at the END of the
 * sequence, walking backwards. The pattern is defined as the last L
 * elements (the most-recent slice). Returns 0 if no repetition.
 */
function countSuffixPatternRepetitions<T>(sequence: T[], L: number): number {
  if (L === 0 || sequence.length < L) return 0;

  const total = sequence.length;

  // If the total length is not a multiple of L, the trailing piece is a
  // partial match — only counts as a "repetition" if it is a prefix of
  // the pattern. Forge handles this; we mirror.
  let checkLen = total;
  let repetitions = 0;

  if (total % L !== 0) {
    const partialLen = total % L;
    if (total < L + partialLen) return 0;
    const patternStart = total - partialLen - L;
    const pattern = sequence.slice(patternStart, patternStart + L);
    const partial = sequence.slice(total - partialLen, total);
    const prefix = pattern.slice(0, partialLen);
    const matches = partial.every((v, i) => deepEq(v, prefix[i]));
    if (!matches) return 0;
    repetitions += 1;
    checkLen = total - partialLen;
  }

  if (checkLen < L) return repetitions;

  const patternStart = checkLen - L;
  const pattern = sequence.slice(patternStart, checkLen);
  repetitions += 1; // the pattern itself

  let pos = patternStart;
  while (pos >= L) {
    pos -= L;
    const chunk = sequence.slice(pos, pos + L);
    if (chunk.every((v, i) => deepEq(v, pattern[i]))) {
      repetitions += 1;
    } else {
      break;
    }
  }
  return repetitions;
}

function deepEq<T>(a: T, b: T): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Return true if at least `fraction` of the matched signatures correspond
 * to error tool results. Unknown call IDs are treated as non-error (most
 * conservative: don't fire if we can't confirm errors).
 */
export function hasErrorMajority(
  matched: Signature[],
  errorMap: Map<string, boolean>,
  fraction: number,
): boolean {
  if (matched.length === 0) return false;
  let errors = 0;
  for (const sig of matched) {
    if (errorMap.get(sig.callId) === true) errors += 1;
  }
  return errors / matched.length >= fraction;
}

import type { DoomLoopConfig } from "./index.js";

interface DoomLoopTraceSink {
  recordDoomLoop(info: { pattern_length: number; repetitions: number; suppressed_by_guard: boolean }): void;
}

const REMINDER_TEMPLATE = (n: number) =>
  `<system-reminder>
You appear to be stuck in a repetitive loop, having made ${n} similar tool calls
without progress. Reconsider your approach. Try a different tool or different
arguments. If still stuck, explain what you're trying to accomplish and ask for
clarification.
</system-reminder>`;

const INSPECT_GETSOURCE_REMINDER = (n: number) =>
  `<system-reminder>
You have called \`inspect.getsource\` ${n} times in a row to introspect library
internals. instrMCP advertises pre-filled measurement templates as MCP resources
(e.g. \`resource://measureit_sweep1d_template\`, \`..._sweep2d_template\`). List
them with \`instrmcp({resources: true})\` and fetch one with
\`instrmcp({resource_uri: '...'})\`. Use the template instead of reading source.
</system-reminder>`;

const NOTEBOOK_BRIDGE_DEGRADED_REMINDER = (n: number) =>
  `<system-reminder>
The JupyterLab notebook frontend bridge appears degraded: your last ${n} notebook-control
calls (add_cell / execute_active_cell / apply_patch / move_cursor / positioned reads)
returned timeouts or stale data, while the kernel and instruments are still reachable.
STOP retrying the notebook bridge — further add/execute/patch/cursor calls will keep
timing out, and re-running the active cell only re-runs a stale one.
First, try to RECOVER the measurement bridge-free: \`notebook_execute_code\` runs a code
string directly on the kernel with no frontend round-trip, so it still works when the
active-cell bridge is down — use it to run the sweep/measurement you were attempting and
read its output. Only if \`notebook_execute_code\` is itself unavailable or also fails,
fall back to the best supported answer from data you CAN still read: current device/station
parameters (\`qcodes_get_parameter_values\` / \`qcodes_get_parameter_info\`), any prior sweep
results, and \`database_*\` / \`measureit_*\` status. If no fresh measurement was possible,
clearly state that the notebook execution channel was unavailable and give a
clearly-caveated partial conclusion rather than refusing outright.
</system-reminder>`;

/**
 * Scan the suffix of a signature list and return the run-length of consecutive
 * trailing tool calls whose canonical args contain the literal substring
 * `inspect.getsource`. Returns `null` if the run is shorter than `threshold`.
 *
 * Narrow on purpose: targets the specific introspection-tarpit observed in
 * issue #9 (agent reads QCoDeS internals 13 times instead of fetching the
 * Sweep2D template), not a general "model is wandering" signal.
 */
export function findInspectGetsourceLoop(
  signatures: Signature[],
  threshold: number,
): { count: number } | null {
  if (signatures.length < threshold) return null;
  let count = 0;
  for (let i = signatures.length - 1; i >= 0; i--) {
    if (signatures[i].canonicalArgs.includes("inspect.getsource")) {
      count += 1;
    } else {
      break;
    }
  }
  if (count < threshold) return null;
  return { count };
}

/**
 * Create the transformContext stage. Returns identity when disabled.
 *
 * State (closed-over): lastDetection — the most recent (patternLength, repetitions)
 * detected. Re-fire only when the new detection extends past the previous one,
 * so we don't inject every turn while still mid-loop.
 */
export function createDoomLoopTransform(
  config: DoomLoopConfig,
  trace: DoomLoopTraceSink | undefined,
): (messages: AgentMessage[]) => Promise<AgentMessage[]> {
  if (!config.enabled) {
    return async (m) => m;
  }

  let lastDetection: { patternLength: number; repetitions: number } | null = null;
  let lastSuppressed: { patternLength: number; repetitions: number } | null = null;
  let lastInspectCount: number = 0;
  let lastBridgeDegradedCount: number = 0;

  return async (messages: AgentMessage[]): Promise<AgentMessage[]> => {
    let signatures: Signature[];
    let errorMap: Map<string, boolean>;
    let detection: { patternLength: number; repetitions: number } | null;
    let inspect: { count: number } | null;
    let bridge: { count: number } | null;
    try {
      signatures = extractSignatures(messages);
      errorMap = extractErrorMap(messages);
      const resultTextMap = extractResultTextMap(messages);
      const sigKeys = signatures.map((s) => `${s.toolName} ${s.canonicalArgs}`);
      detection = findRepeatingPattern(sigKeys, config.threshold);
      inspect = findInspectGetsourceLoop(signatures, config.threshold);
      bridge = findNotebookBridgeDegraded(signatures, resultTextMap, config.bridgeDegradedThreshold);
    } catch (err) {
      process.stderr.write(`[doom-loop] internal error: ${(err as Error).message}\n`);
      return messages;
    }

    // Notebook-bridge-degraded branch: highest precedence. When the JupyterLab
    // frontend bridge is dead, retrying it is pure waste and the most useful
    // nudge is "stop and answer from readable data" — not "try different args".
    if (bridge && bridge.count > lastBridgeDegradedCount) {
      lastBridgeDegradedCount = bridge.count;
      const reminder = NOTEBOOK_BRIDGE_DEGRADED_REMINDER(bridge.count);
      const synthetic = {
        role: "user",
        content: [{ type: "text", text: reminder }],
      } as unknown as AgentMessage;
      return [...messages, synthetic];
    }

    // Inspect-getsource branch: takes precedence over generic-pattern detection
    // when both fire, since its reminder is more actionable.
    if (inspect && inspect.count > lastInspectCount) {
      lastInspectCount = inspect.count;
      const reminder = INSPECT_GETSOURCE_REMINDER(inspect.count);
      const synthetic = {
        role: "user",
        content: [{ type: "text", text: reminder }],
      } as unknown as AgentMessage;
      return [...messages, synthetic];
    }

    if (!detection) return messages;

    // Slice the matched signatures from the suffix
    const matchedCount = detection.patternLength * detection.repetitions;
    const matched = signatures.slice(signatures.length - matchedCount);

    // Error-correlation guard
    let suppressed = false;
    if (config.errorCorrelationRequired) {
      if (!hasErrorMajority(matched, errorMap, config.errorMajorityFraction)) {
        suppressed = true;
      }
    }

    // Dedup suppressed events too — a polling loop shouldn't emit on every turn.
    if (suppressed) {
      if (
        lastSuppressed !== null &&
        lastSuppressed.patternLength === detection.patternLength &&
        lastSuppressed.repetitions >= detection.repetitions
      ) {
        return messages;
      }
      lastSuppressed = detection;
      trace?.recordDoomLoop({
        pattern_length: detection.patternLength,
        repetitions: detection.repetitions,
        suppressed_by_guard: true,
      });
      return messages;
    }

    // Dedup: skip if we already injected for this exact (patternLength, repetitions)
    const isDupe =
      lastDetection !== null &&
      lastDetection.patternLength === detection.patternLength &&
      lastDetection.repetitions >= detection.repetitions;

    if (isDupe) return messages;

    trace?.recordDoomLoop({
      pattern_length: detection.patternLength,
      repetitions: detection.repetitions,
      suppressed_by_guard: false,
    });

    lastDetection = detection;

    // Append synthetic user-role reminder
    const reminder = REMINDER_TEMPLATE(matchedCount);
    const synthetic = {
      role: "user",
      content: [{ type: "text", text: reminder }],
    } as unknown as AgentMessage;
    return [...messages, synthetic];
  };
}
