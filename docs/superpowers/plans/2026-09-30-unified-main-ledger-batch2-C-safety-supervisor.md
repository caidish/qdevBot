# 台账解释 第 2 批：C. 安全、沙箱与 supervisor（P08 / S06 / S08 / S12 / C-x）（待项目经理拍板）

- 起草：2026-09-30，独立只读分析 lane。固定提交：合并提交 `547ec88`（`integration/unified-main`，冲突处一律保留 Windows 侧并标 `TODO(ledger:<ID>)`），W = `0e606bf`（Windows 线），D = `c26bf24`（Desktop 线），共同祖先 = `54946f3`。
- 性质：解释与推荐，不是裁定。裁定写回 `2026-09-30-unified-main-decision-ledger.md`。
- 行号约定：不带前缀的 `文件:行` 指 `547ec88` 里的文件。`W 文件:行`、`D 文件:行`、`base 文件:行` 分别指 `0e606bf`、`c26bf24`、`54946f3`。`scene/文件:行` 指冲突现场（`git -c merge.conflictStyle=zdiff3 merge-tree --write-tree 0e606bf c26bf24`，结果树 `67fb6ad`）。另一条 lane 正在工作区里修隐患，本文不引用工作区。

五条结论：
1. **P08**：合并提交已经是推荐形态（保留 Desktop 的 `options` 回调，默认沙箱路径按平台取）。只需确认并删 TODO，不改代码。
2. **S06**：macOS 驱动探测的 CPU 预算推荐取 Desktop 的 15 秒，并保留 Windows 的"`resource` 模块缺失保护"。5 秒不是 Windows 线的决定，是共同祖先的旧值。合并态里 5 秒 CPU 配 20 秒墙钟，前者让后者没有意义。
3. **S08**：推荐"先认证，再运行 Desktop 的关闭感知处理器"。合并提交里认证顺序已经正确。但 Desktop 的关闭请求没接上，结果是两个平台的"Quit QDevBot Desktop"都弹错误框、退不出去。
4. **S12**：推荐优先级 修正 Station > 教程 > 普通恢复。合并提交丢了 Desktop 的"选了修正 Station 就不恢复旧会话"保护。这是合并缺陷，不论怎么裁都要修。
5. **C-x**：三处身份检查都是共同祖先就有的，Desktop 的 7afc5e7 删掉，Windows 没动，所以自动合并静默取了删除。推荐分别处理：内核侧 Python 核对接受删除（另在隐患 H9 里补一条"与启动器一致"的自检）、快照 runtime 哈希核对恢复一行、安装包宽松比对接受。Desktop 的宽松比对在 Windows 上因为路径写法永远不生效，这一点项目经理需要知道。

---

## P08 能力探测沙箱的默认可执行文件路径

术语：
- **能力探测沙箱**：Station 设置时，qdevBot 在一个隔离的 Python 子进程里导入驱动、实例化一次、枚举它的参数，得到"能力清单"。macOS 用系统自带的 `/usr/bin/sandbox-exec`。Windows 用项目自己编译的 `qdevbot-windows-sandbox-host.exe`（AppContainer 隔离）。
- **`options` 回调**：Desktop 线 7afc5e7 给这个服务加的一个函数参数 `isPackagedManagedRuntime`。服务用它判断当前 Python 是不是 qdevBot 自己安装的受管运行时。详见下文 C-x 第 3 处。

### 1. 两边各自为什么改
- 共同祖先：构造函数把默认沙箱路径写死为 `/usr/bin/sandbox-exec`（`scene/station-driver-capability-service.ts:1430-1432`）。
- Windows 线（2cc75ec，08-29，"harden Windows release gates"）：加了 `defaultSandboxExecutable()`。非 Windows 仍返回 `/usr/bin/sandbox-exec`。Windows 在模块目录和 `dist/desktop/` 下找 `qdevbot-windows-sandbox-host.exe`（`src/desktop/station-driver-capability-service.ts:979-987`）。同一提交加了 Windows 沙箱的构建证明文件校验和自检（`:1002-1044`）。
- Desktop 线（7afc5e7，09-04）：把构造参数存成成员 `private readonly options`，因为它新加的安装包比对要读 `this.options.isPackagedManagedRuntime`（`:1975`）。默认路径没动。
- 两边改的是同一行上两件互不相干的事，所以起了冲突。

### 2. 不同选择的用户可见后果
- **取 Windows 线（丢掉 `this.options`）**：代码编译不过，因为自动合并进来的 `:1975` 要读它。如果再把那一处改成不读回调，Desktop 的"受管运行时更新后 Station 仍可用"在 macOS 上失效（见 C-x.3）。
- **取 Desktop 线（写死 macOS 路径）**：Windows 上每次能力探测在校验沙箱文件时抛 "Station capability sandbox executable is unavailable or unsafe."（`:990-992`）。Station 设置里的驱动审阅、安装包迁移全部做不了。macOS 不受影响。
- **推荐方案（两者都要，即合并提交现状）**：两个平台各用自己的沙箱，回调保留。生产代码构造这个服务时不传路径（`src/desktop/adapter.ts:1136-1139`），所以默认值就是实际值。

### 3. 推荐做法
确认合并提交 `:1428-1429` 的写法，删掉 TODO。不需要改代码。

