# macOS 测试基线采集手册（冻结点 c26bf24）

用途：在 Apple Silicon Mac 上采集 Desktop 线冻结点的测试结果，作为统一 main 验收时 macOS 一侧的基线。集成分支会用同一套命令再跑一遍，按测试 ID 比较两次的失败集合。
执行人：项目经理或 Shenhao Miao。
边界：
- 不做任何付费模型调用：不跑 L4–L7、不跑 paid、不跑 release。
- 不连接任何真实仪器。
- 会在本机打一个 ad-hoc 签名的 .app，这是编译 Code OSS 测试宿主的唯一途径。
- 测试过程中会弹出 Electron 窗口。

依据：`package.json`、`.nvmrc`、`tests/desktop/release/run-release-gate.mjs`、`tests/desktop/release-test-registry.json`、`desktop/runtime/build-managed-runtime.mjs`、`desktop/shell/package-macos.mjs`、`tests/desktop-codeoss/support/prepared-codeoss.ts`，均取自 c26bf24。

## 1. 前置条件

- [ ] `uname -m` 输出 `arm64`。lock 只对应 darwin/arm64 与 CPython 3.12.12。
- [ ] 已安装 Xcode Command Line Tools（`xcode-select -p` 有输出）。
- [ ] Node **22.19.0**，建议用 nvm：`nvm install 22.19.0`。
  - Pi SDK 0.84.4 要求 Node ≥ 22.19.0。
  - 仓库里的 `.nvmrc` 还写着 20.19.0，这是个遗留不一致，所以**不要**在仓库目录里直接执行不带版本号的 `nvm use`。
  - 打包脚本内部会自己调用 `npx node@20.18.0`，这个不用管。
- [ ] 已安装 uv（`brew install uv`）。
- [ ] 有 caidish/qdevBot 私有仓库的读权限。
- [ ] 剩余磁盘空间 ≥ 20 GB。编译好的 Code OSS 树约 2.6 GB，另有缓存与 runtime。
- [ ] 本机没有连接仪器，也没有正在运行的 QDevBot Desktop、Jupyter 或 instrMCP；`lsof -nP -iTCP:8123 -sTCP:LISTEN` 输出为空。
- [ ] 预留整块时间。编译 Code OSS 与 L3 串行测试都很慢，总时长预计数小时（估计值，材料里没有给出实测时长）。

## 2. 步骤

以下所有命令在同一个 zsh 窗口里执行，**不要** `set -e`，某一步失败也继续往下跑。
scratch 目录不要放在 iCloud 会同步的 Desktop 或 Documents 下面。

### 2.1 源码

```bash
BASE="$HOME/qdevbot-mac-baseline-c26bf24"; OUT="$BASE/out"; REPO="$BASE/qdevBot"
mkdir -p "$OUT"
git clone https://github.com/caidish/qdevBot.git "$REPO"
git -C "$REPO" checkout --detach c26bf24ff7aaee73922099a03ec094bc546542c5
git -C "$REPO" status --porcelain            # 必须为空

# instrMCP：lock 钉的是 Shenhao fork 上的 cdccd7c
git clone https://github.com/AndrewWayne/instrMCP.git "$BASE/instrMCP"
git -C "$BASE/instrMCP" checkout --detach cdccd7ca3dfdbda7ef75cc63225a571b7d8db21f

# qmeasure：lock 钉的是 nanophys/MeasureIt 上的 4a72093（v1.2.7，公开仓库）
git clone https://github.com/nanophys/MeasureIt.git "$BASE/MeasureIt"
git -C "$BASE/MeasureIt" checkout --detach 4a7209369cab84a0b5b5b0b7722b03673e954810

export QDEVBOT_INSTRMCP_SOURCE="$BASE/instrMCP" QDEVBOT_QMEASURE_SOURCE="$BASE/MeasureIt"
export QDEVBOT_SHELL_CACHE="$BASE/shell-cache" QDEVBOT_MANAGED_RUNTIME_BUNDLE="$BASE/runtime-bundle/macos-arm64"
export PLAYWRIGHT_BROWSERS_PATH="$BASE/ms-playwright"
```

`QDEVBOT_MANAGED_RUNTIME_BUNDLE` 同时被 runtime 构建脚本（作为输出位置）和打包脚本（作为输入位置）读取，所以只设一次，两边就对上了。

