# 台账解释第 4 批：D. 打包与构建（待项目经理拍板）

- 起草：2026-09-30，基于合并提交 `547ec88`，并对照 Windows 线 `0e606bf`、Desktop 线 `c26bf24`。
- 性质：解释与推荐，不是裁定。裁定写回 `2026-09-30-unified-main-decision-ledger.md`。
- Windows 线指 `0e606bf` 中 feiniao0071 负责的 Windows 适配。Desktop 线指 `c26bf24` 中 Shenhao Miao 负责的 macOS/Desktop 打包流程。
- 这里的 Code OSS 是 QDevBot 打包所依赖的上游桌面外壳。这里的适配器依赖是 QDevBot 扩展随包携带的 Node 原生与 JavaScript 依赖。

四条结论：

1. 当前 `547ec88` 为了让合并先落地，九个待裁定项都暂时保留了 Windows 侧。每个位置都有 `TODO(ledger:...)`，所以当前代码不是最终平台方案。
2. P09、P10、P11、P13 主要决定两个平台能否找到正确的文件并把不该进包的文件排除。P12、P14、S10 主要决定失败时会不会损失上一次可用的构建结果。S09、S11 主要决定原生依赖能否在 Windows 与 macOS 上得到同一个可验证的结果。
3. 推荐的总体方向不是整套取 Windows 或整套取 Desktop。保留 Windows 的平台路径、Visual Studio 发现、Windows npm CLI、原生模块裁剪和签名信息。采用 Desktop 的候选目录、构建锁、失败回滚和依赖暂存方式。
4. 每项都必须分别跑 Windows 打包 smoke 和 macOS 打包 smoke。一个平台通过不能证明另一个平台的路径、原生模块或签名流程正确。

---

## P09：扩展打包时要排除哪些文件

### 1. 两边各自为什么改

Windows 线把依赖哈希交给 `stage-adapter` 的 `excludeAdapterDependency`。它排除 source map 和 `node_modules/.bin`。扩展本体的 Webview 与适配器目录只排除 `.map`。这套实现来自 Windows 打包加固工作，相关提交包括 `6a967b2`、`cd5199d`，最终进入 `0e606bf`。

Desktop 线增加了 `packagingNoise`。它把 source map 和 `.DS_Store` 都视为打包噪声。Desktop 线不仅在复制时过滤它们，也在哈希和泄漏检查时使用同一口径。这个改动来自 `fc56395`，提交标题是 `fix(desktop): omit packaging noise`。

### 2. 不同选择会带来什么用户可见的后果

- **取 W**：Windows 和 macOS 的包会继续排除 source map，但 `.DS_Store` 可能被复制到 macOS 包中。研究员通常看不到这个文件，但它会出现在安装包的文件清单和哈希输入里。不同 Finder 操作可能让同一源码得到不同的包哈希。
- **取 D**：`.DS_Store` 和 `.map` 都不进入包。打包内容更干净。问题是 Desktop 的噪声过滤需要与 Windows 的依赖哈希、暂存目录和 `.bin` 过滤合并，否则复制内容、哈希内容和泄漏检查会各自使用不同的文件集合。
- **推荐方案**：保留 W 的依赖暂存结构，把过滤谓词统一升级为 D 的 `packagingNoise`。这样既保留 Windows 的依赖哈希绑定，也不会把 macOS 噪声带进包。

### 3. 推荐做法

采用“Windows 的暂存和依赖哈希结构加上 Desktop 的统一噪声谓词”，并要求复制、哈希、manifest 和泄漏检查使用同一个谓词。

### 4. 如何验证

在 Windows 和 macOS 各做一次 fixture 打包。fixture 同时放入普通 JavaScript、一个 `.map` 文件、一个 `.DS_Store` 文件和一个 `node_modules/.bin` 文件。通过标准是最终扩展目录中四类噪声都不存在，manifest 的文件列表也不包含它们。再改变一个普通依赖文件，验证依赖哈希变化。单独改变被排除的噪声文件，验证输入哈希不变化。

### 5. 证据

