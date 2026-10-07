# 统一 main：待项目经理拍板的条目台账

用途：整合过程中凡是需要做行为或平台结构决定的冲突，都记在这里。施工代理逐条用平白语言解释，项目经理拍板，裁定写回本文件的"裁定"列。之后的施工只以这里的裁定为准，同一问题不重复请示。

条目来源：
- `2026-09-30-unified-main-conflicts-A-src-desktop.md`
- `2026-09-30-unified-main-conflicts-B-shell-pr68-main.md`
- `docs/reports/2026-09-30-instrmcp-dependency-audit.md`

计数口径：侦察时按冲突标记计，P 类 21 处、S 类 19 处。本台账把改的是同一件事的标记合并成一个决策单元，另外补上 instrMCP、#62、#68 相关的条目。

解释的交付形态：每个单元给出以下五项，按主题分批送审。
1. 两边各自为什么改；
2. 不同选择会带来什么用户可见的后果；
3. 推荐做法；
4. 如何验证；
5. 证据（文件与提交）。

## 当前状态（2026-09-30 晚）

- 已裁定：I1。
- 合并提交 `547ec88` 已在整合分支上落地。每个 P/S 条目的代码位置暂时保留 Windows 一侧，并在原处标注 `TODO(ledger:<ID>)`。
- A 到 E 的解释已写好，等项目经理拍板：
  - 第 1 批（I2、S01、S13）：`2026-09-30-unified-main-ledger-batch1-I2-S01-S13.md`
  - 第 2 批（C：P08、S06、S08、S12，另加 C-x）：`2026-09-30-unified-main-ledger-batch2-C-safety-supervisor.md`
  - 第 3 批（B：P02–P07、S02–S05、S07）：`2026-09-30-unified-main-ledger-batch3-B-runtime-launch.md`
  - 第 4 批（D：P09–P14、S09–S11）：`2026-09-30-unified-main-ledger-batch4-D-packaging.md`
- 每批文件末尾的"需要项目经理拍板的具体问题"就是要裁的内容。下表"推荐"列是侦察阶段的初步建议，已被各批解释取代。
- F 类（PR #68）放到步骤 6。

## 裁定记录（2026-09-30 晚 至 2026-10-01，项目经理）

下面的裁定优先于本文件其余各表中的"推荐"列。每条裁定已由施工代理实现、经独立评审，并在整合分支上单独提交（提交说明里写明 `Ledger: <ID>`）。

| ID | 裁定 | 实现要点 |
|---|---|---|
| I2（含 P01、隐患 H8） | 删掉 Windows 线在 qdevBot 里模仿 instrMCP 的代码，改用 instrMCP 原生能力 | 证明只由 instrMCP 写；端口由系统分配并读回；不再补发"服务就绪"；Windows 平台适配全部保留 |
| 前端证明的快照编号 | 不再要求 | 仍要求本次启动的一次性校验码 |
| S01 | 历史文件缺失时明确报错，告诉研究员对话历史缺失，建议开新对话 | 没有 Agent 活动的空会话仍补写空文件并记审计 |
| S05 | 删掉 Desktop 线新增的无上限正式设置 | 测试用覆盖（5–60 秒）保留，正式默认值不变。项目经理追问的"超时后仪器停在半路"另见下文"待议" |
| S06 | macOS 与 Windows 都用 15 秒 CPU、20 秒墙钟 | Windows 原生沙箱同步改为 15 秒，策略版本升到 `/4`；驱动能力检查保持 8 秒（与 macOS 一致）；CPU 超限报"探测超时" |
| S12 | 修正版 Station 优先新开 Experiment，其次教程手动继续，其余自动恢复 | 用修正版 Station 恢复过的旧 Experiment 被后端永久禁止再启动控制或续接，只读使用不受影响；横幅提供"用修正版新开 Experiment"的按钮 |
| S13 | 允许跨文件夹恢复，照抄 Codex/OpenCode | 全局查找；接受完整编号、唯一前缀、文件名、.jsonl 路径；在会话原文件夹运行，与当前文件夹不同时打印一行警告；`--cwd` 可覆盖 |
| C-x | 按推荐 | 指纹校验恢复；控制内核自检"运行的 Python 就是启动器选的那个"；放宽的安装包比较在两个平台生效 |
| R1 | 开 issue | issue #70 |
| P02–P14、S02–S04、S07–S11 | 若确属技术合并，就执行推荐 | 已执行，均为两个平台功能都保留、按平台分开走 |

2026-10-03 新增裁定（项目经理，按推荐）：

