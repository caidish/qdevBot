/**
 * Root TUI component for qdevBot.
 * Bridges QdevBotSession events to React state via useReducer.
 */

import React, { useReducer, useEffect, useCallback, useState, useRef } from "react";
import { useApp, useInput } from "ink";
import { StatusBar } from "./components/StatusBar.js";
import { MessageList } from "./components/MessageList.js";
import { InputBox } from "./components/InputBox.js";
import { WorkspaceBar } from "./components/WorkspaceBar.js";
import { ErrorBanner } from "./components/ErrorBanner.js";
import { tuiReducer, initialState } from "./reducer.js";
import { subscribeToSession } from "../events.js";
import { isQuitCommand, formatHelpText, formatMemoryText, formatContextText } from "./commands.js";
import type { QdevBotSession } from "../agent.js";

interface AppProps {
  botSession: QdevBotSession;
}

export function App({ botSession }: AppProps) {
  const { exit } = useApp();
  const [state, dispatch] = useReducer(tuiReducer, initialState);
  const [workspaceMode, setWorkspaceMode] = useState(false);
  const [toolDetailExpanded, setToolDetailExpanded] = useState(false);

  // Graceful exit flow state
  const exitRequested = useRef(false);
  const exitStreamText = useRef("");
  const [exitPending, setExitPending] = useState(false);

  const toggleWorkspace = useCallback(() => {
    setWorkspaceMode((prev) => !prev);
  }, []);

  const toggleToolDetail = useCallback(() => {
    setToolDetailExpanded((prev) => !prev);
  }, []);

  // Global shortcuts — always active, even during streaming/tool execution
  useInput((_input, key) => {
    if (key.ctrl && _input === "t") {
      toggleToolDetail();
      return;
    }
    if (key.ctrl && _input === "w") {
      toggleWorkspace();
      return;
    }
    // Escape during exit-pending = force exit
    if (key.escape && exitRequested.current) {
      botSession.dispose().then(() => exit());
      return;
    }
  });

  // Subscribe to session events
  useEffect(() => {
    const session = botSession.session;
    const config = botSession.config;

    // Signal ready with config info
    const modelName = config.agent.defaultModel || "unknown";
    const thinkingLevel = config.agent.thinkingLevel || "off";
    dispatch({ type: "SESSION_READY", modelName, thinkingLevel });

    const unsubscribe = subscribeToSession(session, {
      onTextDelta: (delta) => {
        dispatch({ type: "TEXT_DELTA", delta });
        // Accumulate exit stream text and check for YES EXIT
        if (exitRequested.current) {
          exitStreamText.current += delta;
          if (exitStreamText.current.includes("**YES EXIT**")) {
            botSession.dispose().then(() => exit());
          }
        }
      },
      onThinkingDelta: (delta) => {
        dispatch({ type: "THINKING_DELTA", delta });
      },
      onToolStartWithId: (toolCallId, toolName, args) => {
        dispatch({ type: "TOOL_START", toolCallId, toolName, args });
      },
      onToolUpdate: (toolCallId, _toolName, partialResult) => {
        dispatch({ type: "TOOL_UPDATE", toolCallId, partialResult });
      },
      onToolEndWithId: (toolCallId, _toolName, result, isError) => {
        dispatch({ type: "TOOL_END", toolCallId, result, isError });
      },
      onAgentStart: () => {
        dispatch({ type: "STREAM_START" });
      },
      onAgentEnd: () => {
        // If exit was requested but agent didn't say YES EXIT, abort exit
        if (exitRequested.current) {
          exitRequested.current = false;
          exitStreamText.current = "";
          setExitPending(false);
        }
        dispatch({ type: "AGENT_END" });
      },
    });

    return () => {
      unsubscribe();
    };
  }, [botSession]);

  // Handle user prompt submission
  const handleSubmit = useCallback(
    async (text: string) => {
      // Second /exit while exit is pending = force exit
      if (exitRequested.current && isQuitCommand(text)) {
        await botSession.dispose();
        exit();
        return;
      }

      // Ignore non-exit input while exit is pending
      if (exitRequested.current) {
        return;
      }

      // First /exit = graceful exit (ask the agent)
      if (isQuitCommand(text)) {
        exitRequested.current = true;
        exitStreamText.current = "";
        setExitPending(true);

        const exitPrompt =
          "The user wants to exit. Is there anything critical that needs to be finished before exiting? " +
          "If it is safe to exit now, respond with **YES EXIT**. " +
          "If something needs to be finished first, explain what and do NOT include **YES EXIT**.";

        dispatch({ type: "USER_PROMPT", text: "/exit" });

        try {
          await botSession.session.prompt(exitPrompt);
        } catch {
          // On error, reset exit state so user can try again
          exitRequested.current = false;
          exitStreamText.current = "";
          setExitPending(false);
        }
        return;
      }

      if (text === "/clear") {
        dispatch({ type: "CLEAR_MESSAGES" });
        return;
      }

      if (text === "/help") {
        dispatch({ type: "SYSTEM_MESSAGE", text: formatHelpText() });
        return;
      }

      if (text === "/memory") {
        dispatch({ type: "SYSTEM_MESSAGE", text: formatMemoryText() });
        return;
      }

      if (text === "/context") {
        const config = botSession.config;
        const contextText = formatContextText({
          modelName: config.agent.defaultModel || "unknown",
          thinkingLevel: config.agent.thinkingLevel || "off",
          mcpToolNames: botSession.mcpManager?.getToolNames() ?? [],
          activeToolNames: botSession.session.getActiveToolNames?.() ?? [],
        });
        dispatch({ type: "SYSTEM_MESSAGE", text: contextText });
        return;
      }

      dispatch({ type: "USER_PROMPT", text });

      try {
        await botSession.session.prompt(text);
      } catch (err: any) {
        dispatch({ type: "SESSION_ERROR", error: err.message });
      }
    },
    [botSession, exit]
  );

  const isInputDisabled =
    (state.phase === "streaming" ||
    state.phase === "tool_executing" ||
    state.phase === "initializing") &&
    !exitPending;

  return (
    <>
      <MessageList
        messages={state.messages}
        currentStreaming={state.currentAssistant}
        toolDetailExpanded={toolDetailExpanded}
      />
      {state.error && <ErrorBanner error={state.error} />}
      <InputBox
        onSubmit={handleSubmit}
        disabled={isInputDisabled}
        workspaceMode={workspaceMode}
        exitHint={exitPending}
      />
      <WorkspaceBar active={workspaceMode} onExit={() => setWorkspaceMode(false)} />
      <StatusBar
        modelName={state.modelName}
        thinkingLevel={state.thinkingLevel}
        phase={state.phase}
      />
    </>
  );
}