**代码里确认的事实：** `547ec88:desktop/shell/install-extension.mjs:66-108` 读取 stage marker 并以 `.map` 和 `.bin` 作为 Windows 侧依赖排除条件。`547ec88:desktop/shell/install-extension.mjs:178-204` 的复制和泄漏检查也只针对 source map。`547ec88:desktop/shell/install-extension.mjs:88` 的 TODO 记录了 Desktop 侧还希望排除 `.DS_Store`。冲突表 `2026-09-30-unified-main-conflicts-B-shell-pr68-main.md:14-15` 记录了两侧差别。Desktop 侧改动来自 `fc56395`。

**推断：** `.DS_Store` 不会改变程序运行，但会改变包内容和可能的完整性证明。是否有现有发布消费者依赖这些文件，证据不足，需在 smoke 包中确认。

---

## P10：managed runtime bundle 应该从哪里找

### 1. 两边各自为什么改

managed runtime bundle 是随桌面应用携带的 Python 运行时压缩包。Windows 线把目标平台写入目录名。当前固定提交中的路径是 `macos-arm64`、`macos-x64`、`windows-x64` 这一类带平台和架构的名字。这样 Windows 与 macOS 不会共用一个看起来相同的 bundle。Windows 线的跨平台打包改动来自 `63ba957`。

Desktop 线后来增加 `resolveManagedRuntimeBundlePath`。它从 shell cache 的旁边寻找 runtime，并默认使用 `macos-<arch>`。这个改动来自 `9d2e9a9`。它解决了 macOS 打包把 shell cache 放到自定义目录时仍能找到兄弟 runtime 的问题。

### 2. 不同选择会带来什么用户可见的后果

- **取 W**：平台目录名清楚，Windows smoke 可以找到 `windows-x64`，macOS smoke 可以找到 `macos-arm64`。如果操作者把 shell cache 和 runtime 一起搬到一个自定义 artifacts 目录，程序仍会去仓库 `.cache/qdevbot-managed-runtime` 找。runtime 实际存在但位置不同，打包会报告 bundle 缺失。
- **取 D**：macOS 的 bundle 可以放在共享 shell cache 的旁边。macOS smoke 更适合临时构建目录。若直接照搬写死的 `macos-` 路径到 Windows，Windows 可能错误读取 macOS bundle，或者在 Windows 包缺失时给出误导性的路径错误。
- **推荐方案**：保留 D 的“从共享 shell cache 推导路径”能力，但让函数接收目标平台和架构，并生成 `macos-<arch>` 或 `windows-<arch>`。不能写死 `macos-`。

### 3. 推荐做法

使用一个参数化的 runtime 路径解析函数。默认根目录来自 `shellCacheDir` 的既定布局，显式传入的 bundle 路径优先，平台 slug 和架构必须参与目录名。

### 4. 如何验证

Windows smoke 设置独立的 shell cache，并在其兄弟目录放 `windows-x64` runtime。macOS smoke 用同样布局放 `macos-arm64` runtime。两个 smoke 都不额外设置 runtime 环境变量时必须成功。再放置一个错误平台的 bundle，验证程序拒绝它而不是静默打包。最后用显式 `managedRuntimeBundlePath` 覆盖默认路径，验证覆盖仍然有效。

### 5. 证据

**代码里确认的事实：** `547ec88:desktop/shell/package-macos.mjs:319-355` 计算 `targetSlug`，并在默认路径中生成 `${targetSlug}-${requestedArch}`。`547ec88:desktop/shell/package-macos.mjs:360-389` 随后按平台和架构验证 bundle 的 manifest、版本和 build lock。`547ec88:desktop/shell/package-macos.mjs:352` 的 TODO 明确记录了 Desktop 侧的相邻 cache 路径方案。冲突表 `...-conflicts-B-shell-pr68-main.md:17` 记录了 W 的平台目录与 D 的 `macos-` 路径差异。W 的来源提交为 `63ba957`，D 的来源提交为 `9d2e9a9`。

**推断：** 如果默认根目录只取仓库 `.cache`，自定义 shell cache 下的 macOS smoke 会失败。固定提交中的路径表达式足以支持这个风险判断。具体发布目录是否已经由外部脚本统一设置，证据不足。

---

## P11：准备 Code OSS 依赖时，哪些平台步骤必须执行

### 1. 两边各自为什么改