### 2.2 测试用 Python（普通 venv，做法与 Windows CI 一致）

```bash
uv python install 3.12.12
uv venv --seed --managed-python --python 3.12.12 "$BASE/venv-l3"
PY="$BASE/venv-l3/bin/python"
"$PY" -m pip install -c "$REPO/desktop/runtime/managed-runtime.constraints.txt" \
  "$BASE/instrMCP" jupyterlab==4.6.2 qcodes==0.56.0 "$BASE/MeasureIt" ruamel-yaml==0.19.1 \
  2>&1 | tee "$OUT/pip-install.log"
"$PY" -m pip check | tee "$OUT/pip-check.txt"
"$PY" -m jupyter labextension list 2>&1 | tee "$OUT/labextension.txt"   # 应列出 mcp-active-cell-bridge
export QDEVBOT_TEST_PYTHON="$PY" QDEVBOT_DESKTOP_PYTHON="$PY"
```

这个 venv **不要** activate。gate 会清掉 `VIRTUAL_ENV`、`CONDA_PREFIX`、`PYTHONPATH`。

### 2.3 隔离，保证不会发生付费调用

```bash
conda deactivate 2>/dev/null; conda deactivate 2>/dev/null
unset VIRTUAL_ENV CONDA_PREFIX PYTHONPATH PYTHONHOME NODE_OPTIONS NODE_PATH QDEVBOT_PAID_E2E
for v in $(env | cut -d= -f1 | grep -Ei 'API[_-]?KEY|BASE[_-]?URL|TOKEN|SECRET|AUTHORIZATION|CREDENTIAL'); do unset "$v"; done
mkdir -p "$BASE/home"; export HOME="$BASE/home"
test -e "$REPO/.env" && echo "STOP: 存在 .env" || echo "no .env OK"
```

把 HOME 换成空目录，是为了让测试读不到你真实的 `~/.qdevbot` 配置和凭据。
注意：必须在 2.1 的 clone 完成**之后**再换 HOME；换了之后 git 读不到你的凭据配置，所以后面的步骤都不再访问私有仓库。

### 2.4 依赖与编译 Code OSS 测试宿主

```bash
cd "$REPO"; nvm use 22.19.0; node --version             # 必须是 v22.19.0
npm ci 2>&1 | tee "$OUT/npm-ci.log"
npx playwright install chromium 2>&1 | tee "$OUT/playwright-install.log"
npm run desktop:runtime:build 2>&1 | tee "$OUT/runtime-build.log"        # 托管 runtime，打包的前置条件
npm run desktop:prepare 2>&1 | tee "$OUT/desktop-prepare.log"            # L2 的部分检查要读打过补丁的 Code OSS 源码
caffeinate -i npm run desktop:package:macos 2>&1 | tee "$OUT/package-macos.log"   # 编译 Code OSS，ad-hoc 签名
```

L3 的 `codeoss-unit` 与 `codeoss-fixture` 要求 `$QDEVBOT_SHELL_CACHE/vscode-<commit>` 是一棵已编译好的 Code OSS 树。在 c26bf24 上，唯一能编译出这棵树的命令就是打包命令，Windows 线后来加的 `desktop:codeoss:test-host` 在这个提交里还没有。
如果 `desktop:runtime:build` 或打包失败，**不要自己修**，继续执行后面的步骤，把日志一起回传。

### 2.5 全量 vitest 与 release gate

```bash
caffeinate -i npm test -- --reporter=json --outputFile="$OUT/vitest-full.json" 2>&1 | tee "$OUT/vitest-full.log"
node tests/desktop/release/run-release-gate.mjs --level L3 --preflight 2>&1 | tee "$OUT/gate-preflight.log"
caffeinate -i npm run test:desktop:l3 2>&1 | tee "$OUT/gate-l3.log"
```

gate 的特点：
- 累加执行：跑 L3 时会依次跑 L0、L1、L2、L3。
- 遇到第一个失败的 suite 就停，后面的 suite 不再执行。
- skipped、pending 也按失败计。
- 产物写在 `artifacts/desktop-release/<runId>/`。

### 2.6 只有 L3 gate 没有全部通过时才需要：逐 suite 各跑一遍

