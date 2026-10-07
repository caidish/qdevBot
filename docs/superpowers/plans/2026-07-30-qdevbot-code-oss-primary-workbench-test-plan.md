# QDevBot Code OSS primary Workbench test plan

Date: 2026-07-30

Status: approved and authoritative

Authority:

- `docs/superpowers/specs/2026-07-10-qdevbot-desktop-prd.md`
- `docs/superpowers/specs/2026-07-10-qdevbot-desktop-two-person-delivery-protocol.md`
- the independently reviewed Code OSS primary-Workbench design approved on 2026-07-30

This plan replaces every `WebviewPanel` topology, frame, activation, restore, and
release-evidence assertion in
`docs/superpowers/plans/2026-07-29-qdevbot-desktop-complete-test-plan.md`. The
older plan remains authoritative for PRD feature intent where it does not
conflict with this document. The product is not accepted until the registry and
tests implement this plan and a real packaged application satisfies its gates.

## 1. Release claim

QDevBot Desktop is a first-class QDevBot product built on a pinned Code OSS
runtime. Code OSS supplies the application window, services, process model,
integrated terminal, native dialogs, URL handling, and an internal webview
primitive. It must not present the stock editor Workbench with QDevBot opened as
an editor tab, panel, view, Activity Bar container, or restored `WebviewPanel`.

The normal product surface is a QDevBot-owned body-level host. That host mounts
exactly one internal `IWebviewElement` containing the existing React WebApp.
Stock Monaco Workbench UI is hidden and inert except for the deliberately
exposed real integrated Terminal in Advanced Terminal mode.

A release claim requires all of the following:

1. source and unit contracts for the patch queue, host, bridge, security, and
   lifecycle boundaries;
2. tests against the real prepared Code OSS 1.96.2 source, not only a miniature
   fake upstream tree;
3. native tests against the executable inside the packaged `.app`;
4. a real packaged simulated-Station journey through Agent, managed JupyterLab,
   the InstrMCP Jupyter extension and consent flow, QCoDeS, data, audit,
   observability, recovery, Stop, and Emergency Stop;
5. an opt-in paid packaged journey using exactly `gpt-5.6-terra` with `xhigh`
   reasoning effort; and
6. the focused clean-Mac, VoiceOver, and real-hardware manual gates that cannot
   honestly be established by the simulator.

`desktop/webview/dev.html`, a Vite server, React component tests, mock transport,
fixture transport, fake adapter, tiny fake Code OSS tarball, and product-authored
pass response are useful development evidence. None can close a packaged
product requirement.

## 2. Target architecture

### 2.1 Process and ownership topology

```text
QDevBot Desktop Electron main process
├─ pinned Code OSS application/window lifecycle
├─ QDevbotSupervisorMain
│  └─ attested private supervisor/adapter transport
├─ QdevbotSafetyMain
│  └─ authoritative status, Stop, Emergency Stop, and operation ledger
└─ QdevbotBackgroundNotifications
   └─ native notifications and activation deep links

Code OSS Workbench renderer
├─ QdevbotWorkbenchHost (the primary product surface)
│  ├─ branded skeleton/fatal recovery
│  ├─ navigation and native outer safety chrome
│  ├─ native picker and URL/deep-link clients
│  ├─ Advanced Terminal mode controller
│  └─ exactly one internal IWebviewElement
│     └─ QDevBot React WebApp
│        └─ attested loopback JupyterLab iframe when expanded
└─ .monaco-workbench
   └─ hidden/inert normally; Terminal part only in Advanced Terminal mode

Built-in QDevBot extension host
└─ command-only workbench router
   ├─ qdevbot.internal.attach
   ├─ qdevbot.internal.request
   └─ qdevbot.internal.detach
```

The extension does not create or restore a `WebviewPanel`, register an Activity
Bar launcher, own native pickers, own background notifications, or own the
authoritative safety path. The outer host does not reimplement QDevBot harness
semantics. Natural-language and slash-command input still cross the versioned
adapter boundary unchanged.

### 2.2 Authoritative DOM

```text
body
├─ main#qdevbot-primary-workbench
│  [data-qdevbot-primary-workbench="true"]
│  [data-qdevbot-state="skeleton|live|fatal|terminal"]
│  ├─ [data-qdevbot-safety-chrome]
│  ├─ [data-qdevbot-primary-content]
│  └─ [data-qdevbot-webview-mount]
│     └─ iframe.webview
└─ .monaco-workbench
```

`#qdevbot-primary-workbench` is unique and is a direct `body` child. The mount
slot is a distinct child. `IWebviewElement.mountTo(slot, targetWindow)` must
never receive the outer root: upstream `WebviewElement.mountTo` overwrites the
mount element's `id` for `aria-flow` before appending its iframe. Tests therefore
address the slot by `data-qdevbot-webview-mount`, and prove that the outer root's
ID and data attributes remain unchanged.

Normal-mode invariants:

- exactly one primary root, mount slot, QDevBot iframe, bridge attachment, and
  router exist;
- the QDevBot iframe is outside `.monaco-workbench`, editor parts, panel parts,
  and view containers;
- no QDevBot editor tab, welcome editor, Activity Bar item, panel, view, or
  restored editor input exists; and
- `.monaco-workbench` is hidden, inert, `aria-hidden`, absent from the
  accessibility tree, and unable to receive focus.

## 3. Pinned Code OSS base and twenty-three-patch queue

### 3.1 Immutable upstream identity

| Field | Required value |
|---|---|
| Repository | `https://github.com/microsoft/vscode` |
| Tag | `1.96.2` |
| Commit | `fabdb6a30b49f79a7aba0f2ad9df9b399473380f` |
| Tarball SHA-256 | `46790eff5703631c19a56f28b0d67bb93fdd562b520c8863f862e1d80ffabfac` |
| Electron | `32.2.6` |
| Chromium family | 128 |

### 3.2 Audited upstream anchors

The preparation and source tests use exact file hashes, named symbols, and
local structural context. Line numbers are diagnostic only.

