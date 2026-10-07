# qdevBot 统一 main 施工计划

- 起草：2026-09-30
- 状态：项目经理已裁定（第 2 节），instrMCP 过渡方案已定。开工前置检查见第 3a 节。开工的唯一闸门是项目经理批准建整合分支（涉及分支操作）。当前进度和下一步见第 9 节。
- 配套文档：
  - 待拍板条目台账：`2026-09-30-unified-main-decision-ledger.md`
  - 冲突逐处分类：`2026-09-30-unified-main-conflicts-A-src-desktop.md`、`2026-09-30-unified-main-conflicts-B-shell-pr68-main.md`
  - instrMCP 依赖现状：`docs/reports/2026-09-30-instrmcp-dependency-audit.md`
- 本计划经过一轮独立评审，结论是有条件通过，15 条修改意见已并入。

## 1. 目标与完成定义

下一阶段的修补与开发都从同一个 main 结点开始。满足以下五条，才算这个结点成立：

1. main 包含全部仍在推进的代码线：Desktop（macOS）、Desktop 的 Windows 移植、main 自 07-05 以来的修复（#62）。
2. 全仓库只有一套工具链事实：一个 Pi SDK 版本、一个 Node 口径、一个 instrMCP pin。过渡期这个 pin 是 Shenhao fork 上的 `cdccd7c`（见第 2 节）；待拿到 instrMCP 上游管理权限后，再迁到 `caidish/instrMCP` 上，跟踪在 issue #69。
3. 只有一份活的待办清单：GitHub issues。已知缺陷全部登记为 issue，可以暂不修复，但不能只写在某条分支的 TODO 里。
4. 门禁有明确的执行位置，证据附在 PR 上：
   - 核心 CLI 测试、Windows 源码门禁：在本机 Windows 上用仓库自带的本地门禁脚本跑。
   - macOS 门禁：由项目经理与 Shenhao Miao 在各自的 Mac 上跑。
   - Actions CI 不作为施工期间的验证手段（见第 2 节"CI 计费"一行）。
5. 除 main 外，不再有长期存活的产品线分支；旧分支的末端以 tag 形式保留。

本轮不修复各条线已知的产品缺陷，包括 Windows 安装包 L4–L7、Desktop 的 LONG-03、#64–#67。例外是第 6 节列出的 10 处合并隐患：它们是合并本身造成的，本轮全部修复。

## 2. 项目经理裁定（2026-09-30）

| 事项 | 裁定 |
|---|---|
| main 与 Desktop | main 承载 Desktop |
| CLI/benchmark 原生 Windows | 方向继续，放到统一结点之后，以 issue 跟踪 |
| 已合并或已废弃的 9 个分支 | 已删除（恢复方法见 `.opencode/artifacts/branch-survey/deleted-branches-2026-09-30.tsv`，本机私有） |
| 冲突解决方式 | 方案 b：施工代理处理机械部分；P 类与 S 类由施工代理逐条解释，项目经理拍板（台账） |
| 10 处合并隐患 | 全部修复，不以"做不到"收场 |
| macOS 验证 | 项目经理和 Shenhao Miao 都有 Mac，两边同步 |
| 分支保护 | 不设保护规则。凡是创建、推送、删除分支，都先问项目经理 |
| 产品范围 | Windows x64 正式纳入产品范围 |
| 唯一待办清单 | GitHub issues |
| 本机开发时的 Docker E2E 冒烟 | 模型 `deepseek-flash`，密钥只从系统环境变量 `DEEPSEEK_API_KEY` 读取 |
| instrMCP pin（第二轮，同日） | 过渡期统一使用 Shenhao fork 的 `cdccd7c`（`AndrewWayne/instrMCP` 分支 `codex/qdevbot-kernel-ready-timeout`）。feiniao fork 上的 `a128d29` 暂不处理。项目经理拿到 `caidish/instrMCP` 管理权限后，自己把两边的功能合进上游，再做最终合并与兼容。待补、待修的功能全部记在 GitHub issue 里：issue #69 |
| evolve 分支 | 暂不删除 |
| CI 的 instrMCP 来源（第三轮，同日） | 改 CI：测试 Python 从 fork 安装 `cdccd7c`。拿到上游管理权限后，CI 改用上游（记在 issue #69） |
| 施工位置 | 在整合分支 `integration/unified-main` 上施工，main 保持在 8af81d3，直到步骤 5 才动。建分支与推送都要先经项目经理批准。建分支已于 09-30 批准 |
| CI 计费（第四轮，同日） | 施工期间不消耗 Actions 分钟。Windows 线的 workflow 本来就是按这个意图设计的：push 只在 `codex/qdevbot-desktop-windows` 上触发，另外只有指向 `codex/qdevbot-desktop-windows`、`qdevbot-desktop`、`main` 的 PR 和手动 dispatch 会触发。所以推送 `integration/unified-main` 本身不触发 CI；施工期间不开 PR，验证用本地门禁 `desktop/windows/Invoke-LocalL3.ps1`。步骤 5 开 PR 到 main 时会自动跑一次，是否接受这一次待项目经理定 |

DeepSeek 实测结果：API 接受 `deepseek-flash` 和 `deepseek-v4-pro` 两个名字；`deepseek-v4.1-flash` 返回 400。

## 3. 冻结基线

整合期间，下列分支不再接受推送。执行前需要通知 Shenhao Miao、feiniao0071、harleyru。

| 分支 | 冻结 SHA | 日期 |
|---|---|---|
| main | 8af81d35e36f24be69b7f1db1f12d87258a0742e | 07-10 |
| qdevbot-desktop | c26bf24ff7aaee73922099a03ec094bc546542c5 | 09-04 |
| codex/qdevbot-desktop-windows | a9a488643815ad4ef0a0f1f268b68009ecafaf84 | 08-23（是下一行的祖先） |
| codex/windows-release-hardening | 006b0a47420c2304a64a5ce3721dab80b3f415f7 | 09-16 |
| review/qdevbot-main-instrmcp-20260827（PR #68） | 549b5f319c6d6ec2d3e0b056ff67f86ccd963a4f | 08-27 |
| Windows_Release | 3468bfa755a3932875871534b8d16faaab2edaab | 06-10 |

测试基线：合并前后按测试 ID 做集合比较，不比较数量。

- **Windows（已取得）**：CI run 35001815862（09-15），跑在 006b0a4 上。strict L3 的 11 个套件全部通过；survey 共 1490 个测试，1458 通过、0 失败、32 pending。
- **macOS（待测）**：照 `2026-09-30-unified-main-macos-baseline-runbook.md` 在 c26bf24 上执行，把 zip 回传。执行人是项目经理或 Shenhao Miao。

## 3a. 开工前置检查（2026-09-30）

**已具备**
- 本机账号对 qdevBot 有写权限，可以推分支、开 PR。
- 两条主线从上次盘点后没有新提交，冻结 SHA 仍是最新。
- Windows 本机工具链齐全：Node 24.16（package.json 要求 ≥22.19，满足；打包脚本自己会用 `npx node@20.18.0`）、VS 2022 C++ 工具、uv、Docker 29.4、gh；C 盘剩余 192 GB，D 盘剩余 308 GB。
- instrMCP 的 `cdccd7c` 用 `caidish/instrMCP` 的 URL 按 SHA 也能 fetch 到，CI 里的"revision 是否存在"检查不会被卡。
- 两个 fork 的 `save_active_notebook` 协议相同，Windows 侧的调用代码可以直接沿用。
- managed runtime 的 constraints 已经把版本钉死为 `fastmcp==3.4.5`、`mcp==1.29.0`，所以 `cdccd7c` 缺上游 `fastmcp<4` 上限这件事不影响 Desktop（已记在 issue #69）。

**Pi SDK 的来源（09-30 核实）**
- qdevBot 从第一个脚手架提交 `c74378e`（02-11）起，就是把 Pi 当作 npm 依赖来用。git 历史里从来没有出现过复制进来的 Pi 源码。如果"复制源码"这件事确实发生过，那是在本仓库之外。
- `@mariozechner/pi-*` 是 `badlogic/pi-mono` 发布的包，npm 上已整体标记为 deprecated，提示改用 `@earendil-works/pi-coding-agent`。新包来自 `earendil-works/pi`，截至 09-30 最新版本是 0.99.2。
- 各线使用的版本：
  - main 与 Windows 线：旧包 0.69；
  - PR #68：新包 0.74；
  - Desktop：新包 0.84.4，精确锁定，08-28 发布。
- 统一后的 main 用 0.84.4。升级到更新版本不在本轮范围内。
- 嵌入方式：qdevBot 是一个把 SDK 当库来用的应用，不是 Pi 的插件。
  - `src/agent.ts` 自己构造 `Agent` 和 `AgentSession`，绕开了 `createAgentSession()`。
  - qdevBot 的能力都以 `customTools` 的形式注入。
  - Desktop 线把 Pi 的项目本地扩展发现关掉了（`noExtensions: true`），因为扩展是可执行代码。
  - 所以 Pi 的插件或扩展机制，qdevBot 自身没有用到。

**施工中必须处理、不阻塞开工（全部由施工代理完成）**