### 4. 如何验证
- Windows（先 `npm run build` 产出 exe）：跑 `tests/desktop/test-adapter.ts` 里两条安装包迁移测试，以及 `tests/desktop-ui/test-adapter-integration.ts` 的 AST-INT-2。lane A 报告里这三条因为缺 exe 失败。通过标准：不再出现 ENOENT，也不出现 "unavailable or unsafe"。
- 反例：把默认改回常量 `DEFAULT_SANDBOX_EXECUTABLE`，Windows 上这三条必须失败。
- macOS：现有能力探测测试套件（含 codesign 校验，`:1045-1064`）照常通过。

### 5. 证据
代码里确认的事实：
- 冲突现场：`scene/station-driver-capability-service.ts:1427-1436`。
- 合并提交：构造函数 `src/desktop/station-driver-capability-service.ts:1428-1429`。读回调 `:1975`。平台默认路径 `:979-987`。沙箱文件校验 `:989-992`。Windows 构建证明与自检 `:1002-1044`。
- 生产构造不传路径：`src/desktop/adapter.ts:1136-1139`。
- 来源提交：Windows 2cc75ec。Desktop 7afc5e7。

推断：无。

---

## S06 驱动探测沙箱的 CPU 预算与 `resource` 缺失保护

术语：
- **驱动探测沙箱**：Station 设置里的"isolated Driver check"。把驱动源码放进隔离的 Python 子进程里导入并实例化一次，证明它不碰网络、不写文件。与 P08 的能力探测是两个不同的沙箱，但 Windows 上共用同一个 exe。
- **CPU 预算**：子进程可用的 CPU 时间上限（Unix 的 `RLIMIT_CPU`）。到点由系统发 SIGXCPU 杀掉。
- **墙钟超时**：qdevBot 这边的秒表（`timeoutMs`）。到点 SIGKILL。
- **`resource` 模块**：Python 标准库里只在 Unix 上存在的模块。Windows 上导入会失败。

### 1. 两边各自为什么改
- 共同祖先：worker 脚本顶部直接 `import resource`。CPU 预算 5 秒（`base src/desktop/macos-driver-probe-sandbox.ts:121`）。墙钟 8 秒（`base :478`）。
- Windows 线（2cc75ec）：Windows 没有 `resource`。把导入改成 try/except（`src/desktop/macos-driver-probe-sandbox.ts:88-91`），`apply_limits` 加 `if resource is not None`（`:149`）。数值一个都没动。Windows 的 CPU 上限不在这段 Python 里，而由 C# 宿主的 Job 对象给，固定 8 秒（`W desktop/native/windows-sandbox-host.cs:987`）。墙钟由 `--timeout-ms` 传入，上限 30 秒（`cs:495-496`，TS 侧 `:623`）。
- Desktop 线（7afc5e7）：CPU 5 秒改 15 秒（`D :121`），墙钟 8 秒改 20 秒（`D :478`）。提交信息只写 "keep stations usable across runtime updates"。证据不足：为什么是 15。推断：同一提交加了用真实 QCoDeS 0.56.0 做探测的测试（测试超时 60 秒），导入 qcodes 在慢一点的 Mac 上 CPU 超过 5 秒。
- 自动合并已经取了 Desktop 的 20 秒墙钟（`:614`），CPU 留在 5 秒。

### 2. 不同选择的用户可见后果
CPU 预算只影响 macOS。Windows 由 C# 的 8 秒决定，不受这个数字影响。
- **取 Windows 线（5 秒）**：导入重的驱动在 5 秒 CPU 处被系统杀掉。qdevBot 看到的是"进程带信号退出"，归为 `driver-probe-protocol`（`:1172-1174`），界面里显示为 protocol-violation 而不是 timeout（`src/desktop/station-driver-probe-service.ts:226-227`）。研究员会以为驱动违反了协议。20 秒墙钟对这种情况起不了作用。
- **取 Desktop 线（15 秒）**：重驱动有 15 秒 CPU，20 秒墙钟兜底。恶意或死循环驱动最多多占 10 秒 CPU，仍然会被杀。
- **丢掉 `resource` 保护**：Windows 上 worker 第一行就 ImportError，每次探测都报 `driver-probe-protocol`，Station 永远到不了 ready。
- **推荐方案**：15 秒加保护。Windows 维持 C# 的 8 秒。

### 3. 推荐做法
macOS CPU 预算取 15 秒，保留 `if resource is not None` 保护，并删掉写在 Python worker 字符串里的 TODO 注释（`:148`，它目前是 worker 字节的一部分）。限定：Windows 的 8 秒是 C# 常量，改它会改变 exe 的 SHA 和构建证明，本轮不动，登记成 issue。

### 4. 如何验证
- macOS 单测：新增一条，驱动源码里放一个烧约 8 秒 CPU 的循环（例如反复算哈希）。`limits` 为默认时通过。`limits` 改成 5 秒 CPU 时失败，且错误码为 `driver-probe-protocol`。现有 "kills an infinite driver at the wall-clock deadline"（`tests/desktop/test-macos-driver-probe-sandbox.ts:266-278`）仍要通过。
- Windows 单测：`tests/desktop/test-windows-driver-probe-sandbox.ts` 全绿。反例：去掉 `if resource is not None`，Windows 上所有探测必须失败。
- 真机：在最慢的受支持 Mac 上，对一个真实 QCoDeS 驱动跑 isolated Driver check。通过标准：status passed，不出现 protocol-violation。

