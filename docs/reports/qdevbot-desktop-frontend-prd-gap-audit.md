# QDevBot Desktop frontend PRD gap audit

Date: 2026-07-29
Baseline audited: `desktop/webview` after Kimi S0+S1

## Verdict

The current webview is a useful typed-transport prototype, not a PRD-complete
frontend. Passing its 30 tests does not establish PRD coverage because most PRD
surfaces have no component or test. It is not accepted as an application UI.

Status meanings:

- **Present**: implemented and wired to the real Desktop contract.
- **Partial**: a thin view exists but omits required behavior.
- **Missing**: no product implementation.

## Complete surface audit

| PRD surface | Current status | Required release behavior / acceptance |
|---|---|---|
| QDevBot-branded Code OSS app | Missing | Pinned stable Code OSS fork, product branding, built-in extension, no marketplace/third-party extensions, standard terminal only as optional advanced tab |
| App navigation | Missing | Persistent Home/Back, Project switcher, Close Project and Settings navigation; returning while control runs offers keep-running/stop/cancel with explicit consequences; navigation never strands the user |
| Launch restore | Missing | Reopen last available Project; fall back to modern Welcome with clear recovery when path/runtime is unavailable |
| Welcome information architecture | Partial, rejected | Modern minimal Neo layout; Recent Projects is the primary fast path; Open/New/Tutorial/Station are clear secondary flows rather than a long stack of engineering forms/tables; responsive, keyboard reachable, strong empty/error/loading states |
| Native path selection | Missing | macOS/Code OSS open/save directory and file pickers; typed absolute paths may remain an advanced fallback, not the default UX |
| Existing-directory initialization | Missing | Detect uninitialized/non-empty directory, explain visible and hidden files to be created, require explicit confirmation, preserve existing contents |
| BYOK first setup | Partial | Provider/model/key/effort with verification, edit/remove/rotate flows and portable config interop; credentials never echoed or leaked |
| Managed runtime settings | Display-only | Install/setup progress, versions, health, repair and actionable failure details; select managed/Conda/venv; changing an active Experiment environment is blocked |
| InstrMCP/runtime settings | Missing | Local/remote endpoint state, transport/security diagnostics and selected environment; no credential display; advanced, not required in normal flow |
| Diagnostics/privacy/update settings | Missing | Raw-log/export controls, no-telemetry statement, release notice/manual update status, runtime identity; no in-place update of running environment |
| Station entry choice | Partial, rejected | Three explicit peers: Import Station, Create with Assistant, Included Simulator/Tutorial; remote endpoint is advanced infrastructure, not a substitute for assistant creation |
| Station Builder / driver assistant | Missing | Low-risk VISA/USB/serial/user TCP resource discovery; ask before identity; no setting/reset/network scan; collect SDK/device info; generate/import driver for review; Station YAML plus separate safety manifest preview; static validation; confirm save; global cross-Project reuse and version/hash display |
| Station import | Thin partial | Native file picker, InstrMCP config support, schema/driver/safety validation, clear error locations, companion manifest, no bootstrap writes |
| Station library | Thin partial | Search/filter, driver revision/hash/environment/dependencies, local/remote/simulated type, health/security/safety status, reuse and immutable snapshot explanation |
| Project Manager hierarchy | Partial | Project → Experiment → notebook + Sessions with running/completed/interrupted indicators, selected Station snapshot, data/audit artifacts, persistent running control marker and navigation across history |
| Create Experiment | Missing | Name/main notebook/Station selection, Station snapshot explanation, control vs analysis intent, errors, immediate selection; cannot mutate frozen Station in place |
| Start/resume Session | Missing in UI | Control/analysis choice, model/effort, health gate, persistent resume, exact runtime states, failed-health offline-analysis path |
| Concurrent analysis warning | Missing | Warn when another Experiment controls instruments; confirmation plus session/Project suppression; analysis kernel attested to have no Station/QCoDeS/InstrMCP |
| Agent-first split workspace | Partial | Adjustable Agent-left/notebook-right widths, collapsible Project Manager, responsive layout; state survives navigation/window close |
| Compact notebook cell flow | Missing | Key cells, execution status, summaries and outputs; selecting/hovering expands full JupyterLab; current cell and Agent edits stay synchronized |
| Embedded JupyterLab 4.2+ | Missing | Real embedded JupyterLab with file/notebook tabs, InstrMCP toolbar, active-cell comm bridge and consent dialogs; never a placeholder or native notebook replacement |
| Project file tabs | Missing | Browse/open local Project files in right workspace; external source discovery/read/copy shows source and copy time |
| Agent transcript | Partial | Streaming text/thinking/tool detail is present; still needs persisted history/session switching, clear-event consumption, stopped/recovered state, large-output/error UX |
| Harness state presentation | Partial | Goal, queue, todo/task, subagent, MCP, plan, model, background, tool detail, context, memory and workspace each have inspectable status—not a single compressed strip; display-only per PRD |
| CLI command parity UX | Partial | Complete shared registry/semantics, completion, loop/goal abort, Agent-approved `/exit`, `/instrmcp-config`, exact errors; see CLI parity audit |
| Instrument List floating window | Missing | First-class float/move/resize/minimize window; instruments, connection/health, key live readings and limits, driver/version, task association and logs; strictly read-only |
| Measurement Dashboard floating window | Missing | Starts hidden, opens quickly; float/move/resize/minimize; progress, channel-time, 2D map, status and reading cards; real event updates; Agent suggestions require confirmation |
| Dashboard layout/template | Backend only | Experiment-isolated get/save, named layouts, reusable templates, restore on reopen, no silent Agent mutation |
| Live readings | Missing | Continuous instrument readings with timestamps/source/stale/health/limits; degraded/failure visualization; not a one-time health string |
| Consent | Missing | Real InstrMCP dialog inside JupyterLab is the only normal execution grant; Desktop only mirrors pending/session-scoped Always Allow status and notifications |
| Stop Experiment | Missing | Always visible for active control; preview affected tasks; graceful stop; preserve-declared-state only when supported; final readbacks and audit result |
| Emergency Stop | Missing | Always visible and visually distinct; bypass Agent/notebook; confirm semantics appropriate to urgency; abort/finalization/readback result |
| Safety-state-unknown lock | Missing | Names failed instruments and last readings, sends notification, blocks writes, permits reads/logs/manual recovery; prominent until explicitly reconciled |
| Project close/switch consequences | Missing | Active-control consequence dialog invokes same Stop lifecycle or leaves it running where allowed; no implicit disposal |
| Runtime recovery | Missing | Component-specific Jupyter/kernel/InstrMCP/Agent failure banners, retry/recover, fresh health, persistent Agent continuation, explicit no-replay status |
| Background survival | Missing | Running Experiment survives main window close; Project Manager and macOS notifications report approvals/progress/completion/failure/safety |
| Structured audit timeline | Missing | Concise, filterable Agent/Station/consent/tool/state/data/stop/recovery/finalization timeline plus raw logs |
| Data/artifact browsing | Missing | Experiment/session data and artifacts, plots, source provenance and external copy time; stays usable offline |
| Tutorial journey | Backend create only | Guided plan → approval → simulated scan → notebook result → dashboard/data/audit → recovery → stop; no terminal; reusable sample remains afterward |
| Offline/degraded mode | Missing | Provider/network/Agent failures are named while Project browsing, notebook/data analysis, files and terminal remain usable |
| Notifications | Toast prototype only | Approval, progress/background completion, failure, recovery and safety; native notification path when window is closed; deep-link to Experiment |
| Accessibility | Mostly missing | Full keyboard navigation, visible focus, semantic dialog/window roles, labels, contrast, reduced motion, zoom/responsive layouts and screen-reader live regions |
| Managed-runtime setup / packaging UI | Missing | First launch without Node/Python/Jupyter installed, progress and remediation, runtime identity, clean `.app` entry and diagnostics |

