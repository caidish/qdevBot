import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const SHA1 = /^[A-F0-9]{40}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const PE_EXTENSION = /\.(?:exe|dll|node)$/i;
const DEFAULT_TIMESTAMP_URL = "http://timestamp.digicert.com";
const WINDOWS_SANDBOX_HOST = "qdevbot-windows-sandbox-host.exe";
const WINDOWS_SANDBOX_HOST_PROVIDER = "qdevbot.windows-appcontainer-job";
const WINDOWS_SANDBOX_HOST_POLICY = "qdevbot.windows-appcontainer-job/4";

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function regularFile(path, label, maxBytes = Number.POSITIVE_INFINITY) {
  const requested = resolve(path);
  const info = lstatSync(requested);
  if (info.isSymbolicLink() || !info.isFile() || info.size > maxBytes) {
    throw new Error(`${label} must be a bounded regular non-symlink file: ${requested}`);
  }
  return realpathSync(requested);
}

function powershellExecutable(environment) {
  const systemRoot = environment.SystemRoot ?? environment.WINDIR;
  if (!systemRoot) throw new Error("SystemRoot is required to resolve Windows PowerShell.");
  return regularFile(
    join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    "Windows PowerShell",
  );
}

function signtoolExecutable(environment, configuredPath) {
  if (configuredPath) {
    if (!isAbsolute(configuredPath)) throw new Error("QDEVBOT_SIGNTOOL must be an absolute path.");
    return regularFile(configuredPath, "SignTool");
  }
  const programFiles = environment["ProgramFiles(x86)"] ?? environment.ProgramFiles;
  if (!programFiles) throw new Error("Program Files is required to resolve SignTool.");
  const binRoot = join(programFiles, "Windows Kits", "10", "bin");
  if (!existsSync(binRoot)) throw new Error(`Windows SDK SignTool directory is missing: ${binRoot}`);
  const candidates = readdirSync(binRoot)
    .filter((name) => /^\d+\.\d+\.\d+\.\d+$/.test(name))
    .sort((left, right) => right.localeCompare(left, "en-US", { numeric: true }))
    .map((version) => join(binRoot, version, "x64", "signtool.exe"));
  const selected = candidates.find((path) => existsSync(path));
  if (!selected) throw new Error(`Windows SDK x64 SignTool is missing under ${binRoot}.`);
  return regularFile(selected, "SignTool");
}

export function readAuthenticodeRequest(environment = process.env) {
  const thumbprintValue = environment.QDEVBOT_AUTHENTICODE_THUMBPRINT?.replace(/\s/g, "").toUpperCase();
  const pfxValue = environment.QDEVBOT_AUTHENTICODE_PFX;
  if (thumbprintValue && pfxValue) {
    throw new Error("Configure either QDEVBOT_AUTHENTICODE_THUMBPRINT or QDEVBOT_AUTHENTICODE_PFX, never both.");
  }
  if (!thumbprintValue && !pfxValue) {
    throw new Error("Authenticode signing requires QDEVBOT_AUTHENTICODE_THUMBPRINT or QDEVBOT_AUTHENTICODE_PFX.");
  }
  if (thumbprintValue && !SHA1.test(thumbprintValue)) {
    throw new Error("QDEVBOT_AUTHENTICODE_THUMBPRINT must be an exact SHA-1 certificate thumbprint.");
  }
  const timestampUrl = environment.QDEVBOT_AUTHENTICODE_TIMESTAMP_URL ?? DEFAULT_TIMESTAMP_URL;
  let parsedTimestamp;
  try {
    parsedTimestamp = new URL(timestampUrl);
  } catch {
    throw new Error("QDEVBOT_AUTHENTICODE_TIMESTAMP_URL must be a valid HTTP(S) URL.");
  }
  if (!["http:", "https:"].includes(parsedTimestamp.protocol) || parsedTimestamp.username || parsedTimestamp.password || parsedTimestamp.hash) {
    throw new Error("QDEVBOT_AUTHENTICODE_TIMESTAMP_URL must be a credential-free HTTP(S) URL without a fragment.");
  }
  if (pfxValue && !environment.QDEVBOT_AUTHENTICODE_PFX_PASSWORD) {
    throw new Error("QDEVBOT_AUTHENTICODE_PFX_PASSWORD is required with QDEVBOT_AUTHENTICODE_PFX.");
  }
  return {
    timestampUrl: parsedTimestamp.href,
    thumbprint: thumbprintValue ?? null,
    pfxPath: pfxValue ? regularFile(pfxValue, "Authenticode PFX", 16 * 1024 * 1024) : null,
    pfxPassword: pfxValue ? environment.QDEVBOT_AUTHENTICODE_PFX_PASSWORD : null,
  };
}

