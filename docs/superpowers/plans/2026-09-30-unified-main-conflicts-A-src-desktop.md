# 附录 A：Windows × Desktop 冲突，`src/desktop` 与测试部分（45 处）

来源：只读侦察 lane（explorer-alpha），2026-09-30，基于冻结 SHA。
合并方向：ours = codex/windows-release-hardening (W)，theirs = qdevbot-desktop (D)，共同祖先 54946f3。
冲突现场可随时重建：`git -c merge.conflictStyle=zdiff3 merge-tree --write-tree 006b0a4 c26bf24`，再按文件读出合并结果。
行号为冲突现场文件中 `<<<<<<<` 的大致位置。`local-runtime-driver.ts` 的 18 个标记点按逻辑块合并为 14 处。
类别：M 机械 / P 平台合并 / S 语义重叠 / T 测试期望。
分工（2026-09-30 项目经理裁定）：M、T 由施工代理直接处理；P、S 由施工代理逐条解释、项目经理拍板，见 `2026-09-30-unified-main-decision-ledger.md`。表中"负责"一列是侦察时的原始建议，已不再适用。

## 逐处

| 位置 | 类 | 两侧改动 | 建议 | 负责 |
|---|---|---|---|---|
| adapter L11 | M | W 加 Windows 路径 helper；D state-root import 清理（a13fda2） | 合并 import，删未使用项 | E |
| adapter L3613 | S | W 允许未物化的 history/fallback；D 修复零消息会话文件并写审计（155f2f3/0f293b0） | 决定"无历史文件"可恢复还是失败；保留审计 | B |
| adapter L4657 | M | D 加教程 notebook 一次性 flush（7afc5e7） | 两边新增方法都保留 | D |
| config-service L17 | M | W ACL/fsync/原子替换；D qdevbotHome（a13fda2） | 两组 import 都保留 | B |
| local-runtime-driver L362 | M | W 加端口/子进程关闭 helper；D 保留 waitForExit | 用 W 的 close helper，删未引用的旧 helper | E |
| local L2635 | P | W 发前端 `server_ready`；D instrMCP 动态端口（a1a2308） | 动态绑定之后再发 ready | B |
| local L2736 | S | W `IsolatedPythonLaunchContext`/DLL 目录；D 按 kernel 的 runtime 缓存 | 统一缓存结构，不丢 Windows DLL 信息 | B |
| local L2754 | P | W `defaultDesktopPython`/homedir；D 环境回退/qdevbotHome | 保留平台解释器选择，runtime 根用可移植根 | B |
| local L3027/L3040 | S | W distribution/context 缓存；D `getKernelRuntime(pythonPath)` | 缓存键必须含 Python 身份，返回两侧元数据 | B |
| local L3125 | P | W 按平台构造 PATH/env；D POSIX 路径构造 | 按平台生成 env，不能用 POSIX PATH 覆盖 Windows | B |
| local L3172 | S | W 校验 pywin32 启动布局；D 保存 environmentRoot/scriptsPath | 合成一个含 import 路径、DLL 目录、root、scripts 的对象 | B |
| local L3354/L3362 | P | W 把启动上下文写入 kernel spec；D 写 runtime import 路径 | kernel spec 同时携带两者 | B |
| local L3440/L3546 | P | W base interpreter、fd/身份安全；D 直接 spawn venv Python | Windows 走 base interpreter，POSIX 保留原 spawn | W |
| local L3727 | P | W 有界关闭子进程句柄；D POSIX 进程组 kill | 按平台选择 | W |
| local L3849/L3859 | S | W 重读 snapshot、校验启动上下文；D 冻结的 `controlRuntime` | 保留 snapshot 复核与 retained runtime | B |
| local L3874 | S | W 传 context；D 只传 importPaths | 扩展 `writeKernelSpec`，不丢 DLL/runtime 信息 | B |
| local L5145 | S | W 测试超时覆盖；D 可配置 provider 超时 | 优先级：测试覆盖 > 声明式固定 > 配置 | B |
| local L5781 | P | W 生命周期 FD/句柄关闭；D detached 进程树 kill | 两条路径并存 | W |
| macos-driver-probe-sandbox L148 | S | W `resource` 可缺失、CPU 5s；D CPU 15s（7afc5e7） | 保留可选保护；共同决定 CPU 预算 | B |
| managed-runtime-service L27 | M | W 平台 FS/动态包；D retained runtime import/qdevbotHome（362f6f1） | 合并有效 import，删过期常量 | B |
| managed-runtime-service L314 | S | W `status()` 改 async（3d68099）；D `findRetainedPython` + 同步 status（362f6f1） | 保留 retained API，全部 status 调用改 async | B |
| recent-projects L5 | M | W 私有原子写；D qdevbotHome | 两组都保留 | B |
| runtime-environment-service L15 | M | W 动态 distribution/超时/平台路径；D authority 类型/qdevbotHome | import 取并集，以动态 distribution 为准 | B |
| station-driver-capability-service L1427 | P | W `defaultSandboxExecutable()`；D 保存 `options` 回调（7afc5e7） | 保留 `this.options`，默认路径走平台 helper | B |
| station-driver-connectivity-runner L28 | M | W 隔离可执行文件/env；D qdevbotHome | 合并 import | W |
| station-resource-service L11 | M | W Windows 可执行文件/env；D qdevbotHome | 合并 import | W |
| supervisor-server L40 | M | W `pipeKeyPath`；D `closed: Promise` | 接口同时暴露两者 | E |
| supervisor-server L226 | M | W 写 pipe key；D 活动请求/关闭处理器 | 两段都保留 | B |
| supervisor-server L292 | S | W pipe 对端认证 + adapter 处理器；D 关闭感知处理器 | 认证之后运行 D 的处理器，保留 additionalMethods | B |
| supervisor-server L354 | S | W 清理 pipe key；D `closeSupervisor`/closed promise | 关闭幂等、可等待、清理 pipe key | B |
| test-tutorial-adapter-integration L232 | T | W 每个 driver 独立 adapter；D 共享 adapter | 对齐生产注入语义后只留一种期望 | B |
| test-station-safety-provider-authorization L149 | T | W 私有模式 helper；D 跨 snapshot 复用授权 | 两类断言都保留 | B |
| test-station-profile-revision L29 | M | import | 取并集 | E |
| test-runtime-environment L8 | M | import | 取并集 | E |
| test-runtime-environment L332 | T | W Windows managed 布局套件；D 迁移 fingerprint 测试 | 两个都保留 | B |
| test-managed-runtime L219 | T | W async 断链测试；D retained release 测试 | 都保留，统一 async | B |
| test-managed-runtime L280 | T | W venv 迁移/内容规则测试；D 缓存测试改名 | 全部保留，统一 await | B |
| test-managed-runtime L349 | T | W await status；D 新增"无源生成"反例 | 两个反例都保留 | B |
| test-local-runtime-driver L7 | M | import | 取并集 | E |
| desktop-ui/test-shell-prepare L296 | T | W 补丁队列 19→21；D 缓存/锁恢复测试 | 保留恢复测试，数量以实际补丁树为准 | B |
| desktop-ui/test-primary-workbench-source L595 | M | W 退出快捷键/菜单；D supervisor 关闭/Leave Running | 两组断言都保留 | E |
| desktop-ui/test-adapter-integration L15 | M | `parse` 与 `parse as parseYaml` | 统一命名 | E |
| desktop-ui/test-adapter-integration L395 | T | W AST 对象断言；D 字符串/对象断言 | 用解析后的语义断言 | E |
| fixtures/device-write-fence-runtime L372 | T | W 长启动超时 + 60s 覆盖；D 20s/30s | 用统一生产常量，测试覆盖只作用于 safety 阶段 | B |
| fixtures/device-write-fence-runtime L1152 | T | W `RUNTIME_START_TIMEOUT_MS`；D 60s + 30s safety | 与上一处同口径 | B |

