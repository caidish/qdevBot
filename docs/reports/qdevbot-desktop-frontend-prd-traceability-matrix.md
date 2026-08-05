# QDevBot Desktop PRD traceability matrix (current)

Date: 2026-08-06 (v7, local automated closure and laboratory handoff)
Scope: current Desktop product against the **real** adapter contract, pinned Code OSS
host and packaged macOS app. No mock-only product behavior is counted as final-product
evidence. Clean-machine, VoiceOver and physical-hardware verdicts remain separate
human gates.

Sources:

- PRD: `docs/superpowers/specs/2026-07-10-qdevbot-desktop-prd.md`
- Protocol: `docs/superpowers/specs/2026-07-10-qdevbot-desktop-two-person-delivery-protocol.md`
- Gap audit: `docs/reports/qdevbot-desktop-frontend-prd-gap-audit.md` (rows = UI-001..UI-043
  in `tests/desktop/release-test-registry.json`). **Note: the audit's "current status"
  column is stale** (baseline "after Kimi S0+S1"); the State column below reflects the
  verified current tree.
- Contract: `src/desktop/contract.ts` (HEAD; includes multi-driver
  assistant, preview/immutable revisions, promotion, driver probe v2, execution
  trust, the durable controlFrontend projection, per-instrument capability
  inspect/review, and the full Tutorial journey during this round).
- Test evidence: `tests/desktop/release-test-registry.json` currently registers
  **50 requirements / 19 suites / 110 files / 86 oracles**. The 2026-08-06 L0-L3
  run passed 456 contract tests, 610 integration tests, 15 Code OSS unit tests,
  204 real-runtime tests, 1 custom-safety test, 5 real device-write-fence tests and
  11 real prepared-Code-OSS Playwright fixtures. A static guard (SRC-GRAPH-1) proves
  the production import graph from `main.tsx` never reaches `transport/mock` or
  `transport/fixtures`.

Status meanings — **Wired**: component calls the real contract and has Vitest/RTL
coverage. **Partial**: thin view or missing required states. **Missing**: no
product implementation. **Blocked**: needs a contract/backend change (listed at end).