### 5. 证据
代码里确认的事实：
- 冲突现场：`scene/macos-driver-probe-sandbox.ts:148-161`。
- 合并提交：保护导入 `src/desktop/macos-driver-probe-sandbox.ts:88-91`。`apply_limits` `:147-152`。墙钟默认 20 秒 `:614`。取值范围 `:622-623`。墙钟 SIGKILL `:1137-1140`。超时与信号的归类 `:1159-1163`、`:1172-1174`。worker 哈希在运行时计算 `:372`。
- Windows C# 宿主：CPU 8 秒 `W desktop/native/windows-sandbox-host.cs:987`。墙钟参数范围 `cs:495-496`。超时返回 124 `cs:1019-1028`。
- 来源提交：Windows 2cc75ec。Desktop 7afc5e7。

推断（需要验证）：
- Desktop 把 CPU 提到 15 秒的动机是真实 QCoDeS 驱动导入超时。
- worker 字节改变只影响新探测记录里的 `workerSha256` 字段，不会让旧的探测记录失效。Station 注册表只校验这个字段的格式（`src/desktop/station-registry.ts:287-290`）。

---

## S08 supervisor 的命名管道认证与优雅关闭

术语：
- **supervisor**：桌面应用在后台常驻的 qdevBot 进程。它拥有 Project、Jupyter 和控制内核。关掉窗口它也活着，所以长任务不会断。
- **Desktop 协议**：界面与 supervisor 之间按行传的 JSON 请求和响应。每个请求有一个方法名。
- **端点**：macOS 用 Unix socket 文件，放在只有本用户能进的目录里。Windows 用命名管道 `\\.\pipe\qdevbot-desktop-<24 位哈希>`，哈希由运行时目录路径算出。
- **管道密钥**：Windows 线加的 32 字节随机数。每次 supervisor 启动时写到运行时目录的 `qdevbot-desktop-pipe.key`，文件权限只给当前用户。
- **关闭请求**：Desktop 线加的方法 `desktop.supervisor.shutdown`。
- **`closed` 承诺**：调用方可以等待的"已经完全关闭"信号。

### 1. 两边各自为什么改
- **macOS 为什么不需要认证**：socket 文件放在 0700 的运行时目录里，文件本身 0600，启动时还校验目录和 socket 的属主（`src/desktop/supervisor-server.ts:160-166`、`:301-304`）。文件系统权限挡住了其他用户。
- **Windows 为什么需要认证**（Windows 线 8354ae1，08-26，"attest Windows named-pipe peers"）：命名管道不在文件系统里，而在全机共享的命名空间里。Node 监听时不改它的权限（`:129`，`readableAll` 和 `writableAll` 都是 false），管道用操作系统默认权限。外部事实（微软 CreateNamedPipe 文档，不是本仓库代码）：默认权限给 Everyone 读，给创建者、管理员、SYSTEM 完全控制。所以同一台机器上任何进程都能连上这条管道，只要知道运行时目录路径就能算出管道名。Windows 线的做法：
  - 服务端每次启动生成密钥文件（`src/desktop/windows-named-pipe-security.ts:24-55`，随机 32 字节 `:33`，独占创建 `:38`，私有权限 `:46`）。
  - 每条新连接必须先发一行 HMAC 证明：用密钥对"服务端 PID + 随机数"做 HMAC-SHA256（`:101-122`）。限 2.5 秒内、不超过 4096 字节、在证明之前不得发任何协议字节（`:61-93`）。
  - 证明通过后才把连接加入客户端集合、才开始跑协议（`src/desktop/supervisor-server.ts:286-289`）。失败则关闭连接（`:290-293`）。
  - 客户端走 C# 代理 `qdevbot-windows-sandbox-host.exe --proxy-pipe`：读密钥文件并核对它的所有者和权限（`W desktop/native/windows-sandbox-host.cs:735-782`）、核对管道的所有者是当前用户且权限只给当前用户（`cs:642-713`）、取服务端 PID 与 pid 文件比对（`desktop/extension/src/supervisor-bridge.ts` 的 `attestWindowsPipe`，来自 8354ae1）、再发证明（`cs:802-827`）。Electron 主进程通过补丁 0020 走同一个代理（`desktop/shell/patches/0020-qdevbot-main-supervisor-windows-pipe-proxy.patch:83`、`:105-110`）。
  - 关闭时删除自己写的密钥文件（`src/desktop/supervisor-server.ts:142-148`，只删 PID 等于自己的那份）。
- **Desktop 线**（6cf9ca9，08-29，"stop idle supervisor on full quit"）：解决的问题记录在该提交改的 `docs/desktop-reliability-portability-backlog.md`："用户停止或退出后仍看到旧 Supervisor/Jupyter，旧进程随后占端口或让新 App 连接到错误实例"。做法：
  - 加关闭请求。只接受进程级的空请求（`:238-246`）。有正在处理的请求、有控制会话或安全锁时拒绝，返回 `SUPERVISOR_BUSY`（`:249-258`，`src/desktop/adapter.ts:1325-1330`）。成功响应写出去之后才真正关闭（`src/desktop/server.ts:160-163` 的 `afterResponseWritten`，`scene/supervisor-server.ts:319-323`）。
  - `close()` 改成可等待、幂等：第二次调用等第一次完成（`:325-347`）。命令行入口等 `closed` 再退出进程（`src/cli.ts:602-614`）。
  - 补丁 0014 的 Quit 流程：没有活动实验时先发关闭请求再 `app.quit()`（`desktop/shell/patches/0014-qdevbot-native-lifecycle.patch:64-69`、`:93-97`、`:121-135`）。有实验时弹"Cancel / Stop then Quit / Leave Running"三选。