| 事项 | 处理 |
|---|---|
| CI 测的 instrMCP 与产品不一致：CI 从 PyPI 装 2.4.3。合并后 constraints 会写 2.4.4，CI 安装会直接冲突 | 改 `desktop-windows.yml`，改成从 fork 安装 `cdccd7c` |
| Node 口径：Pi 0.84.4 要求 Node ≥22.19，CI 用 `.nvmrc`（20.19.0） | 整合分支的第一个功能提交只把 `.nvmrc` 改成 22.19.0，先跑一次 CI，得到"Node 22 下的 Windows 基线"，然后再合入 Desktop。这样 Node 升级和 Desktop 合并两个变量分开验证。打包继续用 `npx node@20.18.0`（Electron 32 自带的是 Node 20） |
| DeepSeek 冒烟：qdevBot 的 `model.json` 只接受写死的 `apiKey`，不能从环境变量读 | 新增 provider 配置字段 `apiKeyEnv`（设计沿用 PR #68 的 `resolveProviderApiKey`），单独一个提交。#68 rebase 时去掉它自己那份重复实现。密钥不落任何文件。注意 `src/agent.ts` 里的两处"取第一个配置的 key"回退：`firstKey` 和 `configApiKeyResolver`。这两处也必须能解析 `apiKeyEnv`，否则会出现配置了却取不到 key 的情况 |
| Docker 冒烟需要 `qdevbench-sidecar-base:latest` 镜像，本机没有。本机 `D:\qdevbench` 是 BB-84C 的 fork，比上游 caidish/qdevbench 落后 9 个提交 | 在 `.opencode/artifacts/` 下全新 clone 上游 caidish/qdevbench，从里面构建镜像。你的 `D:\qdevbench` 不动 |
| macOS 基线 | 照 `2026-09-30-unified-main-macos-baseline-runbook.md` 执行，需要项目经理或 Shenhao 在 Mac 上跑 |

**需要项目经理配合的时间点**
- Windows 打包冒烟：自托管的 Windows GUI runner 看不到可用记录。打包 workflow 唯一一次运行是 09-09，失败；09-16 手动触发的那次排队后被取消。所以 Windows 的打包、启动、Tutorial 启停只能在本机跑，会在你的桌面上弹出 QDevBot Desktop 窗口。到那一步时先约时间。
- Actions 费用：施工期间不开 PR，推送整合分支不触发 CI（见第 2 节）。参考数字：一次完整的 PR 触发会跑 Windows strict（约 92 分钟）、Windows survey（约 50 分钟）和 Ubuntu（约 1.5 分钟）。私有仓库的 Windows 分钟按 2 倍计费，合计约 285 计费分钟，记在仓库所有者 caidish 的账上。
- 本机门禁 `desktop/windows/Invoke-LocalL3.ps1`：
  - 缓存根目录用参数 `-CacheRoot` 指到 `.opencode/artifacts/win-local-gate-cache`，不用默认的 `D:\qdevbot-cache`。
  - L3 里的 `codeoss-fixture` 会启动 Code OSS 的 Electron 窗口，会占用项目经理的桌面，所以每次跑 L3 都要先约时间。L0–L2 不弹窗，可以随时跑。
  - 这个脚本和 CI 一样，从 PyPI 装 `instrmcp==2.4.3`（第 267、273 行）。步骤 0 要一起改成从 fork 安装。

## 4. 施工顺序

```
步骤0  instrMCP 统一 pin 到 fork cdccd7c（I1 已裁定；lock 与 CI 同时修改）
步骤1  建 integration/unified-main（以 Windows 线为底）并推送，不开 PR             [已批准]
步骤2  merge qdevbot-desktop：施工代理处理机械部分 -> 台账逐条送审 -> 按裁定施工 -> 修 10 处隐患
步骤3  merge main（#62）
步骤4  验收
步骤5  用 merge commit 合入 main，打 tag unified-main-v0                             [先问]
步骤6  PR #68 在新 main 上重做
步骤7  待办迁到 GitHub issues，关闭 #63，旧线分支转 tag 后删除                         [先问]
```

以 Windows 线为底的理由：两个方向产生的冲突集合相同，但这个方向下，合并提交相对第一父提交只多出 Desktop 的 33 个提交和冲突解法，要审的内容最少。

以下做法不采用：
- 先合 #68：会把旧 API 回退带进 main。
- cherry-pick：同一区域的冲突要反复解。
- squash：会抹掉约 730 个提交的历史。

提交形状：
- 合并提交只放冲突解法；
- 每个台账裁定单独一个提交；
- 每处隐患修复单独一个提交；
- 审阅时用 `git show --remerge-diff`。

### 步骤 0：instrMCP 统一 pin

现状与推荐见 `docs/reports/2026-09-30-instrmcp-dependency-audit.md`。摘要：

- Desktop 线钉在 Shenhao 个人 fork 上的一串 qdevBot 专用修复（cdccd7c）。
- Windows 线在 08-19 误判这些提交"不存在"，退回 v2.4.3，再补了 1 个自己的提交（a128d29）。之后在 qdevBot 这一侧写了补偿代码。
- 项目经理裁定（09-30）：过渡期统一用 Shenhao fork 的 `cdccd7c`；上游合并由项目经理拿到 instrMCP 管理权限后自己做，跟踪在 issue #69。

施工内容（过渡期）：
1. qdevBot 的 macOS 与 win32 两份 lock 都钉 `cdccd7c`（2.4.4），重新计算 `constraintsSha256`。
2. CI 的测试 Python 当前是从 PyPI 装 `instrmcp==2.4.3`，要改成从 fork 安装 `cdccd7c`。PyPI 上的 2.4.4 是上游 `841f2e0`，不含 fork 功能，所以不能用。
   - CI 里"revision 是否存在"这一项检查，查的是 `caidish/instrMCP` 下的 commit API。已实测 `cdccd7c` 能通过 fork 网络查到，这一项不用改。
3. Windows 线在 qdevBot 这一侧写的补偿代码，按台账 I2 的裁定处理。换成 fork pin 之后，Windows 那段自己发布前端证明的代码可能和 instrMCP 原生的实现重复，这一点要在 Windows 的 real-runtime 测试里看清楚。
4. 最终迁回上游不阻塞统一结点，跟踪在 issue #69。

### 步骤 1：建整合分支

从 `codex/windows-release-hardening` 建出 `integration/unified-main`。它已经包含 `codex/qdevbot-desktop-windows` 和 PR #63 的全部内容。

施工期间不开 PR：`desktop-windows.yml` 的 pull_request 触发包含 main，一开 PR 就会计费。审阅按提交进行，用分支比较页查看：`https://github.com/caidish/qdevBot/compare/main...integration/unified-main`。

合并 Desktop 之前先落两个提交：
1. 本批 docs；
2. 把 `.nvmrc` 改为 22.19.0。

改完 `.nvmrc` 后，在本机跑一次 Windows 门禁（本地脚本会使用 `.nvmrc` 里钉的 Node），得到 Node 22 下的 Windows 基线，然后再开始步骤 2。L3 会弹窗，需要先约时间；时间约不上的话，先跑 L0–L2 作为基线。

### 步骤 2：合入 qdevbot-desktop

冲突共 79 处：机械 24、平台结构 21、行为决定 19、测试期望 10、版本 5。另外 `package-lock.json` 有 49 处冲突，采用重新生成，不逐处合并。

施工节奏：
1. 施工代理先解 M、T、V 类，重新生成 lockfile，按补丁队列重新生成补丁 0014。P 类与 S 类暂时取 Windows 一侧并加 `TODO(ledger:<ID>)` 标记，保证分支可以编译、CI 可以跑，但不据此声称通过。
2. 台账按主题分批解释，项目经理拍板。
3. 每个裁定一个提交，同时去掉对应的 `TODO(ledger:...)`。
4. 修 10 处隐患（第 6 节）。

Windows 线会被动升级：合并后 `package.json` 自动变为 Pi `@earendil-works/pi-*` 0.84.4 精确版本、`node >=22.19.0`。Windows 开发机与 CI 的 Node 需要升到 22.19 以上。

### 步骤 3：合入 main（#62）

2 个文件冲突。按台账 S13 处理：会话恢复只保留 Desktop 的实现，补上 #62 的 ID 前缀/路径支持；先确认 Pi 0.84 的 `SessionManager.list` 是否按 cwd 过滤，再补一条跨 cwd 恢复的测试。

### 步骤 4：验收（全部在整合分支的同一个 SHA 上）

