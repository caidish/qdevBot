import koffi from "koffi";

const FILE_LIST_DIRECTORY = 0x0001;
const FILE_READ_DATA = 0x0001;
const FILE_TRAVERSE = 0x0020;
const FILE_READ_ATTRIBUTES = 0x0080;
const READ_CONTROL = 0x00020000;
const SYNCHRONIZE = 0x00100000;
const FILE_ALL_ACCESS = 0x001f01ff;
const FILE_SHARE_READ = 0x00000001;
const FILE_SHARE_WRITE = 0x00000002;
const FILE_SHARE_DELETE = 0x00000004;
const OPEN_EXISTING = 3;
const FILE_ATTRIBUTE_DIRECTORY = 0x00000010;
const FILE_ATTRIBUTE_NORMAL = 0x00000080;
const FILE_ATTRIBUTE_REPARSE_POINT = 0x00000400;
const FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;
const FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;
const FILE_OPEN = 1;
const FILE_CREATE = 2;
const FILE_SYNCHRONOUS_IO_NONALERT = 0x00000020;
const FILE_NON_DIRECTORY_FILE = 0x00000040;
const FILE_OPEN_REPARSE_POINT = 0x00200000;
const OBJ_CASE_INSENSITIVE = 0x00000040;
const FILE_BASIC_INFO_CLASS = 0;
const FILE_STANDARD_INFO_CLASS = 1;
const FILE_ATTRIBUTE_TAG_INFO_CLASS = 9;
const FILE_ID_INFO_CLASS = 18;
const FILE_RENAME_INFORMATION_CLASS = 10;
const FILE_DISPOSITION_INFORMATION_CLASS = 13;
const LOCKFILE_EXCLUSIVE_LOCK = 0x00000002;
const FILE_BEGIN = 0;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_PATH_NOT_FOUND = 3;
const ERROR_FILE_EXISTS = 80;
const ERROR_ALREADY_EXISTS = 183;

const UnicodeString = koffi.struct("QDevBotWindowsUnicodeString", {
  Length: "uint16_t",
  MaximumLength: "uint16_t",
  Buffer: "void *",
});
const ObjectAttributes = koffi.struct("QDevBotWindowsObjectAttributes", {
  Length: "uint32_t",
  RootDirectory: "void *",
  ObjectName: koffi.pointer(UnicodeString),
  Attributes: "uint32_t",
  SecurityDescriptor: "void *",
  SecurityQualityOfService: "void *",
});
const IoStatusBlock = koffi.struct("QDevBotWindowsIoStatusBlock", {
  StatusOrPointer: "intptr_t",
  Information: "uintptr_t",
});
const Overlapped = koffi.struct("QDevBotWindowsOverlapped", {
  Internal: "uintptr_t",
  InternalHigh: "uintptr_t",
  Pointer: "void *",
  hEvent: "void *",
});

interface WindowsHandleApi {
  createFile(
    path: string,
    desiredAccess: number,
    shareMode: number,
    securityAttributes: null,
    creationDisposition: number,
    flagsAndAttributes: number,
    templateFile: null,
  ): unknown;
  closeHandle(handle: unknown): boolean;
  getLastError(): number;
  getFileInformationByHandleEx(handle: unknown, informationClass: number, output: Buffer, outputLength: number): boolean;
  readFile(handle: unknown, output: Buffer, bytesToRead: number, bytesRead: Array<number | null>, overlapped: null): boolean;
  writeFile(handle: unknown, input: Buffer, bytesToWrite: number, bytesWritten: Array<number | null>, overlapped: null): boolean;
  flushFileBuffers(handle: unknown): boolean;
  setFilePointerEx(handle: unknown, distance: bigint, newPosition: Array<bigint | null>, moveMethod: number): boolean;
  setEndOfFile(handle: unknown): boolean;
  lockFileEx(
    handle: unknown,
    flags: number,
    reserved: number,
    bytesLow: number,
    bytesHigh: number,
    overlapped: Record<string, unknown>,
  ): boolean;
  ntCreateFile(
    output: unknown[],
    desiredAccess: number,
    objectAttributes: Record<string, unknown>,
    ioStatusBlock: Record<string, unknown>,
    allocationSize: null,
    fileAttributes: number,
    shareAccess: number,
    createDisposition: number,
    createOptions: number,
    eaBuffer: null,
    eaLength: number,
  ): number;
  ntSetInformationFile(
    handle: unknown,
    ioStatusBlock: Record<string, unknown>,
    information: Buffer,
    informationLength: number,
    informationClass: number,
  ): number;
  rtlNtStatusToDosError(status: number): number;
}