| ID | 裁定 | 实现要点 |
|---|---|---|
| F3-忙内核 | 拒绝照旧；请 instrMCP 区分"内核忙"与"页面真断了" | qdevBot 侧行为暂不改（页面判定为断开时仍拒绝 Agent 的写硬件调用并暂停常规写入）；测量说明已贴到 instrMCP #48（comment 5971598266），等上游修 |
| F3-命令行 | 命令行版也要"页面断开即拒绝"，宁可多拒一次 | CLI、STDIO、子 Agent 连接 instrMCP 时同样在每次写硬件调用前检查页面，页面不在就拒绝 |
| Windows 退出 | 保持当前逻辑不变 | 点窗口 X 只关窗口，后台 supervisor 继续运行；完全退出只通过右键托盘图标里的"退出" |
| 整合阶段范围 | 当前目标是把各分支功能汇集进 main；修 bug 不是这一阶段的任务 | 只修导致测试不通过、无法合并进 main 的 bug；其余评审意见和缺陷一律登记为 GitHub issue，合并后集中修 |

待议（2026-10-01 新增，未裁定）：
- 安全阶段超时后，正在调的通道停在中途值，App 内没有"重新执行安全值计划"的办法（只能在前面板手动调好后点"验证"解锁）。建议见第 2 轮汇报。
- 教程在早期阶段被修正版 Station 恢复后，界面只说明原因，没有可点的下一步。

## 台账外新增条目（解释与评审中发现，2026-09-30）

| ID | 问题 | 推荐（初步） | 裁定 |
|---|---|---|---|
| C-x | 自动合并在没有冲突标记的情况下删掉了 Windows 线的三处身份校验：控制内核"实际 Python 与授权记录一致"、快照的 runtime 指纹必须等于授权指纹、已安装包授权的严格比较 | 指纹那一处已恢复（`8d9b8d1`，评审判为无代价）。另两处见第 2 批 C-x.1、C-x.3 | 指纹一处已按合并缺陷修复，其余待裁 |
| R1 | `status()` 每次调用都会把整个托管 runtime 重新算一遍哈希（Windows 约 50 秒） | 本轮不改，开 issue | |

## A. instrMCP 相关（先于其他条目裁定）

| ID | 问题 | 推荐（初步） | 裁定 |
|---|---|---|---|
| I1 | 统一 pin 选哪条线 | Desktop 的 fork 线（cdccd7c）作为基底，合入 upstream main 的 3 个提交；`a128d29` 不再单独保留 | **09-30 裁定**：过渡期直接用 Shenhao fork 的 `cdccd7c`，不做组合提交；`a128d29` 暂不处理。上游合并由项目经理拿到管理权限后自己做，跟踪在 issue #69 |
| I2 | Windows 在 qdevBot 侧做的补偿怎么处理：kernel 启动脚本里自己发布前端证明；只走固定端口、旧签名的 `_do_start_server()` | 换成 fork pin 后移除，改用 instrMCP 原生能力；Windows 平台适配全部保留。要先在 Windows real-runtime 上确认这两套实现不会重复发布 | |

## B. 进程与 runtime 启动（`src/desktop/local-runtime-driver.ts` 等）

| ID | 位置 | 问题 | 推荐（初步） | 裁定 |
|---|---|---|---|---|
| P01 | local L2635 | Windows 发出前端 `server_ready`；Desktop 改为动态 MCP 端口 | 先完成动态绑定，再发 ready（与 I2 联动） | |
| P02 | local L2754 | 解释器选择：Windows 用 `defaultDesktopPython`/homedir；Desktop 用 env 回退 + `qdevbotHome()` | 保留平台解释器选择，runtime 根目录统一用可移植根 | |
| P03 | local L3125 | PATH 和环境变量：Windows 按平台构造，Desktop 用 POSIX 写法 | 按平台生成，不能用 POSIX PATH 覆盖 Windows | |
| P04 | local L3354/L3362 | kernel spec：Windows 写启动上下文，Desktop 写 runtime import 路径 | 两样都写进去 | |
| P05 | local L3440/L3546 | 启动 kernel 进程：Windows 走 base interpreter 并做句柄/身份保护；Desktop 直接起 venv 的 Python | Windows 走自己的路径，POSIX 保持原样 | |
| P06 | local L3727 | 子进程关闭：Windows 有界关闭句柄；Desktop kill 进程组 | 按平台分别处理 | |
| P07 | local L5781 | 生命周期结束：Windows 关闭句柄/FD；Desktop kill 脱离的进程树 | 两条路径并存 | |
| S02 | local L2736、L3027/L3040 | runtime 缓存：Windows 缓存 distribution/启动上下文，Desktop 按 kernel 缓存 runtime | 缓存键包含 Python 身份，返回两边的元数据 | |
| S03 | local L3172 | 启动布局：Windows 校验 pywin32 布局，Desktop 保存 environmentRoot/scriptsPath | 合成一个对象，包含 import 路径、DLL 目录、root、scripts | |
| S04 | local L3849–L3874 | 启动控制 kernel：Windows 重读 snapshot 并校验启动上下文；Desktop 使用冻结的 `controlRuntime` | 两者都保留；扩展 `writeKernelSpec` 的参数，不丢失 DLL 信息 | |
| S05 | local L5145 | 超时优先级：测试覆盖值、声明式固定值、配置值 | 测试覆盖 > 声明式固定 > 配置 | |
| S07 | managed-runtime-service L314 | Windows 把 `status()` 改成 async；Desktop 新增 retained runtime 查找，且 `status()` 仍是同步 | 保留 retained 查找，所有调用点改为 async | |