Windows 线增加了 Visual Studio C++ 工具链发现。它还会清理旧的 `npm_config_node_gyp`，为 Code OSS 安装临时创建 Git 元数据，并只在 macOS 设置 CXXFLAGS 兼容参数。它的目标是让 Windows 原生依赖能找到正确的 Visual Studio 2026 工具链。Visual Studio 处理来自 `459fa69`。Windows 打包总流程来自 `63ba957`。

Desktop 线为 macOS 预置 ripgrep 和 Electron 下载缓存。这样 macOS 打包在已有缓存时不需要重新下载固定版本的二进制文件。相关 Desktop 方案来自 `a974a52` 和 `9d2e9a9`。

### 2. 不同选择会带来什么用户可见的后果

- **取 W**：Windows smoke 能发现 Visual Studio，安装 Code OSS 依赖时能构建原生模块。macOS smoke 不一定使用 Desktop 预置的 ripgrep 和 Electron 缓存，可能重新下载，离线或受限网络环境中会失败。
- **取 D**：macOS smoke 能复用已校验的 ripgrep 和 Electron 缓存。Windows smoke 如果没有等价的 Visual Studio 检查，失败会落在 npm 原生依赖构建的深处，操作者只看到 node-gyp 或 C++ 编译错误。
- **推荐方案**：两边都保留。Windows 分支只做 Windows 的 Visual Studio、Git metadata 和 node-gyp 处理。macOS 分支只做 darwin 缓存预置。不能让 darwin 的路径或缓存步骤流入 Windows。

### 3. 推荐做法

保留 W 的 Windows 工具链发现和 D 的 macOS 固定缓存预置，并在进入安装前按平台校验前置条件。

### 4. 如何验证

Windows packaging smoke 使用一个可发现的 Visual Studio C++ 工具链。通过标准是 Code OSS 依赖安装完成，gulp 可执行文件存在，原生模块后续 smoke 可加载。另跑一个没有 Visual Studio 的 Windows fixture，必须在安装前给出明确失败。macOS smoke 使用预置的 ripgrep 和 Electron cache，关闭网络后仍应通过；删除 cache 后允许下载路径工作。两个 smoke 都必须检查没有给错误平台设置 CXXFLAGS 或使用错误平台路径。

### 5. 证据

**代码里确认的事实：** `547ec88:desktop/shell/package-macos.mjs:189-240` 暴露 Windows Visual Studio 发现、临时 Git metadata、npm CLI 和 darwin-only CXXFLAGS。`547ec88:desktop/shell/package-macos.mjs:190-191` 的 TODO 记录了 D 侧预置 darwin cache 方案。`547ec88:desktop/shell/package-macos.mjs:320` 的 P12 TODO 说明这些步骤还与平台统一入口耦合。冲突表 `...-conflicts-B-shell-pr68-main.md:18` 记录了两侧步骤。W 来源为 `459fa69` 和 `63ba957`，D 来源为 `a974a52`。

**推断：** macOS cache 预置本身不能替代依赖安装。它只能减少下载或固定下载来源。Windows 没有 Visual Studio 时失败位置会不会稳定落在安装前，需由 smoke 验证。

---

## P12：两个平台是否共用一个有锁的打包入口

### 1. 两边各自为什么改

Windows 线把原来的 macOS packager 泛化为 `packageDesktop(options, targetPlatform)`。一个入口根据目标平台处理 runtime、输出目录、原生 runtime 和 Authenticode。Windows 线的泛化来自 `63ba957`。

Desktop 线为长时间 Code OSS 构建增加 build lock。它把实际构建逻辑放进 `packageMacOSUnlocked`，外层入口获取锁并在 finally 中释放。这个方案来自 `f01e39a`。自动合并时同名 `packageMacOS` 出现了三份，构成 H1。当前固定提交保留了唯一的 `packageMacOS` 导出，并在其位置留下 P12 TODO。H1 是当前能否解析和加载模块的直接风险。

### 2. 不同选择会带来什么用户可见的后果

