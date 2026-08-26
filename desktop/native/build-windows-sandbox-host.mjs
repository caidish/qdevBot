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
const CSC_CANDIDATES = [
  "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe",
  "C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe",
];

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function buildWindowsSandboxHost() {
  if (process.platform !== "win32") return null;
  const compiler = CSC_CANDIDATES.find(existsSync);
  if (!compiler) throw new Error("The Windows sandbox host requires the in-box .NET Framework C# compiler.");
  mkdirSync(OUTPUT_DIRECTORY, { recursive: true });
  execFileSync(compiler, [
    "/nologo",
    "/optimize+",
    "/target:exe",
    "/platform:x64",
    `/out:${OUTPUT}`,
    SOURCE,
  ], { stdio: "pipe" });
  const evidence = {
    schemaVersion: 1,
    providerId: "qdevbot.windows-appcontainer-job",
    policyRevision: "qdevbot.windows-appcontainer-job/1",
    sourceSha256: sha256(SOURCE),
    executableSha256: sha256(OUTPUT),
  };
  writeFileSync(ATTESTATION, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
  return { output: OUTPUT, attestation: ATTESTATION, evidence };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = buildWindowsSandboxHost();
    if (result) console.log(`[windows-sandbox-host] ${result.evidence.executableSha256}`);
  } catch (error) {
    console.error(`[windows-sandbox-host] FAILED: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