| Upstream anchor | SHA-256 before new patches | Required use |
|---|---|---|
| `src/main.ts` pristine tarball | `9e45fbaa19280f73025937f8a7a7ba2816842322d83b31c56bb98dbd98307ef0` | CLI/static-argument lockdown anchor |
| `src/main.ts` after current patches 0001-0004 | `6468f63146351beeef5b77d77f04fc80aa99c3dc540dc7e39b532407af4a1c10` | preimage for patch 0005 |
| `src/vs/code/electron-main/app.ts` | `ffd3836513ccba4858380e45ab96cf9cc4b34756e5349b981eef1b990b03c166` | `CodeApplication.registerListeners`, URL IPC registration, and `openFirstWindow` |
| `src/vs/code/electron-sandbox/workbench/workbench.ts` | `d214378a2603814a4bc5374e103a85e48589e83ab936ee367fe2b667162c85f4` | earliest branded skeleton; no stock splash frame |
| `src/vs/workbench/electron-sandbox/desktop.main.ts` | `993c8116eedc9159d1e2af251b8372f6529efa65c4da15596b6968b0150bf1fe` | `DesktopMain.open`, `Workbench` construction, `workbench.startup()`, and `NativeWindow` creation |
| `src/vs/workbench/electron-sandbox/window.ts` | `b4dbc20694e8f6f81454298dd83ccb55a9a986d908a5d075a380e68e1a240ad3` | `NativeWindow` lifecycle |
| `src/vs/workbench/browser/workbench.ts` | `6a393f9f7b66145c8259b150c31b4968a0ff032fd95098f39e2677eb0b4a64cb` | `Workbench.startup()` behavior |
| `src/vs/workbench/contrib/webview/browser/webview.ts` | `7f5317613d3d594ce2e78cb4a7aa9aa287b77281232acd4192af58ccf92bdddb` | `IWebviewService.createWebviewElement` and `IWebviewElement.mountTo` |
| `src/vs/workbench/contrib/webview/browser/webviewElement.ts` | `1e65f73471e55b58887f1f47f0ae36dfd30ac7fd0d78bc0c5ac4f51da945f9d4` | `WebviewElement.mountTo`, content options, message origin, and iframe sandbox |
| `src/vs/platform/dialogs/common/dialogs.ts` | `ae977d55f73758c52e4cba2350c1d174972590f7597a72944c274fe3121a5617` | `IFileDialogService` contract |
| `src/vs/workbench/services/dialogs/electron-sandbox/fileDialogService.ts` | `1ee803c8c043eae860055f6af0326474b88cdbe4b2bc23d8daf534161cf9ff27` | real native `showOpenDialog` implementation |
| `src/vs/platform/url/common/url.ts` | `b4a5fa113eceefe1c4049df70f0390776622178c17fac6dfd216f3b0308d0616` | `IURLHandler` and `IURLService.registerHandler` |

Additional fixed anchor: `src/vs/workbench/contrib/webview/browser/pre/index.html`
creates `_defaultStyles`, injects it into inner content, and derives the iframe
sandbox from `allowForms`. Patch and fixture tests must cover this exact behavior.

### 3.3 Patch queue and ownership

`desktop/shell/patches/series` contains exactly these entries in order:

1. `0001-qdevbot-build-info.patch`
   - adds only the QDevBot build provenance marker;
2. `0002-qdevbot-extension-policy.patch`
   - locks user/extension-development command-line mutation paths;
3. `0003-qdevbot-extension-mutation-lockdown.patch`
   - rejects extension install/uninstall/profile mutation in common and Node
     extension-management services;
4. `0004-qdevbot-vscode-type-resolution.patch`
   - pins the built-in extension's VS Code declaration resolution;
5. `0005-qdevbot-primary-workbench.patch`
   - adds `qdevbotWorkbenchHost.ts` and its CSS;
   - adds the synchronous branded skeleton and fatal recovery surface;
   - mounts one internal `IWebviewElement` at the body-level slot;
   - adds the main-process supervisor/safety channel and outer safety chrome;
   - installs the QDevBot native menu, startup-argument sanitization, native
     picker client, URL handler, restore migration, stock-chrome suppression,
     Advanced Terminal controller, and CSP nonce propagation for upstream
     `_defaultStyles`;
6. `0006-qdevbot-background-notifications.patch`
   - adds the Electron-main background notification subscriber over the same
     attested supervisor boundary;
   - routes notification activation through the QDevBot URL/deep-link handler
     and reopens a window without depending on an iframe or extension host.

Patch application is fail-closed:

- `patch -p1 --fuzz=0` or an equivalent zero-fuzz implementation is required;
- any offset, fuzz, rejected hunk, unlisted patch, missing preimage hash, or
  unexpected modified file fails preparation;
- every existing modified file has a per-patch preimage and postimage hash;
- every new file has a final hash;
- the stamp records the twenty-three-entry series, patch hashes, per-file hashes,
  product overlay hash, and final prepared-tree hash; and
- package integrity records the prepared source, compiled primary host,
  main-process safety/notification modules, WebApp, extension, adapter, and
  managed-runtime hashes.

## 4. Product boundaries

### 4.1 Internal webview, not WebviewPanel

The source-owned QDevBot contribution calls `createWebviewElement` exactly once
and `createWebviewOverlay` zero times. QDevBot production code must not import,
construct, register, serialize, or restore any of:

- `WebviewInput`;
- `LazilyResolvedWebviewEditorInput`;
- `IWebviewWorkbenchService` or `openWebview`;
- QDevBot `EditorInput`, editor pane, serializer, view, or panel registrations;
- `vscode.window.createWebviewPanel`; or
- `registerWebviewPanelSerializer`.

The negative source scan is limited to QDevBot contribution and extension code;
it must not reject upstream Code OSS's legitimate generic WebviewPanel support.

### 4.2 Command bridge

The built-in extension becomes a command-only router. Each window receives a
256-bit random, host-only capability. WebApp messages never contain it; the
outer host adds it when calling internal commands. It rotates on WebApp reload,
webview renderer crash, and extension-host recovery. Rotation rejects old
pending requests and old tokens.

Bridge limits:

- request envelope at most 1 MiB;
- response or event envelope at most 8 MiB;
- at most 64 in-flight requests per window;
- correlation IDs are 1-128 ASCII characters and unique while in flight;
- payloads are plain JSON with bounded depth/node counts and prototype/cycle
  rejection;
- responses must match window, generation, method, and correlation ID;
- immediate safety, approval, and runtime-failure events are delivered before
  observation batches;
- observations use bounded batching/backpressure; and
- live priority-event latency is p95 at most 250 ms and maximum 500 ms in the
  packaged app.

The capability must not appear in HTML, DOM attributes, WebApp storage, logs,
diagnostics, crash output, notifications, URLs, or audit/data artifacts.

### 4.3 Native paths and project containment

All Open/New Project, import, Station, runtime, diagnostics-export, and output
path selection uses `IFileDialogService`. No extension-host picker or typed-only
path substitutes for the native interaction requirement. Accepted paths are
canonicalized after selection. Project/runtime operations reject escaped
symlinks, `/`, the test/user HOME itself, the obsolete
`~/.qdevbot/workspace`, and the product's private state directory.

### 4.4 Stock Code OSS surface lockdown

Normal mode blocks stock entry points including Command Palette, Quick Open,
Explorer, Extensions, panel toggles, Open File/Folder/Workspace, profiles,
tasks, Run, Go, View, developer tools, and stock restore. Source and packaged
tests cover at least `F1`, `Cmd+Shift+P`, `Cmd+P`, `Cmd+B`, `Cmd+J`,
`Cmd+Shift+E`, `Cmd+Shift+X`, `Cmd+O`, and `Cmd+K` sequences.