1. `npm run build`、`desktop:typecheck` 通过。
2. Windows L0–L3（本机 `Invoke-LocalL3.ps1`）：失败的测试 ID 集合不能超出基线。基线是 006b0a4 的 CI 结果，以及步骤 1 在 Node 22 下跑出的本地结果。
3. macOS L0–L3 与 `npm test`：在两台 Mac 中至少一台上跑，失败集合不多于 c26bf24 的基线。证据附在 PR 上。
4. 第 6 节 10 处隐患各自的检查全部通过。
5. 打包冒烟：两个平台各做一次打包、启动、Tutorial 启停。
6. 跨平台依赖：重新生成的 lockfile 在另一个平台跑一次 `npm ci`；`prepare.mjs` 在两个平台得到同一个 `preparedSourceSha256`。
7. instrMCP 负向场景：端口被占用、冷启动 kernel、前端晚连接、前端 comm 断开、外部修改 notebook 后保存、只追加执行输出、`\n`/`\t` 字面量、analysis kernel 拿不到 control comm。
8. 核心 CLI 回归：`npx vitest run`、`pytest tests/test_compat.py`，外加一次 Docker E2E 冒烟。
   - 模型用 `deepseek-flash`，走 OpenAI 兼容接口 `https://api.deepseek.com`。
   - 现在的 `docker/agent/entrypoint.sh` 只接受 `ANTHROPIC_API_KEY` 或挂载的 `model.json`，所以冒烟要通过主机 `model.json` 配置一个 DeepSeek provider，密钥在运行时从环境变量传入，不写进任何文件。
   - benchmark 表现本轮登记为"未测"。

### 步骤 5：合入 main

开 PR 到 main，选 "Create a merge commit" 合入，打 `unified-main-v0` tag。此步先问项目经理。开 PR 会自动触发一次 CI（约 285 计费分钟）。是否接受这一次，由项目经理决定；如果不接受，就先从 workflow 的 pull_request 分支列表里删掉 main。

### 步骤 6：PR #68 在新 main 上重做

由 harleyru rebase 到新 main，只保留真正的新增内容：Station onboarding 工具、standalone 提示词与开关、`resolveProviderApiKey`、instrMCP adapter 的结构化接口，以及相关测试。台账 S14、S15 在这个 PR 里裁定。

### 步骤 7：收口

- 待办迁移到 GitHub issues，来源包括：`TODO.md` 顶部"Open release work"、`docs/desktop-reliability-portability-backlog.md` 的未决项、`TODO.md` 中 Windows 的 NO-GO 项、instrMCP 后续两项、"CLI/benchmark 原生 Windows"、benchmark 回归"未测"。每条 issue 注明来源位置。迁移完成后，在 `TODO.md` 与 backlog 顶部各加一行"已迁至 GitHub issues"，本轮不改动历史条目。
- PRD 修订：Windows x64 纳入产品范围，并注明当前安装包仍为 NO-GO。
- `AGENTS.md` 补充 Desktop 与 Windows 的结构，以及门禁命令。
- `desktop-windows.yml` 的 push 触发改为 main。
- PR #63 关闭，并注明内容已随整合 PR 进入 main。
- 分支处理（先问）：`qdevbot-desktop`、`codex/qdevbot-desktop-windows`、`codex/windows-release-hardening`、`Windows_Release` 打 `archive/<名>-20260930` tag 后删除分支。

## 5. evolve 分支

15 个 `evolve/issue-N` 分支，都是 06-21/22 自进化流程自动建的（`qdevbot/evolve/stages/fix.py` 按这个格式命名分支并推送）。

- 10 个已随 PR 合并，内容全部在 main 里：#11、#12、#13、#15、#19、#21、#23、#25、#27、#30。
- 5 个 PR 已关闭、未合并：#14、#16、#17、#18、#24。关闭理由都写在 PR 评论里（被 #50、#37 取代，或决定不走这条路），对应的 issue 也都已关闭。

项目经理裁定（09-30）：暂不删除，本轮不动。

## 6. 10 处合并隐患：全部修复，每处配一个能失败的检查

| # | 隐患 | 修法 | 检查 |
|---|---|---|---|
| 1 | `package-macos.mjs` 出现三个同名 `export function packageMacOS` | 保留一个导出，与 P12 一起重构为 `packageDesktopUnlocked` 加两个带锁的平台导出 | `node --check` 该文件；在两个平台各跑一次打包冒烟 |
| 2 | 自动合并进 try 块的代码写死 `.VSCode-darwin-`、`vscode-darwin-*-min-ci` | 改用 `targetSlug` 推导 | Windows 打包冒烟；新增一个断言：win32 构建路径中不出现 `darwin` |
| 3 | 构建锁在 `.cache/qdevbot-desktop-shell`，与 Windows 迁移后的缓存目录不同 | 锁放进 `shellCacheDir` | 两进程并发 prepare 的测试：第二个进程必须被锁挡住 |
| 4 | `stage-adapter.mjs` 只认 `bin/rg` | 按平台识别 `rg.exe` | 现有 stage-adapter 测试加 win32 用例 |
| 5 | 状态目录分裂：`qdevbotHome()` 与 `join(homedir(), ".qdevbot")` 并存 | 全部改用 `qdevbotHome()` | 用 `QDEVBOT_HOME` 指向临时目录跑一次，断言 homedir 下没有写入；另加源码扫描测试：`src/` 中不再出现 `homedir(), ".qdevbot"` |
| 6 | `status()` 已改为 async，仍有同步调用方 | 全部调用点改为 await | 用 TypeScript 类型检查拦截"把 Promise 当 status 用"的写法；加一条调用方单测 |
| 7 | runtime 目录：Windows 是 `runtime/r`，POSIX 是 `runtime/releases`，有代码写死 `releases` | 统一走布局 helper | managed-runtime 测试分别覆盖两种布局 |
| 8 | instrMCP 改为动态端口，仍有代码假定 8123 | 端口一律从运行时获取 | 端口被占用的负向测试：必须换端口并连上 |
| 9 | 冻结 Station runtime 后，控制启动路径可能仍使用当前选中的 Python | 启动路径统一走 retained runtime | 冻结后切换所选 Python，断言控制 kernel 仍用冻结的那个 |
| 10 | supervisor 协议：客户端可能不等关闭完成，或绕过 pipe 认证 | 客户端等待 `closed`；认证放在处理器之前 | 未认证连接必须被拒；关闭后 pipe key 必须被清理 |

## 7. 本轮不做：CLI 与 benchmark 在 Windows 原生运行

统一结点建成后以 issue 登记：

- 参考实现：`archive/Windows_Release-20260930`（06-10，38 个文件）。它基于旧 main，需要重写，不能直接合并。
- 待裁定：Windows_Release 在没有 Git Bash 时会退回 PowerShell；统一后的 main 要求必须有 bash 兼容 shell。
- 可复用：`src/qdevbot-home.ts` 与 Windows_Release 的 `QDEVBOT_HOME` 是同一件事。

## 8. 评审修订记录

采纳的修改：
- 用冻结点上实测的测试 ID 集合作基线。
- 增加双平台打包冒烟与跨平台依赖检查。
- 每处隐患配一个能失败的检查。
- instrMCP 只阻塞验收，不阻塞施工开工。
- lock 继续钉 git SHA。
- #62 的等价性改为"待确认 cwd 行为"。
- 用 merge commit 合入。
- 提前开 draft PR（后来被第 2 节"CI 计费"推翻：施工期间不开 PR）。
- 合并提交只放冲突解法。
- 去掉 silver benchmark 抽样。
- 不迁移 TODO 历史条目。
- evolve 分支登记处理。
- 删除分支前检查有没有以它为 base 的 PR。

评审曾判断 006b0a4 的 strict 门禁"很可能不是全绿"。取回 CI 产物后确认是全绿，Windows 基线据此设定。

## 9a. 施工进度（2026-09-30 晚，整合分支本地，尚未推送）

提交顺序（`git log --oneline 9fd9068..integration/unified-main`）：
- 步骤 0：`7a41217`（两份 lock 钉 cdccd7c）、`64b4535`（CI 与本地门禁改为从 fork 安装）。实装读回：venv 中 instrmcp 2.4.4，`direct_url.json` 指向 cdccd7c。
- 第 1 批台账解释：`0e606bf`。
- 步骤 2 合并：`547ec88`。冲突全部解决：M/T/V 类直接处理；P/S 类保留 Windows 一侧并标注 `TODO(ledger:<ID>)`；lockfile 已重新生成；补丁 0014 走补丁队列重新生成。
- 隐患修复第 1 波：
  - `9e769ee` H5 状态根；`5ab053d` H6 `status()` await；`c5aaac5` H7 runtime 布局。
  - H4 `6109e73` 已回退（`d6369ff`）。原因：它修的是一个已被删掉的函数，等 S11 裁定后随 S11 一起重做。
- 第 2–4 批台账解释：`477ac1c`。
- 独立评审之后的合并缺陷修正：
  - `2daf693`：补丁 0014 丢失的 "Leave Running" 分支；
  - `19955b9`：stage-adapter 中被误删的四个 Desktop 函数；
  - `8d9b8d1`：快照授权指纹校验；
  - `be75aca`：探测 worker 字节恢复到原样；
  - `b95a8d1`：CLI parity 清单哈希。

- 新隐患 H11（`f79c911`）：Desktop 新加的"死进程留下的草稿锁自动回收"，安全检查只认 POSIX 权限位，所以在 Windows 上从不生效。已改为用 Windows 线现有的私有 ACL 检查，并补了反例。
- 步骤 3 合并 main #62：`157345b`。S13 暂时保留整合分支一侧，并标注 `TODO(ledger:S13)`。#62 的完整编号恢复、ephemeral 优先两条测试已移植；按前缀、文件名、路径恢复的测试等 S13 裁定后再移植。

