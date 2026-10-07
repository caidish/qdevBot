# 附录 B：打包/前端/配置冲突（34 处）、PR #68、main #62

来源：只读侦察 lane（explorer），2026-09-30，基于冻结 SHA；instrMCP 与 `packageMacOS` 两处由编排者独立复核。
类别：M 机械 / P 平台合并 / S 语义重叠 / T 测试期望 / V 版本。W = Windows 线（feiniao0071），D = Desktop 线（Shenhao Miao）。
冲突现场可随时重建：`git -c merge.conflictStyle=zdiff3 merge-tree --write-tree <ours> <theirs>`（B1：006b0a4 与 c26bf24；B2：c26bf24 与 549b5f3；B3：8af81d3 与 c26bf24）。
分工（2026-09-30 项目经理裁定）：M、T、V 由施工代理直接处理；P、S 由施工代理逐条解释、项目经理拍板，见 `2026-09-30-unified-main-decision-ledger.md`。表中"负责"一列是侦察时的原始建议，已不再适用。instrMCP pin 一行已由 `docs/reports/2026-09-30-instrmcp-dependency-audit.md` 取代。

## B1. Windows × Desktop：打包、前端、配置（现场 `conflicts/P1_winhardening_x_desktop/`）

| 文件:行 | 类 | 两侧改动 | 建议 | 负责 |
|---|---|---|---|---|
| managed-runtime.lock.json:7 | V | constraintsSha256 三方都不同 | 用合并后的 constraints 重算 | 任一 |
| managed-runtime.lock.json:16 | V | instrMCP：W 2.4.3@a128d29，D 2.4.4@cdccd7c（两个 SHA 已核实存在，互相分叉，都不在 instrMCP 主干） | 见主文档步骤 0；mac 与 win32 两份 lock 同步 | Shenhao 定版本，feiniao 同步 |
| install-extension:99 | P | W 依赖哈希交给 stage-adapter 的 `excludeAdapterDependency`；D 把 `.map` 过滤扩成 `packagingNoise`（含 `.DS_Store`） | 结构取 W，过滤范围改为 packagingNoise | feiniao |
| install-extension:215 | P | W 拆出 `cleanupInterruptedInstallArtifacts`/`assertNoSourceMaps`；D 泄漏检查改为 packagingNoise | 同上 | feiniao |
| package-macos:31 | M | import | 都保留 | 任一 |
| package-macos:72 / :541 | P | W 按 `${targetSlug}` 区分平台；D 新增 `resolveManagedRuntimeBundlePath`（写死 `macos-`） | 用 D 的函数，加 targetSlug 参数，走 shellCacheDir | feiniao |
| package-macos:180 / :325 | P | W VS 探测、临时 .git、清 node_gyp 变量；D 仅 darwin 的 ripgrep/Electron 缓存预置 | 都保留 | feiniao |
| package-macos:344 / :392 | S | Code-OSS 依赖安装：W 带脚本的完整 `npm ci` + `vs2022_install`；D `--ignore-scripts` + 手动 electron install + 分目录 `npm ci`，PATH 用 `":"` | 建议 D 流程，PATH 改 `path.delimiter`，CXXFLAGS 仅 darwin，VS 变量传给分目录 npm ci，gulp 探测保留 W | feiniao 实施，Shenhao 复核 mac |
| package-macos:499 | P | W 泛化为 `packageDesktop(opts, platform)`；D 改名 `packageMacOSUnlocked` 加构建锁 | 改为 `packageDesktopUnlocked`，两个平台导出都加锁 | feiniao |
| package-macos:618 | S | W 构建后再装扩展（避 EMFILE）；D 构建放进 try，失败回滚 | 保留 D 的原子结构，把 W 的 `install()` 移进 try；`staged` 只在 W 侧定义 | feiniao |
| package-macos:676 / :755 / :808 | P | W 跨平台 resourcesRoot、exe 路径、Authenticode；D 只是缩进 | 取 W 内容、D 缩进 | feiniao |
| 0014-qdevbot-native-lifecycle.patch:21,40 | M | hunk 头行号偏移；D 新增 Jupyter cookie 迁移 | 不手工合并，按 series 应用后重新生成 | feiniao |
| prepare:33 | M | import | 都保留 | 任一 |
| prepare:293 / 346 / 368 | P | W `$remove` 与带重试的 `clearCache`；D 候选目录 + 原子替换 + 构建锁 | 用 D 结构，删除时加 W 的 `maxRetries` | feiniao |
| stage-adapter:9 | M | import | 都保留 | 任一 |
| stage-adapter:26 | V | W Electron pin、schema 5；D Pi 0.84.4、node20 补丁版本号 | 都保留 | 任一 |
| stage-adapter:224 / :307 | S | 缓存标记 W schema 5（含平台/arch/依赖哈希），D schema 4（含 undici/piPatch）；安装流水线 W 用 win32 npm-cli、`build_from_source:false`、裁掉异平台 native 包，D 暂存目录原子替换、undici 7.29、Pi 补丁、`build_from_source:true`、换 disturl | 合成 schema 6：D 原子流程为骨架，放入 W 的 win32 npm、prune、依赖哈希；ripgrep 支持 `rg.exe`；决定预编译还是源码编译 | feiniao 实施，Shenhao 复核 |
| SafetyBanners:11 | M | 解构字段不同 | 取并集 | 任一 |
| SafetyBanners:24 / :72 | S | 安全锁解除后：W 教程会话要求手动 Resume；D 可选 recovery Station 走新 Experiment | 建议优先级 recovery Station > 教程 > 普通恢复，文案分支分别写 | Shenhao 主导 |
| desktop-store:2864 | S | 同上 | `recoveryStationId ? false : tutorial ? toast 后 return : resume` | Shenhao 主导 |
| manual_test.md:275 | M | 两边各加一节 | 都保留；W 那节"未做任何 Windows 验证"已过期；重算 Results 计数 | feiniao |
| package.json:86 | V | file-type W ^21.3.1，D ^21.3.4 | 取 ^21.3.4 | 任一 |
| package.json:102 | V | yaml W 精确 2.9.0（W 的发布门禁依赖精确 pin），D ^2.9.0 | 决定是否精确锁 | 两人商定 |
| vitest.config:19 | M | exclude 项 | 都保留 | 任一 |