The macOS menu is an exact QDevBot allowlist. It contains application lifecycle,
QDevBot navigation, safety, accessibility zoom, and Advanced Terminal commands;
it contains no Open File/Folder, Workspace, Profiles, Extensions, View, Go, Run,
Tasks, Command Palette, or Developer items. Startup sanitizes file, folder,
workspace, goto, extension, and extension-development arguments before window
restore or opening.

## 5. Native main-process safety authority

The safety chrome is created synchronously as part of the outer host and works
before, without, or while the WebApp iframe is hung. It does not route through
the iframe or extension host.

```text
QdevbotSafetyMain
├─ attested supervisor status subscription
├─ cached control owner + monotonic revision
├─ stop.preview
├─ stop.execute(preview token, operation ID)
└─ emergencyStop.execute(operation ID)
   ↓ typed per-window main↔renderer channel
[data-qdevbot-safety-chrome]
```

Required outer selectors:

- `[data-qdevbot-safety-state="checking|idle|control|stopping|estopping|degraded"]`
- `[data-qdevbot-control-owner]`
- `[data-qdevbot-native-stop]`
- `[data-qdevbot-native-estop]`
- `[data-qdevbot-native-stop-dialog]`
- `[data-qdevbot-native-estop-dialog]`

Main binds requests to the calling QDevBot window and adds the supervisor
capability itself. Preview tokens bind owner, revision, and expiry. Stale owner
or revision produces no dispatch. Main-generated operation IDs and the
supervisor ledger make double activation and response-loss retry exactly once.

In hosted packaged mode, the React `SafetyStrip` is display-only and directs the
user to the application bar. It renders no inner Stop/E-stop/confirmation
buttons. Other inner control-Experiment stop affordances may only request focus
on the native bar. The command router rejects raw iframe calls to
`experiment.stop.preview`, `experiment.stop`, and
`experiment.emergencyStop` with `HOST_SAFETY_AUTHORITY`. A non-control analysis
`session.stop` remains a distinct operation.

The main safety path remains available with a missing, hung, or crashed WebApp
iframe and with a killed extension host. If the supervisor itself is
unattested/unavailable, the chrome shows a persistent degraded state and never
pretends that a stop occurred.

## 6. CSP and form contract

### 6.1 Current complete inventory

The source manifest records exactly seven React inline style attributes:

1. `FloatingWindow.tsx`: left/top/width/height geometry;
2. `SplitPane.tsx`: left width;
3. `SplitPane.tsx`: right width;
4. `DashboardCard.tsx`: grid column count;
5. `DashboardCard.tsx`: heatmap background;
6. `DashboardCard.tsx`: progress width; and
7. `RuntimeSetupSection.tsx`: setup progress width.

It records exactly fifteen forms:

1. `ExperimentBar.tsx`: Experiment creation, `experiment-create`;
2. `StationModelEditor.tsx`: Station-model instrument addition,
   `model-add-form`;
3. `DriverAttachmentPanel.tsx`: driver staging, `driver-stage-form`;
4. `StationAssistant.tsx`: draft creation/rename;
5. `StationAssistant.tsx`: exact-ID resume;
6. `AuditDataPane.tsx`: Project-output recording, `record-output-form`;
7. `StationBuilder.tsx`: Assistant Station YAML validation, `builder-form`;
8. `WelcomeScreen.tsx`: existing Project open, `open-project-form`;
9. `WelcomeScreen.tsx`: new Project review, `new-project-form`;
10. `WelcomeScreen.tsx`: `station.yaml` import, `import-station-form`;
11. `WelcomeScreen.tsx`: remote Station endpoint addition, `endpoint-form`;
12. `DashboardWindow.tsx`: Dashboard template save;
13. `DashboardWindow.tsx`: Dashboard card addition, `dashboard-add-form`;
14. `SettingsScreen.tsx`: provider/model save, `save-provider-form`; and
15. `SettingsScreen.tsx`: diagnostics export, `diagnostics-export` submit
    control.

Each form's submit path calls `preventDefault()` before validation, state
mutation, or RPC. The inventory is AST-derived; a count-only regular expression
is insufficient.

### 6.2 Implementable policy

The WebApp HTML uses a per-load cryptographic nonce and this directive split:

```text
default-src 'none';
script-src 'nonce-<per-load-random>';
style-src-elem <webview.cspSource> 'nonce-<same-random>';
style-src-attr 'unsafe-inline';
img-src <webview.cspSource> data:;
font-src <webview.cspSource>;
frame-src http://127.0.0.1:*;
connect-src 'none';
form-action 'none';
base-uri 'none';
object-src 'none';
```

There is no blanket `style-src 'unsafe-inline'`, `localhost`, remote scheme,
wildcard source, or command URI. The host and skeleton introduce no new style
attributes. The patched Code OSS pre-frame code attaches the same nonce to its
fixed `_defaultStyles` element. The target-runtime fixture proves the split on
Electron 32.2.6 instead of assuming browser support.

`IWebviewElement.contentOptions` explicitly sets `allowScripts: true`,
`allowForms: true`, and `enableCommandUris: false`. The actual inner iframe
sandbox therefore supports the product's native React form semantics. Every
owned submit handler cancels native navigation before mutation or RPC, while
`form-action 'none'` remains the browser-enforced fail-closed boundary if a
handler regresses.

The parent CSP permits only loopback framing. Separately, the application
accepts a Jupyter URL only when it matches the active Project/Session's attested
server PID, port, origin, and token digest. A loadable loopback URL is not
attestation.

## 7. Test layers and release registry

### 7.1 Evidence classes

The release registry adds these required suite fields:

```json
{
  "evidenceClass": "unit | codeoss-fixture | packaged-native",
  "finalProductEvidence": true,
  "packageRequired": true,
  "allowedProductMocks": [],
  "allowedExternalBoundaryFixtures": ["deterministic-model-provider"],
  "requiresRealComponents": ["packaged-app", "primary-workbench", "adapter"]
}
```

Rules:

- `finalProductEvidence: true` requires `evidenceClass: packaged-native`,
  `packageRequired: true`, an existing `.app`, and
  `allowedProductMocks: []`;
- source/unit and prepared-Code-OSS fixture suites are mandatory supporting
  gates but cannot be marked final-product evidence;
- the simulator journey may fixture only the external deterministic model
  provider; the QDevBot app, host, bridge, adapter, Jupyter, kernel, InstrMCP,
  QCoDeS simulator, data, audit, and safety components are real;
- the paid journey permits no external fixture;
- fault injection may crash, hang, block, or kill a real component but may not
  replace it with a product mock; and
