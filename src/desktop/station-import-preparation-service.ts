import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parse, stringify } from "yaml";
import type { DesktopStationDriverEvidence } from "./contract.js";
import { applyPrivateMode, fsyncFile, openNoFollowSync, renameReplaceSync } from "./platform-filesystem.js";

const MODULE_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/;
const CLASS_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_DRIVER_BYTES = 512 * 1024;
const MAX_ASSET_BYTES = 128 * 1024 * 1024;

export interface DesktopImportedDriverCandidate {
  driverType: string;
  moduleName: string;
  className: string;
  sourceFileName: string;
  source: string;
  dependencies: string[];
  evidence: DesktopStationDriverEvidence;
}

export interface DesktopPreparedStationImport {
  stationYaml: string;
  driverCandidates: DesktopImportedDriverCandidate[];
  assets: Array<{ originalPath: string; frozenPath: string; sha256: string; size: number }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sha256(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex");
}

function inside(root: string, candidate: string): boolean {
  const child = relative(root, candidate);
  return child !== "" && child !== ".." && !child.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) && !isAbsolute(child);
}

function readStableFile(path: string, root: string, limit: number, label: string): Buffer {
  const resolved = resolve(path);
  if (!inside(root, resolved)) throw new Error(`${label} escapes the Station package directory.`);
  const named = lstatSync(resolved);
  if (!named.isFile() || named.isSymbolicLink() || named.size < 1 || named.size > limit) {
    throw new Error(`${label} is not a bounded regular file.`);
  }
  const descriptor = openNoFollowSync(resolved, constants.O_RDONLY);
  try {
    const opened = fstatSync(descriptor);
    const bytes = readFileSync(descriptor);
    const finished = fstatSync(descriptor);
    if (
      !opened.isFile() || opened.dev !== named.dev || opened.ino !== named.ino ||
      opened.dev !== finished.dev || opened.ino !== finished.ino ||
      opened.size !== finished.size || opened.mtimeMs !== finished.mtimeMs || opened.ctimeMs !== finished.ctimeMs
    ) throw new Error(`${label} changed while it was read.`);
    return bytes;
  } finally {
    closeSync(descriptor);
  }
}

function persistAsset(assetRoot: string, sourcePath: string, bytes: Buffer): { path: string; sha256: string } {
  const digest = sha256(bytes);
  const directory = join(assetRoot, digest);
  const target = join(directory, basename(sourcePath));
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  applyPrivateMode(directory, 0o700);
  if (existsSync(target)) {
    const existing = lstatSync(target);
    if (!existing.isFile() || existing.isSymbolicLink() || sha256(readFileSync(target)) !== digest) {
      throw new Error("A frozen Station data object is corrupt.");
    }
    applyPrivateMode(target, 0o600);
    return { path: target, sha256: digest };
  }
  const temporary = join(directory, `.${basename(sourcePath)}.${process.pid}.tmp`);
  try {
    writeFileSync(temporary, bytes, { flag: "wx", mode: 0o600 });
    applyPrivateMode(temporary, 0o600);
    fsyncFile(temporary);
    renameReplaceSync(temporary, target);
    applyPrivateMode(target, 0o600);
  } catch (error) {
    rmSync(temporary, { force: true });
    if (!existsSync(target) || sha256(readFileSync(target)) !== digest) throw error;
  }
  return { path: target, sha256: digest };
}

function inferredDependencies(source: string): string[] {
  const dependencies = new Set<string>();
  const imports = [...source.matchAll(/^\s*(?:from|import)\s+([A-Za-z_][A-Za-z0-9_]*)/gm)].map((match) => match[1]);
  for (const imported of imports) {
    if (["numpy", "pandas", "scipy"].includes(imported!)) dependencies.add(imported!);
  }
  return [...dependencies].sort();
}

/** Prepare a conventional local Station package without executing its code.
 * Driver modules are detected from instrument.type. Relative file-valued init
 * arguments are copied into a content-addressed local store and rewritten to
 * exact absolute paths, so a reviewed driver never depends on the source USB,
 * release directory, or current working directory. */
export function prepareStationImport(input: {
  sourcePath: string;
  stationYaml: string;
  assetRoot: string;
}): DesktopPreparedStationImport {
  const packageRoot = resolve(dirname(input.sourcePath));
  const parsed = parse(input.stationYaml) as unknown;
  if (!isRecord(parsed) || !isRecord(parsed.instruments)) {
    return { stationYaml: input.stationYaml, driverCandidates: [], assets: [] };
  }
  const candidates = new Map<string, DesktopImportedDriverCandidate>();
  const assets: DesktopPreparedStationImport["assets"] = [];
  for (const [instrumentName, rawInstrument] of Object.entries(parsed.instruments)) {
    if (!isRecord(rawInstrument) || typeof rawInstrument.type !== "string") continue;
    const split = rawInstrument.type.lastIndexOf(".");
    const moduleName = rawInstrument.type.slice(0, split);
    const className = rawInstrument.type.slice(split + 1);
    if (split < 1 || !MODULE_PATTERN.test(moduleName) || !CLASS_PATTERN.test(className)) continue;
    const modulePath = join(packageRoot, ...moduleName.split(".")) + ".py";
    if (existsSync(modulePath)) {
      const sourceBytes = readStableFile(modulePath, packageRoot, MAX_DRIVER_BYTES, `Driver ${rawInstrument.type}`);
      const source = sourceBytes.toString("utf8");
      if (!Buffer.from(source, "utf8").equals(sourceBytes)) throw new Error(`Driver ${rawInstrument.type} is not UTF-8 text.`);
      candidates.set(rawInstrument.type, {
        driverType: rawInstrument.type,
        moduleName,
        className,
        sourceFileName: `${moduleName}.py`,
        source,
        dependencies: inferredDependencies(source),
        evidence: {
          manufacturer: "Imported Station package",
          model: instrumentName,
          transport: "other",
          protocol: "Local QCoDeS driver",
        },
      });
    }
    if (!isRecord(rawInstrument.init)) continue;
    for (const [key, value] of Object.entries(rawInstrument.init)) {
      if (typeof value !== "string" || isAbsolute(value) || !/(?:file|path|data)/i.test(key)) continue;
      const sourceAsset = resolve(packageRoot, value);
      if (!inside(packageRoot, sourceAsset) || !existsSync(sourceAsset)) continue;
      const bytes = readStableFile(sourceAsset, packageRoot, MAX_ASSET_BYTES, `Station data file ${value}`);
      const frozen = persistAsset(input.assetRoot, sourceAsset, bytes);
      rawInstrument.init[key] = frozen.path;
      assets.push({ originalPath: value, frozenPath: frozen.path, sha256: frozen.sha256, size: bytes.length });
    }
  }
  return {
    stationYaml: stringify(parsed, { lineWidth: 0, sortMapEntries: false }),
    driverCandidates: [...candidates.values()].sort((left, right) => left.driverType.localeCompare(right.driverType)),
    assets: assets.sort((left, right) => left.originalPath.localeCompare(right.originalPath)),
  };
}
