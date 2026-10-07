# QDevBot Desktop PRD

## Status

Approved product design. This document defines the first Desktop release. It does not authorize implementation until the written PRD review completes.

## Amendments

### 2026-10-07

- Windows x64 is in product scope, native Windows x64 only: no ARM64 and no WSL (see `desktop/README.md:79`).
- The current Windows installer is **NO-GO** until packaged L4–L7 evidence exists ([#109](https://github.com/caidish/qdevBot/issues/109)).
- Whether Windows 10 is a supported gate platform remains undecided ([#76](https://github.com/caidish/qdevBot/issues/76)).
- Code signing is optional and is not a release gate ([#116](https://github.com/caidish/qdevBot/issues/116)).

## Product summary

QDevBot Desktop is a standalone application for running quantum-device experiments through QDevBot, InstrMCP, QCoDeS, and JupyterLab. Native Windows x64 is in scope alongside macOS; ARM64 and WSL are not. (amended 2026-10-07) It gives a scientist one place to open a local project, create or resume an experiment, work with the Agent, inspect the notebook, supervise measurement, and manage the experiment lifecycle.

The first release serves both current QDevBot users and experimental scientists with no prior Agent product experience. A user must be able to install the app, configure a model key, run a guided simulated experiment, and set up a real station without treating terminals, localhost ports, or separate launchers as part of the normal workflow.

## Goals

- Ship a QDevBot-branded standalone app that starts from a local project and makes the QDevBot workflow directly usable.
- Replace the manual Notebook -> kernel -> InstrMCP -> Agent launch sequence with a managed lifecycle.
- Preserve QDevBot CLI harness behavior, including slash commands, state, safety policy, hooks, skills, memory, goal/loop/queue, subagents, and sessions.
- Keep the notebook visible and editable while making Agent interaction the default work mode.
- Make instrument state, execution progress, failures, and safety status easy to inspect without leaving the app.
- Keep projects, data, audit records, configuration snapshots, and agent history local and reproducible.

## Non-goals for the first release

- Cloud accounts, QDevBot-managed model billing, or telemetry services.
- Team collaboration, real-time co-editing, or cloud project sync.
- Automatic updates, third-party Code - OSS extensions, or an extension marketplace.
- A native Code - OSS notebook implementation that replaces JupyterLab.
- LabVIEW VI startup, editing, or repair. A user may provide a QCoDeS-compatible wrapper for a VI.
- Remote station deployment, SSH setup, or remote lifecycle management.
- Windows ARM64 and WSL support in the first release. Native Windows x64 is in product scope; whether Windows 10 is a supported gate platform remains undecided. (amended 2026-10-07)

## Product model

### Hierarchy

The Project Manager uses this hierarchy:

```text
Project
└── Experiment
    ├── Main notebook
    ├── Session 08 · running
    ├── Session 07 · completed
    └── Session 06 · interrupted
```

- A **Project** is a user-selected local directory and can contain many Experiments.
- An **Experiment** is a named, long-lived experiment record. It has one main notebook, a selected Station configuration snapshot, data, audit records, and many Sessions. Separate measurement days or rounds create separate Experiments.
- A **Session** is one run or resume segment of an Experiment. It records the associated QDevBot Agent session, kernel mode, model, Station health check, audit timeline, and run artifacts.

Desktop creates visible project directories such as `experiments/`, `data/`, and `artifacts/`, plus a hidden `.qdevbot/` metadata directory. A user can open an existing directory as a Project after confirming initialization.

### Station model

A Station Profile is a `station.yaml` configuration that InstrMCP loads. InstrMCP, not the Station file, connects to QCoDeS instruments and QCoDeS-compatible wrappers.

Desktop supports three Station entry points:

1. Import an existing `station.yaml` or InstrMCP configuration.
2. Create a Station through low-risk resource discovery and a driver assistant.
3. Use an included simulated Station for onboarding and automated validation.

The driver assistant enumerates visible VISA, USB, serial, and user-supplied TCP/IP resources. It asks before an identity query and does not send setting, reset, or network-scan commands. Custom QCoDeS drivers belong to the Station, can be reused across Projects, and receive version or hash tracking. The assistant collects device and SDK information, generates or imports a driver for review, produces the Station entry, and runs a read-only connectivity check.

Users may wrap a LabVIEW VI as a QCoDeS-compatible driver. InstrMCP can call that wrapper. Desktop does not start, edit, or repair the VI. Health checks verify that the wrapper loads, its endpoint is reachable, and its declared read-only identity or status query succeeds.

When a user creates an Experiment, they select a Station. Desktop freezes the Station configuration, driver revision, interpreter, dependency set, and InstrMCP endpoint when the first control session starts. An active Experiment cannot apply Station or driver edits in place. A new configuration requires a later Experiment.

## Desktop architecture

QDevBot Desktop forks a stable Code - OSS version under the QDevBot brand. The first release does not track upstream Code - OSS versions and does not allow third-party extensions. It ships a built-in QDevBot Desktop extension.

Desktop starts and supervises a local qdevBot Desktop adapter RPC child process. The adapter extends the existing RPC surface until it exposes the CLI harness semantics needed by Desktop. Desktop must not reimplement slash-command parsing, loop, goal, queue, subagent, session, hook, skill, memory, prompt, or safety behavior.

Desktop also owns the local lifecycle controller. For a local InstrMCP endpoint it starts JupyterLab, creates kernels, binds InstrMCP, checks health, and then connects the Agent. For a remote InstrMCP endpoint it connects and checks health without managing the remote process. Agent code always runs on the user's local machine and reads the local Project and local QDevBot configuration.

InstrMCP binds to `127.0.0.1` by default. A user may explicitly add a remote endpoint with its URL, authentication headers or token, and transport settings. Desktop treats the remote endpoint as user-managed infrastructure and highlights failed health or security checks.

### JupyterLab and runtime lifecycle

Desktop embeds JupyterLab 4.2+ in the right workspace. This preserves instrMCP's existing JupyterLab extension, kernel comm bridge, toolbar, and consent dialogs. Classic Jupyter Notebook is out of scope because it cannot reuse that frontend integration.

Opening a Project starts a Project-scoped JupyterLab Server. The server supports notebook and file tabs for the open Project.

Only one Experiment at a time owns an active **control combination**:

- one QDevBot Agent session;
- one control kernel with the Experiment's main notebook; and
- one InstrMCP control connection.

That control combination owns instrument access. It stays alive while the user closes the window or reads another Experiment. The Project Manager marks its running Session with a green status indicator. Desktop sends notifications for approvals, completion, failures, and safety events.

Users may open historical Experiments and run an additional **analysis kernel**. Desktop warns that another Experiment controls instruments, lets the user suppress the warning for the current Project or session, and starts an analysis kernel only after confirmation. Analysis kernels do not load a Station, QCoDeS instruments, or InstrMCP. They support data analysis and plotting without taking hardware control.

Desktop does not stop a control combination after a period of inactivity. It stops only when the user exits through `/exit`, confirms Stop Experiment, switches the active control Experiment, or closes the Project. The Stop Experiment action lists affected tasks, requests a graceful stop, runs the Station's safety-finalization sequence, then tears down the control combination. Closing a Project with an active control combination must make the same consequence explicit.

## User experience

### Startup and onboarding

Desktop reopens the last Project at launch. If no Project exists, it shows a Welcome page with Open Project, New Project, Import/Create Station, Run Tutorial, and Recent Projects.

First setup uses BYOK. The user selects a supported provider and model, then stores the key in `~/.qdevbot/config/`. Desktop restricts this local configuration directory to the current user and excludes credentials from Projects, notebooks, Station Profiles, logs, and audit records. The app uses the existing QDevBot configuration format for cross-platform portability rather than macOS Keychain.

Desktop manages an isolated Python environment by default. An advanced user may select an existing Conda environment or virtual environment. Station metadata records the environment and dependency versions used for a run.

Desktop recommends, but does not require, a hands-on tutorial. It creates a sample Project and simulated Station, guides the user through an Agent plan, approval, simulated scan, notebook result, and session recovery, then leaves the sample available for reference or deletion. Development and release tests use the supplied QDevBench-style virtual-device pattern, while the public app ships a general-purpose demo without benchmark identifiers or task content.

### Active Experiment workspace

The default workspace follows an Agent-first, Warp-style split:

- A collapsible Project Manager sits at the far left and navigates Project -> Experiment -> Session.
- The Agent remains on the left and occupies the primary work area.
- The right workspace starts with a compact notebook cell flow that shows key cells, run summaries, and outputs.
- Hovering or selecting a notebook card expands full embedded JupyterLab in the same right workspace. The Agent and notebook panels can share the window evenly or use adjustable widths. The Agent stays left and the notebook stays right.
- Other Project files open as tabs in the same right workspace.

Desktop preserves slash command input and completion. It also recreates the CLI/TUI's state presentation for goal, queue, task, subagent, MCP, plan, model, background work, tool detail, context, memory, and workspace state. These panels display status only. Natural-language prompts and slash commands remain the way users invoke Agent and harness behavior. The only direct safety/lifecycle controls are the existing InstrMCP consent dialogs, Stop Experiment, and Emergency Stop.

### Floating observability windows

Desktop includes two first-class floating windows:

- **Instrument List**: read-only display of instruments, connection and health state, key readings and limits, driver information, current-task association, and logs. It does not write instrument parameters.
- **Real-time Measurement Dashboard**: an optional window for live scan progress, channel-over-time cards, two-channel 2D maps, status, and other measurement views. It starts hidden and opens quickly. Its layout belongs to the Experiment and can be saved as a reusable template. The Agent may suggest dashboard cards but does not alter saved layouts without user confirmation.

Desktop keeps the standard Code - OSS integrated terminal as an advanced optional tab. It does not make a terminal part of the default measurement flow.

## Execution, safety, and recovery

Desktop retains QDevBot and InstrMCP's permission model: the Agent plans automatically and execution requires consent. Always Allow grants scope only for the current session. Existing InstrMCP consent dialogs remain in embedded JupyterLab. Desktop mirrors pending approval status in its supervision UI.

Every control-session start or recovery runs a Station health check and reads current instrument state. Desktop passes those results to the Agent as session context. A failed health check permits history viewing and offline analysis but prevents hardware execution.

Every Station declares a safety-finalization sequence. Stop Experiment requests a graceful stop and executes that sequence. The user can explicitly preserve a declared state where the Station supports it. Desktop records the final readbacks.

Emergency Stop remains visible and bypasses Agent and notebook flow. It directly requests the current Station's abort and safety-finalization steps. If a stop or finalization action fails, Desktop enters a safety-state-unknown lock: it names the failed instruments and their last known readings, sends a notification, blocks further hardware writes, and permits reads, logs, and manual recovery work.

If JupyterLab, a kernel, or InstrMCP disconnects, Desktop may reconnect or restart processes. It does not rerun an interrupted cell or repeat a measurement. It performs a new Station check and informs the Agent. If the Agent process crashes, Desktop restores its persistent session and prompts it to continue using the current Station state. New hardware actions still follow the existing consent model.

## Data, audit, and diagnostics

MeasureIt, QDevBot, and InstrMCP outputs use the Project's Experiment/session structure. An external instrument may own its own output path. The Agent may discover, read, or copy such data into the Project; Desktop records the source path and copy time.

Each Experiment stores a structured audit timeline and raw logs. The timeline records Agent plans and recovery, Station checks and snapshots, consent and Always Allow decisions, tool-call summaries, state changes, data sources, stop actions, and safety finalization. The UI shows a concise timeline and exposes raw logs for diagnosis.

Desktop sends no telemetry. It has no support backend. A user can export logs and choose to send them to the project team. When the model provider, network, or Agent is unavailable, Desktop names the problem but still allows local Project browsing, notebook review, data analysis, file access, and terminal use.

## Distribution and update policy

The first release targets macOS and native Windows x64. The current Windows installer remains NO-GO until packaged L4–L7 evidence exists. It ships as an unsigned ordinary application package; code signing is optional and is not a release gate. (amended 2026-10-07) It does not require the user to install Node.js, Python, JupyterLab, or QDevBot manually. Desktop shows managed-runtime setup progress and actionable failure diagnostics.

Desktop does not install updates automatically. It may show a release notice and lets the user choose when to update. A running Experiment or Station environment cannot be upgraded in place.

## Acceptance criteria

### New user

On a clean macOS system, a user installs the app, sets a BYOK provider, runs the simulated tutorial without opening a terminal, and receives a Project with a reproducible Experiment, notebook, data, and audit history.

### Existing laboratory user

A user imports an existing Station or creates one through the assistant, passes the Station health check, creates an Experiment, and completes an approved measurement through the managed Agent, JupyterLab, kernel, and InstrMCP lifecycle.

### Recovery and supervision

Desktop keeps a running Experiment alive while its window closes, reports progress through the Project Manager and notifications, supports historical analysis kernels without hardware control, handles runtime or Agent failure with the defined recovery path, and does not replay interrupted hardware actions.

### Automated validation

The release pipeline runs a simulated-Station E2E covering launch, Project/Experiment/Session creation, CLI/Desktop command parity, health checks, Agent interaction, consented simulated measurement, audit/data creation, background operation, recovery, Stop Experiment, and Emergency Stop behavior. Real-hardware validation remains a separate manual test process.
