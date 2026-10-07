# Desktop 稳定性、可迁移性与长期 Session 问题清单

> **Migration notice (2026-10-07):** Every still-open item in this file was migrated to GitHub issues: #93–#118, plus earlier issues for items that already had one. This file is now a historical record; new work goes to issues. The migration map is in the unified-main integration plan, section 9k.

更新时间：2026-08-30

这份文件是当前唯一的遗留问题清单。`TODO.md`、`manual_test.md` 和历史测试报告可以提供证据，但不能单独把问题标记为完成。

## 完成标准

- **未修**：代码中仍能看到问题，或没有可用修复。
- **修复中**：工作区里有候选修改，但还没有形成独立提交。
- **已修未验收**：代码和自动测试通过，但没有在最终打包 App 中验证。
- **已验收**：自动测试通过，并在最终打包 App 中用 Computer Use 按普通用户流程验证。

最终目标：App 可以复制到另一台兼容 Mac 使用；同一控制 Session 可以稳定运行 7–8 天；一个月前的 Session 可以浏览并继续，不会因为 App、运行环境或安全实现升级而永久失效。

## 当前结论

- Code OSS 安装依赖时破坏 qdevbot Git hooks：**已修未验收**。
- Jupyter 登录 Cookie 迁移：**已修未验收**。
- managed runtime 升级后保留来源信任：**已在最终 App 用旧 Project 验收**。
- safety recovery 工作区修改：**修复中，暂不提交，不能作为完成证据**。
- instrMCP 前端附着与动态端口两组修复已合并、写入 lock，并装入最终 App：**已验收**。
- 旧 Pi SDK 与开发工具漏洞、打包 Node 版本不兼容：**已修未验收**；生产依赖和完整依赖审计均为 0。
- 固定端口、WebView、localhost 嵌入、控制启动和完全退出清理：**已在最终 App 验收**。
- 最终 App 已在独立目录和独立用户状态中完成首次启动、教程控制、停止、退出、重开和 Session Resume；真正的另一台干净 Mac 尚未验收。
- 零消息 Session 过去只记录历史路径但不创建文件，导致重开后无法 Resume：**已修并在最终 App 验收**。
- 8 天时钟推进、31 天 Session 文件继续、31 天后 managed runtime 升级兼容：**自动测试已通过**；最终 App 已验证旧 Project/旧 Session/旧来源 driver 跨版本恢复，真实长时间运行仍未验收。safety recovery 工作区修改继续暂缓。

## P0：会直接阻止用户继续工作的事项

### REL-01 InstrMCP 固定使用 8123 端口

- **状态**：已在最终 App 验收。instrMCP 集成提交 `2f9b54e` 同时包含动态端口和新版 Jupyter 前端附着修复。
- **现象**：端口被旧进程或另一实例占用后，启动控制失败，测试也会互相冲突。
- **代码证据**：`src/desktop/local-runtime-driver.ts` 定义 `LOCAL_MCP_PORT = 8123`，并拒绝其他端口。
- **目标**：每个 Supervisor 自动申请一个空闲的本机端口，并把实际地址传给 kernel、consent、Agent 和恢复流程；安全判断只要求本机地址和当前进程身份，不要求固定端口。
- **已证明**：预先占用 8123 后，真实 Jupyter + instrMCP 控制运行自动选择其他端口，模拟仪器读取、停止和重启通过；实验快照改用稳定的 `managed://instrmcp` 身份，不记录临时端口。
- **最终 App 证据**：运行时让系统从端口 0 分配空闲端口，并把实际非零端口回报给 qdevbot；Resume 和全新 Start Control 均成功连接，没有固定端口或 `port: 0` 失败。
- **验收**：预先占用 8123 后仍能启动；两个独立 Project 同时运行不冲突；恢复后允许换端口且不丢 Session。

### REL-02 旧 Frozen Station 授权在升级后失效

