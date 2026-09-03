# QDevBot Desktop — frontend

Desktop 前端（本目录）与后端（`src/desktop/`，主代理所有）的分界：

- **契约唯一来源**：`src/desktop/contract.ts`（后端所有，本目录只以 `import type` 引用，类型擦除，零运行时耦合）。
- **本目录所有**：webview UI（React）、设计系统、transport/client、UI-only mock、扩展与打包（后续切片）。
- **不得修改**：`src/`、`tests/desktop/`、`demo/`。

## 结构

```
desktop/
  webview/                 # React 应用（同构：Vite dev / jsdom 测试 / 扩展 webview）
    index.html             # standalone dev 入口（mock 或 VS Code host 自动选择）
    vite.config.ts
    tsconfig.json          # 独立于根 tsconfig（DOM + bundler resolution）
    src/
      design/tokens.css    # 简约 Neo 设计令牌 — 唯一视觉来源
      design/app.css       # 布局与组件样式（只允许引用 tokens 变量；运行时几何除外）
      transport/
        types.ts           # DesktopTransport 接口 + schema 版本镜像（有测试钉住）
        client.ts          # 类型化 DesktopClient（包络、配对、事件路由、错误）
        inprocess.ts       # 进程内 transport — 集成测试用（真实 DesktopAdapter + fake bridge）
        mock.ts            # UI-only mock（dev server + 组件测试；不进产品包）
        vscode.ts          # 扩展 webview transport（postMessage ↔ host ↔ stdio child）
        fixtures.ts        # 契约类型夹具（capabilities 与后端常量集合相等断言）
      state/desktop-store.ts   # 事件接线 + 全部 actions（组件只见的 API）
      app/                 # App 壳、Workspace、入口
      features/            # welcome(+StationBuilder) / settings / project-manager / agent / status / observability
  extension/               # QDevBot 品牌内置扩展
    package.json           # manifest（commands/views/activation）
    tsconfig.json
    src/
      child-bridge.ts      # stdio child：spawn `qdevbot --mode desktop`、握手、路由、崩溃诊断、精确回收（vscode-free）
      webview-router.ts    # webview↔child 消息路由 + 原生目录选择桥（vscode-free）
      extension.ts         # activation 薄胶（唯一 import vscode 的文件）
  shell/
    UPSTREAM.json          # Code OSS pin：repository/tag/commit/tarballUrl/tarballSha256
    prepare.mjs            # fetch→sha256 校验→解包→patch queue→product overlay→stamp（幂等）
    install-extension.mjs  # 确定性装入扩展/webview/adapter（INSTALL-MANIFEST 含逐文件 sha256；缺 icon 即失败）
    dev-launch.mjs         # VS Code-compatible extension-host dev smoke（握手后 marker 校验，非 pinned Code OSS 启动证据）
    product.qdevbot.json   # QDevBot 品牌 overlay（marketplace 关闭）
    patches/series         # patch 队列顺序
  （上游源码与缓存全部进 .cache/qdevbot-desktop-shell/，已 gitignore，永不提交）

## 宿主证据口径

- `desktop:dev-launch` 证明的是"扩展在**真实 VS Code-compatible extension host**（本机 VS Code 1.130.x）中激活且 stdio adapter 完成 schema 握手（marker 含 handshake=ok + 非空 adapter child PID）"。
- 它**不是** pinned Code OSS 1.96.2 的启动或发布证据。Windows pinned tree、签名安装器和原生 L4–L7 oracle 现已实现，但只有对应 SHA 的正式签名 package artifact 才能证明 packaged gate；dev smoke 不能替代它。
- 当前 Windows 发布判定仍为 **NO-GO**：本机签名 package/installer/install/`verify-installed` 链路已通过；但同一待发布 SHA 仍需要 source gate 与正式签名 packaged L4–L7 的可审计 artifact，dev smoke 与本机安装自检不能替代 release gate。
```

## 命令