本地门禁 L0–L2（Node 22.19.0，`Invoke-LocalL3.ps1 -Level L2`）：
- `9fd9068`：全过。
- `0e606bf`：全过。
- `477ac1c`：L1 失败。原因是 Desktop 线改了 `harness-commands.ts`，但没有更新 parity 清单里的哈希，`b95a8d1` 已修正。
- `b95a8d1`：L2 共 519 条，515 过。失败的 4 条是：P14 三条，H11 一条（已修）。
- `157345b`（三线合一）：L0、L1 全过；L2 共 520 条，517 过。失败的 3 条都属于 P14，原因是 Desktop 的"准备源码时原子替换并加锁"还没有采用，属于预期失败。

评审确认、仍待裁定的缺陷：
- 原生退出：S08 裁定前，空闲时点 Quit 会弹出"QDevBot did not quit"。
- S12：选了修正后的 Station 仍会恢复旧 Experiment。
- H9（S04）：控制内核使用冻结的 Python，但 import 路径来自当前选中的 Python。
- S11：Windows 一侧的暂存流程缺少 Pi 0.84 在 Electron 的 Node 20 上运行所需的补丁，所以打包冒烟要等 S11 裁定后才能做。

## 9b. 施工进度（2026-10-01 傍晚）

- 项目经理第 2 轮的裁定已全部实现，经独立评审后并入整合分支：I2、快照编号、S01、S05、S06、S12、S13、C-x，以及 20 项技术合并。裁定内容见决策台账的"裁定记录"一节。
- 每一轮评审打回的问题都已修复并复审。打包脚本经过三轮复审，最后一轮结论为"有条件通过"，所附的必修项已经修完。
- 新发现并已修复的问题：
  - Windows 控制内核的环境变量里缺少 `ProgramData`。MeasureIt 用 Qt 画图时，显卡驱动会把日志目录建到当前盘的根目录（`D:\NVIDIA Corporation`）。这个问题会发生在研究员的电脑上。已修复，并在替换盘符上做了对照实验确认。我们自己误建的那个空目录已经删除。
  - 卡死事故：worker 运行测试时，遗留的后台进程一直占着输出管道，导致命令无法返回。此后所有测试都通过 `.superpowers/sdd/round2/run-isolated.ps1` 运行。
- 已开的 issue：
  - instrMCP 上游 #46（把 fork 里的修改合回上游）
  - qdevBot #70（`status()` 全量重新计算哈希）
  - qdevBot #71（打包事务不能抵御突然断电）
  - qdevBot #72（Windows 上 Supervisor 正常退出时退出码显示为异常中止）
- Windows 本地门禁 L0–L2：`86664bd` 上 526 项全过；`fbfe087` 上 534 项全过，没有跳过的测试。
- 仍待办：
  - Windows L3 和打包冒烟，需要项目经理给出时间段。
  - macOS 基线和验收，由项目经理或 Shenhao 执行。
  - 项目经理尚未裁定的两项：安全超时后在 App 内重新执行安全计划；教程被修正版 Station 恢复后没有下一步可走。
  - 步骤 5 起的后续工作。

## 9c. 无人值守夜间验收（2026-10-02 凌晨，项目经理授权）

- **测试残留**：真实用户目录 `~/.qdevbot` 下由测试生成的残留已整体移出，没有删除，暂存在本机 `.opencode/artifacts/quarantine-qdevbot-home-2026-10-02/`。施工期间测试已加入全局隔离和守卫；之后各轮门禁前后对比该目录，变化数均为 0。
- **Docker 端到端冒烟**：通过，reward=1。
  - 模型 `deepseek-flash`；密钥通过新增字段 `apiKeyEnv` 从环境变量读取（`27bc351`，评审修正 `fbe4bba..729e021`）。
  - 运行 564 秒，产出 3 个 `.db`、3 张图，以及 6.9 KB 的分析结论。
  - qdevbench 上游 sidecar 镜像当前无法构建出可用的 MCP 服务：fastmcp/mcp 没有设版本上限，安装到了 4.x/2.x，而 instrMCP 2.3.6 在这两个版本下无法导入。本次在本机加了一层版本钉住后才完成运行。修复建议已写成草稿，见 `.superpowers/sdd/round2/qdevbench-sidecar-issue-draft.md`。
  - Agent 在容器里执行了 `env`，密钥因此进入工具输出，被模型看到，也写进了本地日志。本地日志已脱敏。已开 issue #73（工具子进程不应继承密钥）和 #74（跨 provider 借用密钥）。
- **Windows L3**（`878d5da`，以"失败后继续"模式跑完全部套件）：

  | 套件 | 结果 |
  |---|---|
  | integration | 655/655 |
  | native-driver-capability-windows | 全过 |
  | native-driver-probe-windows | 44/44 |
  | custom-safety-runtime | 1/1 |
  | device-write-fence-runtime | 5/5 |
  | real-runtime | 250/251。失败的 1 项是计时上限 3.8 秒的测试，单独重跑 3/3 通过，上一轮也通过 |
  | codeoss-unit、codeoss-fixture | 无法运行 |

  后两项无法运行的原因：本机 Visual Studio 缺少 Spectre 缓解库，Code OSS 的原生模块编译失败（MSB8040）。安装这个组件需要管理员权限，经项目经理同意后才能装。Windows 打包冒烟因同一原因受阻。
- **夜间修复的 L3 问题**：
  - PKG-2 测试会意外加载到上层目录里的依赖，导致缺依赖的情况被掩盖：`8a4dfc7`。
  - 安装扩展时的目录替换，在 Windows 上偶发重命名被拒，已改为重试：`31cbc30`。
  - 实机测试回归 `a23c252`、`5211410`、`878d5da`。起因有三：Windows 线在 L3 之后自行把 instrMCP pin 改成了 fork，fork 要求连接绑定 notebook，旧测试没有按此打开连接；合并时两边的同一条断言被拼成了自相矛盾的一条；读取内核结果文件时存在竞态。
- 远端 `integration/unified-main` = `878d5da`，没有触发 CI。

## 9e. 阶段收尾（2026-10-03 晚）：交给 macOS 测试前的状态

**范围裁定（项目经理，2026-10-03）**：当前目标是把各分支功能汇集进 main。这一阶段只修导致测试不通过、无法合并的 bug；其余评审意见与缺陷登记为 GitHub issue，合并后集中修。Windows 退出行为保持不变（点 X 只关窗口，完全退出走托盘图标右键"退出"）。

**本阶段并入整合分支的内容**（9d 之后）：
- qdevBot 改钉 instrMCP 2.5.0 RC2（`84c7ece`），删掉多余的 httpx-sse 钉住，协议版本检查，握手失败与被拒会话的收尾。
- F1（同意等待硬上限 300 秒）、F3（同意页面断开即拒绝写硬件调用；Desktop 上同时暂停常规写入），含重连后重发前再查页面；命令行、STDIO、子 Agent 同样拒绝（裁定 F3-命令行）。内核忙误判断开的问题已贴到 instrMCP #48（comment 5971598266），qdevBot 侧不改（裁定 F3-忙内核）。
- Windows 打包冒烟修复（runtime 探测冷启动超时、清理保留真实错误）；所有 Desktop 子进程隐藏控制台窗口。
- Windows 顶栏：系统窗口按钮不再压住 QDevBot 按钮，空白处可拖动（项目经理在 150% 缩放、窗口化下确认）；Advanced Terminal 模式下停止确认框可用鼠标点击；无实验时 Stop/Emergency Stop 显示为禁用并说明原因；Advanced Terminal 每次点击都有反馈（shell 补丁 0022–0025）。
- macOS 测试手册：`docs/superpowers/plans/2026-10-03-unified-main-macos-test-runbook.md`（取代 9-30 的基线手册用于本轮）。

**登记为 issue、合并后再修**：#75（主页面 1280×800 按钮重叠）、#76（两个测试在 Windows 上注定失败；Windows 10 是否为门禁支持平台待定）、#77（boundaries 套件三项未定位失败）、#78（同意门禁与 MCP 会话的加固项）、#79（顶栏后续项，含"优雅 Stop 期间 Emergency Stop 被禁用"的待裁定项）、#80（控制内核启动偶发超时）。

**Windows 门禁**：正式 L3 在 `82cdd43` 全部通过（复用同一套补丁编译出的 Code OSS）：registry 27、compile、contracts 561、integration 661、Windows 驱动能力检查 2、驱动探测 44、codeoss-unit 19、实机 runtime 262、自定义安全提供方 1、硬件写入防护 5、codeoss-fixture 11/11。证据在 `.opencode/artifacts/branch-integration/gate-windows-82cdd43-L3-green`。此前在 `b66aea3`（产品代码相同，含 Code OSS 全量重建）的一次 L3 里，codeoss-fixture 的 WB-SAFE-FIX-01 因"控制内核启动超时（90 秒）"失败，当时同一台机器上另一条 lane 正在启动真实 JupyterLab 内核；同样的报错此前在打包检查里出现过一次。判断为负载相关的偶发问题，已登记 #80，原因未查明。

