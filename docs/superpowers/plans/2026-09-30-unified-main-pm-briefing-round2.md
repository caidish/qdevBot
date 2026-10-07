# 统一 main 前给项目经理的产品说明与裁定问题

## 这份文件怎么读

这不是代码设计说明，也不是测试报告。

它先用研究人员能理解的方式说明 QDevBot Desktop 的运行链路，再列出需要项目经理决定的集成问题。

每个概念第一次出现时都说明三件事：它是什么，它解决什么问题，它在界面上表现为什么。

提交号和文件位置只用于追溯来源，不作为概念解释。

文中明确区分了代码已经证明的事实、根据代码作出的推断，以及目前没有证据的地方。

---

## 0. 系统地图

### 0.1 研究人员实际看到的东西

研究人员打开的是一个叫 QDevBot Desktop 的桌面窗口。

这个窗口以 Code OSS 为基础，但产品界面使用 QDevBot 的名称和布局。

左侧是 QDevBot 面板，研究人员在这里和 Agent 对话、查看当前任务和批准状态。

右侧是项目文件和 JupyterLab。

JupyterLab 仍然保留，是因为 instrMCP 的工具栏、同意按钮和内核连接机制已经在那里工作。

产品的目标不是让研究人员手动启动终端、Python、JupyterLab、内核和 instrMCP，再把它们一个个连起来。

Desktop 负责把这条启动链路收拢到一个项目窗口中。

这一产品边界由 Shenhao Miao 在 2026-07-10 的 Desktop PRD 中提出，提交为 `14008fa`。

Code OSS 产品壳和桌面适配器由同一作者在 2026-07-29 开始实现，提交为 `d5f9522` 和 `98127d0`。

Windows 线后来由 feiniao0071 补充了 Windows 可执行文件、命名管道和系统路径适配。

### 0.2 一次控制实验的真实链路

```text
研究人员
   │ 在 Desktop 面板中写要求并批准动作
   ▼
QDevBot Agent（Pi）
   │ 通过 qdevBot 工具发出检查、读写和测量请求
   ▼
instrMCP
   │ MCP 服务，把 Jupyter 和测量工具暴露给 Agent
   ▼
项目的 JupyterLab
   │ consent toolbar 负责硬件动作的人工同意
   ▼
控制内核
   │ 加载 Station、QCoDeS 和驱动
   ▼
QCoDeS 驱动
   │ 连接真实仪器或模拟仪器
   ▼
仪器、读回值、Notebook、QCoDeS 数据库

Desktop 窗口 ──消息协议──> 后台 Supervisor
                           ├─ Project 与 Experiment 状态
                           ├─ JupyterLab Server
                           ├─ 控制内核或分析内核
                           ├─ instrMCP 连接
                           └─ 安全和恢复流程

安全提供方 ────────────────┐
                           ├─ 独立健康检查
                           ├─ Stop / Emergency Stop
                           └─ 最终读回与安全锁
```

### 0.3 Desktop 窗口和后台 Supervisor 不是同一个进程

Supervisor 是 Desktop 在后台启动的 qdevBot 进程。

它拥有当前 Project 的服务、JupyterLab、内核、instrMCP 连接和活动控制状态。

它被单独放在后台，是为了让研究人员关闭窗口后，正在进行的控制任务不会因为窗口消失而立即中断。

因此，“关闭窗口”和“退出 QDevBot Desktop”是两个不同动作。

关闭窗口可以只关闭观察界面，让 Supervisor 继续运行。

退出 App 则需要先确认没有活动实验、控制会话或安全锁，然后关闭 Supervisor 和它拥有的 Jupyter 进程。

这就是为什么 Quit 有时会询问研究人员，或者在任务仍然活动时拒绝退出。

如果不区分这两个动作，旧 Supervisor 可能继续占用端口，下一次打开 App 还可能连接到旧实例。

Supervisor 及其完整退出流程由 Desktop PRD 提出，优雅关闭由 Shenhao Miao 在 2026-08-29 的 `6cf9ca9` 加入。

Windows 命名管道的认证由 feiniao0071 在 2026-08-26 的 `8354ae1` 加入。

当前合并现场仍有一个接线缺陷：Windows 的认证已经接上，但认证成功后没有把关闭请求交给 Desktop 的关闭处理器。

因此合并版本可能在界面上报告退出失败，甚至无法正常结束 Windows Supervisor。

这不是产品概念上的分歧，而是集成时必须修掉的接线错误。

### 0.4 Agent 怎样接触仪器

Agent 是 Pi-Agent SDK 驱动的语言模型会话。

它可以理解研究人员的测量目标，可以列出测量计划，也可以调用 qdevBot 的工具。

Agent 不应直接把任意 Python 代码当作硬件安全边界。

它的仪器路径是先调用 qdevBot 的工具，再由 instrMCP 把请求送进 Jupyter 和 QCoDeS。

Agent 的普通工具可以读取文件、运行分析、查看 Notebook 和请求测量。

硬件写入仍然要经过 instrMCP 的同意模型。