- **取 W**：Windows 和 macOS 都能通过同一个泛化入口打包，平台差异集中在参数中。两个打包进程同时运行时没有 Desktop build lock，可能同时修改同一个 prepared Code OSS tree 或输出目录。第二个进程可能删除第一个进程正在使用的文件。Windows smoke 与 macOS smoke 单独运行可能都通过，平行运行才暴露问题。
- **取 D**：单个平台入口有 build lock，两个进程不会同时施工。若直接把 Desktop 的 macOS-only wrapper 原样拿来，Windows 不会获得正确的目标 slug、输出目录和签名参数。自动合并的重复 export 会在更早阶段直接阻止模块加载。
- **推荐方案**：保留一个共享的 `packageDesktopUnlocked(options, targetPlatform)`，外层的 macOS 和 Windows 入口都获取同一个 shell-cache build lock。最终只能有一份每个平台的公开 export。

### 3. 推荐做法

采用 Desktop 的锁形状和 Windows 的跨平台函数。先解决 H1 的重复 export，再让两个平台 wrapper 共享同一把锁。

### 4. 如何验证

Windows 与 macOS smoke 各做一次单进程打包。通过标准是入口可导入，输出目录、runtime、原生 executable 和平台 manifest 都正确。再同时启动两个针对同一个 shell cache 的打包 fixture。一个应正常运行，另一个应立即报告已有构建锁，不能删除第一个进程的输出。故意抛出构建错误，验证锁在 finally 中释放。对 `package-macos.mjs` 做 `node --check` 和模块 import，确保没有重复 export 或未定义 wrapper。

### 5. 证据

**代码里确认的事实：** `547ec88:desktop/shell/package-macos.mjs:319-437` 是 Windows 侧保留的跨平台打包函数。`547ec88:desktop/shell/package-macos.mjs:566-574` 只有一个 `packageMacOS` 和一个 `packageWindows` export，P12 TODO 位于 `:320`。冲突表 `...-conflicts-B-shell-pr68-main.md:20` 记录 W 的泛化入口与 D 的 build lock。H1-H4 在该文档 `:40-45`。Windows 来源为 `63ba957`，Desktop build-lock 来源为 `f01e39a`。

**推断：** 没有并行 smoke 不能证明没有竞争。单进程测试只能证明入口能工作，不能证明锁的边界正确。

---

## P13：打包结果里的平台路径和签名信息怎么组织

### 1. 两边各自为什么改

Windows 线把打包结果按平台选择 resources 根目录。macOS 使用 `.app/Contents/Resources`，Windows 使用应用目录下的 `resources`。它还根据平台选择 Electron executable，并在 Windows manifest 中记录 Authenticode 状态。这个内容来自 Windows x64 source port `63ba957`。

Desktop 线在同一逻辑块里主要做了缩进和结构整理。它没有提供 Windows executable、resourcesRoot 或 Authenticode 的等价内容。冲突表 `...-conflicts-B-shell-pr68-main.md:22` 明确把 W 内容列为应保留部分。

### 2. 不同选择会带来什么用户可见的后果

- **取 W**：Windows smoke 可以从正确的 `resources/app` 找到主应用和 `.exe`，并能区分 unsigned 与 verified Authenticode。macOS smoke 使用 `.app` 内正确的 Resources 路径。
- **取 D**：如果只保留缩进变化，Windows 可能继续使用 macOS 的 `.app/Contents/Resources` 假设，或者 native runtime 验证找不到 `.exe`。签名状态也可能不进入 Windows manifest。Windows 安装包可能看似生成成功，但用户启动或安装验证时才失败。
- **推荐方案**：取 W 的平台内容。保留 D 的可读性整理。签名要求继续由 `requireAuthenticode` 控制，不把 unsigned 伪装成 verified。

### 3. 推荐做法

保留 Windows 的 resources、executable、native runtime 和 Authenticode 分支，并只采用不改变路径语义的格式整理。

### 4. 如何验证

Windows smoke 生成未签名包和要求签名包各一次。未签名包必须在 manifest 中标记 unsigned。要求签名但没有有效签名配置时必须在 preflight 失败。通过有效 fixture 签名时必须记录 verified。macOS smoke 必须重新打开 `.app`，读取 `Contents/Resources/app/product.json`，并验证 Electron executable 和 managed runtime 都在预期位置。两个平台的 manifest 都要能重新读回 `resourcesRoot` 派生的文件哈希。

### 5. 证据

