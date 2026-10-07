# QDevBot Desktop backend PRD traceability audit

Date: 2026-07-29

This is a fail-closed implementation ledger for the Desktop backend and integration boundary. It does not count a type, mock, planned test, or happy-path unit test as product completion. A row passes only when its source behavior, real wiring, negative oracle, persistence/audit behavior, and applicable end-to-end path all pass.

## Evidence classes

- **PRD**: `docs/superpowers/specs/2026-07-10-qdevbot-desktop-prd.md`.
- **Protocol**: the approved two-person delivery contract and versioned adapter/lifecycle boundary.
- **CLI**: current qdevbot CLI/TUI source and direct parity audit, not a rewritten Desktop approximation.
- **InstrMCP**: `/Users/andrewwayne/instrMCP` at fetched revision `7f5d8544dc107da995e0f99f78b19083dd005f49` plus its tests.
- **QCoDeS**: the selected interpreter's QCoDeS 0.56.0 source and installed station JSON schema, supplemented by official QCoDeS documentation.
- **Desktop-owned**: a new contract required by the PRD but not supplied upstream. It must be explicitly named as QDevBot-owned, justified, versioned, and tested; it must not masquerade as InstrMCP or QCoDeS behavior.

## Release ledger

| ID | Backend product obligation | Source | Current evidence | Current result | Pass gate |
|---|---|---|---|---|---|
| BE-01 | Versioned local adapter RPC and stdio child | Protocol | Typed envelopes, standalone JSONL server, concurrent abort tests | Partial | Packaged built-in extension must spawn the real child, reject malformed/version-mismatched traffic, survive/reap it, and preserve request correlation. |
| BE-02 | Existing Agent/harness semantics, not a Desktop rewrite | PRD, CLI | Real `createQdevBotSession`, shared command executor, event normalization | Partial | Full command/input/completion/state/error parity against CLI oracles, including `/instrmcp-config`, profiles, loop/goal abort and guarded `/exit`. |
| BE-03 | Durable Agent Session resume with current Station state and no replay | PRD, Protocol | Persistent session reference and continuation prompt exist | Partial | Kill/restart real Agent, attest exactly-once continuation context, no interrupted cell/tool/hardware replay, and renewed consent. |
| BE-04 | Project/Experiment/Session filesystem hierarchy | PRD | Project store creates visible and hidden directories and metadata | Partial | Invalid/path-race/crash recovery, migration, duplicate names, multiple Sessions, external edits and clean reopen pass real filesystem tests. |
| BE-05 | Reopen last Project and unavailable fallback | PRD | Recent-project registry exists | Partial | Packaged launch/relaunch uses it; unavailable/corrupt/permission-denied paths fall back without losing recents. |
| BE-06 | BYOK using existing qdevbot config format with private permissions | PRD, CLI | Provider save/get and redaction helpers exist | Partial | Verify/edit/remove/rotate, provider/model discovery, 0600/0700 permissions, concurrent writes, no secret in every serialization/log/UI/export/error path. |
| BE-07 | Managed isolated Python runtime | PRD | An existing local Conda interpreter can be selected by environment variable | Missing | Bundled clean-machine setup, atomic/resumable install, progress, version lock, repair/rollback and no in-place upgrade while active. |
| BE-08 | Advanced Conda/venv selection | PRD | Config response has an environment-shaped field | Missing | Discovery/native selection, interpreter capability probe, persisted selection, dependency/version diagnostics and safe repair. |
| BE-09 | Import real `station.yaml` or InstrMCP configuration | PRD, InstrMCP, QCoDeS | Registry copy/snapshot and draft validator are in progress | Red | Native import must use real QCoDeS schema and driver resolution, companion Desktop safety contract, zero instrument construction/write before consent, precise errors, atomic persistence and traversal/race rejection. |
| BE-10 | Low-risk resource discovery | PRD | No implementation | Missing | VISA/USB/serial plus user-supplied TCP only; no network scan; operation ledger proves no setting/reset; identity query is separately consented. |
| BE-11 | Driver assistant, import/generation/review and LabVIEW wrapper metadata | PRD, QCoDeS | InstrMCP example/catalog provenance contract is in progress | Missing | Exact source-versioned QCoDeS fields, SDK/device evidence, generated/imported driver review, syntax/import tests in selected environment, revision/hash tracking and no fabricated API. |
| BE-12 | Station library and cross-Project driver reuse | PRD | Global registry with hashes exists | Partial | Environment/dependencies/driver tree/type/security/safety metadata, version history, concurrent registry writes and reuse across Projects with independent snapshots. |
| BE-13 | Freeze Station config, driver revision, interpreter, dependencies and endpoint on first control start | PRD | Profile/interpreter/dependencies/endpoint snapshot exists | Partial | Include driver sources and hashes, QCoDeS/InstrMCP/schema versions, safety contract, immutable content-addressed snapshot, edit-race protection and active Experiment mutation rejection. |
| BE-14 | Project-scoped JupyterLab 4.2+ server | PRD | Real tokenized loopback JupyterLab startup and Sessions API test pass locally | Partial | Exact supported version attestation, bundled runtime, origin/CSP integration with Code OSS, restart supervision, multi-project boundary and no token leakage. |
| BE-15 | Control kernel loads frozen Station, InstrMCP and Agent only after health | PRD, InstrMCP, QCoDeS | Generated kernelspec/startup and real InstrMCP connection pass a local smoke | Partial | Remove swallowed startup errors, attest exact modules/files/revisions/binding, verify all instruments and declared readbacks, and block Agent hardware capability until health succeeds. |
| BE-16 | Analysis kernel has no Station/QCoDeS instrument/InstrMCP control | PRD | Separate analysis kernelspec exists | Red | Patch/verify InstrMCP JupyterLab auto-attach behavior, attest process env/modules/comms/ports/tools and operation ledger, and prove data analysis still works concurrently. |
| BE-17 | Station health at every start/recovery with current state | PRD, InstrMCP | Server/kernel/binding/QCoDeS info checks exist | Partial | Validate exact InstrMCP response schema/version, declared identity consent, fresh required readbacks and limits, failed-instrument attribution, timestamps and hardware-write blocking. |
| BE-18 | Existing InstrMCP consent and session-scoped Always Allow | PRD, InstrMCP | Unsafe-not-dangerous startup retains current consent UI for supported tools | Partial | Audit actual tool coverage, bind decisions to operation/session identity, mirror pending/resolved state, forbid bypass/dangerous mode, reset scope on new Session and E2E approve/deny. |
| BE-19 | Instrument readings, limits, health, driver/task/log stream | PRD | Health and typed live event shapes exist | Partial | Real timed stream from simulator and running measurement, source/timestamp/stale/backpressure semantics, read-only authorization and disconnect/recovery behavior. |
| BE-20 | Dashboard live progress/series/2D/status data and layouts | PRD | Typed events and per-Experiment layout persistence exist | Partial | Real measurement producer wiring, ordering/backpressure/snapshot restore, corrupt/oversized data handling, template confirmation and no Agent mutation of saved layouts. |
| BE-21 | Graceful Stop with affected tasks, Station finalization and final readbacks | PRD | Supervisor state machine and preview shape exist; real driver throws | Red | QDevBot-owned Station safety contract must be approved and executable through a proven control path; ordered stop/finalization/readbacks/audit and partial-failure semantics pass real simulator E2E. |
| BE-22 | Emergency Stop bypasses Agent and notebook | PRD | Supervisor method exists; real driver throws | Red | Independent callable abort path, latency bound, queued-write cancellation, finalization/readbacks and behavior under hung Agent/kernel/InstrMCP are proven with failure injection. |
| BE-23 | Safety-state-unknown lock | PRD | In-memory lock exists in supervisor unit tests | Partial | Persist across app/process restart, name failed instruments/last readings, block every write path, allow reads/logs/manual recovery, notify user and clear only after explicit verified recovery. |
| BE-24 | Control stays alive while window closes or history is viewed | PRD | No packaged host/process ownership proof | Missing | Extension/window disposal must not own the supervisor lifetime; relaunch/reattach, notification and active marker pass packaged-app E2E. |
| BE-25 | Recovery without replay | PRD | Kernel restart, fresh health and Agent continuation paths exist | Partial | Component-specific failure detection, bounded reconnect/restart, no replay ledger, old-child fencing, persistent safety lock and actual Jupyter/InstrMCP/Agent crash tests. |
| BE-26 | Structured audit timeline and raw logs | PRD | Per-Experiment append-only JSONL audit helper exists | Partial | All required categories, causal/order IDs, consent and safety evidence, crash-safe writes, filtering, raw-log links, redaction and export validation. |
| BE-27 | Data/artifact provenance | PRD | Project directories and file listing exist | Partial | MeasureIt/QDevBot/InstrMCP output correlation, checksums, external source path/copy time, session ownership, interrupted writes and safe browsing/export. |
| BE-28 | Diagnostics/log export, privacy and offline degradation | PRD | Error envelopes and local logs exist | Missing | User-triggered redacted export, component/version inventory, no telemetry/outbound surprises, model/network/Agent outage with continued local notebook/data/file/terminal use. |
| BE-29 | Notifications and deep-link recovery | PRD | Event types only | Missing | Native notification delivery for approvals/completion/failure/safety, no secret content, click returns to the correct Project/Experiment/Session. |
| BE-30 | macOS package and runtime inventory | PRD | No release package | Missing | Unsigned ordinary app on a clean macOS machine, no external Node/Python install, deterministic pinned inventory, install/launch/quarantine diagnostics. |
| BE-31 | Runtime and source attestation | PRD reproducibility | Some profile/dependency hashes exist | Partial | Adapter binary hash, Code OSS revision, Python/Jupyter/kernel, InstrMCP/QCoDeS files+versions, Station/driver/safety hashes and endpoint identity stored for every control Session. |
| BE-32 | Automated and paid release journeys | PRD | Unit/focused runtime tests only | Missing | Built app + simulator E2E covers all acceptance paths, followed by paid `gpt-5.6-terra` `xhigh` tests using `.env` without credential disclosure; real hardware stays manual. |

No row currently qualifies as release PASS.

## Station contract ownership decision required

QCoDeS 0.56.0 owns the `station.yaml` schema and load semantics. InstrMCP revision `7f5d854...` supplies the repository's canonical example and driver registry. Neither source defines the PRD's safety-finalization, abort, preserve-state or final-readback declaration format.

Therefore any companion safety document is a **QDevBot Desktop-owned contract**, not an InstrMCP/QCoDeS schema. Before implementation is accepted it needs:

1. a versioned written schema and explicit mapping from each field to a PRD behavior;
2. an execution architecture that can actually bypass Agent/notebook and defines what happens when the kernel or InstrMCP is unavailable;
3. driver capability validation rather than trusting a declarative `outOfBand: true` claim;
4. content-addressed freezing with Station/driver/environment/endpoint identity;
5. simulator positive, partial-failure, timeout, stale-command and restart tests;
6. a manual real-hardware protocol with device-owner supplied safe bounds.

Until those gates pass, Station draft/create and Stop/Emergency Stop remain red regardless of whether UI controls or RPC methods exist.