### 2. 不同选择的用户可见后果
- **取 Windows 线（合并提交现状）**：认证顺序正确。但每条连接用的是裸 adapter 处理器，没有登记关闭方法（`:289` 是 `handler: adapter`，没传 `additionalMethods`）。服务端对关闭请求回 "Unknown Desktop method: desktop.supervisor.shutdown"（`src/desktop/server.ts:71-73`）。补丁 0014 把它当失败处理，弹出 "QDevBot did not quit / The Experiment could not be stopped safely."，应用不退出（`0014:136-147`）。两个平台都是这样。只有在有实验在跑的时候选 "Leave Running" 才能退出。关掉窗口（Cmd+W、关闭按钮）照常可以，但 supervisor 留在后台。Windows 上这个后台进程没有任何正常退出路径：Node 在 Windows 上不投递 SIGTERM，supervisor 又是脱离终端启动的（`desktop/shell/patches/0009-qdevbot-main-supervisor-owner.patch:153-160`），只能靠任务管理器或重启。这一点是推断。
- **取 Desktop 线**：Quit 正常。但 Windows 上任何本机进程不需要密钥就能发任何 Desktop 方法。包括关闭空闲的 supervisor、`project.create`、`experiment.start`、安全操作。本机其他用户的进程也能连。客户端的 C# 代理仍然会校验，但服务端不校验就等于没锁。
- **推荐方案**：先认证，再把连接交给 Desktop 的关闭感知处理器。用户看到的与 Desktop 线相同，安全边界与 Windows 线相同。
- 细节差异：Windows 线的 `close()` 第二次调用立即返回，调用方可能在清理完成前继续。Desktop 线的等第一次完成。合并提交已经取了 Desktop 的写法（`:326`），且密钥清理已在里面（`:332`）。

### 3. 推荐做法
连接处理改成：先 `authenticateWindowsNamedPipeClient`，通过后调用 `runDesktopProtocolConnection` 并传 Desktop 的 `handler`、`additionalMethods`、`afterResponseWritten`。`close()` 保持合并提交的可等待写法。限定：关闭请求必须只在认证之后可达，当前结构已保证。`tests/desktop/test-supervisor-server.ts` 里两条 Desktop 关闭测试在 Windows 上要改成传 `supervisor.pipeKeyPath`（`:186`、`:223`），否则在 `connect()` 处就被拒（`:47-48`）。隐患 H10 的两项检查里，"客户端等 `closed`"在 547ec88 已满足（`src/cli.ts:614`），"未认证连接必须被拒"也已满足，H10 剩下的实质就是本条。补丁 0014 的调用方已经在位，不需要再改。

### 4. 如何验证
- Windows 单测（先 `npm run build` 产出 exe）：两条 Desktop 关闭测试改传密钥路径后通过。现有 "requires possession of the private supervisor key before accepting Windows pipe protocol bytes"（`tests/desktop/test-windows-platform-support.ts:42-86`）通过。新增反例：不认证直接发关闭请求，2.5 秒内连接被关闭、没有任何响应、supervisor 仍在。错的 MAC 得到 "authentication failed"。
- 两平台单测：关闭后 pipe key、pid、build 文件都不存在。`close()` 调两次都等到完成。有控制会话时发关闭请求得到 `SUPERVISOR_BUSY` 且 supervisor 仍活。
- 真机（两平台）：没有实验时 Quit，应用退出，进程表里没有 supervisor 和 Jupyter。有实验时 Quit，出现三选对话框。选 "Stop then Quit" 后没有残留进程。选 "Leave Running" 后 supervisor 仍在，再次打开应用能重新连上同一个。Windows 另加：关闭后 `<QDEVBOT_HOME>\runtime\desktop-supervisor\qdevbot-desktop-pipe.key` 不存在。

