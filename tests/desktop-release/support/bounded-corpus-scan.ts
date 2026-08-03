import {
  closeSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  readlinkSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { gunzipSync, inflateRawSync } from "node:zlib";

const KIB = 1024;
const MIB = 1024 * KIB;
const GIB = 1024 * MIB;

export interface CorpusPattern {
  id: string;
  value: RegExp | string | Buffer;
}

export interface CorpusScanBounds {
  maxArchiveDepth: number;
  maxEntries: number;
  maxFileBytes: number;
  maxPhysicalBytes: number;
  maxExpandedBytes: number;
  maxSingleExpandedEntryBytes: number;
  scanOverlapBytes: number;
}

export interface CorpusMatch {
  pattern: string;
  physicalPath: string;
  virtualPath: string;
}

export interface CorpusSymlink {
  path: string;
  relativePath: string;
  target: string;
  escaping: boolean;
}

export interface CorpusArchiveSymlink {
  physicalPath: string;
  virtualPath: string;
  target: string;
  escaping: boolean;
}

export interface CorpusScanResult {
  matches: CorpusMatch[];
  symlinks: CorpusSymlink[];
  archiveSymlinks: CorpusArchiveSymlink[];
  socketPaths: string[];
  decodedPaths: string[];
  filesScanned: number;
  entriesScanned: number;
  physicalBytesScanned: number;
  expandedBytesScanned: number;
}

export const DEFAULT_CORPUS_SCAN_BOUNDS: Readonly<CorpusScanBounds> = Object.freeze({
  maxArchiveDepth: 4,
  maxEntries: 100_000,
  maxFileBytes: 768 * MIB,
  maxPhysicalBytes: 8 * GIB,
  maxExpandedBytes: GIB,
  maxSingleExpandedEntryBytes: 256 * MIB,
  scanOverlapBytes: 64 * KIB,
});

interface ScanState {
  readonly root: string;
  readonly rootIsDirectory: boolean;
  readonly patterns: readonly CorpusPattern[];
  readonly bounds: CorpusScanBounds;
  readonly matches: Map<string, CorpusMatch>;
  readonly symlinks: CorpusSymlink[];
  readonly archiveSymlinks: CorpusArchiveSymlink[];
  readonly socketPaths: Set<string>;
  readonly decodedPaths: Set<string>;
  entriesScanned: number;
  filesScanned: number;
  physicalBytesScanned: number;
  expandedBytesScanned: number;
}

interface ZipEntry {
  name: string;
  nameBytes: Buffer;
  flags: number;
  method: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  directory: boolean;
}

interface LocalZipSizes {
  compressedSize: number;
  uncompressedSize: number;
  zip64: boolean;
}

const CRC32_TABLE = Uint32Array.from({ length: 256 }, (_, byte) => {
  let value = byte;
  for (let bit = 0; bit < 8; bit += 1) value = (value & 1) !== 0 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
  return value >>> 0;
});

function crc32(bytes: Buffer): number {
  let value = 0xffffffff;
  for (const byte of bytes) value = CRC32_TABLE[(value ^ byte) & 0xff] ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}

function fail(path: string, detail: string): never {
  throw new Error(`Bounded corpus scan refused ${path}: ${detail}`);
}

function displayPhysicalPath(state: ScanState, path: string): string {
  if (!state.rootIsDirectory) return basename(path);
  return relative(state.root, path) || basename(path);
}

function safeVirtualName(name: string): string {
  const safe = name.replace(/[\0-\x1f\\]/g, "_").slice(0, 4 * KIB);
  return safe || "unnamed-entry";
}

function countEntry(state: ScanState, path: string): void {
  state.entriesScanned += 1;
  if (state.entriesScanned > state.bounds.maxEntries) {
    fail(path, `entry count exceeds ${state.bounds.maxEntries}`);
  }
}

function addExpandedBytes(state: ScanState, path: string, byteLength: number): void {
  if (byteLength > state.bounds.maxSingleExpandedEntryBytes) {
    fail(path, `expanded entry is ${byteLength} bytes; limit is ${state.bounds.maxSingleExpandedEntryBytes}`);
  }
  state.expandedBytesScanned += byteLength;
  if (state.expandedBytesScanned > state.bounds.maxExpandedBytes) {
    fail(path, `total expanded bytes exceed ${state.bounds.maxExpandedBytes}`);
  }
}

function patternMatches(pattern: CorpusPattern, bytes: Buffer, cachedText: { value?: string }): boolean {
  if (Buffer.isBuffer(pattern.value)) return bytes.includes(pattern.value);
  if (typeof pattern.value === "string") return bytes.includes(Buffer.from(pattern.value));
  cachedText.value ??= bytes.toString("utf8");
  const expression = new RegExp(pattern.value.source, pattern.value.flags.replace(/[gy]/g, ""));
  return expression.test(cachedText.value);
}

function collectMatches(state: ScanState, bytes: Buffer, physicalPath: string, virtualPath: string): void {
  const text: { value?: string } = {};
  for (const pattern of state.patterns) {
    if (!patternMatches(pattern, bytes, text)) continue;
    const key = `${pattern.id}\0${physicalPath}\0${virtualPath}`;
    state.matches.set(key, { pattern: pattern.id, physicalPath, virtualPath });
  }
}

function scanPhysicalBytes(state: ScanState, path: string, virtualPath: string): Buffer {
  const status = lstatSync(path);
  if (status.size > state.bounds.maxFileBytes) {
    fail(path, `file is ${status.size} bytes; per-file limit is ${state.bounds.maxFileBytes}`);
  }
  state.physicalBytesScanned += status.size;
  if (state.physicalBytesScanned > state.bounds.maxPhysicalBytes) {
    fail(path, `total physical bytes exceed ${state.bounds.maxPhysicalBytes}`);
  }

  const descriptor = openSync(path, "r");
  const chunk = Buffer.allocUnsafe(64 * KIB);
  let carry = Buffer.alloc(0);
  let header = Buffer.alloc(0);
  try {
    for (;;) {
      const count = readSync(descriptor, chunk, 0, chunk.length, null);
      if (count === 0) break;
      const current = chunk.subarray(0, count);
      if (header.length < 512) header = Buffer.concat([header, current]).subarray(0, 512);
      const searchable = Buffer.concat([carry, current]);
      collectMatches(state, searchable, path, virtualPath);
      carry = searchable.subarray(Math.max(0, searchable.length - state.bounds.scanOverlapBytes));
    }
  } finally {
    closeSync(descriptor);
  }
  return header;
}

function isGzip(bytes: Buffer): boolean {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

function isZip(bytes: Buffer): boolean {
  if (bytes.length < 4) return false;
  const signature = bytes.readUInt32LE(0);
  return signature === 0x04034b50 || signature === 0x06054b50;
}

function tarOctal(bytes: Buffer, path: string): number {
  if (bytes.length > 0 && (bytes[0] & 0x80) !== 0) fail(path, "base-256 TAR sizes are unsupported");
  const text = bytes.toString("ascii").replace(/\0.*$/s, "").trim();
  if (text === "") return 0;
  if (!/^[0-7]+$/.test(text)) fail(path, `invalid TAR octal value ${JSON.stringify(text)}`);
  const value = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(value)) fail(path, "TAR size is not a safe integer");
  return value;
}

function isTar(bytes: Buffer): boolean {
  if (bytes.length < 512) return false;
  if (bytes.subarray(0, 512).every((value) => value === 0)) return false;
  const storedText = bytes.subarray(148, 156).toString("ascii").replace(/\0.*$/s, "").trim();
  if (!/^[0-7]+$/.test(storedText)) return false;
  const stored = Number.parseInt(storedText, 8);
  let checksum = 0;
  for (let index = 0; index < 512; index += 1) {
    checksum += index >= 148 && index < 156 ? 0x20 : bytes[index];
  }
  return checksum === stored;
}

function consumeDecoded(
  state: ScanState,
  bytes: Buffer,
  physicalPath: string,
  virtualPath: string,
  depth: number,
): void {
  addExpandedBytes(state, virtualPath, bytes.length);
  state.decodedPaths.add(virtualPath);
  collectMatches(state, bytes, physicalPath, virtualPath);
  decodeArchive(state, bytes, physicalPath, virtualPath, depth);
}

function decodeGzip(state: ScanState, bytes: Buffer, physicalPath: string, virtualPath: string, depth: number): void {
  const remaining = Math.min(
    state.bounds.maxSingleExpandedEntryBytes,
    state.bounds.maxExpandedBytes - state.expandedBytesScanned,
  );
  if (remaining <= 0) fail(virtualPath, "no expanded-byte budget remains for GZIP payload");
  let decoded: Buffer;
  try {
    decoded = gunzipSync(bytes, { maxOutputLength: remaining });
  } catch (error) {
    fail(virtualPath, `GZIP decode failed within bounds: ${error instanceof Error ? error.message : String(error)}`);
  }
  consumeDecoded(state, decoded, physicalPath, `${virtualPath}!gzip`, depth + 1);
}

function locateZipEnd(bytes: Buffer, path: string): number {
  const minimum = Math.max(0, bytes.length - (0xffff + 22));
  for (let offset = bytes.length - 22; offset >= minimum; offset -= 1) {
    if (bytes.readUInt32LE(offset) === 0x06054b50) return offset;
  }
  fail(path, "ZIP end-of-central-directory record is absent");
}

function zipEntries(bytes: Buffer, path: string): ZipEntry[] {
  const eocd = locateZipEnd(bytes, path);
  if (bytes.readUInt16LE(eocd + 4) !== 0 || bytes.readUInt16LE(eocd + 6) !== 0) {
    fail(path, "multi-disk ZIP archives are unsupported");
  }
  if (bytes.readUInt16LE(eocd + 8) !== bytes.readUInt16LE(eocd + 10)) {
    fail(path, "ZIP entry counts differ across disk and archive records");
  }
  const entryCount = bytes.readUInt16LE(eocd + 10);
  const centralSize = bytes.readUInt32LE(eocd + 12);
  const centralOffset = bytes.readUInt32LE(eocd + 16);
  const commentLength = bytes.readUInt16LE(eocd + 20);
  if (eocd + 22 + commentLength !== bytes.length) fail(path, "ZIP has unaccounted data after its end record");
  if (entryCount === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    fail(path, "ZIP64 archives are unsupported");
  }
  if (centralOffset + centralSize !== eocd) fail(path, "ZIP central directory does not end at its end record");
  const output: ZipEntry[] = [];
  let offset = centralOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (offset + 46 > bytes.length || bytes.readUInt32LE(offset) !== 0x02014b50) {
      fail(path, `ZIP central entry ${index} is malformed`);
    }
    const flags = bytes.readUInt16LE(offset + 8);
    const method = bytes.readUInt16LE(offset + 10);
    const checksum = bytes.readUInt32LE(offset + 16);
    const compressedSize = bytes.readUInt32LE(offset + 20);
    const uncompressedSize = bytes.readUInt32LE(offset + 24);
    const nameLength = bytes.readUInt16LE(offset + 28);
    const extraLength = bytes.readUInt16LE(offset + 30);
    const commentLength = bytes.readUInt16LE(offset + 32);
    const localHeaderOffset = bytes.readUInt32LE(offset + 42);
    const end = offset + 46 + nameLength + extraLength + commentLength;
    if ([compressedSize, uncompressedSize, localHeaderOffset].includes(0xffffffff)) fail(path, "ZIP64 entry is unsupported");
    if (end > bytes.length) fail(path, `ZIP central entry ${index} escapes the archive`);
    const nameBytes = Buffer.from(bytes.subarray(offset + 46, offset + 46 + nameLength));
    const name = nameBytes.toString((flags & 0x800) !== 0 ? "utf8" : "latin1");
    output.push({
      name,
      nameBytes,
      flags,
      method,
      crc32: checksum,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      directory: name.endsWith("/"),
    });
    offset = end;
  }
  if (offset !== centralOffset + centralSize) fail(path, "ZIP central-directory size does not match its entries");
  return output;
}