合计：M 16，P 8，S 11，T 10，共 45。

## 最高风险的 5 处

1. `local-runtime-driver L3849–3874`：同时涉及冻结 Station、runtime fingerprint、snapshot 复核、Windows DLL/import 上下文。
2. `local-runtime-driver L3440–3546`：进程身份、attestation FD、Windows base interpreter 与回滚；错了会有安全问题或孤儿进程。
3. `supervisor-server L292/L354`：pipe 认证与优雅关闭的顺序错了会绕过认证或留下 supervisor。
4. `managed-runtime-service L314`：async `status()` 与 retained runtime 查找同时改变 API 与 runtime 选择语义。
5. `adapter L3613`：零消息历史修复与 Windows 未物化回退的取舍，直接影响会话可恢复性与审计完整性。

## 无冲突标记的隐患（这一部分）

1. 可移植状态根分裂：a13fda2 把多个服务迁到 `qdevbotHome()`，local runtime 仍有 `join(homedir(), ".qdevbot", ...)`。
2. async API 扩散：未冲突的调用方可能仍同步读取 `status()`。
3. runtime 布局：Windows `runtime/r`，POSIX `runtime/releases`。
4. instrMCP 动态端口：仍假定 8123 的代码会连错。
5. 冻结 Station runtime：控制启动路径可能仍用当前选择的 Python。
6. supervisor 协议：客户端可能不等关闭完成或绕过对端认证。
