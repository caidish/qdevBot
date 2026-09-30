# instrMCP 依赖现状审计（2026-09-30）

用途：统一 main 之前，确定 qdevBot 用哪个 instrMCP 版本。本文件只描述事实，并给出一条推荐；拍板由项目经理做。
取证：本机克隆 `caidish/instrMCP`，并 fetch 了两个 fork（`AndrewWayne/instrMCP`、`feiniao0071/instrMCP`）以及 upstream 全部 PR 的 head；qdevBot 三条线的源码快照。

## 1. qdevBot 怎么用 instrMCP

qdevBot 仓库里**不包含** instrMCP 源码。instrMCP 是一个独立的 Python 包（`caidish/instrMCP`，公开仓库，PyPI 上叫 `instrmcp`），它在 Jupyter/QCoDeS kernel 里跑一个 MCP 服务，另带一个 JupyterLab 前端扩展（`mcp_active_cell_bridge`）。qdevBot 作为 MCP 客户端连接它。

各条线获取 instrMCP 的方式不同：

| 线 | 获取方式 | 连接方式 | 版本约束 |
|---|---|---|---|
| main 本地 CLI | 用户自己装（文档推荐 conda 环境 `instrMCPdev`） | `mcp.instrMCP` 配置 `command/args` 启动子进程（STDIO），或配 `url` 连接已有的 HTTP 服务 | 无，用户装什么版本就是什么 |
| main Docker benchmark | sidecar 镜像 `qdevbench-sidecar-base:latest`，由另一个仓库 qdevbench 构建 | agent 容器连接 `http://instrmcp:8456/mcp` | 由 qdevbench 仓库决定，qdevBot 这边看不到 |
| Desktop / Windows 托管 runtime | 构建脚本 `desktop/runtime/build-managed-runtime.mjs` 从**本机的一个 instrMCP git 克隆**（默认 `~/instrMCP`，可用 `QDEVBOT_INSTRMCP_SOURCE` 指定）导出 lock 里钉的那个提交，再装进打包的 Python 3.12 | qdevBot 启动项目级 JupyterLab，control kernel 里加载 instrMCP 扩展并在 loopback 上起 MCP HTTP 服务，qdevBot 用 `InstrMCPAdapter({url})` 连接 | 钉死到某个 git 提交（`desktop/runtime/managed-runtime*.lock.json`） |

所以回答"fork 了自己的版本，还是单纯 import"：

- qdevBot 本身只是 import（外部依赖）。
- 但 Desktop 这条线实际依赖的是 **Shenhao Miao 个人 fork `AndrewWayne/instrMCP` 上的一串提交**。这些是为 qdevBot 写的 Jupyter 桥修复，还没有进 instrMCP 主干。
- Windows 线依赖的是 **feiniao0071 个人 fork 上的 1 个提交**。
- 两个 pin 都不在 `caidish/instrMCP` 上，所以从官方仓库的干净克隆构建不出 Desktop 托管 runtime：构建机必须先 fetch 对应的个人 fork。这是 instrMCP 这一侧 ground truth 缺失的根源。

## 2. 两条线的 instrMCP 从哪里分开

```
caidish/instrMCP main:  v2.4.3(7f5d854, 07-04) ── … ── 3ac8fd2 版本号改为2.4.4(08-11) ── 841f2e0 限制 fastmcp<4/mcp<2 = v2.4.4 tag / PyPI 2.4.4(09-05) ── 75e5041(09-05)
                          │
AndrewWayne fork:         ├─ 6 个 Shenhao 提交(07-29..08-16) ── 74dc78f  <== 08-17 两条 qdevBot 线的共同 pin
                          │        └─ 合入 main 到 3ac8fd2 ── add-cell 修复 ── e849949(= upstream PR #39 头部，仍未合并)
                          │              ── 2f9b54e 自动选可用端口 ── cdccd7c 冷启动 kernel 等待(09-04)   <== Desktop 现在的 pin
feiniao0071 fork:         └─ a128d29 "Add active notebook save bridge"(09-15)                            <== Windows 现在的 pin
```

事情经过：

- **07-29 到 08-16**：Shenhao 在自己的 fork 上给 instrMCP 加了 6 个修复：
  - 隔离 qdevBot 的 analysis kernel；
  - 前端 comm 就绪证明（attestation）；
  - 晚连接的控制前端也能挂上；
  - 前端对 notebook 的修改能持久化；
  - 保留代码里的转义字符；
  - 执行输出持久化时不误报冲突。

  qdevBot 在 08-17 钉的是 `74dc78f`，就是这 6 个修复的末端。
- **08-19**：Windows 线的提交 `6334d3b`（由 AI 代理协作完成）判断 `74dc78f` "在 GitHub 上不存在"，把 pin 改回了纯 v2.4.3。原因是它只在 `caidish/instrMCP` 里找，没有去 fork 里找。**这个判断是错的**：`74dc78f` 一直在 `AndrewWayne/instrMCP` 上。结果 Windows 线在不知情的情况下丢掉了 Shenhao 的 6 个修复。
- **之后 Windows 线在 qdevBot 这一侧做了补偿**：
  - 在 kernel 启动脚本里包装 `_handle_toolbar_control`，自己发布前端证明变量 `qdevbot_instrmcp_frontend`；
  - MCP 端口固定，调用旧签名的 `_do_start_server()`；
  - 09-15 在自己的 fork 上给 v2.4.3 加了 `a128d29`，重新实现了一个同名的 `save_active_notebook(timeout_s)` 接口。
