#Requires -Version 5.1
[CmdletBinding()]
param(
  [string]$CacheRoot = "D:\qdevbot-cache",
  [ValidateSet("L0", "L1", "L2", "L3")][string]$Level = "L3",
  [switch]$PrepareOnly,
  [switch]$RefreshNodeModules,
  [switch]$RefreshPython,
  [switch]$RefreshPlaywright,
  [switch]$ForceCodeOssBuild,
  [switch]$SkipCodeOssBuild,
  [string]$Python = ""
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = "Stop"

function Step([string]$Name, [scriptblock]$Body) {
  Write-Host ""
  Write-Host "==> $Name" -ForegroundColor Cyan
  $timer = [System.Diagnostics.Stopwatch]::StartNew()
  try { & $Body } finally {
    $timer.Stop()
    Write-Host ("<== {0} ({1:n1}s)" -f $Name, $timer.Elapsed.TotalSeconds)
  }
}

function Tool([string[]]$Names) {
  foreach ($name in $Names) {
    $cmd = Get-Command $name -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source) { return $cmd.Source }
  }
  throw "Required command is not available: $($Names -join ', ')"
}

function FlatArgs([object[]]$Items) {
  $flat = @()
  foreach ($item in $Items) {
    if ($null -eq $item) { continue }
    if ($item -is [System.Array] -and -not ($item -is [string])) {
      foreach ($inner in $item) { if ($null -ne $inner) { $flat += [string]$inner } }
    } else { $flat += [string]$item }
  }
  return [string[]]$flat
}

function Run([string]$Exe, [Parameter(ValueFromRemainingArguments = $true)][object[]]$CommandArgs) {
  $flat = FlatArgs $CommandArgs
  Write-Host "+ $Exe $($flat -join ' ')"
  & $Exe @flat
  if ($LASTEXITCODE -ne 0) { throw "Command failed with exit code ${LASTEXITCODE}: $Exe $($flat -join ' ')" }
}

function RunOk([string]$Exe, [Parameter(ValueFromRemainingArguments = $true)][object[]]$CommandArgs) {
  $flat = FlatArgs $CommandArgs
  $previous = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    & $Exe @flat > $null 2> $null
    return $LASTEXITCODE -eq 0
  } finally { $ErrorActionPreference = $previous }
}

function HashFile([string]$Path) {
  return (Get-FileHash -Algorithm SHA256 -Path $Path).Hash.ToLowerInvariant()
}

function HashText([string]$Text) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($Text)
    return ([System.BitConverter]::ToString($sha.ComputeHash($bytes))).Replace("-", "").ToLowerInvariant()
  } finally { $sha.Dispose() }
}

function Marker([string]$Path) {
  if (Test-Path -LiteralPath $Path) { return (Get-Content -LiteralPath $Path -Raw).Trim() }
  return ""
}

function PutMarker([string]$Path, [string]$Value) {
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $Path) | Out-Null
  Set-Content -LiteralPath $Path -Value $Value -Encoding ASCII
}

function SetEnv([string]$Name, [string]$Value) {
  Set-Item -Path "Env:$Name" -Value $Value
}

function TestL3Python([string]$PythonPath) {
  $probe = "from fastmcp import FastMCP; from instrmcp.servers.jupyter_qcodes.mcp_server import JupyterMCPServer; import qcodes; from qcodes.instrument_drivers.mock_instruments import MockDAC; print(FastMCP.__module__, JupyterMCPServer.__module__, qcodes.__version__, MockDAC.__name__)"
  $previous = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    & $PythonPath -I -W ignore -c $probe > $null 2> $null
    return $LASTEXITCODE -eq 0
  } finally { $ErrorActionPreference = $previous }
}

function TestChromiumCache() {
  if (-not $env:PLAYWRIGHT_BROWSERS_PATH -or -not (Test-Path -LiteralPath $env:PLAYWRIGHT_BROWSERS_PATH)) { return $false }
  $chrome = Get-ChildItem -LiteralPath $env:PLAYWRIGHT_BROWSERS_PATH -Directory -Filter "chromium-*" -ErrorAction SilentlyContinue |
    ForEach-Object {
      @(
        (Join-Path $_.FullName "chrome-win\chrome.exe"),
        (Join-Path $_.FullName "chrome-win64\chrome.exe")
      )
    } | Where-Object { Test-Path -LiteralPath $_ } |
    Select-Object -First 1
  return [bool]$chrome
}

