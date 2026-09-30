#Requires -Version 5.1
[CmdletBinding()]
param(
  [string]$CacheRoot = "D:\qdevbot-cache",
  [ValidateSet("L0", "L1", "L2", "L3", "L4", "L5", "L6", "L7")][string]$Level = "L3",
  [string]$ShellCacheRoot = "",
  [string]$DesktopAppPath = "",
  [string]$DesktopPackageManifest = "",
  [string]$DisposableSessionAttestation = "",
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
  return ,([string[]]$flat)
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

function EnsurePinnedNode([string]$Version, [string]$Root) {
  if ($Version -notmatch '^\d+\.\d+\.\d+$') { throw "The repo .nvmrc must contain an exact Node.js version; observed: $Version" }
  $nodeName = "node-v$Version-win-x64"
  $nodeRoot = Join-Path (Join-Path $Root "node") $nodeName
  $nodeExe = Join-Path $nodeRoot "node.exe"
  if (Test-Path -LiteralPath $nodeExe) {
    $observed = (& $nodeExe -p "process.versions.node").Trim()
    if ($LASTEXITCODE -eq 0 -and $observed -eq $Version) { return $nodeRoot }
    Remove-Item -LiteralPath $nodeRoot -Recurse -Force
  }

  $work = Join-Path (Join-Path $Root "tmp") ("node-$Version-" + [System.Guid]::NewGuid().ToString("N"))
  $extractRoot = Join-Path $work "extract"
  New-Item -ItemType Directory -Force -Path $extractRoot | Out-Null
  $zipName = "$nodeName.zip"
  $zipPath = Join-Path $work $zipName
  $sumsPath = Join-Path $work "SHASUMS256.txt"
  $distUrl = "https://nodejs.org/dist/v$Version"
  try {
    Write-Host "Downloading pinned Node.js $Version into $nodeRoot."
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    Invoke-WebRequest -UseBasicParsing -Uri "$distUrl/SHASUMS256.txt" -OutFile $sumsPath
    Invoke-WebRequest -UseBasicParsing -Uri "$distUrl/$zipName" -OutFile $zipPath
    $escapedZipName = [System.Text.RegularExpressions.Regex]::Escape($zipName)
    $line = Get-Content -LiteralPath $sumsPath | Where-Object { $_ -match "^\s*([a-fA-F0-9]{64})\s+\*?$escapedZipName\s*$" } | Select-Object -First 1
    if (-not $line -or $line -notmatch "^\s*([a-fA-F0-9]{64})\s+\*?$escapedZipName\s*$") {
      throw "Node.js checksum manifest does not contain $zipName."
    }
    $expectedHash = $Matches[1].ToLowerInvariant()
    $actualHash = (Get-FileHash -Algorithm SHA256 -Path $zipPath).Hash.ToLowerInvariant()
    if ($actualHash -ne $expectedHash) { throw "Node.js zip checksum mismatch: expected $expectedHash, observed $actualHash." }

    Expand-Archive -LiteralPath $zipPath -DestinationPath $extractRoot -Force
    $extractedRoot = Join-Path $extractRoot $nodeName
    if (-not (Test-Path -LiteralPath (Join-Path $extractedRoot "node.exe"))) {
      throw "Node.js archive did not contain $nodeName\node.exe."
    }
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $nodeRoot) | Out-Null
    if (Test-Path -LiteralPath $nodeRoot) { Remove-Item -LiteralPath $nodeRoot -Recurse -Force }
    Move-Item -LiteralPath $extractedRoot -Destination $nodeRoot
  } finally {
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
  }

  $observed = (& $nodeExe -p "process.versions.node").Trim()
  if ($LASTEXITCODE -ne 0 -or $observed -ne $Version) { throw "Pinned Node.js cache is unusable: expected $Version, observed $observed." }
  return $nodeRoot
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

function TestRootNativeModules([string]$NodeExe) {
  $probe = "const Database = require('better-sqlite3'); const database = new Database(':memory:'); try { database.prepare('SELECT 1').get(); require('koffi'); } finally { database.close(); }"
  $previous = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    & $NodeExe -e $probe > $null 2> $null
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
$ReleaseLevels = @("L0", "L1", "L2", "L3", "L4", "L5", "L6", "L7")
$LevelIndex = [Array]::IndexOf($ReleaseLevels, $Level)
Set-Location $RepoRoot

Step "Initialize D: cache root" {
  $driveRoot = [System.IO.Path]::GetPathRoot($CacheRoot)
  if (-not $driveRoot -or -not (Test-Path -LiteralPath $driveRoot)) { throw "Cache drive does not exist: $driveRoot" }
  if ($driveRoot.ToUpperInvariant() -ne "D:\") { Write-Warning "CacheRoot is not on D:. Current root: $CacheRoot" }
  foreach ($child in @("node", "npm", "pip", "playwright", "shell", "python-qcodes", "tmp", "uv", "markers")) {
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
  if (-not $ShellCacheRoot) { $ShellCacheRoot = $env:QDEVBOT_SHELL_CACHE }
  if (-not $ShellCacheRoot) { $ShellCacheRoot = Join-Path $CacheRoot "shell" }
  $ShellCacheRoot = [System.IO.Path]::GetFullPath($ShellCacheRoot)
  New-Item -ItemType Directory -Force -Path $ShellCacheRoot | Out-Null
  SetEnv "QDEVBOT_SHELL_CACHE" $ShellCacheRoot
  SetEnv "UV_CACHE_DIR" (Join-Path $CacheRoot "uv")
}

$pinnedNode = (Get-Content -LiteralPath (Join-Path $RepoRoot ".nvmrc") -Raw).Trim()
Step "Install or reuse pinned Node.js" {
  $nodeRoot = EnsurePinnedNode $pinnedNode $CacheRoot
  SetEnv "PATH" "$nodeRoot;$env:PATH"
  Write-Host "Using pinned Node.js $pinnedNode from $nodeRoot"
}

$node = Tool @("node.exe", "node")
$npm = Tool @("npm.cmd", "npm")
$npx = Tool @("npx.cmd", "npx")

Step "Verify Node.js" {
  $observed = (& $node -p "process.versions.node").Trim()
  if ($LASTEXITCODE -ne 0) { throw "Unable to read Node.js version." }
  if ($observed -ne $pinnedNode) { throw "Local Windows L3 must run with repo-pinned Node.js $pinnedNode; observed $observed at $node." }
}

Step "Install or reuse npm dependencies" {
  $lockHash = HashFile (Join-Path $RepoRoot "package-lock.json")
  $observedNode = (& $node -p "process.versions.node").Trim()
  $nodeAbi = (& $node -p "process.versions.modules").Trim()
  $dependencyKey = HashText "package-lock:$lockHash`nnode:$observedNode`nabi:$nodeAbi`nplatform:win32`narch:x64"
  $nodeModules = Join-Path $RepoRoot "node_modules"
  $marker = Join-Path $nodeModules ".qdevbot-package-lock.sha256"
  $currentMarker = Marker $marker
  if (-not $RefreshNodeModules -and (Test-Path -LiteralPath $nodeModules) -and ($currentMarker -eq $dependencyKey) -and (TestRootNativeModules $node)) {
    Write-Host "Node dependencies are already installed for package-lock $($lockHash.Substring(0, 12))."
  } else {
    if (-not $env:GITHUB_TOKEN) { Write-Host "GITHUB_TOKEN is not set; npm may use anonymous GitHub API limits." }
    if (-not $RefreshNodeModules -and (Test-Path -LiteralPath $nodeModules) -and ($currentMarker -eq $lockHash)) {
      Write-Host "Node dependencies match package-lock but not Node ABI $nodeAbi; rebuilding native modules."
      Run $npm @("rebuild", "--prefer-offline", "--loglevel=error")
    } else {
      Run $npm @("ci", "--prefer-offline", "--no-audit", "--fund=false")
    }
    if (-not (TestRootNativeModules $node)) { throw "Root native Node modules are not usable with Node.js $observedNode ABI $nodeAbi." }
    PutMarker $marker $dependencyKey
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
  $runtimeLock = Get-Content -LiteralPath (Join-Path $RepoRoot "desktop\runtime\managed-runtime.win32-x64.lock.json") -Raw | ConvertFrom-Json
  $instrmcpRevision = $runtimeLock.sources.instrmcp.revision
  if ($instrmcpRevision -notmatch '^[a-f0-9]{40}$') { throw "Managed runtime instrMCP revision is invalid: $instrmcpRevision" }
  $instrmcpRequirement = "instrmcp @ git+https://github.com/AndrewWayne/instrMCP.git@$instrmcpRevision"
  $packages = "$instrmcpRequirement`njupyterlab==4.6.2`nqcodes==0.56.0`nqmeasure==1.2.7`nruamel-yaml==0.19.1`n"
  $key = HashText ((HashFile $constraints) + "`n" + $packages)
  $marker = Join-Path $CacheRoot "markers\l3-python.sha256"
  if (-not $RefreshPython -and ((Marker $marker) -eq $key) -and (TestL3Python $venvPython)) {
    Write-Host "Python/QCoDeS environment is already usable: $venvPython"
  } else {
    Run $venvPython @("-m", "pip", "install", "--disable-pip-version-check", "-c", $constraints, $instrmcpRequirement, "jupyterlab==4.6.2", "qcodes==0.56.0", "qmeasure==1.2.7", "ruamel-yaml==0.19.1")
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

Step "Prepare or reuse release sources" {
  if ($LevelIndex -lt 2) { return }
  Run $npm @("run", "desktop:prepare")
  if ($LevelIndex -lt 3) { return }
  $compiledOk = $false
  if (-not $ForceCodeOssBuild) { $compiledOk = RunOk $node @("desktop/shell/attest-compiled.mjs") }
  if ($SkipCodeOssBuild -and -not $compiledOk) { throw "-SkipCodeOssBuild was set, but compiled Code OSS outputs are missing or stale." }
  if ($ForceCodeOssBuild -or (-not $compiledOk -and -not $SkipCodeOssBuild)) { Run $npm @("run", "desktop:codeoss:test-host") }
  else { Write-Host "Reusing already attested Code OSS compiled outputs." }
  Run $npm @("run", "desktop:install-extension")
  Run $npm @("run", "desktop:attest-compiled")
}

if ($LevelIndex -ge 4) {
  if (-not $DesktopAppPath) { $DesktopAppPath = $env:QDEVBOT_DESKTOP_APP_PATH }
  if (-not $DesktopPackageManifest) { $DesktopPackageManifest = $env:QDEVBOT_DESKTOP_PACKAGE_MANIFEST }
  if (-not $DisposableSessionAttestation) { $DisposableSessionAttestation = $env:QDEVBOT_DISPOSABLE_SESSION_ATTESTATION }
  if (-not $DesktopAppPath -or -not $DesktopPackageManifest) {
    if (-not $env:LOCALAPPDATA) { throw "LOCALAPPDATA is required to locate the installed QDevBot package." }
    $installRoot = Join-Path $env:LOCALAPPDATA "Programs\QDevBot Desktop"
    if (-not $DesktopAppPath) { $DesktopAppPath = Join-Path $installRoot "VSCode-win32-x64" }
    if (-not $DesktopPackageManifest) { $DesktopPackageManifest = Join-Path $installRoot "PACKAGE-windows-x64.json" }
  }
  if (-not $DisposableSessionAttestation) {
    if (-not $env:USERPROFILE) { throw "USERPROFILE is required to locate disposable-session evidence." }
    $DisposableSessionAttestation = Join-Path $env:USERPROFILE ".qdevbot-disposable-session.json"
  }
  $DesktopAppPath = [System.IO.Path]::GetFullPath($DesktopAppPath)
  $DesktopPackageManifest = [System.IO.Path]::GetFullPath($DesktopPackageManifest)
  $DisposableSessionAttestation = [System.IO.Path]::GetFullPath($DisposableSessionAttestation)
  if (-not (Test-Path -LiteralPath $DesktopAppPath -PathType Container)) { throw "Installed QDevBot app is missing: $DesktopAppPath" }
  if (-not (Test-Path -LiteralPath $DesktopPackageManifest -PathType Leaf)) { throw "Installed package manifest is missing: $DesktopPackageManifest" }
  if (-not (Test-Path -LiteralPath $DisposableSessionAttestation -PathType Leaf)) { throw "Disposable-session attestation is missing: $DisposableSessionAttestation" }
  SetEnv "QDEVBOT_DESKTOP_APP_PATH" $DesktopAppPath
  SetEnv "QDEVBOT_DESKTOP_PACKAGE_MANIFEST" $DesktopPackageManifest
  SetEnv "QDEVBOT_DISPOSABLE_SESSION_ATTESTATION" $DisposableSessionAttestation
}

if ($LevelIndex -ge 7) { SetEnv "QDEVBOT_PAID_E2E" "1" }

if ($PrepareOnly) {
  Write-Host ""
  Write-Host "Local Windows release prerequisites are ready. Release gate was not executed because -PrepareOnly was set."
  exit 0
}

Step "Run Desktop release gate $Level" { Run $npm @("run", "test:desktop:$($Level.ToLowerInvariant())") }
