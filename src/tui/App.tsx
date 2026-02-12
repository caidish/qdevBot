/**
 * Root TUI component for qdevBot.
 * Bridges QdevBotSession events to React state via useReducer.
 */

import React, { useReducer, useEffect, useCallback, useState, useRef } from "react";
import { useApp, useInput, useStdout, Box, Text } from "ink";
import { StatusBar } from "./components/StatusBar.js";
import { MessageList } from "./components/MessageList.js";
import { InputBox } from "./components/InputBox.js";
import { WorkspaceBar } from "./components/WorkspaceBar.js";
import { InstrMCPBar } from "./components/InstrMCPBar.js";
import { ErrorBanner } from "./components/ErrorBanner.js";
import { StreamingBar } from "./components/StreamingBar.js";
import { tuiReducer, initialState } from "./reducer.js";
import { subscribeToSession } from "../events.js";
import { isQuitCommand, formatHelpText, formatMemoryText, formatContextText, buildContextSections, formatMCPText } from "./commands.js";
import type { QdevBotSession } from "../agent.js";

function isCurrentlyThinking(msg: import("./types.js").AssistantMessageData | null): boolean {
  if (!msg || !msg.isStreaming || msg.segments.length === 0) return false;
  return msg.segments[msg.segments.length - 1].type === "thinking";
}

interface AppProps {
  botSession: QdevBotSession;
}

export function App({ botSession }: AppProps) {
  const { exit } = useApp();
  const [state, dispatch] = useReducer(tuiReducer, initialState);
  const [workspaceMode, setWorkspaceMode] = useState(false);
  const [instrMCPMode, setInstrMCPMode] = useState(false);
  const [instrMCPTab, setInstrMCPTab] = useState<"tools" | "params">("tools");
  const [toolDetailExpanded, setToolDetailExpanded] = useState(false);

  // Keep phase accessible in stale closures (useInput, handleSubmit)
  const phaseRef = useRef(state.phase);
  phaseRef.current = state.phase;

  // Graceful exit flow state
  const exitRequested = useRef(false);
  const exitStreamText = useRef("");
  const exitApproved = useRef(false);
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
    // Ctrl+I / Tab toggles instrMCP — but only when InputBox is NOT active,
    // otherwise Tab is for slash command completion in InputBox.
    if ((key.ctrl && _input === "i") || (key.tab && !key.shift)) {
      const inputBoxActive = !instrMCPMode && !workspaceMode && phaseRef.current !== "initializing";
      if (!inputBoxActive) {
        setInstrMCPMode((prev) => !prev);
        setInstrMCPTab("tools");
      }
      return;
    }
    if (key.escape) {
      // Escape during exit-pending = force exit
      if (exitRequested.current) {
        botSession.dispose().then(() => exit());
        return;
      }
      // Escape while agent is running = abort and return to ready
      const phase = phaseRef.current;
      if (phase === "streaming" || phase === "tool_executing") {
        botSession.session.abort().then(() => {
          dispatch({ type: "AGENT_END" });
        });
        return;
      }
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
        // Accumulate exit stream text and mark approved (exit deferred to onAgentEnd)
        if (exitRequested.current) {
          exitStreamText.current += delta;
          if (exitStreamText.current.includes("**YES EXIT**")) {
            exitApproved.current = true;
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
      onUsageUpdate: ({ input, output }) => {
        dispatch({ type: "USAGE_UPDATE", input, output });
      },
      onAgentStart: () => {
        dispatch({ type: "STREAM_START" });
      },
      onAgentEnd: () => {
        dispatch({ type: "AGENT_END" });
        if (exitRequested.current) {
          if (exitApproved.current) {
            // Agent approved exit — response is now rendered, exit the app
            botSession.dispose().then(() => exit());
          } else {
            // Agent didn't say YES EXIT — abort exit flow
            exitRequested.current = false;
            exitStreamText.current = "";
            exitApproved.current = false;
            setExitPending(false);
          }
        }
      },
    });

    return () => {
      unsubscribe();
    };
  }, [botSession]);

  // Handle user prompt submission
  const handleSubmit = useCallback(
    async (text: string) => {
      const phase = phaseRef.current;
      const isRunning = phase === "streaming" || phase === "tool_executing";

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

      // Graceful exit when idle
      if (!isRunning && isQuitCommand(text)) {
        exitRequested.current = true;
        exitStreamText.current = "";
        exitApproved.current = false;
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
          exitApproved.current = false;
          setExitPending(false);
        }
        return;
      }

      // Local commands (only when idle)
      if (!isRunning) {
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
          const contextInfo = {
            modelName: config.agent.defaultModel || "unknown",
            thinkingLevel: config.agent.thinkingLevel || "off",
            mcpToolNames: botSession.instrMCPAdapter?.getToolNames() ?? [],
            activeToolNames: botSession.session.getActiveToolNames?.() ?? [],
          };
          const sections = buildContextSections(contextInfo);
          const contextText = formatContextText(contextInfo);
          dispatch({ type: "SYSTEM_MESSAGE", text: contextText, sections });
          return;
        }

        if (text === "/instrmcp-config" || text === "/params") {
          setInstrMCPTab("params");
          setInstrMCPMode(true);
          return;
        }

        if (text.startsWith("/mcp")) {
          const sub = text.slice(4).trim();
          const result = await formatMCPText(botSession.instrMCPAdapter, sub || undefined);
          dispatch({ type: "SYSTEM_MESSAGE", text: result });
          return;
        }
      }

      // Agent is running: queue the message via steer()
      if (isRunning) {
        dispatch({ type: "USER_PROMPT", text });
        botSession.session.steer(text);
        return;
      }

      // Agent is idle: normal prompt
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
    instrMCPMode ||
    workspaceMode ||
    state.phase === "initializing";

  const { stdout } = useStdout();
  const termWidth = stdout?.columns ?? 80;
  const separator = (
    <Box>
      <Text color="gray">{"─".repeat(termWidth)}</Text>
    </Box>
  );

  return (
    <>
      <MessageList
        messages={state.messages}
        currentStreaming={state.currentAssistant}
        toolDetailExpanded={toolDetailExpanded}
      />
      {state.error && <ErrorBanner error={state.error} />}
      <StreamingBar
        phase={state.phase}
        tokenUsage={state.tokenUsage}
        startedAt={state.currentAssistant?.startedAt}
        isThinking={isCurrentlyThinking(state.currentAssistant)}
      />
      {separator}
      <InputBox
        onSubmit={handleSubmit}
        disabled={isInputDisabled}
        workspaceMode={workspaceMode}
        exitHint={exitPending}
      />
      {separator}
      <WorkspaceBar active={workspaceMode} onExit={() => setWorkspaceMode(false)} />
      <InstrMCPBar
        active={instrMCPMode}
        adapter={botSession.instrMCPAdapter}
        onExit={() => setInstrMCPMode(false)}
        initialTab={instrMCPTab}
      />
      {separator}
      <StatusBar
        modelName={state.modelName}
        thinkingLevel={state.thinkingLevel}
        phase={state.phase}
        mcpStatus={botSession.instrMCPAdapter
          ? (botSession.instrMCPAdapter.isConnected() ? "connected" : "disconnected")
          : undefined}
      />
    </>
  );
}