- **08-29 到 09-04**：Desktop 线把 fork 合上 instrMCP 主干到 2.4.4 版本号，又加了三个修复：add-cell 误报、自动选可用端口、给冷启动 kernel 足够的就绪时间。其中前面一部分就是 upstream 的 PR #39，这个 PR 目前仍是 open，GitHub 显示可以干净合并，有 6 条 review 评论。

这也解释了为什么 Windows 的 real-runtime 测试能全绿：它验证的是"Windows 的 qdevBot 补偿代码 + v2.4.3 的旧接口"能跑通，并不能证明 Windows 拥有 Desktop fork 的全部前端行为。

另外，Windows CI 自己的测试环境也没有用 lock：`desktop-windows.yml` 的 L3 和 survey 两个 job 都是从 PyPI 安装 `instrmcp==2.4.3`（第 68、252 行）。所以 Windows 线那份全绿证据是在 PyPI 的 2.4.3 上取得的，既不是 `a128d29`，也不是 `cdccd7c`。CI 测的 instrMCP 与产品实际打包的 instrMCP 不是同一份，这是第二处 ground truth 缺口，统一时一并修正（见施工计划步骤 0）。

两个 fork 的 `save_active_notebook()` 发的是同一条前端消息 `{"type": "save_notebook"}`，Python 签名也相同。因此 Windows 线里调用它的 qdevBot 代码换到 `cdccd7c` 后可以直接用。

## 3. 两个 pin 的差别，按用户能看到的行为

| 行为 | Desktop pin（cdccd7c） | Windows pin（a128d29） |
|---|---|---|
| 前端就绪证明 | instrMCP 原生提供 | qdevBot 在 kernel 启动脚本里自己模拟 |
| analysis kernel 与 control kernel 隔离（前端侧策略） | 有 | 没有证据表明有 |
| 控制前端晚于 kernel 连接时仍能挂上 | 有 | qdevBot 侧用更严的新鲜度轮询部分补偿 |
| notebook 修改与执行输出自动保存；保存时不弹冲突对话框 | 有 | 只有最小的"请前端保存一次"接口 |
| 代码里的 `\n`、`\t` 字面量原样写入 cell | 有 | 没有（可能被二次转义） |
| MCP 端口被占用时自动选空闲端口 | 有 | 固定端口，启动前检查是否空闲 |
| 冷启动 kernel 的就绪等待（至少 30 秒） | 有 | 固定 10 秒 |
| upstream 2.4.4 的 fastmcp<4 / mcp<2 版本上限（防止新装环境导入失败） | **没有** | 没有 |

qdevBot 的 Desktop 代码两种都能兼容：启动 MCP 服务时会检查 `_do_start_server` 的参数签名，旧签名就退回。所以换 pin 不至于立刻崩溃，但会影响上表中的行为。

## 4. 推荐与裁定

**项目经理裁定（09-30）**：
- 过渡期统一使用 Shenhao fork 上的 `cdccd7c`，`a128d29` 暂不处理。
- 项目经理拿到 `caidish/instrMCP` 管理权限后，亲自把两个 fork 的功能合进上游，再做最终合并与兼容。
- 待补、待修的内容记在 qdevBot issue #69。

下面三层是原推荐，作为 issue #69 的执行参考保留。

**统一 pin 以 Desktop 的 fork 线（cdccd7c）为功能基底**，合入 upstream main 的 3 个提交（fastmcp/mcp 版本上限和 2 个 CI 提交），不再单独保留 `a128d29`。`a128d29` 实现的 `save_active_notebook` 与 fork 里 `83af1a7` 的接口同名、目的相同，fork 版本功能更全；Windows 与 Desktop 两条线里调用它的 qdevBot 代码是同一份。

落地分三层：

1. **instrMCP 这一侧**：把上面的组合提交放到 `caidish/instrMCP` 里一个有名字的分支上，让官方仓库的干净克隆就能构建。接着推进 PR #39（含之后的端口与冷启动两个提交）合进主干，并发一个新版本。
   - 当前本机账号 BB-84C 对 `caidish/instrMCP` 只有读权限。这一步要么由 instrMCP 维护者（近期的合并都由 Jiaqi Cai 完成）来做，要么从 BB-84C 的 fork 提 PR。
   - `9f53d11`（analysis kernel 隔离）属于 qdevBot 专用策略，进主干时是否改成可选，由 instrMCP 维护者决定。这一点不阻塞本项目。
2. **qdevBot lock**：macOS 与 win32 两份 lock 都钉这个组合提交的 SHA，并重算 `constraintsSha256`。仍然钉 git SHA、从源码构建，不改成从 PyPI 取包。
3. **qdevBot 代码**：整合时移除 Windows 线在 qdevBot 侧的三处补偿（自己发布前端证明、只走固定端口的启动、为旧接口写的兼容分支），改用 instrMCP 原生能力；Windows 的平台适配（路径、DLL、句柄、进程）全部保留。这几处对应冲突台账里的 I 类条目。

验收时要覆盖的负向场景：端口被占用、冷启动 kernel、前端晚连接、前端 comm 断开、notebook 被外部修改后保存、只追加执行输出、`\n`/`\t` 字面量、analysis kernel 拿不到 control comm。两个平台都要跑。

## 5. 与 main 线的关系

main 的 CLI 与 benchmark 不受 lock 约束。本地 CLI 用用户自己装的 instrMCP；Docker benchmark 用 qdevbench 仓库的 sidecar 镜像。统一之后，如果希望 CLI/benchmark 也跑同一版 instrMCP，需要在 qdevbench 的 sidecar-base 里同步这个版本。这件事登记为后续 issue，不在本轮。