### 5. 证据
代码里确认的事实：
- 冲突现场：`scene/supervisor-server.ts:226-290`（Windows 的密钥写入对 Desktop 的处理器声明）、`:292-329`（连接处理）、`:354-382`（关闭）。
- 合并提交 `src/desktop/supervisor-server.ts`：端点 `:59-69`。监听不改权限 `:129`。删密钥只删自己的 `:142-148`。运行时目录私有与属主校验 `:160-166`。密钥写入 `:222-224`。Desktop 处理器（未接线）`:237-281`。连接处理与认证顺序 `:283-295`。macOS socket 权限 `:301-304`。可等待关闭 `:325-347`。返回对象 `:348-355`。
- `src/desktop/windows-named-pipe-security.ts`：密钥 `:24-55`。读取证明的限制 `:61-93`。验证 `:101-122`。
- `src/desktop/server.ts`：未知方法拒绝 `:60-73`。`additionalMethods` 默认空集 `:147`。响应写出后回调 `:160-163`。
- `src/desktop/adapter.ts:1325-1330`：有控制会话或安全锁时拒绝关闭。
- `src/cli.ts:602-614`：等 `closed`。
- 补丁：`0014:64-69`、`:93-97`、`:121-147`、Cmd+Q 与菜单 `:161-168`、`:200`。Windows 线旧版 Quit 不发关闭请求（`W desktop/shell/patches/0014-qdevbot-native-lifecycle.patch:63-67`）。`0009:153-160` 脱离启动。`0020:83`、`:105-110` 主进程走代理。
- C# 代理：以读写权限打开管道 `W cs:567-575`。管道所有者与权限核对 `cs:642-713`。密钥文件核对 `cs:735-782`。发证明 `cs:802-827`。
- 服务端的回复只是把随机数原样回显（`windows-named-pipe-security.ts:122`，`cs:822-825`）。它不证明服务端持有密钥。C# 里那条错误文字 "server did not authenticate possession of the private key" 说得比实际多。服务端身份靠的是管道所有者核对和 PID 比对。
- 测试：Desktop 关闭测试 `tests/desktop/test-supervisor-server.ts:160-200`、`:202-241`，`connect()` 在 Windows 上要求密钥 `:46-48`。
- 来源提交：Windows 8354ae1。Desktop 6cf9ca9。

推断（需要验证）：
- Windows 命名管道的默认权限内容来自微软文档，本仓库没有自己设权限的代码。
- Node 在 Windows 上不投递 SIGTERM，所以 Windows 线的 supervisor 没有正常退出路径。
- Desktop 线的作者在 macOS 上从未遇到管道问题，所以没有对应设计。
- Windows 上启动前的"已在运行"探测（`:170-171`）会连一次管道再断开，服务端会在日志里留一行"closed before authentication"。只是噪音。

---
## S12 安全锁解除之后怎么恢复

术语：
- **安全锁**：停止或急停时，安全程序没能确认仪器处于安全值，qdevBot 锁住硬件写入，界面出现红色横幅 "Safety state unknown — hardware writes blocked"。
- **核对解锁**：横幅上的 "Verify Station safe state…"。让审阅过的安全提供者重新读一遍仪器，读数全部安全才解锁。
- **冻结 Station**：实验创建时固定下来的 Station 快照。实验期间不变。
- **修正 Station**：Desktop 线的概念。当冻结快照里的安全计划本身有错（例如安全值填错），研究员在 Station 库里做一版修正、授权、跑探测，再在横幅里把它选为 "Recovery safety authority"。旧实验保持不可变，研究员用修正版新建实验。
- **教程会话**：引导式实验。它有自己的会话谱系，界面上有 "Resume Tutorial Session" 按钮。
- **普通恢复**：解锁后自动给失败的实验重开一个控制内核，接回原来的对话和 Notebook。

### 1. 两边各自为什么改
- 共同祖先：解锁成功后一律自动恢复（`scene/desktop-store.ts:2875`）。
- Windows 线（9fa0b89，09-15，"close packaged tutorial recovery races"）：教程实验解锁后不自动恢复，改为提示 "Station safe; Tutorial ready to resume"，让研究员自己按 Resume Tutorial Session（`desktop/webview/src/state/desktop-store.ts:2848-2850`、`:2865-2872`。横幅文案与按钮 `desktop/webview/src/features/safety/SafetyBanners.tsx:63-66`、`:144`）。理由见该提交的测试 TUT-8b：自动恢复走的是通用路径，会生成一段不属于教程谱系的"generic control segment"，教程的证据链就断了（`tests/desktop-ui/test-tutorial.tsx:395-420`）。
- Desktop 线（7afc5e7，09-04）：加修正 Station。横幅多了下拉框、确认勾选、验收记录输入（`SafetyBanners.tsx:74-121`）。后端 `safety.resolve` 接 `recoveryStationId`，校验它与冻结 Station 是同一物理 Station（`profileHash` 相同）、给修正版冻结新快照、记录安全验收授权（`src/desktop/adapter.ts:2169-2255`）。前端选了修正 Station 就不恢复旧会话（`scene/desktop-store.ts:2877`，`recoveryStationId ? false : …`）。测试 SAFE-1B 断言这条路径不发 `session.resume`（`tests/desktop-ui/test-experiment.tsx:440-477`）。
- 合并提交：两边的字段和界面都留着，Desktop 的下拉框还在。但 store 的分支取了 Windows 线：教程就提示并返回，否则一律恢复旧会话（`:2865-2873`）。Desktop 的 `recoveryStationId ? false` 保护没了。