**代码里确认的事实：** `547ec88:desktop/shell/package-macos.mjs:449-461` 根据目标平台选择 app root 和 Electron executable。`547ec88:desktop/shell/package-macos.mjs:539-559` 在 Windows manifest 中记录签名状态和安装限制。`547ec88:desktop/shell/package-macos.mjs:452` 的 P13 TODO 标明此处暂未完成最终裁定。冲突表 `...-conflicts-B-shell-pr68-main.md:22` 记录了 W 内容和 D 的缩进差别。W 来源为 `63ba957`。

**推断：** 仅看 package 命令返回成功不足以证明路径正确。必须打开生成的 app 或读取 Windows manifest 才能证明资源落在消费者实际读取的位置。

---

## P14：准备 Code OSS 失败时是否保留上一次可用树

### 1. 两边各自为什么改

Windows 线的 `prepare` 先清空 shell cache，再下载、解压和应用 patch。Windows 文件扫描器可能短暂锁住目录，所以 Windows 线在清理时增加 `maxRetries` 和 `retryDelay`。这个 retry 修复来自 `8d78f22`。

Desktop 线创建候选目录。它在候选目录里完成下载、解压、patch、overlay 和 stamp。全部完成后才把旧 cache 改名并把候选目录提升为正式 cache。失败时旧 cache 保留。这个设计来自 `7d1e3a6`，并与 Desktop build lock 配套。

### 2. 不同选择会带来什么用户可见的后果

- **取 W**：新下载或 patch 失败后，旧的 prepared Code OSS tree 已经被删除。下一次打包只能重新开始。网络断开、patch preimage 变化或磁盘空间不足都会把上一次可用的开发环境变成空 cache。Windows 扫描器造成的短暂删除失败会重试，但不会保护旧 cache。
- **取 D**：新候选失败时旧 tree 和 `PREPARED.json` 仍可使用。成功后一次性替换。并发 prepare 会被 build lock 拒绝。代价是需要正确清理候选目录和旧目录，Windows 目录锁可能让清理延后。
- **推荐方案**：采用 D 的候选目录和原子替换，保留 W 的 Windows 删除 retry。正式 cache 只有在全部 patch 与 hash 验证成功后才替换。

### 3. 推荐做法

把“旧 cache 绝不先删”作为硬不变量。Windows 的 retry 只用于候选目录和旧目录清理，不能成为删除旧 cache 的替代方案。

### 4. 如何验证

先成功准备一棵 fixture tree。然后让下载、patch hunk、overlay 或 hash 校验中的一项失败。通过标准是原来的 tree、stamp 和 hash 完全不变。再制造并发 lock，第二次 prepare 必须立即失败且不触碰旧 tree。再写入一个已退出进程的 stale lock，下一次 prepare 必须恢复 lock 并成功。Windows 和 macOS 都要跑这三组 smoke。

### 5. 证据

**代码里确认的事实：** `547ec88:desktop/shell/prepare.mjs:298-344` 在下载前调用 `clearCache()`，并在 hash 错误时再次清理。`547ec88:desktop/shell/prepare.mjs:303` 的 P14 TODO 记录了 Desktop 候选目录方案。`547ec88:desktop/shell/prepare.mjs:357-387` 在正式 cache 目录直接解压、应用 patch 并写 stamp。冲突表 `...-conflicts-B-shell-pr68-main.md:25` 记录 W 的清理 retry 与 D 的候选目录方案。W 来源为 `8d78f22`，D 来源为 `7d1e3a6`。

**推断：** 旧 cache 被删除后，用户可以重新下载并准备，但这会把一次可恢复的失败变成长时间阻塞。是否有发布流程把旧 cache 当作唯一离线来源，证据不足，因此 smoke 必须覆盖离线情形。

---

## S09：Code OSS 依赖安装采用完整 npm ci 还是分阶段安装

### 1. 两边各自为什么改

Windows 线执行完整的 `npm ci`。它通过 pinned npm CLI 安装依赖和生命周期脚本。Windows 侧把 Visual Studio 环境变量传给这次安装，并只在 macOS 设置 CXXFLAGS。这样原生模块可以走 Windows 的 node-gyp 和 Visual Studio 工具链。