- **状态**：来源代码型 driver 已修并完成最终 App 验收；安装包型 driver 已能自动复用并重新校验保留的旧 managed release，以及仍存在但已不再选中的旧 Conda/venv。外部环境被删除或被原地覆盖后的依赖文件恢复仍在修复。工作区 safety recovery 候选尚未接受。
- **现象**：旧 Experiment 或隔天/隔月的 Session 报 `Frozen Station execution authorization is invalid`，用户无法继续。
- **代码证据**：Frozen snapshot 同时绑定 Station revision、runtime fingerprint、driver source 和授权记录；capability review 还绑定当前 worker/policy 的完整哈希。
- **目标**：历史 Session 永远可以只读打开；继续控制时进行一次明确的新检查和新授权，创建新的运行段，但保留原对话、Notebook、数据和审计；升级不能把历史记录变成永久打不开。
- **已证明**：已确认 15 分钟只限制用户确认前的临时 token，不会终止已授权 Session。来源代码型 driver 的长期授权不再绑定 managed runtime 的发布目录或无关版本字节；31 天后切换到新打包 runtime 仍可验证旧 Frozen Station。安装包型 driver 不再被“当前选中的 Python”强制替换：启动前会找到旧环境、重新计算完整 runtime/package 证据，完全一致才让 control kernel 和 safety 检查使用该旧 Python。相关 211 个测试通过，其中 Local runtime 181 个通过、1 个真实运行测试按环境开关跳过。
- **验收**：用一个月前格式的 fixture 跨两个 App/runtime 版本打开；历史内容可读；Continue 能重新检查后启动；旧授权不能直接写硬件；不重放旧代码或写操作。

### REL-03 Jupyter consent 前端偶发无法附着

- **状态**：当前最终 App 流程已验收；20 次连续循环尚未执行。
- **现象**：长期停在 `Waiting for the JupyterLab consent frontend to attach`，随后 attestation timeout。
- **已处理**：迁移并清理旧的 localhost 登录 Cookie。
- **已证明**：独立状态首次启动和 App 重启后的 Resume 都自动附着；控制状态达到 Agent ready、Kernel ready、InstrMCP connected。Jupyter 重启后从 `localhost:56741` 自适应换到 `localhost:57638`，无需用户打开外部页面。
- **本次证据**：最终 App 使用 instrMCP `2f9b54e`；旧 Session Resume 约 18 秒达到 Kernel ready、InstrMCP connected，刷新后仍保持 control running；全新 Start Control 约 3 秒达到相同状态。
- **验收**：连续启动/停止/恢复 20 次无超时；Cookie 数量保持有界；不要求用户手动打开 Jupyter 页面触发附着。

### REL-04 Jupyter URL 被误判为不能嵌入

- **状态**：`localhost` 最终 App 已验收；`127.0.0.1` 和恶意地址仍由自动测试覆盖。
- **现象**：显示 `non-loopback or malformed JupyterLab URL; embedding is disabled`。
- **风险**：服务绑定 `127.0.0.1`，浏览器入口会转换为 `localhost`；各层必须接受并核对同一个经过证明的本机地址，不能各自写死不同主机名。
- **目标**：统一生成和验证 Jupyter URL；只接受 `http` 本机地址、实际端口、当前 PID/token 和 `/lab` 路径。
- **验收**：`127.0.0.1` 与 `localhost` 两种合法入口都能嵌入；外网地址、错误端口、错误 PID/token 继续被拒绝。

### REL-05 停止、关闭窗口、退出 App 的含义不清楚