export interface WindowsHandleStatus {
  readonly identity: string;
  readonly size: number;
  readonly numberOfLinks: number;
  readonly creationTime: bigint;
  readonly lastWriteTime: bigint;
  readonly changeTime: bigint;
  readonly attributes: number;
  readonly directory: boolean;
  readonly reparsePoint: boolean;
}

let nativeApi: WindowsHandleApi | null = null;

function getNativeApi(): WindowsHandleApi {
  if (process.platform !== "win32") throw new Error("Windows handle filesystem operations are unavailable on this platform.");
  if (nativeApi) return nativeApi;
  const kernel32 = koffi.load("kernel32.dll");
  const ntdll = koffi.load("ntdll.dll");
  nativeApi = {
    createFile: kernel32.func("void * __stdcall CreateFileW(const char16_t *, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *)") as WindowsHandleApi["createFile"],
    closeHandle: kernel32.func("bool __stdcall CloseHandle(void *)") as WindowsHandleApi["closeHandle"],
    getLastError: kernel32.func("uint32_t __stdcall GetLastError(void)") as WindowsHandleApi["getLastError"],
    getFileInformationByHandleEx: kernel32.func("bool __stdcall GetFileInformationByHandleEx(void *, uint32_t, _Out_ void *, uint32_t)") as WindowsHandleApi["getFileInformationByHandleEx"],
    readFile: kernel32.func("bool __stdcall ReadFile(void *, _Out_ void *, uint32_t, _Out_ uint32_t *, void *)") as WindowsHandleApi["readFile"],
    writeFile: kernel32.func("bool __stdcall WriteFile(void *, const void *, uint32_t, _Out_ uint32_t *, void *)") as WindowsHandleApi["writeFile"],
    flushFileBuffers: kernel32.func("bool __stdcall FlushFileBuffers(void *)") as WindowsHandleApi["flushFileBuffers"],
    setFilePointerEx: kernel32.func("bool __stdcall SetFilePointerEx(void *, int64_t, _Out_ int64_t *, uint32_t)") as WindowsHandleApi["setFilePointerEx"],
    setEndOfFile: kernel32.func("bool __stdcall SetEndOfFile(void *)") as WindowsHandleApi["setEndOfFile"],
    lockFileEx: kernel32.func("bool __stdcall LockFileEx(void *, uint32_t, uint32_t, uint32_t, uint32_t, _Inout_ QDevBotWindowsOverlapped *)") as WindowsHandleApi["lockFileEx"],
    ntCreateFile: ntdll.func("int32_t __stdcall NtCreateFile(_Out_ void **, uint32_t, _In_ QDevBotWindowsObjectAttributes *, _Out_ QDevBotWindowsIoStatusBlock *, int64_t *, uint32_t, uint32_t, uint32_t, uint32_t, void *, uint32_t)") as WindowsHandleApi["ntCreateFile"],
    ntSetInformationFile: ntdll.func("int32_t __stdcall NtSetInformationFile(void *, _Out_ QDevBotWindowsIoStatusBlock *, const void *, uint32_t, uint32_t)") as WindowsHandleApi["ntSetInformationFile"],
    rtlNtStatusToDosError: ntdll.func("uint32_t __stdcall RtlNtStatusToDosError(int32_t)") as WindowsHandleApi["rtlNtStatusToDosError"],
  };
  return nativeApi;
}

function invalidHandle(handle: unknown): boolean {
  if (handle === null || handle === undefined) return true;
  const bits = koffi.sizeof("void *") * 8;
  return koffi.address(handle) === BigInt.asUintN(bits, -1n);
}

function closeNativeHandle(handle: unknown): void {
  const api = getNativeApi();
  if (!api.closeHandle(handle)) throw new Error(`CloseHandle failed with Windows error ${api.getLastError()}.`);
}

function windowsError(label: string, error: number): Error {
  return new Error(`${label} failed with Windows error ${error}.`);
}

function statusAsNumber(value: bigint, label: string): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`${label} exceeds the supported safe integer range.`);
  return Number(value);
}