Desktop 线把安装拆成几步。第一步使用 `npm ci --ignore-scripts`。之后手动执行 Electron install，再对 `build`、`extensions` 和各 extension 子目录分别执行 npm ci。它还设置 CI、缓存和重试环境变量。Desktop 线的相关方案来自 `9d2e9a9`，Windows 线的完整安装来自 `63ba957` 和 `459fa69`。

### 2. 不同选择会带来什么用户可见的后果

- **取 W**：Windows smoke 的安装路径直接符合 Windows npm 与 node-gyp 的工作方式。生命周期脚本会在完整安装中运行。它依赖 Visual Studio 正确可发现。macOS smoke 会在不需要的地方运行完整生命周期，可能受到上游脚本或路径差异影响。
- **取 D**：macOS smoke 可以控制 Electron 下载和各目录的安装顺序。`--ignore-scripts` 减少父仓库脚本污染。Windows 如果直接采用 D 的流程而仍使用 `:` 拼接 PATH，子进程可能找不到 Node 或 npm。若没有把 VS 变量传入每个分目录 npm ci，原生构建会在后段失败。
- **推荐方案**：采用 D 的分阶段和 fail-closed 结构。Windows 使用 `path.delimiter`，只在 Windows 传 Visual Studio 变量。macOS 才设置 CXXFLAGS。保留 W 的 gulp 探测和 Windows npm CLI。

### 3. 推荐做法

把安装拆成可验证的阶段，并按平台传递环境变量。不要用一份 POSIX PATH 拼接方式覆盖 Windows。

### 4. 如何验证

Windows smoke 在有 Visual Studio 的机器上安装 Code OSS 依赖，并检查每个原生模块在 Electron ABI 下可加载。再用没有 Visual Studio 的 fixture，验证失败发生在明确的前置检查。macOS smoke 在网络关闭但 cache 完整时通过。两平台都检查 gulp、Electron、ripgrep 和 extension 子目录的依赖均已安装。额外检查 npm 生命周期脚本不会写入项目仓库或错误的父级 hooks。

### 5. 证据

**代码里确认的事实：** `547ec88:desktop/shell/package-macos.mjs:189-240` 是当前 Windows 侧完整 npm ci 和 VS 变量路径。`547ec88:desktop/shell/package-macos.mjs:190-191` 的 S09 TODO 记录了 Desktop 分阶段方案。冲突表 `...-conflicts-B-shell-pr68-main.md:19` 列出完整 npm ci、ignore-scripts、Electron install、分目录 npm ci 和 PATH 差异。D 来源为 `9d2e9a9`，W 来源为 `63ba957`、`459fa69`。

**推断：** `--ignore-scripts` 本身不能证明原生依赖已经可用。只有 Electron ABI smoke 和实际 gulp 构建能证明分阶段安装没有漏掉脚本产生的文件。

---

## S10：Code OSS 构建失败时，扩展安装应不应该进入原子回滚范围

### 1. 两边各自为什么改

Windows 线先清理输出目录，运行 Code OSS 构建。构建成功后才把 QDevBot extension 安装进 prepared tree 和最终 app。这样构建阶段不会遍历扩展携带的大量 adapter/node_modules 文件，避免 EMFILE。EMFILE 是 Windows 文件描述符耗尽错误。这个结构来自 `63ba957`。

Desktop 线把构建、扩展安装、runtime 复制和最终校验放进 try。它先把旧输出目录改名为 previous，再在失败时删除新输出并恢复 previous。失败清理和恢复来自 `7d1e3a6`。

### 2. 不同选择会带来什么用户可见的后果

- **取 W**：扩展在构建后安装，可以降低 EMFILE 风险。构建失败时新输出目录可能留下半成品。旧的可用 app 不会自动恢复。下一次 smoke 可能把残留目录当作本轮输出。
- **取 D**：失败时旧 app 可以恢复，发布者不会拿到半成品。若把扩展安装过早放入 Code OSS 构建，会重新引入 Windows 上的 EMFILE 风险。D 的原子结构必须保留 W 的安装时机。
- **推荐方案**：采用 D 的 previous-output 回滚结构。保留 W 的“构建完成后再安装扩展”顺序，并把安装、验证和 runtime 复制放入同一个 try。

### 3. 推荐做法