- registry self-tests construct invalid mock-bearing suites and prove rejection.

At minimum `UI-001`, `UI-005`, `UI-021`, `UI-031`, `UI-032`, `UI-036`,
`UI-041`, and `UI-043` require packaged-native closure. Unit/component/fixture
coverage cannot be their only `coveredBy` evidence.

### 7.2 Fail-closed runner

The runner rejects an invalid registry, missing file, empty discovery, skip,
pending, todo, interruption, malformed report, wrong evidence class, undeclared
fixture, product mock, missing package, package identity mismatch, secret-bearing
non-paid environment, or paid trace/video/screenshot. It records runner-owned
commands, exit status, discovered test count, package hashes, process tree, and
redacted verdict under `artifacts/desktop-release/<run-id>/`.

Product code has no test RPC, fake route, negative-oracle socket, test ledger
backdoor, runner-lineage assertion, or self-attestation response.

## 8. Source and unit test matrix

Planned fast files:

- `tests/desktop-ui/test-primary-workbench-source.ts`
- `tests/desktop-ui/test-workbench-command-router.ts`
- `tests/desktop-ui/test-workbench-deeplinks.ts`
- `tests/desktop-ui/test-workbench-restore.ts`
- `tests/desktop-ui/test-background-notifications.ts`
- rewritten shell, extension security, package integrity, and native support
  tests listed in section 14.

| ID | Exact oracle |
|---|---|
| `WB-PIN-01` | Tag, commit, tarball hash, Electron version, and audited anchor hashes equal section 3. |
| `WB-PATCH-01` | Series equals the ordered twenty-three-patch list; patch application permits zero fuzz/offset and records every pre/post/new-file hash. |
| `WB-PATCH-02` | Tampered preimage, reordered patch, extra modified file, changed overlay, or altered prepared byte invalidates the stamp and fails closed. |
| `WB-MOUNT-01` | One body-direct primary root and one distinct descendant mount slot are constructed. |
| `WB-MOUNT-02` | `mountTo` receives only the slot; simulated upstream ID overwrite leaves outer ID/data unchanged and appends one iframe. |
| `WB-IVW-01` | QDevBot host calls `createWebviewElement` exactly once and `createWebviewOverlay` zero times. |
| `WB-IVW-02` | QDevBot contribution/extension has no WebviewPanel/editor input/pane/serializer/service imports or uses. |
| `WB-IVW-03` | Extension manifest has no QDevBot Activity Bar/view/WebviewPanel activation; it exposes only internal command-router activation needed by the host. |
| `WB-HOST-01` | Skeleton is synchronously created before first animation frame or asynchronous import; fatal state can only render branded Retry, Diagnostics, and Quit. |
| `WB-STOCK-01` | Command/keybinding/menu allowlists block every stock entry point in section 4.4 while retaining QDevBot and accessibility commands. |
| `WB-STOCK-02` | Startup argv sanitizer removes file/workspace/goto/profile/extension/developer flags before first-window resolution. |
| `WB-BRIDGE-01` | Token is 256-bit, per-window, host-only, and rotates on reload/webview crash/extension recovery; old generation rejects. |
| `WB-BRIDGE-02` | Envelope size, depth, node count, ID, plain-JSON, in-flight, prototype, cycle, and correlation guards enforce section 4.2. |
| `WB-BRIDGE-03` | Safety/approval/runtime-failure priority precedes observation batches; bounded queues cannot starve priority events. |
| `WB-BRIDGE-04` | Multi-window isolation prevents cross-window token, response, event, and deep-link delivery. |
| `WB-BRIDGE-05` | Capability/credential corpus scan covers DOM, storage, logs, diagnostics, crashes, notifications, URLs, audit, and artifacts. |
| `WB-PICK-01` | Picker requests use `IFileDialogService`; cancellation, type filters, canonicalization, symlink escape, root/HOME/private-workspace rejection are deterministic. |
| `WB-DEEP-01` | URL parser accepts only the registered scheme, allowlisted routes/keys, bounded identifiers, and exact percent-decoding; traversal, credentials, fragments, duplicate ambiguity, and oversized input reject. |
| `WB-DEEP-SRC-02` | Electron main routes rejected OS URLs only through the payload-free branded safe-state channel. |
| `WB-DEEP-SRC-03` | Protected navigation maps only fixed, identifier-free states into the native window title and restores the product title when cleared. |
| `WB-RESTORE-01` | Stock/editor restore is cleared; old serialized `qdevbot.workspace` state migrates to QDevBot state without restoring a tab, placeholder, or editor. |
| `WB-NOTIFY-01` | Approval/completion/failure/safety events map once to redacted native notifications and activation deep links without iframe/extension dependencies. |
| `WB-NOTIFY-SRC-01` | Electron main owns the direct supervisor subscription and opens notification activation through the registered URL service. |
| `WB-JUPYTER-01` | Only an attested active Project/Session loopback Jupyter origin reaches the frame; foreign/stale PID, port, origin, token, or path rejects. |
| `WB-TERM-01` | Terminal mode exposes only Terminal plus outer chrome; cwd is canonical active Project; private workspace/root/HOME/escaped symlink rejects; secret environment entries are removed. |
| `WB-LIFE-01` | Close-window, quit, reopen, crash, reattach, no-replay, and stale-owner transitions implement section 11 without relying on iframe state. |
| `WB-SAFE-SRC-01` | Outer safety host is built before webview/extension work and imports only the typed main safety client. |
| `WB-SAFE-CHROME-SRC-01` | Native safety chrome refreshes only from real control-ready and runtime-recovered lifecycle events. |
| `WB-WINCTRL-SRC-01` | On Windows (gated on `isWindows`) the native bar reserves the window-controls overlay (`env(titlebar-area-*)`, also in compact mode), is the drag region with buttons, status and terminal context `no-drag`, and compacts by the width beside the controls; the status text ellipsizes while Stop, Emergency Stop and the terminal launcher never shrink (the launcher collapses to `>_` at the narrowest tier); when even that does not fit, a measured stacked tier moves the content below the controls and panels under the bar follow its height; macOS keeps its 84px inset. |
| `WB-SAFE-POINTER-SRC-01` | Advanced Terminal mode disables pointer events on the primary root; the Stop/Emergency Stop confirmation dialogs and the fatal Retry/Diagnostics/Quit panel set `pointer-events:auto` so they stay clickable by mouse, and are `-webkit-app-region:no-drag` so where they overlap the Windows top bar they never act as a window-drag area. |
| `WB-SAFE-MAIN-SRC-01` | Native safety requests cross validated main-frame IPC and dispatch through the direct supervisor socket. |
| `WB-SAFE-SRC-02` | Hosted WebApp has no inner instrument Stop/E-stop controls; router statically denies the three safety RPCs. |
| `WB-SAFE-UNIT-01` | Wrong sender, stale owner/revision, expired preview, replay, and unattested supervisor cause zero dispatch; valid duplicate operation ID dispatches once. |
| `WB-CSP-INV-01` | AST manifest equals exactly seven styles and fifteen forms; all submit paths cancel before mutation/RPC. |
| `WB-CSP-SRC-01` | Generated policy equals section 6.2; explicit `allowForms: true` with `form-action 'none'`; no forbidden source or blanket inline style policy. |