export function authenticodeIsConfigured(environment = process.env) {
  return Boolean(environment.QDEVBOT_AUTHENTICODE_THUMBPRINT || environment.QDEVBOT_AUTHENTICODE_PFX);
}

function runPowerShell(script, environment, additions = {}) {
  const directory = mkdtempSync(join(tmpdir(), "qdevbot-authenticode-"));
  const scriptPath = join(directory, "command.ps1");
  try {
    writeFileSync(scriptPath, [
      "$ErrorActionPreference = 'Stop'",
      script,
    ].join("\n"), { encoding: "utf8", mode: 0o600 });
    return execFileSync(powershellExecutable(environment), [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath,
    ], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60_000,
      env: { ...environment, ...additions },
    }).trim();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function sleepSync(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function retryCount(environment) {
  const configured = environment.QDEVBOT_AUTHENTICODE_SIGN_RETRIES ?? "4";
  if (!/^[1-9]\d*$/.test(configured)) {
    throw new Error("QDEVBOT_AUTHENTICODE_SIGN_RETRIES must be a positive integer.");
  }
  return Number(configured);
}

function execFileSyncWithRetry(command, args, options, label, attempts) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return execFileSync(command, args, options);
    } catch (error) {
      lastError = error;
      if (attempt === attempts) break;
      const delay = Math.min(15_000, 1_000 * (2 ** (attempt - 1)));
      console.warn(`[windows-authenticode] ${label} failed on attempt ${attempt}/${attempts}; retrying in ${delay} ms`);
      sleepSync(delay);
    }
  }
  throw lastError;
}

function existingSignatureEvidence(path, expectedThumbprint, environment, signtool) {
  try {
    execFileSync(signtool, ["verify", "/pa", "/all", "/v", path], {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60_000,
      env: environment,
    });
    const output = runPowerShell(String.raw`
$ErrorActionPreference = 'Stop'
$signature = Get-AuthenticodeSignature -LiteralPath $env:QDEVBOT_VERIFY_PE_PATH
[pscustomobject]@{
  status = $signature.Status.ToString()
  signer = if ($signature.SignerCertificate) { $signature.SignerCertificate.Thumbprint.ToUpperInvariant() } else { '' }
  timestamped = ($null -ne $signature.TimeStamperCertificate)
} | ConvertTo-Json -Compress
`, environment, { QDEVBOT_VERIFY_PE_PATH: path });
    const evidence = JSON.parse(output.split(/\r?\n/).at(-1));
    return evidence.status === "Valid" && evidence.signer === expectedThumbprint && evidence.timestamped === true;
  } catch {
    return false;
  }
}