- **状态**：正常 Stop、完全退出、重开已在最终 App 验收；崩溃路径仍需专项验收。
- **现象**：用户停止或退出后仍看到旧 Supervisor/Jupyter；旧进程随后占端口或让新 App 连接到错误实例。
- **现有行为**：关闭窗口会故意保留 Supervisor 以支持长任务；升级时会替换空闲 Supervisor；Jupyter 有 API shutdown、TERM、KILL 清理。
- **已修**：Close Window 和 Leave Running 继续保留后台任务；Quit 与 Stop then Quit 在无控制所有者、无安全锁后，请求 Supervisor 关闭 Project/Jupyter 并结束自身。成功响应写回后才删除 socket/PID；若控制仍活动或安全状态未知则拒绝退出。自动测试已覆盖成功关闭与忙碌拒绝。
- **目标**：界面明确区分“关闭窗口但继续运行”和“完全退出并停止”；正常 Stop 必须回收本 Session 的 kernel/Jupyter；完全退出必须回收 App 拥有的空闲进程；绝不杀死其他 Project 或用户进程。
- **验收**：检查真实进程树；Stop、窗口关闭、完全退出、崩溃恢复和升级五条路径都没有孤儿进程或误杀。

### REL-07 零消息 Session 重开后不能 Resume

- **状态**：已验收，新 Session 修复提交 `0f293b05`，旧数据迁移提交 `155f2f3f`。
- **原问题**：Pi 只在第一条 Agent 回复后创建历史文件。Desktop 已经保存了 Session 路径，但用户若未发消息就停止、退出，重开后 Resume 会报历史文件不存在。
- **修复**：Desktop Agent 就绪时立即创建最小合法历史文件；后续消息仍正常追加，不改变普通 CLI 的延迟保存行为。
- **最终 App 证据**：创建控制 Session 后不发送任何消息，确认历史文件已存在；Stop、Quit 后所有 App/Supervisor/Jupyter 进程退出；重开后 Resume 成功创建新运行段。另用修复前真实产生、历史文件确实缺失的旧 Project 验证自动迁移，Resume 同样成功。两条路径的 Agent、Kernel、InstrMCP 均 ready/connected。若审计表明旧 Session 曾发送过 Agent 输入，则不会伪造空历史，而是明确报告历史缺失。

### REL-06 新 instrMCP 尚未进入运行环境

- **状态**：已在最终 App 验收。
- **已证明**：远端前端修复 `e849949` 与动态端口修复 `6980bba` 原本是同一父提交上的两个分支，单独使用任一个都会缺少另一组修复。集成提交 `2f9b54e3838949443f865610d078e56e246cb299` 已合并两者；bundle `qdevbot-runtime-darwin-arm64-py3.12.12-243a6d9686003f06` 的实际文件同时包含新 JupyterLab 前端和端口 0 回报逻辑。
- **最终 App 证据**：managed 链接已切换到上述 runtime；App 内 Resume、刷新恢复、全新 Start Control、两次安全停止均通过，模拟仪器最终读数为 0。
- **目标**：重建 managed runtime，验证 add-cell 修复，再装入最终 App。
- **验收**：bundle manifest、运行时实际 import 和 App 内行为都使用新 revision；旧 bundle 不会被误用。

## P1：打包稳定性与可迁移性

### PKG-01 Code OSS 依赖安装污染父仓库

- **状态**：已修未验收，提交 `af8ad16d`。
- **修复**：Code OSS 的 `npm ci` 固定以 CI 模式运行，旧 Husky 不再写入 qdevbot hooks；本机已污染 hooks 已清理。
- **剩余验收**：在全新 clone 中真实执行一次完整依赖安装，确认安装前后 `.git/hooks` 不变。

### PKG-02 Prepare 失败会先删除上一个可用缓存

- **状态**：已修未验收。
- **代码证据**：`desktop/shell/prepare.mjs` 在新下载和补丁成功前删除整个 cache。
- **已修**：新源码在相邻临时目录完成下载、哈希校验、严格补丁和清单生成；全部成功后才切换。替换失败会恢复旧目录，自动测试证明补丁失败后旧源码和旧清单逐字不变。
- **目标**：在临时目录完成下载、校验和补丁，全部成功后再切换；失败时保留上一个可用版本。