```bash
npm run desktop:dev        # Vite dev server（mock transport）→ 自动打开 http://localhost:5273/dev.html
npm run desktop:build      # webview 产物（稳定资产名 assets/index.js/css，供扩展宿主；production 根路径 index.html 无 mock，宿主外打开显示 fatal）
npm run desktop:typecheck  # webview 严格类型检查
npm run desktop:ext:build  # 扩展编译（child-bridge/router/extension；无 source map）
npm run desktop:prepare    # Code OSS 基座可复现准备（sha256 校验 + patch + overlay）
npm run desktop:package:macos    # 在原生 macOS 主机生成现有 macOS package
npm run desktop:package:windows  # 在原生 Windows x64 主机生成对应 Windows package
npm run desktop:windows:authenticode:local # 配置本机自签 Authenticode 环境，仅用于本地测试
npm run desktop:windows:authenticode:verify # 快速预检证书、SignTool 与 timestamp 配置
npm run desktop:package:windows:installer # 生成并自检经 Authenticode 验证的用户级安装器（必须配置真实证书）
npm run desktop:install:windows  # 运行已生成并签名的安装器
npm run desktop:verify-installed:windows # 运行安装目录内已签名卸载器的安装态自检
npm run desktop:uninstall:windows # 运行安装目录内已签名的卸载器
                                 # Windows 上必须经由 npm run：stage-adapter 与
                                 # prepare-native 需要 npm 传入的 npm_execpath，
                                 # 直接 node desktop/shell/package-windows.mjs 会失败
npx vitest run tests/desktop-ui/   # 前端全部测试
```

## Windows 源码兼容状态

Windows 目标复用现有 Desktop 产品、内置扩展、adapter、managed runtime 和 Code OSS patch queue，不增加聊天模型、RAG、仪器控制协议或其他产品功能。平台差异限定为：supervisor 使用当前用户的 Windows named pipe；Python/Conda/venv 使用 Windows 可执行文件布局；文件路径、系统环境变量、原生模块、Code OSS 输出目录和默认文件打开命令使用 Windows 约定。