function importPfx(request, environment) {
  const output = runPowerShell(String.raw`
$ErrorActionPreference = 'Stop'
$collection = New-Object Security.Cryptography.X509Certificates.X509Certificate2Collection
$flags = [Security.Cryptography.X509Certificates.X509KeyStorageFlags]::UserKeySet -bor [Security.Cryptography.X509Certificates.X509KeyStorageFlags]::PersistKeySet
$collection.Import($env:QDEVBOT_SIGN_PFX_PATH, $env:QDEVBOT_SIGN_PFX_PASSWORD, $flags)
$leaf = @($collection | Where-Object { $_.HasPrivateKey })
if ($leaf.Count -ne 1) { throw 'PFX must contain exactly one private-key leaf certificate.' }
$thumbprint = $leaf[0].Thumbprint.ToUpperInvariant()
$store = New-Object Security.Cryptography.X509Certificates.X509Store('My', [Security.Cryptography.X509Certificates.StoreLocation]::CurrentUser)
try {
  $store.Open([Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)
  $existing = @($store.Certificates | Where-Object { $_.Thumbprint.ToUpperInvariant() -eq $thumbprint })
  $existed = $existing.Count -ne 0
  if (-not $existed) { $store.Add($leaf[0]) }
  $imported = @($store.Certificates | Where-Object { $_.Thumbprint.ToUpperInvariant() -eq $thumbprint })
  if ($imported.Count -ne 1 -or -not $imported[0].HasPrivateKey) { throw 'PFX import identity mismatch.' }
} finally {
  $store.Close()
}
[pscustomobject]@{ thumbprint = $thumbprint; imported = (-not $existed) } | ConvertTo-Json -Compress
`, environment, {
    QDEVBOT_SIGN_PFX_PATH: request.pfxPath,
    QDEVBOT_SIGN_PFX_PASSWORD: request.pfxPassword,
  });
  const result = JSON.parse(output.split(/\r?\n/).at(-1));
  if (!SHA1.test(result.thumbprint ?? "") || typeof result.imported !== "boolean") {
    throw new Error("PFX import did not report an exact certificate identity.");
  }
  return result;
}

function certificateEvidence(thumbprint, environment) {
  const output = runPowerShell(String.raw`
$ErrorActionPreference = 'Stop'
$thumbprint = $env:QDEVBOT_SIGN_CERTIFICATE_THUMBPRINT
$store = New-Object Security.Cryptography.X509Certificates.X509Store('My', [Security.Cryptography.X509Certificates.StoreLocation]::CurrentUser)
$store.Open([Security.Cryptography.X509Certificates.OpenFlags]::ReadOnly)
try {
$matches = @($store.Certificates | Where-Object { $_.Thumbprint.ToUpperInvariant() -eq $thumbprint })
if ($matches.Count -ne 1) { throw 'Authenticode certificate must resolve to exactly one CurrentUser/My certificate.' }
$cert = $matches[0]
if (-not $cert.HasPrivateKey) { throw 'Authenticode certificate has no accessible private key.' }
$now = [DateTime]::UtcNow
if ($cert.NotBefore.ToUniversalTime() -gt $now -or $cert.NotAfter.ToUniversalTime() -le $now) { throw 'Authenticode certificate is not currently valid.' }
$codeSigning = $false
foreach ($extension in $cert.Extensions) {
  if ($extension.Oid.Value -ne '2.5.29.37') { continue }
  foreach ($usage in $extension.EnhancedKeyUsages) {
    if ($usage.Value -eq '1.3.6.1.5.5.7.3.3') { $codeSigning = $true }
  }
}
if (-not $codeSigning) { throw 'Authenticode certificate lacks the Code Signing EKU.' }
[pscustomobject]@{
  thumbprint = $cert.Thumbprint.ToUpperInvariant()
  subject = $cert.Subject
  notAfter = $cert.NotAfter.ToUniversalTime().ToString('o')
} | ConvertTo-Json -Compress
} finally {
  $store.Close()
}
`, environment, { QDEVBOT_SIGN_CERTIFICATE_THUMBPRINT: thumbprint });
  const result = JSON.parse(output.split(/\r?\n/).at(-1));
  if (result.thumbprint !== thumbprint || typeof result.subject !== "string" || !Number.isFinite(Date.parse(result.notAfter))) {
    throw new Error("Authenticode certificate preflight returned invalid evidence.");
  }
  return result;
}

function removeImportedCertificate(thumbprint, environment) {
  runPowerShell(String.raw`
$ErrorActionPreference = 'Stop'
$store = New-Object Security.Cryptography.X509Certificates.X509Store('My', [Security.Cryptography.X509Certificates.StoreLocation]::CurrentUser)
try {
  $store.Open([Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)
  $matches = @($store.Certificates | Where-Object { $_.Thumbprint.ToUpperInvariant() -eq $env:QDEVBOT_SIGN_CERTIFICATE_THUMBPRINT })
  if ($matches.Count -ne 1) { throw 'Imported Authenticode certificate is missing or ambiguous during cleanup.' }
  $store.Remove($matches[0])
} finally {
  $store.Close()
}
`, environment, { QDEVBOT_SIGN_CERTIFICATE_THUMBPRINT: thumbprint });
}