合计：M 8，P 13，S 8，V 5。`package-lock.json` 49 处冲突，重新生成。
（`package-macos.mjs` 实际有 12 个冲突标记，表中按逻辑块合并计数。）

无标记隐患（这一部分）：

1. `package-macos.mjs` 第 507、903、914 行三个同名 `export function packageMacOS`（编排者已复核）。
2. 自动合并进 try 块的代码写死 `.VSCode-darwin-` 与 `vscode-darwin-*-min-ci`。
3. 构建锁在 `.cache/qdevbot-desktop-shell`，与 W 迁移后的 shellCacheDir 不一致。
4. `useLockedLocalRipgrepBinary` 只认 `bin/rg`。

Pi/Node：`package.json` 自动合并为 Pi 0.84.4 精确版本与 `node >=22.19.0`，无冲突标记；`src/desktop/adapter.ts` 已改为 `@earendil-works` 导入；stage-adapter 校验 Pi 必须是 0.84.4。Electron 两侧都是 32.2.6。编排者已核实 Windows 线新增文件中没有仍引用 `@mariozechner` 的。

## B2. PR #68 × Desktop（现场 `conflicts/P2_desktop_x_pr68/`，13 个文件）

| 文件（冲突数） | 类 | 结论 |
|---|---|---|
| src/agent.ts（9） | V+S | #68 用 Pi 0.74 API（AuthStorage、`ModelRegistry.create`、写 `auth.json`），去掉 `registerConfiguredProviders` 与 `persistSessionImmediately`，`noExtensions` 只在 standalone/ephemeral 生效，完整模式会重新加载项目本地 Pi 扩展。取 D，补回 standalone 分支 |
| src/model-resolver.ts（1）、tests/test-model-resolver.ts | V | 取 D |
| src/cli.ts（3） | S | 取 D。#68 把 `qdevbotHome()` 改回 homedir（撤销 a13fda2），supervisor 关闭不等 `supervisor.closed`（撤销 6cf9ca9）。#68 的 desktop 模块延迟导入可保留 |
| src/mcp/instrmcp-adapter.ts（2） | M+S | 保留 #68 的 DeviceWriteBroker 结构化接口；cacheDir 用 `qdevbotHome` |
| src/tools/index.ts（1） | S | #68 把 `station_onboard` 加进完整/Desktop 模式，会绕过 Station 审阅、授权与沙箱探测。建议只在 standalone 启用 |
| workspace/TOOLS.md（1） | S | #68 新节插在 `sem_search` 与 `todo_write` 两条列表项之间；且 TOOLS.md 会进 Desktop 提示词，这节却写"non-Desktop Station"。建议移到 `src/prompts/standalone.ts` |
| tests/test-agent.ts（1） | T | 保留 #68 新测试；工具数 9→10 取决于 tools/index 的决定 |
| tests/test-mcp.ts（1） | M | 取 #68（多 USERPROFILE 重定向，超集） |
| tests/test-session-resume.ts | T | 取 D；#68 删了"不执行扩展、不创建 auth.json"安全测试 |
| manual_test.md（7） | M | 保留 D（发布系统读取它）；#68 硬件测试另起文件 |
| package.json（3） | V | Pi ^0.74.2 对 0.84.4、Node >=20.19 对 >=22.19、yaml 2.8.2 对 ^2.9.0，全部取 D |