function zipUInt64(bytes: Buffer, offset: number, path: string): number {
  if (offset + 8 > bytes.length) fail(path, "ZIP64 value escapes its extra field");
  const value = bytes.readBigUInt64LE(offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) fail(path, "ZIP64 value is not a safe integer");
  return Number(value);
}

function localZipSizes(
  extra: Buffer,
  compressedSize: number,
  uncompressedSize: number,
  path: string,
): LocalZipSizes {
  let offset = 0;
  let zip64: Buffer | null = null;
  while (offset < extra.length) {
    if (offset + 4 > extra.length) fail(path, "ZIP local extra-field header is truncated");
    const identifier = extra.readUInt16LE(offset);
    const size = extra.readUInt16LE(offset + 2);
    const end = offset + 4 + size;
    if (end > extra.length) fail(path, "ZIP local extra field escapes its header");
    if (identifier === 0x0001) {
      if (zip64 !== null) fail(path, "ZIP local header has duplicate ZIP64 extra fields");
      zip64 = extra.subarray(offset + 4, end);
    }
    offset = end;
  }

  const compressedPlaceholder = compressedSize === 0xffffffff;
  const uncompressedPlaceholder = uncompressedSize === 0xffffffff;
  const expectedZip64Bytes = (Number(uncompressedPlaceholder) + Number(compressedPlaceholder)) * 8;
  if (expectedZip64Bytes === 0) {
    if (zip64 !== null) {
      if (zip64.length !== 16) fail(path, "ZIP local ZIP64 extra field has unexpected structural values");
      const zip64Uncompressed = zipUInt64(zip64, 0, path);
      const zip64Compressed = zipUInt64(zip64, 8, path);
      if (zip64Compressed !== compressedSize || zip64Uncompressed !== uncompressedSize) {
        fail(path, "ZIP local ZIP64 sizes differ from ordinary local sizes");
      }
    }
    return { compressedSize, uncompressedSize, zip64: false };
  }
  if (zip64 === null) fail(path, "ZIP local ZIP64 size placeholders have no ZIP64 extra field");
  if (zip64.length !== expectedZip64Bytes) fail(path, "ZIP local ZIP64 extra field has unexpected structural values");
  let zip64Offset = 0;
  const resolvedUncompressed = uncompressedPlaceholder
    ? zipUInt64(zip64, zip64Offset, path)
    : uncompressedSize;
  if (uncompressedPlaceholder) zip64Offset += 8;
  const resolvedCompressed = compressedPlaceholder
    ? zipUInt64(zip64, zip64Offset, path)
    : compressedSize;
  return { compressedSize: resolvedCompressed, uncompressedSize: resolvedUncompressed, zip64: true };
}