gate 在首个失败处就停，拿不到完整的失败集合。下面这个脚本把 L0–L3 的每个 suite 单独跑一遍。它照搬 gate 的执行方式和凭据清洗规则，并且跳过所有付费和打包 suite。脚本已在 Windows 上用 `node --check` 检查过语法，并核对过 c26bf24 的 suite 登记表：L0–L3 共 9 个 suite。

```bash
cat > "$BASE/per-suite.mjs" <<'EOF'
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
const out = resolve(process.argv[2] ?? "per-suite-out");
mkdirSync(out, { recursive: true });
const registry = JSON.parse(readFileSync("tests/desktop/release-test-registry.json", "utf8"));
const scrub = /(?:API[_-]?KEY|BASE[_-]?URL|TOKEN|SECRET|AUTHORIZATION|CREDENTIAL)|^(?:NODE_OPTIONS|NODE_PATH|PYTHONPATH|PYTHONHOME|CONDA_PREFIX|VIRTUAL_ENV|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_INSERT_LIBRARIES|DYLD_LIBRARY_PATH|ELECTRON_RUN_AS_NODE)$/i;
const npx = process.platform === "win32" ? "npx.cmd" : "npx";
const summary = [];
for (const suite of registry.suites) {
  if (!["L0", "L1", "L2", "L3"].includes(suite.level) || suite.paid || suite.packageRequired) continue;
  const report = resolve(out, `${suite.id}-runner.json`);
  const env = { ...process.env, ...(suite.environment ?? {}) };
  for (const name of Object.keys(env)) if (scrub.test(name)) delete env[name];
  Object.assign(env, { QDEVBOT_RELEASE_SUITE: suite.id, QDEVBOT_NATIVE_TRACE_POLICY: suite.trace, QDEVBOT_RELEASE_ARTIFACT_DIRECTORY: out, QDEVBOT_NATIVE_REPORT_PATH: report });
  let commands;
  if (suite.runner === "commands") commands = suite.commands;
  else if (suite.runner === "node-test") commands = [[process.execPath, "--test", "--test-reporter=tap", ...suite.files]];
  else if (suite.runner === "vitest") commands = [[npx, "vitest", "run", ...suite.files, "--reporter=json", `--outputFile=${report}`]];
  else if (suite.runner === "playwright") commands = [[npx, "playwright", "test", ...suite.files, `--config=${suite.playwrightConfig ?? "tests/desktop-release/playwright.config.ts"}`]];
  else { summary.push(`${suite.level} ${suite.id} UNKNOWN-RUNNER ${suite.runner}`); continue; }
  let log = ""; let worst = 0;
  for (const [command, ...args] of commands) {
    const started = Date.now();
    const result = spawnSync(command, args, { env, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, shell: process.platform === "win32" });
    log += `$ ${[command, ...args].join(" ")}\n${result.stdout ?? ""}${result.stderr ?? ""}\nexit=${result.status} signal=${result.signal} seconds=${Math.round((Date.now() - started) / 1000)}\n`;
    if (result.status !== 0) worst = result.status ?? 1;
  }
  writeFileSync(resolve(out, `${suite.id}.log`), log);
  summary.push(`${suite.level} ${suite.id} exit=${worst}`); console.log(summary.at(-1));
}
writeFileSync(resolve(out, "summary.txt"), `${summary.join("\n")}\n`);
EOF
caffeinate -i node "$BASE/per-suite.mjs" "$OUT/per-suite" 2>&1 | tee "$OUT/per-suite.log"
```

## 3. 回传

```bash
{ sw_vers; uname -m; xcode-select -p; node --version; npm --version; "$PY" --version; uv --version
  git -C "$REPO" rev-parse HEAD; git -C "$BASE/instrMCP" rev-parse HEAD; git -C "$BASE/MeasureIt" rev-parse HEAD; } > "$OUT/env.txt" 2>&1
"$PY" -m pip freeze > "$OUT/pip-freeze.txt"
git -C "$REPO" status --porcelain > "$OUT/git-status-after.txt"
cp -R "$REPO/artifacts/desktop-release" "$OUT/gate-artifacts" 2>/dev/null
cd "$BASE" && zip -qr qdevbot-mac-baseline-c26bf24.zip out
```

只回传 `qdevbot-mac-baseline-c26bf24.zip` 这一个文件。不要导出完整的 `env`。