研究人员在 JupyterLab 里的 instrMCP consent toolbar 中批准硬件动作。

Desktop 可以在自己的监督面板中显示“等待批准”，但不会替代这个同意前端。

这套“Agent 负责计划，前端同意负责执行”的分工由 Desktop PRD 在 `14008fa` 定义。

### 0.5 Project、Experiment 和 Session

Project 是研究人员选择的一个本地目录。

一个 Project 可以包含多次独立的 Experiment。

Experiment 是一次长期实验记录。

它包含一个主 Notebook、一次选定的 Station 配置快照、实验数据、审计记录和多个 Session。

不同测量日或不同实验轮次应当建立不同 Experiment。

Session 是 Experiment 的一次运行段，或者一次从旧运行段继续的运行段。

它记录 Agent 会话、控制内核或分析内核、模型、Station 健康检查、审计时间线和运行产物。

Project 的目录中会出现 `experiments/`、`data/` 和 `artifacts/` 等可见目录。

Desktop 自己的索引和状态放在隐藏的 `.qdevbot/` 目录中。

Project、Experiment 和 Session 的层级在 Shenhao Miao 的 Desktop PRD `14008fa` 中首次定义。

Station 和 Experiment 的关系在 2026-08-17 的 `54946f3` 中进一步整理。

### 0.6 JupyterLab、控制内核和分析内核

项目 JupyterLab 是这个 Project 的 Python 工作台。

它可以显示 Notebook、文件和输出，也承载 instrMCP 的 consent toolbar。

控制内核是可以加载 Station、QCoDeS 和仪器驱动的 Python 内核。

控制内核拥有当前 Experiment 的仪器访问权。

分析内核只用于读取数据、作图和分析。

分析内核不加载 Station，不连接 QCoDeS 仪器，也不连接 instrMCP。

分成两个内核是为了避免研究人员打开历史 Experiment 做分析时，意外取得另一个 Experiment 的硬件写入权。

一个 Project 同一时间只有一个活动控制组合。

这个组合包括一个 Agent 会话、一个控制内核和一个 instrMCP 控制连接。

这些规则由 `14008fa` 的产品设计提出。

### 0.7 instrMCP 和同意工具栏

instrMCP 是一个独立的 Python 包，不包含在 qdevBot 的 TypeScript 源码中。

它在 Jupyter 或 QCoDeS 环境中运行 MCP 服务，并提供 JupyterLab 前端扩展。

qdevBot 是 MCP 客户端。

在 Desktop 模式中，Supervisor 启动项目级 JupyterLab，控制内核加载 instrMCP，然后 qdevBot 连接本机 MCP 地址。

instrMCP 的工具栏是研究人员批准硬件动作的地方。

如果同意前端没有连接到本次控制内核，qdevBot 应当保持硬件写入锁定。

这项前端附着和证明能力由 Shenhao Miao 在 2026-07-29 的 `66f7998` 加入 qdevBot Desktop 线。

随后它的一部分被实现到 Shenhao 的 instrMCP fork 中。

### 0.8 Station 和冻结 Station

Station 是一份描述仪器工作台的配置。

它说明有哪些仪器、每台仪器怎样连接、使用哪个驱动、有哪些通道和可读参数。

Station 本身不是一个直接操作硬件的脚本。

InstrMCP 负责加载 Station，QCoDeS 驱动负责实际连接仪器。

Desktop 使用原始的 QCoDeS `station.yaml`，另外可以保存一份 QDevBot 自己的控制说明。

控制说明指出经过审核的安全提供方和最终读回项目。

当 Experiment 第一次启动控制会话时，Desktop 会把 Station 配置、驱动版本、Python 解释器、依赖集合和 instrMCP 端点固定成一份 Station 快照。

冻结的 Station 快照是这次 Experiment 的实验条件身份证。

实验进行中不能直接把 Station 或驱动换掉，因为这样会让同一个 Experiment 的前后数据使用不同硬件条件。

需要新配置时，应建立新的 Station 修订或新的 Experiment。

Station 的产品模型来自 `14008fa`。

Station 控制说明和安全提供方的边界由 Shenhao Miao 在 2026-07-29 的设计文档中定义。

代码位置：`docs/superpowers/specs/2026-07-29-qdevbot-desktop-station-control-descriptor.md:9-16`。

### 0.9 Managed runtime 和用户选择的 Python

Managed runtime 是 Desktop 随产品安装并维护的一套 Python 环境。

它包含 QCoDeS、instrMCP、Jupyter、驱动依赖和 Windows 所需的系统包。

默认使用 managed runtime，是为了让产品不依赖开发者电脑上的 Conda 路径，也让 Station 的运行环境可以被记录和复核。

高级用户可以选择已有 Conda 环境或虚拟环境。

选择外部 Python 后，Station 会记录解释器和依赖信息，后续启动必须重新核对这些身份。

Windows 线在 2026-08-22 的 `a8ade1d` 修正了“默认使用某位开发者 Conda 环境”的问题。