## C. 安全、沙箱与 supervisor

| ID | 位置 | 问题 | 推荐（初步） | 裁定 |
|---|---|---|---|---|
| P08 | station-driver-capability-service L1427 | 沙箱可执行文件默认路径（Windows 平台 helper）与 Desktop 保存的 `options` 回调 | 保留 `this.options`，默认路径走平台 helper | |
| S06 | macos-driver-probe-sandbox L148 | 驱动探测 CPU 预算：Windows 5 秒并允许 `resource` 缺失；Desktop 15 秒 | 保留"缺失时的保护"，CPU 预算待定 | |
| S08 | supervisor-server L292/L354 | Windows 的 named pipe 对端认证 + 清理 pipe key；Desktop 的关闭感知处理器 + `closed` promise | 先认证，再运行 Desktop 的处理器；关闭必须幂等、可等待，并清理 pipe key | |
| S12 | SafetyBanners L24/L72、desktop-store L2864 | 安全锁解除后如何恢复：Windows 要求教程会话手动 Resume；Desktop 允许另选一个 recovery Station 并新建 Experiment | 优先级：recovery Station > 教程 > 普通恢复 | |

## D. 打包与构建（`desktop/shell/*`）

| ID | 位置 | 问题 | 推荐（初步） | 裁定 |
|---|---|---|---|---|
| P09 | install-extension:99/:215 | 打包过滤范围：Windows 用哈希排除依赖；Desktop 用 `packagingNoise`（含 `.DS_Store`） | 结构用 Windows 的，过滤范围用 packagingNoise | |
| P10 | package-macos:72/:541 | runtime bundle 路径：Windows 按 `targetSlug` 区分平台，Desktop 写死 `macos-` | 用 Desktop 的函数，参数化平台 | |
| P11 | package-macos:180/:325 | 平台准备步骤：Windows 探测 VS 等，Desktop 预置 darwin 缓存 | 两边都保留 | |
| P12 | package-macos:499 | Windows 泛化成 `packageDesktop`；Desktop 加了构建锁 | 改为 `packageDesktopUnlocked`，两个平台都加锁 | |
| P13 | package-macos:676/:755/:808 | 跨平台 resourcesRoot、exe、签名 | 取 Windows 的内容，用 Desktop 的缩进 | |
| P14 | prepare:293/:346/:368 | 源码准备：Desktop 用候选目录原子替换 + 锁；Windows 删除时带重试 | 用 Desktop 的结构，加上 Windows 的重试 | |
| S09 | package-macos:344/:392 | Code-OSS 依赖在 win32 上怎么安装：Windows 用完整 `npm ci`；Desktop 用 `--ignore-scripts` 分步安装 | Desktop 流程 + `path.delimiter`，CXXFLAGS 只在 darwin 设置，VS 变量要传下去 | |
| S10 | package-macos:618 | 构建失败回滚的结构里，Windows 的"构建后再装扩展"放在哪 | 保留 Desktop 的原子结构，把安装步骤移进 try | |
| S11 | stage-adapter:224/:307 | adapter 依赖暂存：缓存标记 schema 4 与 5 合并为 6；原生模块预编译还是源码编译；disturl | Desktop 的原子流程为骨架，放入 Windows 的 win32 npm、prune、依赖哈希 | |

## E. 会话

| ID | 位置 | 问题 | 推荐（初步） | 裁定 |
|---|---|---|---|---|
| S01 | adapter L3613 | 零消息会话缺历史文件时，按可恢复处理还是按失败处理 | 待解释 | |
| S13 | agent.ts（main #62） | 会话恢复只保留 Desktop 的实现，并补上 #62 的 ID 前缀/路径支持；需先确认是否按 cwd 过滤 | 待解释 | |

