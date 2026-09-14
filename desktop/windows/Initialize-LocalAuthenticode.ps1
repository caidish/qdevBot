#Requires -Version 5.1
[CmdletBinding()]
param(
  [string]$CacheRoot = "D:\qdevbot-cache",
  [string]$Subject = "CN=QDevBot Local Authenticode Test",
  [string]$TimestampUrl = "http://timestamp.digicert.com",
  [switch]$ForceNew,
  [switch]$SkipTrust,
  [switch]$NoUserEnvironment,
  [switch]$NoActivationScript
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = "Stop"

function ValidateTimestampUrl([string]$Value) {
  try { $uri = [System.Uri]::new($Value) } catch { throw "TimestampUrl must be a valid HTTP(S) URL: $Value" }
  if (@("http", "https") -notcontains $uri.Scheme -or $uri.UserInfo -or $uri.Fragment) {
    throw "TimestampUrl must be a credential-free HTTP(S) URL without a fragment: $Value"
  }
  return $uri.AbsoluteUri
}

function ExistingCodeSigningCert([string]$CertSubject) {
  $now = Get-Date
  return @(Get-ChildItem Cert:\CurrentUser\My -CodeSigningCert -ErrorAction SilentlyContinue |
    Where-Object { $_.Subject -eq $CertSubject -and $_.HasPrivateKey -and $_.NotAfter -gt $now } |
    Sort-Object NotAfter -Descending)
}

if ([System.Environment]::OSVersion.Platform -ne [System.PlatformID]::Win32NT) {
  throw "This script must run on native Windows, not under WSL/Linux/macOS."
}

$RepoRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot "..\.."))
$CacheRoot = [System.IO.Path]::GetFullPath($CacheRoot)
$TimestampUrl = ValidateTimestampUrl $TimestampUrl

$certificates = @(ExistingCodeSigningCert $Subject)
if (-not $ForceNew -and $certificates.Count -gt 0) {
  $cert = $certificates[0]
  $created = $false
} else {
  $cert = New-SelfSignedCertificate `
    -Type CodeSigningCert `
    -Subject $Subject `
    -CertStoreLocation Cert:\CurrentUser\My `
    -KeyAlgorithm RSA `
    -KeyLength 3072 `
    -HashAlgorithm SHA256 `
    -KeyUsage DigitalSignature `
    -NotAfter (Get-Date).AddYears(2)
  $created = $true
}

if (-not $SkipTrust) {
  $publicCert = Join-Path $env:TEMP ("qdevbot-local-authenticode-" + [System.Guid]::NewGuid().ToString("N") + ".cer")
  try {
    Export-Certificate -Cert $cert -FilePath $publicCert | Out-Null
    Import-Certificate -FilePath $publicCert -CertStoreLocation Cert:\CurrentUser\Root | Out-Null
    Import-Certificate -FilePath $publicCert -CertStoreLocation Cert:\CurrentUser\TrustedPublisher | Out-Null
  } finally {
    Remove-Item -LiteralPath $publicCert -Force -ErrorAction SilentlyContinue
  }
}

$thumbprint = $cert.Thumbprint.ToUpperInvariant()
if (-not $NoUserEnvironment) {
  [Environment]::SetEnvironmentVariable("QDEVBOT_AUTHENTICODE_THUMBPRINT", $thumbprint, "User")
  [Environment]::SetEnvironmentVariable("QDEVBOT_AUTHENTICODE_TIMESTAMP_URL", $TimestampUrl, "User")
  [Environment]::SetEnvironmentVariable("QDEVBOT_AUTHENTICODE_PFX", $null, "User")
  [Environment]::SetEnvironmentVariable("QDEVBOT_AUTHENTICODE_PFX_PASSWORD", $null, "User")
}