- 仅声明原生 Windows x64 源码/package 入口；不声明 Windows ARM64、Linux 或 WSL package 支持。
- Desktop 不内置 Bash；代理的 `bash` 工具要求系统存在兼容 shell。推荐安装 Git for Windows；Cygwin/MSYS2 用户可在 `~/.qdevbot/config.json` 设置 `tools.bash.shellPath` 指向 `bash.exe`。
- Windows 的 capability inspection 与最终 Station Driver Probe 现统一使用经构建证明和运行时自检的 `AppContainer + Job Object` host；Driver Probe 会验证无 capability token、受限进程数/CPU/UI、只继承 stdio、runtime 只读边界、网络/设备/子进程/越界文件访问拒绝，再执行静态检查和真实 import。该接线及 Windows L3 suite 已进入源码，仍须由新的原生 Windows artifact 证明，未复跑前继续 fail closed。Station import、profile candidate 与 installed-package 不可变对象/审查存储使用父目录句柄、reparse point 拒绝、`FILE_ID_INFO` 身份回读、句柄锁及 no-replace/replace rename。
- **实机进度（原生 Windows x64）。** 全链路已跑通：`desktop:prepare`（19 补丁、36 文件零 CRLF）→ `desktop:runtime:build`（`qdevbot-runtime-win32-x64-py3.12.12-2a7ed21deb508905`）→ `desktop:package:windows`（`QDevBot Desktop.exe`，825MB，manifest kind `qdevbot-code-oss-windows-phase-one`）→ **首次启动成功**：可见窗口标题 `QDevBot Desktop`、10 个 Electron 进程、supervisor 写出 PID 与 build attestation、named pipe `\\.\pipe\qdevbot-desktop-<digest>` 建立。PID 文件写入成功即是 fsync 修复的直接证据（修复前 `writePidFile` 必以 EPERM 失败，supervisor 无法启动）。
- **最新可审计 source gate（2026-08-29，run `33233974364`，SHA `bdcee3b`）。** L0 registry-self 21/21、L1 compile、L2 contracts 496/496、L3 integration 611/611、Windows capability 2/2、Code OSS unit 15/15、real runtime 240/240、safety/device-write 全部通过；最终 Code OSS fixture 的 `WB-FIX-BRIDGE-01` 因 Windows 命令行没有暴露旧 extension-host 标签而找到 0 个目标，后续 fixture 未执行。识别现改为从同属主后代进程读取精确 `VSCODE_ESM_ENTRYPOINT=vs/workbench/api/node/extensionHostProcess`，并新增 Windows Driver Probe suite；两项都须以新 artifact 复跑，当前仍不能写成 L3 PASS。
- **启动成功不等于功能验收。** Windows 原生 L4–L7 等价 oracle 和累计 workflow 入口已经实现，覆盖已安装包身份、Workbench、原生 picker/快捷键/Notification Center、模拟 Station、安全边界、恢复、accessibility/performance 与 paid model；本机已完成签名 installer、安装与 installed-state 自检，但这些能力仍需同一 SHA 在交互式 Windows GUI runner 上产出逐 suite artifact。正式证据取得前 release gate 继续 fail closed，**仍不可称可发布。**
- **原生通知在 Windows 上此前完全无效（实机测出，两侧都不报错）。** Windows 只在 shell 能把进程映射回一个"已安装应用"时才投递桌面应用的 toast，而它接受的唯一映射是**开始菜单快捷方式上的 `System.AppUserModel.ID` 与进程声明的 id 相同**。phase-one 包是个裸目录、没有安装器，因此这个快捷方式从来不存在——patch 0006 一直在发 Windows 直接丢弃的通知。两侧都不报错是最要命的：`Notification.isSupported()` 返回 true，`show()` 正常返回，toast 就是不出现。已补 `npm run desktop:install:windows-shortcut`（`--remove` 卸载）：它从**打包产物的** `product.json` 读 id（不是源码 overlay——快捷方式与源码一致却与产物不一致，看着对、投递不了），经 `IShellLink` + `IPropertyStore` 写入，再把 id 和 target 从保存后的文件读回比对，不符即失败。刻意不放进 packager：往用户开始菜单写东西不是构建副作用。package manifest 已把该前提记为明示 limitation。实测证据：注册前后查 `wpndatabase.db`（含 `-wal`，只读主库会假阴性），`QDevBot.Desktop` handler 出现且通知条数 1→2。
- **两个快捷方式位置，参数刻意不同。** `desktop:install:windows-shortcut` 默认只写开始菜单（那是 Windows 映射 toast 的唯一入口，必须存在）；`--desktop` 额外在桌面放一个，`--remove` 两处一起清（否则会留下指向已卸载包的残留）。正式用户级安装器固定写开始菜单和桌面两处。桌面那个带 `--reuse-window`：裸启动 exe 会**每点一次就给运行中的实例加一个工作台窗口**（实测：点一次后同一 pid 下出现两个同名窗口），而桌面图标的用途是随手看一眼项目。已双向验证——无实例时正常开窗，有实例时再点窗口数与 pid 均不变。开始菜单那个保持普通启动。两处文件夹都经 `Environment.GetFolderPath` 解析而非拼 `APPDATA`：桌面和开始菜单常被 OneDrive、漫游配置或组策略重定向，拼出来的路径会把快捷方式放到用户永远看不到的地方，而工具还报成功。写入后 id、target、参数都从保存的文件里读回比对——参数被吞掉会改变点击行为，而从桌面上完全看不出来。
- **Windows toast 失败不再静默。** `notification.once('failed', …)` 在清理 native notification map 的同时写入主进程错误日志；发布验收仍以 Notification Center 原生 oracle 为准，日志不能替代送达证据。
- **实机专属缺陷（静态审查与 CI 都碰不到）。** (1) 构建临时目录名曾含 36 字符 UUID，使 instrmcp 的 JupyterLab labextension 资产路径达到 265 字符、超过 Windows MAX_PATH 260 而以 "No such file or directory" 失败；`mkdtempSync` 本身即保证唯一，UUID 已移除。(2) constraints 由 macOS 解析生成，缺两个 Windows 专属传递依赖——`multipyvu`（qmeasure 在 win32 上要求）与 `pywin32-ctypes`（keyring 的 Windows 后端）；已按平台 pin 补齐，并通过「装满一次性 venv 再与锁全量比对」确认没有第三个。
- **打包失败后必须清理孤儿进程再重试。** `desktop:package:windows` 经由 `npx node@20.18.0` 运行，父进程失败时它的 node 子进程不会退出，会继续占住 prepared tree 的 `node_modules`。下一次重试于是以 `MSB3491: 未能向 ...lastbuildstate 写入行，文件正由另一进程使用` 撞墙——报错本身与真实原因毫无关联。重试前先杀掉路径含 `_npx` 的 node 进程与残留的 `vctip`/`MSBuild`，必要时删掉 prepared tree 的 `node_modules`（它被 `preparedSourceSha256` 明确排除，删除后 `prepare` 仍判定 up to date）。
- **Windows 打包还需要 MSVC 的 Spectre 缓解库。** Code OSS 的 `@vscode/windows-registry` 的 vcxproj 要求它，缺失时 `npm ci` 在 prepared tree 里以 `MSB8040: 此项目需要缓解了 Spectre 漏洞的库` 失败。它是 Visual Studio 安装器「单个组件」里的独立勾选项，装了 C++ 生成工具并不会自动带上。组件 ID `Microsoft.VisualStudio.Component.VC.Runtimes.x86.x64.Spectre`，需要管理员权限安装。
- **构建环境前置。** `uv` 不读 Windows 系统代理，只认 `HTTP_PROXY`/`HTTPS_PROXY`；不设时 PyPI 直连会超时。首次构建的下载量会超过脚本对 `uv pip install` 设的 60 分钟上限，可先在脚本之外用同一份依赖清单预热 uv 缓存（同 index、同 pin，不影响可验证性），之后从缓存安装约 10 秒。
- **本仓库若以 WSL 创建 git worktree，Windows 侧 git 不可用**（`.git` 指针写的是 `/mnt/...` 路径），而打包需要 `git status`/`rev-parse` 记录源码证据。在 Windows 上打包请使用 Windows 原生 clone。
- **签名与安装链路已实现并通过本机默认签名验证。** `desktop:windows:authenticode:local` 可为本机 smoke test 创建自签证书并配置 thumbprint 签名；正式发布仍必须使用 CA 签发的 Authenticode 证书。`desktop:package:windows:signed` 对应用内每个 `.exe/.dll/.node` 使用 Windows SDK x64 SignTool、SHA-256 与 RFC3161 timestamp，并逐个回读验证；签名会改变 `qdevbot-windows-sandbox-host.exe` 字节，打包器会在签名后刷新并验证相邻 attestation，避免已签名包启动时因 helper hash 不匹配卡在 Starting。`desktop:package:windows:installer` 再生成原生 x64 用户级安装器、用同一证书签名，并立刻运行 installer `--verify` 自检。当前本机证据还覆盖安装器运行、开始菜单 AUMID 快捷方式重建、HKCU URL protocol 注册和 `desktop:verify-installed:windows`。没有证书/私钥时两条命令都会 fail closed，不能把源码测试写成“正式包已签名”。
- **安装器只管理固定产品边界。** 它把签名包的逐文件哈希清单嵌入自身签名，安装前与复制后分别验哈希和 Authenticode；目标固定为当前用户 `LocalAppData\\Programs\\QDevBot Desktop`，升级通过同卷 staging/backup 目录交换，注册 HKCU `qdevbot-desktop` URL protocol、开始菜单 AUMID 快捷方式和桌面快捷方式，失败恢复旧目录。卸载器先验证自身、安装状态、全部 payload、协议和快捷方式，再只移除这些受控对象；不会删除 `~/.qdevbot`、Projects、实验、日志或用户设置。release verifier 对 Windows packaged 输入强制要求这一已安装状态，裸应用目录不能进入 L4。
- Windows supervisor named pipe 使用当前用户访问设置；扩展和 Code OSS 主进程还会校验私有 PID 记录与存活进程。named pipe 是 kernel object，不能用普通路径的 `GetNamedSecurityInfoW(SE_FILE_OBJECT)` 作为 ACL oracle（该调用会返回 Win32 error 87）；Unix socket 保留文件模式断言，Windows 则保留 runtime 目录、PID、连接、重连和单实例契约。PID 存活校验仍不把该进程与 named-pipe 服务端强绑定；原生 Windows 上的 pipe 对象 DACL、服务端身份与重启/抢占行为仍必须作为发布证据验证。
- **`git apply` 必须关掉 autocrlf，否则 prepared tree 与 macOS 不可能一致。** Git for Windows 的系统配置默认 `core.autocrlf=true`，而 `git apply` 即使在仓库之外也遵守它：每个被 patch 命中的文件都会以 CRLF 重写。后果有三层——(1) 队列里下一个补丁的 LF preimage 立刻对不上，19 个补丁只能应用第一个；(2) `preparedSourceSha256` 随之改变，Windows 的 prepared tree 永远无法与 macOS 对齐，整套 attestation 失去意义；(3) 失败信息原本只说 "stale preimage"，看不出是行尾问题。`prepare.mjs` 的 win32 分支现在固定传 `-c core.autocrlf=false -c core.eol=lf -c core.safecrlf=false`。注意 `verifyPatchHunkLocations` 故意用严格的 `split("\n")` 读源文件（补丁侧用 `/\r?\n/`）——正是这个不对称暴露了本问题，不要为了"兼容"把它放宽成 `/\r?\n/`，那只会把行尾污染藏起来。
- **补丁应用工具在各平台并不等价（实机实测）。** 在真实 Windows 上 `desktop:prepare` 已跑通全部 19 个补丁，被补丁命中的 36 个文件全为 LF、零 CRLF 污染——而该机 `core.autocrlf=true`（系统级），证明 autocrlf 加固确实生效。但同一批补丁在 WSL/Linux 的 GNU patch 2.8 下会在 0005 的 `webviewElement.ts` hunk #1 失败，而 `verifyPatchHunkLocations` 判定该位置逐行精确匹配、`git apply` 在 Linux 上也能 19/19 全部应用。用 `c0702c3`（Windows 移植之前、macOS 可用状态）的原始补丁复测，失败完全相同——**因此这不是 Windows 改动引入的回归**，而是 GNU patch 的行为差异。Linux/WSL 本就不是支持目标，macOS 用的是 BSD patch 不受影响。但这说明 POSIX 分支的结果取决于装了哪个 `patch` 实现；`git apply` 已实测在 Windows 与 Linux 都能 19/19，统一改用 `git apply` 可以删掉整个平台分支并保证跨平台字节一致——需在 macOS 上验证后再动。
- **`O_NOFOLLOW` 在 Windows 上不成立（已被测试实证）。** Node 在 Windows 上不导出该常量，普通 `openSync` 会读穿符号链接。一般既有文件读取已统一走 `openNoFollowSync`（lstat、打开、fstat 身份回读），创建型写入走 `openCreateNoFollowSync`（先以 `CREATE_NEW` 抢占名字，既有名字再确认式打开）；它们消除了静默降级，但一般路径检查仍不是内核级 no-follow。安全关键的 Station import、profile candidate 和 installed-package publication 进一步使用 `WindowsPinnedDirectory`/`WindowsFileHandle`：`CreateFileW`/`NtCreateFile` 直接打开 reparse point、以 `FILE_ID_INFO` 锁定对象，并在异步检查或发布边界重新验证句柄与名字指向同一身份。
- **原子替换在 Windows 上可能瞬时失败。** Windows 的 `MoveFileEx` 在目标被杀软或索引服务持有时会返回 EPERM/EACCES/EBUSY，macOS 上不会出现。`src/desktop/` 的 32 处原子替换统一走 `renameReplaceSync`：Windows 上只对这三个错误码做有界同步重试，其余错误仍在首次尝试就抛出，POSIX 行为逐字节不变。新增原子写请一律使用该封装，不要直接 `renameSync`。
- `fsyncDirectory` 在 Windows 上必须是 no-op（Windows 无法 fsync 目录句柄，会返回 EPERM）。曾有七份实现——`platform-filesystem.ts` 一份加六个模块内私有副本，分四种写法。这种复制正是本次 Windows bug 类的温床：只要有人再抄一份而忘了 win32 早返回，Windows 就又会 EPERM。现已合并为 `platform-filesystem.ts` 中的唯一实现，六个副本全部删除。文件级 fsync 同理走 `fsyncFile`（Windows 需要可写句柄）。不要新建私有副本。
- **创建型写入此前会在 Windows 上跟随符号链接（7 处，不是记录里的 3 处）。** `O_CREAT` 配 `O_TRUNC`/`O_APPEND` 而没有 `O_EXCL` 时，Windows 上 `constants.O_NOFOLLOW` 是 `undefined`、按位或当 0，路径上预置的符号链接会被跟随并写穿。其中 `local-runtime-driver.ts` 那处写的是 **Jupyter 身份令牌**，等于把令牌交给链接指向的任意位置。新增 `openCreateNoFollowSync`（`openNoFollowSync` 的创建侧对应物，后者先 lstat 所以覆盖不了创建）：POSIX 保留内核语义；Windows 先用 `O_CREAT | O_EXCL`（映射 `CREATE_NEW`，拒绝任何已存在条目含符号链接）原子抢占名字，名字已被占用则走确认式打开（拒链接 + dev/ino 比对），两步之间不留窗口。注意回退分支必须保留 `O_CREAT`——Node 在 Windows 上只认能映射到自身 mode 字符串的组合，`O_WRONLY | O_TRUNC` 会得到 `EINVAL`。`audit-store` / `data-provenance-service` / `raw-log-store` 原本各自手写了一份 check-then-open，现已统一。
- **关键私有存储现在使用真实 Windows ACL，而不是伪造 POSIX mode 结论。** `windows-private-acl.ts` 从当前进程 token 分别读取 `TokenUser` 与 `TokenOwner`，把 SDDL 别名规范为完整 SID，并要求 owner 为当前用户、DACL protected、当前用户有访问权且没有其他 principal 的 allow ACE；查询失败或未知结构一律按不可信处理。`applyPrivateMode(0600/0700)` 写入 current-user-only DACL 后会回读验证。Windows 忽略 Node 的创建 mode，因此 `openCreateNoFollowSync(..., 0600/0700)` 在独占创建之后、返回 descriptor 之前立即应用 ACL；失败时关闭 descriptor 并清理尚未写入的空文件。覆盖面已扩展到 config/credential/log/Project/Jupyter/safety authorization、Station profile/package 对象与审查目录，以及 safety-provider package 的安装、加载、重读和清理。仍有 Station registry/draft/capability/connectivity 与 local-runtime 等直接 `chmodSync`/`fchmodSync` 路径待逐项迁移；不得据此声称整个 Windows 权限面已完成。
- **Windows runtime suite 不再以 POSIX mode 或 POSIX-only managed layout 代替覆盖。** managed-runtime 的 broken activation 与逃逸 link 用例现在在 Windows 通过 junction 运行；runtime-environment 的 packaged layout 用同一个必运行 test 按宿主构造真实形状。旧 survey 中 local-runtime 的 41 个失败主要由 pywin32 evidence 缺失级联，另有 8.3 短路径与长路径不一致；当前比较会把受限本地盘路径经 native realpath 统一，同时保留 dev/ino 和伪造路径拒绝。结果仍以新 Windows artifact 为准。
- **packaged release suites 已能在 Windows 上收集，Windows 原生 helper 也已接线。** 包身份改读产物 manifest，私有权限改用 Windows ACL，进程属主比较 SID，进程/窗口/通知分别使用 Win32、UI Automation 与 Notification Center oracle；冷深链接按进程 ancestry 识别 Electron 根进程，`Ctrl+Q` 在精确前台 HWND 上发送。macOS 的 LaunchServices、NSWindow、AX/VoiceOver oracle 保留为 macOS 实现，不再是 Windows 必经依赖。
- **正式 packaged 阻塞是证据环境，不是可跳过的测试。** 累计 L4–L7 workflow 要求 `[self-hosted, Windows, X64, qdevbot-gui]` 交互桌面 runner、正式 Authenticode PFX/password、RFC3161 timestamp URL，L7 另需 `OPENAI_BASE_URL` 与 `OPENAI_API_KEY`。缺少任一项即 NO-GO；本地自签名证书、service/session-0 runner、pending/skipped suite 均不能充当发布证据。
- 真正发布前必须在原生 Windows x64 干净环境验证依赖解析、ConPTY/native artifacts、managed runtime relocation、named-pipe ACL、最终 exe 名称和完整用户流程；不能以 macOS release gate 代替这些证据。