Desktop 线在 2026-08-29 的 `a13fda2` 把运行时目录统一到用户自己的 QDevBot 状态根目录。

### 0.10 驱动导入和探测沙箱

驱动探测是指在真正控制仪器前，先把驱动导入一次、实例化一次，并检查它声明了哪些能力。

这一步不能直接在主进程中运行任意第三方驱动。

因此 qdevBot 在隔离的 Python 子进程中做探测。

隔离环境有临时 HOME、受限路径、网络和设备访问规则，以及 CPU 和墙钟上限。

探测成功只说明驱动通过了规定的探测过程。

它不等于已经证明真实硬件完全安全。

Windows 使用项目自己的 AppContainer 和 Job Object 宿主。

macOS 使用隔离的 Python 探测路径。

探测沙箱由 Desktop 的 Station 工作流在 `98127d0` 之后逐步加入，Windows 的发布闸门由 feiniao007 在 `2cc75ec` 加固。

### 0.11 安全提供方和安全锁

安全提供方是独立于 Agent 和 Notebook 的安全执行者。

它可以做健康检查，可以在 Stop 或 Emergency Stop 时把仪器送到预先审核的安全值，并且可以读回最终状态。

它不是让语言模型临时编写安全动作的接口。

它的实现必须经过审核，并以固定的身份和版本注册。

安全锁是在 qdevBot 不能确认仪器状态时采取的 fail-closed 状态。

安全锁会禁止新的普通硬件写入，但保留读取、日志和人工恢复工作。

它不是把整个 Project 删除，也不是把历史数据隐藏起来。

安全提供方由 `7f1f427` 引入，安全锁的持久化和恢复由 `7f0aa9f` 引入。

这两个提交的作者都是 Shenhao Miao，日期是 2026-07-29。

### 0.12 Tutorial

Tutorial 是一个使用模拟 Station 的引导式实验。

它让新用户在不接真实仪器的情况下看到计划、批准、测量、Notebook 输出、停止和恢复流程。

它不是一套真实实验数据，也不应当被当作真实硬件安全证据。

Tutorial 工作流由 Shenhao Miao 在 2026-07-29 的 `0de76dc` 完成。

---

## 1. 什么是“instrMCP 补偿”（I2）

### 1.1 先说清楚 instrMCP 本来负责什么

Desktop 线使用的 instrMCP fork 已经提供了几项 qdevBot 需要的能力。

第一项是前端附着证明。

instrMCP 自己会向控制内核写入证明，说明本次 JupyterLab consent toolbar 已经连接到本次控制内核。

第二项是动态端口。

instrMCP 可以申请一个空闲的本机端口，并把实际端口报告给 qdevBot。

第三项是晚连接和重连处理。

JupyterLab 前端晚于内核启动时，instrMCP 可以让前端查询当前状态并重新附着。

第四项是 Notebook 保存和输出保存。

前端修改 Notebook 或追加执行输出时，instrMCP 有对应的持久化路径。

第五项是更细的前端行为修复。

它包括字面转义字符保存和避免把正常输出误判为冲突。

这些能力来自 Shenhao Miao 在 2026-07-29 到 2026-08-16 的一组 instrMCP fork 提交。

Desktop 当前构建 pin 的 `cdccd7c` 包含端口和冷启动修复。

审计报告确认 Desktop 线实际依赖 `AndrewWayne/instrMCP` 的提交链，而不是官方仓库干净主干。

代码位置：`docs/reports/2026-09-30-instrmcp-dependency-audit.md:36-58`。

### 1.2 Windows 线为什么丢了这些能力

2026-08-17 两条 qdevBot 线都使用了 Shenhao fork 的 `74dc78f`。

2026-08-19，Windows 线的 `6334d3b` 只在官方仓库中寻找这个提交。

它没有去 Shenhao 的个人 fork 查找，因此错误地认为这个提交不存在。

Windows 线把 instrMCP pin 改回了 PyPI 的 v2.4.3。

这次改动不是把一个危险版本换成了安全版本，而是把前端证明、晚连接和其他修复一起丢掉了。

提交作者是 feiniao0071。

### 1.3 Windows 线写了什么补偿

为了让 v2.4.3 还能工作，Windows 线在 qdevBot 自己的启动脚本中重新注册了工具栏连接处理。

它自己向控制内核写入一个叫前端证明的值。

它把端口固定为 8123，并在启动前检查这个端口是否被占用。

它还把一次性校验码从环境变量中取走，再要求证明中带一个工作站快照编号。

它在服务启动后和前端晚连接后额外发送“服务就绪”通知。

这些改动解决的是 Windows 线丢掉上游能力之后的短期兼容问题。

它们不是 qdevBot 产品真正应该长期拥有的 instrMCP 行为。

### 1.4 为什么补偿现在会冲突

如果换回 Desktop 线的 `cdccd7c`，instrMCP 自己会发布原生证明。

qdevBot 再发布一份证明，就会出现两个写入者。

两个写入者可能先后覆盖同一个值。