function readHandleStatus(handle: unknown): WindowsHandleStatus {
  const api = getNativeApi();
  const basic = Buffer.alloc(40);
  const standard = Buffer.alloc(24);
  const tag = Buffer.alloc(8);
  const id = Buffer.alloc(24);
  for (const [informationClass, output, label] of [
    [FILE_BASIC_INFO_CLASS, basic, "FileBasicInfo"],
    [FILE_STANDARD_INFO_CLASS, standard, "FileStandardInfo"],
    [FILE_ATTRIBUTE_TAG_INFO_CLASS, tag, "FileAttributeTagInfo"],
    [FILE_ID_INFO_CLASS, id, "FileIdInfo"],
  ] as const) {
    if (!api.getFileInformationByHandleEx(handle, informationClass, output, output.length)) {
      throw windowsError(`GetFileInformationByHandleEx(${label})`, api.getLastError());
    }
  }
  const attributes = tag.readUInt32LE(0);
  return {
    identity: id.toString("hex"),
    size: statusAsNumber(standard.readBigInt64LE(8), "Windows file size"),
    numberOfLinks: standard.readUInt32LE(16),
    creationTime: basic.readBigInt64LE(0),
    lastWriteTime: basic.readBigInt64LE(16),
    changeTime: basic.readBigInt64LE(24),
    attributes,
    directory: standard.readUInt8(21) !== 0 || (attributes & FILE_ATTRIBUTE_DIRECTORY) !== 0,
    reparsePoint: (attributes & FILE_ATTRIBUTE_REPARSE_POINT) !== 0,
  };
}

