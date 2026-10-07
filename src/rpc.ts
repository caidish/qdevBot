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
  surface?: "standalone" | "full";
  /** Input stream (default process.stdin) — injectable for in-process tests. */
  input?: NodeJS.ReadableStream;
  /** Output stream (default process.stdout) — injectable for in-process tests. */
  output?: NodeJS.WritableStream;
  /** Exit hook (default process.exit) — injectable so tests don't kill the runner. */
  exit?: (code: number) => void;
}): Promise<void> {
  let botSession: QdevBotSession | null = null;
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const exit = opts.exit ?? ((code: number) => process.exit(code));

  const rl = createInterface({
    input,
    terminal: false,
  });

  function send(msg: RPCResponse | RPCEvent): void {
    output.write(JSON.stringify(msg) + "\n");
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

  function requireSession(id: number | string): boolean {
    if (!botSession) {
      sendError(id, -32000, "Session not initialized. Call 'initialize' first.");
      return false;
    }
    return true;
  }

  /** Subscribe to session events for streaming; returns the unsubscribe fn. */
  function streamSession(): () => void {
    return subscribeToSession(botSession!.session, {
      onTextDelta: (text) => sendEvent("content_delta", { delta: { type: "text_delta", text } }),
      onToolStart: (name, input) => sendEvent("tool_use", { name, input }),
      onToolEnd: (name, output) => sendEvent("tool_result", { name, output }),
    });
  }

  /** Emit the current goal + queue state as events (after a mutation/run). */
  function emitGoalState(): void {
    sendEvent("goal.updated", { goal: botSession!.goalController.peekActive() });
    sendEvent("goal.queue.updated", { queue: botSession!.goalController.listQueue().queue });
  }

  /** Extract optional budget limits from RPC params. */
  function budgetFromParams(params?: Record<string, unknown>): {
    budgetLimits?: { turnBudget?: number; tokenBudget?: number; wallClockBudgetMs?: number };
  } {
    if (!params) return {};
    const limits: { turnBudget?: number; tokenBudget?: number; wallClockBudgetMs?: number } = {};
    if (typeof params.turnBudget === "number") limits.turnBudget = params.turnBudget;
    if (typeof params.tokenBudget === "number") limits.tokenBudget = params.tokenBudget;
    if (typeof params.wallClockBudgetMs === "number") limits.wallClockBudgetMs = params.wallClockBudgetMs;
    return Object.keys(limits).length > 0 ? { budgetLimits: limits } : {};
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
            surface: opts.surface ?? "full",
          });
          // Forward goal.recap.updated for the lifetime of the session.
          botSession.goalController.onRecapUpdated((e) =>
            sendEvent("goal.recap.updated", { recap: e.recap, goalId: e.goalId }),
          );
          sendResult(req.id, {
            status: "initialized",
            tools: botSession.session.getAllTools().map((tool) => tool.name),
          });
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
          const mode = (req.params?.mode as string) || "chat";

          sendEvent("prompt_start", { message, mode });
          const unsubscribe = streamSession();

          try {
            if (mode === "loop") {
              const result = await botSession.loopController.runLoop({
                firstMessage: message,
                maxIterations: req.params?.maxIterations as number | undefined,
                onIteration: (s) => sendEvent("loop.iteration", { iteration: s.iteration }),
              });
              sendResult(req.id, { status: "completed", ...result });
            } else if (mode === "goal") {
              botSession.goalController.startGoal({ objective: message, ...budgetFromParams(req.params) });
              sendEvent("goal.updated", { goal: botSession.goalController.peekActive() });
              const results = await botSession.goalController.drive();
              emitGoalState();
              sendResult(req.id, {
                status: "completed",
                results,
                active: botSession.goalController.peekActive(),
                lastCompleted: botSession.goalController.getLastCompleted(),
              });
            } else {
              await botSession.session.prompt(message);
              sendResult(req.id, { status: "completed" });
            }
          } catch (err: any) {
            sendError(req.id, -32000, `Prompt failed: ${err.message}`);
          } finally {
            unsubscribe();
          }
          break;
        }

        case "loop.run": {
          if (!requireSession(req.id)) return;
          const message = req.params?.message as string;
          if (!message) {
            sendError(req.id, -32602, "Missing 'message' parameter");
            return;
          }
          const unsubscribe = streamSession();
          try {
            const result = await botSession!.loopController.runLoop({
              firstMessage: message,
              maxIterations: req.params?.maxIterations as number | undefined,
              onIteration: (s) => sendEvent("loop.iteration", { iteration: s.iteration }),
            });
            sendResult(req.id, result);
          } catch (err: any) {
            sendError(req.id, -32000, `Loop failed: ${err.message}`);
          } finally {
            unsubscribe();
          }
          break;
        }

        case "goal.start": {
          if (!requireSession(req.id)) return;
          const objective = req.params?.objective as string;
          if (!objective) {
            sendError(req.id, -32602, "Missing 'objective' parameter");
            return;
          }
          try {
            const goal = botSession!.goalController.startGoal({
              objective,
              completionCriterion: req.params?.completionCriterion as string | undefined,
              ...budgetFromParams(req.params),
            });
            sendEvent("goal.updated", { goal });
            sendResult(req.id, { goal });
          } catch (err: any) {
            sendError(req.id, -32000, err.message);
          }
          break;
        }

        case "goal.run": {
          if (!requireSession(req.id)) return;
          const unsubscribe = streamSession();
          try {
            const results = await botSession!.goalController.drive();
            emitGoalState();
            sendResult(req.id, {
              results,
              active: botSession!.goalController.peekActive(),
              lastCompleted: botSession!.goalController.getLastCompleted(),
            });
          } catch (err: any) {
            sendError(req.id, -32000, `Goal run failed: ${err.message}`);
          } finally {
            unsubscribe();
          }
          break;
        }

        case "goal.status": {
          if (!requireSession(req.id)) return;
          sendResult(req.id, botSession!.goalController.listQueue());
          break;
        }

        case "goal.pause": {
          if (!requireSession(req.id)) return;
          const goal = botSession!.goalController.pauseGoal();
          sendEvent("goal.updated", { goal });
          sendResult(req.id, { goal });
          break;
        }

        case "goal.resume": {
          if (!requireSession(req.id)) return;
          const unsubscribe = streamSession();
          try {
            const result = await botSession!.goalController.resumeAndRun();
            emitGoalState();
            sendResult(req.id, {
              result,
              active: botSession!.goalController.peekActive(),
              lastCompleted: botSession!.goalController.getLastCompleted(),
            });
          } catch (err: any) {
            sendError(req.id, -32000, `Resume failed: ${err.message}`);
          } finally {
            unsubscribe();
          }
          break;
        }

        case "goal.cancel": {
          if (!requireSession(req.id)) return;
          const promoted = botSession!.goalController.cancelAndPromote();
          emitGoalState();
          sendResult(req.id, { promoted, active: botSession!.goalController.peekActive() });
          break;
        }

        case "goal.skip": {
          if (!requireSession(req.id)) return;
          const promoted = botSession!.goalController.skip();
          emitGoalState();
          sendResult(req.id, { promoted, active: botSession!.goalController.peekActive() });
          break;
        }

        case "goal.budget": {
          if (!requireSession(req.id)) return;
          const goal = botSession!.goalController.store.setBudget(budgetFromParams(req.params).budgetLimits ?? {});
          sendEvent("goal.updated", { goal });
          sendResult(req.id, { goal });
          break;
        }

        case "goal.queue.add": {
          if (!requireSession(req.id)) return;
          const objective = req.params?.objective as string;
          if (!objective) {
            sendError(req.id, -32602, "Missing 'objective' parameter");
            return;
          }
          const pending = botSession!.goalController.enqueue(objective);
          sendEvent("goal.queue.updated", { queue: botSession!.goalController.listQueue().queue });
          sendResult(req.id, { pending });
          break;
        }

        case "goal.queue.list": {
          if (!requireSession(req.id)) return;
          sendResult(req.id, botSession!.goalController.listQueue());
          break;
        }

        case "goal.queue.remove": {
          if (!requireSession(req.id)) return;
          botSession!.goalController.removeFromQueue(req.params?.id as string);
          sendEvent("goal.queue.updated", { queue: botSession!.goalController.listQueue().queue });
          sendResult(req.id, { queue: botSession!.goalController.listQueue().queue });
          break;
        }

        case "goal.queue.reorder": {
          if (!requireSession(req.id)) return;
          botSession!.goalController.reorderQueue(
            req.params?.id as string,
            (req.params?.direction as "up" | "down") || "up",
          );
          sendEvent("goal.queue.updated", { queue: botSession!.goalController.listQueue().queue });
          sendResult(req.id, { queue: botSession!.goalController.listQueue().queue });
          break;
        }

        case "goal.queue.clear": {
          if (!requireSession(req.id)) return;
          botSession!.goalController.clearQueue();
          sendEvent("goal.queue.updated", { queue: [] });
          sendResult(req.id, { queue: [] });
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
          exit(0);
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
    exit(0);
  });

  // Signal that RPC server is ready
  sendEvent("ready", { version: "0.1.0" });
}
