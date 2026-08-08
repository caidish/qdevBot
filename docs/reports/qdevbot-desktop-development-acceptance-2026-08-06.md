# QDevBot Desktop 软件开发验收结论

日期：2026-08-06

## 结论

- **软件开发：通过，可以交付实验室继续做现场验收。**
- **本机虚拟仪器链路：通过。**
- **真实仪器：尚未现场测试。它是交付后的实验室验收项，不是软件开发失败，也不阻止交付候选版。**
- **洁净 Mac、Gatekeeper、LaunchServices、VoiceOver：尚需真人在交付环境验收，不作为本地开发失败。**

“软件开发通过”不等于“真实仪器已经安全通过”。在实验室签字前，不得把候选版用于无人值守或生产关键测量。

## 当前候选版

- 应用：`.cache/qdevbot-desktop-shell/VSCode-darwin-arm64/QDevBot Desktop.app`
- 清单：`.cache/qdevbot-desktop-shell/PACKAGE-macos-arm64.json`
- Code OSS 补丁队列：19 个，顺序与清单完全一致
- 应用 SHA-256：`3b21713133581a7dc93e246f3b50b33f795fecfa3ab48758a5c57deb6b9dcf78`
- 签名：本地 ad-hoc 深度签名，`codesign --verify --deep --strict` 通过

清单会在本报告提交后重新生成，以绑定最终提交号和源码树。

## 本轮实际通过的检查

| 检查 | 结果 |
|---|---|
| 19 补丁准备契约 | 10/10 通过 |
| 发布登记表结构和测试名核对 | 50 requirements、19 suites、110 files、86 oracles、0 error |
| 当前安装包身份与运行时完整性 | 1/1 通过 |
| 当前安装包完整虚拟实验用户旅程 | 4/4 通过 |
| 当前安装包后台通知与窗口生命周期 | 2/2 通过 |
| 真实 Credential + 真实 Agent 付费模型旅程（2026-08-08） | 1/1 通过；10 次 `gpt-5.6-terra` / `xhigh` 请求全部 HTTP 200，上游响应模型一致，无 fallback |
| 当前包本地发布预检 | L0-L6 的本机自动化套件全部就绪；洁净 Mac 冷启动单列 |

完整虚拟实验用户旅程实际覆盖：跳过向导无副作用、Project/Experiment/Session、计划、JupyterLab、InstrMCP 模拟站、测量、数据、Dashboard、审计、恢复、Stop、Emergency Stop，以及关窗后回到同一 Session 且不重放操作。

2026-08-08 的付费验收使用当前打包 App、真实 qdevBot Agent 和真实 Credential。注册用例 `WB-PAID-PKG-01` 完成 Tutorial、测量、恢复、Stop 和诊断导出，并扫描隔离 HOME、浏览器 DOM/storage、通知、进程参数、应用包、诊断内容和测试产物。密钥只出现在权限为 `0600` 的隔离模型配置中；其余位置未发现泄漏。原始 Playwright 报告保存在 `tests/desktop-release/artifacts/native-paid-real-20260808-r1/native-paid-runner.json`。

## 交付后必须做的现场验收

实验室操作人员按 `docs/qdevbot-desktop-lab-acceptance-handbook.zh-CN.md` 执行。重点包括：

1. 导入实验室 Station 和已审核驱动，只做只读健康检查。
2. 分别验证拒绝授权时零 I/O，以及同意后只执行声明的身份读取。
3. 做一项低风险、可逆、有人看守的真实测量。
4. 实测 Stop、Emergency Stop、断线恢复、不重放和安全状态未知锁。
5. 独立核对仪器面板、外部 I/O 日志、数据文件和审计记录。

这些项目保持“待现场验收”，直到实验室人员真实执行并签字；不能用模拟结果代替。

## 状态解释

历史报告 `qdevbot-desktop-test-coverage-review-v8.md` 保留了 2026-07-29 当时尚未交付发布证据的结论。该结论是历史快照，不再代表 2026-08-06 的软件开发状态。本报告是当前开发验收结论。