原生证明还会携带 instrMCP 自己的版本信息，而 qdevBot 补偿只认识自己的旧格式。

如果只删除“qdevBot 自己写证明”的代码，却保留“取走一次性校验码”和“证明必须带快照编号”，原生证明会被 qdevBot 判为不合格。

这样每个平台的控制会话都会卡在等待 consent toolbar，最后超时。

固定 8123 也会抵消动态端口能力。

两个 Project 同时运行时，它们会竞争同一个端口。

审计报告因此把 I2 定性为“需要成组删除”的集成问题。

代码位置：`docs/superpowers/plans/2026-09-30-unified-main-ledger-batch1-I2-S01-S13.md:24-63`。

### 1.5 项目经理取得 instrMCP 上游写权限后，决定发生什么变化

如果项目经理亲自把 fork 功能合入 `caidish/instrMCP`，instrMCP 的这些能力就不再只存在于个人 fork 的不可见提交链中。

qdevBot 可以把一个有名字、可从干净源码构建的 instrMCP 版本写进两个平台的 lock 文件。

qdevBot 侧不再需要模拟 instrMCP 的前端证明。

qdevBot 侧也不再需要用固定端口维持旧接口。

Windows 仍然保留自己的路径、句柄、进程和原生宿主适配。

这些是 Windows 平台问题，不是 instrMCP 功能重复实现。

CLI 和 benchmark 使用的 instrMCP 来源仍然不同。

main CLI 使用用户自己安装的版本，Docker benchmark 使用 qdevbench sidecar。

它们是否同步到统一版本，需要另开 qdevbench 侧工作，不应假装本轮已经解决。

### 1.6 本节需要的裁定

**问题：instrMCP 的前端证明、动态端口和 Notebook 保存能力是否以 instrMCP 原生实现为唯一来源，并删除 Windows 线在 qdevBot 侧的对应补偿？**

- 选项 A：保留 Windows 补偿和固定端口。研究人员会继续遇到端口冲突，两个 Project 不能可靠并行，且 instrMCP 和 qdevBot 会同时写前端证明。
- 选项 B：过渡期间使用已验证的 `cdccd7c` 功能基底，项目经理把 fork 功能合入上游后，统一 pin 到可从上游构建的版本，并删除 qdevBot 补偿。研究人员得到动态端口、原生前端附着和单一证明来源。
- 选项 C：暂时不统一，继续让两条线各自使用自己的 instrMCP。短期改动少，但两套行为和两套验收标准会继续分裂。

**推荐默认：选项 B。理由是上游写权限已经解决了根本的来源问题，重复实现只会继续制造冲突。**

---

## 2. 前端证明与工作站快照编号

### 2.1 前端证明是什么

前端证明回答一个很具体的问题：本次控制内核对应的 JupyterLab consent toolbar 是否已经连上。

它不是实验结果，也不是 Station 配置本身。

它是硬件写入前的一道连接确认。

证明缺失或不匹配时，qdevBot 应该显示等待前端，并禁止硬件写入。

研究人员的直接体验是控制会话停在“等待 JupyterLab 同意前端”，而不是悄悄执行动作。

这个概念由 Shenhao Miao 在 2026-07-29 的 `66f7998` 加入 Desktop 线。

后来 instrMCP fork 负责发布原生证明，qdevBot 只负责读取和核对。

### 2.2 工作站快照是什么

工作站快照是 Experiment 开始控制时固定下来的 Station 配置副本。

它包含当时的仪器配置、驱动身份、Python 环境、依赖和 instrMCP 端点身份。

它防止一个已经开始的 Experiment 在中途悄悄换 Station、驱动或运行环境。

研究人员可以在 Station 库里准备新版本，但旧 Experiment 仍然按照自己的冻结条件运行。

### 2.3 Windows 为什么把快照编号塞进前端证明

Windows 线在 2026-08-27 的 `c11cccd` 中把工作站快照编号加入 qdevBot 自己生成的证明，并要求校验时必须有这个编号。

代码行为表明它想把“同意前端已连接”进一步绑定到“当前 Experiment 的冻结 Station”。

但是提交说明没有明确写出设计者对这个编号的风险模型。

**证据不足：目前没有一份提交说明或产品文档明确证明，工作站快照编号是为了防止哪一个已经复现的事故。**

可以确认的是，Desktop 的 instrMCP 原生证明不包含这个字段。

可以确认的是，当前启动流程每次都会生成一个新的随机一次性校验码。

### 2.4 一次性校验码已经覆盖了什么风险

一次性校验码把证明绑定到本次控制内核启动。

旧控制内核留下的证明不能直接冒充新控制内核的证明。

它可以防止“旧前端证明被新启动复用”。

它不能单独证明“这个控制内核属于哪个 Station 快照”。

Station 快照身份应由 Experiment 启动和控制内核启动参数另外核对。

如果产品把两个概念都塞进前端证明，就会让 instrMCP 和 qdevBot 对同一字段形成不必要的共同协议。

因此当前建议把前端证明限定为前端附着和本次启动身份证明。

