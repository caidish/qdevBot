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

## F. PR #68（步骤 6，在新 main 上重做时裁定）

| ID | 问题 | 推荐（初步） | 裁定 |
|---|---|---|---|
| S14 | standalone 作为默认 CLI 模式，还是作为显式开关 | 显式开关。按现状，默认 CLI 和 Docker E2E 只剩 3 个工具 | |
| S15 | `station_onboard` 是否对 Desktop 模式开放 | 只在 standalone 下开放，避免绕过 Desktop 的 Station 审阅、授权与沙箱探测 | |

## 由施工代理直接定、不送审的

- M、T、V 类全部条目。`yaml` 是否精确锁定版本：采用 Windows 线的精确锁 `2.9.0`，因为发布门禁依赖精确 pin；`file-type` 取 `^21.3.4`。
- `package-lock.json` 重新生成；补丁 0014 按补丁队列重新生成。
- 10 处无标记隐患：全部修复，每处配一个能失败的检查（见主计划第 6 节）。
