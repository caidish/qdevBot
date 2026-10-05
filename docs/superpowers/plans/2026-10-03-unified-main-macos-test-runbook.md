# 统一 main 的 macOS 测试手册（Desktop 功能 + instrMCP 2.5.0 RC2）

本次 Mac 测试用本手册，取代 `2026-09-30-unified-main-macos-baseline-runbook.md`（边界、前置条件、回传方式沿用自它）。

- **执行人：** 项目经理或 Shenhao Miao，在 Apple Silicon Mac 上执行。
- **目的一：** 集成分支 `integration/unified-main` 收进来的 Desktop 功能，在 macOS 上还能用。
- **目的二：** instrMCP 2.5.0 RC2（`84c7ece`）在 macOS 上的表现。instrMCP 是否打 v2.5.0 tag，看这个结果。
- **范围：** 只找挡住测试或合并的问题，不做打磨。
- **核对情况：** 命令、脚本名和路径都对照仓库 `b66aea3` 核对过。附录 A、B 两个脚本在 Windows 上实跑过。标“（推断）”的地方没在 Mac 上跑过。

## 0. 做什么、不做什么

- **不调用付费模型。** 没有一步需要模型 key。Desktop 里**不要点** “Send the guided prompt”。
- **不连接真实仪器。** 只用模拟 Station。
- **会弹出窗口。** 本机会打一个 ad-hoc 签名的 .app，过程中会弹出 Electron 和 Chrome 窗口。
- **出错了怎么办。** 某步失败时，记下报错原文，继续做下一步，不要自己修。
- **时长（推断）：** 第 1 节 30–60 分钟；第 2 节 2–3 小时（可挂着跑）；第 3 节约 1.5 小时（需要人在场）；第 4 节约 2 小时（打包可挂着，人工约 20 分钟）。

## 1. 准备

**前置条件**
- [ ] `uname -m` 输出 `arm64`（锁文件只覆盖 darwin/arm64、CPython 3.12.12）；`xcode-select -p` 有输出（已装 Xcode 命令行工具）。
- [ ] Node 22.19.0（`nvm install 22.19.0`，`.nvmrc` 就是这个版本；打包脚本内部会自己用 `npx node@20.18.0`）、uv（`brew install uv`）、Google Chrome 都已装好。
- [ ] 能读私有仓库 caidish/qdevBot；磁盘剩余 ≥ 30 GB（推断：Code OSS 要编译两遍）。
- [ ] 没有在运行的 QDevBot Desktop、Jupyter 或 instrMCP：`lsof -nP -iTCP:8123 -sTCP:LISTEN` 无输出。

**1.1 环境。** 以后每开一个新终端，先执行 `source ~/qdevbot-mac-test/env.sh`。这个目录不要放在 iCloud 同步的文件夹里。
```bash
mkdir -p ~/qdevbot-mac-test/out
cat > ~/qdevbot-mac-test/env.sh <<'EOF'
export BASE="$HOME/qdevbot-mac-test"; export REPO="$BASE/qdevBot" OUT="$BASE/out" PY="$BASE/venv/bin/python"
export QDEVBOT_TEST_PYTHON="$PY" QDEVBOT_DESKTOP_PYTHON="$PY" QDEVBOT_INSTRMCP_SOURCE="$BASE/instrMCP" QDEVBOT_QMEASURE_SOURCE="$BASE/MeasureIt"
export PLAYWRIGHT_BROWSERS_PATH="$HOME/Library/Caches/ms-playwright" # 必须在 Gate 隔离 HOME 前固定，安装和测试共用
conda deactivate 2>/dev/null; unset VIRTUAL_ENV CONDA_PREFIX PYTHONPATH PYTHONHOME NODE_OPTIONS NODE_PATH QDEVBOT_PAID_E2E
for v in $(env | cut -d= -f1 | grep -Ei 'API[_-]?KEY|BASE[_-]?URL|TOKEN|SECRET|AUTHORIZATION|CREDENTIAL'); do unset "$v"; done
nvm use 22.19.0 >/dev/null 2>&1; echo "node $(node --version)"
EOF
source ~/qdevbot-mac-test/env.sh
```
最后一行应显示 `node v22.19.0`。