**下一步**：
1. 项目经理在 Mac 上按新手册跑 L0–L3、instrMCP RC2 场景 1–9、Desktop 检查；instrMCP 结果贴 #48，qdevBot 结果交回编排者。阻塞合并的问题修，其余开 issue。
2. instrMCP 打 `v2.5.0` tag 后：qdevBot 改钉 tag 对应提交（与 84c7ece 同一个），qdevbench#22 按主方案升级。
3. 步骤 5 合入 main：先问项目经理，并由他决定 CI 计费分钟怎么处理。

**仍待项目经理裁定（不阻塞合并）**：F1 自动保存三选一（A 保留自动保存加 Desktop 提示 / B 整个项目关自动保存 / C 写 JupyterLab 扩展）；安全超时后的"重新执行安全值计划"按钮；教程被修正版 Station 恢复后加"重新开始教程"；#73、#74 的修法；隔离文件夹 `.opencode/artifacts/quarantine-qdevbot-home-2026-10-02` 是否删除；Windows 10 是否为门禁支持平台（#76）；CLI 同意等待无上限是否向 instrMCP 上游提需求（#78 第 4 项）。

## 9d. 交接（2026-10-02 晚，上下文压缩前）：当前状态与下一步

**整合分支**：远端 `integration/unified-main` = `ee664cc`。施工期间不开 PR，推送不触发 CI，已核实 0 次运行。Windows L2 共 557 项，全部通过。

**Windows L3**：
- 在 `561cf7e` 上以"失败后继续"模式跑完，除 `codeoss-fixture` 外全部通过：integration 656、codeoss-unit 19、实机 runtime 251、自定义安全提供方 1、硬件写入防护 5、Windows 驱动沙箱 2 和 44。
- `codeoss-fixture` 失败的原因是 8 个原生模块没有编译，已在 `5a3d6f0..ee664cc` 修复，并经过评审。该项还没有重跑。
- Windows 打包冒烟尚未做。
- 以上两项都会弹窗，需要项目经理给出时间段。

**instrMCP**（项目经理同时维护上游）：
- caidish/instrMCP#48 规定：2.5.0 一个版本里同时包含 fork 功能、验收中发现的 3 个问题（A1–A3），以及迁移到 fastmcp 4 / mcp 2（#41）。
- 新候选版 **RC2 = `84c7ece8c21cf7a7a31769a4f43f725393976940`**，即上游 main 的当前头，来自 PR #49。版本号为 2.5.0，依赖限制为 `fastmcp>=4.0.10,<5`、`mcp>=2.2.0,<3`，上游 CI 10 项全绿，尚未打 tag。
- 维护者在 #48 请求 qdevBot 做两件事：在 Windows 和 macOS 上跑场景 1–9，以及"重启后会话过期"检查。
- 验收通过后，维护者会打 `v2.5.0` tag（指向 84c7ece）、发布到 PyPI，并关闭 #41、#46、#48。如果验收不通过，就把失败项发给维护者，在同一个版本号下修。
- 注意：A3 的心跳机制要求前端扩展和内核包来自同一次构建，升级后必须重新加载 JupyterLab。

**下一步顺序（编排者）**：

1. **把 qdevBot 改为钉 RC2，不弹窗。** 新开一个干净的 lane，基于 `ee664cc`：
   - 两份 lock 的 instrmcp 改为 version 2.5.0、revision `84c7ece…`；constraints 改为 `instrmcp==2.5.0`、`fastmcp==4.0.10`、`fastmcp-slim==4.0.10`、`mcp==2.2.0`、`uncalled-for==0.4.0`，并新增 `mcp-types==2.2.0`、`httpx2==2.13.1`、`httpcore2==2.13.1`、`truststore==0.10.4`。以上依赖已经在两个平台上求解验证过，Windows 和 macOS 都要重新求解确认，然后重新计算 constraintsSha256。
   - CI（`desktop-windows*.yml`）和本地门禁（`Invoke-LocalL3.ps1`）里的 instrMCP 安装地址，从 fork 改为 `git+https://github.com/caidish/instrMCP.git@84c7ece…`。之前对旧候选版做的 `f877535` 可以作为参考，它没有并入。
2. **在 Windows 上做 RC2 验收，不弹窗。** 重建门禁使用的 Python 环境，然后：
   - 跑 #48 的场景 1–9；
   - 跑"重启后会话自动重建"，包括 `%mcp_restart`、`%mcp_close` 加 `%mcp_start`、工具栏重启三种方式，要求服务端返回 404，且 qdevBot 只重新初始化一次、只重试一次；
   - 跑实机 runtime、自定义安全提供方、硬件写入防护三个套件。
   - 参考：im25 和 mcpre 两条 lane 的场景脚本在 `.opencode/artifacts/lanes/scratch-im25/scen`。
   - 结果贴到 #48，帖子里不能出现私有仓库的信息。
3. **项目经理给出时间段后，做最终的 Windows 弹窗验收。** 在钉了 RC2 的提交上跑正式的 L3，包括 `codeoss-fixture`，再做打包冒烟（打包、启动、教程启停）。之所以排在第 1、2 步之后，是因为安装包和最终证据必须包含最终版本的 instrMCP。
4. **macOS**：由项目经理或 Shenhao 跑基线手册、L0–L3，以及 RC2 的场景 1–9。各 lane 报告里的 Mac 检查项汇总在 `.superpowers/sdd/round2/*-report.md`，需要整理成一张清单交给他们。
5. instrMCP 打出 `v2.5.0` tag 后：qdevBot 的 revision 改为钉这个 tag 对应的提交（与 84c7ece 是同一个），qdevbench#22 按主方案升级。之后进入计划第 4 节的步骤 5：合入 main，这一步必须先问项目经理。

**常设规则**：
- 所有 worker 运行测试都必须通过 `.superpowers/sdd/round2/run-isolated.ps1`，见 round3/round4 的 common brief。
- 测试已经加了全局隔离、真实用户目录守卫和临时目录守卫。项目经理裁定：产品写入 `~/.qdevbot` 属于正常行为；往临时目录乱写被禁止。
- DeepSeek 密钥只从环境变量读取。项目经理之后会自己更换密钥。

**仍待项目经理裁定的事项**：
- 安全超时之后，App 内是否提供"重新执行安全值计划"；
- 教程被修正版 Station 恢复后，没有下一步可点；
- issue #73（工具子进程继承密钥）、#74（跨 provider 借用密钥）的修法；
- 暂存的测试残留 `.opencode/artifacts/quarantine-qdevbot-home-2026-10-02` 是否删除，推荐删除。

## 9f. 2026-10-04 裁定后状态

项目经理已对 9e 的待裁定项作出决定：

- F1 自动保存采用 A，记录在 qdevBot #82：保留项目级自动保存，外部改动时给 Desktop 提示，300 秒同意上限保留。
- 安全阶段超时后追加研究员专用“重新执行安全值计划”按钮，记录在 #83；新的安全读回仍是解锁条件。
- 修正版 Station 使旧 Tutorial 无法继续时追加“重新开始教程”，记录在 #84。
- #73 只做工具子进程环境隔离，不做本轮输出值打码。
- #74 移除跨 provider 密钥回退；所选 provider 没有自己的 key 就明确失败。
- Windows 10 是门禁支持主机；通知检查不能把 Win10 整机拒绝，需补 Win10 Action Center 路径或明确单项兼容处理。决定已写入 #76。
- CLI 同意等待无上限单独向 instrMCP 提需求，标记为不阻塞 v2.5.0，见 instrMCP #50。
- quarantine 已删除。

**Mac 验收**：Mac agent 的结果入口是 qdevBot #81。当前结果不能算合并通过：L2 contracts、L3 integration、native-driver-probe-macos、real-runtime 四个 suite 仍失败；codeoss-unit、codeoss-fixture、MCP、F1/F3 边界测试等已通过。Mac 侧继续在 #81 直接回复完整回归表；不需要项目经理转贴。

## 9g. Mac 修复并入（2026-10-05）