## F. PR #68（步骤 6，在新 main 上重做时裁定；项目经理 2026-10-07 决定由编排者接手重做）

| ID | 问题 | 推荐（初步） | 裁定 |
|---|---|---|---|
| S14 | standalone 作为默认 CLI 模式，还是作为显式开关 | 显式开关。按现状，默认 CLI 和 Docker E2E 只剩 3 个工具 | **项目经理 2026-10-07：显式开关。** 加 `--standalone` 才进入独立模式；不加时命令行、RPC、Docker 基准测试保持完整工具 |
| S15 | `station_onboard` 是否对 Desktop 模式开放 | 只在 standalone 下开放，避免绕过 Desktop 的 Station 审阅、授权与沙箱探测 | **项目经理 2026-10-07：只在独立模式。** 完整命令行与 Desktop 都不提供 |

## 由施工代理直接定、不送审的

- M、T、V 类全部条目。`yaml` 是否精确锁定版本：采用 Windows 线的精确锁 `2.9.0`，因为发布门禁依赖精确 pin；`file-type` 取 `^21.3.4`。
- `package-lock.json` 重新生成；补丁 0014 按补丁队列重新生成。
- 10 处无标记隐患：全部修复，每处配一个能失败的检查（见主计划第 6 节）。

## 2026-10-04 裁定与 Mac 验收入口

| 事项 | 裁定 | 后续入口 |
|---|---|---|
| F1 自动保存 | 采用 A：保留项目级 JupyterLab 自动保存；检测控制 Notebook 外部改动后在 Desktop 明确提示；保留 300 秒同意上限 | qdevBot #82 |
| 安全超时后的安全值计划 | 追加研究员专用的“重新执行安全值计划”按钮；仍须新的安全读回才能解锁；Agent 不得调用 | qdevBot #83 |
| 修正版 Station 恢复 Tutorial | 追加“重新开始教程”按钮；不得恢复已退役的旧 Experiment | qdevBot #84 |
| #73 工具子进程密钥 | 只做环境隔离：工具子进程不得继承 provider/API key 环境变量；本轮不做输出值打码 | qdevBot #73 comment |
| #74 跨 provider 密钥回退 | 移除回退；所选 provider 没有自己的凭据就明确失败，不借用其他 provider 的 key | qdevBot #74 comment |
| Windows 10 门禁主机 | Windows 10 算支持平台；不得拒绝整套门禁。通知检查需要 Win10 Action Center 适配或明确的单项兼容路径 | qdevBot #76 comment |
| CLI 同意等待 | 单独向 instrMCP 提需求，超时与前端断开取消不阻塞 v2.5.0 | instrMCP #50 |
| quarantine | 已删除 `.opencode/artifacts/quarantine-qdevbot-home-2026-10-02`（198 文件，815657 bytes） | 已完成 |

2026-10-05 追加：Mac + conda 下"指定指纹 Python 的 Station 校验"失败（本轮 `ec3d81a` 引入的回归），项目经理裁定为阻塞合并、合并 main 前修复；修复在 qdevBot #81 由 Mac 侧完成，分析见 #85。

Mac 验收直接在 qdevBot #81 回报，不再由项目经理手工复制消息。2026-10-03/04 的 Mac 结果暂不能作为合并通过：L2 contracts、L3 integration、native-driver-probe-macos、real-runtime 四个 suite 仍失败；codeoss-unit、codeoss-fixture、MCP、F1/F3 等已通过。Mac agent 应在 #81 继续回归，并保留原始失败证据。

## 2026-10-07 裁定（项目经理）

| 事项 | 裁定 | 落点 |
|---|---|---|
| `unified-main-v0` tag | 先不打 | — |
| PR #68 | 由编排者接手在新 main 上重做，合入 main | PR #92 |
| S14、S15 | 显式开关 `--standalone`；`station_onboard` 只在独立模式 | 本台账 F 节 |
| SG384 前面板 BNC 输出 | 现在就修：任何写入和打开 Type-N 前要求两路输出都关，写入失败时两路都关 | PR #92 |
| `station_onboard` 的 confirm 与激活 | 保持 #68 原样，登记 issue | qdevBot #89 |
| CI 触发 | 只保留 PR 进 main 的触发，不加 main 的 push 触发 | `desktop-windows.yml` |
| 旧分支 | 计划里的 4 个加 Mac 验收分支，一起打归档 tag 后删除 | 计划 9k |
| 签名发布证据 | 开 issue，标为可选 | qdevBot #116 |