**1.2 取代码。** 已经有 qdevBot clone 的，可以跳过第一行，把 `REPO` 指向那个 clone。
```bash
git clone https://github.com/caidish/qdevBot.git "$REPO"
git -C "$REPO" fetch origin && git -C "$REPO" checkout -B integration/unified-main origin/integration/unified-main
git -C "$REPO" log -1 --format='%H %s'   # 必须等于交接消息里的 SHA，不一致就停下来问
git -C "$REPO" status --porcelain        # 必须为空
git clone https://github.com/caidish/instrMCP.git "$BASE/instrMCP" && git -C "$BASE/instrMCP" checkout --detach 84c7ece8c21cf7a7a31769a4f43f725393976940
git clone https://github.com/nanophys/MeasureIt.git "$BASE/MeasureIt" && git -C "$BASE/MeasureIt" checkout --detach 4a7209369cab84a0b5b5b0b7722b03673e954810
```

**1.3 测试用 Python。** 包和 Windows 的 `desktop/windows/Invoke-LocalL3.ps1` 装的一样。这个 venv **不要** activate。
```bash
uv python install 3.12.12 && uv venv --seed --python 3.12.12 "$BASE/venv"
"$PY" -m pip install -c "$REPO/desktop/runtime/managed-runtime.constraints.txt" \
  "instrmcp @ git+https://github.com/caidish/instrMCP.git@84c7ece8c21cf7a7a31769a4f43f725393976940" \
  jupyterlab==4.6.2 qcodes==0.56.0 qmeasure==1.2.7 ruamel-yaml==0.19.1 2>&1 | tee "$OUT/pip-install.log"
"$PY" -m pip check | tee "$OUT/pip-check.txt"
"$PY" -m jupyter labextension list 2>&1 | tee "$OUT/labextension.txt"
"$PY" -I -W ignore -c "import instrmcp, qcodes; from instrmcp.servers.jupyter_qcodes.mcp_server import JupyterMCPServer; print(instrmcp.__version__, qcodes.__version__)"
```
应看到：`No broken requirements found.`；`mcp-active-cell-bridge v2.5.0 enabled OK`；最后一行 `2.5.0 0.56.0`。

**1.4 Node 依赖**
```bash
cd "$REPO" && npm ci 2>&1 | tee "$OUT/npm-ci.log"
npx playwright install chromium 2>&1 | tee "$OUT/playwright.log"
test -e .env && echo "STOP: 仓库里有 .env，先挪走" || echo "no .env OK"
```

## 2. Gate L0–L3

Mac 上不用 Windows 的 `Invoke-LocalL3.ps1`。下面是它的 Mac 等价步骤，顺序相同，都在 `$REPO` 里执行。前四步哪一步失败了，照样往下跑。
```bash
cd "$REPO"
npm run desktop:prepare 2>&1 | tee "$OUT/prepare.log"
caffeinate -i npm run desktop:codeoss:test-host 2>&1 | tee "$OUT/codeoss-test-host.log"   # 最慢的一步
npm run desktop:install-extension 2>&1 | tee "$OUT/install-extension.log"
npm run desktop:attest-compiled 2>&1 | tee "$OUT/attest-compiled.log"
node tests/desktop/release/run-release-gate.mjs --level L3 --preflight 2>&1 | tee "$OUT/gate-preflight.log"
caffeinate -i npm run test:desktop:l3 2>&1 | tee "$OUT/gate-l3.log"
```
**gate 的规则：** 从 L0 依次跑到 L3，Mac 上共 10 个 suite（两个只给 Windows 的自动列为不适用）；遇到第一个失败的 suite 就停，没有“失败后继续”的开关；skipped 也算失败。

结果在 `$REPO/artifacts/desktop-release/<运行编号>/`：`result.json` 是总结果，每个 suite 另有 `<suite>.json` 和 `<suite>.log`。用下面的命令看结果：
```bash
RUN=$(ls -t artifacts/desktop-release | head -1)
node -e 'const r=require(process.argv[1]); console.log("passed:", r.passed); for (const s of r.results) console.log(s.level, s.id, s.passed ? "PASS" : "FAIL", s.tests, (s.errors||[]).join(" | ").slice(0,300))' "$REPO/artifacts/desktop-release/$RUN/result.json"
```
**通过的样子：** `passed: true`，下面 10 行全是 PASS。

**如果不是全部 PASS：** 再按附录 B 跑 `per-suite.mjs`。它把每个 suite 单独跑一遍，中途失败也不停，汇总写到 `$OUT/per-suite/summary.txt`。它只用来看到全部失败，通过与否仍以 gate 为准。