function zipDataDescriptorEnd(
  bytes: Buffer,
  offset: number,
  entry: ZipEntry,
  zip64: boolean,
  path: string,
): number {
  const candidates: number[] = [];
  for (const signed of [false, true]) {
    let cursor = offset;
    if (signed) {
      if (cursor + 4 > bytes.length || bytes.readUInt32LE(cursor) !== 0x08074b50) continue;
      cursor += 4;
    }
    const sizeBytes = zip64 ? 16 : 8;
    if (cursor + 4 + sizeBytes > bytes.length) continue;
    const checksum = bytes.readUInt32LE(cursor);
    cursor += 4;
    const compressedSize = zip64 ? zipUInt64(bytes, cursor, path) : bytes.readUInt32LE(cursor);
    cursor += zip64 ? 8 : 4;
    const uncompressedSize = zip64 ? zipUInt64(bytes, cursor, path) : bytes.readUInt32LE(cursor);
    cursor += zip64 ? 8 : 4;
    if (
      checksum === entry.crc32
      && compressedSize === entry.compressedSize
      && uncompressedSize === entry.uncompressedSize
    ) candidates.push(cursor);
  }
  const unique = [...new Set(candidates)];
  if (unique.length !== 1) fail(path, `ZIP entry ${entry.name} has no single exact data descriptor`);
  return unique[0];
}

