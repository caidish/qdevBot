import type { QdevBotSession } from "../agent.js";
import {
  buildContextSections,
  formatContextText,
  formatHelpText,
  formatIndexText,
  formatMCPText,
  formatMemoryText,
  formatModelText,
  formatSearchText,
  isQuitCommand,
  isSlashCommandWithArgs,
} from "../tui/commands.js";
import {
  buildBudgetParsePrompt,
  formatGoalStatus,
  parseGoalCommand,
  parseLoopCommand,
  type GoalCommand,
} from "../tui/mode-commands.js";

export interface DesktopHarnessCommandCallbacks {
  emitText(text: string): void;
  emitState(): void;
  clearView(): void;
  requestExit(): void;
  requestSettings(section: "instrmcp"): void;
  setLoopState(state: { active: boolean; iteration: number; maxIterations?: number }): void;
}

export interface DesktopHarnessStopReconciliation {
  sessionAbortRequested: true;
  sessionAbortError: string | null;
  agentTurnRemaining: boolean;
  modeAbortRequested: boolean;
  modeRemaining: boolean;
  background: { requestedIds: string[]; remainingIds: string[] };
  subagents: { requestedIds: string[]; remainingIds: string[] };
}

/**
 * Executes the same local slash-command semantics as the TUI while leaving
 * ordinary prompts and mid-turn steering inside the existing AgentSession.
 */
export class DesktopHarnessCommandExecutor {
  private agentTurnRunning = false;
  private modeRunning = false;
  private modeAbort: AbortController | null = null;
  private exitPending = false;
  private exitText = "";
  private readonly executionStateListeners = new Set<() => void>();

  constructor(
    private readonly bot: QdevBotSession,
    private readonly callbacks: DesktopHarnessCommandCallbacks,
  ) {}

  setAgentTurnRunning(running: boolean): void {
    this.agentTurnRunning = running;
    this.publishExecutionState();
  }

  getExecutionState(): { agentTurnRunning: boolean; modeRunning: boolean } {
    return { agentTurnRunning: this.agentTurnRunning, modeRunning: this.modeRunning };
  }

  observeTextDelta(text: string): void {
    if (this.exitPending) this.exitText += text;
  }

  async abort(): Promise<void> {
    if (this.modeAbort) {
      this.modeAbort.abort();
      return;
    }
    await this.bot.session.abort();
  }

  /**
   * Reconcile every Agent-owned execution surface for Desktop Stop. Sending an
   * abort is not treated as proof of exit: mode/turn state and detached work
   * are observed until the deadline, then any remainder is returned verbatim.
   */
  async reconcileForStop(timeoutMs: number): Promise<DesktopHarnessStopReconciliation> {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
      throw new Error("Desktop Stop reconciliation timeout must be an integer between 1 and 60000 milliseconds.");
    }
    const modeAbortRequested = this.modeAbort !== null;
    this.modeAbort?.abort(new Error("QDevBot Desktop Stop cancelled the active loop or goal."));

