/** Relative libpython loads in verified Mach-O bytes; never link a stdlib tree. */
export function macosPythonLibraryNames(bytes: Buffer): string[] {
  const names = new Set<string>();
  const invalid = () => { throw new Error("Fingerprinted Python Mach-O load commands are invalid."); };
  const inspect = (slice: Buffer) => {
    if (slice.length < 4 || slice.readUInt32LE(0) !== 0xfeedfacf) return;
    if (slice.length < 32) invalid();
    const count = slice.readUInt32LE(16);
    const end = 32 + slice.readUInt32LE(20);
    if (end > slice.length) invalid();
    let offset = 32;
    for (let index = 0; index < count; index++) {
      if (offset + 8 > end) invalid();
      const command = slice.readUInt32LE(offset);
      const size = slice.readUInt32LE(offset + 4);
      if (size < 8 || offset + size > end) invalid();
      // LC_LOAD_DYLIB, weak, re-export, lazy and upward dylib loads.
      if ([0xc, 0x80000018, 0x8000001f, 0x20, 0x80000023].includes(command)) {
        if (size < 24) invalid();
        const nameOffset = slice.readUInt32LE(offset + 8);
        if (nameOffset < 24 || nameOffset >= size) invalid();
        const terminator = slice.indexOf(0, offset + nameOffset);
        if (terminator < 0 || terminator >= offset + size) invalid();
        const load = slice.toString("utf8", offset + nameOffset, terminator);
        const match = load.match(/^(?:@rpath\/|@(?:executable|loader)_path\/\.\.\/lib\/)(libpython\d+(?:\.\d+)*(?:[dt])?\.dylib)$/);
        if (match) names.add(match[1]);
      }
      offset += size;
    }
    if (offset !== end) invalid();
  };

  const magic = bytes.length >= 4 ? bytes.readUInt32BE(0) : 0;
  if (magic === 0xcafebabe || magic === 0xcafebabf) {
    if (bytes.length < 8) invalid();
    const count = bytes.readUInt32BE(4);
    const wide = magic === 0xcafebabf;
    const entrySize = wide ? 32 : 20;
    const tableEnd = 8 + count * entrySize;
    if (tableEnd > bytes.length) invalid();
    for (let index = 0; index < count; index++) {
      const entry = 8 + index * entrySize;
      const offset = wide ? Number(bytes.readBigUInt64BE(entry + 8)) : bytes.readUInt32BE(entry + 8);
      const size = wide ? Number(bytes.readBigUInt64BE(entry + 16)) : bytes.readUInt32BE(entry + 12);
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(size) || offset < tableEnd || size < 32 || offset + size > bytes.length) invalid();
      inspect(bytes.subarray(offset, offset + size));
    }
  } else {
    inspect(bytes);
  }
  return [...names];
}