### PKG-03 Package 失败会先删除上一个可用 App

- **状态**：已修未验收。
- **代码证据**：`desktop/shell/package-macos.mjs` 在新构建成功前删除输出目录。
- **已修**：旧 App 先保留为回退目录；新构建、内容验证、runtime 复制或签名失败时删除半成品并恢复旧 App。复用主程序时也先复制再刷新。自动测试证明模拟构建失败后旧 App 和 package 清单不变。
- **目标**：新 App 在独立临时目录构建、签名和测试，成功后再替换；失败时旧 App 仍可启动。

### PKG-04 同时打包可能互相破坏

- **状态**：已修未验收。
- **已修**：Prepare 和 Package 使用同一个锁。已有任务运行时，第二个任务会明确退出，不会写 cache、stamp 或 App；上次进程崩溃留下的锁会在确认进程已结束后自动清理。自动测试覆盖了并发拒绝、旧文件不变和死锁恢复。
- **目标**：同一个版本只能有一个 prepare/build；第二个任务等待或明确退出，不能同时写 cache、stamp 或 `.app`。

### PKG-05 可迁移性没有最终证据

- **状态**：独立目录、独立用户状态的同机验收通过；真正干净机器仍未验收，package manifest 如实记录 `cleanMachineAttested: false`。
- **已有证据**：打包 runtime 已解压到独立系统临时目录运行，Python 和 instrMCP、qmeasure、qcodes、ipykernel、JupyterLab 均从新位置正常加载，没有使用源码仓库或 Conda。App 内不再包含 `.DS_Store` 或 source map 等开发机杂物。
- **目标**：App 不依赖源码仓库、开发机绝对路径、Home 下的 Python、Node 或旧 cache；首次启动只在自己的用户数据目录写文件。
- **验收**：把打包 App 复制到一个没有 qdevbot 源码和开发依赖的干净用户环境，启动、创建模拟 Station/Project、运行 Notebook、退出并再次打开。
- **本次证据**：最终 App 复制到 `/private/tmp`，产品状态和 Code OSS 用户状态均为空且独立；managed runtime、Project、Station、配置、Session 全部写入该隔离根目录。Computer Use 完成首次启动、控制、停止、退出、重开、Resume；包内提交为 `0f293b05`，严格签名校验通过。
- **打包路径修复**：从 detached worktree 或其他源码目录打包时，会自动从共享 shell cache 的相邻目录发现 managed runtime，不再要求手动设置 `QDEVBOT_MANAGED_RUNTIME_BUNDLE`。自动测试和最终 App 重新打包均已通过。

### PKG-06 旧依赖有漏洞，最新版又要求较新的 Node

- **状态**：已在最终 App 验收。
- **原问题**：旧 Pi SDK 已停止维护，生产依赖包含 20 个已知漏洞；开发和 CI 依赖另有 6 个漏洞。直接升级最新版后，桌面 App 自带的 Node 20 又无法加载其 Node 22 专用接口。
- **已修**：切换到维护中的 Pi SDK `0.84.4`；禁用 Project 内自动发现的 Pi 扩展；认证信息只使用 qdevbot 自己的内存凭据，不创建 Pi 私有认证目录；升级受影响的开发工具。`npm audit` 对生产依赖和全部依赖均报告 0。
- **桌面兼容**：打包阶段固定使用 `undici 7.29.0`，并把 Pi 唯一使用的 Node 22 `fs.globSync` 调用替换为现有的 `fast-glob`。替换只接受精确版本和精确源码；上游内容变化时打包立即失败，不会静默修改未知代码。
- **已证明**：App 自带 Electron 32 / Node 20.18 能加载 Pi、网络库和原生数据库；隔离复制后的 Adapter 不接触源码仓库的 `node_modules`，仍能启动并完成真实协议握手。普通 npm/CLI 安装明确要求 Node 22.19，避免在不支持的 Node 版本上假装可用。
- **验收**：把最终 App 复制到独立目录后，用真实桌面流程创建 Project、启动 Agent、运行模拟控制并重启恢复。