无标记隐患：`surface:"standalone"` 已自动合并进 runInteractive 与 runJSON。默认 `qdevbot` 与 Docker E2E 的 `qdevbot -m`（`docker/agent/entrypoint.sh:83`）只剩 3 个工具（instrmcp、station_onboard、safety_check）。

#68 真正的新增（Desktop 落地后仍需保留）：

1. `src/tools/station-onboarding.ts`（7 个操作：SG384 只读/安全控制、Kinesis 只读 worker 等）
2. `src/prompts/standalone.ts`
3. `surface` 开关、`createStandaloneTools`、`allowedToolNames`
4. `resolveProviderApiKey`/`apiKeyEnv`（待确认是否新增；需接入 D 的 `registerConfiguredProviders`）
5. instrMCP adapter 结构化接口、CLI 对 desktop 模块的延迟导入
6. 测试与硬件测试记录

其余差异是 Desktop 代码的旧版本或变体，属于回退。建议先落 Desktop，再把 #68 rebase 到整合后的 main；rebase 后约剩新文件加 `agent.ts` 中约 40 行。

## B3. main #62 × Desktop（现场 `conflicts/P3_main_x_desktop/`）

Desktop 已有等价修复，实现不同、功能略少：

| 能力 | #62 `resolveSessionFile` | Desktop `resolveSessionFileById` |
|---|---|---|
| sessionId 真正生效，找不到或有歧义时报错 | 有 | 有 |
| 解析方式 | 按文件名，同步 | `SessionManager.list(cwd, dir)` 读会话头，异步 |
| 支持 ID 前缀、文件名、.jsonl 路径 | 支持 | 不支持 |
| 是否受 cwd 限制 | 不受 | 未确定（取决于 Pi 0.84 的 `list` 是否按 cwd 过滤） |

解法：

- `src/agent.ts:61`：M，取 D 的 import。
- `src/agent.ts:205`：S，只保留 D 的调用路径，把 #62 的前缀/路径支持并入 `resolveSessionFileById`；删掉重复的 `resolveSessionFile`（第 573 行）及自动合并进来的 `fs` import。
- `tests/test-session-resume.ts`：T，以 D 的 HOME 夹具为准保留 D 的 4 个测试；#62 测试的导入改为 `@earendil-works`，移植"恢复历史且不产生第二个文件"与"ephemeral 优先"；前缀歧义那条只在保留前缀支持时移植。