## Current component evidence

- `WorkspaceScreen.tsx` explicitly contains a placeholder: “Notebook and file tabs
  open here once ...”. There is no notebook/file implementation.
- `App.tsx` has only three screens and no workspace-to-home navigation.
- `SettingsScreen.tsx` only edits model providers; Python environment is text.
- `WelcomeScreen.tsx` presents a long stack of raw path forms and a Station table;
  there is no native picker, initialization confirmation or assistant creation.
- No component exists for dashboard, Instrument List, JupyterLab, Experiment
  creation/start/resume, safety controls, audit, data, recovery or lifecycle dialogs.
- `DesktopStore` consumes only Agent/harness/basic runtime notifications. It does
  not consume measurement, readings, approval, stop, safety or clear/exit events.

## Corrected delivery gates

1. Every row above must be **Present**, or have an explicit PRD-backed exclusion.
2. Component tests must be derived from this matrix, not from existing components.
3. Real adapter integration must prove all state-changing UI calls; mock-only tests
   are non-gating.
4. Playwright must exercise the Code OSS application and embedded JupyterLab, not
   only the Vite dev page.
5. Visual acceptance includes Welcome, empty/loading/error states, active control,
   dashboard/readings, safety lock and Settings at normal and compact widths.
6. Kimi may report a slice complete, but must not report “frontend complete” until
   this matrix and the full PRD traceability audit are green.
