import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");
const SOURCE = join(HERE, "windows-sandbox-host.cs");
const OUTPUT_DIRECTORY = join(REPO_ROOT, "dist", "desktop");
const OUTPUT = join(OUTPUT_DIRECTORY, "qdevbot-windows-sandbox-host.exe");
const ATTESTATION = `${OUTPUT}.attestation.json`;
const PROVIDER_ID = "qdevbot.windows-appcontainer-job";
const POLICY_REVISION = "qdevbot.windows-appcontainer-job/3";
const CSC_CANDIDATES = [
  "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe",
  "C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe",
];

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function readReusableBuild(source, output, attestation) {
  if (!existsSync(output) || !existsSync(attestation)) return null;
  try {
    const sourceSha256 = sha256(source);
    const evidence = JSON.parse(readFileSync(attestation, "utf8"));
    if (
      evidence.schemaVersion !== 1
      || evidence.providerId !== PROVIDER_ID
      || evidence.policyRevision !== POLICY_REVISION
      || evidence.sourceSha256 !== sourceSha256
      || evidence.executableSha256 !== sha256(output)
    ) {
      return null;
    }
    return evidence;
  } catch {
    return null;
  }
}

export function buildWindowsSandboxHost(options = {}) {
  if ((options.platform ?? process.platform) !== "win32") return null;
  const source = options.source ?? SOURCE;
  const output = options.output ?? OUTPUT;
  const attestation = options.attestation ?? `${output}.attestation.json`;
  const reusable = readReusableBuild(source, output, attestation);
  if (reusable) return { output, attestation, evidence: reusable, reused: true };

  const compiler = (options.compilerCandidates ?? CSC_CANDIDATES).find(existsSync);
  if (!compiler) throw new Error("The Windows sandbox host requires the in-box .NET Framework C# compiler.");
  mkdirSync(dirname(output), { recursive: true });
  (options.execFileSync ?? execFileSync)(compiler, [
    "/nologo",
    "/optimize+",
    "/target:exe",
    "/platform:x64",
    `/out:${output}`,
    source,
  ], { stdio: "pipe" });
  const evidence = {
    schemaVersion: 1,
    providerId: PROVIDER_ID,
    policyRevision: POLICY_REVISION,
    sourceSha256: sha256(source),
    executableSha256: sha256(output),
  };
  writeFileSync(attestation, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
  return { output, attestation, evidence, reused: false };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = buildWindowsSandboxHost();
    if (result) console.log(`[windows-sandbox-host] ${result.reused ? "reused " : ""}${result.evidence.executableSha256}`);
  } catch (error) {
    console.error(`[windows-sandbox-host] FAILED: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