| ID | PRD obligation | Page / component | Contract RPCs | Contract events | Tests | State | Round-1 action / outcome |
|---|---|---|---|---|---|---|---|
| UI-001 | Branded pinned Code OSS app | `desktop/shell` (prepare, product.qdevbot.json, UPSTREAM pin) | — | — | SHELL-1..7; WB-FIX-PREP-01; WB-PKG-DOM-01 | Wired; clean-machine evidence pending | The app uses the project-pinned Code OSS 1.96.2 / Electron 32.2.6 tree, not a separate web shell or Hermes Electron. The signed local `.app` and packaged DOM smoke pass; LaunchServices on a disposable clean Mac remains a separate gate. |
| UI-002 | App navigation: Home/Back, Project switch, Close Project, Settings | `App.tsx`, `WorkspaceScreen.tsx` (Home ⌂, CloseProjectDialog 3-option) | `project.close` (confirmStop), `project.open`, `project.recent.list` | `experiment.stopped`, `project.updated` | NAV-2, NAV-3, NAV-4 | Wired | Dialog initial-focus polish added. |
| UI-003 | Launch restore | `App.tsx` boot, `state/persistence.ts` | `project.recent.list`, `project.open` | — | NAV-1 | Wired | — |
| UI-004 | Welcome IA: recents primary, secondary flows, responsive, keyboard | `features/welcome/WelcomeScreen.tsx` | `project.recent.list`, `project.open`, `project.create`, `tutorial.create`, `station.list`, `station.import`, `station.endpoint.add` | — | WEL-1..WEL-11, PICKER-1 | Wired | Station section restructured to three explicit peers. |
| UI-005 | Native path selection | extension host pick routes (`extension/src/webview-router.ts`) | host-routed `pick-directory` / `pick-file` (not adapter RPC) | — | EXT-2, EXT-3, PICKER-1 | Wired | Reused for Station import (driver source staging: paste-based, blocker B-3). |
| UI-006 | Existing-directory initialization confirmation | WelcomeScreen open flow | `project.open` (`initializeIfNeeded`) | — | WEL-5 | Wired | — |
| UI-007 | BYOK first setup (verify/edit/remove/rotate, no echo) | `features/settings/SettingsScreen.tsx` | `config.get`, `config.saveProvider`, `config.verifyProvider`, `config.removeProvider`, `model.list` | — | SET-1, SET-2, SET-4 | Wired | — |
| UI-008 | Managed runtime settings (progress, versions, repair, selection) | `features/settings/RuntimeSetupSection.tsx` | `runtime.managed.status`, `runtime.managed.install`, `runtime.environment.list/probe/select` | `runtime.setup.progress` | RUN-1..RUN-6 | Wired | — |
| UI-009 | InstrMCP runtime settings (endpoint state, tools, param filter) | SettingsScreen InstrMCP section | `instrmcp.config.get`, `instrmcp.tool.setEnabled`, `instrmcp.paramFilter.save` | `desktop.settings.requested` | SET-3, SET-4 | Wired | — |
| UI-010 | Diagnostics / privacy / update settings | SettingsScreen diagnostics section | `diagnostics.summary`, `diagnostics.export` | — | SET-3, SET-5 | Wired | — |
| UI-011 | Station entry choice: three explicit peers | WelcomeScreen station section | `station.list`, `station.import`, `station.assistant.*`, `tutorial.create` (simulator) | — | WEL-8, WEL-10, WEL-11 | **Wired** | Create-with-Assistant (wizard) / Import / Simulated peers shipped; legacy raw-YAML builder collapsed to Advanced. |
| UI-012 | Station Builder / Driver Assistant: discovery, multi-driver attachments, review, capability inspection + exact observed-parameter review, structured YAML preview, immutable revision + promotion + execution trust + separate read-only connectivity | `features/station/`: `StationAssistant.tsx`, `DriverAttachmentPanel.tsx`, `StationModelEditor.tsx`, `CapabilityPanel.tsx`, `StationPreviewPanel.tsx`, `ExecutionTrustDialog.tsx`, `ConnectivityDialog.tsx` | `station.assistant.catalog`, `station.assistant.draft.save/get/list`, `station.assistant.audit.list`, `station.assistant.driver.attachment.stage/detach/list`, `station.assistant.driver.review.confirm`, `station.assistant.driver.capability.inspect/list/get`, `station.assistant.driver.capability.review.confirm`, `station.assistant.profile.preview`, `station.assistant.revision.commit`, `station.revision.list/get/promote`, `station.revision.executionTrust.review/confirm`, `station.driver.probe`, `station.resource.discover`, `station.resource.identityQuery`, `station.connectivity.review/confirm` | — | AST-1..AST-12, FILE-1..4, DISC-1..4, SHA256, CAP-1..11 (+3b), HAPPY-1, PROBE-1..5, TRUST-1..6, CONNECT-1..5 (+2b..2d, +3b), CONNECT-RUN-1..3, CONNECT-RESOURCE-1..2, CONNECT-ADAPTER-1, CONNECT-UI-1..3, SRC-GRAPH-1 + real-adapter **AST-INT / AST-INT-2** | **Wired** | Full wizard: durable draft discovery → draft CAS → main-flow selected-resource identity review/confirm with stale-discovery fencing → multi-driver stage/replace/detach (paste + real File-API `.py` content with attribution/read-error/empty states; zero production fixture imports) → attachment-owned review → structured model → per-instrument capability inspection (sandbox observation; `runtimeVerified:false`/`trustedInventoryCompletion:false`/`complete:false` verbatim, attempts/issues/truncation/failureCode, parameter metadata + hash binding) → explicit per-instrument observed-parameter review (exact inventoryId + sha256 of the canonical suggested paths) gating preview/commit → preview → commit → restart-safe discovery → promote → probe v2 honesty → execution-trust review/confirm with re-promote → separate one-time connectivity review/confirm. A source driver without a declared identity parameter retains the no-driver fixed-VISA `*IDN?` path and duplicate-address ambiguity fails closed. A non-VISA, vendor-specific VISA or installed-package/LabVIEW driver must instead have exactly one immutable identity/status reference whose exact capability was reviewed as gettable, plus current execution authorization and observed probe evidence. The dialog discloses the instrument, endpoint, parameter and that the driver constructor, exact getter, and close/cleanup code execute; callers cannot supply a command, method or parameter, the confirmation is one-shot, revision/runtime are revalidated around a bounded subprocess, and QDevBot requests no setting, reset or network scan. Reload restores only a bounded, revision-and-attachment-bound local model candidate, then accepts capability reviews exclusively after exact backend `list/get` validation; empty/error/runtime drift and late inspect/review/connectivity responses fail closed. |
| UI-013 | Station import (picker, validation, error locations, no bootstrap writes) | WelcomeScreen import + legacy `StationBuilder.tsx` | `station.import`, `station.draft.validate`, `station.create` | — | STA-2, STA-3, STA-INT | Wired | — |
| UI-014 | Station library (search/filter, hashes, type, health/safety/readiness, promotion evidence, probe + trust status) | WelcomeScreen station list + project-free detail (registry summary); health gate in New Experiment dialog (live Project context) | `station.list`, `station.detail.get`, `station.driver.probe`, `station.revision.executionTrust.review/confirm`, `station.health` (request) | `station.health` | WEL-8, WEL-12..15, LIB-1..2, PROBE-1..5, TRUST-1..6, STA-HEALTH-1 | **Wired** | Rows render stationType / controlReadiness / health / safetyLock / short profileHash verbatim, promoted-revision sub-row (providerResolved, per-driver probeStatus with v2 vocabulary not-run/observed/failed/stale — observed never ok-green), execution-trust status with four distinct copies (missing/stale/authorized/bundled-pinned), immutable-snapshot note. Project-free detail labels `registry-summary`, `liveVerified:false`, and no check time without implying live health; the separate `station.health` action requires and sends exact Project context for endpoint/instrument statuses/failures/safetyLock + honest verdict. |
| UI-015 | Project Manager hierarchy w/ running marker | `features/project-manager/ProjectManager.tsx` | `project.open`, `experiment.*`, `session.resume` | `project.updated` | EXP-2, INST-2 | Wired | — |
| UI-016 | Create Experiment (name, notebook, Station, snapshot explanation) | `features/experiment/ExperimentBar.tsx` | `experiment.create`, `station.list` | `project.updated` | EXP-1 | Wired | — |
| UI-017 | Start/resume Session (control/analysis, model/effort, health gate, failed-health offline path) | ExperimentBar, AgentPane resume CTA | `experiment.start`, `session.resume`, `session.stop`, `session.view.get`, `station.health` | `experiment.control.ready`, `experiment.analysis.ready`, `station.health`, `runtime.failed` | EXP-2, EXP-2b, SES-1 | **Wired** | `experiment.analysis.ready` consumed: "Analysis kernel ready · no instrument control" in session strip. |
| UI-018 | Concurrent analysis warning + suppression | Experiment start dialog | `experiment.start` (`confirmConcurrentAnalysis`) | — | EXP-3 | Wired | — |
| UI-019 | Agent-first split workspace, adjustable, collapsible PM | `features/layout/SplitPane.tsx`, `WorkspaceScreen.tsx` | — | — | SPLIT-1..3, NARROW-1..5 | Wired | — |
| UI-020 | Compact notebook cell flow | `features/notebook/NotebookPane.tsx` | `notebook.summary` | — | NB-1 | Wired | — |
| UI-021 | Embedded JupyterLab 4.2+ w/ consent dialogs + attestation-honest control attach | NotebookPane + `transport/laburl.ts` | (JupyterLab URL via `runtime.status` / `desktop.state.get`) | `project.server.ready`, `experiment.control.frontend.required/attested`, `experiment.control.ready` | NB-2, NB-URL-1..7, ATT-1..ATT-8 | **Wired** | Event path + durable `controlFrontend` projection hydrated from `desktop.state.get` on reload/reattach; phase=required auto-expands the exact control notebook via `buildLabFileUrl` (token preserved); iframe load never counts as attested; only same-session/project `frontend.attested` advances; `failed` renders actionable error + retry; no control-ready claim before ready. |
| UI-022 | Project file tabs | NotebookPane file tabs | `project.files.list`, `project.files.read` | — | NB-3 | Wired | — |
| UI-023 | Agent transcript (streaming, persisted history, session switching, clear) | `features/agent/AgentPane.tsx` | `prompt`, `abort`, `complete`, `session.view.get` | `agent.*`, `agent.view.clear` | workspace streaming, EXIT-1, authoritative-session-state | Wired | — |
| UI-024 | Harness state presentation (12 facets, display-only) | AgentPane `HarnessPanel` | `desktop.state.get` | `harness.state`, `approval.pending/resolved` | HAR-1 | **Wired** | All 12 facets (goal/queue/loop/todos/subagents/background/mcp/plan/context/memory/workspace/approval) render-tested with fixture values + summary line. |
| UI-025 | CLI command parity UX (completion, `/exit` guard, settings redirect) | AgentPane composer | `complete`, `prompt` | `experiment.exit.requested`, `desktop.settings.requested` | EXIT-1, workspace completion | Wired | — |
| UI-026 | Instrument List floating window (read-only, health, limits, driver, task, logs) | `features/observability/InstrumentListWindow.tsx` | `desktop.state.get` | `station.health`, `instrument.readings` | INST-1, INST-1b, INST-2, INST-2b, INST-3, D-1, D-3, D-4 | **Wired** | Control-owner + active-task attribution verified (D-3); degraded + stale rendering (D-4); safety-lock exposure via topbar pill + banner + dashboard status (D-1). |
| UI-027 | Measurement Dashboard window | `features/observability/DashboardWindow.tsx`, `DashboardCard.tsx` | `desktop.state.get` | `measurement.progress/series/map`, `instrument.readings` | DASH-1, DASH-2, DASH-2b, DASH-2c, D-1, D-2, D-5 | **Wired** | Safety LOCKED status card (D-1); 256-measurement retention disclosure names the bound (D-2); 512-channel retention disclosure (D-5). |
| UI-028 | Dashboard layout/template (Experiment-scoped, named templates, confirmed overwrite) | DashboardWindow | `dashboard.layout.get/save`, `dashboard.template.list/save/apply` | — | DASH-3, DASH-4 | Wired | — |
| UI-029 | Live readings (timestamps, stale, degraded, truncation disclosure) | InstrumentListWindow + DashboardWindow | `desktop.state.get` (observability snapshot) | `instrument.readings`, `station.health` | INST-1/1b/2b, DASH-2b, D-2, D-4, D-5 | **Wired** | Stale on timeout/disconnect (INST-1b/2b, D-4); series + retention truncation disclosures (DASH-2b, D-2, D-5). |
| UI-030 | Consent mirror (real dialogs live in JupyterLab) | `features/status/ApprovalBanner.tsx` | — | `approval.pending`, `approval.resolved` | NOTIF-1 | Wired | — |
| UI-031 | Stop Experiment (preview tasks, preserve-state when supported, readbacks) | `features/safety/SafetyStrip.tsx` | `experiment.stop.preview`, `experiment.stop` | `experiment.stopped` | EXP-4 | Wired | — |
| UI-032 | Emergency Stop (always visible, distinct, confirm, result) | SafetyStrip | `experiment.emergencyStop` | `safety.locked`, `experiment.stopped` | EXP-5 | Wired | — |
| UI-033 | Safety-state-unknown lock (names, readings, blocks writes, reconcile) | `features/safety/SafetyBanners.tsx` | `safety.status`, `safety.resolve` | `safety.locked`, `safety.resolved` | SAFE-1, D-1 | Wired | D-1 adds dashboard/topbar/owner-strip coherence under lock. |
| UI-034 | Project close/switch consequences | WorkspaceScreen CloseProjectDialog | `project.close` (`confirmStop`) | `experiment.stopped` | NAV-2 | Wired | — |
| UI-035 | Runtime recovery (component banners, recover, fresh health, no-replay) | `features/safety/SafetyBanners.tsx` | `runtime.recover`, `runtime.status` | `runtime.failed`, `runtime.recovered` | REC-1 | Wired | — |
| UI-036 | Background survival + reattach hydration | store boot hydration | `desktop.state.get` | (snapshot) observability revision fencing | PERSIST-*, authoritative-session-state, ATT-5; registered packaged background-survival L5 spec | **Wired; current exact L5 rerun pending** | ATT-5 proves reload mid-attestation rehydrates the exact waiting state + notebook attach. The packaged close/relaunch journey exists, but this matrix does not claim a current exact L5 pass without rerunning that registered suite. |
| UI-037 | Structured audit timeline + raw logs | `features/audit/AuditDataPane.tsx` | `audit.list`, `rawLog.list/read` | `audit.appended` | AUD-1, AUD-2, AUD-3, AUD-5, AUD-7, AUD-INT, AUD-INT-RAW, raw-log-store | **Wired** | Experiment-scoped Agent, InstrMCP, Jupyter, runtime and safety-provider streams are captured at adapter/runtime boundaries, redacted before persistence, bounded, paged in the UI and included in diagnostics export (B-9 resolved). |
| UI-038 | Data/artifact browsing + provenance | AuditDataPane | `data.provenance.list`, `data.external.discover/read/copy`, `data.output.record`, `project.files.list/read` | `data.output.created` | AUD-4, AUD-6 | Wired | — |
| UI-039 | Tutorial journey (guided plan→approval→scan→result→recovery→stop) | WelcomeScreen tutorial row + `features/tutorial/TutorialGuide.tsx` | `tutorial.create`, `tutorial.status`, `tutorial.prompt`, `tutorial.recovery.demonstrate`, `tutorial.delete`, `experiment.start/stop`, `session.resume`, `runtime.recover` | `tutorial.updated`, `desktop.state.get.tutorial`, `experiment.control.ready`, `runtime.failed/recovered`, `experiment.stopped` | TUT-1..TUT-11, WEL-7 | **Wired** | Full authoritative journey: create-or-reopen dedicated sample Project (Skip = zero calls/files); control start gated guided prompt; every step driven by `journey.phase` + `tutorial.updated` + `desktop.state.get` hydration (no local advancement); consent MIRROR-ONLY (no Approve/Allow — user executes `notebook_add_cell`/`notebook_execute_active_cell` in embedded JupyterLab); result-recorded evidence + real Dashboard/Data/Audit/Notebook entries; recovery demonstrate → `runtime.recover` → authoritative recovered → `experiment.stop` → completed; reload/reattach + `session.resume` lineage with stale-segment fencing; Keep sample vs byte-exact-path Delete (`confirmProjectPath`, recoverable `recoveryPath`, verbatim blocking errors). |
| UI-040 | Offline/degraded mode (named failures, local browsing survives) | WorkspaceScreen + store availability | `desktop.state.get` (errors) | `agent.error`, `runtime.failed` | OFF-1, OFF-2, OFF-3 | Wired | — |
| UI-041 | Notifications (approval/progress/failure/safety, deep link) | extension `notifications.ts` + `features/status/Toasts.tsx` | — | `notification`, deep-link routing | NOTIF-1..NOTIF-7 | Wired | Toasts verified `role="status" aria-live="polite"`. |
| UI-042 | Accessibility (keyboard, focus, roles, labels, contrast, live regions, narrow) | all screens | — | — | WEL-3, SPLIT-1/3, NARROW-*, ATT/TRUST dialog tests | **Wired** | Sweep done: dialogs role/aria-label + initial focus (Close Project, /exit, execution trust, wizard confirms), aria-live toasts, focus-visible in neo theme, narrow-mode dialog caps (no horizontal overflow), keyboard-native controls (no invented patterns). |
| UI-043 | Managed-runtime setup / packaging UI | RuntimeSetupSection + shell | `runtime.managed.*` | `runtime.setup.progress` | RUN-*; WB-PKG-DOM-01; L6 preflight | Wired; clean-machine evidence pending | Managed-runtime build inputs are locked, package provenance is fail-closed, the signed local `.app` exists and its packaged DOM smoke passes. L6 correctly remains blocked on disposable clean-session attestation and the 12 unchecked human cases. |