**再跑两组 gate 之外的测试。** 它们测的是这次合并新加的命令行审批页检查（括号里是 Windows 上的结果）：
```bash
npx vitest run tests/test-mcp.ts tests/test-mcp-session-recovery.ts tests/test-mcp-consent-page-gate.ts 2>&1 | tee "$OUT/mcp-unit.log"   # 124 个全过
QDEVBOT_REAL_RUNTIME_TEST=1 npx vitest run tests/test-mcp-consent-page-gate-runtime.ts 2>&1 | tee "$OUT/mcp-gate-runtime.log"           # 5 个全过
```

## 3. instrMCP 2.5.0 RC2：场景 1–9 和重启

**为什么改成手动做。** Windows 上这些场景是脚本自动跑的（`scratch-im25/scen`、`scratch-rc2/scen`），脚本写死了 Windows 路径，还用了 netstat 和无头浏览器，**没有移植到 Mac**。这里改用普通 JupyterLab + Chrome + 附录 A 的小客户端，手动做同样的场景。这个客户端就是 qdevBot 自己的 MCP 客户端代码（Desktop 和命令行用的同一套），会把每个 HTTP 请求打印成一行 `[http] … -> 状态码`。

**Desktop 的 F1、F3 不在这里手动测**，因为都要模型来发起调用。它们由第 2 节 real-runtime 里 `test-local-runtime-driver.ts` 的测试覆盖：F1（审批最多等 300 秒）是 “declines and audits a consent request the researcher never answers…”；F3（页面断开时立即拒绝并暂停写入）是 “refuses consent-gated calls at once while the consent page is detached…”。

**3.1 JupyterLab（终端 A）。**
先注册本节场景 8 使用的专用分析内核；普通 Python 3 内核会自动加载 instrMCP，不能用来验证分析隔离。
```bash
source ~/qdevbot-mac-test/env.sh
"$PY" -m ipykernel install --prefix "$BASE/venv" --name qdevbot-analysis --display-name "QDevBot Analysis (RC2 test)"
```
```bash
source ~/qdevbot-mac-test/env.sh; mkdir -p "$BASE/rc2"; "$PY" -m jupyter lab --no-browser --notebook-dir "$BASE/rc2"
```
把终端打印的 `http://localhost:8888/lab?token=…` 复制到 **Chrome** 打开。

**A3 规则：** 浏览器里的 instrMCP 扩展和内核里的 instrmcp 包必须来自同一次安装。所以只从这个 venv 启动 JupyterLab；以后如果重装过 instrmcp，先在终端 A 按两次 Ctrl+C 停掉 JupyterLab、再重新启动，然后在 Chrome 里按 Cmd+Shift+R 强制刷新。

**3.2 控制 notebook。**
1. 先在终端 C 执行 `"$PY" -m http.server 8123 --bind 127.0.0.1`，占住 8123 端口。场景 1 要用，先别关。
2. 新建一个 Notebook（Python 3 内核），改名为 `control.ipynb`，在第一个单元格运行下面的代码。这和 qdevBot Desktop 起服务的方式相同：unsafe 模式、127.0.0.1、端口 0。
3. 记下输出里的 kernel pid，以及 `Running on http://127.0.0.1:<端口>` 里的端口。
```python
import os; print("kernel pid", os.getpid())
%load_ext instrmcp.extensions
%mcp_option add measureit database
%mcp_unsafe
from instrmcp.servers.jupyter_qcodes import jupyter_mcp_extension as ext
ext._do_start_server(host="127.0.0.1", port=0)
```

**3.3 客户端（终端 B，整节都开着）。** 先按附录 A 写好 `$BASE/rc2-client.mjs`。客户端要用到 `dist/`，第 2 节已经生成好了；如果跳过了第 2 节，先在 `$REPO` 里执行 `npm run build`。
```bash
source ~/qdevbot-mac-test/env.sh; cd "$REPO"
QDEVBOT_HOME="$BASE/client-home" node "$BASE/rc2-client.mjs" "http://127.0.0.1:<端口>/mcp" "$BASE/rc2/control.ipynb"
```
出现 `connected to …` 之后，每次输入一个命令，回车。命令有：`status`（服务器模式）、`page`（页面在不在：`connected`、`connectionCount`、`connectedAt`、`revision`）、`exec`（内核里的计数器 `rc2_counter` 加 1）、`cell`（读当前单元格）、`add` / `md`（加代码 / Markdown 单元格）、`run`（执行当前单元格）、`s7`、`edit`、`same`（场景 7、5 用）、`quit`（退出）。