## P1：长期运行与跨版本恢复

### LONG-01 7–8 天 Session 不得自行停止

- **状态**：8 天时钟推进自动测试已通过；真实 7–8 天打包 App 未验收。
- **目标**：没有闲置超时；短暂网络、WebView、Jupyter 或窗口断开不会自动结束 Experiment；安全不确定时暂停新的写入并持续恢复，不把 Session 标成永久死亡。
- **验收**：时钟推进自动测试覆盖 8 天；故障注入覆盖断网、WebView 重载、Jupyter 重启和 App UI 关闭；最终再做真实长时间运行记录。
- **已证明**：控制 Session 启动后把系统时钟推进 8 天，Agent、Kernel、InstrMCP、控制所有权和持久化 Session 均保持 running/ready；再次执行 Station 健康检查成功，没有闲置或授权到期自动停止。

### LONG-02 一个月前的 Session 必须可读、可继续

- **状态**：同版本退出重开及零消息 Session 已在最终 App 验收；31 天历史文件继续和来源 driver 跨 runtime 升级已通过自动测试，安装包型 driver 与最终 App 的完整跨版本流程仍未验收。
- **目标**：旧 Session 原样可读；若当前版本不能直接继续，显示清楚原因并提供迁移/重新检查入口，不能只显示无效 UUID。
- **验收**：保存跨版本 fixture；把时间推进 31 天；升级 runtime、安全 provider 和 capability worker 后仍能浏览并通过新检查继续。

### LONG-03 安全机制不能因为实现更新而自我封死

- **状态**：未修。
- **风险**：把完整 worker、policy、runtime 或 provider 哈希当成长期授权身份，任何无关代码更新都可能让旧记录失效。
- **目标**：长期身份绑定用户选择、Station revision 和可迁移的安全规则版本；实现字节变化触发重新检查，而不是让历史记录永久无效。

## 最终验收顺序

1. 自动测试：端口冲突、进程回收、跨版本 fixture、31 天时间推进、8 天时钟推进、失败回滚和并发打包。
2. 从零构建新 managed runtime 和正式 App。
3. 在独立干净环境验证可复制启动。
4. 按根目录 `manual_test.md` 顺序执行全部人工测试并记录实际结果。
5. 使用 Computer Use 完成 Home → Station → Project → Experiment → Jupyter → Stop → Relaunch → Continue → Recover → Quit 全流程。
6. 只有上述证据全部通过，才把本文件所有项目标为“已验收”。

## 2026-08-29 最终 App 验收记录

- 相关自动测试：原最终 App 相关范围为 12 个测试文件、146 个测试全部通过；新增长期和打包路径回归后为 13 个测试文件、154 个测试全部通过；TypeScript 主程序编译通过，依赖审计为 0。
- 打包提交：`155f2f3f88329357437391e13fca0acd6a80b2ae`。
- App 内容哈希：`1167f3a7659abf7f35bf8953b9512630fff60bac0c5f6d4d00c30f145cf13eb5`；严格签名校验通过。
- managed runtime：`qdevbot-runtime-darwin-arm64-py3.12.12-39f83f0ba4be53b4`。
- Computer Use：独立状态首次启动、WebView、教程 Station、localhost Jupyter、控制启动、停止、安全收尾、完全退出、重开、新零消息 Session Resume、修复前旧零消息 Session 自动迁移全部通过。
- 未覆盖：真实硬件、另一台干净 Mac、并行两个 Project、20 次 consent 循环、31 天跨版本和 7–8 天真实持续运行。

## 2026-08-29 长期兼容补充验收