## Delivery slices — all delivered

1. **Matrix (this file)** — v7.
2. **Station Assistant (UI-011/012/014)** — wizard (draft CAS → multi-driver
   attachments via paste + real File-API content → attachment-owned review →
   structured model → per-instrument capability inspect + exact observed-parameter
   review → preview → immutable commit → restart-safe discovery → promote), probe
   v2 honesty, execution trust review/confirm with re-promote, `station.health`
   gate. The driver-staging form now owns selected-resource `*IDN?` review,
   confirmation and immutable evidence attachment without routing users through
   Advanced raw YAML; rediscovery clears old authority and late identity results
   are discarded. Library connectivity scopes a shared driver revision to only
   the unique Station instrument whose address matches its reviewed resource;
   duplicate-address ambiguity still fails before I/O. AST-1..12, FILE-1..4,
   DISC-1..4, SHA256, CAP-1..11, HAPPY-1,
   PROBE-1..5, TRUST-1..6, CONNECT-1..5, CONNECT-RESOURCE-1..2,
   CONNECT-ADAPTER-1, CONNECT-UI-1..2, SRC-GRAPH-1, STA-HEALTH-1,
   AST-INT + AST-INT-2 (real adapter + real sandbox).
3. **Control attestation + analysis (UI-017/021/024/036)** — mock mirrors the real
   required→attested→ready sequence; store consumes events + durable projection
   (reload auto-attaches the exact notebook, token preserved); iframe load never
   attests; failed phase actionable. ATT-1..8, SES-1, HAR-1.