**要知道的几件事：**
- `exec`、`run`，以及 `s7` 里的修改和执行，会在 notebook 页面弹出 instrMCP 审批框，点 **Allow**。
- 每个要审批的调用之前，客户端会先问一下服务器状态和页面状态，所以多出两行 `[http]`，这是正常的。
- 页面断开后的最初约 20 秒，服务器还没判定断开，这时不要发 `exec`，否则它会一直等一个没人看得见的审批框。万一卡住了，按 Ctrl+C 退出客户端，再重新启动它。

**3.4 场景。** 每个都要记下“应看到”的结果，有数字的把数字记下来。

| 场景 | 操作 | 应看到 / 记下 |
|---|---|---|
| 1 端口被占 | ① 终端 C 执行 `lsof -nP -iTCP:<端口> -sTCP:LISTEN`。② 新单元格运行 `ext._do_start_server(host="127.0.0.1", port=<端口+1>)`。③ 再运行 `ext._do_start_server(host="127.0.0.1", port=0)`。④ 客户端 `status`。⑤ 做完关掉终端 C 的 http.server。 | 端口不是 8123。① 只有一行，PID 就是 kernel pid。② 报 `RuntimeError: MCP server is already running on a different endpoint`。③ 只提示“已在运行”，不报错。④ 正常返回。 |
| 2 冷启动 | 客户端 `exec`，点 Allow；然后 `page` | `"status":"completed"`、`rc2 counter 1`，记下毫秒数（含点 Allow 的时间）。`page` 显示 `'connected': True`、`'connectionCount': 1`、`'revision': '84c7ece…'` |
| 3 + 4c 页面晚到 / 关标签页 | ① 用 Cmd+W 关掉 Chrome 标签页（内核还在跑），`page`。② 重新打开 JupyterLab 网址（会自动重开 control.ipynb），不要点任何单元格，`page`，再 `cell` | ① 约 1 秒内变成 `False`、count 0，记下用了几秒（Windows 0.5–0.8 秒）。② `True`、count 1、`connectedAt` 变了；`cell` 返回的 `notebook_path` 是 `control.ipynb` |
| 4a 关文档标签 | ① 点 JupyterLab 里 `control.ipynb` 标签上的 ×（不关内核），`page`。② 从左侧文件列表重新打开，`page`。③ notebook 里运行 `os.getpid(), rc2_counter` | ① `False`、count 0。② `True`、新的 `connectedAt`。③ pid 没变，计数器还在 |
| 4b 刷新页面 | Cmd+R；2 秒后 `page`，再过 6 秒 `page` | `connectedAt` 变了、count 1；6 秒后仍是 count 1（Windows 1.4–1.7 秒） |
| 4d 强杀页面 | ① Chrome 菜单「窗口 ▸ 任务管理器」，选中这个标签页，点“结束进程”（推断）。② 开始计时，每 5 秒 `page`，直到出现 `False`。③ 立刻 `exec`。④ 在崩溃页上点“重新加载”，`page`，再 `exec` 并点 Allow | ② `False` 出现时间，Windows 是 16–22 秒。③ 1 秒内返回 `JupyterLab consent page is not attached; open the notebook … This call was not sent.`。④ 约 3 秒内回到 `True`（Windows 2.6–3.0 秒），计数器只比被拒之前多 1。记下这三个时间 |
| 5 + 9b 外部修改 | 先在菜单 File 里取消勾选 “Autosave Documents”（推断菜单名）。然后依次：`edit` → `add` → `run`（点 Allow）→ `same`。最后 File ▸ Reload Notebook from Disk（推断），自动保存继续关着 | `add` 返回 `success: false`，原因里有 `Notebook source or metadata changed on disk; refusing to overwrite it with the active frontend`，页面上没有新单元格。`run` 返回 `persistence_error`、`saved: false`。`same` 输出 `true` |
| 6 只追加输出 | `add`、`run`（点 Allow），重复 3 次；最后再 `run` 一次。之后在终端 C 执行下面“场景 6 的命令” | 每次都是 `success: true`、`saved: true`、`notebook_path` 是 `control.ipynb`；除了审批框没有别的对话框。grep 结果里，这次加的 3 个编号各出现 2 次 |
| 7 转义字符 | `s7`（要点两次 Allow） | 两行 `S7 disk after … matches: true`；执行输出是 `'x\ty\nz\tc' 7` |
| 8 分析内核 | 新建一个 notebook，选择 **QDevBot Analysis (RC2 test)**（kernelspec 名 `qdevbot-analysis`），存为 `analysis.ipynb`，运行下面的代码；然后客户端 `page` | 输出 `False False`，列表里没有以 `mcp:` 开头的名字；`page` 仍是 `True`，`connectedAt` 没变 |
| 9a 页面变慢 | 在 control.ipynb 的标签页按 Cmd+Option+I 打开开发者工具，Performance 面板 ▸ 齿轮 ▸ CPU 选 6x slowdown（推断）；然后 `md` 三次；做完关掉降速 | 每次 `success: true`，2 秒内完成（Windows 0.6–1.0 秒），页面上出现 Markdown 单元格；不能出现等 10 秒后报超时 |