$activationPath = $null
if (-not $NoActivationScript) {
  New-Item -ItemType Directory -Force -Path $CacheRoot | Out-Null
  $activationPath = Join-Path $CacheRoot "qdevbot-release-env.ps1"
  $activation = @'
$ErrorActionPreference = 'Stop'
$cache = '__CACHE_ROOT__'
$repoRoot = [System.IO.Path]::GetFullPath((Get-Location))
$nodeVersionPath = Join-Path $repoRoot '.nvmrc'
if (-not (Test-Path -LiteralPath $nodeVersionPath -PathType Leaf)) {
  throw "Run this activation script from a QDevBot repository root containing .nvmrc: $repoRoot"
}
$nodeVersion = (Get-Content -LiteralPath $nodeVersionPath -Raw).Trim()
if ($nodeVersion -notmatch '^\d+\.\d+\.\d+$') {
  throw "The active QDevBot repository does not pin an exact Node.js version: $nodeVersionPath"
}
$nodeRoot = Join-Path (Join-Path $cache 'node') "node-v$nodeVersion-win-x64"
$nodeExe = Join-Path $nodeRoot 'node.exe'
if (-not (Test-Path -LiteralPath $nodeExe -PathType Leaf)) {
  throw "Pinned Node runtime is missing: $nodeExe. Run .\desktop\windows\Invoke-LocalL3.ps1 -PrepareOnly first."
}
$observedNodeVersion = (& $nodeExe -p 'process.versions.node').Trim()
if ($LASTEXITCODE -ne 0 -or $observedNodeVersion -ne $nodeVersion) {
  throw "Pinned Node runtime is invalid: expected $nodeVersion, observed $observedNodeVersion."
}
$env:PATH = "$nodeRoot;$env:PATH"
$env:npm_config_cache = Join-Path $cache 'npm'
$env:PIP_CACHE_DIR = Join-Path $cache 'pip'
$env:PLAYWRIGHT_BROWSERS_PATH = Join-Path $cache 'playwright'
$env:QDEVBOT_SHELL_CACHE = Join-Path $cache 'shell'
$env:UV_CACHE_DIR = Join-Path $cache 'uv'
$env:QDEVBOT_MANAGED_RUNTIME_BUNDLE = Join-Path (Join-Path $cache 'managed-runtime') 'windows-x64'
$env:QDEVBOT_AUTHENTICODE_THUMBPRINT = [Environment]::GetEnvironmentVariable('QDEVBOT_AUTHENTICODE_THUMBPRINT', 'User')
$env:QDEVBOT_AUTHENTICODE_TIMESTAMP_URL = [Environment]::GetEnvironmentVariable('QDEVBOT_AUTHENTICODE_TIMESTAMP_URL', 'User')
Remove-Item Env:QDEVBOT_AUTHENTICODE_PFX -ErrorAction SilentlyContinue
Remove-Item Env:QDEVBOT_AUTHENTICODE_PFX_PASSWORD -ErrorAction SilentlyContinue
if ([string]::IsNullOrWhiteSpace($env:QDEVBOT_AUTHENTICODE_THUMBPRINT)) {
  throw 'QDEVBOT_AUTHENTICODE_THUMBPRINT is not configured in the User environment.'
}
if ([string]::IsNullOrWhiteSpace($env:QDEVBOT_AUTHENTICODE_TIMESTAMP_URL)) {
  $env:QDEVBOT_AUTHENTICODE_TIMESTAMP_URL = 'http://timestamp.digicert.com'
}
Write-Host "QDevBot release env loaded. Node=$observedNodeVersion, signing=thumbprint, timestamp=$env:QDEVBOT_AUTHENTICODE_TIMESTAMP_URL"
'@
  $activation = $activation.Replace("__CACHE_ROOT__", $CacheRoot.Replace("'", "''"))
  Set-Content -LiteralPath $activationPath -Value $activation -Encoding ASCII
}

$trustedRootCertificates = @(Get-ChildItem Cert:\CurrentUser\Root -ErrorAction SilentlyContinue | Where-Object { $_.Thumbprint -eq $thumbprint })
$trustedPublisherCertificates = @(Get-ChildItem Cert:\CurrentUser\TrustedPublisher -ErrorAction SilentlyContinue | Where-Object { $_.Thumbprint -eq $thumbprint })

[pscustomobject]@{
  created = $created
  subject = $cert.Subject
  thumbprint = $thumbprint
  notAfter = $cert.NotAfter.ToUniversalTime().ToString("o")
  timestampUrl = $TimestampUrl
  userEnvironment = (-not $NoUserEnvironment)
  activationScript = $activationPath
  trustedRootCount = $trustedRootCertificates.Count
  trustedPublisherCount = $trustedPublisherCertificates.Count
} | ConvertTo-Json -Compress
