# qdevBot Desktop 测试体系独立复核 v8

日期：2026-07-29
测试设计与证据边界：**PASS**
当前产品 release：**FAIL（尚未交付发布证据）**

## 1. 复核范围与判定边界

本轮针对 v7 唯一 P0——native spec 可借 `NODE_OPTIONS=--require` 向真实 artifact 进程注入假 negative-oracle responder——做最终静态复核和良性 verifier fixture 重放；没有修改产品实现，也没有用 verifier self-suite 代替真实 packaged-app、人工、付费模型或端到端结果。

同时逐项核对新增 9 个 UI atomic case 与 8 个固定 protocol/lifecycle case，确认它们已经进入同一份 registry、测试计划、人工计划、自动 gate 和 negative-oracle 约束。结论中的 **PASS 只表示测试设计与 release evidence boundary 完整**；当前产品仍必须由 50 个正式 spec、packaged app、人工 evidence、clean-Mac 与付费 E2E 实际跑绿后才能宣称完成。

## 2. 最终重放结果

| 检查 | 实际结果 |
|---|---|
| `npm run test:desktop:verify-manifest:schema` | PASS：43 UI、7 cross、50 automatic、43 manual、365 atomic、0 error |
| `npm run test:desktop:verifier:self` | PASS：42/42，0 skipped/failed；另有两次并发重放均为 42/42、exit 0 |
| `node tests/desktop/verify-cli-parity-inventory.mjs` | PASS：13 commands、85 cases、0 error |
| `QDEVBOT_RELEASE_RUN_ID=v8-review-final-20260729 npm run test:desktop:release:preflight` | 正确 FAIL：exit 1、455 statuses、0 pass、455 errors |

Registry 当前包含 263 个 UI atomic assertion 与 102 个 cross-cutting atomic assertion。50 个 registered release spec 文件仍为 **0/50**。Preflight 明确报告 dirty/unfrozen source、missing packaged app/spec、manual incomplete/evidence missing；复核期间其他开发仍在改源文件，因此还正确报告 `SOURCE_SNAPSHOT_DRIFT`。这是 fail-closed 证据，不是产品通过证据。

## 3. v7 runtime-oracle 注入缺口已经关闭

### 3.1 Runner 固定边界

`run-release-gate.mjs` 不再接受 spec 自选的 responder：

- 每个 gate 的 endpoint 固定为 `runtime-negative-oracle.sock`，ledger 固定为 `runtime-negative-oracle-ledger.json`；
- producer component 由 registry 的 requirement override 或 layer mapping 决定；
- runner 将自己的 PID、固定 endpoint、ledger、component 传给 monitor 与 native runner；
- child 环境删除 `NODE_OPTIONS`、`NODE_PATH`、`PYTHONPATH`、`PYTHONHOME`、`LD_PRELOAD`、`LD_LIBRARY_PATH`、`DYLD_INSERT_LIBRARIES`、`DYLD_LIBRARY_PATH`、`RUBYOPT`、`ELECTRON_RUN_AS_NODE`。

因此 v7 使用 gate-local preload 和自选 socket/component 的复现不再满足 runner contract。

### 3.2 OS-observed component 与运行期再确认

`probeRuntimeComponents()` 和 attestation validation 现在要求：

- 进程 ancestry 包含本次 release runner PID，且进程环境中的 runner marker 与其一致；
- artifact path/hash/version/transport 与 registry/packaged artifact 对应；
- 进程环境不含受禁 injection variable，open-file 观测不含 gate-local injection artifact；
- monitor query 前确认固定 Unix socket 由 runner 选定的 live component 持有；query 后重新 probe，同一 PID 必须仍存活并通过真实 open FD 持有固定 ledger。

最终 probe 和 oracle response 一并进入 run-scoped Ed25519 signed record。自测已用真实 Node child + open FD 验证 ledger ownership 不是 spec 自报字段，并覆盖 injection environment、缺失 runner lineage、自选 endpoint/component 的拒绝路径。

### 3.3 Correlated genesis-only ledger

Negative evaluator 只接受 gate 内固定 path/realpath、hash 匹配且恰好一个 native evidence artifact 的 ledger。该 ledger 必须具有精确字段，并绑定 run、gate、challenge、oracle hash、producer component 和 attestation correlations；本设计采用 **每 gate 一份 genesis-only ledger**，因此恰好一个 `sequence=1` entry，`previousHash` 为 64 个零，`eventId`/`checkId` 必须匹配，`entryHash` 由 canonical entry 重算。

Response、registered expected、check observed 与 ledger observed 被双向精确比较，任意额外 unsafe field、任意文件内容、错误 correlation、错误 component、非唯一 evidence 或改写 hash 均不能通过。结合固定 responder、进程来源和真实 ledger FD ownership，v7 的“真实签名包住假响应”路径已经关闭。

## 4. 新增 9 个 UI case 的 PRD 覆盖