为什么场景 5 要关自动保存：JupyterLab 自己的自动保存会弹出 “File Changed” 对话框，挡住审批框，调用会一直等下去。Windows 上 qdevBot 每秒自动保存一次，就碰到了这个。在 Desktop 里，F1 会让这种等待最多持续 300 秒；这个普通客户端没有上限。

场景 6 的命令：
```bash
grep -o 'rc2 add [0-9]*' "$BASE/rc2/control.ipynb" | sort | uniq -c
```

场景 8 的代码：
```python
import sys; print("instrmcp" in sys.modules, "qdevbot_instrmcp_frontend" in globals())
print([c.target_name for c in get_ipython().kernel.comm_manager.comms.values()])
```

**3.5 重启和会话过期。** 有三种重启方式，每种做完后，在客户端 `exec` 一次并点 Allow：
- R1：在单独的单元格里运行 `%mcp_restart`
- R2：在一个单元格运行 `%mcp_close`，在下一个单元格运行 `%mcp_start`
- R3：点 notebook 上 instrMCP 工具栏里的 Restart 按钮

每次都应看到：`[http]` 行里恰好一个 `-> 404`，接着 `initialize`、`notifications/initialized`、`tools/list`、`resources/list` 各一次，之后全是 200；计数器只加 1，内核没有重启；`ext._server.port` 没变，`lsof -nP -iTCP:<端口> -sTCP:LISTEN` 里只有内核的 pid。

说明：404 落在 `notebook_server_status` 上，因为客户端会先问状态（Windows 上落在执行请求上），两种都算通过。重启时打印 `RuntimeWarning: coroutine 'QCodesReadOnlyTools.cleanup' was never awaited` 是已知现象，照原文记下。不要在同一个单元格里连做几次重启，已知这会让下一次调用报一次 `ECONNRESET`。

收尾：客户端输入 `quit`；在终端 A 按两次 Ctrl+C 停掉 JupyterLab。

## 4. Desktop App

**4.1 打包（ad-hoc 签名）。** 要先跑过第 2 节的 `npm run desktop:prepare`。托管 runtime 是从 `$BASE/instrMCP` 里的 `84c7ece` 构建的。如果提示输出目录已存在，把 `$REPO/.cache/qdevbot-managed-runtime/macos-arm64` 挪走后再跑。
```bash
cd "$REPO" && npm run desktop:runtime:build 2>&1 | tee "$OUT/runtime-build.log"
caffeinate -i npm run desktop:package:macos 2>&1 | tee "$OUT/package-macos.log"
APP="$REPO/.cache/qdevbot-desktop-shell/VSCode-darwin-arm64/QDevBot Desktop.app"; codesign --verify --deep --strict "$APP" && echo signed-ok
```

**4.2 用独立的家目录启动。** 这样不会动到你真实的 `~/.qdevbot`，做法和发布测试一样（推断：没在 Mac 上跑过）。
```bash
H="$BASE/apphome"; mkdir -p "$H/u" "$H/tmp"
env -i HOME="$H" QDEVBOT_HOME="$H/.qdevbot" TMPDIR="$H/tmp" USER="$USER" SHELL=/bin/zsh LANG=en_US.UTF-8 \
  PATH=/usr/bin:/bin:/usr/sbin:/sbin "$APP/Contents/MacOS/QDevBot Desktop" --user-data-dir="$H/u" --disable-updates
```

**4.3 检查。** 截图方法：Cmd+Shift+4，再按空格，然后点要截的窗口；截好的图都放到 `$OUT/shots/`。