### 2. 不同选择的用户可见后果
- **取 Windows 线（合并提交现状）**：普通实验选了修正 Station 并核对成功后，store 仍然对旧实验调用 `resumeRecoverySession`（`:2873`，实现 `:3042-3057`）。也就是对刚被判定安全计划无效的冻结 Station 重开控制内核。推断：后端会拒绝，报 "This Experiment's frozen built-in safety plan is from an older revision…"（7afc5e7 加在 `src/desktop/local-runtime-driver.ts` 的错误），研究员先看到成功提示再看到失败提示。SAFE-1B 失败。教程实验的行为与 Windows 线一致。
- **取 Desktop 线**：修正 Station 流程正确。教程实验解锁后自动走通用恢复，Windows 线修的谱系断裂问题回来。TUT-8b 失败。
- **推荐方案（修正 Station > 教程 > 普通）**：选了修正 Station 就不恢复旧会话，提示 "Station safe; use the corrected Station"。教程实验提示 Resume Tutorial。其余自动恢复。横幅上的说明文字按同一顺序选。
- 推断：教程用的是模拟 Station，并且会复用已有的那一个（`src/desktop/adapter.ts:4553-4564`）。下拉框只列同 `profileHash` 的其他就绪 Station（`SafetyBanners.tsx:33-41`）。所以"教程 + 修正 Station"几乎不会同时出现。优先级主要是让代码自洽。

### 3. 推荐做法
store 的分支改为：先判 `recoveryStationId`（不恢复），再判教程（提示并返回），最后普通恢复。横幅说明文字：选了修正 Station 用 Desktop 的版本（`scene/SafetyBanners.tsx:89-94`），教程用 Windows 线的版本，其余用原版。限定：选了修正 Station 时按钮标签建议改成 "Verify safe state"，因为它不会恢复会话。这一条是建议，不是必需。

### 4. 如何验证
- 两平台 desktop-ui 单测：SAFE-1B（选修正 Station，不发 `session.resume`）、TUT-8b（教程不发 `experiment.start` 和 `session.resume`，提示 Tutorial ready to resume）、以及它前面那条普通实验自动恢复的测试（`tests/desktop-ui/test-experiment.tsx:413-425`，提示 "Station safe; Session recovered"）同时通过。
- 新增一条：教程实验加上一个同 `profileHash` 的模拟 Station 夹具，选它为修正 Station。通过标准：不发 `session.resume`，不发 `experiment.start`，提示为 corrected Station。
- 手测（任一平台，模拟 Station 即可）：急停，出现横幅，选修正版，勾选并填验收记录，核对。通过标准：没有自动起内核，提示 "create a new Experiment with the corrected Station"。

### 5. 证据
代码里确认的事实：
- 冲突现场：`scene/SafetyBanners.tsx:11-17`、`:24-50`、`:72-95`。`scene/desktop-store.ts:2864-2878`。
- 合并提交：`desktop/webview/src/state/desktop-store.ts:2825-2890`（`resolveSafety`），教程判断 `:2848-2850`，Windows 分支 `:2865-2873`，`resumeRecoverySession` `:3042-3057`。`desktop/webview/src/features/safety/SafetyBanners.tsx:18-21`（教程判断）、`:22-41`（修正 Station 候选）、`:63-72`（说明文字）、`:74-121`（下拉与验收输入）、`:132-137`（调用 `resolveSafety`）、`:144`（按钮标签）。
- 后端：`src/desktop/adapter.ts:2169-2255`（修正 Station 校验与授权）。教程复用模拟 Station `:4553-4564`。
- 测试：SAFE-1B `tests/desktop-ui/test-experiment.tsx:440-477`。TUT-8b `tests/desktop-ui/test-tutorial.tsx:395-420`。
- 来源提交：Windows 9fa0b89。Desktop 7afc5e7。

推断（需要验证）：
- 合并现状下选修正 Station 之后，后端对旧实验重开内核会被拒绝，而不是真的用旧计划起内核。要在模拟 Station 上实测。

---

## C-x 自动合并静默删除的三处身份检查（台账里没有，lane A 报告发现）

三处检查都在共同祖先里。Desktop 线的 7afc5e7 把它们删了。Windows 线一行没动。三方合并的规则是"一方改了、另一方没动，就取改了的那方"，所以合并提交里没有这三处，也没有冲突标记和 TODO。它们和 P08、S06 同出自 7afc5e7。

术语：
- **运行时指纹**：qdevBot 对当前 Python 环境的快照。包含解释器真实路径与 SHA256、site-packages 路径、每个依赖包的版本与文件哈希。整体再哈希成一个 `fingerprintHash`。
- **安装包驱动授权**：审阅一个 pip 安装的驱动包时记录的身份。包含包名、版本、模块哈希、当时的运行时指纹哈希、当时的 Python 真实路径与哈希。研究员确认之后带 HMAC 回执。
- **受管运行时**：qdevBot 自己下载安装的 Python。更新时整个目录换成新版本，Python 的路径和字节都会变。
- **内核启动脚本**：qdevBot 生成的 Python 脚本，控制内核进程启动时执行，在内核里再做一遍自检。
- **冻结快照清单**：`snapshot.json`。实验创建时从 Station 记录复制过来，里面同时放着授权和它的回执。

### C-x.1 内核启动脚本里的 Python 核对

**曾经做什么**：内核进程自己取 `sys.executable` 的真实路径和 SHA256，必须等于授权里记录的 Python。不等就抛 "Control child Python does not match installed package authority"，内核起不来（`base src/desktop/local-runtime-driver.ts:1521-1523`，`W :1923-1925`）。

**防什么**：内核真正跑在哪个 Python 上，由内核自己证明，不信启动器。启动器选错解释器（PATH 混淆、venv 转发器、隐患 H9 里"冻结 runtime 与当前选中 Python 分叉"）都会在这里被拦下。