## 9. Prepared Code OSS fixture matrix

These tests prepare the real pinned Code OSS source with all thirteen patches. They
do not use only the tiny fixture generated by `test-shell-prepare.ts`.

Planned locations:

- `tests/desktop-codeoss/playwright.config.ts`
- `tests/desktop-codeoss/workbench-fixture.spec.ts`
- patched-source unit tests under
  `src/vs/workbench/contrib/qdevbot/test/browser/` inside the prepared tree.

| ID | Exact oracle |
|---|---|
| `WB-FIX-PREP-01` | Real tarball verifies, six patches apply at zero fuzz/offset, prepared hashes match, and QDevBot contribution compiles. |
| `WB-FIX-MOUNT-01` | Real `WebviewElement.mountTo` overwrites only the inner slot ID; outer root remains stable and owns one iframe. |
| `WB-FIX-IVW-01` | QDevBot frame ancestry is body primary root → mount slot → internal webview, never editor/panel/view DOM. |
| `WB-FIX-STOCK-01` | Real Code OSS command service, keybindings, menu, argv, and restore cannot surface stock chrome in normal mode. |
| `WB-FIX-SKEL-01` | Renderer bootstrap paints branded skeleton before Workbench async startup and always converts failure to branded fatal recovery. |
| `WB-FIX-BRIDGE-01` | Real command service and extension-host restart exercise attach/request/detach, token rotation, isolation, and priority delivery. |
| `WB-FIX-RESTORE-01` | Real serialized QDevBot WebviewPanel/editor state is consumed and discarded without a restored editor or error placeholder. |
| `WB-FIX-TERM-01` | Controlled mode switch exposes the real Terminal part only, then hides/inerts all Monaco parts again without destroying the PTY. |
| `WB-SAFE-FIX-01` | Delay webview creation indefinitely; main-backed safety status and both outer dialogs remain operable. |
| `WB-CSP-FIX-01` | Electron 32.2.6 applies `style-src-attr`, external/nonced `style-src-elem`, and rejects a new unnonced style element. |
| `WB-CSP-FIX-02` | Inner iframe sandbox contains scripts but no `allow-forms`; `_defaultStyles` has the nonce; unexpected CSP violations are zero. |

## 10. Packaged native matrix

Planned support and spec locations:

- `tests/desktop-release/support/primary-workbench.ts`
- `tests/desktop-release/support/macos-native-dialog.ts`
- rewritten `tests/desktop-release/support/frame-discovery.ts`
- `tests/desktop-release/package/primary-workbench.spec.ts`
- `tests/desktop-release/e2e/native-picker.spec.ts`
- `tests/desktop-release/e2e/deep-links.spec.ts`
- `tests/desktop-release/e2e/workbench-lifecycle.spec.ts`
- `tests/desktop-release/e2e/advanced-terminal.spec.ts`
- `tests/desktop-release/e2e/jupyter-boundary.spec.ts`
- `tests/desktop-release/e2e/background-notification.spec.ts`
- revised simulator, security, and paid specs.