让输出目录和扩展安装共享一个可回滚事务。构建成功前不触碰正式输出。构建成功后安装扩展仍然要经过 manifest 和平台 runtime 校验。

### 4. 如何验证

先准备一个已通过的 app。让 `runBuild` 在不同任务中途抛错。Windows 和 macOS smoke 都必须读回旧 app 的哈希，确认旧 app 未变。成功构建时确认扩展安装在 Code OSS build 之后执行，并确认 `INSTALL-MANIFEST.json`、managed runtime 和 platform manifest 都存在。并发打包还应与 P12 的 build lock 一起验证。

### 5. 证据

**代码里确认的事实：** `547ec88:desktop/shell/package-macos.mjs:416-447` 先清理输出并运行 build，之后才调用 `install` 和 `verifyInstalledExtension`。`547ec88:desktop/shell/package-macos.mjs:420` 的 S10 TODO 记录了 Desktop 原子回滚方案。冲突表 `...-conflicts-B-shell-pr68-main.md:21` 记录两侧安装时机差异。W 来源为 `63ba957`，D 来源为 `7d1e3a6`。

**推断：** 如果输出目录是新目录而旧 app 不存在，回滚只能保证“不留下新半成品”，不能创造一个可用 app。发布 smoke 必须同时覆盖有旧输出和无旧输出两种状态。

---

## S11：适配器依赖暂存采用哪种原生模块安装和缓存事务

### 1. 两边各自为什么改

Windows 线直接清理 adapter stage，再用 Windows npm CLI 安装 production dependencies。它按 Electron runtime 重建 `better-sqlite3`，关闭源码构建，之后裁掉异平台的 `koffi` native variant。marker 使用 schema 5，并绑定平台、架构、package-lock 哈希、Electron runtime 和依赖树哈希。Windows 的异平台 native pruning 来自 `9016804`。稳定 Windows L3 的依赖重建来自 `bd153d8`。

Desktop 线创建临时 stage。完整安装成功后才替换旧 stage。它固定 Electron 兼容的 `undici`，对 Pi 0.84.4 应用 Node 20 compatibility patch，并使用 Electron headers 的 disturl。它的 marker 是 schema 4，还记录 undici 和 Pi patch 版本。Pi 处理来自 `9c5ab61`。

### 2. 不同选择会带来什么用户可见的后果

- **取 W**：Windows stage 的 npm CLI、平台 pruning 和依赖哈希与 Windows 环境更贴近。stage 中途失败会先删除旧 stage，下一次必须重新安装。关闭源码构建依赖可用的预编译 native binary。没有对应预编译包时，失败可能发生在加载阶段。
- **取 D**：stage 中途失败不会破坏上一次可用依赖。undici 和 Pi patch 的版本关系被写进 marker。源码构建更可能适配当前 Electron ABI，但耗时更长，也需要编译工具。若原样采用 Desktop 的 `disturl` 和 npm 流程，Windows 的 npm CLI、平台 pruning 和 `rg.exe` 兼容可能丢失。
- **推荐方案**：采用 D 的临时 stage 和原子替换。加入 W 的 Windows npm CLI、平台 native pruning、package-lock 哈希和 Electron runtime 验证。源码构建还是使用预编译，需要用 Windows 与 macOS smoke 的实际 native load 结果决定，不应凭偏好选择。

### 3. 推荐做法

把 stage 当作可替换的缓存事务，而不是先删后装的目录。schema 应升级到能同时记录平台、架构、lock hash、Electron ABI、undici、Pi patch 和最终依赖树哈希的版本。原生模块安装方式由两个平台的 load smoke 决定。

### 4. 如何验证

Windows smoke 和 macOS smoke 各从空 stage 开始。先完成安装，再用 Electron 的 `ELECTRON_RUN_AS_NODE` 加载 `better-sqlite3`、`koffi`、Pi 和 `undici`。通过标准是数据库查询成功、koffi 指针大小检查成功、Pi 的 `AgentSession` 和 `ModelRuntime` 存在、undici 的 fetch 存在。随后在安装中途注入失败，确认旧 stage 和旧 marker 仍能读回。改变 package-lock、Electron ABI、平台或架构，必须使旧 marker 失效。检查 ripgrep 时同时覆盖 `rg` 与 Windows 的 `rg.exe` 文件名。这个最后的路径问题与 H4 相关。

