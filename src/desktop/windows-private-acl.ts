import koffi from "koffi";
import { resolve, win32 } from "node:path";

const TOKEN_QUERY = 0x0008;
const TOKEN_USER = 1;
const TOKEN_OWNER = 4;
const SE_FILE_OBJECT = 1;
const SDDL_REVISION_1 = 1;
const OWNER_SECURITY_INFORMATION = 0x00000001;
const DACL_SECURITY_INFORMATION = 0x00000004;
const PROTECTED_DACL_SECURITY_INFORMATION = 0x80000000;
const ALLOW_ACE_TYPES = new Set(["A", "OA", "XA", "ZA"]);
const DENY_ACE_TYPES = new Set(["D", "OD", "XD", "ZD"]);

interface WindowsSecurityApi {
  getCurrentProcess(): unknown;
  openProcessToken(processHandle: unknown, desiredAccess: number, tokenHandle: unknown[]): boolean;
  getTokenInformation(
    tokenHandle: unknown,
    informationClass: number,
    information: Buffer | null,
    informationLength: number,
    returnLength: Array<number | null>,
  ): boolean;
  closeHandle(handle: unknown): boolean;
  getLastError(): number;
  localFree(pointer: unknown): unknown;
  convertSidToStringSid(sid: unknown, stringSid: unknown[]): boolean;
  convertStringSidToSid(stringSid: string, sid: unknown[]): boolean;
  getNamedSecurityInfo(
    path: string,
    objectType: number,
    securityInformation: number,
    owner: unknown[],
    group: null,
    dacl: null,
    sacl: null,
    securityDescriptor: unknown[],
  ): number;
  convertSecurityDescriptorToString(
    securityDescriptor: unknown,
    revision: number,
    securityInformation: number,
    stringSecurityDescriptor: unknown[],
    stringLength: null,
  ): boolean;
  convertStringToSecurityDescriptor(
    stringSecurityDescriptor: string,
    revision: number,
    securityDescriptor: unknown[],
    securityDescriptorSize: null,
  ): boolean;
  getSecurityDescriptorDacl(
    securityDescriptor: unknown,
    daclPresent: Array<number | null>,
    dacl: unknown[],
    daclDefaulted: Array<number | null>,
  ): boolean;
  setNamedSecurityInfo(
    path: string,
    objectType: number,
    securityInformation: number,
    owner: unknown | null,
    group: null,
    dacl: unknown,
    sacl: null,
  ): number;
}

export interface WindowsPrivateAclStatus {
  readonly ownerSid: string | null;
  readonly currentUserSid: string;
  readonly ownedByCurrentUser: boolean;
  readonly grantsCurrentUser: boolean;
  readonly grantsOtherPrincipals: boolean;
  readonly daclProtected: boolean;
  readonly sddl: string;
}

let securityApi: WindowsSecurityApi | null = null;
let cachedCurrentUserSid: string | null = null;
let cachedCurrentTokenOwnerSid: string | null = null;