| ID | Exact oracle |
|---|---|
| `WB-PKG-IDENT-01` | Launch actual packaged executable; bundle ID, product identity, Code OSS commit, twenty-three patches, built-in allowlist, module hashes, managed runtime, and WebApp/extension/adapter hashes match the manifest. |
| `WB-PKG-DOM-01` | One body-direct primary root, one slot, one genuine internal webview iframe outside Monaco, no QDevBot editor/tab/view/panel, and no duplicate bridge/router. |
| `WB-PKG-WINCTRL-01` | Windows, idle bar, at the minimum window width (Code OSS enforces 400 DIP), 480 and 1024 DIP x 100/125/200% zoom: every bar control lies beside the native window controls (inside `getTitlebarAreaRect()`) or below them, inside the viewport, computed `-webkit-app-region` is `drag` on the bar and `no-drag` on every control, `elementFromPoint` at each control centre returns it, Stop/Emergency Stop never shrink. macOS: no overlay marking or drag region, controls right of the 84px traffic-light inset. |
| `WB-PKG-SAFETY-UI-01` | With no control Experiment, Stop and Emergency Stop are disabled, keep their accessible names, give "No Experiment holds control" as tooltip and accessible description, show the not-allowed cursor, do not show their live colours, and keep a label contrast of at least 4.5:1. |
| `WB-PKG-FIRSTFRAME-01` | NSWindow/compositor recording contains zero blank or stock-splash frames before branded skeleton; fatal injection never reveals stock Welcome/editor. |
| `WB-PKG-STOCK-01` | All prohibited shortcuts, menu inspection, argv corpora, restore corpora, and drag/drop/open-file attempts fail to expose stock UI or open external content. |
| `WB-PKG-PICK-01` | Real macOS open panels select Open/New Project, import, Station, runtime, and export paths; cancellation and malicious symlink/path cases leave state unchanged. |
| `WB-PKG-STATION-01` | The packaged app imports and reviews a local driver source, builds a structured Station, reviews the sandboxed capability observation, commits and promotes one immutable revision, and reports its non-ready safety state without a terminal. |
| `WB-PKG-STATION-PACKAGE-01` | The packaged app imports an existing QCoDeS Station, reviews and confirms the exact installed distribution without copying source, reviews package-mode parameters with external I/O blocked, and commits and promotes the package-backed revision with visible package provenance. |
| `WB-PKG-DEEP-01` | After `lsregister -f <app>`, `/usr/bin/open qdevbot-desktop://...` without `-a` passes cold, warm, no-window, duplicate-delivery, and malicious-URL cases with exactly-once navigation. |
| `WB-PKG-LIFE-01` | `Cmd+W` leaves zero windows while active control and main/supervisor live; Dock/LaunchServices reopen uses the same app PID/session; `Cmd+Q` implements Cancel, Stop then Quit, and explicit Leave Running consequences. |
| `WB-PKG-CRASH-01` | Webview renderer crash shows skeleton, rotates token, reattaches same Session without replay; extension-host crash shows degraded UI and recovers; native safety remains live in both cases. |
| `WB-PKG-NOTIFY-01` | With zero windows, real supervisor events create redacted native approval/completion/failure/safety notifications; activation reopens the same app/session and navigates once. |
| `WB-PKG-JUPYTER-01` | Real frame chain is primary QDevBot internal webview → attested loopback JupyterLab; managed server, kernel, InstrMCP extension/comm, consent dialog, and notebook execution are genuine. |
| `WB-PKG-TERM-01` | Advanced Terminal shows only the real terminal with outer Back/safety; cwd is the canonical Project, secret environment is absent, Back preserves the PTY and restores normal inertness/focus. |
| `WB-PKG-TERM-SAFETY-01` | In Advanced Terminal mode both safety confirmations are `no-drag`, `elementFromPoint` at Confirm and Cancel returns the button, and a real mouse click on Cancel closes the dialog. |
| `WB-PKG-SAFETY-UI-02` | Once the Tutorial holds control, Stop and Emergency Stop are enabled, show their live colours (different from the inactive look), and a mouse click on each opens its confirmation; Cancel closes it. |
| `WB-PKG-TERM-FEEDBACK-01` | With no Project open, an Advanced Terminal click shows "Open a Project first" in the safety status (`role=status`, polite live region), which returns to the safety state; with a Project open and no control, the click opens the terminal and leaves no stale status text. |
| `WB-SAFE-PKG-01` | With an already-running simulated control Session, outer owner/status appears before iframe-live; Stop can complete before mount with one finalization and stopped audit event. |
| `WB-SAFE-PKG-02` | Parameterized missing iframe, infinite-loop iframe, crashed webview renderer, and killed extension host × graceful Stop and E-stop: all eight cases retain native controls, target the authoritative owner, dispatch once, and reach a terminal audit result. |
| `WB-SAFE-PKG-03` | Malicious raw iframe calls to the three denied safety RPCs return `HOST_SAFETY_AUTHORITY`, dispatch zero supervisor operations, and do not impair the outer controls. |
| `WB-SAFE-PKG-04` | Rapid double activation, Enter+click, and retry after renderer response loss create one operation-ledger entry, one provider abort/finalization, and one terminal result. |
| `WB-SAFE-PKG-05` | Outer safety dialog inerts iframe/background; Escape dispatches zero; confirmation restores invoking-control focus and announces the terminal state. |
| `WB-SAFE-PKG-06` | With iframe and extension dead, Tab/Shift+Tab and macOS AX still reach named enabled native Stop/E-stop controls; the dead slot never captures focus. |
| `WB-PKG-WINCTRL-02` | The WB-PKG-WINCTRL-01 matrix with simulated control active, in Advanced Terminal mode, and after an Emergency Stop (the deterministic model provider this needs is allowed only in the simulated suites). |
| `WB-CSP-PKG-01` | All seven dynamic visuals update under the shipped CSP with zero unexpected violation. |
| `WB-CSP-PKG-02` | All fifteen forms work by button and implicit Enter, issue one expected mutation/RPC, and do not change top/frame URL, document identity, history, or trigger unload. |
| `WB-CSP-PKG-03` | Injected forms targeting HTTPS, loopback, file, custom scheme, `_top`, and `_blank`, using `requestSubmit` and `submit`, produce zero navigation/window-open and preserve sentinel state. |
| `WB-CSP-PKG-04` | A disposable form that throws before `preventDefault` still cannot navigate because `form-action 'none'` blocks it. |
| `WB-CSP-PKG-05` | Managed JupyterLab opens the pinned notebook and executes a simulator cell while the outer form-capable sandbox remains constrained by `form-action 'none'`; no Jupyter-specific relaxation is added. |
| `WB-HAR-PKG-01` | The packaged app sends raw `/goal`, Goal Queue, and `/model thinking` commands through the real CLI harness, then displays exact goal accounting, one-based queue order, Todo, immutable Plan, and Model/Thinking state in Desktop. |
| `WB-HIST-PKG-01` | With a separate control Experiment still running, a historical Experiment starts a real analysis kernel with no Station, QCoDeS instruments, or InstrMCP, and `/exit` stops only that analysis Session. |
| `WB-SIM-PKG-01` | The packaged simulator journey covers plan, real Jupyter consent and execution, live measurement/dashboard/data, recovery without replay, and authoritative Stop. |
| `WB-PAID-PKG-01` | The packaged paid journey sends exactly `gpt-5.6-terra` with `xhigh`, receives the exact response model, and proves credential containment. |
| `WB-PKG-PERF-01` | Meets every budget in section 10.1 with exactly one host/frame/router/mount throughout reload sampling. |
| `WB-PKG-SEC-01` | Fresh isolated HOME/user-data, extension lockdown, process/env/argv containment, real frame boundaries, package hashes, and credential scan pass. |

### 10.1 Performance budgets

- clean packaged Home cold-start p95 at most 5 seconds;
- resize response p95 at most 100 ms;
- settled Welcome DOM at most 15,000 nodes;
- shipped WebApp assets at most 2 MiB;
- settled idle CPU at most 10% of one core;
- shell pre-runtime macOS physical footprint at most 1 GiB (per-process RSS remains diagnostic because summing it double-counts shared Electron mappings);
- RSS growth after 20 WebApp reloads at most 15%; and
- exactly one frame, router, bridge attachment, and mount after every reload.

Measurements use clean repeated packaged launches with runner-owned raw samples;
one best-case measurement is not a verdict.

## 11. Lifecycle, deep links, notifications, and Jupyter

### 11.1 Window and process lifecycle

- `Cmd+W` closes the window, not the active control combination. Zero windows is
  a valid background state; Electron main and the supervisor remain alive.
- Dock or LaunchServices reopen creates one window in the same application PID
  and reattaches the exact Session/control owner.
- `Cmd+Q` with active control offers Cancel, Stop then Quit, and explicit Leave
  Running. Stop then Quit waits for terminal safety finalization. It never exits
  after merely sending the stop request.
- A webview fatal error preserves the outer safety chrome and creates at most
  one replacement `IWebviewElement` on Retry.
- A renderer crash rotates bridge generation and never replays an interrupted
  prompt, cell, tool, or measurement.
- An extension-host crash keeps native safety and notification paths alive,
  visibly degrades non-safety UI, then reattaches.
- Old WebviewPanel serialized state and malicious stock restore state are
  sanitized before first visible product state.

### 11.2 Deep links

The registered scheme is exercised through LaunchServices, not by calling an
in-process handler. Tests register the actual app using `lsregister -f`, then
invoke `/usr/bin/open qdevbot-desktop://...` without `-a`. Cold launch, warm
window, zero-window background, notification activation, duplicate OS delivery,
and malicious payloads are separate cases. Valid links select only existing
Project/Experiment/Session entities after authorization; invalid or stale links
open a branded safe state without filesystem or command interpretation.

### 11.3 Background notifications