4. **Observability verification (UI-026/027/029/033)** — D-1..D-5 (safety lock,
   256-measurement + 512-channel retention disclosure, control owner + active
   task, degraded + stale).
5. **Polish (UI-002/041/042 + stale comment)** — dialog focus, aria-live verified,
   narrow-safe dialogs, copy corrections (no wording implies review/probe
   authorizes execution).
6. **Tutorial journey (UI-039)** — authoritative phase-driven guide (TUT-1..11):
   create/reopen, gated prompt, mirror-only consent, result evidence entries,
   recovery + stop, reload/resume lineage, byte-exact delete confirmation.
7. **Gates** — L0-L3 passed with the exact counts recorded above. The L6 preflight
   reports 17 of 18 non-paid automated suites ready; the remaining automated gate
   needs a real disposable macOS GUI-session attestation. All 12 human cases remain
   unchecked until people execute them.

## Blockers (contract gaps handed to backend owner)

- **B-1 Station revision promotion — RESOLVED (backend, mid-round).**
  `station.revision.list/get/promote` + promotion evidence + library drivers landed
  and are fully wired.
- **B-2 Durable draft discovery — RESOLVED (backend + frontend).**
  `station.assistant.draft.list` is the primary resume source, including empty,
  error/reconnect, and stale-response handling. Local `lastDraftId` remains only a
  visibly labelled fallback when that ID is not present in the durable listing.