**Desktop 为什么删**：受管运行时更新之后 Python 必然变。这条检查会让所有安装包 Station 永远起不来。Desktop 的替代：TS 侧 `exactRuntimeIdentity` 核对当前指纹与磁盘上的 Python 一致（`src/desktop/station-driver-capability-service.ts:1111-1124`）。`installedPackageAuthorityMatchesRuntime` 要求包的字节一致，Python 变了但属于受管打包运行时就放行（`src/desktop/runtime-environment-service.ts:294-307`）。内核里仍然核对包的版本、METADATA 与 RECORD 哈希、文件清单、模块哈希（`src/desktop/local-runtime-driver.ts:1952-1978`）。

**现在少了什么（推断）**：内核不再自证"我跑在启动器选定的解释器上"。H9 已经指出 Windows 侧启动用 `controlPythonPath`、探测导入上下文用 `this.pythonPath`，两者分叉时没有东西拦。

**用户可见后果**：
- 恢复共同祖先原文：macOS 上受管运行时更新后，安装包 Station 起不来，Desktop 的功能失效。
- 接受删除：依赖启动器选对解释器。错了没有第二道闸。
- 推荐：接受删除"与授权记录比对"的版本。在隐患 H9 的修复里加一条新检查：启动脚本把启动器实际选定的解释器路径与哈希写进 payload，内核核对自己的 `sys.executable` 与它一致。这与运行时更新不冲突。

**如何验证**：内核启动脚本测试，两平台。payload 里写错的解释器路径或哈希，内核在 attest 阶段失败。写对的通过。

### C-x.2 冻结快照解析里的 runtime 哈希核对

**曾经做什么**：`snapshot.runtimeFingerprintHash` 必须等于 `authorization.authority.runtimeFingerprintHash`（`base :774`，`W :948`）。不等就抛 "Frozen Station execution authorization is invalid"。

**防什么**：`snapshot.json` 里的大多数字段没有签名，只有授权有 HMAC 回执。这条把一个可改的字段钉到有签名的字段上。

**Desktop 为什么删**：把运行时兼容判断整体搬到 adapter 提供的校验函数里（`src/desktop/adapter.ts:1274-1312`）。源码 Station 在那里仍然要求两者相等（`src/desktop/runtime-environment-service.ts:283`）。安装包 Station 的"保留旧运行时"路径也要求相等（`src/desktop/adapter.ts:4670-4673`）。另外两条路径只看当前运行时与已提交修订的关系，不看快照里的这个哈希。合并提交的 `parseSnapshotAuthority` 还保留着修订号与清单哈希的核对（`src/desktop/local-runtime-driver.ts:983-994`）。

**删了会怎样（推断）**：一个被改过 `runtimeFingerprintHash` 的 `snapshot.json`，对安装包 Station 能通过快照解析。后果有限。这个哈希还被绑进安全提供者授权（`src/desktop/local-runtime-driver.ts:5093-5104`），不一致会在安全授权核验处暴露。

**恢复的代价**：零。Station 注册表在授权时就要求记录的哈希等于授权的哈希（`src/desktop/station-registry.ts:1274`）。冻结时把两者原样复制进快照（`:1172-1175`）。所以合法快照一定相等。Desktop 自己的"保留旧运行时"路径也假设相等。

**推荐**：恢复这一行。

**如何验证**：两平台单测。手改 `snapshot.json` 的 `runtimeFingerprintHash`，启动控制必须失败并报 invalid。不改则通过。

### C-x.3 能力服务里安装包授权与当前运行时的严格比对

**曾经做什么**：四项必须全等：指纹哈希、Python 真实路径、Python 哈希、包制品（`W src/desktop/station-driver-capability-service.ts:1926-1931`，`base :1629-1635`）。不等就抛 "Installed package authority does not match the selected runtime fingerprint."。

**Desktop 改成什么**：`installedPackageAuthorityMatchesRuntime`。包版本与制品必须一致，然后"指纹相等"或"当前是 qdevBot 自己的受管打包运行时"二者满足其一（`src/desktop/runtime-environment-service.ts:294-307`）。"是不是受管打包运行时"由 adapter 传回调（`src/desktop/adapter.ts:1136-1139`，`src/desktop/station-driver-capability-service.ts:1972-1976`）。

**安全上少了什么**：Python 换了也放行，条件是换成的是 qdevBot 自己安装的受管运行时。指纹相等本身蕴含 Python 路径与哈希相等，因为 `exactRuntimeIdentity` 证明指纹覆盖了这些字段（`:1111-1124`）。所以"指纹相等"的分支与 Windows 线等价。宽松只在"受管打包"分支。

**Windows 上的事实**：`isPackagedManagedRuntime` 要求当前 Python 路径等于 `<受管目录>/bin/python`（`src/desktop/runtime-environment-service.ts:764-770`）。Windows 的受管 Python 在 `<受管目录>\venv\Scripts\python.exe`（`:141`，由 `:690` 写入指纹）。所以 Windows 上这个回调永远返回 false，宽松分支永远不走。合并后 Windows 的行为与 Windows 线的严格比对等价。反过来说，Desktop 的"受管运行时更新后 Station 仍可用"在 Windows 上不存在。更新后研究员会看到 "This Station's reviewed Python or Driver package content changed. Open Station setup, review the current package, run its isolated Driver check, and commit a new Station revision before starting control."（`src/desktop/adapter.ts:4720-4722`）。这是隐患 H7（POSIX 路径写死）的一个具体后果。