Station 快照的完整性继续由 Experiment 启动前的冻结快照校验负责。

### 2.5 本节需要的裁定

**问题：前端证明是否只要求 instrMCP 原生格式加本次启动的一次性校验码，不再要求工作站快照编号？**

- 选项 A：继续要求快照编号。它增加一层绑定，但当前 instrMCP 原生证明不提供该字段，qdevBot 需要继续维护自有协议。
- 选项 B：只要求原生证明和一次性校验码，Station 快照由 Experiment 启动流程单独核对。实现只有一个证明写入者，两个概念的职责更清楚。
- 选项 C：把快照编号正式加入 instrMCP 上游协议。它可以保留绑定，但需要先由上游定义、实现、版本化并覆盖两个平台。

**推荐默认：选项 B。理由是一次性校验码已经解决跨启动复用，快照完整性也有自己的检查位置，不应在 qdevBot 侧继续扩展上游证明格式。**

---

## 3. S05 安全阶段超时

### 3.1 安全提供方是什么

安全提供方是一套经过审核的安全执行代码。

它不依赖 Agent 是否还在回复，也不依赖 Notebook 是否仍然可执行。

它读取仪器状态，执行停止或急停所需的安全动作，再读取结果确认仪器是否真的到达安全状态。

它的身份由提供方名称、版本和实现指纹共同决定。

Station 只能引用一个已经注册和审核过的提供方。

缺少安全提供方的 Station 可以进入 Station 库，但不能成为可控制的 Station。

安全提供方的独立模型由 Shenhao Miao 在 `7f1f427` 中引入。

### 3.2 安全阶段什么时候运行

在开始控制 Experiment 之前，Desktop 会做 Station 健康检查。

健康检查读取预先声明的只读参数。

身份查询只有在研究人员明确同意后才运行。

健康检查失败时，研究人员仍可以查看历史和做离线分析，但不能开始硬件写入。

普通 Stop 先停止 Agent 当前工作，再运行冻结 Station 的安全收尾流程。

安全收尾会执行预先审核的安全值动作。

动作完成后，安全提供方读取最终值。

只有最终读回证明安全，普通停止才算安全完成。

Emergency Stop 不等待 Agent 或 Notebook。

它直接调用当前冻结 Station 的 abort、finalize 和 final read 流程。

这里的 abort 表示立即执行中止动作。

finalize 表示执行完整安全收尾。

read-final 表示重新读取关键参数并记录结果。

清理阶段随后关闭控制会话和关联进程。

代码中把这些步骤记录为 graceful-stop、abort、finalize、read-final 和 cleanup。

代码位置：`src/desktop/contract.ts:1265-1278`、`docs/superpowers/specs/2026-07-29-qdevbot-desktop-station-control-descriptor.md:75-88`。

### 3.3 超时到底限制什么

S05 的超时限制的是安全提供方某个阶段等待安全动作完成的时间。

它不是 Agent 回答的超时。

它也不是整个 Experiment 的运行时上限。

内置声明式安全计划的阶段默认是 30 秒。

其他经审核的提供方默认是 5 秒。

超时后，qdevBot 不能声称仪器已经安全。

它应记录失败阶段、失败仪器和最后一次读数，并进入 safety-state-unknown 安全锁。

安全锁禁止新的普通硬件写入，但保留读取、日志和人工恢复。

Experiment 不应被伪装成正常完成。

它也不应因为一个安全失败而删除 Notebook、数据或审计记录。

**代码确认的事实：**安全锁会阻止硬件写入，安全状态需要明确恢复。

**需要真机或完整生命周期测试确认的细节：**某一个阶段超时后，界面上 Experiment 的最终状态具体显示为 stopped、failed 还是 safety-locked。

### 3.4 谁引入了生产配置和测试覆盖

Windows 线的 `bdcee3b` 在 2026-08-29 加入了只在测试环境可用的超时覆盖。

它最初限制在 5 到 30 秒之间。

Windows 线的 `47757d5` 后来把测试上限扩展到 60 秒。

Windows 线的 `f1c2e34` 让模拟器的网络请求也使用这个测试阶段时长。

这些提交的作者都是 feiniao0071。

测试覆盖存在的原因很清楚：测试要故意让模拟器停在一个安全屏障上，而 Windows 测试机可能超过默认 5 秒。

Desktop 线的 `7afc5e7` 在 2026-09-04 加入了正式配置项。

这个正式配置项没有上限，也不限制在测试环境。

提交信息只说“让 Station 在运行时更新后继续可用”。

**证据不足：没有找到提交说明、产品文档或生产调用者解释为什么真实硬件需要一个无上限的安全阶段时间。**

当前 `src/` 中没有发现生产代码真正传入这个正式配置项。

因此研究人员目前不能从 UI、Agent 或 Station 文件直接设置它。

它的问题在于，一旦未来某个生产调用者开始使用它，任何真实硬件安全阶段都可能被改成无限等待。

无限等待会让程序迟迟不承认未知状态，也会让研究人员误以为系统仍在进行正常收尾。

