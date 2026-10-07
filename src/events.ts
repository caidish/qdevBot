/**
 * Event subscription for qdevBot agent sessions.
 * Provides a unified handler for streaming, tool use, heartbeats, and turn lifecycle.
 */

import type { AgentSession, AgentSessionEventListener } from "@earendil-works/pi-coding-agent";

export interface QdevBotEventCallbacks {
  /** Called when a text delta is received during streaming. */
  onTextDelta?: (text: string) => void;
  /** Called when a thinking delta is received during streaming. */
  onThinkingDelta?: (delta: string) => void;
  /** Called when a tool execution starts. */
  onToolStart?: (toolName: string, args: unknown) => void;
  /** Called when a tool execution starts (with toolCallId). */
  onToolStartWithId?: (toolCallId: string, toolName: string, args: unknown) => void;
  /** Called when a tool execution completes. */
  onToolEnd?: (toolName: string, result: unknown, isError: boolean) => void;
  /** Called when a tool execution completes (with toolCallId). */
  onToolEndWithId?: (toolCallId: string, toolName: string, result: unknown, isError: boolean) => void;
  /** Called when a tool execution has a partial update. */
  onToolUpdate?: (toolCallId: string, toolName: string, partialResult: unknown) => void;
  /** Called when a turn starts. */
  onTurnStart?: () => void;
  /** Called when a turn ends, with the authoritative final Agent message. */
  onTurnEnd?: (message: unknown) => void;
  /** Called when a message is complete. */
  onMessageEnd?: (message: unknown) => void;
  /** Called on agent start. */
  onAgentStart?: () => void;
  /** Called when the complete Agent run ends, with every message produced by that run. */
  onAgentEnd?: (messages: unknown[]) => void;
  /** Called when live token usage is updated during streaming. */
  onUsageUpdate?: (usage: { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number }) => void;
  /** Called periodically during tool execution (heartbeat). */
  onHeartbeat?: () => void;
}

export interface SubscribeOptions {
  /** Heartbeat interval in ms during tool execution (0 to disable). Default: 30000. */
  heartbeatIntervalMs?: number;
}

/**
 * Subscribe to an AgentSession with structured callbacks.
 * Returns an unsubscribe function.
 */
export function subscribeToSession(
  session: AgentSession,
  callbacks: QdevBotEventCallbacks,
  options: SubscribeOptions = {}
): () => void {
  const heartbeatMs = options.heartbeatIntervalMs ?? 30000;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let activeToolCalls = 0;
  let streamedThinking = "";

  function startHeartbeat(): void {
    if (heartbeatMs > 0 && !heartbeatTimer && callbacks.onHeartbeat) {
      heartbeatTimer = setInterval(() => {
        callbacks.onHeartbeat?.();
      }, heartbeatMs);
    }
  }

  function stopHeartbeat(): void {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  const listener: AgentSessionEventListener = (event) => {
    switch (event.type) {
      case "agent_start":
        callbacks.onAgentStart?.();
        break;

      case "agent_end":
        stopHeartbeat();
        callbacks.onAgentEnd?.(event.messages);
        break;

      case "turn_start":
        callbacks.onTurnStart?.();
        break;

      case "turn_end":
        callbacks.onTurnEnd?.(event.message);
        break;

      case "message_update": {
        const ame = event.assistantMessageEvent;
        if (ame.type === "text_delta") {
          callbacks.onTextDelta?.(ame.delta);
        } else if (ame.type === "thinking_delta") {
          streamedThinking += ame.delta;
          callbacks.onThinkingDelta?.(ame.delta);
        }
        // Forward live usage from partial AssistantMessage
        if ("partial" in ame && (ame as any).partial?.usage) {
          const u = (ame as any).partial.usage;
          callbacks.onUsageUpdate?.({
            input: u.input ?? 0,
            output: u.output ?? 0,
            cacheRead: u.cacheRead ?? 0,
            cacheWrite: u.cacheWrite ?? 0,
            totalTokens: u.totalTokens ?? 0,
          });
        }
        break;
      }

      case "message_end": {
        const message = event.message as { role?: unknown; content?: unknown };
        if (message?.role === "assistant" && Array.isArray(message.content)) {
          const completedThinking = message.content
            .filter((part): part is { type: "thinking"; thinking: string } => (
              Boolean(part) && typeof part === "object" &&
              (part as { type?: unknown }).type === "thinking" &&
              typeof (part as { thinking?: unknown }).thinking === "string"
            ))
            .map((part) => part.thinking)
            .join("");
          if (completedThinking.startsWith(streamedThinking) && completedThinking.length > streamedThinking.length) {
            callbacks.onThinkingDelta?.(completedThinking.slice(streamedThinking.length));
          }
          streamedThinking = "";
        }
        callbacks.onMessageEnd?.(event.message);
        break;
      }

      case "tool_execution_start":
        activeToolCalls++;
        startHeartbeat();
        callbacks.onToolStart?.(event.toolName, event.args);
        callbacks.onToolStartWithId?.(event.toolCallId, event.toolName, event.args);
        break;

      case "tool_execution_update":
        callbacks.onToolUpdate?.(event.toolCallId, event.toolName, event.partialResult);
        break;

      case "tool_execution_end":
        activeToolCalls--;
        if (activeToolCalls <= 0) {
          activeToolCalls = 0;
          stopHeartbeat();
        }
        callbacks.onToolEnd?.(event.toolName, event.result, event.isError);
        callbacks.onToolEndWithId?.(event.toolCallId, event.toolName, event.result, event.isError);
        break;
    }
  };

  const unsubscribe = session.subscribe(listener);

  return () => {
    stopHeartbeat();
    unsubscribe();
  };
}