| 编号 | 操作 | 应看到 |
|---|---|---|
| D1 启动 | 看窗口顶部，截图 `d1.png` | 左上角的红绿灯在原来的位置。安全栏的文字和按钮都在红绿灯右边，没有东西压在红绿灯下面 |
| D2 补丁 0022 在 Mac 上不能生效（它只给 Windows 用） | 拖动顶部原生标题区；在安全栏的按钮上按住拖动；把窗口拉得很窄，截图 `d2.png` | 拖标题区能像以前一样移动窗口；在按钮上拖不会移动窗口；窗口变窄后按钮文字变短，但不压红绿灯、按钮之间不重叠、栏高不变 |
| D3 补丁 0024，空闲状态 | 鼠标悬停在 Stop Experiment 和 Emergency Stop 上，截图 `d3.png` | 两个按钮都是灰色（不是红色），名字不变；光标变成禁止符号；提示文字是 “No Experiment holds control” |
| D4 补丁 0025，还没有 Project | 点 Advanced Terminal，截图 `d4.png` | 先显示 “Opening Advanced Terminal…”，然后变成黄色的 “Open a Project first”，约 8 秒后变回 `idle`；不会进入终端 |
| D5 Tutorial | 在欢迎页的 Run Tutorial 下点 Run Tutorial 按钮 | 3 分钟内出现 Tutorial 指引（“sample Project is ready”）。**不要点** Send the guided prompt |
| D6 有 Project 时的 Advanced Terminal | 点 Advanced Terminal（或按 Cmd+反引号键），输入 `pwd`；然后点 Back to QDevBot | 进入终端，`pwd` 有输出；没有残留 “Opening…”；终端标题是文件夹名，不是完整路径。回去后，栏里没有残留 “Advanced Terminal — …” |
| D7 开始控制 | 点 Start control Session，截图 `d7.png` | 约 3 分钟内出现 “Control is ready on the simulated Station”；两个按钮恢复原来的颜色，光标是普通箭头，没有提示文字；栏的大小不变 |
| D8 确认框 | 点 Stop Experiment，再点 Emergency Stop | 前者弹出 Cancel / Stop and run safety finalization，后者弹出 Cancel / Emergency Stop now；两次都点 Cancel |
| D9 补丁 0023，终端模式下的确认框 | 在控制中按 Cmd+反引号键 进入终端，用鼠标点 Stop Experiment 和 Emergency Stop，截图 `d9.png`；然后回到 QDevBot | 确认框里的按钮能用鼠标点到，点 Cancel 能关掉；没有对话框时，终端里照样能用鼠标点选 |
| D10 真正停止 | 点 Stop Experiment ▸ Stop and run safety finalization | 控制结束；两个按钮变回灰色，提示 No Experiment holds control |
| D11 退出 | 按 Cmd+Q；5 秒后在终端执行 `pgrep -fl "QDevBot Desktop"; pgrep -fl jupyter; pgrep -fl ipykernel` | 没有任何输出（Windows 上 0.8 秒内退出，2 秒后没有残留进程） |

## 5. 回传

**5.1 结果表。** “结果”一栏只填 通过 / 失败 / 未做。失败的，在“备注”里写报错原文或数字。

| 节 | 步骤 | 结果 | 备注 |
|---|---|---|---|
| 1 | pip check、labextension、版本输出 | | |
| 2 | prepare、test-host、install-extension、attest | | |
| 2 | gate L3（10 个 suite 各自的结果写在备注里） | | |
| 2 | mcp-unit、mcp-gate-runtime | | |
| 3 | 场景 1、2、3+4c、4a、4b | | 毫秒、秒 |
| 3 | 场景 4d | | 判定断开秒数 / 拒绝毫秒数 / 重连秒数 |
| 3 | 场景 5+9b、6、7、8、9a | | |
| 3 | 重启 R1、R2、R3 | | |
| 4 | 打包、签名、D1–D11（每项一行） | | |

**5.2 打包结果文件。**
```bash
cd "$REPO"; mkdir -p "$OUT/shots"; cp -R artifacts/desktop-release "$OUT/gate-artifacts" 2>/dev/null
{ sw_vers; uname -m; node --version; "$PY" --version; uv --version; git -C "$REPO" rev-parse HEAD; git -C "$BASE/instrMCP" rev-parse HEAD; } > "$OUT/env.txt" 2>&1
"$PY" -m pip freeze > "$OUT/pip-freeze.txt"; git -C "$REPO" status --porcelain > "$OUT/git-status-after.txt"
cd "$BASE" && zip -qr qdevbot-mac-unified-main.zip out
```