The Electron-main notification module subscribes directly to the attested
supervisor. It does not fan events to attached Webviews in order to decide
whether to notify. It sends approval, completion, failure, and safety
notifications while no window exists. Titles/bodies/deep links are bounded and
redacted. Clicking a notification opens or focuses exactly one QDevBot window,
reattaches the same Session, and routes through the normal URL handler.

### 11.4 Jupyter and no replay

The managed JupyterLab server is Project-scoped and its origin is accepted only
after active-process attestation. The packaged tests prove the real JupyterLab
4.2+ frontend, QDevBot-managed kernel, InstrMCP Jupyter extension, comm bridge,
consent dialog, and QCoDeS operation. Network reachability, a copied DOM, or a
fixture page cannot close `UI-021` or `UI-030`.

Disconnect/recovery obtains fresh Station health and instrument readbacks.
Recovery never automatically reruns an interrupted cell, repeats a tool call,
or replays a measurement. Persisted intent and current state are shown to the
Agent, and new hardware work requires the normal consent path.

## 12. Advanced Terminal contract

Advanced Terminal is a controlled product mode, not a route back to stock Code
OSS. On entry:

- outer safety chrome and body-level Back remain visible and operable;
- only the real integrated Terminal part becomes visible;
- editor, Activity Bar, sidebar, auxiliary bar, status bar, panels other than
  Terminal, quick input, extensions, and developer UI remain hidden/inert;
- cwd is the canonical active Project, never `/`, HOME, the obsolete private
  workspace, product state, or a symlink escape;
- model keys, tokens, capabilities, loader variables, and unrelated inherited
  secrets are removed from the PTY environment; and
- restore, deep link, shortcut, command URI, and startup argv cannot enter the
  mode without the explicit QDevBot command.

Back hides/inerts Monaco again, restores focus to the Advanced Terminal
launcher, and preserves the PTY session. Native Stop/E-stop remains independent
of the terminal, WebApp, and extension host.

## 13. Accessibility matrix

Accessibility applies to the outer host and iframe as one product. Outer safety
precedes the iframe in DOM and AX order. Normal focus is not trapped: Tab enters
the iframe at its first logical control and Shift+Tab returns to the outer
boundary; a missing/dead frame is skipped. Only modal dialogs trap focus. F6
cycles outer chrome, WebApp, and Terminal when present.

| ID | Evidence | Exact oracle |
|---|---|---|
| `WB-A11Y-AXE-01` | Fixture + packaged | Outer and iframe have zero critical/serious axe violations across Welcome, Project, every Station-wizard stage, Experiment, Agent, Notebook, Instruments, Dashboard, Audit, Settings, loading/empty/error, safety dialogs, and Terminal. |
| `WB-A11Y-KBD-01` | Packaged | Pointer-free traversal reaches every visible enabled interactive element once in logical order; no positive tabindex, body/dead-frame focus loss, or pointer-only action. |
| `WB-A11Y-FOCUS-01` | Packaged | Outer↔iframe Tab/Shift+Tab handoff, F6 region cycling, route-heading focus, and close-to-invoker restoration are correct. |
| `WB-A11Y-MODAL-01` | Packaged | Outer safety and iframe dialogs set deliberate initial focus, trap both directions, inert background, cancel non-destructively on Escape, and restore the trigger. |
| `WB-A11Y-AX-01` | Packaged macOS AX API | Every actionable AX node has an unambiguous name; order is safety → navigation → main → status; headings/landmarks are valid; hidden Monaco has zero AX nodes. |
| `WB-A11Y-VO-01` | Manual packaged VoiceOver | Welcome, active safety, one iframe dialog, fatal recovery, and Terminal announce names, roles, owners, live states, errors, entry/exit, and finalization once in AX order. Human sign-off is mandatory. |
| `WB-A11Y-ZOOM-01` | Packaged | At 100%, 200%, and 400% on 1280×800, controls are not lost/overlapped, safety stays reachable, root pages do not scroll horizontally, and only labelled terminal/plot/wide-table regions may do so. |
| `WB-A11Y-MOTION-01` | Packaged | Reduced-motion reaches both documents; cosmetic animations/transitions are zero or at most 0.01 ms, smooth scrolling is off, and live data uses untweened updates. |
| `WB-A11Y-CONTRAST-01` | Packaged | Forced/high contrast preserves 4.5:1 normal text and 3:1 large text, boundaries, and focus; safety/runtime meaning is not color-only. |
| `WB-A11Y-MONACO-01` | Packaged | Normal Monaco is hidden, inert, `aria-hidden`, absent from AX/tab order, and rejects programmatic focus. |
| `WB-A11Y-DEADFRAME-01` | Packaged | With missing/hung/crashed iframe or killed extension host, keyboard and AX still operate safety, Retry, Diagnostics, Quit, and Back; no focus black hole exists. |
| `WB-A11Y-TERM-01` | Packaged | Entry focuses a Project-named terminal input; F6/Shift+Tab reaches Back/safety; Back restores launcher focus, preserves PTY, and re-hides Monaco. |
| `WB-A11Y-REFLOW-01` | Packaged | Continuous resize and each zoom factor cause no clipped safety chrome, obscured focus, lost controls, or iframe/slot divergence. |

At 400% zoom, the product reflows to a 320 CSS-pixel-equivalent width.
Horizontal scroll exceptions must be explicit, labelled, local regions rather
than the page. E-stop includes text and shape/icon; red color alone is not its
meaning.

## 14. Existing WebviewPanel tests and documents to replace

The implementation must not keep contradictory tests merely because they pass
the old architecture.

