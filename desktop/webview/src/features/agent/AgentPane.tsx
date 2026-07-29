import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useDesktopState, useDesktopStore, type StreamItem } from "../../state/desktop-store";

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

function StreamView({ stream }: { stream: StreamItem[] }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const { sessionViewUnavailable } = useDesktopState();
  useEffect(() => {
    const node = scrollRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [stream]);

  return (
    <div className="qdb-agent-stream" ref={scrollRef} data-testid="agent-stream">
      <div className="qdb-agent-stream-inner">
        {sessionViewUnavailable && (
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
                  <div className="qdb-msg-body">{item.text}</div>
                </div>
              );
            case "assistant":
              return (
                <div key={item.id} className="qdb-msg" data-testid="msg-assistant">
                  <div className="qdb-msg-author">QDevBot</div>
                  <div className="qdb-msg-body">{item.text}</div>
                </div>
              );
            case "thinking":
              return (
                <div key={item.id} className="qdb-thinking" data-testid="msg-thinking">
                  {item.text}
                </div>
              );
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
  const { turnActive, agentUnavailable, sessionViewUnavailable, selection, project, viewBySession } = useDesktopState();
  const [value, setValue] = useState("");
  const [candidates, setCandidates] = useState<CompletionCandidate[]>([]);
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const selectedSession = project?.experiments
    .find((experiment) => experiment.experimentId === selection.experimentId)
    ?.sessions.find((session) => session.sessionId === selection.sessionId);
  const selectedView = selection.sessionId ? viewBySession[selection.sessionId] : undefined;
  const composerDisabled = Boolean(
    selection.sessionId &&
      (selectedSession?.status !== "running" || sessionViewUnavailable || selectedView?.hydrating),
  );

  const closeMenu = () => setCandidates([]);

  const queryCompletion = (text: string, cursor: number) => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    if (!text.startsWith("/")) {
      closeMenu();
      return;
    }
    debounceRef.current = setTimeout(async () => {
      const result = await store.requestCompletion(text, cursor);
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
    if (!text || turnActive || composerDisabled) return;
    closeMenu();
    if (await store.sendPrompt(text)) setValue("");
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
        {agentUnavailable && (
          <p className="qdb-composer-degraded" role="status" data-testid="composer-degraded">
            The Agent reported an error — prompts remain available; notebook, files, audit, and data browsing are
            unaffected.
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
            placeholder="Describe the next experiment or type / for commands"
            aria-label="Agent prompt"
            data-testid="composer-input"
            disabled={composerDisabled}
          />
          {turnActive ? (
            <button className="qdb-button qdb-button--danger" onClick={() => store.abort()} data-testid="abort-button">
              Stop
            </button>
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
  const { stream, agentError, harness, selection, project, agentUnavailable, sessionViewUnavailable, runtime, viewBySession } = useDesktopState();
  const [confirmResume, setConfirmResume] = useState(false);
  const experiment = project?.experiments.find((item) => item.experimentId === selection.experimentId);
  const session = experiment?.sessions.find((item) => item.sessionId === selection.sessionId);
  const view = selection.sessionId ? viewBySession[selection.sessionId] : undefined;
  const canResume = Boolean(session && session.status !== "running" && session.qdevbotSessionRef);
  const resume = async () => {
    if (!experiment || !session) return;
    if (session.kernelMode === "analysis" && runtime?.controlExperimentId) {
      setConfirmResume(true);
      return;
    }
    await store.resumeSession(experiment, session);
  };
  return (
    <section className="qdb-agent" data-testid="agent-pane">
      <div className="qdb-session-strip" data-testid="session-strip">
        <span className="qdb-session-strip-item" data-testid="session-model">
          {harness ? `${harness.model.provider}/${harness.model.modelId} · ${harness.model.thinkingLevel}` : "Agent not initialized"}
        </span>
        {selection.sessionId && (
          <span className="qdb-session-strip-item qdb-session-strip-id" data-testid="session-id">
            {selection.sessionId}
          </span>
        )}
        {agentUnavailable && (
          <span className="qdb-tag qdb-tag--warn" data-testid="session-unavailable">
            agent unavailable
          </span>
        )}
      </div>
      {view?.hydrating && <div className="qdb-agent-error" role="status" data-testid="session-view-loading">Loading Session history…</div>}
      {sessionViewUnavailable && session && (
        <div className="qdb-agent-error" role="status" data-testid="session-resume-cta">
          <span>{view?.hydrateError ?? "This Session is not attached to a live Agent."}</span>
          {canResume && <button className="qdb-button" onClick={() => void resume()} data-testid="session-resume">Resume Session</button>}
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
          <div className="qdb-dialog" role="alertdialog" aria-label="Resume analysis Session" data-testid="resume-analysis-confirm">
            <h3>Resume analysis Session?</h3>
            <p>The active control Experiment keeps exclusive instrument access. This resumed analysis Agent has no Station or InstrMCP tools.</p>
            <div className="qdb-panel-actions">
              <button className="qdb-button qdb-button--primary" onClick={async () => {
                setConfirmResume(false);
                await store.resumeSession(experiment, session, true);
              }} data-testid="resume-analysis-yes">Resume without instruments</button>
              <button className="qdb-button" onClick={() => setConfirmResume(false)} data-testid="resume-analysis-no">Cancel</button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