- Mac agent 在 #81 修完四个失败 suite，并修了人工复核发现的两个 Mac 界面问题（标题栏不能拖动、禁用按钮悬停无提示，shell 补丁 0026）。Mac 完整 L0–L3 在 `8b2938d` 通过（1614 项测试 + 4 条命令，0 失败 0 跳过），项目经理在 Mac 上实际确认拖动与提示恢复，安装包重建并通过签名校验。
- 候选分支 `codex/macos-unified-main-acceptance`（`963e4f0`，相对 `8b2938d` 只多 TODO.md 与 manual_test.md）以合并提交 `2ba707f` 并入整合分支；除文档外与 `8b2938d` 逐字节相同。
- 独立评审：接受。不阻塞的后续项登记在 #85（其中一项：0026 的悬停提示在 Windows 上也生效，禁用按钮会出现两个同样内容的提示；按整合阶段裁定不在本分支修）。
- Windows 正式 L3 在 `2ba707f` 全部通过（含重建 26 个补丁的 Code OSS）：contracts 562、integration 661、驱动能力检查 2、驱动探测 44、codeoss-unit 19、实机 runtime 262、自定义安全提供方 1、硬件写入防护 5、codeoss-fixture 13/13（含两项新的 Mac 界面测试），D: 盘根无新增，无残留进程。证据：`.opencode/artifacts/branch-integration/gate-windows-2ba707f-L3-green`。
- 在 #81 请 Mac 侧做一项可选检查：用 conda 的 Python 跑 station-draft 测试（#85 第 2 项，判断是否真有回归）。
- conda 检查结果（#81 comment 6006425735）：用 conda-forge Python 3.12.11 跑 station-draft 测试 14 过 1 失败，"指定指纹 Python 校验"返回不可导入，判断为 `ec3d81a` 引入（临时目录旁链接整个 `lib/` 后 Python 把临时目录当成安装位置，conda 环境没有 `pyvenv.cfg`，前缀检查拒绝）。影响 Mac + conda 下修订 Station。**项目经理裁定（2026-10-05）：阻塞合并，修。** 修复由 Mac 侧在 #81 完成（先在 `45b147a` 上对照确认原因，再修，uv/conda/venv 都要通过，不放宽前缀检查，补 conda 回归测试，重跑 Mac 完整门禁和打包签名），之后编排者合并并重跑 Windows 门禁。
- conda 回归已修（2026-10-06）：Mac 侧先在 `45b147a` 上对照确认（15/0/0）、在 `dbcc14b` 抓到真实报错（"selected environment is not a verified Python prefix"），确认为 `ec3d81a` 引入。修复 `9a9045c` 从已核对指纹的程序字节里读出它真正加载的 libpython，只链接那一个文件，不再把整个 `lib/` 搬到临时目录；前缀检查和全部身份校验不变，Windows 路径不变。另有三个测试同步修正（`21ab616`、`3856ae7`、`ac1f2fb`，只修测试里的时序与计数，不放宽断言）。Mac：conda 下 station-draft 18/0/0、实机 runtime 260/0/0，完整 L0–L3 1623 项 0 失败 0 跳过（含 conda 与 venv 回归用例），安装包重建并签名校验通过。
- 独立评审接受，无阻塞项；后续项（conda 回归用例在没设 `QDEVBOT_TEST_CONDA_PYTHON` 时会静默消失等）登记在 #85。
- 整合分支快进到 `ac1f2fb`。Windows 正式 L3 在 `ac1f2fb` 全部通过：contracts 568、integration 661、驱动能力检查 2、驱动探测 44、codeoss-unit 19、实机 runtime 262、自定义安全提供方 1、硬件写入防护 5、codeoss-fixture 13/13；D 盘根无新增，无残留进程。证据：`.opencode/artifacts/branch-integration/gate-windows-ac1f2fb-L3-green`。Mac 侧工作到此结束。

## 9h. instrMCP v2.5.0 发布与工作区合并（2026-10-06）

- 工作区：项目经理把 qdevBot、instrMCP、qdevbench 放进 `D:\qdevSystems` 统一管理，由同一个会话负责三个仓库。门禁与 lane 脚本、32 个工作克隆的来源地址已从 `D:\qdevBot` 改到新路径。
- instrMCP **v2.5.0 已发布**：tag 指向 `84c7ece`（两平台验收过的 RC2），GitHub Release 由 BB-84C 发布（项目经理选 A），PyPI 由发布流程自动上传成功（run 37419617674；以往每次自动上传都失败）。instrMCP #41、#46、#48 已关闭；两个 release 分支已删除（SHA 记在 #48 关闭评论里，可恢复）。新开后续 issue：#51（内核忙时页面被误判断开）、#52（客户端专用名字改中性名）、#53（构建时写入 package.revision）；#50 仍开着。CHANGELOG 补全走 PR instrMCP#54，等项目经理合并。
- qdevBot **无需改锁**：两份锁按 40 位提交号钉 `84c7ece`，正是 tag 指向的提交（按提交号钉比按 tag 名更严格）。qdevBot #69、#81 已关闭。
- qdevbench #22：分支 `chore/sidecar-instrmcp-v2.5.0` 把 sidecar 升到 `v2.5.0` 并去掉镜像里单独的 fastmcp/mcp 版本行；待 Docker Desktop 启动后从零重建镜像、跑通 QDB_11I1RKMGG 冒烟（deepseek-flash），再推送并开 PR 给项目经理合并。
- qdevbench #22 冒烟已通过（2026-10-06，项目经理修好 Docker 并把存储移到 D 盘后）：`--no-cache` 全新构建 sidecar 成功（instrmcp 2.5.0 / fastmcp 4.0.11 / mcp 2.3.0，比 qdevBot 钉的 4.0.10/2.2.0 新，但在 instrMCP 声明范围内，且 mcp 2.3.0 仍接受协议 `2024-11-05`）；第一次冒烟发现 qdevbench 在 Windows 检出时把 `healthcheck.sh` 转成 CRLF（本机 Git `core.autocrlf=true`），健康检查永远不过、agent 不启动——在 qdevbench `.gitattributes` 加 `*.sh` 与 `docker/**` 用 LF 检出后重建，sidecar healthy，QDB_11I1RKMGG 端到端 reward=1（deepseek-flash，473 秒，2 个数据库 2 张图），途中 CLI 同意门禁 0 次拒绝、工具 0 报错、输出文件不含密钥。修复在 qdevbench PR #23（两个提交，`Closes #22`），等项目经理合并后 #22 自动关闭。qdevBot 自己的仓库已声明全部 LF 检出，不受影响。
- 合入 main 前剩余：项目经理合并 qdevbench PR #23（以及不阻塞的 instrMCP PR #54）；然后问项目经理合入 main 与 CI 计费分钟（维护者动作；Windows 与 Mac 的 RC2 验收结果都已在 instrMCP #48）→ qdevBot 改钉 tag、qdevbench#22 升级 → 问项目经理合入 main 及 CI 计费分钟的处理。

## 9i. PR #86 的 CI 修复与合入 main（2026-10-06 至 10-07）

项目经理授权：PR #86（`integration/unified-main` → main）CI 全绿后由编排者合并，不绿就继续修。第一轮 CI（run 37539909126，head `36aa159`）三条腿全红；之后推了五批修复，每批一个原因、一个提交，第六轮全绿后合并。只有第一条动了产品代码，而且只影响产品不发布的 Linux；其余都是测试或测试环境问题。

| 轮次 | run | head | 结果 | 原因 | 修复提交 |
|---|---|---|---|---|---|
| 1 | 37539909126 | `36aa159` | Ubuntu、Windows L2、survey 全红 | ① Code OSS 原生模块清单只覆盖 win32/darwin，Linux 上清点出空列表也判通过；② Windows 上测试复制 venv 时用基础解释器覆盖了 venv 启动器，sys.prefix 指到 venv 外；③ 测试写死 venv 的 `Scripts` 布局，而 CI 的解释器是独立 CPython | `e5dc734`（产品：清单未覆盖的平台明确拒绝）、`afeec47`、`62be168` |
| 2 | 37551153051 | `e5dc734` | Ubuntu 绿；Windows L2 569/570，survey 1 项红 | GitHub Windows runner 的 TEMP 是 8.3 短名 `C:\Users\RUNNER~1\...`；Python 报长路径，产品指纹用 Node `realpathSync` 保留短名，逐字比较不等 | `4461a30`（测试副本放到长路径下）；产品侧登记 #87 |
| 3 | 37556480407 | `4461a30` | Ubuntu、survey 绿；L3 仅 1 项超时 | 真实沙箱探针测试在 CI 上本来就要 41–50 秒，60 秒上限太紧 | `e6221b9`（探针测试改用全局 180 秒默认；运行时副本测试 120→240 秒） |
| 4 | 37562588163 | `e6221b9` | Ubuntu 绿；L3 Code OSS 1 项、survey 1 项红（各自在另一个 job 里是绿的） | 慢 runner 上的两处首次等待：Code OSS 冷启动用了 30 秒默认；JupyterLab「文件已更改→还原」后只等 15 秒 | `68ea591`（分别放宽到 90 秒、60 秒）；还原后的机制登记 #88 |
| 5 | 37570652606 | `68ea591` | Ubuntu、Windows L3 全绿；survey 1 项红 | 产品把 JupyterLab 自动保存设成每秒一次，instrMCP 和产品又会直接写控制 notebook 的磁盘文件，二者交错时 JupyterLab 弹「文件已更改」。fence 夹具第二次 `notebook_add_cell` 没处理这个弹窗（第一次有处理）；辅助函数「还原」后读到的磁盘副本已经含标记单元，单元数永远回不到原值 | `c31cc9b`（两处 MCP 写入都把「还原」处理保持到同意点击之后，并断言写入成功；辅助函数改为等页面稳定、删掉被带回的标记、只在原始单元数且无标记时退出）。独立 oracle 评审后按其三条意见修改 |
| 6 | 37579126463 | `c31cc9b` | **全绿** | — | — |

第六轮证据：L3 门禁 11 个 suite 全过（contracts 570、integration 661、驱动能力 2、驱动探测 44、codeoss-unit 19、实机 runtime 262、自定义安全提供方 1、硬件写入防护 5、codeoss-fixture 13）；survey 1671 过、0 失败、39 跳过（与此前各轮同一批，其中 30 个是 macOS 专用沙箱测试）；Ubuntu contract 全过。下载到 `D:\qdevSystems\.opencode\artifacts\unified-main\ci-86\run6`。

