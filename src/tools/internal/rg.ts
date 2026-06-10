/**
 * Wrapper around @vscode/ripgrep's bundled rg binary.
 * Spawns rg with --json, streams stdout, parses begin/match/context/end events.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { rgPath } from "@vscode/ripgrep";

export type RgMode = "content" | "files_with_matches" | "count";

export interface RgOptions {
  pattern: string;
  path: string;
  mode: RgMode;
  glob?: string;
  type?: string;
  caseInsensitive?: boolean;
  multiline?: boolean;
  /** Lines of context before AND after each match (content mode only). */
  context?: number;
  /** Hard cap on number of result records returned. */
  maxResults?: number;
  timeoutMs?: number;
}

export interface RgMatch {
  path: string;
  /** Present in content mode. */
  lineNumber?: number;
  /** Present in content mode. */
  line?: string;
  /** Present in content mode when context > 0. */
  beforeContext?: string[];
  /** Present in content mode when context > 0. */
  afterContext?: string[];
  /** Present in count mode. */
  count?: number;
}

export interface RgResult {
  ok: boolean;
  matches: RgMatch[];
  /** Set when ok=false. */
  error?: string;
  /** True when results were cut by maxResults. */
  truncated?: boolean;
}

interface RgEvent {
  type: "begin" | "end" | "match" | "context" | "summary";
  data: any;
}

/** Decode rg's data field — rg uses { text } for utf-8 or { bytes } for binary fallback. */
function decodeText(field: any): string {
  if (!field) return "";
  if (typeof field.text === "string") return field.text;
  if (typeof field.bytes === "string") return Buffer.from(field.bytes, "base64").toString("utf-8");
  return "";
}

export function runRipgrep(opts: RgOptions): Promise<RgResult> {
  return new Promise((resolve) => {
    let resolved = false;
    const safeResolve = (r: RgResult) => {
      if (resolved) return;
      resolved = true;
      if (timer) clearTimeout(timer);
      resolve(r);
    };
    const args = ["--json", "--no-heading"];
    if (opts.caseInsensitive) args.push("-i");
    if (opts.multiline) args.push("--multiline", "--multiline-dotall");
    if (opts.glob) args.push("--glob", opts.glob);
    if (opts.type) args.push("--type", opts.type);

    // Don't pass --files-with-matches or --count: those flags disable JSON output.
    // Instead, derive those results from the JSON event stream (match/end events).
    if (opts.mode === "content" && opts.context && opts.context > 0) {
      args.push("--context", String(opts.context));
    }

    args.push(opts.pattern, opts.path);

    const proc = spawn(rgPath, args);
    let buf = "";
    const matches: RgMatch[] = [];
    const seenPaths = new Set<string>();
    /** Active content-mode match collecting after-context. */
    let pending: RgMatch | null = null;
    /**
     * Buffered context lines for the NEXT match (rg emits before-context lines
     * BEFORE the match event, so we can't attach them on arrival).
     */
    let preBuffer: string[] = [];
    let truncated = false;
    const cap = opts.maxResults ?? 10_000;

    const pushMatch = (m: RgMatch) => {
      if (matches.length < cap) matches.push(m);
      else truncated = true;
    };

    const flushPending = () => {
      if (pending) {
        pushMatch(pending);
        pending = null;
      }
    };

    const handleEvent = (event: RgEvent) => {
      if (event.type === "begin") {
        // New file: clear any cross-file context buffer.
        preBuffer = [];
        return;
      }
      if (event.type === "end") {
        if (opts.mode === "count") {
          const path = decodeText(event.data.path);
          const count = event.data.stats?.matches ?? 0;
          if (count > 0) pushMatch({ path, count });
          return;
        }
        flushPending();
        preBuffer = [];
        return;
      }
      if (event.type === "match") {
        // count mode: skip match events; we collect counts from "end" stats.
        if (opts.mode === "count") return;
        flushPending();
        const path = decodeText(event.data.path);
        if (opts.mode === "files_with_matches") {
          // Deduplicate: push each file path once.
          if (!seenPaths.has(path)) {
            seenPaths.add(path);
            pushMatch({ path });
          }
          return;
        }
        const line = decodeText(event.data.lines).replace(/\n$/, "");
        const lineNumber = event.data.line_number;
        pending = {
          path, line, lineNumber,
          beforeContext: opts.context ? preBuffer : undefined,
          afterContext: opts.context ? [] : undefined,
        };
        preBuffer = [];
        return;
      }
      if (event.type === "context") {
        const ctxLine = decodeText(event.data.lines).replace(/\n$/, "");
        const ctxNo = event.data.line_number ?? 0;
        if (pending && pending.lineNumber !== undefined && ctxNo > pending.lineNumber) {
          // After-context for the active match.
          pending.afterContext?.push(ctxLine);
        } else {
          // Before-context for an upcoming match.
          preBuffer.push(ctxLine);
        }
        return;
      }
      // "summary" events ignored — counts come from per-file "end" events.
    };

    proc.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf-8");
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const ev = JSON.parse(line) as RgEvent;
          handleEvent(ev);
        } catch {
          // ignore non-JSON lines
        }
      }
    });

    let err = "";
    proc.stderr.on("data", (d) => (err += d.toString()));

    const timer = opts.timeoutMs
      ? setTimeout(() => {
          killProcess(proc);
          flushPending();
          safeResolve({ ok: false, matches, error: `timeout after ${opts.timeoutMs}ms`, truncated });
        }, opts.timeoutMs)
      : null;

    proc.on("close", (code) => {
      flushPending();
      // rg exits 1 when no matches found — still ok.
      if (code === 0 || code === 1) {
        safeResolve({ ok: true, matches, truncated });
        return;
      }
      safeResolve({ ok: false, matches, error: err || `rg exited ${code}`, truncated });
    });

    proc.on("error", (e) => {
      killProcess(proc);
      safeResolve({ ok: false, matches, error: `spawn failed: ${e.message}` });
    });
  });
}

function killProcess(proc: ChildProcess): void {
  if (process.platform !== "win32") {
    proc.kill("SIGTERM");
    return;
  }
  if (!proc.pid) return;
  try {
    spawn("taskkill", ["/F", "/T", "/PID", String(proc.pid)], {
      stdio: "ignore",
      detached: true,
      windowsHide: true,
    });
  } catch {
    proc.kill();
  }
}