**5.3 结果发到哪里：**
- **instrMCP 的结果（第 3 节）** 以评论发到 https://github.com/caidish/instrMCP/issues/48，格式照那里已有的 Windows 评论：环境（macOS 版本、芯片、Python 3.12.12、jupyterlab 4.6.2、`labextension` 那一行、instrmcp 来源 `git+https://github.com/caidish/instrMCP.git@84c7ece…`）、场景 1–9 的结果表、重启一节。不要贴 zip，也不要贴本机路径。打不打 v2.5.0 tag 由 instrMCP 维护者决定。
- **qdevBot 的结果**：把结果表和 `qdevbot-mac-unified-main.zip` 交回给发交接消息的人，不要发到 GitHub。不要导出完整的 `env`。

**5.4 挡住合并，还是只记 issue。** 按你定的规则，这一阶段只修挡住测试或合并的问题，其余都记 issue。
- **挡住合并（马上报）：** gate L0–L3 有 suite 失败、重跑仍失败、而且不是网络或磁盘这类环境原因；打包或签名失败；App 起不来，或 Tutorial 起不了控制；Stop / Emergency Stop 点不动或点了没效果；退出后有残留进程；补丁 0022 在 Mac 上生效了；有调用没经过 Allow 就执行了，或文件被意外改写；RC2 场景 1–9 或重启的结果和 Windows 相反。
- **只记 issue：** 措辞、颜色、对齐；时间和 Windows 有出入但行为对（比如判定断开用了 25 秒）；失败一次、重跑就通过；本手册本身写错了。

