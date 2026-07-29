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
  useEffect(() => {
    const node = scrollRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [stream]);

  return (
    <div className="qdb-agent-stream" ref={scrollRef} data-testid="agent-stream">
      <div className="qdb-agent-stream-inner">
        {stream.length === 0 && (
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
  const { turnActive, agentUnavailable } = useDesktopState();
  const [value, setValue] = useState("");
  const [candidates, setCandidates] = useState<CompletionCandidate[]>([]);
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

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
    if (!text || turnActive) return;
    setValue("");
    closeMenu();
    await store.sendPrompt(text);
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
          />
          {turnActive ? (
            <button className="qdb-button qdb-button--danger" onClick={() => store.abort()} data-testid="abort-button">
              Stop
            </button>
          ) : (
            <button
              className="qdb-button qdb-button--primary"
              onClick={() => void send()}
              disabled={!value.trim()}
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
  const { stream, agentError, harness, agentSessionId, agentUnavailable } = useDesktopState();
  return (
    <section className="qdb-agent" data-testid="agent-pane">
      <div className="qdb-session-strip" data-testid="session-strip">
        <span className="qdb-session-strip-item" data-testid="session-model">
          {harness ? `${harness.model.provider}/${harness.model.modelId} · ${harness.model.thinkingLevel}` : "Agent not initialized"}
        </span>
        {agentSessionId && (
          <span className="qdb-session-strip-item qdb-session-strip-id" data-testid="session-id">
            {agentSessionId}
          </span>
        )}
        {agentUnavailable && (
          <span className="qdb-tag qdb-tag--warn" data-testid="session-unavailable">
            agent unavailable
          </span>
        )}
      </div>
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
    </section>
  );
}