if ([System.Environment]::OSVersion.Platform -ne [System.PlatformID]::Win32NT) {
  throw "This script must run on native Windows x64, not under WSL/Linux/macOS."
}
$arch = $env:PROCESSOR_ARCHITEW6432
if (-not $arch) { $arch = $env:PROCESSOR_ARCHITECTURE }
if (@("AMD64", "X64") -notcontains $arch) { throw "This script supports native Windows x64 only; observed architecture: $arch." }

$RepoRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot "..\.."))
$CacheRoot = [System.IO.Path]::GetFullPath($CacheRoot)
$Level = $Level.ToUpperInvariant()
Set-Location $RepoRoot

Step "Initialize D: cache root" {
  $driveRoot = [System.IO.Path]::GetPathRoot($CacheRoot)
  if (-not $driveRoot -or -not (Test-Path -LiteralPath $driveRoot)) { throw "Cache drive does not exist: $driveRoot" }
  if ($driveRoot.ToUpperInvariant() -ne "D:\") { Write-Warning "CacheRoot is not on D:. Current root: $CacheRoot" }
  foreach ($child in @("npm", "pip", "playwright", "shell", "python-qcodes", "tmp", "uv", "markers")) {
    New-Item -ItemType Directory -Force -Path (Join-Path $CacheRoot $child) | Out-Null
  }
  SetEnv "npm_config_cache" (Join-Path $CacheRoot "npm")
  SetEnv "npm_config_prefer_offline" "true"
  SetEnv "npm_config_fetch_retries" "5"
  SetEnv "npm_config_fetch_retry_maxtimeout" "120000"
  SetEnv "npm_config_fetch_retry_mintimeout" "10000"
  SetEnv "npm_config_fetch_timeout" "300000"
  SetEnv "PIP_CACHE_DIR" (Join-Path $CacheRoot "pip")
  SetEnv "PLAYWRIGHT_BROWSERS_PATH" (Join-Path $CacheRoot "playwright")
  SetEnv "QDEVBOT_SHELL_CACHE" (Join-Path $CacheRoot "shell")
  SetEnv "UV_CACHE_DIR" (Join-Path $CacheRoot "uv")
  SetEnv "TEMP" (Join-Path $CacheRoot "tmp")
  SetEnv "TMP" (Join-Path $CacheRoot "tmp")
}

$node = Tool @("node.exe", "node")
$npm = Tool @("npm.cmd", "npm")
$npx = Tool @("npx.cmd", "npx")

Step "Verify Node.js" {
  $observed = (& $node -p "process.versions.node").Trim()
  if ($LASTEXITCODE -ne 0) { throw "Unable to read Node.js version." }
  $parts = $observed.Split(".") | ForEach-Object { [int]$_ }
  if ($parts[0] -lt 20 -or ($parts[0] -eq 20 -and $parts[1] -lt 19)) { throw "Node.js 20.19.0 or newer is required; observed $observed." }
  $pinned = (Get-Content -LiteralPath (Join-Path $RepoRoot ".nvmrc") -Raw).Trim()
  if ($observed -ne $pinned) { Write-Warning "Repo pins Node $pinned; observed $observed. Continue only if intentional." }
}

Step "Install or reuse npm dependencies" {
  $lockHash = HashFile (Join-Path $RepoRoot "package-lock.json")
  $nodeModules = Join-Path $RepoRoot "node_modules"
  $marker = Join-Path $nodeModules ".qdevbot-package-lock.sha256"
  if (-not $RefreshNodeModules -and (Test-Path -LiteralPath $nodeModules) -and ((Marker $marker) -eq $lockHash)) {
    Write-Host "Node dependencies are already installed for package-lock $($lockHash.Substring(0, 12))."
  } else {
    if (-not $env:GITHUB_TOKEN) { Write-Host "GITHUB_TOKEN is not set; npm may use anonymous GitHub API limits." }
    Run $npm @("ci", "--prefer-offline", "--no-audit", "--fund=false")
    PutMarker $marker $lockHash
  }
}

Step "Install or reuse Python/QCoDeS environment" {
  $venvRoot = Join-Path $CacheRoot "python-qcodes\.venv"
  $venvPython = Join-Path $venvRoot "Scripts\python.exe"
  if ($RefreshPython -and (Test-Path -LiteralPath $venvRoot)) { Remove-Item -LiteralPath $venvRoot -Recurse -Force }
  if (-not (Test-Path -LiteralPath $venvPython)) {
    if ($Python) { $pyExe = [System.IO.Path]::GetFullPath($Python); $pyArgs = @() }
    elseif (Get-Command "py.exe" -ErrorAction SilentlyContinue) { $pyExe = (Get-Command "py.exe").Source; $pyArgs = @("-3.12") }
    elseif (Get-Command "python.exe" -ErrorAction SilentlyContinue) { $pyExe = (Get-Command "python.exe").Source; $pyArgs = @() }
    else { throw "Python 3.12 is required. Install it or pass -Python C:\Path\To\python.exe." }
    Run $pyExe ([string[]]($pyArgs + @("-m", "venv", $venvRoot)))
  }
  Run $venvPython @("-c", "import sys; raise SystemExit(0 if sys.version_info[:2] == (3, 12) else 'Python 3.12 is required')")

  $constraints = Join-Path $RepoRoot "desktop\runtime\managed-runtime.constraints.txt"
  $packages = "instrmcp==2.4.3`njupyterlab==4.6.2`nqcodes==0.56.0`nqmeasure==1.2.7`nruamel-yaml==0.19.1`n"
  $key = HashText ((HashFile $constraints) + "`n" + $packages)
  $marker = Join-Path $CacheRoot "markers\l3-python.sha256"
  if (-not $RefreshPython -and ((Marker $marker) -eq $key) -and (TestL3Python $venvPython)) {
    Write-Host "Python/QCoDeS environment is already usable: $venvPython"
  } else {
    Run $venvPython @("-m", "pip", "install", "--disable-pip-version-check", "-c", $constraints, "instrmcp==2.4.3", "jupyterlab==4.6.2", "qcodes==0.56.0", "qmeasure==1.2.7", "ruamel-yaml==0.19.1")
    Run $venvPython @("-m", "pip", "check")
    if (-not (TestL3Python $venvPython)) { throw "The real QCoDeS import probe failed after install." }
    PutMarker $marker $key
  }
  SetEnv "QDEVBOT_TEST_PYTHON" $venvPython
  SetEnv "QDEVBOT_DESKTOP_PYTHON" $venvPython
}

Step "Install or reuse Playwright Chromium" {
  $version = (& $node -p "require('./node_modules/@playwright/test/package.json').version").Trim()
  if ($LASTEXITCODE -ne 0) { throw "Unable to read @playwright/test version." }
  $key = HashText "playwright-chromium:$version"
  $marker = Join-Path $CacheRoot "markers\playwright-chromium.sha256"
  if (-not $RefreshPlaywright -and ((Marker $marker) -eq $key) -and (TestChromiumCache)) {
    Write-Host "Playwright Chromium is already cached for @playwright/test $version."
  } else {
    Run $npx @("playwright", "install", "chromium")
    if (-not (TestChromiumCache)) { throw "Chromium was not found under $env:PLAYWRIGHT_BROWSERS_PATH after install." }
    PutMarker $marker $key
  }
}

Step "Prepare or reuse compiled Code OSS L3 host" {
  if ($Level -ne "L3") { return }
  Run $npm @("run", "desktop:prepare")
  $compiledOk = $false
  if (-not $ForceCodeOssBuild) { $compiledOk = RunOk $node @("desktop/shell/attest-compiled.mjs") }
  if ($SkipCodeOssBuild -and -not $compiledOk) { throw "-SkipCodeOssBuild was set, but compiled Code OSS outputs are missing or stale." }
  if ($ForceCodeOssBuild -or (-not $compiledOk -and -not $SkipCodeOssBuild)) { Run $npm @("run", "desktop:codeoss:test-host") }
  else { Write-Host "Reusing already attested Code OSS compiled outputs." }
  Run $npm @("run", "desktop:install-extension")
  Run $npm @("run", "desktop:attest-compiled")
}

if ($PrepareOnly) {
  Write-Host ""
  Write-Host "Local Windows L3 prerequisites are ready. Release gate was not executed because -PrepareOnly was set."
  exit 0
}

Step "Run Desktop release gate $Level" { Run $npm @("run", "test:desktop:$($Level.ToLowerInvariant())") }
