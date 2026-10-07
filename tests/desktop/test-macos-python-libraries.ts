import { describe, expect, it } from "vitest";
import { macosPythonLibraryNames } from "../../src/desktop/macos-python-libraries.js";

function macho(loads: Array<[string, number]>): Buffer {
  const commands = loads.map(([name, kind]) => {
    const command = Buffer.alloc((24 + Buffer.byteLength(name) + 1 + 7) & ~7);
    command.writeUInt32LE(kind, 0);
    command.writeUInt32LE(command.length, 4);
    command.writeUInt32LE(24, 8);
    command.write(name, 24);
    return command;
  });
  const header = Buffer.alloc(32);
  header.writeUInt32LE(0xfeedfacf, 0);
  header.writeUInt32LE(commands.length, 16);
  header.writeUInt32LE(commands.reduce((size, command) => size + command.length, 0), 20);
  return Buffer.concat([header, ...commands]);
}

describe("verified Mac Python library loads", () => {
  it("finds only relative libpython dylib loads, including weak loads", () => {
    expect(macosPythonLibraryNames(macho([
      ["@rpath/libpython3.12.dylib", 0xc],
      ["@loader_path/../lib/libpython3.13t.dylib", 0x80000018],
      ["@executable_path/../lib/libpython3.12.dylib", 0xc],
      ["/usr/lib/libSystem.B.dylib", 0xc],
    ]))).toEqual(["libpython3.12.dylib", "libpython3.13t.dylib"]);
  });

  it("does not infer a shared library from strings or non-load commands", () => {
    const staticPython = macho([["/usr/lib/libSystem.B.dylib", 0xc]]);
    expect(macosPythonLibraryNames(Buffer.concat([staticPython, Buffer.from("@rpath/libpython3.12.dylib\0")]))).toEqual([]);
    expect(macosPythonLibraryNames(macho([["@rpath/libpython3.12.dylib", 0xd]]))).toEqual([]);
    expect(macosPythonLibraryNames(Buffer.from("#!/usr/bin/python3\n"))).toEqual([]);
  });

  it("never turns absolute or traversing load paths into worker links", () => {
    expect(macosPythonLibraryNames(macho([
      ["/selected/lib/libpython3.12.dylib", 0xc],
      ["@rpath/../libpython3.12.dylib", 0xc],
      ["@rpath/libpython3.12.dylib/../../python3.12", 0xc],
    ]))).toEqual([]);
  });

  it.each([false, true])("reads libpython loads across universal Mach-O slices (fat64=%s)", (wide) => {
    const slices = [macho([["/usr/lib/libSystem.B.dylib", 0xc]]), macho([["@rpath/libpython3.12.dylib", 0xc]])];
    const entrySize = wide ? 32 : 20;
    const table = Buffer.alloc(8 + 2 * entrySize);
    table.writeUInt32BE(wide ? 0xcafebabf : 0xcafebabe, 0);
    table.writeUInt32BE(2, 4);
    let offset = table.length;
    slices.forEach((slice, index) => {
      const entry = 8 + index * entrySize;
      if (wide) {
        table.writeBigUInt64BE(BigInt(offset), entry + 8);
        table.writeBigUInt64BE(BigInt(slice.length), entry + 16);
      } else {
        table.writeUInt32BE(offset, entry + 8);
        table.writeUInt32BE(slice.length, entry + 12);
      }
      offset += slice.length;
    });
    expect(macosPythonLibraryNames(Buffer.concat([table, ...slices]))).toEqual(["libpython3.12.dylib"]);
  });

  it("rejects truncated or malformed load commands and universal tables", () => {
    const valid = macho([["@rpath/libpython3.12.dylib", 0xc]]);
    expect(() => macosPythonLibraryNames(valid.subarray(0, valid.length - 1))).toThrow(/load commands are invalid/);
    const malformed = Buffer.from(valid);
    malformed.writeUInt32LE(0, 36);
    expect(() => macosPythonLibraryNames(malformed)).toThrow(/load commands are invalid/);
    const fat = Buffer.alloc(8);
    fat.writeUInt32BE(0xcafebabe, 0);
    fat.writeUInt32BE(1, 4);
    expect(() => macosPythonLibraryNames(fat)).toThrow(/load commands are invalid/);
  });
});