**合并**：2026-10-07 07:54 UTC，`gh pr merge 86 --merge --match-head-commit c31cc9b`。main = `346b51c`（merge commit，父提交为旧 main `8af81d3` 与 `c31cc9b`，文件树与 `c31cc9b` 完全一致）。合并没有触发新的 CI。整合分支保留。计划第 4 节步骤 5 的 `unified-main-v0` tag 尚未打，等项目经理确认。

本地复现与本地环境：
- Linux 腿：`node:22-bookworm` 容器（`qdb-ci86-` 前缀），contract 8 过 2 跳过。容器和失败 lane 留下的 runner 容器、镜像已全部删除。supervisor-bridge 在容器里因 root 用户环境失败，CI 上一直是绿的，不算缺陷。
- Windows：按 CI 形状构建的独立 CPython（`lanes\scratch-ci86\ci-python`）和本地门禁 venv 两种解释器各跑一遍；完整 L2 570/570。
- TEMP 路径过深会让 shell-prepare 夹具的 `git apply` 撞上 Windows 260 字符上限（18 项假失败），本地跑门禁用 `.opencode\artifacts\gt`。
- 工作区搬家遗漏：本地门禁 venv（`win-local-gate-cache\python-qcodes\.venv`）的 `jupyter-lab.exe`、`jupyter.exe`、`pip.exe` 写死了旧路径 `D:\qdevBot\...` 的解释器，搬家后一启动就退出，所以 10-06 以来本地凡是要起 JupyterLab 的测试都跑不了。已用门禁脚本自带的 `-RefreshPython` 重建，`jupyter-lab` 4.6.2 正常。同样带旧路径的还有 e2e venv 和四个旧 lane 草稿目录里的 venv（`scratch-im25`、`scratch-rc2`、`scratch-rr`、`t-tb3`），未处理。
- 强制复现 #88：在控制启动后临时改写磁盘上的 notebook（保留标记、改动内容），新辅助函数记录到「文件已更改→还原」和卡死状态 `2/1`，随后删掉标记并通过；临时注入和调试行已撤回，未提交。

新登记 issue：#87（8.3 短名路径下运行时指纹被拒，阶段二）、#88（机制已定、已修，保持开放观察几轮 CI）。研究员侧同一个弹窗（agent 写控制 notebook 时 JupyterLab 弹「文件已更改」）就是 #82（F1 方案 A），阶段二处理。

下一步：步骤 6（harleyru 在新 main 上重做 PR #68）、步骤 7 收口，然后阶段二集中修 issue。

## 9j. 步骤 6：PR #68 由编排者接手重做（2026-10-07）

项目经理裁定（2026-10-07）：`unified-main-v0` tag 先不打；PR #68 由我们接手，在新 main 上重做后合入 main；之后进入步骤 7。

- **S14、S15 裁定**（已写入台账 F 节）：独立模式用显式开关 `--standalone`，不加时命令行、`-m`、RPC 和 Docker 基准测试保持完整工具；`station_onboard` 只在独立模式出现，完整命令行和 Desktop 都不提供。
- **做法**：从 main `346b51c` 开分支 `feat/standalone-station-onboarding`，逐文件比对 #68（`549b5f3`，基于旧 main `8af81d3`）。#68 的大部分差异是 main 里已有新版的旧代码（Pi 0.74 API、去掉 Windows shellPath、去掉 CLI 同意门禁、删掉"不执行扩展、不建 auth.json"安全测试等），这些一律保留 main。真正移植的是：`station_onboard` 工具（SG384 只读/安全控制、Kinesis 只读 worker、受管 Station 启动文件）、独立模式提示词、`createStandaloneTools`、agent 的独立分支、`--standalone` 开关与 RPC 透传、CLI 对 Desktop 模块的延迟导入、相关测试、#68 的硬件测试记录（移到 `docs/manual-tests/station-onboarding-hardware.md`，`manual_test.md` 保持 main 不动）。移植代码的提交都带 `Co-authored-by: RuSH`。
- **评审**：独立 oracle 评审结论"改后可合"。已按评审修：测试草稿目录挪出仓库、SG384 前面板 BNC 输出纳入互锁（项目经理裁定"现在就修"）、独立模式提示词不再声称"不接触硬件"、删掉钉死 Pi 版本的测试、CLI 拒绝测试加一次性 home 和超时、仪器名拒绝 Windows 保留名/大小写冲突/会覆盖启动脚本全局变量的名字、硬件记录补全为 #68 原文五条、补 S15 提示词断言和 RPC 真实会话测试。另外发现 BNC 修复要求研究员旧驱动源码里必须出现 `ENBL?`，会让不碰 BNC 的正常源码装不上，已撤回这条要求（互锁属于生成模板本身）。
- **SG384 互锁行为验证**（无硬件）：用门禁 Python + 真 qcodes + 假仪器驱动生成的适配器：BNC 开着时改频率、改功率、开 RF 全部拒绝且一条写命令都没发；两路都关时改频率正常写入并回读；写入被仪器拒绝时同时发出 `ENBL 0` 与 `ENBR 0`，两路都回到关。证据：`.opencode/artifacts/pr68/sg384-check/result.json`。
- **项目经理裁定"保持原样、登记 issue"**：`confirm` 是 agent 自己填的参数、"激活"会改写共享的 instrMCP 配置 → #89（连同撤销激活、路径用 realpath、IDN 校验等评审后续）。
- **新登记**：#90（独立模式下 `/loop`、`/goal`、`/compact` 和 RPC `goal.*` 仍可用；没有工具结果裁剪）、#91（核心 CLI 测试在 Windows 上有 16 项失败，CI 不覆盖；本次改动前后同样 16 项）。

## 9k. 步骤 7：开放待办迁移与文档收口（2026-10-07）

项目经理裁定：开放待办迁移到 GitHub issues；`TODO.md` 与 `docs/desktop-reliability-portability-backlog.md` 从此只保留历史记录。精确的来源与 issue 对照如下：

| issue | migrated item |
|---:|---|
| #93 | Make the imported station.yaml control-ready: authorize its exact driver revisions and run the isolated driver check |
| #94 | Release journey: local MockDAC Project/Experiment with a real credential, then stop and reopen |
| #95 | Release journey: authorize and probe the QDB driver revision, then run a QDB benchmark journey through Desktop Use |
| #96 | Build one final distributable and repeat the simulation, MockDAC and QDB journeys on that artifact |
| #97 | Clean-Mac acceptance of the packaged app |
| #98 | Human acceptance on real hardware, plus VoiceOver/manual UX (lab handbook) |
| #99 | REL-02: restore third-party driver dependencies after the external Conda/venv is deleted or overwritten |
| #100 | REL-03: 20 consecutive start/stop/recover cycles without a consent-frontend timeout; bounded cookie count |
| #101 | REL-04: verify the 127.0.0.1 Jupyter entry in the final app (minor) |
| #102 | REL-05: process-tree acceptance for the crash and upgrade paths |
| #103 | Two Projects running at the same time: acceptance (backlog contradicts itself) |
| #104 | PKG-01: fresh-clone dependency install leaves .git/hooks unchanged |
| #105 | PKG-02/03/04: accept prepare/package rollback and the single build lock in a real packaging run |
| #106 | LONG-01: real 7–8 day packaged run plus fault injection |
| #107 | LONG-02: full cross-version flow for installed-package drivers and a month-old Session |
| #108 | LONG-03: safety mechanism can lock itself out after implementation updates |
| #109 | Windows: packaged L4–L7 evidence on the interactive GUI runner for one exact SHA (release NO-GO umbrella) |
| #110 | Windows: verify on a clean native Windows x64 machine (dependencies, ConPTY, junctions, pipe ACL, relocation, launch) |
| #111 | Windows: symlink no-follow guarantee is never exercised (Developer Mode off) |
| #112 | Windows: migrate remaining chmodSync/fchmodSync call sites to native ACLs |
| #113 | Windows: build a purpose-specific Jupyter test host; lifecycle cases are skipped on Windows today |
| #114 | Windows: release evidence for named-pipe DACL, server identity and restart/takeover |
| #115 | Windows: move 8 inline platform guards onto isGroupOrWorldAccessible |
| #116 | Optional: signed-distribution evidence with a real release certificate (not a release gate) |
| #117 | Native Windows CLI and benchmark |
| #118 | Benchmark performance after the unified-main integration is untested |

已有 issue 覆盖的条目不重复开：`status()` 每次重算整个 runtime 哈希 → #70；核心 CLI 测试在 Windows 上的 16 项失败 → #91。没有开 issue 的：stage-adapter 标记契约（TODO.md:1013，已有测试覆盖 schemaVersion、平台与架构）；托管 runtime 源码位置（TODO.md:1016，已写进 `AGENTS.md`）；Windows 历史上的几条 NO-GO（TODO.md:1086、:1100、:1116，已被后来的全绿门禁取代，留作历史）。计划原文"instrMCP 后续两项"没有点名具体条目，对应的 instrMCP 后续工作已在 instrMCP 仓库 #50–#53 跟踪。#113 的正文按 CI 证据补了一条更正评论（本地运行时驱动那条在 Windows L3 里其实是跑的）。