- **B-3 Host `pick-file` returns a path only.** Driver-source staging from disk
  needs file *content* for `station.assistant.driver.attachment.stage.source`.
  Resolved for the wizard: paste + browser File API (`file.text()`) real content.
  `station.import` reads the file backend-side from the native picker path, so it
  is real content too. Remaining optional nicety: extension-side pick-with-content.
- **B-4 Tutorial backend — RESOLVED (backend).** `tutorial.create/status/prompt/
  recovery.demonstrate/delete` + `desktop.state.get.tutorial` + `tutorial.updated`
  landed and are fully wired (UI-039).
- **B-5 Driver probe + execution trust — RESOLVED (backend, mid-round).**
  `station.driver.probe` (v2: observed = staticInspection verified + sandbox
  clean-exit, `trustedImportCompletion: false`) and
  `station.revision.executionTrust.review/confirm` (explicit per-revision
  authorization, promotion v2) landed and are fully wired with the mandated
  honesty semantics (observed never green/ready; authorization always explicit;
  provider-unresolved never control-ready).
- **B-6 Durable capability recovery — RESOLVED (backend + frontend).**
  `station.assistant.driver.capability.list/get` restores only records whose draft
  revision, model hash, driver source/review, attachment, and runtime bindings pass
  exact validation. Empty/error/mismatch/runtime drift accepts no authority and
  requires fresh inspection (CAP-6/8/9).
- **B-8 Project-free Station detail — RESOLVED (backend + frontend).**
  `station.detail.get` supplies an explicitly non-live registry summary on Welcome.
  The UI keeps it visually and semantically separate from live `station.health`,
  which still requires a Project and is invoked with exact Project context
  (WEL-12..15, STA-HEALTH-1).
- **B-9 Experiment raw logs — RESOLVED (backend + frontend).** Project-owned,
  Experiment-scoped Agent, InstrMCP, Jupyter, runtime and safety-provider JSONL
  streams are redacted before durable append, bounded and protected against
  path/link escape. `rawLog.list/read` exposes validated pagination to the
  selected Experiment, the Audit & Data UI renders the same redacted evidence,
  and diagnostics export includes those streams.

Still open after local automation: disposable clean-macOS installation and
LaunchServices activation, a current exact L5 packaged background-survival rerun,
VoiceOver/manual UX checks, and the physical-hardware procedure in
`docs/qdevbot-desktop-lab-acceptance-handbook.zh-CN.md`. Paid-model tests require
separate explicit authorization and are not implied by this matrix.
