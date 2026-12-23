import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  controlRetirement,
  isMissingPersistentSessionHistoryMessage,
  RETIRED_CONTROL_REASON,
  useDesktopState,
  useDesktopStore,
  type StreamItem,
} from "../../state/desktop-store";
import { MarkdownText } from "./MarkdownText";

function ToolItem({ item }: { item: Extract<StreamItem, { kind: "tool" }> }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="qdb-tool" data-testid={`tool-${item.name}`}>
      <button className="qdb-tool-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="qdb-tree-caret">{open ? "▾" : "▸"}</span>
        <span className="qdb-tool-name">{item.name}</span>
        <span className={`qdb-tool-status${item.isError ? " qdb-tool-status--error" : ""}`}>
          {item.status === "running" ? "running…" : item.isError ? "failed" : "done"}
        </span>
      </button>
      {open && (
        <div className="qdb-tool-detail">
          <div className="qdb-tool-detail-label">Input</div>
          <pre data-testid={`tool-input-${item.name}`}>{JSON.stringify(item.input, null, 2)}</pre>
          {item.status === "running" && item.partialResult !== undefined && (
            <>
              <div className="qdb-tool-detail-label">Partial result</div>
              <pre data-testid={`tool-partial-${item.name}`}>{JSON.stringify(item.partialResult, null, 2)}</pre>
            </>
          )}
          {item.status === "done" && (
            <>
              <div className="qdb-tool-detail-label">Output</div>
              <pre data-testid={`tool-output-${item.name}`}>{JSON.stringify(item.output, null, 2)}</pre>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function HarnessPanel() {
  const { harness } = useDesktopState();
  if (!harness) return null;
  const goal = harness.goal;
  const goalUsage = goal
    ? [
      `${goal.turnsUsed}${goal.budgetLimits.turnBudget === undefined ? "" : `/${goal.budgetLimits.turnBudget}`} turns`,
      `${goal.tokensUsed}${goal.budgetLimits.tokenBudget === undefined ? "" : `/${goal.budgetLimits.tokenBudget}`} tokens`,
      `${Math.round(goal.wallClockMs / 1000)}${goal.budgetLimits.wallClockBudgetMs === undefined ? "" : `/${Math.round(goal.budgetLimits.wallClockBudgetMs / 1000)}`} sec`,
    ].join(" · ")
    : "";
  const rows: Array<{ id: string; label: string; value: React.ReactNode }> = [
    { id: "goal", label: "Goal", value: goal ? [
      `${goal.objective} · ${goal.status}`,
      goal.completionCriterion ? `Done when: ${goal.completionCriterion}` : null,
      goalUsage,
      goal.terminalReason ? `Reason: ${goal.terminalReason}` : null,
      goal.lastRecap ? `Recap: ${goal.lastRecap}` : null,
    ].filter(Boolean).join("\n") : "none" },
    { id: "queue", label: "Queue", value: harness.queue.length ? harness.queue.map((item) => `${item.position}. ${item.objective} · ${item.id}`).join("\n") : "empty" },
    { id: "loop", label: "Loop", value: harness.loop.active ? `iteration ${harness.loop.iteration}${harness.loop.maxIterations ? `/${harness.loop.maxIterations}` : ""}` : "inactive" },
    { id: "todos", label: "Todos", value: harness.todos.length ? harness.todos.map((item) => `[${item.status}] ${item.content}`).join("\n") : "empty" },
    { id: "subagents", label: "Subagents", value: harness.subagents.length ? harness.subagents.map((item) => `${item.role}: ${item.task} · ${item.status}`).join("\n") : "none" },
    { id: "background", label: "Background", value: harness.backgroundTasks.length ? harness.backgroundTasks.map((item) => `${item.toolName} · ${item.status}`).join("\n") : "none" },
    { id: "model", label: "Model", value: `${harness.model.provider}/${harness.model.modelId} · thinking ${harness.model.thinkingLevel}` },
    { id: "mcp", label: "MCP", value: `${harness.mcp.connected ? "connected" : "disconnected"}${harness.mcp.endpoint ? ` · ${harness.mcp.endpoint}` : ""}\n${harness.mcp.toolNames.join(", ") || "no tools"}` },
    { id: "plan", label: "Plan", value: harness.plan ? [
      `${harness.plan.name} · ${harness.plan.version}`,
      ...harness.plan.steps.map((step) => `[${step.status}] ${step.text}`),
    ].join("\n") : "none" },
    { id: "context", label: "Context", value: harness.context ? `${harness.context.tokens}/${harness.context.contextWindow} tokens · ${harness.context.percent}%` : "unavailable" },
    { id: "memory", label: "Memory", value: `${harness.memory.categories.join(", ") || "none"}${harness.memory.updatedAt ? ` · ${harness.memory.updatedAt}` : ""}` },
    { id: "workspace", label: "Workspace", value: `${harness.workspace.path}${harness.workspace.indexedFiles !== undefined ? ` · ${harness.workspace.indexedFiles} indexed files` : ""}` },
    { id: "approval", label: "Approval", value: harness.approval.pending ? `${harness.approval.summary ?? "pending"}${harness.approval.sessionScopedAlwaysAllow ? " · session-scoped Always Allow" : ""}` : "none pending" },
  ];
  return (
    <details className="qdb-harness" data-testid="harness-panel">
      <summary>
        Session state · {harness.goal ? "goal active" : "no goal"} · {harness.todos.filter((todo) => todo.status !== "completed").length} open tasks
      </summary>
      <div className="qdb-harness-grid">
        {rows.map((row) => (
          <div className="qdb-harness-item" key={row.id} data-testid={`harness-${row.id}`}>
            <span className="qdb-inst-key">{row.label}</span>
            <pre>{row.value}</pre>
          </div>
        ))}
      </div>
    </details>
  );
}

function StreamView({ stream }: { stream: StreamItem[] }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const { sessionViewUnavailable, selection, viewBySession } = useDesktopState();
  const historicalConversationMissing = isMissingPersistentSessionHistoryMessage(
    selection.sessionId ? viewBySession[selection.sessionId]?.hydrateError : null,
  );
  useEffect(() => {
    const node = scrollRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [stream]);

  return (
    <div className="qdb-agent-stream" ref={scrollRef} data-testid="agent-stream">
      <div className="qdb-agent-stream-inner">
        {sessionViewUnavailable && !historicalConversationMissing && (
          <p className="qdb-stream-empty" data-testid="session-view-unavailable">
            This Session has no live view in this window — resume it to continue where it left off.
          </p>
        )}
        {!sessionViewUnavailable && stream.length === 0 && (
          <p className="qdb-stream-empty">
            Describe the next experiment, or type “/” for harness commands. Execution always requires your consent.
          </p>
        )}
        {stream.map((item) => {
          switch (item.kind) {
            case "user":
              return (
                <div key={item.id} className="qdb-msg qdb-msg--user" data-testid="msg-user">
                  <div className="qdb-msg-author">You</div>
                  <div className="qdb-msg-body"><MarkdownText text={item.text} /></div>
                </div>
              );
            case "assistant":
              return (
                <div key={item.id} className="qdb-msg" data-testid="msg-assistant">
                  <div className="qdb-msg-author">QDevBot</div>
                  <div className="qdb-msg-body"><MarkdownText text={item.text} /></div>
                </div>
              );
            case "thinking":
              return (
                <div key={item.id} className="qdb-thinking" data-testid="msg-thinking">
                  <div className="qdb-thinking-label">Thinking</div>
                  <MarkdownText text={item.text} />
                </div>
              );
            case "status":
              return <p key={item.id} className="qdb-stream-empty" data-testid="turn-stopped">{item.text}</p>;
            case "tool":
              return <ToolItem key={item.id} item={item} />;
          }
        })}
      </div>
    </div>
  );
}

interface CompletionCandidate {
  value: string;
  description: string;
}

function Composer() {
  const store = useDesktopStore();
  const { turnActive, abortInFlight, agentUnavailable, sessionViewUnavailable, selection, project, viewBySession, harness, busy, runtime, safety } = useDesktopState();
  const [value, setValue] = useState("");
  const [candidates, setCandidates] = useState<CompletionCandidate[]>([]);
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const completionGenerationRef = useRef(0);
  const selectedSession = project?.experiments
    .find((experiment) => experiment.experimentId === selection.experimentId)
    ?.sessions.find((session) => session.sessionId === selection.sessionId);
  const selectedView = selection.sessionId ? viewBySession[selection.sessionId] : undefined;
  const needsAgent = !selection.sessionId && !harness;
  const composerDisabled = needsAgent || Boolean(
    selection.sessionId &&
      (selectedSession?.status !== "running" || sessionViewUnavailable || selectedView?.hydrating),
  );

  const closeMenu = () => setCandidates([]);

  useEffect(() => () => {
    completionGenerationRef.current += 1;
    if (debounceRef.current) clearTimeout(debounceRef.current);
  }, []);

  const queryCompletion = (text: string, cursor: number) => {
    const generation = (completionGenerationRef.current += 1);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    if (!text.startsWith("/")) {
      closeMenu();
      return;
    }
    debounceRef.current = setTimeout(async () => {
      const result = await store.requestCompletion(text, cursor);
      if (generation !== completionGenerationRef.current) return;
      setCandidates(result);
      setActiveIndex(0);
    }, 120);
  };

  const onChange = (text: string, cursor: number) => {
    setValue(text);
    queryCompletion(text, cursor);
  };

  const applyCandidate = (candidate: CompletionCandidate) => {
    setValue(`${candidate.value} `);
    closeMenu();
    inputRef.current?.focus();
  };

  const send = async () => {
    const text = value.trim();
    if (!text || composerDisabled) return;
    closeMenu();
    setValue("");
    if (!await store.sendPrompt(text)) setValue((current) => current || text);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const menuOpen = candidates.length > 0;
    if (menuOpen) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setActiveIndex((index) => (index + 1) % candidates.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setActiveIndex((index) => (index - 1 + candidates.length) % candidates.length);
        return;
      }
      if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) {
        event.preventDefault();
        applyCandidate(candidates[activeIndex]);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        closeMenu();
        return;
      }
    }
    if (event.key === "Escape") {
      event.preventDefault();
      void store.abort();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void send();
    }
  };

  return (
    <div className="qdb-composer">
      {candidates.length > 0 && (
        <div className="qdb-completion" data-testid="completion-menu">
          <div className="qdb-completion-list">
            {candidates.map((candidate, index) => (
              <button
                key={candidate.value}
                className={`qdb-completion-item${index === activeIndex ? " qdb-completion-item--active" : ""}`}
                onMouseDown={(event) => {
                  event.preventDefault();
                  applyCandidate(candidate);
                }}
                data-testid={`completion-${candidate.value}`}
              >
                <span className="qdb-completion-value">{candidate.value}</span>
                <span className="qdb-completion-desc">{candidate.description}</span>
              </button>
            ))}
          </div>
        </div>
      )}
      <div className="qdb-composer-inner">
        {needsAgent && (
          <div className="qdb-composer-status" role="status">
            {runtime?.controlExperimentId || runtime?.safetyLock || safety?.safetyLock ? "Select the active Session to chat." : (
              <button className="qdb-button" disabled={busy} onClick={() => void store.startProjectAgent()}
                data-testid="start-project-agent">Start Project Agent</button>
            )}
          </div>
        )}
        {!needsAgent && agentUnavailable && (
          <p className="qdb-composer-degraded" role="status" data-testid="composer-degraded">
            The Agent reported an error — prompts remain available; notebook, files, audit, and data browsing are
            unaffected.
          </p>
        )}
          {turnActive && (
          <p className="qdb-composer-status" role="status" data-testid="composer-status">
            {abortInFlight
              ? "Stopping QDevBot and its active work…"
              : "QDevBot is working… You can send another message to steer it, or stop this turn."}
          </p>
        )}
        <div className="qdb-composer-box">
          <textarea
            ref={inputRef}
            className="qdb-composer-input"
            rows={2}
            value={value}
            onChange={(event) => onChange(event.target.value, event.target.selectionStart)}
            onKeyDown={onKeyDown}
            placeholder={needsAgent ? "Agent not connected" : "Describe the next experiment or type / for commands"}
            aria-label="Agent prompt"
            data-testid="composer-input"
            disabled={composerDisabled}
          />
          {turnActive ? (
            <>
              <button
                className="qdb-button qdb-button--primary"
                onClick={() => void send()}
                disabled={!value.trim() || composerDisabled}
                data-testid="steer-button"
              >
                Steer
              </button>
              <button
                className="qdb-button qdb-button--danger"
                onClick={() => void store.abort()}
                disabled={abortInFlight}
                data-testid="abort-button"
              >
                {abortInFlight ? "Stopping…" : "Stop"}
              </button>
            </>
          ) : (
            <button
              className="qdb-button qdb-button--primary"
              onClick={() => void send()}
              disabled={!value.trim() || composerDisabled}
              data-testid="send-button"
            >
              Send
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/** Agent-first conversation pane: session strip, stream, error banner, composer. */
export function AgentPane() {
  const store = useDesktopStore();
  const { stream, agentError, harness, selection, project, agentUnavailable, sessionViewUnavailable, runtime, viewBySession, analysisKernel, safety } = useDesktopState();
  const [confirmResume, setConfirmResume] = useState(false);
  const [confirmControlResume, setConfirmControlResume] = useState(false);
  const [confirmIdentityQueries, setConfirmIdentityQueries] = useState(false);
  const experiment = project?.experiments.find((item) => item.experimentId === selection.experimentId);
  const session = experiment?.sessions.find((item) => item.sessionId === selection.sessionId);
  const view = selection.sessionId ? viewBySession[selection.sessionId] : undefined;
  const sessionAttached = Boolean(session && (session.kernelMode === "control"
    ? runtime?.controlSessionId === session.sessionId
    : analysisKernel?.sessionId === session.sessionId));
  const stalePersistedRunning = Boolean(session?.status === "running" && !sessionAttached);
  const historicalConversationMissing = isMissingPersistentSessionHistoryMessage(view?.hydrateError);
  // S12: a control Session of an Experiment retired by a corrected-Station
  // recovery stays readable but is never continued with instrument control.
  const controlRetired = Boolean(
    session?.kernelMode === "control" && !sessionAttached && controlRetirement(safety, experiment?.experimentId),
  );
  const canResume = Boolean(session?.qdevbotSessionRef && !sessionAttached && !sessionViewUnavailable && !controlRetired);
  const resume = async () => {
    if (!experiment || !session) return;
    if (session.kernelMode === "analysis" && runtime?.controlExperimentId) {
      setConfirmResume(true);
      return;
    }
    if (session.kernelMode === "control") {
      setConfirmIdentityQueries(false);
      setConfirmControlResume(true);
      return;
    }
    await store.resumeSession(experiment, session);
  };
  return (
    <section className="qdb-agent" data-testid="agent-pane">
      <div className="qdb-session-strip" data-testid="session-strip">
        <span className="qdb-session-strip-item" data-testid="session-model">
          {harness && (sessionAttached || !session)
            ? `${harness.model.provider}/${harness.model.modelId} · ${harness.model.thinkingLevel}`
            : sessionAttached
              ? "Agent starting…"
              : session
                ? "Historical Session"
                : "Agent not started"}
        </span>
        {selection.sessionId && (
          <span className="qdb-session-strip-item qdb-session-strip-id" data-testid="session-id">
            {selection.sessionId}
          </span>
        )}
        {analysisKernel && selection.sessionId === analysisKernel.sessionId && (
          <span className="qdb-tag" data-testid="session-analysis-kernel">
            Analysis kernel ready · no instrument control
          </span>
        )}
        {agentUnavailable && (
          <span className="qdb-tag qdb-tag--warn" data-testid="session-unavailable">
            agent unavailable
          </span>
        )}
      </div>
      <HarnessPanel />
      {view?.hydrating && <div className="qdb-agent-error" role="status" data-testid="session-view-loading">Loading Session history…</div>}
      {historicalConversationMissing && session && (
        <div className="qdb-agent-notice" role="status" data-testid="session-history-unavailable">
          An Agent conversation is not available for this Session. This is expected when no prompt was sent; older
          local history may also be unavailable. Its Notebook, files, data, and audit remain available.
        </div>
      )}
      {controlRetired && (
        <div className="qdb-agent-notice" role="status" data-testid="session-control-retired">
          This control Session cannot be continued. {RETIRED_CONTROL_REASON}
        </div>
      )}
      {sessionViewUnavailable && !historicalConversationMissing && session && (
        <div className="qdb-agent-error" role="status" data-testid="session-resume-cta">
          <span>{view?.hydrateError ?? "This Session is not attached to a live Agent."}</span>
          {canResume && <button className="qdb-button" onClick={() => void resume()} data-testid="session-resume">Continue Session</button>}
        </div>
      )}
      {canResume && !sessionViewUnavailable && (
        <div className="qdb-agent-error" role="status" data-testid="session-continue-cta">
          <span>{stalePersistedRunning
            ? "The app restarted or lost this Session's process. Its conversation and Notebook are preserved; continue it with a fresh runtime."
            : "This Session is stopped. Its conversation and Notebook are preserved."}</span>
          <button className="qdb-button" onClick={() => void resume()} data-testid="session-resume">Continue Session</button>
        </div>
      )}
      <StreamView stream={stream} />
      {agentError && (
        <div className="qdb-agent-error" role="alert" data-testid="agent-error">
          <span>{agentError}</span>
          <button className="qdb-toast-close" onClick={store.dismissAgentError} aria-label="Dismiss error">
            ×
          </button>
        </div>
      )}
      <Composer />
      {confirmResume && experiment && session && (
        <div className="qdb-dialog-backdrop" role="presentation">
          <div className="qdb-dialog" role="alertdialog" aria-label="Continue analysis Session" data-testid="resume-analysis-confirm">
            <h3>Continue this analysis Session?</h3>
            <p>The active control Experiment keeps exclusive instrument access. This resumed analysis Agent has no Station or InstrMCP tools.</p>
            <div className="qdb-panel-actions">
              <button className="qdb-button qdb-button--primary" onClick={async () => {
                setConfirmResume(false);
                await store.resumeSession(experiment, session, true);
              }} data-testid="resume-analysis-yes">Continue without instruments</button>
              <button className="qdb-button" onClick={() => setConfirmResume(false)} data-testid="resume-analysis-no">Cancel</button>
            </div>
          </div>
        </div>
      )}
      {confirmControlResume && experiment && session && (
        <div className="qdb-dialog-backdrop" role="presentation">
          <div className="qdb-dialog" role="alertdialog" aria-label="Continue Session with instrument control" data-testid="resume-control-confirm">
            <h3>Continue this Session with instrument control?</h3>
            <p>A fresh control kernel and Station health check will run; interrupted hardware actions are never replayed.</p>
            <label className="qdb-dialog-check">
              <input
                type="checkbox"
                checked={confirmIdentityQueries}
                onChange={(event) => setConfirmIdentityQueries(event.target.checked)}
                data-testid="resume-control-identity-consent"
              />
              Allow this resumed Session to execute the Station&apos;s declared read-only identity/status queries.
            </label>
            <p className="qdb-panel-note">
              Off by default. This consent is bound to the new Session and permits no setting, reset, or network-scan commands.
            </p>
            <div className="qdb-panel-actions">
              <button className="qdb-button qdb-button--primary" onClick={async () => {
                const consent = confirmIdentityQueries;
                setConfirmControlResume(false);
                setConfirmIdentityQueries(false);
                await store.resumeSession(experiment, session, false, consent);
              }} data-testid="resume-control-yes">Start control and continue</button>
              <button className="qdb-button" onClick={() => {
                setConfirmControlResume(false);
                setConfirmIdentityQueries(false);
              }} data-testid="resume-control-no">Cancel</button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