**推荐**：接受 Desktop 的宽松比对。两个平台同一策略，H7 修好之后 Windows 自动获得同样的宽松。如果项目经理不想让 Windows 获得这个宽松，需要单独说明。

**如何验证**：
- macOS 真机：`manual_test.md:285` "Installed-package Station survives an unrelated managed Runtime update"，目前 Pending。
- Windows：H7 修复前，受管运行时更新后安装包 Station 必须报上面那句话。H7 修复后按 macOS 清单重跑。
- 单测：`tests/desktop/test-runtime-environment-service.ts` 里 `installedPackageAuthorityMatchesRuntime` 的现有用例。补一条：`currentRuntimeIsPackagedManaged` 为 false 且指纹不等时必须拒绝。

### C-x 证据汇总
代码里确认的事实：
- 删除来源：7afc5e7 对 `src/desktop/local-runtime-driver.ts` 的改动删掉 `runtimeFingerprintHash` 比对和内核侧 Python 核对三行。对 `src/desktop/station-driver-capability-service.ts` 的改动把四项全等换成 `installedPackageAuthorityMatchesRuntime`。
- Windows 线这三处与共同祖先逐字相同：`W local-runtime-driver.ts:948` 对 `base :774`。`W :1923-1925` 对 `base :1521-1523`。`W station-driver-capability-service.ts:1926-1931` 对 `base :1629-1635`。
- 合并提交里三处都不存在：`src/desktop/local-runtime-driver.ts:983-994` 没有哈希比对。`:1952-1978` 的 `__qdb_attest_package` 没有 Python 核对。`src/desktop/station-driver-capability-service.ts:1971-1976` 用的是宽松函数。
- Desktop 的替代位置：`src/desktop/adapter.ts:1274-1312`、`:4656-4723`。`src/desktop/runtime-environment-service.ts:274-307`、`:764-780`。
- 快照与授权的哈希相等由注册表保证：`src/desktop/station-registry.ts:1274`、`:1172-1175`。
- 现有测试没有覆盖这三条检查：`0e606bf` 与 `547ec88` 的 `tests/` 目录里都搜不到那三条错误文字。

推断（需要验证）：
- C-x.1 的残余风险只在启动器选错解释器时出现，正常路径下没有用户可见差异。
- C-x.2 的篡改场景会在安全授权核验处暴露，没有逐步实测。

---

## 台账之外的观察

1. **合并提交下两个平台都无法通过 Quit 退出**（S08 第 2 部分）。这不是新决策，但项目经理应知道当前候选版本的这个状态。
2. **S12 合并缺陷**：选了修正 Station 仍然尝试恢复旧会话。不论 S12 怎么裁，这一处都要改。
3. **Windows 驱动探测的 CPU 上限是 C# 里的常量 8 秒**，与 macOS 的 5 秒或 15 秒都不同，台账里没有条目。改它会改变 exe 的构建证明。建议登记 issue，本轮不动。
4. **Desktop 的"受管运行时更新后 Station 仍可用"在 Windows 上不生效**（C-x.3）。它是 H7 的后果，但 H7 的检查项（managed-runtime 测试覆盖两种布局）不会自动覆盖这一条。建议在 H7 的验收里加"Windows 受管更新后安装包 Station 仍可启动"。
5. **C# 代理的一条错误文字夸大了服务端认证**（S08 第 5 部分）。服务端的回复只回显随机数，不证明持有密钥。服务端身份靠管道所有者核对和 PID 比对。建议改文字，不改逻辑。
6. **写在 Python worker 字符串里的 TODO 注释**（`src/desktop/macos-driver-probe-sandbox.ts:148`）是 worker 字节的一部分。S06 施工时记得一起删。

---

## 需要项目经理拍板的具体问题
1. **P08**：是否确认合并提交的写法（保留 Desktop 的 `options` 回调，默认沙箱路径按平台取），只删 TODO？推荐：是。
2. **S06**：macOS 驱动探测的 CPU 预算是否取 15 秒，并保留 `resource` 缺失保护？推荐：是。
3. **S06 附带**：Windows 原生沙箱的 8 秒 CPU 上限是否本轮不动、登记 issue？推荐：不动，登记。
4. **S08**：是否采用"先认证，再运行 Desktop 的关闭感知处理器（含 `desktop.supervisor.shutdown`）"，关闭保持可等待并清理 pipe key，两条 Desktop 关闭测试在 Windows 上改传密钥路径？推荐：是。
5. **S12**：是否采用优先级 修正 Station > 教程 > 普通恢复，并修复合并提交里丢失的"选了修正 Station 就不恢复旧会话"保护？推荐：是。
6. **C-x.1**：是否接受删除内核侧"与授权记录比对 Python"的检查，并在 H9 修复里改加"内核核对自己跑在启动器选定的解释器上"？推荐：是。
7. **C-x.2**：是否恢复 `parseSnapshotAuthority` 里 `snapshot.runtimeFingerprintHash` 与授权哈希相等的那一行？推荐：恢复。
8. **C-x.3**：是否接受 Desktop 的宽松比对，并让 Windows 在 H7 修好之后获得同样的宽松？推荐：是。如果 Windows 不该获得，请单独裁定。