export function attestWindowsAuthenticodeHost(options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") throw new Error(`Authenticode host attestation requires Windows (this host: ${platform}).`);
  const environment = options.environment ?? process.env;
  const powershell = powershellExecutable(environment);
  const signtool = signtoolExecutable(environment, options.signtoolPath ?? environment.QDEVBOT_SIGNTOOL);
  const output = runPowerShell(String.raw`
$ErrorActionPreference = 'Stop'
$store = New-Object Security.Cryptography.X509Certificates.X509Store('My', [Security.Cryptography.X509Certificates.StoreLocation]::CurrentUser)
try {
  $store.Open([Security.Cryptography.X509Certificates.OpenFlags]::ReadOnly)
  [pscustomobject]@{ provider = 'X509Store'; accessible = $true; certificateCount = $store.Certificates.Count } | ConvertTo-Json -Compress
} finally {
  $store.Close()
}
`, environment);
  const store = JSON.parse(output.split(/\r?\n/).at(-1));
  if (store.provider !== "X509Store" || store.accessible !== true || !Number.isSafeInteger(store.certificateCount) || store.certificateCount < 0) {
    throw new Error("Windows certificate-store preflight returned invalid evidence.");
  }
  return {
    schemaVersion: 1,
    status: "available",
    certificateStore: "CurrentUser/My",
    powershellSha256: sha256File(powershell),
    signtoolSha256: sha256File(signtool),
  };
}

export function preflightWindowsAuthenticode(options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") throw new Error(`Authenticode preflight requires Windows (this host: ${platform}).`);
  const environment = options.environment ?? process.env;
  const request = readAuthenticodeRequest(environment);
  const powershell = powershellExecutable(environment);
  const signtool = signtoolExecutable(environment, options.signtoolPath ?? environment.QDEVBOT_SIGNTOOL);
  const signingEnvironment = { ...environment };
  delete signingEnvironment.QDEVBOT_AUTHENTICODE_PFX_PASSWORD;
  let imported = false;
  let thumbprint = request.thumbprint;
  try {
    if (request.pfxPath) {
      const result = importPfx(request, environment);
      thumbprint = result.thumbprint;
      imported = result.imported;
    }
    if (!thumbprint) throw new Error("Authenticode certificate identity is unavailable after preflight.");
    const certificate = certificateEvidence(thumbprint, signingEnvironment);
    return {
      schemaVersion: 1,
      status: "available",
      certificateStore: "CurrentUser/My",
      timestampUrl: request.timestampUrl,
      certificate,
      powershellSha256: sha256File(powershell),
      signtoolSha256: sha256File(signtool),
    };
  } finally {
    if (imported && thumbprint) removeImportedCertificate(thumbprint, signingEnvironment);
  }
}

function peFiles(appPath) {
  const root = realpathSync(resolve(appPath));
  if (!statSync(root).isDirectory()) throw new Error(`Windows application path must be a directory: ${root}`);
  const files = [];
  const visit = (directory) => {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name);
      const info = lstatSync(path);
      if (info.isSymbolicLink()) throw new Error(`Windows application contains a symbolic link: ${relative(root, path)}`);
      if (info.isDirectory()) visit(path);
      else if (info.isFile() && PE_EXTENSION.test(name)) files.push(path);
    }
  };
  visit(root);
  if (files.length === 0) throw new Error("Windows application contains no PE files to sign.");
  return { root, files };
}

