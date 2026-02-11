/**
 * RPC mode for qdevBot.
 * Provides JSON-RPC over stdin/stdout for Python integration (qdevbench).
 */

import { createQdevBotSession, type QdevBotSession } from "./agent.js";
import { subscribeToSession } from "./events.js";
import { createInterface } from "readline";

interface RPCRequest {
  jsonrpc: "2.0";
  id: number | string;
  method: string;
  params?: Record<string, unknown>;
}

interface RPCResponse {
  jsonrpc: "2.0";
  id: number | string;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

interface RPCEvent {
  jsonrpc: "2.0";
  method: string;
  params: Record<string, unknown>;
}

/**
 * Start the RPC server, reading JSON-RPC from stdin and writing to stdout.
 */
export async function startRPCServer(opts: {
  cwd?: string;
  model?: string;
  thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
}): Promise<void> {
  let botSession: QdevBotSession | null = null;

  const rl = createInterface({
    input: process.stdin,
    terminal: false,
  });

  function send(msg: RPCResponse | RPCEvent): void {
    process.stdout.write(JSON.stringify(msg) + "\n");
  }

  function sendResult(id: number | string, result: unknown): void {
    send({ jsonrpc: "2.0", id, result });
  }

  function sendError(
    id: number | string,
    code: number,
    message: string,
    data?: unknown
  ): void {
    send({ jsonrpc: "2.0", id, error: { code, message, data } });
  }

  function sendEvent(method: string, params: Record<string, unknown>): void {
    send({ jsonrpc: "2.0", method, params });
  }

  // Handle incoming JSON-RPC requests
  rl.on("line", async (line: string) => {
    let req: RPCRequest;
    try {
      req = JSON.parse(line.trim()) as RPCRequest;
    } catch {
      sendError(0, -32700, "Parse error");
      return;
    }

    if (req.jsonrpc !== "2.0" || !req.method) {
      sendError(req.id || 0, -32600, "Invalid Request");
      return;
    }

    try {
      switch (req.method) {
        case "initialize": {
          botSession = await createQdevBotSession({
            cwd: (req.params?.cwd as string) || opts.cwd,
            model: (req.params?.model as string) || opts.model,
            thinkingLevel:
              (req.params?.thinkingLevel as any) || opts.thinkingLevel,
            ephemeral: true,
          });
          sendResult(req.id, { status: "initialized" });
          break;
        }

        case "prompt": {
          if (!botSession) {
            sendError(req.id, -32000, "Session not initialized. Call 'initialize' first.");
            return;
          }
          const message = req.params?.message as string;
          if (!message) {
            sendError(req.id, -32602, "Missing 'message' parameter");
            return;
          }

          sendEvent("prompt_start", { message });

          // Subscribe to session events for streaming
          const unsubscribe = subscribeToSession(botSession.session, {
            onTextDelta: (text) => {
              sendEvent("content_delta", { delta: { type: "text_delta", text } });
            },
            onToolStart: (name, input) => {
              sendEvent("tool_use", { name, input });
            },
            onToolEnd: (name, output) => {
              sendEvent("tool_result", { name, output });
            },
          });

          try {
            await botSession.session.prompt(message);
            sendResult(req.id, { status: "completed" });
          } catch (err: any) {
            sendError(req.id, -32000, `Prompt failed: ${err.message}`);
          } finally {
            unsubscribe();
          }
          break;
        }

        case "abort": {
          if (botSession) {
            await botSession.session.abort();
            sendResult(req.id, { status: "aborted" });
          } else {
            sendError(req.id, -32000, "No active session");
          }
          break;
        }

        case "shutdown": {
          if (botSession) {
            await botSession.dispose();
            botSession = null;
          }
          sendResult(req.id, { status: "shutdown" });
          process.exit(0);
          break;
        }

        default:
          sendError(req.id, -32601, `Method not found: ${req.method}`);
      }
    } catch (err: any) {
      sendError(req.id, -32603, `Internal error: ${err.message}`);
    }
  });

  rl.on("close", async () => {
    if (botSession) {
      await botSession.dispose();
    }
    process.exit(0);
  });

  // Signal that RPC server is ready
  sendEvent("ready", { version: "0.1.0" });
}
