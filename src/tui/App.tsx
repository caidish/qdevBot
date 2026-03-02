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
import { BackgroundBar } from "./components/BackgroundBar.js";
import { ErrorBanner } from "./components/ErrorBanner.js";
import { StreamingBar } from "./components/StreamingBar.js";
import { tuiReducer, initialState } from "./reducer.js";
import { subscribeToSession } from "../events.js";
import { isQuitCommand, formatHelpText, formatMemoryText, formatContextText, buildContextSections, formatMCPText, formatModelText } from "./commands.js";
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
  const [thinkingExpanded, setThinkingExpanded] = useState(false);
  const [backgroundMode, setBackgroundMode] = useState(false);
  // Plan exit menu: shown after /plan exits, stores plan file path
  const [planExitMenu, setPlanExitMenu] = useState<string | null>(null);
  // Bar navigation: Down from InputBox enters bar-select mode
  // null = InputBox active, 0..N = index into available bars
  const [barNavIndex, setBarNavIndex] = useState<number | null>(null);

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

  const toggleThinking = useCallback(() => {
    setThinkingExpanded((prev) => !prev);
  }, []);

  // Global shortcuts — always active, even during streaming/tool execution
  useInput((_input, key) => {
    if (key.ctrl && _input === "t") {
      toggleToolDetail();
      return;
    }
    if (key.ctrl && _input === "e") {
      toggleThinking();
      return;
    }
    if (key.ctrl && _input === "w") {
      toggleWorkspace();
      return;
    }
    // Ctrl+B: move current tool execution to background
    if (key.ctrl && _input === "b") {
      if (phaseRef.current === "tool_executing" && botSession.bgSignal) {
        botSession.bgSignal.triggerCurrentBackground();
      }
      return;
    }
    // Ctrl+G: toggle background task panel
    if (key.ctrl && _input === "g") {
      setBackgroundMode((prev) => !prev);
      return;
    }
    // Ctrl+P toggles instrMCP panel
    if (key.ctrl && _input === "p") {
      setInstrMCPMode((prev) => !prev);
      setInstrMCPTab("tools");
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

    // Subscribe to plan mode events
    let unsubPlan: (() => void) | undefined;
    if (botSession.planManager) {
      unsubPlan = botSession.planManager.subscribe((event) => {
        if (event.type === "plan_mode_entered") {
          dispatch({ type: "PLAN_MODE_ENTERED" });
        } else if (event.type === "plan_mode_exited") {
          dispatch({ type: "PLAN_MODE_EXITED" });
        }
      });
    }

    // Subscribe to background task events
    let unsubBg: (() => void) | undefined;
    if (botSession.bgManager) {
      unsubBg = botSession.bgManager.subscribe((event) => {
        switch (event.type) {
          case "created":
            dispatch({ type: "BG_TASK_CREATED", taskId: event.task.id, toolName: event.task.toolName, startedAt: event.task.startedAt });
            break;
          case "completed": {
            dispatch({ type: "BG_TASK_COMPLETED", taskId: event.task.id });
            const task = event.task;
            const status = task.isError ? "failed" : "completed";
            // Show system message in chat so the user sees it
            dispatch({ type: "SYSTEM_MESSAGE", text: `Background task ${task.id} (${task.toolName}) ${status}.` });
            // Auto-notify agent when bg task completes while agent is idle
            if (phaseRef.current === "ready" && !exitRequested.current) {
              const notifyMsg =
                `[Background task ${task.id} (${task.toolName}) ${status}]\n` +
                `Use check_background({ task_id: "${task.id}" }) to retrieve the result.`;
              try {
                botSession.session.prompt(notifyMsg);
              } catch {
                // Session may be disposed; ignore
              }
            }
            break;
          }
          case "cancelled":
            dispatch({ type: "BG_TASK_CANCELLED", taskId: event.task.id });
            break;
        }
      });
    }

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
        if (toolName === "delegate" && args && typeof args === "object") {
          const a = args as Record<string, unknown>;
          dispatch({
            type: "SUBAGENT_START",
            role: (a.role as string) || "?",
            task: (a.task as string) || "",
            toolCallId,
          });
        }
      },
      onToolUpdate: (toolCallId, _toolName, partialResult) => {
        dispatch({ type: "TOOL_UPDATE", toolCallId, partialResult });
      },
      onToolEndWithId: (toolCallId, toolName, result, isError) => {
        dispatch({ type: "TOOL_END", toolCallId, result, isError });
        if (toolName === "delegate") {
          // Extract result details for SUBAGENT_END
          let role = "?", status = "?", findingsCount = 0, warningsCount = 0, tokenUsage = "";
          try {
            const text = typeof result === "string" ? result
              : (result as any)?.content?.[0]?.text;
            if (text) {
              const parsed = JSON.parse(text);
              role = parsed.role || "?";
              status = parsed.status || "?";
              findingsCount = Array.isArray(parsed.findings) ? parsed.findings.length : 0;
              warningsCount = Array.isArray(parsed.warnings) ? parsed.warnings.length : 0;
              tokenUsage = parsed.usage || "";
            }
          } catch { /* ignore parse errors */ }
          dispatch({
            type: "SUBAGENT_END",
            role,
            status,
            findingsCount,
            warningsCount,
            tokenUsage,
            toolCallId,
          });
        }
      },
      onUsageUpdate: (usage) => {
        dispatch({ type: "USAGE_UPDATE", ...usage });
      },
      onAgentStart: () => {
        dispatch({ type: "STREAM_START" });
      },
      onAgentEnd: () => {
        dispatch({ type: "AGENT_END" });

        // Update context usage after each agent turn
        const usage = botSession.getContextUsage();
        if (usage) {
          dispatch({ type: "CONTEXT_USAGE_UPDATE", tokens: usage.tokens, contextWindow: usage.contextWindow, percent: usage.percent });

          // Auto-compaction check
          const { compactionConfig } = botSession;
          if (
            compactionConfig.enabled &&
            usage.percent >= compactionConfig.autoThreshold &&
            !botSession.session.isCompacting &&
            botSession.session.pendingMessageCount === 0 &&
            !exitRequested.current
          ) {
            dispatch({ type: "COMPACTION_START" });
            dispatch({ type: "SYSTEM_MESSAGE", text: `Context at ${Math.round(usage.percent)}% — auto-compacting...` });
            botSession.compact()
              .then(() => {
                dispatch({ type: "COMPACTION_END" });
                dispatch({ type: "SYSTEM_MESSAGE", text: "Auto-compaction complete." });
                const newUsage = botSession.getContextUsage();
                if (newUsage) {
                  dispatch({ type: "CONTEXT_USAGE_UPDATE", tokens: newUsage.tokens, contextWindow: newUsage.contextWindow, percent: newUsage.percent });
                }
              })
              .catch((err: any) => {
                dispatch({ type: "COMPACTION_END" });
                dispatch({ type: "SYSTEM_MESSAGE", text: `Auto-compaction failed: ${err.message}` });
              });
          }
        }

        // Drain completed background tasks and notify the agent via followUp
        if (botSession.bgManager) {
          const completed = botSession.bgManager.drainNotifications();
          if (completed.length > 0 && !exitRequested.current) {
            const summary = completed
              .map((t) => `Background task ${t.id} (${t.toolName}) ${t.status}.`)
              .join("\n");
            const followUpMsg = `[Background tasks completed]\n${summary}\nUse check_background to retrieve results.`;
            // Guard: only followUp if session is not disposed
            try {
              botSession.session.followUp(followUpMsg);
            } catch {
              // Session may be disposed; ignore
            }
          }
        }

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
      unsubBg?.();
      unsubPlan?.();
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
            contextUsage: botSession.getContextUsage() ?? state.contextUsage,
          };
          const sections = buildContextSections(contextInfo);
          const contextText = formatContextText(contextInfo);
          dispatch({ type: "SYSTEM_MESSAGE", text: contextText, sections });
          return;
        }

        if (text === "/compact" || text.startsWith("/compact ")) {
          const userInstructions = text.slice(8).trim() || undefined;
          dispatch({ type: "COMPACTION_START" });
          dispatch({ type: "SYSTEM_MESSAGE", text: "Compacting conversation context..." });
          botSession.compact(userInstructions)
            .then(() => {
              dispatch({ type: "COMPACTION_END" });
              dispatch({ type: "SYSTEM_MESSAGE", text: "Compaction complete." });
              // Refresh context usage after compaction
              const usage = botSession.getContextUsage();
              if (usage) {
                dispatch({ type: "CONTEXT_USAGE_UPDATE", tokens: usage.tokens, contextWindow: usage.contextWindow, percent: usage.percent });
              }
            })
            .catch((err: any) => {
              dispatch({ type: "COMPACTION_END" });
              dispatch({ type: "SYSTEM_MESSAGE", text: `Compaction failed: ${err.message}` });
            });
          return;
        }

        if (text === "/model" || text.startsWith("/model ")) {
          const sub = text.slice(6).trim();

          // /model thinking <level>
          if (sub.startsWith("thinking ")) {
            const level = sub.slice(9).trim() as "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
            const validLevels = ["off", "minimal", "low", "medium", "high", "xhigh"];
            if (!validLevels.includes(level)) {
              dispatch({ type: "SYSTEM_MESSAGE", text: `Invalid thinking level: ${level}\nValid: ${validLevels.join(", ")}` });
              return;
            }
            botSession.session.setThinkingLevel(level);
            dispatch({ type: "SESSION_READY", modelName: state.modelName, thinkingLevel: level });
            dispatch({ type: "SYSTEM_MESSAGE", text: `Thinking level set to: ${level}` });
            return;
          }

          // /model <provider/modelId>
          if (sub) {
            const registry = botSession.session.modelRegistry;
            const slashIdx = sub.indexOf("/");
            let provider: string;
            let modelId: string;
            if (slashIdx === -1) {
              provider = "anthropic";
              modelId = sub;
            } else {
              provider = sub.slice(0, slashIdx);
              modelId = sub.slice(slashIdx + 1);
            }
            const model = registry.find(provider, modelId);
            if (!model) {
              dispatch({ type: "SYSTEM_MESSAGE", text: `Model not found: ${sub}\nUse /model to see available models.` });
              return;
            }
            try {
              await botSession.session.setModel(model);
              const newName = `${model.provider}/${model.id}`;
              dispatch({ type: "SESSION_READY", modelName: newName, thinkingLevel: botSession.session.thinkingLevel });
              dispatch({ type: "SYSTEM_MESSAGE", text: `Model switched to: ${newName}` });
            } catch (err: any) {
              dispatch({ type: "SYSTEM_MESSAGE", text: `Failed to switch model: ${err.message}` });
            }
            return;
          }

          // /model (no args) — show info
          const currentModel = botSession.session.model;
          if (!currentModel) {
            dispatch({ type: "SYSTEM_MESSAGE", text: "No model currently selected." });
            return;
          }
          const registry = botSession.session.modelRegistry;
          const available = registry.getAvailable().map((m) => ({
            id: m.id,
            name: m.name,
            provider: m.provider,
          }));
          const info = {
            currentModel: {
              id: currentModel.id,
              name: currentModel.name,
              provider: currentModel.provider,
              contextWindow: currentModel.contextWindow,
              reasoning: currentModel.reasoning,
              cost: currentModel.cost,
            },
            thinkingLevel: botSession.session.thinkingLevel,
            availableModels: available,
          };
          dispatch({ type: "SYSTEM_MESSAGE", text: formatModelText(info) });
          return;
        }

        if (text === "/plan" || text.startsWith("/plan ")) {
          const pm = botSession.planManager;
          const taskDesc = text.slice(5).trim();

          if (pm.inPlanMode && !taskDesc) {
            // /plan with no args while in plan mode → exit + show action menu
            const planPath = pm.currentPlan?.filePath || "";
            pm.exitPlanMode(true);
            setPlanExitMenu(planPath);
            dispatch({
              type: "SYSTEM_MESSAGE",
              text: `Plan complete. Full tool access restored.\nPlan file: ${planPath}\n\n` +
                `  1  Clear context & execute\n` +
                `  2  Execute\n` +
                `  3  Revise (re-enter plan mode)\n` +
                `  4  Do nothing\n\n` +
                `Press 1-4 to choose:`,
            });
          } else if (!pm.inPlanMode) {
            // Enter plan mode directly
            const plan = pm.enterPlanMode(taskDesc || "User-initiated plan mode");
            dispatch({
              type: "SYSTEM_MESSAGE",
              text: `Plan mode active. Sandbox enforced — only the plan file can be modified.\nPlan file: ${plan.filePath}`,
            });

            // If task description provided, prompt the agent to start planning immediately
            if (taskDesc) {
              dispatch({ type: "USER_PROMPT", text: taskDesc });
              try {
                await botSession.session.prompt(
                  `[Plan mode activated]\n\n` +
                  `Task: ${taskDesc}\n` +
                  `Plan file: ${plan.filePath}\n\n` +
                  `You are in plan mode. Explore the current state using read and instrmcp tools, ` +
                  `then write a detailed measurement plan to the plan file. ` +
                  `Only the plan file can be modified — bash, write, and edit are restricted to the plans directory.\n` +
                  `Include specific instrument names, parameter values, sweep ranges, and safety checks.\n\n` +
                  `When the plan is complete, call exit_plan_mode.`
                );
              } catch (err: any) {
                dispatch({ type: "SESSION_ERROR", error: err.message });
              }
            }
          } else {
            // Already in plan mode, user provided new task description
            dispatch({ type: "SYSTEM_MESSAGE", text: "Already in plan mode. Use /plan (no args) to exit." });
          }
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

  // Background task actions (k = kill, m = attach)
  const handleBgKill = useCallback((taskId: string) => {
    if (botSession.bgManager) {
      botSession.bgManager.cancel(taskId);
    }
  }, [botSession]);

  const handleBgAttach = useCallback((taskId: string) => {
    // Close the panel and send attach request to agent
    setBackgroundMode(false);
    const attachMsg =
      `[User requested to wait for background task ${taskId}]\n` +
      `Use check_background({ task_id: "${taskId}", wait: true }) to retrieve the result.`;
    dispatch({ type: "USER_PROMPT", text: `[attach ${taskId}]` });
    const phase = phaseRef.current;
    const isRunning = phase === "streaming" || phase === "tool_executing";
    try {
      if (isRunning) {
        botSession.session.steer(attachMsg);
      } else {
        botSession.session.prompt(attachMsg);
      }
    } catch {
      // Session may be disposed; ignore
    }
  }, [botSession]);

  // Build list of available bars for arrow-key navigation
  type BarId = "workspace" | "instrmcp" | "background";
  const availableBars: BarId[] = [];
  availableBars.push("workspace");
  if (botSession.instrMCPAdapter) availableBars.push("instrmcp");
  if (state.backgroundTasks.length > 0) availableBars.push("background");

  // Handle bar navigation input (when barNavIndex is set)
  useInput(
    (_input, key) => {
      if (barNavIndex == null) return;
      if (key.escape) {
        setBarNavIndex(null);
        return;
      }
      if (key.upArrow) {
        if (barNavIndex === 0) {
          setBarNavIndex(null); // return to InputBox
        } else {
          setBarNavIndex(barNavIndex - 1);
        }
        return;
      }
      if (key.downArrow) {
        if (barNavIndex < availableBars.length - 1) {
          setBarNavIndex(barNavIndex + 1);
        }
        return;
      }
      if (key.return) {
        const bar = availableBars[barNavIndex];
        setBarNavIndex(null);
        if (bar === "workspace") setWorkspaceMode(true);
        else if (bar === "instrmcp") { setInstrMCPMode(true); setInstrMCPTab("tools"); }
        else if (bar === "background") setBackgroundMode(true);
        return;
      }
    },
    { isActive: barNavIndex != null },
  );

  // Plan exit menu: handle 1/2/3/4/Escape to choose post-plan action
  useInput(
    (_input, key) => {
      if (!planExitMenu) return;
      const planPath = planExitMenu;

      if (_input === "1") {
        // Clear context & execute
        setPlanExitMenu(null);
        dispatch({ type: "COMPACTION_START" });
        dispatch({ type: "SYSTEM_MESSAGE", text: "Compacting context before execution..." });
        botSession.compact()
          .then(() => {
            dispatch({ type: "COMPACTION_END" });
            dispatch({ type: "SYSTEM_MESSAGE", text: "Context compacted. Executing plan..." });
            dispatch({ type: "USER_PROMPT", text: "Execute the plan" });
            return botSession.session.prompt(
              `Execute the measurement plan at: ${planPath}\n` +
              `Read the plan file and execute it step by step. Full tool access is restored.`
            );
          })
          .catch((err: any) => {
            dispatch({ type: "COMPACTION_END" });
            dispatch({ type: "SESSION_ERROR", error: err.message });
          });
      } else if (_input === "2") {
        // Execute immediately
        setPlanExitMenu(null);
        dispatch({ type: "USER_PROMPT", text: "Execute the plan" });
        botSession.session.prompt(
          `Execute the measurement plan at: ${planPath}\n` +
          `Read the plan file and execute it step by step. Full tool access is restored.`
        ).catch((err: any) => {
          dispatch({ type: "SESSION_ERROR", error: err.message });
        });
      } else if (_input === "3") {
        // Revise — re-enter plan mode with the same plan
        setPlanExitMenu(null);
        const plan = botSession.planManager.reenterPlanMode();
        if (plan) {
          dispatch({
            type: "SYSTEM_MESSAGE",
            text: `Re-entered plan mode for revision.\nPlan file: ${plan.filePath}`,
          });
        } else {
          dispatch({ type: "SYSTEM_MESSAGE", text: "No plan to revise." });
        }
      } else if (_input === "4" || key.escape) {
        // Do nothing
        setPlanExitMenu(null);
        dispatch({ type: "SYSTEM_MESSAGE", text: "Plan saved. You can execute it later." });
      }
    },
    { isActive: !!planExitMenu },
  );

  const anyPanelActive = instrMCPMode || workspaceMode || backgroundMode;

  const isInputDisabled =
    anyPanelActive ||
    barNavIndex != null ||
    state.phase === "initializing" ||
    state.isCompacting ||
    !!planExitMenu;

  // Called by InputBox when user presses Down past history end
  const handleNavigateDown = useCallback(() => {
    if (!anyPanelActive && availableBars.length > 0) {
      setBarNavIndex(0);
    }
  }, [anyPanelActive, availableBars.length]);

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
        thinkingExpanded={thinkingExpanded}
      />
      {state.error && <ErrorBanner error={state.error} />}
      <StreamingBar
        phase={state.phase}
        tokenUsage={state.tokenUsage}
        startedAt={state.currentAssistant?.startedAt}
        isThinking={isCurrentlyThinking(state.currentAssistant)}
        hasBackgroundTasks={state.backgroundTasks.length > 0}
      />
      {separator}
      <InputBox
        onSubmit={handleSubmit}
        disabled={isInputDisabled}
        workspaceMode={workspaceMode}
        exitHint={exitPending}
        onNavigateDown={handleNavigateDown}
      />
      {separator}
      <WorkspaceBar active={workspaceMode} onExit={() => setWorkspaceMode(false)} focused={barNavIndex != null && availableBars[barNavIndex] === "workspace"} />
      <InstrMCPBar
        active={instrMCPMode}
        adapter={botSession.instrMCPAdapter}
        onExit={() => setInstrMCPMode(false)}
        initialTab={instrMCPTab}
        focused={barNavIndex != null && availableBars[barNavIndex] === "instrmcp"}
      />
      <BackgroundBar
        active={backgroundMode}
        tasks={state.backgroundTasks}
        onExit={() => setBackgroundMode(false)}
        focused={barNavIndex != null && availableBars[barNavIndex] === "background"}
        onKill={handleBgKill}
        onAttach={handleBgAttach}
      />
      {separator}
      <StatusBar
        phase={state.phase}
        mcpStatus={botSession.instrMCPAdapter
          ? (botSession.instrMCPAdapter.isConnected() ? "connected" : "disconnected")
          : undefined}
        activeSubagents={state.activeSubagents}
        backgroundTaskCount={state.backgroundTasks.filter((t) => t.status === "running").length}
        contextUsage={state.contextUsage}
        isCompacting={state.isCompacting}
        inPlanMode={state.inPlanMode}
      />
    </>
  );
}