function decodeZip(state: ScanState, bytes: Buffer, physicalPath: string, virtualPath: string, depth: number): void {
  const coveredLocalRanges: Array<{ start: number; end: number }> = [];
  for (const entry of zipEntries(bytes, virtualPath)) {
    countEntry(state, `${virtualPath}!zip/${entry.name}`);
    if ((entry.flags & 0x1) !== 0) fail(virtualPath, `encrypted ZIP entry ${entry.name} cannot be scanned`);
    if (entry.uncompressedSize > state.bounds.maxSingleExpandedEntryBytes) {
      fail(virtualPath, `ZIP entry ${entry.name} declares ${entry.uncompressedSize} expanded bytes`);
    }
    const offset = entry.localHeaderOffset;
    if (offset + 30 > bytes.length || bytes.readUInt32LE(offset) !== 0x04034b50) {
      fail(virtualPath, `ZIP entry ${entry.name} has no valid local header`);
    }
    const localFlags = bytes.readUInt16LE(offset + 6);
    const localMethod = bytes.readUInt16LE(offset + 8);
    const localChecksum = bytes.readUInt32LE(offset + 14);
    const localCompressedSize = bytes.readUInt32LE(offset + 18);
    const localUncompressedSize = bytes.readUInt32LE(offset + 22);
    const nameLength = bytes.readUInt16LE(offset + 26);
    const extraLength = bytes.readUInt16LE(offset + 28);
    const headerEnd = offset + 30 + nameLength + extraLength;
    if (headerEnd > bytes.length) fail(virtualPath, `ZIP entry ${entry.name} local header escapes the archive`);
    const localName = bytes.subarray(offset + 30, offset + 30 + nameLength);
    const localExtra = bytes.subarray(offset + 30 + nameLength, headerEnd);
    const resolvedLocalSizes = localZipSizes(
      localExtra,
      localCompressedSize,
      localUncompressedSize,
      `${virtualPath}!zip/${entry.name}`,
    );
    const hasDescriptor = (entry.flags & 0x8) !== 0;
    if (localFlags !== entry.flags) fail(virtualPath, `ZIP entry ${entry.name} local flags differ from central flags`);
    if (localMethod !== entry.method) fail(virtualPath, `ZIP entry ${entry.name} local method differs from central method`);
    if (hasDescriptor ? localChecksum !== 0 && localChecksum !== entry.crc32 : localChecksum !== entry.crc32) {
      fail(virtualPath, `ZIP entry ${entry.name} local CRC32 differs from central CRC32`);
    }
    const localSizesMatch = resolvedLocalSizes.compressedSize === entry.compressedSize
      && resolvedLocalSizes.uncompressedSize === entry.uncompressedSize;
    const descriptorSizesDeferred = hasDescriptor
      && !resolvedLocalSizes.zip64
      && resolvedLocalSizes.compressedSize === 0
      && resolvedLocalSizes.uncompressedSize === 0;
    if (!localSizesMatch && !descriptorSizesDeferred) {
      fail(virtualPath, `ZIP entry ${entry.name} local sizes differ from central sizes`);
    }
    if (!localName.equals(entry.nameBytes)) fail(virtualPath, `ZIP entry ${entry.name} local name differs from central name`);
    const dataStart = headerEnd;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > bytes.length) fail(virtualPath, `ZIP entry ${entry.name} data escapes the archive`);
    const localEnd = hasDescriptor
      ? zipDataDescriptorEnd(bytes, dataEnd, entry, resolvedLocalSizes.zip64, virtualPath)
      : dataEnd;
    coveredLocalRanges.push({ start: offset, end: localEnd });
    const compressed = bytes.subarray(dataStart, dataEnd);
    let decoded: Buffer;
    if (entry.directory && (entry.compressedSize !== 0 || entry.uncompressedSize !== 0)) {
      fail(virtualPath, `ZIP directory entry ${entry.name} has data`);
    }
    if (entry.method === 0) {
      if (entry.compressedSize !== entry.uncompressedSize) fail(virtualPath, `stored ZIP entry ${entry.name} has inconsistent sizes`);
      if (entry.uncompressedSize > state.bounds.maxExpandedBytes - state.expandedBytesScanned) {
        fail(virtualPath, `ZIP entry ${entry.name} exceeds the remaining expanded-byte budget`);
      }
      decoded = Buffer.from(compressed);
    } else if (entry.method === 8) {
      const remaining = Math.min(
        state.bounds.maxSingleExpandedEntryBytes,
        state.bounds.maxExpandedBytes - state.expandedBytesScanned,
      );
      if (remaining <= 0) fail(virtualPath, `no expanded-byte budget remains for ZIP entry ${entry.name}`);
      try {
        decoded = inflateRawSync(compressed, { maxOutputLength: remaining });
      } catch (error) {
        fail(virtualPath, `ZIP entry ${entry.name} inflate failed within bounds: ${error instanceof Error ? error.message : String(error)}`);
      }
    } else {
      fail(virtualPath, `ZIP entry ${entry.name} uses unsupported compression method ${entry.method}`);
    }
    if (decoded.length !== entry.uncompressedSize) fail(virtualPath, `ZIP entry ${entry.name} expanded-size mismatch`);
    if (crc32(decoded) !== entry.crc32) fail(virtualPath, `ZIP entry ${entry.name} CRC32 mismatch`);
    if (entry.directory) continue;
    consumeDecoded(state, decoded, physicalPath, `${virtualPath}!zip/${safeVirtualName(entry.name)}`, depth + 1);
  }
  const eocd = locateZipEnd(bytes, virtualPath);
  const centralOffset = bytes.readUInt32LE(eocd + 16);
  coveredLocalRanges.sort((left, right) => left.start - right.start);
  let expectedOffset = 0;
  for (const range of coveredLocalRanges) {
    if (range.start !== expectedOffset || range.end < range.start) {
      fail(virtualPath, "ZIP local entries overlap or leave unaccounted bytes before the central directory");
    }
    expectedOffset = range.end;
  }
  if (expectedOffset !== centralOffset) fail(virtualPath, "ZIP local entries leave unaccounted bytes before the central directory");
}