function validateChildName(name: string): void {
  const encodedLength = Buffer.byteLength(name, "utf16le");
  const stem = name.split(".", 1)[0];
  if (
    !name || name === "." || name === ".." || encodedLength > 65_532 ||
    /[\\/\0:<>"|?*]/.test(name) || /[. ]$/.test(name) || /[\u0001-\u001f]/.test(name) ||
    /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(stem!)
  ) throw new Error("Windows relative file name is invalid or unsafe.");
}

function ntName(name: string): { encoded: Buffer; unicode: unknown } {
  validateChildName(name);
  // NtCreateFile expects MaximumLength to leave room for a terminator even
  // though UNICODE_STRING.Length itself excludes it.
  const encoded = Buffer.from(`${name}\0`, "utf16le");
  const unicode = koffi.alloc(UnicodeString, 1);
  koffi.encode(unicode, UnicodeString, {
    Length: encoded.length - 2,
    MaximumLength: encoded.length,
    Buffer: encoded,
  });
  return { encoded, unicode };
}

function sameStableStatus(left: WindowsHandleStatus, right: WindowsHandleStatus): boolean {
  return left.identity === right.identity && left.size === right.size && left.numberOfLinks === right.numberOfLinks &&
    left.creationTime === right.creationTime && left.lastWriteTime === right.lastWriteTime &&
    left.changeTime === right.changeTime && left.attributes === right.attributes &&
    left.directory === right.directory && left.reparsePoint === right.reparsePoint;
}

export function sameWindowsStableStatus(left: WindowsHandleStatus, right: WindowsHandleStatus): boolean {
  return sameStableStatus(left, right);
}

export class WindowsFileHandle {
  private handle: unknown | null;

  constructor(
    private readonly parent: WindowsPinnedDirectory,
    handle: unknown,
  ) {
    this.handle = handle;
  }

  private requireHandle(): unknown {
    if (this.handle === null) throw new Error("Windows file handle is closed.");
    return this.handle;
  }

  status(): WindowsHandleStatus {
    return readHandleStatus(this.requireHandle());
  }

  assertUnchanged(expected: WindowsHandleStatus): void {
    if (!sameStableStatus(readHandleStatus(this.requireHandle()), expected)) {
      throw new Error("Windows file changed after it was pinned.");
    }
  }

  withNativeHandle<T>(operation: (handle: unknown) => T): T {
    return operation(this.requireHandle());
  }

  readBytes(maxBytes: number): Buffer {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error("Windows file read limit is invalid.");
    const handle = this.requireHandle();
    const api = getNativeApi();
    const before = readHandleStatus(handle);
    if (before.directory || before.reparsePoint || before.size > maxBytes) throw new Error("Windows file handle is not a safe bounded regular file.");
    const newPosition: Array<bigint | null> = [null];
    if (!api.setFilePointerEx(handle, 0n, newPosition, FILE_BEGIN)) {
      throw windowsError("SetFilePointerEx", api.getLastError());
    }
    const output = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < output.length) {
      const bytesRead: Array<number | null> = [0];
      const chunk = output.subarray(offset);
      if (!api.readFile(handle, chunk, chunk.length, bytesRead, null)) throw windowsError("ReadFile", api.getLastError());
      const count = bytesRead[0];
      if (typeof count !== "number" || count < 1 || count > chunk.length) throw new Error("Windows file changed while it was being read.");
      offset += count;
    }
    const after = readHandleStatus(handle);
    if (!sameStableStatus(before, after)) throw new Error("Windows file changed while it was being read.");
    return output;
  }

  replaceContents(contents: Buffer | string): void {
    const handle = this.requireHandle();
    const api = getNativeApi();
    const bytes = typeof contents === "string" ? Buffer.from(contents, "utf8") : contents;
    const newPosition: Array<bigint | null> = [null];
    if (!api.setFilePointerEx(handle, 0n, newPosition, FILE_BEGIN)) throw windowsError("SetFilePointerEx", api.getLastError());
    if (!api.setEndOfFile(handle)) throw windowsError("SetEndOfFile", api.getLastError());
    let offset = 0;
    while (offset < bytes.length) {
      const bytesWritten: Array<number | null> = [0];
      const chunk = bytes.subarray(offset);
      if (!api.writeFile(handle, chunk, chunk.length, bytesWritten, null)) throw windowsError("WriteFile", api.getLastError());
      const count = bytesWritten[0];
      if (typeof count !== "number" || count < 1 || count > chunk.length) throw new Error("WriteFile made no forward progress.");
      offset += count;
    }
    if (!api.flushFileBuffers(handle)) throw windowsError("FlushFileBuffers", api.getLastError());
    const status = readHandleStatus(handle);
    if (status.size !== bytes.length || status.directory || status.reparsePoint) {
      throw new Error("Windows file changed while it was being written.");
    }
  }

  lockExclusive(): void {
    const api = getNativeApi();
    const overlapped = { Internal: 0n, InternalHigh: 0n, Pointer: null, hEvent: null };
    if (!api.lockFileEx(this.requireHandle(), LOCKFILE_EXCLUSIVE_LOCK, 0, 0xffffffff, 0xffffffff, overlapped)) {
      throw windowsError("LockFileEx", api.getLastError());
    }
  }

  rename(targetName: string, replaceExisting: boolean): boolean {
    validateChildName(targetName);
    const handle = this.requireHandle();
    const api = getNativeApi();
    this.parent.assertUnchanged();
    const before = readHandleStatus(handle);
    const encoded = Buffer.from(targetName, "utf16le");
    // FILE_RENAME_INFORMATION is 24 bytes on x64; FileName starts at offset 20.
    const information = Buffer.alloc(24 + encoded.length);
    information.writeUInt8(replaceExisting ? 1 : 0, 0);
    information.writeBigUInt64LE(koffi.address(this.parent.nativeHandle()), 8);
    information.writeUInt32LE(encoded.length, 16);
    encoded.copy(information, 20);
    const ioStatusBlock: Record<string, unknown> = {};
    const status = api.ntSetInformationFile(
      handle,
      ioStatusBlock,
      information,
      information.length,
      FILE_RENAME_INFORMATION_CLASS,
    );
    if (status < 0) {
      const error = api.rtlNtStatusToDosError(status);
      if (!replaceExisting && (error === ERROR_FILE_EXISTS || error === ERROR_ALREADY_EXISTS)) return false;
      throw windowsError("NtSetInformationFile(FileRenameInformation)", error);
    }
    this.parent.assertUnchanged();
    const named = this.parent.openExistingFile(targetName, { shareDelete: true });
    if (named === null) throw new Error("Windows renamed file disappeared before identity verification.");
    try {
      if (named.status().identity !== before.identity) throw new Error("Windows renamed file identity does not match its open handle.");
    } finally {
      named.close();
    }
    return true;
  }

  removeOnClose(): void {
    const api = getNativeApi();
    const information = Buffer.from([1]);
    const ioStatusBlock: Record<string, unknown> = {};
    const status = api.ntSetInformationFile(
      this.requireHandle(),
      ioStatusBlock,
      information,
      information.length,
      FILE_DISPOSITION_INFORMATION_CLASS,
    );
    if (status < 0) throw windowsError("NtSetInformationFile(FileDispositionInformation)", api.rtlNtStatusToDosError(status));
  }

  close(): void {
    if (this.handle === null) return;
    const handle = this.handle;
    this.handle = null;
    closeNativeHandle(handle);
  }
}

export class WindowsPinnedDirectory {
  private handle: unknown | null;
  private readonly pinnedStatus: WindowsHandleStatus;

  private constructor(handle: unknown) {
    this.handle = handle;
    this.pinnedStatus = readHandleStatus(handle);
  }