function getSecurityApi(): WindowsSecurityApi {
  if (process.platform !== "win32") throw new Error("Windows ACL operations are unavailable on this platform.");
  if (securityApi) return securityApi;
  const advapi32 = koffi.load("advapi32.dll");
  const kernel32 = koffi.load("kernel32.dll");
  securityApi = {
    getCurrentProcess: kernel32.func("void * __stdcall GetCurrentProcess(void)") as WindowsSecurityApi["getCurrentProcess"],
    openProcessToken: advapi32.func("bool __stdcall OpenProcessToken(void *, uint32_t, _Out_ void **)") as WindowsSecurityApi["openProcessToken"],
    getTokenInformation: advapi32.func("bool __stdcall GetTokenInformation(void *, uint32_t, _Out_ void *, uint32_t, _Out_ uint32_t *)") as WindowsSecurityApi["getTokenInformation"],
    closeHandle: kernel32.func("bool __stdcall CloseHandle(void *)") as WindowsSecurityApi["closeHandle"],
    getLastError: kernel32.func("uint32_t __stdcall GetLastError(void)") as WindowsSecurityApi["getLastError"],
    localFree: kernel32.func("void * __stdcall LocalFree(void *)") as WindowsSecurityApi["localFree"],
    convertSidToStringSid: advapi32.func("bool __stdcall ConvertSidToStringSidW(void *, _Out_ void **)") as WindowsSecurityApi["convertSidToStringSid"],
    convertStringSidToSid: advapi32.func("bool __stdcall ConvertStringSidToSidW(const char16_t *, _Out_ void **)") as WindowsSecurityApi["convertStringSidToSid"],
    getNamedSecurityInfo: advapi32.func("uint32_t __stdcall GetNamedSecurityInfoW(const char16_t *, uint32_t, uint32_t, _Out_ void **, void **, void **, void **, _Out_ void **)") as WindowsSecurityApi["getNamedSecurityInfo"],
    convertSecurityDescriptorToString: advapi32.func("bool __stdcall ConvertSecurityDescriptorToStringSecurityDescriptorW(void *, uint32_t, uint32_t, _Out_ void **, uint32_t *)") as WindowsSecurityApi["convertSecurityDescriptorToString"],
    convertStringToSecurityDescriptor: advapi32.func("bool __stdcall ConvertStringSecurityDescriptorToSecurityDescriptorW(const char16_t *, uint32_t, _Out_ void **, uint32_t *)") as WindowsSecurityApi["convertStringToSecurityDescriptor"],
    getSecurityDescriptorDacl: advapi32.func("bool __stdcall GetSecurityDescriptorDacl(void *, _Out_ int32_t *, _Out_ void **, _Out_ int32_t *)") as WindowsSecurityApi["getSecurityDescriptorDacl"],
    setNamedSecurityInfo: advapi32.func("uint32_t __stdcall SetNamedSecurityInfoW(const char16_t *, uint32_t, uint32_t, void *, void *, void *, void *)") as WindowsSecurityApi["setNamedSecurityInfo"],
  };
  return securityApi;
}

function outputPointer(value: unknown[], label: string): unknown {
  const pointer = value[0];
  if (pointer === null || pointer === undefined) throw new Error(`${label} did not return a pointer.`);
  return pointer;
}

function decodeNullTerminatedUtf16(pointer: unknown, label: string): string {
  // Win32 returns an LPWSTR here; decoding it as an inline str16 value corrupts the native call boundary.
  const value = koffi.decode(pointer, "char16_t", -1);
  if (typeof value !== "string") throw new Error(`${label} returned a non-string value.`);
  return value;
}

function sidToString(api: WindowsSecurityApi, sid: unknown): string {
  const output: unknown[] = [null];
  if (!api.convertSidToStringSid(sid, output)) {
    throw new Error(`ConvertSidToStringSidW failed with Windows error ${api.getLastError()}.`);
  }
  const pointer = outputPointer(output, "ConvertSidToStringSidW");
  try {
    const value = decodeNullTerminatedUtf16(pointer, "ConvertSidToStringSidW");
    if (!/^S-\d(?:-\d+)+$/.test(value)) {
      throw new Error("Windows returned an invalid current-user SID.");
    }
    return value;
  } finally {
    api.localFree(pointer);
  }
}

function resolveStringSid(api: WindowsSecurityApi, value: string): string {
  const output: unknown[] = [null];
  if (!api.convertStringSidToSid(value, output)) {
    throw new Error(`ConvertStringSidToSidW failed for ${value} with Windows error ${api.getLastError()}.`);
  }
  const pointer = outputPointer(output, "ConvertStringSidToSidW");
  try {
    return sidToString(api, pointer);
  } finally {
    api.localFree(pointer);
  }
}

function currentTokenSid(informationClass: number, label: string): string {
  const api = getSecurityApi();
  const tokenOutput: unknown[] = [null];
  if (!api.openProcessToken(api.getCurrentProcess(), TOKEN_QUERY, tokenOutput)) {
    throw new Error(`OpenProcessToken failed with Windows error ${api.getLastError()}.`);
  }
  const token = outputPointer(tokenOutput, "OpenProcessToken");
  try {
    const requiredLength: Array<number | null> = [0];
    api.getTokenInformation(token, informationClass, null, 0, requiredLength);
    const length = requiredLength[0];
    if (typeof length !== "number" || length < koffi.sizeof("void *")) {
      throw new Error(`GetTokenInformation sizing failed for ${label} with Windows error ${api.getLastError()}.`);
    }
    const information = Buffer.alloc(length);
    if (!api.getTokenInformation(token, informationClass, information, information.length, requiredLength)) {
      throw new Error(`GetTokenInformation failed for ${label} with Windows error ${api.getLastError()}.`);
    }
    const sid = koffi.decode(information, "void *");
    return sidToString(api, sid);
  } finally {
    api.closeHandle(token);
  }
}