安全超时的目的正是把这种不确定性尽快暴露为锁定状态。

### 3.5 本节需要的裁定

**问题：是否只保留测试环境中的 5 到 60 秒有上限覆盖，删除 Desktop 线新增的无上限正式配置？**

- 选项 A：保留无上限正式配置。慢速设备可以自行放宽，但任何生产调用者都可能绕过安全截止时间。
- 选项 B：只允许测试环境覆盖，并固定 5 到 60 秒范围。真实 Station 继续使用经过设计的生产值，慢速真实设备若确有需要再单独设计带上限且可审阅的 Station 设置。
- 选项 C：把超时交给 Station 作者或 Agent 自由填写。灵活性最高，但安全上限会从产品控制面退回到用户输入。

**推荐默认：选项 B。理由是当前没有生产调用者，保留无上限入口只扩大未来风险，不解决已证明的问题。**

---

## 4. S06 驱动探测沙箱的 CPU 时间上限

### 4.1 驱动探测是什么

研究人员导入一个驱动时，qdevBot 需要先知道这个驱动能否被加载，以及它声明了哪些仪器能力。

驱动探测会导入驱动源码，实例化候选驱动，并读取它的参数或能力描述。

这一步可能执行第三方 Python 代码。

因此它不在 Supervisor 主进程中直接运行，而是在隔离子进程中运行。

沙箱限制它的文件、网络、设备、子进程和资源访问。

探测成功后，研究人员还需要经过 Station 审阅和连接检查，才能创建控制用的冻结 Station。

### 4.2 CPU 上限和墙钟上限不是一件事

CPU 时间是子进程真正占用处理器的时间。

一个驱动即使不占满 CPU，也可能因为等待文件、网络或设备而经过很长墙钟时间。

墙钟超时是 qdevBot 从外部测量的总等待时间。

macOS 的 CPU 限制由 Unix 的 `resource` 机制提供。

Windows 没有这个 Python 模块，所以 Windows 线在 `2cc75ec` 中允许导入失败，并只在模块存在时设置 Unix CPU 限制。

Windows 还有独立的 C# 沙箱宿主，它用 Job Object 给驱动探测设置 8 秒 CPU 上限。

这个 8 秒与 macOS 的 5 秒或 15 秒不是同一个参数。

代码位置：`desktop/native/windows-sandbox-host.cs:987`。

### 4.3 5 秒、15 秒和 8 秒分别意味着什么

5 秒不是 Windows 线后来选择的数值。

5 秒来自两条线共同祖先中的旧值。

Windows 线保留了这个历史值，但重点是保留 `resource` 缺失保护，并由 C# 宿主提供 Windows 自己的 8 秒限制。

如果 macOS 继续使用 5 秒，导入较重但合法的 QCoDeS 驱动可能在刚刚完成导入前被杀掉。

qdevBot 会把这种信号退出归类为 protocol-violation，而不是清楚地告诉研究人员“驱动探测超时”。

研究人员可能因此错误地认为驱动违反了探测协议。

Desktop 线在 2026-09-04 的 `7afc5e7` 把 macOS CPU 上限从 5 秒改为 15 秒，并把墙钟上限从 8 秒改为 20 秒。

提交信息只写“让 Station 在运行时更新后继续可用”。

同一个提交加入了真实 QCoDeS 驱动导入测试。

**证据不足：没有找到作者明确说明为什么是 15 秒，而不是其他数值。**

合理推断是，真实 QCoDeS 驱动导入比旧的轻量夹具更慢，5 秒会产生误拒绝。

这个推断不能当作已经完成的性能测量。

15 秒的用户代价是，恶意或死循环驱动最多可以多占用约 10 秒 CPU。

20 秒墙钟仍然会作为第二道上限终止它。

Windows 的 8 秒 C# 宿主上限本轮不应顺手改动。

修改它会改变原生宿主的构建证明，也没有当前证据表明 8 秒已经造成合法驱动误拒绝。

### 4.4 本节需要的裁定

**问题：macOS 驱动探测是否采用 15 秒 CPU、20 秒墙钟，并保留 Windows 的 `resource` 缺失保护，同时暂不修改 Windows C# 宿主的 8 秒上限？**

- 选项 A：所有平台都使用 5 秒。拒绝慢速合法驱动的概率更高，Windows 的 C# 上限仍然需要单独处理。
- 选项 B：macOS 使用 15 秒 CPU和20秒墙钟，Windows 保持 C# 宿主的 8 秒，并把 Windows 数值另登记为独立问题。两个平台都保留各自真正有效的沙箱机制。
- 选项 C：取消 CPU 上限，只保留墙钟。驱动可以运行更久，但死循环或高 CPU 驱动消耗资源的时间变长。

**推荐默认：选项 B。理由是它减少 macOS 合法驱动的误拒绝，同时不把未经验证的 Windows 原生宿主改动混进本轮。**

---

## 5. S12 安全锁解除之后怎么恢复

### 5.1 什么会触发安全锁