| Existing item | Required replacement |
|---|---|
| `tests/desktop-ui/test-s7-structure.ts` | Delete WebviewPanel activation/serializer assertions; move useful split-height checks to WebApp layout tests; add `WB-MOUNT-*` and `WB-IVW-*`. |
| `tests/desktop-ui/test-extension-security.ts` | Replace “production opens workspace panel” with command-only router, no panel/view activation, token, and denial assertions. |
| `tests/desktop-ui/test-child-bridge.ts` | Replace `WebviewRouter`/multiple-panel/picker ownership cases with Workbench command-router limits/isolation; native picker proof moves to package tests. |
| `tests/desktop-ui/test-notifications.ts` | Replace attached-Webview fanout as authority with main-process notification mapping/redaction tests. |
| `tests/desktop-ui/test-shell-prepare.ts` | Enforce the exact twenty-three-entry series, real-anchor hashes, zero-fuzz/offset, per-patch preimage, and final/new-file hash failures. Keep the tiny fixture only for prepare mechanics. |
| `tests/desktop-ui/test-macos-package.ts` | Require primary-host, main safety, background notification, WebApp, extension, adapter, runtime, and twenty-three-patch integrity. |
| `tests/desktop/release/test-native-release-support.ts` | Change frame and support contracts from WebviewPanel/editor ancestry to primary-root/internal-webview ancestry and evidence classes. |
| `tests/desktop/test-native-app-release-support.ts` | Apply the same primary-host and final-product evidence requirements. |
| `tests/desktop-release/support/frame-discovery.ts` | Discover one body-level QDevBot internal webview outside Monaco and its nested attested Jupyter frame; reject editor/panel ancestry and Vite pages. |
| `tests/desktop-release/support/native-app.ts` | Add main/renderer/extension/webview process identity, zero-window reopen, native menu/dialog, AX, and fault-injection support without product mocks. |
| `tests/desktop-release/package/packaged-app.spec.ts` | Replace WebviewPanel reachability with `primary-workbench.spec.ts`, branded first-frame, stock suppression, native picker, and old-state migration. |
| `tests/desktop-release/e2e/simulated-station.spec.ts` | Run the same PRD journey through the primary host, native safety authority, real Jupyter chain, background/reopen, and Advanced Terminal boundary. |
| `tests/desktop-release/security/package-boundaries.spec.ts` | Add internal-webview CSP, token leakage, main safety/notification attestation, stock entry points, restore, URL, PTY env, and package hashes. |
| `tests/desktop-release/support/tutorial-journey.ts` | Use primary-host selectors and native safety controls; retain the real Agent/Jupyter/InstrMCP/QCoDeS/data/audit oracles. |
| `tests/desktop/release-test-registry.json` | Rename L4 away from WebviewPanel, add the evidence/mock-policy schema, register new fixture/package/accessibility suites, and enforce packaged closure. |
| `docs/superpowers/plans/2026-07-29-qdevbot-desktop-complete-test-plan.md` | Treat its WebviewPanel native-boundary diagram and claims as superseded by this document; do not edit it merely to hide history. |

The built-in extension production implementation correspondingly removes
`webview-router.ts` panel ownership and adds `workbench-command-router.ts`.
Panel serializer/launcher glue is removed from `extension.ts` and
`desktop/extension/package.json`.

## 15. Packaged simulated-Station gate

The deterministic model provider is the only external fixture. The following
are real product components: packaged `.app`, primary host, internal webview,
command bridge, adapter, Project/Experiment/Session stores, lifecycle
supervisor, managed JupyterLab, kernel, InstrMCP extension and comm bridge,
consent dialog, QCoDeS simulator, observability, artifacts, audit, native safety,
notifications, and restore/recovery logic.

The serial isolated-HOME journey:

1. proves Tutorial Skip has no side effect and creates/reopens the public sample
   Project and simulated Station;
2. uses the real native picker and Welcome/Station entry points rather than a
   fixture route;
3. creates an Experiment and control Session, runs Station health, starts
   managed JupyterLab/kernel/InstrMCP, and attaches the real nested frontend;
4. submits the authoritative tutorial prompt to the real Agent and observes a
   non-empty plan and notebook cell creation;
5. uses the real JupyterLab InstrMCP consent dialog, approves once, and executes
   a QCoDeS simulated measurement;
6. observes notebook output, data/CSV provenance and hashes, structured audit,
   raw logs, live Instrument List readings, Dashboard progress/data/template,
   and Project/Experiment/Session navigation;
7. backgrounds the app with `Cmd+W`, verifies zero windows plus a live Session,
   observes a native notification, and reopens the same PID/session through
   LaunchServices;
8. injects the specified runtime interruption, proves no replay, obtains fresh
   Station evidence, recovers, and continues only after normal consent;
9. exercises native Stop preview/cancel/consequence/finalization and verifies
   final readbacks;
10. restarts control, executes native Emergency Stop, proves one abort and the
    safety-state-unknown/reconciliation behavior where injected;
11. kills/restarts webview and extension components and proves reattachment,
    token rotation, native safety availability, and no duplicate work; and
12. enters Advanced Terminal, verifies the real Project cwd and secret-free
    environment, returns with the PTY preserved, then closes cleanly.

Public simulator assets contain no QDevBench benchmark identifiers, hidden task
content, or benchmark-specific pass logic.

## 16. Paid exact-model gate

The paid gate is explicitly opt-in. It reads `OPENAI_BASE_URL` and
`OPENAI_API_KEY` from the current environment or project `.env` only in the
runner. Before launching the packaged app it writes the standard QDevBot model
configuration into the isolated HOME with directory mode `0700` and file mode
`0600`. The packaged app does not inherit the key in its environment.

The journey uses exactly:

- model `gpt-5.6-terra`;
- reasoning/thinking effort `xhigh`; and
- the configured `OPENAI_BASE_URL`, with no fallback provider, endpoint, model,
  or effort downgrade.

A runner-owned redacting forward proxy records only request count, endpoint
identity, model, effort, HTTP status, and any response-model field actually
emitted. It stores no Authorization header, key, prompt, tool payload, or model
response content. Every outbound request must name `gpt-5.6-terra` and `xhigh`.
Every emitted response-model field must equal `gpt-5.6-terra`; if absent, the
evidence says `not-emitted-by-upstream` rather than inventing a value.

The paid test uses the same real packaged Agent → JupyterLab → InstrMCP → QCoDeS
simulator → data/audit path as the deterministic gate. A successful provider
HTTP response without the real product journey is not a verdict.

Trace, screenshots, and video are disabled for the entire paid context. The
post-run secret scan covers isolated HOME, Code OSS user data, extension/main/
supervisor/adapter/Jupyter/InstrMCP logs, diagnostics, crash reports,
notifications, process argv and environment evidence, URLs, audit, data,
artifacts, and runner output. The key may exist only in the mode-`0600` model
config while the test runs. The isolated HOME and proxy state are destroyed
after all child processes close.

## 17. Closure rules

A requirement closes only when its strongest required evidence passes:

- architecture and patch invariants require source plus prepared-Code-OSS
  fixture evidence;
- visible/native/product behavior requires packaged-native evidence;
- Stop/E-stop require all missing, hung, crashed-webview, and killed-extension
  safety cases plus exactly-once supervisor audit evidence;
- CSP/forms require the exact inventory, Electron 32.2.6 directive fixture, all
  seven style journeys, all fifteen form journeys, and malicious navigation;
- accessibility requires automated semantic/keyboard/AX/zoom/media gates plus
  real VoiceOver sign-off;
- Jupyter/InstrMCP requirements require the genuine managed nested runtime;
- background survival and notifications require zero-window packaged evidence;
- paid-model closure requires the exact paid packaged journey and secret scan;
  and
- real-hardware behavior remains a named manual gate and cannot be converted to
  an automatic simulator pass.

No number of passing `dev.html`, Vite, mock, fixture-transport, React-only, or
unit tests can compensate for missing packaged evidence. Test counts are not a
product-completeness metric; the release verdict is the conjunction of the
registered requirement oracles above.