- 长期兼容修复提交：`9d2e9a95f2052fca607301f200cb43313eda6e60`；标准 CI 分包修复提交：`b5dd328615b4d4dd52ba9fba5d7f6cc98b39e70b`。
- 最新 App 内容哈希：`f63f5f307b0b4b2f7374a9e9c5b35900a40f8507079edd9393e82312a9c643c5`；包内提交 `b5dd328615b4d4dd52ba9fba5d7f6cc98b39e70b`；严格签名校验通过。
- 打包：从 detached worktree 执行，不设置 `QDEVBOT_MANAGED_RUNTIME_BUNDLE`，自动找到共享 managed runtime 并成功产出 App。
- 自动测试：13 个相关测试文件、154 个测试通过；TypeScript 编译通过；生产依赖审计为 0。
- Computer Use：新 App 直接打开旧版本产生的真实 Tutorial Project；WebView 与 localhost Jupyter 正常；Resume 创建新控制运行段，Agent/Kernel/InstrMCP 为 ready/ready/connected，模拟仪器读数可见，没有 `Frozen Station execution authorization is invalid`。
- 退出：安全 Stop 完成后完全退出；进程检查确认本次 App、Supervisor、Jupyter 和端口 59927 均已消失。
- 标准 CI：完整套件运行 2604 个测试，其中 2571 通过、9 失败、24 跳过。9 个失败中，前端 500 KB 门槛和终端名称断言已经修复并单独通过；前端最大 JS 从约 679 KB 降到约 273 KB。其余 7 个全部属于暂缓的 safety recovery 工作区修改与旧断言不同步，未混入本次提交。
- 最新分包 App 再次复制到独立目录后，Computer Use 验证 Home、旧 Project、Station 模块和 localhost Jupyter 均正常加载；完全退出后本次 App、Supervisor、Jupyter 和端口 62839 均无残留。
- 新增安装包型恢复候选：App 更新保留的旧 managed release、仍存在的旧 Conda/venv 即使不再是当前选择，也会按旧 Station 记录重新校验全部 Python、核心包和 driver 包内容；校验完全一致后，只有 control kernel 与 safety 检查使用旧 Python，分析 kernel 继续使用当前 Python。环境缺失、路径越界、Python 被改、driver 包被改都会拒绝。
- 仍未覆盖：外部 Conda/venv 被删除或原地覆盖后的第三方 driver 依赖文件恢复；真实 7–8 天持续运行；真正一个月后的打包 App 人工操作；真实硬件和另一台干净 Mac。

## 2026-08-30 Resume 与 instrMCP 组合版本验收

- qdevbot 修复提交：`a4a49b4d`（Resume 启动请求不再在 30 秒提前放弃）、`6618ad9e`（同版本号但内容更新的 managed runtime 仍会自动安装）、`dac77868`（锁定源码构建不复用 Python 包缓存）、`4ba2c7b3`（锁到组合 instrMCP）。
- instrMCP 集成提交：`2f9b54e3838949443f865610d078e56e246cb299`；相关 32 个 instrMCP 测试通过。
- 最终 App 内容哈希：`853b8fc852a4382f0326116641a516b65b0ea02200d094bdf04e90e509060ec3`；包内 qdevbot 提交 `4ba2c7b3`；严格签名校验通过。
- 最终 runtime：`qdevbot-runtime-darwin-arm64-py3.12.12-243a6d9686003f06`；归档哈希 `3844ff5da1fac61803b7215868429958d47bbfded4acb89b3e631da1ba2a5d8d`。
- 自动测试：Resume、控制状态、前端附着、运行时更新和 build lock 相关 6 个文件、110 个测试全部通过。
- Computer Use：真实旧 Project 的历史 Session Resume、刷新恢复、新建 Start Control 和两次安全停止均通过；最终保留在 AI_111 Project，无活动控制，`demo_gate.dac1 = 0`。
- 仍未覆盖：20 次连续 consent 循环、真实硬件、另一台干净 Mac、真实 7–8 天持续运行；LONG-03 的 safety recovery 工作区修改继续暂缓。
