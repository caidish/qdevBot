# QDevBot Desktop Two-Person Delivery Protocol

## Purpose

This protocol splits the first QDevBot Desktop implementation into two concurrent workstreams. It preserves one source of truth for Agent behavior: the existing qdevBot harness.

The product requirements live in [QDevBot Desktop PRD](2026-07-10-qdevbot-desktop-prd.md).

## Roles

| Role | Owns | Does not own |
|---|---|---|
| A: Harness adapter | qdevBot Desktop adapter RPC, command parity, completion, Agent event/state stream, persisted-session resume, parity tests | Code - OSS UI, JupyterLab embedding, Station lifecycle, visual components |
| B: Desktop host | Code - OSS fork, built-in extension, Project/Experiment/Session UI, JupyterLab embedding, lifecycle supervisor, floating observability windows, packaging | qdevBot command semantics, loop/goal/queue/subagent behavior, hooks, skills, memory, prompt composition |

Both roles own the integration test suite after their isolated work passes.

## Boundary

```text
Desktop extension (B)
  ├─ renders Agent, Project, Session, notebook, status, and float windows
  ├─ sends raw natural-language input and slash-command text
  ├─ sends lifecycle requests to the local supervisor
  └─ consumes adapter events and lifecycle events

Desktop adapter RPC (A)
  ├─ reuses qdevBot command parsing and controllers
  ├─ manages the one active qdevBot Agent session
  ├─ exposes completion, state, and durable session-resume behavior
  └─ emits harness-derived events only

Lifecycle supervisor (B)
  ├─ starts the Project-scoped JupyterLab server
  ├─ starts analysis or control kernels
  ├─ binds the active control kernel to InstrMCP
  └─ reports lifecycle and Station health to the extension and adapter
```

The Desktop extension does not parse slash commands, construct Agent prompts, or implement goal/queue behavior. The adapter does not render UI or manage Code - OSS/JupyterLab windows.

## Adapter contract owned by A

Before either role begins end-to-end integration, A publishes a versioned local RPC contract with a mock server. B uses the mock server until the real adapter is ready.

### Requests from Desktop

| Request | Payload | Expected behavior |
|---|---|---|
| `initialize` | Project path, selected Experiment and Session identifiers, model override, MCP endpoint metadata | Opens or creates the qdevBot session and returns capability metadata |
| `prompt` | Raw user text | Accepts natural language and slash commands without Desktop-side parsing |
| `complete` | Current input text and cursor position | Returns slash-command completion candidates and descriptions |
| `abort` | None | Aborts the active Agent turn using harness behavior |
| `dispose` | None | Safely disposes the active Agent session |
| `session.resume` | Persistent session reference plus latest Station health summary | Restores the session and prompts the Agent to continue from the supplied state |

### Events consumed by Desktop

| Event family | Required UI consumer |
|---|---|
| Agent message, thinking, tool-start, tool-result, turn-end, error | Agent pane, detail panel, activity timeline |
| Slash completion | Composer completion menu |
| Goal, queue, loop, task, subagent, background-task state | Existing-TUI-equivalent read-only state panels |
| Model, context, memory, MCP, plan state | Status panels and Agent metadata |
| Session identity and persistence state | Project -> Experiment -> Session navigation |

The adapter returns typed envelopes with `schemaVersion`, `requestId`, `sessionId`, `eventType`, and `payload`. It emits an explicit error envelope for unavailable or invalid operations. A documents the payload schema in code and tests it against the mock server.

## Lifecycle contract owned by B

B exposes a local lifecycle interface. The adapter treats its status as supplied context and does not own processes.

| Lifecycle event | Required fields |
|---|---|
| `project.server.ready` | Project ID, JupyterLab URL, server process state |
| `experiment.control.ready` | Experiment ID, Session ID, control kernel ID, InstrMCP endpoint, Station snapshot ID |
| `experiment.analysis.ready` | Experiment ID, Session ID, analysis kernel ID, no Station or InstrMCP control binding |
| `station.health` | Timestamp, endpoint status, instrument summaries, readbacks, failures, safety-lock state |
| `runtime.failed` | Component, error summary, recoverability, affected Session |
| `runtime.recovered` | Component, fresh health result, Session |
| `experiment.stopped` | Stop source, task status, safety-finalization result, final readbacks |

B passes `station.health` to A whenever a control session starts, resumes, or recovers. A includes it in the continuation prompt. B stops automatic replay of interrupted notebook cells or hardware operations.

## Parallel work plan

### Phase 0: Interface agreement

1. A publishes the RPC request/event schema and a mock adapter process.
2. B publishes lifecycle event types and a mock supervisor status source.
3. Both agree on fixture IDs for Project, Experiment, Session, Station snapshot, control kernel, and analysis kernel.

Exit condition: B can render the Desktop demo from A's mock events; A can run contract tests without Code - OSS.

### Phase 1: Independent vertical slices

**A delivers:**

- Raw slash-command forwarding and completion.
- qdevBot message/tool/state event normalization.
- Goal, queue, loop, task, subagent, MCP, model, plan, context, and memory state.
- Durable session listing and real resume support.
- CLI/Desktop parity tests for command input and state output.

**B delivers:**

- Stable Code - OSS fork and built-in extension shell.
- Project -> Experiment -> Session navigation and Agent-first workspace.
- Compact cell-flow plus expandable embedded JupyterLab view.
- Local lifecycle supervisor for Project server, control kernel, and analysis kernels.
- Instrument List and draggable real-time Dashboard windows.
- Stop Experiment and Emergency Stop presentation.

Exit condition: Both slices run against mocks and have isolated tests.

### Phase 2: Integration

1. Replace B's mock adapter with A's process.
2. Feed B's live lifecycle and Station health events into the adapter's initialization and resume context.
3. Verify one control Experiment plus one historical analysis kernel.
4. Verify background operation, window close, visible running Session state, and notifications.
5. Verify Stop Experiment, Emergency Stop, recovery, and safety-state-unknown behavior.

Exit condition: The demo Station completes the PRD's three acceptance journeys.

## Ownership rules

- A changes only `src/`, harness tests, and adapter-specific documentation unless B requests a shared interface change.
- B changes only Desktop/fork/extension/supervisor code, UI tests, packaging, and Desktop documentation unless A requests a shared interface change.
- A and B do not change the other's mock fixtures without a reviewed contract update.
- A contract change requires a schema-version increment or an explicitly backward-compatible field addition.
- B lifecycle changes must preserve the fields in the lifecycle contract until A accepts the replacement contract.

## Integration review checklist

- Desktop submits raw slash-command text; it does not parse `/goal`, `/loop`, `/model`, or other harness commands.
- The adapter emits the same observable command and state semantics as the CLI/TUI.
- A Project can hold many Experiments; an Experiment can hold many Sessions.
- One control combination owns Agent + InstrMCP at a time; historical analysis kernels run without Station or InstrMCP control binding.
- Embedded JupyterLab retains instrMCP consent dialogs and the active-cell bridge.
- Desktop prompts the user before creating a second analysis kernel while a control Experiment runs.
- Station health reaches the Agent before any resumed control work continues.
- Instrument List stays read-only; Dashboard changes require user confirmation before saving.
- The demo Station E2E covers start, consent, simulated measurement, audit/data output, recovery, Stop Experiment, and Emergency Stop.

## Cadence

- A and B meet at the end of Phase 0 to lock the schema.
- Each role provides a runnable mock-backed slice before Phase 2.
- During Phase 2, they review integration failures together and assign the owner based on the boundary above.
- Neither role rewrites harness semantics or lifecycle behavior to bypass a failing interface. They change the contract first.