function tarName(header: Buffer): string {
  const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/s, "");
  const prefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/s, "");
  return prefix ? `${prefix}/${name}` : name;
}

function tarLinkName(header: Buffer): string {
  return header.subarray(157, 257).toString("utf8").replace(/\0.*$/s, "");
}

function tarSymlinkEscapes(name: string, target: string): boolean {
  if (target.startsWith("/")) return true;
  let depth = name.split("/").filter((segment) => segment !== "" && segment !== ".").length - 1;
  for (const segment of target.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (depth === 0) return true;
      depth -= 1;
    } else {
      depth += 1;
    }
  }
  return false;
}

function tarMetadata(
  state: ScanState,
  bytes: Buffer,
  physicalPath: string,
  virtualPath: string,
): void {
  addExpandedBytes(state, virtualPath, bytes.length);
  state.decodedPaths.add(virtualPath);
  collectMatches(state, bytes, physicalPath, virtualPath);
}

function parsePax(state: ScanState, bytes: Buffer, path: string): Map<string, string> {
  const attributes = new Map<string, string>();
  let offset = 0;
  while (offset < bytes.length) {
    const separator = bytes.indexOf(0x20, offset);
    if (separator < 0) fail(path, "PAX record has no length separator");
    const lengthText = bytes.subarray(offset, separator).toString("ascii");
    if (!/^[1-9]\d*$/.test(lengthText)) fail(path, `invalid PAX record length ${JSON.stringify(lengthText)}`);
    const length = Number(lengthText);
    if (!Number.isSafeInteger(length) || length <= separator - offset + 3) fail(path, "invalid PAX record size");
    const end = offset + length;
    if (end > bytes.length || bytes[end - 1] !== 0x0a) fail(path, "PAX record escapes its entry or lacks newline");
    const equals = bytes.indexOf(0x3d, separator + 1);
    if (equals < 0 || equals >= end - 1) fail(path, "PAX record has no key/value separator");
    const key = bytes.subarray(separator + 1, equals).toString("utf8");
    if (!/^[A-Za-z0-9_.-]+$/.test(key)) fail(path, `invalid PAX key ${JSON.stringify(key)}`);
    countEntry(state, `${path}#pax-record`);
    const value = bytes.subarray(equals + 1, end - 1).toString("utf8");
    if ((key === "path" || key === "linkpath") && (Buffer.byteLength(value) > 4 * KIB || value.includes("\0"))) {
      fail(path, `PAX ${key} is invalid or exceeds 4096 bytes`);
    }
    attributes.set(key, value);
    offset = end;
  }
  return attributes;
}