### 5. 证据

**代码里确认的事实：** `547ec88:desktop/shell/stage-adapter.mjs:39-57` 裁剪异平台 koffi binding。`547ec88:desktop/shell/stage-adapter.mjs:138-172` 使用 schema 5 marker 并在重建前直接删除 stage。`547ec88:desktop/shell/stage-adapter.mjs:201-228` 使用 Windows npm install/rebuild、`build_from_source:false`、prune 和依赖树哈希。`547ec88:desktop/shell/stage-adapter.mjs:144` 的 S11 TODO 记录了 Desktop 原子暂存和 Pi/undici 方案。冲突表 `...-conflicts-B-shell-pr68-main.md:27-28` 记录 schema、源码构建、disturl、prune 和 ripgrep 差异。W 来源为 `9016804`、`bd153d8`，D 来源为 `9c5ab61`。

**推断：** “预编译”或“源码编译”哪一个更适合两个平台，不能从 npm 命令成功退出判断。必须通过 Electron ABI 下的实际模块加载。H4 的 `rg.exe` 问题在冲突计划中被记录为无标记隐患，但固定提交中的最终 stage 代码没有一个独立的跨平台 ripgrep smoke 来证明它已解决，因此仍应作为验收项保留。

---

## 交叉耦合的四个危险点

- **H1：重复 `packageMacOS` 导出。** 它会在模块加载或解析阶段阻止打包，不是普通运行时差异。它由 P12 决定，必须先保证单一公开入口。
- **H2：try 块内的 darwin 路径。** 如果把 Desktop 的失败回滚结构直接套到 Windows，`.VSCode-darwin-*` 和 `vscode-darwin-*-min-ci` 会把 Windows 构建带到错误目录。它与 P10、P11、P12、P13 联动。
- **H3：build lock 位置。** Desktop 方案锁定 `.cache/qdevbot-desktop-shell`，Windows 线使用 `shellCacheDir`。锁和实际输出不在同一根目录时，锁可能保护不到正在被修改的 tree。它与 P12、S10 联动。
- **H4：ripgrep 文件名。** 只检查 `bin/rg` 不能证明 Windows 的 `rg.exe` 可用。它与 S11 的 stage 依赖和 P12 的双平台 smoke 联动。

## 需要项目经理拍板的具体问题

1. **P09**：是否采用 Windows 的依赖哈希和原子安装结构，并把所有复制、哈希和泄漏检查统一改用同时排除 `.map` 与 `.DS_Store` 的 `packagingNoise`？推荐：是。
2. **P10**：是否把 runtime bundle 路径解析改成同时接收目标平台和架构，并从 `shellCacheDir` 的共享布局推导默认路径？推荐：是，禁止写死 `macos-`。
3. **P11**：是否保留 Windows 的 Visual Studio 与 node-gyp 前置检查，同时保留 macOS 的 ripgrep/Electron 固定缓存预置，并按平台隔离两者？推荐：是。
4. **P12**：是否采用一个共享的 `packageDesktopUnlocked` 加两个带同一 build lock 的平台入口，并删除所有重复 `packageMacOS` export？推荐：是。
5. **P13**：是否采用 Windows 的 resourcesRoot、Electron executable 和 Authenticode 内容，仅接受 Desktop 的格式整理？推荐：是。
6. **P14**：是否采用候选目录加原子替换来保护旧 prepared tree，并保留 Windows 删除 retry 作为候选目录清理措施？推荐：是。
7. **S09**：Code OSS 依赖安装是否采用 Desktop 的分阶段 `--ignore-scripts` 流程，补上 Windows `path.delimiter`、Visual Studio 环境变量传递和 Windows npm CLI？推荐：是。
8. **S10**：是否把构建后扩展安装和 runtime 校验放进 Desktop 的原子回滚事务，同时保留 Windows 为避免 EMFILE 而延后安装扩展的时机？推荐：是。
9. **S11**：是否采用 Desktop 的临时 stage 原子替换，合入 Windows 的 npm CLI、native pruning、lock hash 和平台验证，并以 Windows/macOS Electron native load smoke 决定预编译还是源码构建？推荐：是。