同一天完成的步骤 7 其他各项：
- **CI 触发**（项目经理裁定：只保留 PR 触发）：`desktop-windows.yml` 删掉旧功能分支的 push 触发，不加 main 的 push 触发；`pull_request` 只剩 `[main]`；手动触发保留。理由：PR 阶段的 CI 跑的就是合并后的结果，再在 main 上 push 触发等于每次合并多花约 285 计费分钟。对应的契约测试同步改成检查"没有 push 触发、PR 只针对 main、保留手动触发"。
- **PR #63** 已关闭，评论说明内容随 #86 进入 main。
- **旧分支归档**（项目经理裁定：连 Mac 验收分支一起）：先打 tag、核对 tag 与分支末端一致，再删分支。
  - `qdevbot-desktop` → `archive/qdevbot-desktop-20260930`（c26bf24）
  - `codex/qdevbot-desktop-windows` → `archive/codex/qdevbot-desktop-windows-20260930`（a9a4886）
  - `codex/windows-release-hardening` → `archive/codex/windows-release-hardening-20260930`（006b0a4）
  - `Windows_Release` → `archive/Windows_Release-20260930`（3468bfa；唯一一个有 1 个提交不在 main 里的，原生 Windows CLI 的参考实现，#117 引用这个 tag）
  - `codex/macos-unified-main-acceptance` → `archive/codex/macos-unified-main-acceptance-20261007`（ac1f2fb）
  - 保留：`main`、`integration/unified-main`、#68 的分支（#92 合并后关闭 #68 但不删它的分支）、15 个 `evolve/*`（09-30 裁定不动）。
- **PRD**：加"修订记录"一节，并在三处原文标注修订：Windows x64 纳入产品范围（不含 ARM64、WSL）；当前 Windows 安装包仍为 NO-GO（#109）；Windows 10 是门禁支持的主机（按 10-04 裁定，通知检查仍需 Win10 路径，#76）；代码签名可选、不是门禁（#116）。文件名不变（发布登记表按路径引用它）。
- **AGENTS.md**：改正"通过 `createAgentSession()` 嵌入 Pi"（实际直接构造 `Agent` 与 `AgentSession`）和 `.Codex/agents/`（实际在 `.claude/agents/`）；补上三种运行面（完整命令行、`--standalone`、Desktop）、Desktop 目录结构、发布门禁命令、Windows 本地门禁、托管 runtime 源码位置、Docker 的 `apiKeyEnv`；"更新 TODO.md"改为"待办以 GitHub issues 为准"。
- **`TODO.md` 与 backlog** 顶部各加一行迁移说明，历史条目不改。

步骤 6 收尾（2026-10-07）：PR #92 合入 main，merge commit `f638da1`（父提交为 `346b51c` 与 `e6fd943`，文件树与 `e6fd943` 一致；合并未触发新的 CI）。#92 的 CI 跑了两轮：第一轮 Ubuntu、L3 全绿，survey 有一项失败——`c31cc9b` 新加的"写入必须成功"断言抓到了 instrMCP 桥接的原话"Notebook changed on disk while preparing to save; retry the operation"（JupyterLab 每秒自动保存落在桥接两次读哈希之间，桥接会撤回插入的单元并要求重试；PR #86 第五轮那次 30 秒点击超时就是它），`e6fd943` 让夹具只对这句话有限重试，详见 #88 评论。第二轮 Ubuntu、L3（11 个 suite）全绿，survey 第一次被 60 分钟的作业时限取消（测试本身要跑 48–54 分钟，加准备时间正好压线），只重跑 survey 作业后 1671 过、0 失败。本 PR 把 survey 作业时限放宽到 90 分钟。#68 已关闭并指向 #92，它的分支保留。

## 9. 交接：当前进度与下一步（2026-09-30 上下文压缩前）

写给接手施工的代理（同一会话压缩后，或另开的并行会话）。

**当前状态**
- 本批 docs 全部未提交，放在本机 `D:\qdevBot` 的 main 工作区里（main = 8af81d3），共 6 个文件：
  - `docs/reports/2026-09-30-instrmcp-dependency-audit.md`
  - `docs/superpowers/plans/2026-09-30-unified-main-*.md`，共 5 个
- 远端还没有建任何新分支。
- 已完成：
  - 删除 9 个分支（SHA 与恢复命令在 `.opencode/artifacts/branch-survey/deleted-branches-2026-09-30.tsv`）；
  - 开了 issue #69（instrMCP 上游收口）；
  - 取得 Windows 基线（CI run 35001815862）。
- 台账里的 P、S 条目一条都还没有解释，也没有拍板。只有 I1 已裁定。

**下一步（依次）**
1. 项目经理 09-30 已批准建分支。操作如下：
   - `git switch -c integration/unified-main origin/codex/windows-release-hardening`。未跟踪的 docs 会随工作区一起带过去；这些文件名在 Windows 线里都不存在，不会冲突。
   - 第一个提交：docs。第二个提交：`.nvmrc` 改为 22.19.0。
   - push，不开 PR。
   - 约时间，在本机跑 `Invoke-LocalL3.ps1`，结果作为 Node 22 下的 Windows 基线。
2. 通知项目经理可以在 Mac 上跑基线。手册路径：`https://github.com/caidish/qdevBot/blob/integration/unified-main/docs/superpowers/plans/2026-09-30-unified-main-macos-baseline-runbook.md`。
3. 步骤 0 与步骤 2 的机械部分：
   - lock 改钉 `cdccd7c`。CI 和本地门禁都改为从 fork 安装，涉及 `desktop-windows.yml` 第 66–69、250–253 行，`desktop/windows/Invoke-LocalL3.ps1` 第 267、273 行，把其中的 `instrmcp==2.4.3` 换掉。
   - merge `origin/qdevbot-desktop`，先解决 M、T、V 类。
   - P、S 类先取 Windows 一侧，并加上 `TODO(ledger:<ID>)` 标记。
4. 台账按主题分批向项目经理解释。建议的顺序：I2 → E（会话）→ C（安全与 supervisor）→ B（runtime 启动）→ D（打包）。
   - 每条都要写清楚：两边各自为什么改、不同选择的后果、推荐方案、怎么验证、证据。
   - 裁定写回台账，每条裁定单独一个提交。
5. 修复第 6 节列出的 10 处隐患，每处单独一个提交，每处都要带一个能失败的检查。

**约束**
- 凡是建分支、推送、删分支、合 main，都要先问项目经理。
- 施工期间不开 PR，也不手动 dispatch workflow，不消耗 Actions 分钟。验证一律用本机门禁；跑 L3 之前先约时间，因为会弹窗。
- DeepSeek 冒烟：模型用 `deepseek-flash`，密钥只从环境变量 `DEEPSEEK_API_KEY` 读取，不写进任何文件、日志或提交。
- 本机的 `D:\qdevbench` 不要动。
- 系统临时目录禁止写入。临时产物一律放在 `.opencode/artifacts/`。
- Windows 打包冒烟会在项目经理的桌面上弹出窗口，做之前先约时间。

**施工中要核实、再登记为 issue 的观察**（目前还没有开 issue）
1. **凭据可能串到别家 provider。**
   - `src/agent.ts` 在当前 provider 没配 key 时，会拿"第一个配置了 key 的 provider"的 key 顶上。涉及两处：`firstKey`，以及 `configApiKeyResolver`。
   - Desktop 只在"精确模型解析"时拦住了这种回退（c26bf24 `src/agent.ts:231-238`），`configApiKeyResolver` 那处没拦。main 和 Windows 两处都没拦。
   - 后果：同时配了多家 provider 时，可能把一家的 key 发到另一家的 endpoint。
   - 要做的：在整合分支上确认实际触发路径，然后开 issue。
2. **`AGENTS.md` 对 Pi 用法的描述和代码不一致。**
   - 文档写的是"Embeds Pi-Agent SDK via createAgentSession()"，代码实际绕开了 `createAgentSession()`。
   - 放在步骤 7 更新 `AGENTS.md` 时一起改。
3. **main 在普通模式下会加载项目本地的 Pi 扩展。**
   - main 上 `noExtensions` 只在 ephemeral 模式为真；Desktop 已改为始终为真。
   - 整合后以 Desktop 为准。需要核实合并结果确实是 `noExtensions: true`。

**本机私有调查产物**（`.opencode/artifacts/`，不进仓库，但都可以重建）
- `branch-integration/conflicts/P1_* P2_* P3_*`：zdiff3 冲突现场，以及逐文件的提交来源和提交信息。可以用各附录开头给出的 merge-tree 命令重建。
- `branch-integration/baseline-windows-006b0a4/`：Windows 基线的 CI 产物，含 strict L3 的 `result.json` 和 survey 的 `vitest-survey.json`。
- `instrmcp-survey/instrMCP/`：instrMCP 的克隆，已经加好 `AndrewWayne`、`feiniao0071` 两个 remote，也 fetch 了上游所有 PR 的 head。`patches/` 里是 fork 提交的补丁，已排除构建产物。
- `mac-baseline-src/per-suite.mjs`：手册 2.6 节用到的逐 suite 运行脚本的原件，已经过 `node --check` 检查。
