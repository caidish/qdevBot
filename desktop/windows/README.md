# Windows Local L3 Cache

Use `Invoke-LocalL3.ps1` on a native Windows x64 machine to keep the slow L0-L3 prerequisites on a persistent drive, normally `D:\qdevbot-cache`.

Recommended layout:

```text
D:\qdevbot\qdevBot\
D:\qdevbot-cache\node\
D:\qdevbot-cache\npm\
D:\qdevbot-cache\pip\
D:\qdevbot-cache\playwright\
D:\qdevbot-cache\shell\
D:\qdevbot-cache\python-qcodes\
D:\qdevbot-cache\tmp\
D:\qdevbot-cache\uv\
```

First run from the repo root:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\desktop\windows\Invoke-LocalL3.ps1
```

Or through npm:

```powershell
npm run desktop:windows:l3:local
```

## Local Authenticode bootstrap

For local signed-package smoke tests, create or reuse a CurrentUser code-signing
certificate and write the required user-level environment variables:

```powershell
npm run desktop:windows:authenticode:local
```

The script uses `QDEVBOT_AUTHENTICODE_THUMBPRINT` mode and clears the user-level
PFX variables. It also writes this activation helper:

```powershell
D:\qdevbot-cache\qdevbot-release-env.ps1
```

Use it in a new PowerShell session before signed packaging:

```powershell
. D:\qdevbot-cache\qdevbot-release-env.ps1
npm run desktop:windows:authenticode:verify
npm run desktop:package:windows:signed
```

`desktop:windows:authenticode:verify` is a cheap preflight. It checks the
configured certificate, Windows SDK SignTool, and timestamp URL before the
expensive package build starts.

Authenticode is optional and is not a release gate. This local certificate and
the signed-package command remain available for environments that choose to
publish signed binaries, but the standard Windows installer and L4-L7 workflow
do not require a certificate, private key, or timestamp service.

Useful options:

```powershell
# Populate caches without running the release gate.
powershell -NoProfile -ExecutionPolicy Bypass -File .\desktop\windows\Invoke-LocalL3.ps1 -PrepareOnly

# Use a different persistent cache root.
powershell -NoProfile -ExecutionPolicy Bypass -File .\desktop\windows\Invoke-LocalL3.ps1 -CacheRoot E:\qdevbot-cache

# Force specific refreshes.
powershell -NoProfile -ExecutionPolicy Bypass -File .\desktop\windows\Invoke-LocalL3.ps1 -RefreshPython
powershell -NoProfile -ExecutionPolicy Bypass -File .\desktop\windows\Invoke-LocalL3.ps1 -RefreshNodeModules
powershell -NoProfile -ExecutionPolicy Bypass -File .\desktop\windows\Invoke-LocalL3.ps1 -ForceCodeOssBuild
```

The script sets these variables for the current process and its child commands:

- `npm_config_cache`
- `PIP_CACHE_DIR`
- `PLAYWRIGHT_BROWSERS_PATH`
- `QDEVBOT_SHELL_CACHE`
- `UV_CACHE_DIR`
- `QDEVBOT_TEST_PYTHON`
- `QDEVBOT_DESKTOP_PYTHON`

Prerequisites that are still machine-level:

- Network access on the first run to download the repo-pinned Node.js zip from `nodejs.org`; the verified toolchain is then reused from `D:\qdevbot-cache\node`.
- Python 3.12, preferably available through the Windows `py.exe` launcher.
- Git for Windows with `git` and `tar` on `PATH`.
- Visual Studio C++ Build Tools for the first Code OSS native dependency build.
- Network access for the first npm, pip, Playwright, and Code OSS dependency fills.

The first run can still take a long time because it fills the cache. Later runs should reuse the pinned Node.js runtime and skip npm, Python, Playwright, and Code OSS work when the lock files and prepared source stamp are unchanged.