安全锁表示 qdevBot 不能证明仪器处于安全状态。

常见触发点是 Stop 或 Emergency Stop 的安全动作失败。

另一个触发点是最终读回失败。

控制已经开始后，安全提供方无法运行或安全传输中断，也应进入这个状态。

如果安全提供方在启动前就不存在或版本不匹配，当前契约会把 Station 留在不可控制状态，而不是开始一次 Experiment。

这不是普通 Agent 错误。

普通 Agent 错误可以停止 Agent 并记录失败。

安全锁需要保护硬件，因为软件不知道上一次写入是否已经生效。

安全锁由 Shenhao Miao 在 2026-07-29 的 `7f0aa9f` 引入，并在 `27089e3` 中继续强化状态转换。

### 5.2 它究竟锁住什么

安全锁锁住的是普通硬件写入路径。

它不会删除 Project、Notebook、数据或审计记录。

它允许研究人员继续读取状态、查看日志和进行人工恢复。

它也不等于永久关闭整个 Experiment。

但是在安全锁解除前，Agent 不能重新执行普通仪器写入。

安全恢复本身必须使用独立安全提供方和新的核对证据。

### 5.3 两条线为什么出现两种恢复方式

Windows 线在 2026-09-15 的 `9fa0b89` 修正了 Tutorial 的恢复竞态。

Tutorial 解锁后不走普通 Experiment 自动恢复。

界面会提示 Station 已经安全，研究人员需要点击 Resume Tutorial Session。

这样可以保持 Tutorial 自己的会话谱系，不会凭空插入一个普通控制段。

Desktop 线在 2026-09-04 的 `7afc5e7` 引入“修正 Station”。

如果原冻结 Station 的安全计划有问题，研究人员可以准备一个同一物理 Station 的修正版。

修正版必须经过探测、授权和新的 Station 快照。

旧 Experiment 的冻结快照仍然不可变。

正确的后续动作是使用修正版建立新的 Experiment，而不是继续用旧安全计划恢复旧控制会话。

普通 Experiment 在安全核对成功后，才可以按原会话继续恢复。

两条线的差异来自两个不同的产品风险。

Windows 线优先保护 Tutorial 的会话谱系。

Desktop 线优先保护“安全计划已经被修正”这一事实。

### 5.4 合并版本目前有一个必须修的缺陷

合并版本保留了修正 Station 的界面和后端字段。

但是恢复分支先判断 Tutorial，再走普通恢复。

它没有保留 Desktop 线的“选了修正 Station 就不恢复旧会话”保护。

因此研究人员选择修正版并完成核对后，合并版本仍可能尝试恢复原 Experiment。

这会把刚刚判定为不可靠的旧冻结 Station 带回控制路径。

后端可能随后拒绝启动，也可能先显示成功再显示失败。

无论最终后端如何响应，这个顺序本身都是错误的。

正确优先级应当是：修正 Station，其次是 Tutorial 的人工 Resume，最后才是普通自动恢复。

这项合并缺陷不应由项目经理在“保留哪条线”之间二选一来掩盖。

它应当直接修复，并由 SAFE-1B、Tutorial 恢复和普通恢复三组测试共同验证。

### 5.5 本节需要的裁定

**问题：安全锁恢复是否采用“修正 Station 优先，Tutorial 手动 Resume 其次，普通 Experiment 最后自动恢复”的统一顺序，并修复合并版本恢复旧 Station 的缺陷？**

- 选项 A：统一自动恢复。操作少，但无法表达“原安全计划已经被判定有问题”，也会破坏 Tutorial 会话谱系。
- 选项 B：统一手动恢复。安全边界清楚，但普通 Experiment 每次安全核对后都需要研究人员重新启动，操作成本更高。
- 选项 C：按资源类型分层处理。修正 Station 时建立新的 Experiment，Tutorial 由原按钮恢复，普通 Experiment 才自动恢复。用户能看到每种恢复的原因，旧快照不会被错误复用。

**推荐默认：选项 C。理由是它同时保留安全修订的不可变性、Tutorial 的会话谱系和普通恢复的便利性。合并缺陷无论选哪项都必须修。**

---

## 6. S01：历史文件和真实测量数据不是同一个东西

### 6.1 历史文件里有什么

历史文件是 Pi 为一个 Agent 会话保存的 JSONL 对话记录。

它保存研究人员的消息、Agent 的回复、工具调用、工具返回值和会话状态信息。

它的用途是让 Agent 能够在之后继续理解原来的对话。

它不是 QCoDeS 数据库。

它也不是 Notebook、原始测量文件或实验审计库。

普通 qdevBot 的历史文件位于用户状态目录的 sessions 目录。

Pi 的旧行为是，直到 Agent 第一次产生回复之后，才把历史文件正式写入磁盘。

因此，一个启动后立刻停止的零消息会话可能只留下一个路径记录，没有真正的历史文件。

### 6.2 真实测量数据在哪里

测量动作通常通过 Notebook、instrMCP 和 QCoDeS 数据库产生数据。