function gnuLongName(bytes: Buffer, path: string): string {
  const value = bytes.toString("utf8").replace(/\0.*$/s, "").replace(/\n$/, "");
  if (value.length === 0 || Buffer.byteLength(value) > 4 * KIB) fail(path, "GNU long name is empty or exceeds 4096 bytes");
  return value;
}

function decodeTar(state: ScanState, bytes: Buffer, physicalPath: string, virtualPath: string, depth: number): void {
  let offset = 0;
  let pendingPath: string | null = null;
  const entryTypes = new Map<string, string>();
  const hardlinks: Array<{ name: string; target: string }> = [];
  const validateHardlinks = (): void => {
    for (const hardlink of hardlinks) {
      const targetType = entryTypes.get(hardlink.target);
      if (targetType !== "\0" && targetType !== "0" && targetType !== "7") {
        fail(virtualPath, `TAR hardlink entry ${hardlink.name} does not reference one exact regular archive entry: ${hardlink.target}`);
      }
    }
  };
  while (offset + 512 <= bytes.length) {
    const header = bytes.subarray(offset, offset + 512);
    if (header.every((value) => value === 0)) {
      if (pendingPath !== null) fail(virtualPath, "TAR path metadata has no following entry");
      if (bytes.length - offset < 1024 || !bytes.subarray(offset).every((value) => value === 0)) {
        fail(virtualPath, "TAR end marker is incomplete or followed by unaccounted data");
      }
      validateHardlinks();
      return;
    }
    if (!isTar(header)) fail(virtualPath, `invalid TAR header at byte ${offset}`);
    const headerName = tarName(header);
    const name = pendingPath ?? headerName;
    const size = tarOctal(header.subarray(124, 136), `${virtualPath}!tar/${name}`);
    const type = String.fromCharCode(header[156] || 0);
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > bytes.length) fail(virtualPath, `TAR entry ${name} escapes the archive`);
    countEntry(state, `${virtualPath}!tar/${name}`);
    const payload = bytes.subarray(dataStart, dataEnd);
    if (type === "x" || type === "g") {
      if (size > state.bounds.maxSingleExpandedEntryBytes || size > state.bounds.maxExpandedBytes - state.expandedBytesScanned) {
        fail(virtualPath, `TAR entry ${name} exceeds the remaining expanded-byte bounds`);
      }
      tarMetadata(state, payload, physicalPath, `${virtualPath}!tar/${safeVirtualName(headerName)}`);
      const attributes = parsePax(state, payload, `${virtualPath}!tar/${headerName}`);
      const structuralKey = [...attributes.keys()].find((key) => (
        key === "size" || key === "linkpath" || key === "SCHILY.realsize" || key.startsWith("GNU.sparse")
      ));
      if (structuralKey) fail(virtualPath, `PAX structural attribute ${structuralKey} is unsupported`);
      if (type === "g" && attributes.has("path")) {
        fail(virtualPath, "global PAX path attributes are unsupported");
      }
      if (type === "x" && attributes.has("path")) pendingPath = attributes.get("path")!;
    } else if (type === "L") {
      if (size > state.bounds.maxSingleExpandedEntryBytes || size > state.bounds.maxExpandedBytes - state.expandedBytesScanned) {
        fail(virtualPath, `GNU long-name entry ${headerName} exceeds the remaining expanded-byte bounds`);
      }
      tarMetadata(state, payload, physicalPath, `${virtualPath}!tar/${safeVirtualName(headerName)}`);
      pendingPath = gnuLongName(payload, `${virtualPath}!tar/${headerName}`);
    } else if (type === "1") {
      if (size !== 0) fail(virtualPath, `TAR hardlink entry ${name} unexpectedly has data`);
      const target = tarLinkName(header);
      if (!target || Buffer.byteLength(target) > 100 || target.includes("\0")) {
        fail(virtualPath, `TAR hardlink entry ${name} has an invalid target`);
      }
      entryTypes.set(name, type);
      hardlinks.push({ name, target });
      pendingPath = null;
    } else if (type === "2") {
      if (size !== 0) fail(virtualPath, `TAR symlink entry ${name} unexpectedly has data`);
      const target = tarLinkName(header);
      if (!target || Buffer.byteLength(target) > 100 || target.includes("\0")) {
        fail(virtualPath, `TAR symlink entry ${name} has an invalid target`);
      }
      state.archiveSymlinks.push({
        physicalPath,
        virtualPath: `${virtualPath}!tar/${safeVirtualName(name)}`,
        target,
        escaping: tarSymlinkEscapes(name, target),
      });
      entryTypes.set(name, type);
      pendingPath = null;
    } else if (type === "K" || type === "3" || type === "4" || type === "6" || type === "S" || type === "V") {
      fail(virtualPath, `unsupported TAR special entry type ${JSON.stringify(type)} at ${name}`);
    } else if (type === "5") {
      if (size !== 0) fail(virtualPath, `TAR directory entry ${name} unexpectedly has data`);
      entryTypes.set(name, type);
      pendingPath = null;
    } else if (type === "\0" || type === "0" || type === "7") {
      if (size > state.bounds.maxSingleExpandedEntryBytes || size > state.bounds.maxExpandedBytes - state.expandedBytesScanned) {
        fail(virtualPath, `TAR entry ${name} exceeds the remaining expanded-byte bounds`);
      }
      consumeDecoded(
        state,
        Buffer.from(payload),
        physicalPath,
        `${virtualPath}!tar/${safeVirtualName(name)}`,
        depth + 1,
      );
      entryTypes.set(name, type);
      pendingPath = null;
    } else {
      fail(virtualPath, `unknown TAR entry type ${JSON.stringify(type)} at ${name}`);
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  if (pendingPath !== null) fail(virtualPath, "TAR path metadata has no following entry");
  if (offset !== bytes.length) fail(virtualPath, "TAR trailing data is not block-aligned");
  fail(virtualPath, "TAR archive has no two-block end marker");
}

function decodeArchive(state: ScanState, bytes: Buffer, physicalPath: string, virtualPath: string, depth: number): void {
  const archive = isGzip(bytes) || isZip(bytes) || isTar(bytes);
  if (!archive) return;
  if (depth >= state.bounds.maxArchiveDepth) {
    fail(virtualPath, `nested archive depth exceeds ${state.bounds.maxArchiveDepth}`);
  }
  if (isGzip(bytes)) decodeGzip(state, bytes, physicalPath, virtualPath, depth);
  else if (isZip(bytes)) decodeZip(state, bytes, physicalPath, virtualPath, depth);
  else decodeTar(state, bytes, physicalPath, virtualPath, depth);
}

function visitPhysical(state: ScanState, path: string): void {
  countEntry(state, path);
  const status = lstatSync(path);
  if (status.isSymbolicLink()) {
    const unresolvedTarget = resolve(dirname(path), readlinkSync(path));
    let target = unresolvedTarget;
    try {
      target = realpathSync(unresolvedTarget);
    } catch {
      // A dangling link has no bytes to scan, but its lexical target still participates in escape reporting.
    }
    const boundary = state.rootIsDirectory ? state.root : dirname(state.root);
    const back = relative(boundary, target);
    state.symlinks.push({
      path,
      relativePath: relative(boundary, path),
      target,
      escaping: back === ".." || back.startsWith(`..${sep}`) || isAbsolute(back),
    });
    return;
  }
  if (status.isDirectory()) {
    for (const name of readdirSync(path).sort()) visitPhysical(state, join(path, name));
    return;
  }
  if (status.isSocket()) {
    state.socketPaths.add(displayPhysicalPath(state, path));
    return;
  }
  if (!status.isFile()) fail(path, "unsupported filesystem entry type");
  state.filesScanned += 1;
  const virtualPath = displayPhysicalPath(state, path);
  const header = scanPhysicalBytes(state, path, virtualPath);
  if (isGzip(header) || isZip(header) || isTar(header)) {
    decodeArchive(state, readFileSync(path), path, virtualPath, 0);
  }
}

export function scanBoundedCorpus(
  root: string,
  patterns: readonly CorpusPattern[],
  overrides: Partial<CorpusScanBounds> = {},
): CorpusScanResult {
  if (patterns.length === 0) throw new Error("Bounded corpus scan requires at least one pattern");
  const canonicalRoot = realpathSync(root);
  const rootIsDirectory = lstatSync(canonicalRoot).isDirectory();
  const bounds = { ...DEFAULT_CORPUS_SCAN_BOUNDS, ...overrides };
  for (const [name, value] of Object.entries(bounds)) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`Invalid bounded corpus scan limit ${name}: ${value}`);
  }
  const state: ScanState = {
    root: canonicalRoot,
    rootIsDirectory,
    patterns,
    bounds,
    matches: new Map(),
    symlinks: [],
    archiveSymlinks: [],
    socketPaths: new Set(),
    decodedPaths: new Set(),
    entriesScanned: 0,
    filesScanned: 0,
    physicalBytesScanned: 0,
    expandedBytesScanned: 0,
  };
  visitPhysical(state, canonicalRoot);
  return {
    matches: [...state.matches.values()].sort((left, right) => (
      left.virtualPath.localeCompare(right.virtualPath) || left.pattern.localeCompare(right.pattern)
    )),
    symlinks: state.symlinks.sort((left, right) => left.relativePath.localeCompare(right.relativePath)),
    archiveSymlinks: state.archiveSymlinks.sort((left, right) => left.virtualPath.localeCompare(right.virtualPath)),
    socketPaths: [...state.socketPaths].sort(),
    decodedPaths: [...state.decodedPaths].sort(),
    filesScanned: state.filesScanned,
    entriesScanned: state.entriesScanned,
    physicalBytesScanned: state.physicalBytesScanned,
    expandedBytesScanned: state.expandedBytesScanned,
  };
}