function verifyWindowsFiles(application, expectedThumbprint, options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") throw new Error(`Authenticode verification requires Windows (this host: ${platform}).`);
  if (!SHA1.test(expectedThumbprint ?? "")) throw new Error("Authenticode verification requires one exact signer thumbprint.");
  const environment = options.environment ?? process.env;
  const signtool = signtoolExecutable(environment, options.signtoolPath ?? environment.QDEVBOT_SIGNTOOL);
  for (const path of application.files) {
    execFileSync(signtool, ["verify", "/pa", "/all", "/v", path], {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60_000,
      env: environment,
    });
    const output = runPowerShell(String.raw`
$ErrorActionPreference = 'Stop'
$signature = Get-AuthenticodeSignature -LiteralPath $env:QDEVBOT_VERIFY_PE_PATH
[pscustomobject]@{
  status = $signature.Status.ToString()
  signer = if ($signature.SignerCertificate) { $signature.SignerCertificate.Thumbprint.ToUpperInvariant() } else { '' }
  timestamped = ($null -ne $signature.TimeStamperCertificate)
} | ConvertTo-Json -Compress
`, environment, { QDEVBOT_VERIFY_PE_PATH: path });
    const evidence = JSON.parse(output.split(/\r?\n/).at(-1));
    if (evidence.status !== "Valid" || evidence.signer !== expectedThumbprint || evidence.timestamped !== true) {
      throw new Error(`Authenticode verification did not prove the expected timestamped signer: ${path}`);
    }
  }
  const hashes = application.files.map((path) => [relative(application.root, path).split(sep).join("/"), sha256File(path)]);
  return {
    schemaVersion: 1,
    status: "verified",
    signerThumbprint: expectedThumbprint,
    signedFileCount: hashes.length,
    signedFilesSha256: createHash("sha256").update(JSON.stringify(hashes)).digest("hex"),
    signtoolSha256: sha256File(signtool),
  };
}

export function verifyWindowsApplicationSignatures(appPath, expectedThumbprint, options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") throw new Error(`Authenticode verification requires Windows (this host: ${platform}).`);
  return verifyWindowsFiles(peFiles(appPath), expectedThumbprint, options);
}

export function verifyWindowsExecutableSignature(path, expectedThumbprint, options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") throw new Error(`Authenticode verification requires Windows (this host: ${platform}).`);
  const executable = regularFile(path, "Windows executable");
  if (!PE_EXTENSION.test(executable)) throw new Error(`Windows executable is not a PE verification target: ${executable}`);
  return verifyWindowsFiles({ root: dirname(executable), files: [executable] }, expectedThumbprint, options);
}

export function signWindowsApplication(appPath, options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") throw new Error(`Authenticode signing requires Windows (this host: ${platform}).`);
  const application = peFiles(appPath);
  return signWindowsFiles(application, options);
}

export function refreshWindowsSandboxHostAttestation(executablePath) {
  return validateWindowsSandboxHostAttestation(executablePath, true);
}

export function verifyWindowsSandboxHostAttestation(executablePath) {
  return validateWindowsSandboxHostAttestation(executablePath, false);
}