## 反 mock 约定

1. mock 只存在于 transport 层；组件只依赖 `DesktopClient` / `DesktopStore`。
2. `tests/desktop-ui/test-adapter-integration.ts` 用**真实 DesktopAdapter + fake AgentBridge** 跑同一 client——后端行为变化（含未实现方法）会立即反映在该测试上。
3. mock 广播的能力集由测试与真实契约 `DESKTOP_REQUEST_METHODS` 做集合相等断言，禁止硬编码数量。
4. mock 响应跨边界一律拷贝（structuredClone/展开），模拟序列化语义，防止共享引用污染客户端状态。

## 架构边界（主代理锁定，后续 goal queue 必须遵守）

1. **LATER = 迭代切片，不是产品边界。** 最终交付覆盖完整 PRD（Experiment 生命周期、JupyterLab/cell flow、safety/E-stop/recovery、audit/data、tutorial、offline、原生通知、accessibility、packaging）。任何切片不得丢失这些面的导航位置、状态模型或事件接线；汇报只说切片完成，不称产品完成。
2. **Station Assistant 事实来源（2026-07-29 修订）。** 可靠来源只有三个：instrMCP@7f5d854 `config/station.yaml` 的真实字段结构、当前选定 Python 环境内 QCoDeS 0.56.0 的 station JSON schema、对候选 module/class 的实际只读 import 验证。`config/drivers.yaml` 未被 InstrMCP 代码引用且多条路径在 QCoDeS 0.56.0 无法 import：**不得**渲染为可靠 driver catalog，默认不展示、不生成；最多标为"未经验证的遗留参考"。canonical station.yaml 的 `initial_value` 会在 QCoDeS `load_instrument` 时写硬件：Desktop 将其迁移为显式 consented action，绝不原样生成。safety manifest / outOfBand 只是候选 Desktop-owned 协议（未批准未接线），UI 不得表现为上游或已可用能力。Builder 等后端**更新后**的 catalog contract，不按旧 contract 实现。

## 后续队列（下一 goal 首要 P0）

- **closeProjectAndGoHome 只能成功后清空**：后端拒绝 active-control close 时，保留 authoritative project/runtime/safety/selection，并给 Stop / keep-running / cancel 控制入口；绝不可硬件在跑而 UI 假关闭。
- **App 级全局 safety strip**：基于 authoritative state 的常驻 Emergency Stop，任何导航（Home/Settings/面板切换/窄屏）都不可使其消失；不得以局部 CSS 掩盖。

## 视觉：简约 Neo

浅色中性画布 + 单一克制蓝 accent + 语义色仅用于状态；扁平表面、1px 发丝边框、圆角 ≤6px、卡片无阴影（阴影只留给菜单/通知浮层）。`demo/qdevbot-desktop/index.html` 仅作功能参考，其色值/阴影/卡片/栅格一律不继承。