    const sessionAbort = this.abortSessionWithDeadline(timeoutMs);
    const interactive = this.waitForInteractiveSettlement(timeoutMs);
    const background = this.bot.bgManager
      ? this.bot.bgManager.cancelAllAndWait(timeoutMs)
      : Promise.resolve({ requestedIds: [], remainingIds: [] });
    const subagents = this.bot.subagentRunner
      ? this.bot.subagentRunner.abortAll(timeoutMs)
      : Promise.resolve({ requestedIds: [], remainingIds: [] });
    const [sessionAbortError, _interactiveSettled, backgroundResult, subagentResult] = await Promise.all([
      sessionAbort,
      interactive,
      background,
      subagents,
    ]);
    return {
      sessionAbortRequested: true,
      sessionAbortError,
      agentTurnRemaining: this.agentTurnRunning,
      modeAbortRequested,
      modeRemaining: this.modeRunning,
      background: backgroundResult,
      subagents: subagentResult,
    };
  }

  async submit(text: string): Promise<void> {
    if (this.exitPending) {
      if (isQuitCommand(text)) {
        this.exitPending = false;
        this.callbacks.requestExit();
      }
      return;
    }
    if (this.agentTurnRunning || this.modeRunning) {
      this.bot.session.steer(text);
      return;
    }

    if (isQuitCommand(text)) {
      this.exitPending = true;
      this.exitText = "";
      try {
        await this.bot.session.prompt(
          "The user wants to exit. Is there anything critical that needs to be finished before exiting? " +
          "If it is safe to exit now, respond with **YES EXIT**. " +
          "If something needs to be finished first, explain what and do NOT include **YES EXIT**.",
        );
        if (this.exitText.includes("**YES EXIT**")) this.callbacks.requestExit();
      } finally {
        this.exitPending = false;
        this.exitText = "";
      }
      return;
    }
    if (text === "/clear") {
      this.callbacks.clearView();
      return;
    }
    if (text === "/help") {
      this.callbacks.emitText(formatHelpText());
      return;
    }
    if (text === "/memory") {
      this.callbacks.emitText(formatMemoryText());
      return;
    }
    if (text === "/context") {
      const info = this.contextInfo();
      buildContextSections(info);
      this.callbacks.emitText(formatContextText(info));
      return;
    }
    if (text === "/compact" || text.startsWith("/compact ")) {
      await this.bot.compact(text.slice(8).trim() || undefined);
      this.callbacks.emitText("Compaction complete.");
      this.callbacks.emitState();
      return;
    }
    if (text === "/index" || text.startsWith("/index ")) {
      const indexer = this.bot.getWorkspaceIndexer();
      this.callbacks.emitText(indexer
        ? formatIndexText(indexer, text === "/index" ? "" : text.slice(7))
        : "Workspace indexer not available.");
      return;
    }
    if (text === "/search" || text.startsWith("/search ")) {
      const indexer = this.bot.getWorkspaceIndexer();
      this.callbacks.emitText(indexer
        ? formatSearchText(indexer, text === "/search" ? "" : text.slice(8))
        : "Workspace indexer not available.");
      return;
    }
    if (text === "/model" || text.startsWith("/model ")) {
      await this.handleModel(text.slice(6).trim());
      return;
    }
    if (text === "/instrmcp-config" || text === "/params") {
      this.callbacks.requestSettings("instrmcp");
      return;
    }
    if (isSlashCommandWithArgs(text, "/mcp")) {
      this.callbacks.emitText(await formatMCPText(this.bot.instrMCPAdapter, text.slice(4).trim() || undefined));
      this.callbacks.emitState();
      return;
    }

    const loop = parseLoopCommand(text);
    if (loop) {
      if (!loop.message) {
        this.callbacks.emitText("Usage: /loop [N] <prompt>");
        return;
      }
      await this.runLoop(loop.message, loop.maxIterations);
      return;
    }

    const goal = parseGoalCommand(text);
    if (goal) {
      await this.handleGoal(goal);
      return;
    }

    await this.bot.session.prompt(text);
  }

  private contextInfo() {
    const model = this.bot.session.model;
    return {
      modelName: model ? `${model.provider}/${model.id}` : this.bot.config.agent.defaultModel || "unknown",
      thinkingLevel: this.bot.session.thinkingLevel || "off",
      mcpToolNames: this.bot.instrMCPAdapter?.getToolNames() ?? [],
      activeToolNames: this.bot.session.getActiveToolNames?.() ?? [],
      contextUsage: this.bot.getContextUsage() ?? null,
    };
  }

  private async handleModel(subcommand: string): Promise<void> {
    if (subcommand.startsWith("thinking ")) {
      const level = subcommand.slice(9).trim() as "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
      const valid = ["off", "minimal", "low", "medium", "high", "xhigh"];
      if (!valid.includes(level)) {
        this.callbacks.emitText(`Invalid thinking level: ${level}\nValid: ${valid.join(", ")}`);
        return;
      }
      this.bot.session.setThinkingLevel(level);
      const effectiveLevel = this.bot.session.thinkingLevel;
      this.callbacks.emitText(effectiveLevel === level
        ? `Thinking level set to: ${effectiveLevel}`
        : `Thinking level set to: ${effectiveLevel} (${level} is unavailable for the current model)`);
      this.callbacks.emitState();
      return;
    }

    if (subcommand) {
      const separator = subcommand.indexOf("/");
      const provider = separator === -1 ? "anthropic" : subcommand.slice(0, separator);
      const modelId = separator === -1 ? subcommand : subcommand.slice(separator + 1);
      const model = this.bot.session.modelRegistry.find(provider, modelId);
      if (!model) {
        this.callbacks.emitText(`Model not found: ${subcommand}\nUse /model to see available models.`);
        return;
      }
      await this.bot.session.setModel(model);
      this.callbacks.emitText(`Model switched to: ${model.provider}/${model.id}`);
      this.callbacks.emitState();
      return;
    }

    const current = this.bot.session.model;
    if (!current) {
      this.callbacks.emitText("No model currently selected.");
      return;
    }
    this.callbacks.emitText(formatModelText({
      currentModel: {
        id: current.id,
        name: current.name,
        provider: current.provider,
        contextWindow: current.contextWindow,
        reasoning: current.reasoning,
        cost: current.cost,
      },
      thinkingLevel: this.bot.session.thinkingLevel,
      availableModels: this.bot.session.modelRegistry.getAvailable().map((model) => ({
        id: model.id,
        name: model.name,
        provider: model.provider,
      })),
    }));
  }

  private async runLoop(message: string, maxIterations?: number): Promise<void> {
    this.modeRunning = true;
    this.modeAbort = new AbortController();
    this.publishExecutionState();
    this.callbacks.setLoopState({ active: true, iteration: 0, maxIterations });
    this.callbacks.emitState();
    try {
      const result = await this.bot.loopController.runLoop({
        firstMessage: message,
        maxIterations,
        signal: this.modeAbort.signal,
        onIteration: ({ iteration }) => {
          this.callbacks.setLoopState({ active: true, iteration, maxIterations });
          this.callbacks.emitState();
        },
      });
      this.callbacks.emitText(`Loop ended: ${result.stopReason} after ${result.iterations} iteration(s).`);
    } finally {
      this.modeRunning = false;
      this.modeAbort = null;
      this.publishExecutionState();
      this.callbacks.setLoopState({ active: false, iteration: 0, maxIterations });
      this.callbacks.emitState();
    }
  }

  private async handleGoal(command: GoalCommand): Promise<void> {
    const controller = this.bot.goalController;
    switch (command.kind) {
      case "status":
      case "queue-list":
        this.callbacks.emitText(formatGoalStatus(controller.listQueue()));
        return;
      case "start":
        if (!command.objective) {
          this.callbacks.emitText("Usage: /goal <objective> [--turn-budget N]");
          return;
        }
        controller.startGoal({
          objective: command.objective,
          budgetLimits: command.turnBudget ? { turnBudget: command.turnBudget } : undefined,
        });
        await this.driveGoal(false);
        return;
      case "resume":
        await this.driveGoal(true);
        return;
      case "pause":
        controller.pauseGoal();
        break;
      case "cancel":
        controller.cancelAndPromote();
        break;
      case "skip":
        controller.skip();
        break;
      case "budget":
        if (!controller.peekActive()) {
          this.callbacks.emitText("No active goal — start one before setting a budget.");
          return;
        }
        if (!command.request) {
          this.callbacks.emitText("Usage: /goal budget <free text> (e.g. 100 turns, 2B tokens, 30h)");
          return;
        }
        await this.bot.session.prompt(buildBudgetParsePrompt(command.request));
        break;
      case "queue-add":
        controller.enqueue(command.objective);
        break;
      case "queue-remove":
        controller.removeFromQueue(command.id);
        break;
      case "queue-move":
        controller.reorderQueue(command.id, command.direction);
        break;
      case "queue-clear":
        controller.clearQueue();
        break;
    }
    this.callbacks.emitState();
    this.callbacks.emitText(formatGoalStatus(controller.listQueue()));
  }

  private async driveGoal(resume: boolean): Promise<void> {
    this.modeRunning = true;
    this.modeAbort = new AbortController();
    this.publishExecutionState();
    this.callbacks.emitState();
    try {
      if (resume) {
        await this.bot.goalController.resumeAndRun({
          signal: this.modeAbort.signal,
          onIteration: () => this.callbacks.emitState(),
        });
      } else {
        await this.bot.goalController.drive({
          signal: this.modeAbort.signal,
          onIteration: () => this.callbacks.emitState(),
        });
      }
    } finally {
      this.modeRunning = false;
      this.modeAbort = null;
      this.publishExecutionState();
      this.callbacks.emitState();
      this.callbacks.emitText(formatGoalStatus(this.bot.goalController.listQueue()));
    }
  }

  private waitForInteractiveSettlement(timeoutMs: number): Promise<void> {
    if (!this.agentTurnRunning && !this.modeRunning) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.executionStateListeners.delete(onState);
        resolve();
      };
      const onState = () => {
        if (!this.agentTurnRunning && !this.modeRunning) finish();
      };
      const timer = setTimeout(finish, timeoutMs);
      timer.unref?.();
      this.executionStateListeners.add(onState);
      onState();
    });
  }

  private abortSessionWithDeadline(timeoutMs: number): Promise<string | null> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (error: string | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(error);
      };
      const timer = setTimeout(
        () => finish(`Agent session abort did not settle within ${timeoutMs} milliseconds.`),
        timeoutMs,
      );
      void Promise.resolve()
        .then(() => this.bot.session.abort())
        .then(
          () => finish(null),
          (error: unknown) => finish(error instanceof Error ? error.message : String(error)),
        );
    });
  }

  private publishExecutionState(): void {
    for (const listener of this.executionStateListeners) listener();
  }
}