function currentUserSid(): string {
  cachedCurrentUserSid ??= currentTokenSid(TOKEN_USER, "TokenUser");
  return cachedCurrentUserSid;
}

function currentTokenOwnerSid(): string {
  cachedCurrentTokenOwnerSid ??= currentTokenSid(TOKEN_OWNER, "TokenOwner");
  return cachedCurrentTokenOwnerSid;
}

function sddlSection(sddl: string, marker: "O:" | "D:"): string | null {
  const start = sddl.indexOf(marker);
  if (start < 0) return null;
  const valueStart = start + marker.length;
  const candidates = ["O:", "G:", "D:", "S:"]
    .map((candidate) => sddl.indexOf(candidate, valueStart))
    .filter((index) => index >= 0);
  const end = candidates.length > 0 ? Math.min(...candidates) : sddl.length;
  return sddl.slice(valueStart, end);
}

function splitAces(dacl: string): { flags: string; aces: string[]; valid: boolean } {
  const first = dacl.indexOf("(");
  if (first < 0) return { flags: dacl, aces: [], valid: true };
  const aces: string[] = [];
  let depth = 0;
  let start = -1;
  for (let index = first; index < dacl.length; index += 1) {
    if (dacl[index] === "(") {
      if (depth === 0) start = index + 1;
      depth += 1;
    } else if (dacl[index] === ")") {
      depth -= 1;
      if (depth < 0) return { flags: dacl.slice(0, first), aces, valid: false };
      if (depth === 0 && start >= 0) aces.push(dacl.slice(start, index));
    }
  }
  return { flags: dacl.slice(0, first), aces, valid: depth === 0 };
}