function validateWindowsSandboxHostAttestation(executablePath, refresh) {
  const executable = regularFile(executablePath, "Windows sandbox host executable");
  if (basename(executable).toLowerCase() !== WINDOWS_SANDBOX_HOST) return null;
  const attestationPath = regularFile(`${executable}.attestation.json`, "Windows sandbox host attestation", 4096);
  let attestation;
  try {
    attestation = JSON.parse(readFileSync(attestationPath, "utf8"));
  } catch (error) {
    throw new Error(`Windows sandbox host attestation is invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (
    attestation?.schemaVersion !== 1
    || attestation.providerId !== WINDOWS_SANDBOX_HOST_PROVIDER
    || attestation.policyRevision !== WINDOWS_SANDBOX_HOST_POLICY
    || !SHA256.test(attestation.sourceSha256 ?? "")
    || !SHA256.test(attestation.executableSha256 ?? "")
  ) throw new Error("Windows sandbox host attestation identity is invalid.");

  const executableSha256 = sha256File(executable);
  const stale = attestation.executableSha256 !== executableSha256;
  if (stale && !refresh) {
    throw new Error("Windows sandbox host attestation does not match the signed executable.");
  }
  if (stale) {
    writeFileSync(attestationPath, `${JSON.stringify({ ...attestation, executableSha256 }, null, 2)}\n`, "utf8");
  }
  return {
    executable,
    attestationPath,
    executableSha256,
    refreshed: stale,
  };
}

function refreshWindowsSandboxHostAttestations(application) {
  return application.files
    .filter((path) => basename(path).toLowerCase() === WINDOWS_SANDBOX_HOST)
    .map((path) => refreshWindowsSandboxHostAttestation(path));
}

function signWindowsFiles(application, options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") throw new Error(`Authenticode signing requires Windows (this host: ${platform}).`);
  const environment = options.environment ?? process.env;
  const request = readAuthenticodeRequest(environment);
  const signtool = signtoolExecutable(environment, options.signtoolPath ?? environment.QDEVBOT_SIGNTOOL);
  const signingEnvironment = { ...environment };
  delete signingEnvironment.QDEVBOT_AUTHENTICODE_PFX_PASSWORD;
  const attempts = retryCount(environment);
  let imported = false;
  let thumbprint = request.thumbprint;
  try {
    if (request.pfxPath) {
      const result = importPfx(request, environment);
      thumbprint = result.thumbprint;
      imported = result.imported;
    }
    if (!thumbprint) throw new Error("Authenticode certificate identity is unavailable after preflight.");
    const certificate = certificateEvidence(thumbprint, signingEnvironment);
    for (const path of application.files) {
      if (existingSignatureEvidence(path, thumbprint, signingEnvironment, signtool)) {
        console.log(`[windows-authenticode] already signed: ${relative(application.root, path).split(sep).join("/")}`);
        continue;
      }
      execFileSyncWithRetry(signtool, [
        "sign", "/fd", "SHA256", "/td", "SHA256", "/tr", request.timestampUrl,
        "/sha1", thumbprint, "/s", "My", path,
      ], { stdio: "inherit", timeout: 5 * 60_000, env: signingEnvironment }, `sign ${path}`, attempts);
      execFileSyncWithRetry(signtool, ["verify", "/pa", "/all", "/v", path], {
        stdio: "inherit",
        timeout: 60_000,
        env: signingEnvironment,
      }, `verify ${path}`, attempts);
    }
    refreshWindowsSandboxHostAttestations(application);
    const hashes = application.files.map((path) => [relative(application.root, path).split(sep).join("/"), sha256File(path)]);
    return {
      schemaVersion: 1,
      status: "verified",
      digestAlgorithm: "sha256",
      timestampProtocol: "rfc3161",
      timestampUrl: request.timestampUrl,
      certificate,
      signedFileCount: hashes.length,
      signedFilesSha256: createHash("sha256").update(JSON.stringify(hashes)).digest("hex"),
      signtoolSha256: sha256File(signtool),
    };
  } finally {
    if (imported && thumbprint) removeImportedCertificate(thumbprint, signingEnvironment);
  }
}

export function signWindowsExecutable(path, options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") throw new Error(`Authenticode signing requires Windows (this host: ${platform}).`);
  const executable = regularFile(path, "Windows executable");
  if (!PE_EXTENSION.test(executable)) throw new Error(`Windows executable is not a PE signing target: ${executable}`);
  return signWindowsFiles({ root: dirname(executable), files: [executable] }, options);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const args = process.argv.slice(2);
    if (args.length === 1 && args[0] === "--preflight") {
      const result = preflightWindowsAuthenticode();
      console.log("[windows-authenticode] preflight ok");
      console.log(`[windows-authenticode] certificate: ${result.certificate.thumbprint}`);
      console.log(`[windows-authenticode] timestamp:   ${result.timestampUrl}`);
      console.log(`[windows-authenticode] signtool:    ${result.signtoolSha256}`);
    } else if (args.length === 2 && args[0] === "--app") {
      const result = signWindowsApplication(args[1]);
      console.log(`[windows-authenticode] verified ${result.signedFileCount} PE signature(s)`);
      console.log(`[windows-authenticode] certificate: ${result.certificate.thumbprint}`);
    } else {
      throw new Error("Usage: windows-authenticode.mjs --preflight | --app <packaged-app-directory>");
    }
  } catch (error) {
    console.error(`[windows-authenticode] FAILED: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