## 附录 A：写出 `$BASE/rc2-client.mjs`
```bash
cat > "$BASE/rc2-client.mjs" <<'EOF'
// qdevBot 自己的 MCP 客户端（dist/mcp/instrmcp-adapter.js），一行一个命令。在仓库根目录运行。
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
const [url, notebook] = process.argv.slice(2);
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  let rpc = init?.method ?? "GET";
  try { const body = JSON.parse(String(init?.body ?? "")); rpc = body.method === "tools/call" ? `tools/call ${body.params?.name}` : body.method; } catch {}
  const response = await realFetch(input, init);
  console.log(`  [http] ${rpc} -> ${response.status}`);
  return response;
};
const { InstrMCPAdapter, unwrapMCPResult } = await import(pathToFileURL(join(process.cwd(), "dist/mcp/instrmcp-adapter.js")).href);
const mcp = new InstrMCPAdapter({ url }, { ignoreConfiguredDisabledTools: true });
await mcp.connect({ discoverInstruments: false });
const call = async (tool, args = {}) => {
  const started = Date.now();
  const result = unwrapMCPResult(await mcp.callUnfiltered(tool, args));
  console.log(`${tool} (${Date.now() - started} ms): ${JSON.stringify(result).slice(0, 700)}`);
};
const sha = () => createHash("sha256").update(readFileSync(notebook)).digest("hex").slice(0, 16);
const diskCell = (p) => JSON.parse(readFileSync(notebook, "utf8")).cells.map((c) => [].concat(c.source).join("")).find((s) => s.startsWith(p));
const S7 = 's7 = "a\\nb\\tc"\nprint(repr(s7), len(s7))';
let n = 0, editedSha = null;
const commands = {
  status: () => call("notebook_server_status"),
  page: () => call("notebook_read_variable", { name: "qdevbot_instrmcp_frontend", detailed: true }),
  exec: () => call("notebook_execute_code", { code: "rc2_counter = globals().get('rc2_counter', 0) + 1\nprint('rc2 counter', rc2_counter)", timeout: 30 }),
  cell: () => call("notebook_read_active_cell", { fresh_ms: 1000 }),
  add: () => call("notebook_add_cell", { cell_type: "code", position: "below", content: `print("rc2 add ${++n}")` }),
  md: () => call("notebook_add_cell", { cell_type: "markdown", position: "below", content: `## rc2 markdown ${++n}` }),
  run: () => call("notebook_execute_active_cell", { timeout: 30 }),
  s7: async () => {
    await call("notebook_add_cell", { cell_type: "code", position: "below", content: S7 });
    console.log("S7 disk after add matches:", diskCell("s7 = ") === S7);
    await call("notebook_apply_patch", { old_text: '"a\\nb', new_text: '"x\\ty\\nz' });
    await call("notebook_execute_active_cell", { timeout: 30 });
    console.log("S7 disk after patch matches:", diskCell("s7 = ") === S7.replace('"a\\nb', '"x\\ty\\nz'));
  },
  edit: () => {
    const nb = JSON.parse(readFileSync(notebook, "utf8"));
    nb.cells.push({ cell_type: "code", execution_count: null, id: `rc2ext${Date.now()}`, metadata: {}, outputs: [], source: ["print('external edit')"] });
    writeFileSync(notebook, `${JSON.stringify(nb, null, 1)}\n`);
    console.log("edited on disk, sha", (editedSha = sha()));
  },
  same: () => console.log("file unchanged since edit:", sha() === editedSha, sha()),
};
console.log(`connected to ${url}; commands: ${Object.keys(commands).join(" ")} quit`);
for await (const line of createInterface({ input: process.stdin })) {
  const name = line.trim();
  if (name === "quit") break;
  if (!commands[name]) { if (name) console.log(`unknown command: ${name}`); continue; }
  try { await commands[name](); } catch (error) { console.log(`ERROR ${error instanceof Error ? error.message : String(error)}`); }
}
await mcp.disconnect().catch(() => {});
EOF
```

## 附录 B：写出并运行 `$BASE/per-suite.mjs`（只有 gate 没有全部通过时才用）
```bash
cat > "$BASE/per-suite.mjs" <<'EOF'
// 逐个 suite 跑 L0–L3，失败也继续（gate 遇到第一个失败就停）。只用于诊断，通过与否以 gate 为准。在仓库根目录运行。
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
const lib = (path) => import(pathToFileURL(resolve(path)).href);
const { CREDENTIAL_NAME } = await lib("tests/desktop/release/registry-lib.mjs");
const { isolateSourceSuiteEnvironment } = await lib("tests/desktop/release/suite-environment.mjs");
const [outArg, ...only] = process.argv.slice(2);
const out = resolve(outArg ?? "per-suite-out"); mkdirSync(out, { recursive: true });
const state = mkdtempSync(join(out, "state-"));
const registry = JSON.parse(readFileSync("tests/desktop/release-test-registry.json", "utf8"));
const injection = /^(?:NODE_OPTIONS|NODE_PATH|PYTHONPATH|PYTHONHOME|CONDA_PREFIX|VIRTUAL_ENV|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_INSERT_LIBRARIES|DYLD_LIBRARY_PATH|ELECTRON_RUN_AS_NODE)$/;
const npx = process.platform === "win32" ? "npx.cmd" : "npx";
const summary = [];
for (const suite of registry.suites) {
  if (!["L0", "L1", "L2", "L3"].includes(suite.level) || suite.paid || suite.packageRequired) continue;
  if ((suite.platforms && !suite.platforms.includes(process.platform)) || (only.length && !only.includes(suite.id))) continue;
  const report = resolve(out, `${suite.id}-runner.json`);
  const env = { ...process.env, ...(suite.environment ?? {}) };
  for (const name of Object.keys(env)) if (CREDENTIAL_NAME.test(name) || injection.test(name)) delete env[name];
  Object.assign(env, { QDEVBOT_RELEASE_SUITE: suite.id, QDEVBOT_NATIVE_TRACE_POLICY: suite.trace, QDEVBOT_RELEASE_ARTIFACT_DIRECTORY: out, QDEVBOT_NATIVE_REPORT_PATH: report });
  const commands = suite.runner === "commands" ? suite.commands
    : suite.runner === "node-test" ? [[process.execPath, "--test", "--test-reporter=tap", ...suite.files]]
    : suite.runner === "vitest" ? [[npx, "vitest", "run", ...suite.files, "--reporter=default", "--reporter=json", `--outputFile.json=${report}`]]
    : [[npx, "playwright", "test", ...suite.files, `--config=${suite.playwrightConfig ?? "tests/desktop-release/playwright.config.ts"}`]];
  let log = "", worst = 0;
  for (const [command, ...args] of commands) {
    const started = Date.now();
    const result = spawnSync(command, args, { env: isolateSourceSuiteEnvironment({ environment: env, suite, stateRoot: state }), encoding: "utf8", maxBuffer: 256 * 1024 * 1024, shell: process.platform === "win32" });
    log += `$ ${[command, ...args].join(" ")}\n${result.stdout ?? ""}${result.stderr ?? ""}\nexit=${result.status} signal=${result.signal} seconds=${Math.round((Date.now() - started) / 1000)}\n`;
    if (result.status !== 0) worst = result.status ?? 1;
  }
  writeFileSync(resolve(out, `${suite.id}.log`), log);
  summary.push(`${suite.level} ${suite.id} exit=${worst}`); console.log(summary.at(-1));
}
writeFileSync(resolve(out, "summary.txt"), `${summary.join("\n")}\n`);
EOF
cd "$REPO" && caffeinate -i node "$BASE/per-suite.mjs" "$OUT/per-suite" 2>&1 | tee "$OUT/per-suite.log"
```