export function windowsExtendedSecurityPath(path: string): string {
  const normalized = win32.normalize(path);
  const root = win32.parse(normalized).root;
  const driveRoot = /^[A-Za-z]:\\$/.test(root);
  const uncRoot = /^\\\\[^\\]+\\[^\\]+\\$/.test(root);
  if ((!driveRoot && !uncRoot) || path.startsWith("\\\\?\\") || path.startsWith("\\\\.\\")) {
    throw new Error("Windows ACL path must be an ordinary absolute path.");
  }
  for (const segment of normalized.slice(root.length).split("\\")) {
    if (!segment) continue;
    const stem = segment.split(".", 1)[0];
    if (
      /[. ]$/.test(segment) || /[\u0000-\u001f:<>"|?*]/.test(segment) ||
      /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(stem!)
    ) throw new Error("Windows ACL path contains an unsafe name.");
  }
  return normalized.startsWith("\\\\")
    ? `\\\\?\\UNC\\${normalized.slice(2)}`
    : `\\\\?\\${normalized}`;
}

function namedSecurityPath(path: string): string {
  return windowsExtendedSecurityPath(resolve(path));
}

export function parseWindowsPrivateAclSddl(
  sddl: string,
  currentSid: string,
  resolveSid: (value: string) => string = (value) => value,
): WindowsPrivateAclStatus {
  const encodedOwnerSid = sddlSection(sddl, "O:");
  const ownerSid = encodedOwnerSid === null ? null : resolveSid(encodedOwnerSid);
  const dacl = sddlSection(sddl, "D:");
  const parsed = dacl === null ? null : splitAces(dacl);
  let grantsCurrentUser = false;
  let grantsOtherPrincipals = ownerSid !== currentSid
    || dacl === null
    || dacl === "NO_ACCESS_CONTROL"
    || parsed === null
    || !parsed.valid;
  if (parsed?.valid) {
    for (const ace of parsed.aces) {
      const fields = ace.split(";");
      if (fields.length < 6) {
        grantsOtherPrincipals = true;
        continue;
      }
      const [type, , rights, , , sid] = fields;
      if (!rights || rights === "0x0") continue;
      if (ALLOW_ACE_TYPES.has(type!)) {
        const resolvedSid = sid === "OW" ? sid : resolveSid(sid!);
        if (resolvedSid === currentSid || (resolvedSid === "OW" && ownerSid === currentSid)) grantsCurrentUser = true;
        else grantsOtherPrincipals = true;
      } else if (!DENY_ACE_TYPES.has(type!)) {
        grantsOtherPrincipals = true;
      }
    }
  }
  return {
    ownerSid,
    currentUserSid: currentSid,
    ownedByCurrentUser: ownerSid === currentSid,
    grantsCurrentUser,
    grantsOtherPrincipals,
    daclProtected: Boolean(parsed?.flags.includes("P")),
    sddl,
  };
}

export function readWindowsPrivateAcl(path: string): WindowsPrivateAclStatus {
  const api = getSecurityApi();
  const securityPath = namedSecurityPath(path);
  const ownerOutput: unknown[] = [null];
  const descriptorOutput: unknown[] = [null];
  const result = api.getNamedSecurityInfo(
    securityPath,
    SE_FILE_OBJECT,
    OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
    ownerOutput,
    null,
    null,
    null,
    descriptorOutput,
  );
  if (result !== 0) throw new Error(`GetNamedSecurityInfoW failed for ${path} with Windows error ${result}.`);
  const descriptor = outputPointer(descriptorOutput, "GetNamedSecurityInfoW");
  try {
    const stringOutput: unknown[] = [null];
    if (!api.convertSecurityDescriptorToString(
      descriptor,
      SDDL_REVISION_1,
      OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
      stringOutput,
      null,
    )) {
      throw new Error(`ConvertSecurityDescriptorToStringSecurityDescriptorW failed with Windows error ${api.getLastError()}.`);
    }
    const stringPointer = outputPointer(stringOutput, "ConvertSecurityDescriptorToStringSecurityDescriptorW");
    try {
      const sddl = decodeNullTerminatedUtf16(stringPointer, "ConvertSecurityDescriptorToStringSecurityDescriptorW");
      const currentSid = currentUserSid();
      return parseWindowsPrivateAclSddl(sddl, currentSid, (value) => resolveStringSid(api, value));
    } finally {
      api.localFree(stringPointer);
    }
  } finally {
    api.localFree(descriptor);
  }
}

export function applyWindowsPrivateAcl(path: string, inheritToChildren: boolean): void {
  const before = readWindowsPrivateAcl(path);
  if (!before.ownedByCurrentUser && before.ownerSid !== currentTokenOwnerSid()) {
    throw new Error(`Refusing to change ACL ownership boundary for ${path}.`);
  }
  const api = getSecurityApi();
  const securityPath = namedSecurityPath(path);
  const inheritance = inheritToChildren ? "OICI" : "";
  const sddl = `D:P(A;${inheritance};FA;;;${before.currentUserSid})`;
  const descriptorOutput: unknown[] = [null];
  if (!api.convertStringToSecurityDescriptor(sddl, SDDL_REVISION_1, descriptorOutput, null)) {
    throw new Error(`ConvertStringSecurityDescriptorToSecurityDescriptorW failed with Windows error ${api.getLastError()}.`);
  }
  const descriptor = outputPointer(descriptorOutput, "ConvertStringSecurityDescriptorToSecurityDescriptorW");
  try {
    const changeOwner = !before.ownedByCurrentUser;
    const ownerOutput: unknown[] = [null];
    let owner: unknown | null = null;
    if (changeOwner) {
      if (!api.convertStringSidToSid(before.currentUserSid, ownerOutput)) {
        throw new Error(`ConvertStringSidToSidW failed with Windows error ${api.getLastError()}.`);
      }
      owner = outputPointer(ownerOutput, "ConvertStringSidToSidW");
    }
    const daclPresent: Array<number | null> = [0];
    const daclOutput: unknown[] = [null];
    const daclDefaulted: Array<number | null> = [0];
    try {
      if (!api.getSecurityDescriptorDacl(descriptor, daclPresent, daclOutput, daclDefaulted) || daclPresent[0] !== 1) {
        throw new Error(`GetSecurityDescriptorDacl failed with Windows error ${api.getLastError()}.`);
      }
      const result = api.setNamedSecurityInfo(
        securityPath,
        SE_FILE_OBJECT,
        (changeOwner ? OWNER_SECURITY_INFORMATION : 0) | DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
        owner,
        null,
        outputPointer(daclOutput, "GetSecurityDescriptorDacl"),
        null,
      );
      if (result !== 0) throw new Error(`SetNamedSecurityInfoW failed for ${path} with Windows error ${result}.`);
    } finally {
      if (owner !== null) api.localFree(owner);
    }
  } finally {
    api.localFree(descriptor);
  }
  const after = readWindowsPrivateAcl(path);
  if (!after.ownedByCurrentUser || !after.grantsCurrentUser || after.grantsOtherPrincipals || !after.daclProtected) {
    throw new Error(`Windows did not apply a protected current-user-only ACL to ${path}: ${JSON.stringify(after)}.`);
  }
}