  static open(path: string): WindowsPinnedDirectory {
    const api = getNativeApi();
    const handle = api.createFile(
      path,
      FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | READ_CONTROL | SYNCHRONIZE,
      FILE_SHARE_READ | FILE_SHARE_WRITE,
      null,
      OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
      null,
    );
    if (invalidHandle(handle)) throw windowsError("CreateFileW(directory)", api.getLastError());
    try {
      const status = readHandleStatus(handle);
      if (!status.directory || status.reparsePoint) throw new Error("Windows pinned directory is not an ordinary directory.");
      return new WindowsPinnedDirectory(handle);
    } catch (error) {
      closeNativeHandle(handle);
      throw error;
    }
  }

  nativeHandle(): unknown {
    if (this.handle === null) throw new Error("Windows pinned directory is closed.");
    return this.handle;
  }

  status(): WindowsHandleStatus {
    return readHandleStatus(this.nativeHandle());
  }

  assertUnchanged(): void {
    const current = this.status();
    if (current.identity !== this.pinnedStatus.identity || !current.directory || current.reparsePoint) {
      throw new Error("Windows pinned directory identity changed.");
    }
  }

  private openChild(
    name: string,
    options: { create: boolean; writable: boolean; shareWrite: boolean; shareDelete: boolean },
  ): WindowsFileHandle | null {
    this.assertUnchanged();
    const api = getNativeApi();
    const encodedName = ntName(name);
    const output: unknown[] = [null];
    const ioStatusBlock: Record<string, unknown> = {};
    const status = api.ntCreateFile(
      output,
      options.writable ? FILE_ALL_ACCESS : FILE_READ_DATA | FILE_READ_ATTRIBUTES | READ_CONTROL | SYNCHRONIZE,
      {
        Length: koffi.sizeof(ObjectAttributes),
        RootDirectory: this.nativeHandle(),
        ObjectName: encodedName.unicode,
        Attributes: OBJ_CASE_INSENSITIVE,
        SecurityDescriptor: null,
        SecurityQualityOfService: null,
      },
      ioStatusBlock,
      null,
      options.create ? FILE_ATTRIBUTE_NORMAL : 0,
      FILE_SHARE_READ | (options.shareWrite ? FILE_SHARE_WRITE : 0) | (options.shareDelete ? FILE_SHARE_DELETE : 0),
      options.create ? FILE_CREATE : FILE_OPEN,
      FILE_SYNCHRONOUS_IO_NONALERT | FILE_NON_DIRECTORY_FILE | FILE_OPEN_REPARSE_POINT,
      null,
      0,
    );
    // Keep the encoded Buffer alive through NtCreateFile; UNICODE_STRING points into it.
    void encodedName.encoded;
    if (status < 0) {
      const error = api.rtlNtStatusToDosError(status);
      if ((!options.create && (error === ERROR_FILE_NOT_FOUND || error === ERROR_PATH_NOT_FOUND)) ||
          (options.create && (error === ERROR_FILE_EXISTS || error === ERROR_ALREADY_EXISTS))) return null;
      throw windowsError("NtCreateFile(relative child)", error);
    }
    const handle = output[0];
    if (invalidHandle(handle)) throw new Error("NtCreateFile returned an invalid handle after reporting success.");
    try {
      const childStatus = readHandleStatus(handle);
      if (childStatus.directory || childStatus.reparsePoint) throw new Error("Windows relative child is not an ordinary file.");
      this.assertUnchanged();
      return new WindowsFileHandle(this, handle);
    } catch (error) {
      closeNativeHandle(handle);
      throw error;
    }
  }

  openExistingFile(name: string, options: { writable?: boolean; shareWrite?: boolean; shareDelete?: boolean } = {}): WindowsFileHandle | null {
    return this.openChild(name, {
      create: false,
      writable: options.writable ?? false,
      shareWrite: options.shareWrite ?? true,
      shareDelete: options.shareDelete ?? false,
    });
  }

  createFile(name: string, options: { shareWrite?: boolean; shareDelete?: boolean } = {}): WindowsFileHandle | null {
    return this.openChild(name, {
      create: true,
      writable: true,
      shareWrite: options.shareWrite ?? true,
      shareDelete: options.shareDelete ?? false,
    });
  }

  close(): void {
    if (this.handle === null) return;
    const handle = this.handle;
    this.handle = null;
    closeNativeHandle(handle);
  }
}

export function sameWindowsFileIdentity(left: WindowsHandleStatus, right: WindowsHandleStatus): boolean {
  return left.identity === right.identity;
}