| Case | 覆盖的产品事实 | 自动/人工/negative 关系 |
|---|---|---|
| `UI-001.e` | QDevBot 是真实宿主的 primary workbench，不得只是一项 Activity Bar sidebar | L6 packaged-app 原生断言 + manual 可视核验 + `primaryWorkbenchHosted/activityBarOnlyRejected` |
| `UI-002.e` | backend 拒绝 Close Project 时，host/UI Project identity 均不清空，并展示真实错误 | host authoritative-state E2E + manual + `closeRejectedStatePreserved` |
| `UI-017.g` | control ready 必须等待真实 attached JupyterLab frontend | runtime lifecycle/health E2E + manual + `jupyterFrontendAttached` |
| `UI-018.e` | `confirmConcurrentAnalysis` 从 UI 传至 adapter，并由 backend 实际执行约束 | real-wiring test + manual + protocol/negative 交叉约束 |
| `UI-024.m` | approval requested/resolved 与完整 harness state family 都来自真实 adapter events | native event/render test + manual + lifecycle/negative 约束 |
| `UI-025.h` | `/exit` cancel 是 no-op；confirm 对 backend stop 恰好一次 | native CLI parity + manual + fixed protocol case |
| `UI-027.e` | time-series/map 数据通过固定 `measurement.series` / `measurement.map` lifecycle 到达 Dashboard | native UI + lifecycle contract + manual + negative 约束 |
| `UI-036.e` | extension dispose/activation 能 handoff/reattach，不杀死也不复制 supervised process | failure E2E + manual + fixed protocol/negative 约束 |
| `UI-040.e` | 长操作采用 operation-aware deadline，可取消，并对 late authoritative result 做 reconcile | failure E2E + manual + fixed protocol/negative 约束 |

以上九项均在 `manual_test.md` 中各有且仅有一个独立 checkbox；没有以“页面出现”替代 backend wiring、process lifecycle 或 protocol semantics。

## 5. 新增 8 个固定 protocol/lifecycle case

`GATE-PARITY-001` 已纳入下列精确 contract，并仍保留原有 8 个 request/envelope 与 7 个 lifecycle case：

| Case | 固定语义 |
|---|---|
| `PROTOCOL-009` | analysis start 携带并执行 `confirmConcurrentAnalysis` |
| `PROTOCOL-010` | Close Project rejection 保留 authoritative host state |
| `PROTOCOL-011` | extension dispose handoff，activation reattach |
| `PROTOCOL-012` | operation-aware deadline、cancel 与 late-result reconciliation |
| `PROTOCOL-013` | exit cancel no-op，confirmed stop 恰好一次 |
| `LIFECYCLE-008` | `measurement.series` 及 required correlated fields |
| `LIFECYCLE-009` | `measurement.map` 及 required correlated fields |
| `LIFECYCLE-010` | approval requested/resolved 与完整 harness state families |

这些 case 不是孤立清单：它们与 UI-018/002/036/040/025/027/024 的原生测试、negative expected、attested real adapter component 和 correlation evidence 形成闭环，能防止前端与后端分别“各自完成”但未 wiring。

## 6. 当前产品状态（不能与设计 PASS 混淆）

当前工作树快照仍能直接看到新增 gate 将要捕获的实现缺口，例如：

- `desktop/webview/src/state/desktop-store.ts` 的 `closeProjectAndGoHome()` 在 `project.close` 抛错后仍清空 Project/runtime 并回到 Welcome；
- `desktop/extension/src/extension.ts` 仍注册 `qdevbot.workspace` Webview View 并打开 `workbench.view.extension.qdevbot`；
- extension dispose 仍调用 `hub.dispose()`，进而 dispose child bridge；
- `DesktopChildBridge.request()` 仍以统一 30 秒 timeout 删除 pending request，尚未体现 operation-aware cancel/reconcile。

这四项不是测试设计遗漏，分别由 `UI-002.e`、`UI-001.e`、`UI-036.e`、`UI-040.e` 及对应 fixed protocol cases 明确卡住。其余正式 spec、packaged build、manual、clean-Mac、真实付费模型 `gpt-5.6-terra`/`xhigh` E2E 也尚无 release evidence，因此产品 release 维持 FAIL 是正确结果。

## 7. 最终判定

v7 唯一 P0 已由 runner-fixed component/endpoint、受控启动环境与 ancestry、query 前后 OS probe、真实 ledger FD ownership、严格 correlated genesis-only ledger 和 signed live record 联合关闭。新增 9 UI + 8 protocol/lifecycle cases完整覆盖本轮指定的宿主、Jupyter、并发确认、Close Project rejection、dispose/reattach、operation-aware timeout、approval/harness、series/map 与 `/exit` 语义；未发现新的 PRD traceability 或 evidence-boundary 缺口。

**v8 测试体系最终结论：PASS。**
**qdevBot Desktop 当前发布结论：FAIL，直到 50/50 正式 spec 与全部真实证据跑绿。**