Notebook 记录代码、执行输入和可见输出。

QCoDeS 数据库记录测量运行和数据表。

Project 的 data、artifacts 或外部仪器目录可能保存导出的原始数据。

Desktop 的审计记录保存 Agent 计划摘要、同意决定、Station 检查、工具摘要、状态变化、数据来源、停止动作和安全收尾结果。

这些数据路径和 Agent 历史文件彼此有关，但不是同一份字节。

删除历史文件不会自动删除 Notebook 或 QCoDeS 数据库。

反过来，保留 Notebook 也不能自动恢复丢失的完整对话文字。

### 6.3 零消息会话会不会丢测量数据

按“零消息会话”的定义，Agent 没有收到一条可以产生回复或工具调用的消息。

因此没有证据表明这个会话已经执行了 Agent 发起的测量。

在这种情况下，缺少历史文件主要损失的是一个空会话的可恢复形式，不是已经产生的测量数据。

Desktop 线的 `0f293b0` 在 2026-08-29 修复了这个问题。

新会话在 Agent 就绪时立即创建最小合法历史文件。

这样研究人员重开 App 后可以继续处理这个空会话，而不是看到历史文件不存在。

### 6.4 已有活动但历史文件丢失会怎样

如果审计记录显示这个会话已经有 Agent 输入、教程提示、回合完成或回合失败，Desktop 不应伪造一个空历史文件。

这说明会话确实发生过活动，但完整对话记录已经缺失。

研究人员应看到明确的历史丢失错误，而不是得到一个 Agent 什么都不记得的空白对话。

Desktop 线的 `155f2f3` 在 2026-08-29 为旧数据增加了这个迁移规则。

这条规则防止“真历史丢失”被静默伪装成“从未开始过”。

对真实测量数据要分两种情况说。

如果测量已经写入 Notebook、QCoDeS 数据库、Project 文件或外部记录，历史文件丢失不会删除这些数据。

如果某个工具只把测量结果作为 Agent 对话中的临时返回值，却没有把结果写入 Notebook、数据库或审计记录，那么完整对话丢失后，研究人员可能难以找回这份结果。

**证据不足：仓库现有文档没有证明每一个工具返回值都一定会被复制到独立的测量数据存储。**

因此不能把“历史文件不是数据文件”扩大解释成“任何情况下都不会丢失可用测量结果”。

可以确认的是，修复历史文件缺失本身不会回填已经不存在的测量字节。

它修复的是会话身份和恢复行为。

### 6.5 本节需要的裁定

**问题：历史文件缺失时，是否采用 Desktop 线规则：无 Agent 活动就补写空历史并记审计，有活动就明确报历史缺失而不伪造恢复？**

- 选项 A：只要路径和文件名合法就当作空会话继续。恢复成功率高，但真实对话丢失时 Agent 会静默失忆，研究人员可能把错误上下文用于后续控制。
- 选项 B：所有缺失文件都拒绝恢复。不会伪造历史，但零消息会话也无法恢复，用户会为一个本来没有内容的会话承担同样的错误。
- 选项 C：先看审计中是否有 Agent 活动。没有活动时补写最小历史并记录迁移，有活动时明确失败并保留审计证据。用户能区分“空会话”和“真实历史丢失”。

**推荐默认：选项 C。理由是它不伪造真实对话，也不牺牲零消息会话的可恢复性。**

---

## 结论性提醒

本轮真正需要项目经理裁定的核心不是每一个代码标识应当保留哪一行。

核心是四个产品边界。

第一，instrMCP 的能力由 instrMCP 自己拥有，qdevBot 不应长期模拟同一能力。

第二，前端同意身份和 Station 实验身份是两个不同问题。

第三，安全提供方的截止时间是硬件安全边界，不应由无上限的生产配置绕开。

第四，恢复流程必须把“旧 Station 仍然可信”“安全计划已被修正”“Tutorial 需要保持自身谱系”分别表达出来。

第五，Agent 对话历史、实验数据和审计记录必须继续作为三个不同存储面理解。

---

## 主要依据

- `docs/superpowers/specs/2026-07-10-qdevbot-desktop-prd.md`，Shenhao Miao，`14008fa`。
- `docs/superpowers/specs/2026-07-29-qdevbot-desktop-station-control-descriptor.md`。
- `docs/reports/2026-09-30-instrmcp-dependency-audit.md`。
- `docs/superpowers/plans/2026-09-30-unified-main-ledger-batch1-I2-S01-S13.md`。
- `docs/superpowers/plans/2026-09-30-unified-main-ledger-batch2-C-safety-supervisor.md`。
- `docs/superpowers/plans/2026-09-30-unified-main-ledger-batch3-B-runtime-launch.md`。
- `docs/qdevbot-desktop-lab-acceptance-handbook.zh-CN.md`。
- `docs/desktop-reliability-portability-backlog.md`。
- 当前阅读基线：`fbfc121`，对照 Windows 线 `0e606bf`、Desktop 线 `c26bf24`，共同祖先 `54946f3`。
