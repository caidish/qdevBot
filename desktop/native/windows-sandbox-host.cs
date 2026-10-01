using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.IO.Pipes;
using Microsoft.Win32.SafeHandles;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

internal static class QDevBotWindowsSandboxHost
{
    private const string ProfileNamePrefix = "QDevBot.DriverSandbox.v3.";
    private const int ErrorAlreadyExistsHresult = unchecked((int)0x800700B7);
    private const uint CreateSuspended = 0x00000004;
    private const uint CreateUnicodeEnvironment = 0x00000400;
    private const uint CreateNoWindow = 0x08000000;
    private const uint ExtendedStartupInfoPresent = 0x00080000;
    private const int StartfUseStdHandles = 0x00000100;
    private const int StdInputHandle = -10;
    private const int StdOutputHandle = -11;
    private const int StdErrorHandle = -12;
    private const uint DuplicateSameAccess = 0x00000002;
    private const uint OwnerSecurityInformation = 0x00000001;
    private const uint DaclSecurityInformation = 0x00000004;
    private const uint ProtectedDaclSecurityInformation = 0x80000000;
    private const uint GenericRead = 0x80000000;
    private const uint GenericWrite = 0x40000000;
    private const uint ReadControl = 0x00020000;
    private const uint WriteDac = 0x00040000;
    private const uint OpenExisting = 3;
    private const uint FileFlagOverlapped = 0x40000000;
    private const int SeKernelObject = 6;
    private const int JobObjectBasicUiRestrictionsClass = 4;
    private const int JobObjectExtendedLimitInformationClass = 9;
    private const uint JobObjectLimitProcessTime = 0x00000002;
    private const uint JobObjectLimitActiveProcess = 0x00000008;
    private const uint JobObjectLimitKillOnJobClose = 0x00002000;
    private const uint JobObjectUiAllRestrictions = 0x000000FF;
    private const uint ProcThreadAttributeHandleList = 0x00020002;
    private const uint ProcThreadAttributeSecurityCapabilities = 0x00020009;
    private const uint WaitObject0 = 0;
    private const uint WaitTimeout = 258;
    private const uint Infinite = 0xFFFFFFFF;
    // Job object user-time budgets per run mode. A run is capability inspection
    // (8 s, the same bound as the macOS capability worker) unless the caller
    // passes --cpu-budget driver-probe (15 s, the bound the macOS driver probe
    // worker applies through RLIMIT_CPU).
    private const long CapabilityInspectionCpuSeconds = 8;
    private const long DriverProbeCpuSeconds = 15;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct StartupInfo
    {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX;
        public int dwY;
        public int dwXSize;
        public int dwYSize;
        public int dwXCountChars;
        public int dwYCountChars;
        public int dwFillAttribute;
        public int dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfoEx
    {
        public StartupInfo StartupInfo;
        public IntPtr lpAttributeList;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInformation
    {
        public IntPtr hProcess;
        public IntPtr hThread;
        public int dwProcessId;
        public int dwThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct SecurityCapabilities
    {
        public IntPtr AppContainerSid;
        public IntPtr Capabilities;
        public int CapabilityCount;
        public int Reserved;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JobObjectBasicLimitInformation
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IoCounters
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JobObjectExtendedLimitInformation
    {
        public JobObjectBasicLimitInformation BasicLimitInformation;
        public IoCounters IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
    private static extern int CreateAppContainerProfile(
        string appContainerName,
        string displayName,
        string description,
        IntPtr capabilities,
        int capabilityCount,
        out IntPtr appContainerSid);

    [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
    private static extern int DeriveAppContainerSidFromAppContainerName(
        string appContainerName,
        out IntPtr appContainerSid);

    [DllImport("advapi32.dll")]
    private static extern IntPtr FreeSid(IntPtr sid);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetCurrentProcess();

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetStdHandle(int stdHandle);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool DuplicateHandle(
        IntPtr sourceProcess,
        IntPtr sourceHandle,
        IntPtr targetProcess,
        out IntPtr targetHandle,
        uint desiredAccess,
        bool inheritHandle,
        uint options);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool InitializeProcThreadAttributeList(
        IntPtr attributeList,
        int attributeCount,
        int flags,
        ref IntPtr size);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool UpdateProcThreadAttribute(
        IntPtr attributeList,
        uint flags,
        IntPtr attribute,
        IntPtr value,
        IntPtr size,
        IntPtr previousValue,
        IntPtr returnSize);

    [DllImport("kernel32.dll")]
    private static extern void DeleteProcThreadAttributeList(IntPtr attributeList);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcess(
        string applicationName,
        StringBuilder commandLine,
        IntPtr processAttributes,
        IntPtr threadAttributes,
        bool inheritHandles,
        uint creationFlags,
        IntPtr environment,
        string currentDirectory,
        ref StartupInfoEx startupInfo,
        out ProcessInformation processInformation);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr jobAttributes, string name);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(
        IntPtr job,
        int informationClass,
        IntPtr information,
        uint informationLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateJobObject(IntPtr job, uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(IntPtr process, uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr thread);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetNamedPipeServerProcessId(IntPtr pipe, out uint serverProcessId);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern uint GetSecurityInfo(
        IntPtr handle,
        int objectType,
        uint securityInformation,
        out IntPtr owner,
        out IntPtr group,
        out IntPtr dacl,
        out IntPtr sacl,
        out IntPtr securityDescriptor);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool ConvertStringSecurityDescriptorToSecurityDescriptor(
        string stringSecurityDescriptor,
        uint stringSDRevision,
        out IntPtr securityDescriptor,
        IntPtr securityDescriptorSize);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetSecurityDescriptorDacl(
        IntPtr securityDescriptor,
        out bool daclPresent,
        out IntPtr dacl,
        out bool daclDefaulted);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern uint SetSecurityInfo(
        IntPtr handle,
        int objectType,
        uint securityInformation,
        IntPtr owner,
        IntPtr group,
        IntPtr dacl,
        IntPtr sacl);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateFile(
        string fileName,
        uint desiredAccess,
        uint shareMode,
        IntPtr securityAttributes,
        uint creationDisposition,
        uint flagsAndAttributes,
        IntPtr templateFile);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool WaitNamedPipe(string name, uint timeout);

    [DllImport("advapi32.dll")]
    private static extern uint GetSecurityDescriptorLength(IntPtr securityDescriptor);

    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr memory);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    private sealed class Options
    {
        public string RunRoot;
        public string RuntimeRoot;
        public string BaseRuntimeRoot;
        public int TimeoutMilliseconds;
        public long CpuSeconds;
        public string Executable;
        public string[] Arguments;
    }

    private sealed class RuntimeOptions
    {
        public string RuntimeRoot;
        public string BaseRuntimeRoot;
        public string Executable;
    }

    private static void Require(bool result, string operation)
    {
        if (!result)
        {
            int code = Marshal.GetLastWin32Error();
            throw new Win32Exception(code, operation + " failed with Windows error " + code.ToString());
        }
    }

    private static IntPtr AppContainerSid()
    {
        SecurityIdentifier userSid = WindowsIdentity.GetCurrent().User;
        if (userSid == null) throw new InvalidOperationException("current Windows user SID is unavailable");
        byte[] digest;
        using (SHA256 hash = SHA256.Create())
        {
            digest = hash.ComputeHash(Encoding.UTF8.GetBytes(userSid.Value));
        }
        StringBuilder suffix = new StringBuilder(32);
        for (int index = 0; index < 16; index++) suffix.Append(digest[index].ToString("x2"));
        string profileName = ProfileNamePrefix + suffix.ToString();
        IntPtr sid;
        int result = CreateAppContainerProfile(
            profileName,
            "QDevBot driver capability sandbox",
            "Networkless AppContainer for reviewed Station driver capability observation",
            IntPtr.Zero,
            0,
            out sid);
        if (result == ErrorAlreadyExistsHresult)
        {
            result = DeriveAppContainerSidFromAppContainerName(profileName, out sid);
        }
        if (result < 0 || sid == IntPtr.Zero) Marshal.ThrowExceptionForHR(result);
        return sid;
    }

    private static string ExistingDirectory(string value, string label)
    {
        string path = Path.GetFullPath(value);
        DirectoryInfo directory = new DirectoryInfo(path);
        if (!directory.Exists || (directory.Attributes & FileAttributes.ReparsePoint) != 0)
        {
            throw new InvalidOperationException(label + " must be an existing non-reparse directory");
        }
        return directory.FullName.TrimEnd(Path.DirectorySeparatorChar);
    }

    private static bool Within(string path, string root)
    {
        string candidate = Path.GetFullPath(path).TrimEnd(Path.DirectorySeparatorChar);
        string boundary = root.TrimEnd(Path.DirectorySeparatorChar);
        return candidate.Equals(boundary, StringComparison.OrdinalIgnoreCase)
            || candidate.StartsWith(boundary + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);
    }

    private static string ExistingExecutable(string value, string runtimeRoot, string baseRuntimeRoot)
    {
        string path = Path.GetFullPath(value);
        FileInfo file = new FileInfo(path);
        if (!file.Exists || (file.Attributes & FileAttributes.ReparsePoint) != 0 ||
            (!Within(file.FullName, runtimeRoot) && !Within(file.FullName, baseRuntimeRoot)))
        {
            throw new InvalidOperationException("sandbox executable must be a non-reparse file inside the selected runtime");
        }
        return file.FullName;
    }

    private static void GrantDirectory(SecurityIdentifier sid, string path, FileSystemRights rights)
    {
        DirectoryInfo directory = new DirectoryInfo(path);
        DirectorySecurity security = directory.GetAccessControl(AccessControlSections.Access);
        AuthorizationRuleCollection rules = security.GetAccessRules(true, false, typeof(SecurityIdentifier));
        foreach (FileSystemAccessRule rule in rules)
        {
            if (rule.AccessControlType == AccessControlType.Allow && rule.IdentityReference.Equals(sid) &&
                (rule.FileSystemRights & rights) == rights &&
                (rule.InheritanceFlags & (InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit)) ==
                    (InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit)) return;
        }
        security.AddAccessRule(new FileSystemAccessRule(
            sid,
            rights,
            InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
            PropagationFlags.None,
            AccessControlType.Allow));
        directory.SetAccessControl(security);
    }

    private static void GrantFile(SecurityIdentifier sid, string path, FileSystemRights rights)
    {
        FileInfo file = new FileInfo(path);
        FileSecurity security = file.GetAccessControl(AccessControlSections.Access);
        AuthorizationRuleCollection rules = security.GetAccessRules(true, false, typeof(SecurityIdentifier));
        foreach (FileSystemAccessRule rule in rules)
        {
            if (rule.AccessControlType == AccessControlType.Allow && rule.IdentityReference.Equals(sid) &&
                (rule.FileSystemRights & rights) == rights) return;
        }
        security.AddAccessRule(new FileSystemAccessRule(sid, rights, AccessControlType.Allow));
        file.SetAccessControl(security);
    }

    private static IntPtr DuplicateStandardHandle(int kind)
    {
        IntPtr source = GetStdHandle(kind);
        if (source == IntPtr.Zero || source == new IntPtr(-1))
        {
            throw new InvalidOperationException("sandbox host standard handle is unavailable");
        }
        IntPtr duplicate;
        IntPtr process = GetCurrentProcess();
        Require(DuplicateHandle(process, source, process, out duplicate, 0, true, DuplicateSameAccess), "DuplicateHandle");
        return duplicate;
    }

    private static string Quote(string value)
    {
        if (value.Length > 0 && value.IndexOfAny(new[] { ' ', '\t', '\n', '\v', '"' }) < 0) return value;
        StringBuilder output = new StringBuilder("\"");
        int slashes = 0;
        foreach (char item in value)
        {
            if (item == '\\')
            {
                slashes++;
                continue;
            }
            if (item == '"')
            {
                output.Append('\\', slashes * 2 + 1).Append(item);
                slashes = 0;
                continue;
            }
            output.Append('\\', slashes).Append(item);
            slashes = 0;
        }
        output.Append('\\', slashes * 2).Append('"');
        return output.ToString();
    }

    private static IntPtr ChildEnvironment(Options options)
    {
        SortedDictionary<string, string> values = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase)
        {
            { "HOME", options.RunRoot },
            { "USERPROFILE", options.RunRoot },
            { "TEMP", options.RunRoot },
            { "TMP", options.RunRoot },
            { "TMPDIR", options.RunRoot },
            { "LANG", "C" },
            { "LC_ALL", "C" },
            { "PYTHONDONTWRITEBYTECODE", "1" },
            { "PYTHONNOUSERSITE", "1" },
            { "QCODES_USER_PATH", ".\\.qcodes" },
        };
        string[] inheritedAllowlist = { "LOCALAPPDATA", "SystemDrive", "SystemRoot", "WINDIR" };
        foreach (string name in inheritedAllowlist)
        {
            string value = Environment.GetEnvironmentVariable(name);
            if (!String.IsNullOrEmpty(value)) values[name] = value;
        }
        StringBuilder block = new StringBuilder();
        foreach (KeyValuePair<string, string> entry in values)
        {
            block.Append(entry.Key).Append('=').Append(entry.Value).Append('\0');
        }
        block.Append('\0');
        return Marshal.StringToHGlobalUni(block.ToString());
    }

    private static Options Parse(string[] arguments)
    {
        Dictionary<string, string> values = new Dictionary<string, string>(StringComparer.Ordinal);
        int index = 0;
        while (index < arguments.Length && arguments[index] != "--")
        {
            string key = arguments[index++];
            if (index >= arguments.Length || !key.StartsWith("--", StringComparison.Ordinal))
            {
                throw new ArgumentException("invalid sandbox host option");
            }
            values[key] = arguments[index++];
        }
        if (index >= arguments.Length || arguments[index] != "--" || index + 1 >= arguments.Length)
        {
            throw new ArgumentException("sandbox host requires an exact child executable");
        }
        int timeout;
        if (!values.ContainsKey("--run-root") || !values.ContainsKey("--runtime-root") ||
            !values.ContainsKey("--base-runtime-root") || !values.ContainsKey("--timeout-ms") ||
            !Int32.TryParse(values["--timeout-ms"], out timeout) || timeout < 100 || timeout > 30000)
        {
            throw new ArgumentException("sandbox host options are incomplete");
        }
        long cpuSeconds = CapabilityInspectionCpuSeconds;
        if (values.ContainsKey("--cpu-budget"))
        {
            if (values["--cpu-budget"] == "driver-probe") cpuSeconds = DriverProbeCpuSeconds;
            else if (values["--cpu-budget"] != "capability-inspection")
            {
                throw new ArgumentException("unknown sandbox host CPU budget");
            }
        }
        string runRoot = ExistingDirectory(values["--run-root"], "run root");
        string runtimeRoot = ExistingDirectory(values["--runtime-root"], "runtime root");
        string baseRuntimeRoot = ExistingDirectory(values["--base-runtime-root"], "base runtime root");
        string executable = ExistingExecutable(arguments[index + 1], runtimeRoot, baseRuntimeRoot);
        string[] childArguments = new string[arguments.Length - index - 2];
        Array.Copy(arguments, index + 2, childArguments, 0, childArguments.Length);
        return new Options
        {
            RunRoot = runRoot,
            RuntimeRoot = runtimeRoot,
            BaseRuntimeRoot = baseRuntimeRoot,
            TimeoutMilliseconds = timeout,
            CpuSeconds = cpuSeconds,
            Executable = executable,
            Arguments = childArguments,
        };
    }

    private static RuntimeOptions ParseRuntimePreparation(string[] arguments)
    {
        Dictionary<string, string> values = new Dictionary<string, string>(StringComparer.Ordinal);
        for (int index = 1; index < arguments.Length; index += 2)
        {
            if (index + 1 >= arguments.Length || !arguments[index].StartsWith("--", StringComparison.Ordinal))
            {
                throw new ArgumentException("invalid sandbox runtime preparation option");
            }
            values[arguments[index]] = arguments[index + 1];
        }
        if (!values.ContainsKey("--runtime-root") || !values.ContainsKey("--base-runtime-root") ||
            !values.ContainsKey("--executable"))
        {
            throw new ArgumentException("sandbox runtime preparation options are incomplete");
        }
        string runtimeRoot = ExistingDirectory(values["--runtime-root"], "runtime root");
        string baseRuntimeRoot = ExistingDirectory(values["--base-runtime-root"], "base runtime root");
        return new RuntimeOptions
        {
            RuntimeRoot = runtimeRoot,
            BaseRuntimeRoot = baseRuntimeRoot,
            Executable = ExistingExecutable(values["--executable"], runtimeRoot, baseRuntimeRoot),
        };
    }

    private static void PrepareRuntime(RuntimeOptions options, IntPtr appContainerSid)
    {
        SecurityIdentifier sid = new SecurityIdentifier(appContainerSid);
        GrantDirectory(sid, options.RuntimeRoot, FileSystemRights.ReadAndExecute | FileSystemRights.Synchronize);
        if (!options.BaseRuntimeRoot.Equals(options.RuntimeRoot, StringComparison.OrdinalIgnoreCase))
        {
            GrantDirectory(sid, options.BaseRuntimeRoot, FileSystemRights.ReadAndExecute | FileSystemRights.Synchronize);
        }
        GrantFile(sid, options.Executable, FileSystemRights.ReadAndExecute | FileSystemRights.Synchronize);
    }

    private sealed class PipeAttestation
    {
        public uint ServerProcessId;
    }

    private static NamedPipeClientStream OpenPipe(string pipePath, int timeoutMilliseconds)
    {
        DateTime deadline = DateTime.UtcNow.AddMilliseconds(timeoutMilliseconds);
        while (DateTime.UtcNow < deadline)
        {
            int remaining = Math.Max(1, (int)(deadline - DateTime.UtcNow).TotalMilliseconds);
            if (WaitNamedPipe(pipePath, (uint)remaining))
            {
                IntPtr handle = CreateFile(
                    pipePath,
                    GenericRead | GenericWrite | ReadControl | WriteDac,
                    0,
                    IntPtr.Zero,
                    OpenExisting,
                    FileFlagOverlapped,
                    IntPtr.Zero);
                if (handle != new IntPtr(-1))
                {
                    SafePipeHandle safeHandle = new SafePipeHandle(handle, true);
                    try
                    {
                        return new NamedPipeClientStream(PipeDirection.InOut, true, true, safeHandle);
                    }
                    catch
                    {
                        safeHandle.Dispose();
                        throw;
                    }
                }
                int createError = Marshal.GetLastWin32Error();
                if (createError != 2 && createError != 231)
                {
                    throw new Win32Exception(createError, "CreateFileW named pipe failed");
                }
            }
            else
            {
                int waitError = Marshal.GetLastWin32Error();
                if (waitError != 2 && waitError != 121 && waitError != 231)
                {
                    throw new Win32Exception(waitError, "WaitNamedPipeW failed");
                }
            }
            Thread.Sleep(20);
        }
        throw new TimeoutException("named-pipe proxy connection timed out");
    }

    private static void ApplyPrivatePipeAcl(IntPtr pipe)
    {
        WindowsIdentity identity = WindowsIdentity.GetCurrent();
        if (identity.User == null) throw new InvalidOperationException("current Windows user SID is unavailable");
        IntPtr securityDescriptor = IntPtr.Zero;
        try
        {
            string sddl = "D:P(A;;GA;;;" + identity.User.Value + ")";
            if (!ConvertStringSecurityDescriptorToSecurityDescriptor(sddl, 1, out securityDescriptor, IntPtr.Zero))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), "ConvertStringSecurityDescriptorToSecurityDescriptorW failed");
            }
            bool daclPresent;
            bool daclDefaulted;
            IntPtr dacl;
            if (!GetSecurityDescriptorDacl(securityDescriptor, out daclPresent, out dacl, out daclDefaulted) || !daclPresent)
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), "GetSecurityDescriptorDacl failed");
            }
            uint result = SetSecurityInfo(
                pipe,
                SeKernelObject,
                DaclSecurityInformation | ProtectedDaclSecurityInformation,
                IntPtr.Zero,
                IntPtr.Zero,
                dacl,
                IntPtr.Zero);
            if (result != 0) throw new Win32Exception(unchecked((int)result), "SetSecurityInfo named pipe failed");
        }
        finally
        {
            if (securityDescriptor != IntPtr.Zero) LocalFree(securityDescriptor);
        }
    }

    private static PipeAttestation ReadPipeAttestation(IntPtr pipe)
    {
        uint serverProcessId;
        Require(GetNamedPipeServerProcessId(pipe, out serverProcessId), "GetNamedPipeServerProcessId");

        IntPtr securityDescriptor = IntPtr.Zero;
        try
        {
            IntPtr owner;
            IntPtr group;
            IntPtr dacl;
            IntPtr sacl;
            uint securityResult = GetSecurityInfo(
                pipe,
                SeKernelObject,
                OwnerSecurityInformation | DaclSecurityInformation,
                out owner,
                out group,
                out dacl,
                out sacl,
                out securityDescriptor);
            if (securityResult != 0 || securityDescriptor == IntPtr.Zero)
            {
                throw new Win32Exception(unchecked((int)securityResult), "GetSecurityInfo named pipe failed");
            }
            uint descriptorLength = GetSecurityDescriptorLength(securityDescriptor);
            if (descriptorLength == 0 || descriptorLength > 1024 * 1024)
            {
                throw new InvalidOperationException("named-pipe security descriptor is invalid");
            }
            byte[] descriptorBytes = new byte[descriptorLength];
            Marshal.Copy(securityDescriptor, descriptorBytes, 0, descriptorBytes.Length);
            RawSecurityDescriptor descriptor = new RawSecurityDescriptor(descriptorBytes, 0);
            WindowsIdentity identity = WindowsIdentity.GetCurrent();
            SecurityIdentifier currentUser = identity.User;
            SecurityIdentifier tokenOwner = identity.Owner;
            if (currentUser == null || descriptor.Owner == null ||
                (!descriptor.Owner.Equals(currentUser) && (tokenOwner == null || !descriptor.Owner.Equals(tokenOwner))) ||
                (descriptor.ControlFlags & ControlFlags.DiscretionaryAclProtected) == 0 || descriptor.DiscretionaryAcl == null)
            {
                throw new InvalidOperationException("named pipe owner is outside the current token boundary or its DACL is unprotected");
            }
            bool grantsCurrentUser = false;
            foreach (GenericAce genericAce in descriptor.DiscretionaryAcl)
            {
                QualifiedAce ace = genericAce as QualifiedAce;
                if (ace == null)
                {
                    throw new InvalidOperationException("named pipe contains an unknown access rule");
                }
                if (ace.AccessMask == 0) continue;
                if (ace.AceQualifier == AceQualifier.AccessAllowed)
                {
                    if (!ace.SecurityIdentifier.Equals(currentUser))
                    {
                        throw new InvalidOperationException("named pipe grants access to another principal");
                    }
                    grantsCurrentUser = true;
                }
                else if (ace.AceQualifier != AceQualifier.AccessDenied)
                {
                    throw new InvalidOperationException("named pipe contains an unknown access rule");
                }
            }
            if (!grantsCurrentUser) throw new InvalidOperationException("named pipe does not grant the current user access");
            return new PipeAttestation { ServerProcessId = serverProcessId };
        }
        finally
        {
            if (securityDescriptor != IntPtr.Zero) LocalFree(securityDescriptor);
        }
    }

    private static PipeAttestation AttestConnectedPipe(IntPtr pipe)
    {
        Exception lastError = null;
        for (int attempt = 0; attempt < 200; attempt += 1)
        {
            try
            {
                return ReadPipeAttestation(pipe);
            }
            catch (InvalidOperationException error)
            {
                lastError = error;
            }
            if (attempt < 199) Thread.Sleep(10);
        }
        throw new InvalidOperationException(
            "named pipe did not acquire a protected current-user-only DACL",
            lastError);
    }

    private static byte[] ReadPrivatePipeKey(string path, uint expectedServerProcessId)
    {
        string fullPath = Path.GetFullPath(path);
        if (!Path.GetFileName(fullPath).Equals("qdevbot-desktop-pipe.key", StringComparison.Ordinal) ||
            (File.GetAttributes(fullPath) & FileAttributes.ReparsePoint) != 0)
        {
            throw new InvalidOperationException("named-pipe key path is unsafe");
        }
        FileSecurity security = File.GetAccessControl(fullPath, AccessControlSections.Owner | AccessControlSections.Access);
        WindowsIdentity identity = WindowsIdentity.GetCurrent();
        SecurityIdentifier currentUser = identity.User;
        SecurityIdentifier tokenOwner = identity.Owner;
        IdentityReference owner = security.GetOwner(typeof(SecurityIdentifier));
        if (currentUser == null || owner == null ||
            (!owner.Equals(currentUser) && (tokenOwner == null || !owner.Equals(tokenOwner))) ||
            !security.AreAccessRulesProtected)
        {
            throw new InvalidOperationException("named-pipe key owner or DACL boundary is invalid");
        }
        bool grantsCurrentUser = false;
        AuthorizationRuleCollection rules = security.GetAccessRules(true, true, typeof(SecurityIdentifier));
        foreach (FileSystemAccessRule rule in rules)
        {
            if (rule.AccessControlType != AccessControlType.Allow || rule.FileSystemRights == 0) continue;
            if (!rule.IdentityReference.Equals(currentUser))
            {
                throw new InvalidOperationException("named-pipe key grants access to another principal");
            }
            grantsCurrentUser = true;
        }
        if (!grantsCurrentUser) throw new InvalidOperationException("named-pipe key does not grant the current user access");

        string[] lines = File.ReadAllText(fullPath, Encoding.UTF8).Split('\n');
        uint keyProcessId;
        if (lines.Length != 4 || lines[0] != "qdevbot.named-pipe-key/1" ||
            !UInt32.TryParse(lines[1], out keyProcessId) || keyProcessId != expectedServerProcessId ||
            lines[2].Length != 64 || lines[3] != "")
        {
            throw new InvalidOperationException("named-pipe key identity is invalid");
        }
        byte[] key = new byte[32];
        for (int index = 0; index < key.Length; index += 1)
        {
            byte value;
            if (!Byte.TryParse(lines[2].Substring(index * 2, 2), System.Globalization.NumberStyles.HexNumber,
                System.Globalization.CultureInfo.InvariantCulture, out value))
            {
                throw new InvalidOperationException("named-pipe key encoding is invalid");
            }
            key[index] = value;
        }
        return key;
    }

    private static string ReadBoundedUtf8Line(Stream stream)
    {
        MemoryStream line = new MemoryStream();
        for (int index = 0; index < 4096; index += 1)
        {
            int value = stream.ReadByte();
            if (value < 0) throw new EndOfStreamException("named pipe closed during authentication");
            if (value == '\n') return Encoding.UTF8.GetString(line.ToArray());
            line.WriteByte((byte)value);
        }
        throw new InvalidOperationException("named-pipe authentication response is oversized");
    }

    private static void AuthenticatePipe(
        NamedPipeClientStream pipe,
        PipeAttestation attestation,
        string keyPath)
    {
        byte[] key = ReadPrivatePipeKey(keyPath, attestation.ServerProcessId);
        byte[] nonceBytes = new byte[32];
        using (RandomNumberGenerator random = RandomNumberGenerator.Create()) random.GetBytes(nonceBytes);
        string nonce = BitConverter.ToString(nonceBytes).Replace("-", "").ToLowerInvariant();
        string payload = "qdevbot.named-pipe-auth/1\n" + attestation.ServerProcessId.ToString() + "\n" + nonce;
        string mac;
        using (HMACSHA256 hmac = new HMACSHA256(key))
        {
            mac = BitConverter.ToString(hmac.ComputeHash(Encoding.UTF8.GetBytes(payload))).Replace("-", "").ToLowerInvariant();
        }
        string evidence = "{\"schemaVersion\":\"qdevbot.named-pipe-auth/1\",\"serverPid\":" +
            attestation.ServerProcessId.ToString() + ",\"nonce\":\"" + nonce + "\",\"mac\":\"" + mac + "\"}\n";
        byte[] evidenceBytes = Encoding.UTF8.GetBytes(evidence);
        pipe.Write(evidenceBytes, 0, evidenceBytes.Length);
        pipe.Flush();
        string expected = "{\"schemaVersion\":\"qdevbot.named-pipe-auth/1\",\"acceptedNonce\":\"" + nonce + "\"}";
        if (ReadBoundedUtf8Line(pipe) != expected)
        {
            throw new InvalidOperationException("named-pipe server did not authenticate possession of the private key");
        }
    }

    private static int ProxyPipe(string[] arguments)
    {
        Dictionary<string, string> values = new Dictionary<string, string>(StringComparer.Ordinal);
        for (int index = 1; index < arguments.Length; index += 2)
        {
            if (index + 1 >= arguments.Length || !arguments[index].StartsWith("--", StringComparison.Ordinal))
            {
                throw new ArgumentException("invalid named-pipe attestation option");
            }
            values[arguments[index]] = arguments[index + 1];
        }
        int timeoutMilliseconds;
        string prefix = "\\\\.\\pipe\\";
        string pipePath;
        if (arguments.Length != 7 || !values.ContainsKey("--pipe-name") || !values.ContainsKey("--key-path") ||
            !values.ContainsKey("--connect-timeout-ms") ||
            !Int32.TryParse(values["--connect-timeout-ms"], out timeoutMilliseconds) ||
            timeoutMilliseconds < 50 || timeoutMilliseconds > 30000)
        {
            throw new ArgumentException("named-pipe proxy options are invalid");
        }
        pipePath = values["--pipe-name"];
        if (!pipePath.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
        {
            throw new ArgumentException("named-pipe proxy endpoint is invalid");
        }
        string pipeName = pipePath.Substring(prefix.Length);
        const string qdevbotPrefix = "qdevbot-desktop-";
        if (!pipeName.StartsWith(qdevbotPrefix, StringComparison.Ordinal) || pipeName.Length != qdevbotPrefix.Length + 24)
        {
            throw new ArgumentException("named-pipe proxy endpoint is outside the QDevBot namespace");
        }
        for (int index = qdevbotPrefix.Length; index < pipeName.Length; index += 1)
        {
            char value = pipeName[index];
            if (!((value >= '0' && value <= '9') || (value >= 'a' && value <= 'f')))
            {
                throw new ArgumentException("named-pipe proxy endpoint identity is invalid");
            }
        }

        try
        {
            using (NamedPipeClientStream pipe = OpenPipe(pipePath, timeoutMilliseconds))
            {
                ApplyPrivatePipeAcl(pipe.SafePipeHandle.DangerousGetHandle());
                PipeAttestation attestation = AttestConnectedPipe(pipe.SafePipeHandle.DangerousGetHandle());
                AuthenticatePipe(pipe, attestation, values["--key-path"]);
                Console.Error.WriteLine("{\"serverPid\":" + attestation.ServerProcessId.ToString() + ",\"privateAcl\":true}");
                Console.Error.Flush();

                Stream input = Console.OpenStandardInput();
                Stream output = Console.OpenStandardOutput();
                Task toServer = input.CopyToAsync(pipe);
                Task fromServer = pipe.CopyToAsync(output);
                Task.WaitAny(toServer, fromServer);
                return 0;
            }
        }
        catch (TimeoutException)
        {
            return 2;
        }
        catch (IOException error)
        {
            int windowsError = error.HResult & 0xffff;
            if (windowsError == 2 || windowsError == 121 || windowsError == 231)
            {
                return 2;
            }
            throw;
        }
    }

    private static int Run(Options options, IntPtr appContainerSid)
    {
        SecurityIdentifier sid = new SecurityIdentifier(appContainerSid);
        GrantDirectory(sid, options.RunRoot, FileSystemRights.ReadAndExecute | FileSystemRights.Synchronize);

        IntPtr input = IntPtr.Zero;
        IntPtr output = IntPtr.Zero;
        IntPtr error = IntPtr.Zero;
        IntPtr attributeList = IntPtr.Zero;
        IntPtr capabilityPointer = IntPtr.Zero;
        IntPtr handleListPointer = IntPtr.Zero;
        IntPtr environment = IntPtr.Zero;
        IntPtr job = IntPtr.Zero;
        bool assignedToJob = false;
        bool processExited = false;
        ProcessInformation process = new ProcessInformation();
        try
        {
            input = DuplicateStandardHandle(StdInputHandle);
            output = DuplicateStandardHandle(StdOutputHandle);
            error = DuplicateStandardHandle(StdErrorHandle);
            IntPtr attributeSize = IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref attributeSize);
            attributeList = Marshal.AllocHGlobal(attributeSize);
            Require(InitializeProcThreadAttributeList(attributeList, 2, 0, ref attributeSize), "InitializeProcThreadAttributeList");

            SecurityCapabilities capabilities = new SecurityCapabilities
            {
                AppContainerSid = appContainerSid,
                Capabilities = IntPtr.Zero,
                CapabilityCount = 0,
                Reserved = 0,
            };
            capabilityPointer = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(SecurityCapabilities)));
            Marshal.StructureToPtr(capabilities, capabilityPointer, false);
            Require(UpdateProcThreadAttribute(
                attributeList,
                0,
                new IntPtr(unchecked((int)ProcThreadAttributeSecurityCapabilities)),
                capabilityPointer,
                new IntPtr(Marshal.SizeOf(typeof(SecurityCapabilities))),
                IntPtr.Zero,
                IntPtr.Zero), "UpdateProcThreadAttribute security capabilities");

            IntPtr[] inheritedHandles = new[] { input, output, error };
            handleListPointer = Marshal.AllocHGlobal(IntPtr.Size * inheritedHandles.Length);
            Marshal.Copy(inheritedHandles, 0, handleListPointer, inheritedHandles.Length);
            Require(UpdateProcThreadAttribute(
                attributeList,
                0,
                new IntPtr(unchecked((int)ProcThreadAttributeHandleList)),
                handleListPointer,
                new IntPtr(IntPtr.Size * inheritedHandles.Length),
                IntPtr.Zero,
                IntPtr.Zero), "UpdateProcThreadAttribute handle list");

            StartupInfoEx startup = new StartupInfoEx();
            startup.StartupInfo.cb = Marshal.SizeOf(typeof(StartupInfoEx));
            startup.StartupInfo.dwFlags = StartfUseStdHandles;
            startup.StartupInfo.hStdInput = input;
            startup.StartupInfo.hStdOutput = output;
            startup.StartupInfo.hStdError = error;
            startup.lpAttributeList = attributeList;

            List<string> command = new List<string>();
            command.Add(options.Executable);
            command.AddRange(options.Arguments);
            StringBuilder commandLine = new StringBuilder(String.Join(" ", command.ConvertAll(Quote).ToArray()));
            environment = ChildEnvironment(options);
            Require(CreateProcess(
                options.Executable,
                commandLine,
                IntPtr.Zero,
                IntPtr.Zero,
                true,
                CreateSuspended | CreateNoWindow | CreateUnicodeEnvironment | ExtendedStartupInfoPresent,
                environment,
                options.RunRoot,
                ref startup,
                out process), "CreateProcessW AppContainer");

            job = CreateJobObject(IntPtr.Zero, null);
            if (job == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateJobObjectW failed");
            JobObjectExtendedLimitInformation limits = new JobObjectExtendedLimitInformation();
            // User-time budget of this run mode (see CapabilityInspectionCpuSeconds /
            // DriverProbeCpuSeconds). The wall clock comes from --timeout-ms (the
            // driver probe runner's 20 s default) plus one second.
            limits.BasicLimitInformation.PerProcessUserTimeLimit = options.CpuSeconds * 10000000L;
            limits.BasicLimitInformation.LimitFlags = JobObjectLimitProcessTime | JobObjectLimitActiveProcess | JobObjectLimitKillOnJobClose;
            limits.BasicLimitInformation.ActiveProcessLimit = 1;
            IntPtr limitsPointer = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(JobObjectExtendedLimitInformation)));
            try
            {
                Marshal.StructureToPtr(limits, limitsPointer, false);
                Require(SetInformationJobObject(job, JobObjectExtendedLimitInformationClass, limitsPointer,
                    (uint)Marshal.SizeOf(typeof(JobObjectExtendedLimitInformation))), "SetInformationJobObject limits");
            }
            finally
            {
                Marshal.FreeHGlobal(limitsPointer);
            }
            IntPtr uiPointer = Marshal.AllocHGlobal(sizeof(uint));
            try
            {
                Marshal.WriteInt32(uiPointer, unchecked((int)JobObjectUiAllRestrictions));
                Require(SetInformationJobObject(job, JobObjectBasicUiRestrictionsClass, uiPointer, (uint)sizeof(uint)),
                    "SetInformationJobObject UI restrictions");
            }
            finally
            {
                Marshal.FreeHGlobal(uiPointer);
            }
            Require(AssignProcessToJobObject(job, process.hProcess), "AssignProcessToJobObject");
            assignedToJob = true;
            if (ResumeThread(process.hThread) == UInt32.MaxValue)
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), "ResumeThread failed");
            }

            uint wait = WaitForSingleObject(process.hProcess, (uint)(options.TimeoutMilliseconds + 1000));
            if (wait == WaitTimeout)
            {
                Require(TerminateJobObject(job, 124), "TerminateJobObject timeout");
                if (WaitForSingleObject(process.hProcess, 5000) != WaitObject0)
                {
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "timed-out AppContainer process did not exit");
                }
                processExited = true;
                return 124;
            }
            if (wait != WaitObject0) throw new Win32Exception(Marshal.GetLastWin32Error(), "WaitForSingleObject failed");
            processExited = true;
            uint exitCode;
            Require(GetExitCodeProcess(process.hProcess, out exitCode), "GetExitCodeProcess");
            return unchecked((int)exitCode);
        }
        finally
        {
            if (process.hProcess != IntPtr.Zero && !processExited)
            {
                if (assignedToJob && job != IntPtr.Zero) TerminateJobObject(job, 125);
                else TerminateProcess(process.hProcess, 125);
                WaitForSingleObject(process.hProcess, 5000);
            }
            if (process.hThread != IntPtr.Zero) CloseHandle(process.hThread);
            if (process.hProcess != IntPtr.Zero) CloseHandle(process.hProcess);
            if (job != IntPtr.Zero) CloseHandle(job);
            if (attributeList != IntPtr.Zero) DeleteProcThreadAttributeList(attributeList);
            if (attributeList != IntPtr.Zero) Marshal.FreeHGlobal(attributeList);
            if (capabilityPointer != IntPtr.Zero) Marshal.FreeHGlobal(capabilityPointer);
            if (handleListPointer != IntPtr.Zero) Marshal.FreeHGlobal(handleListPointer);
            if (environment != IntPtr.Zero) Marshal.FreeHGlobal(environment);
            if (input != IntPtr.Zero) CloseHandle(input);
            if (output != IntPtr.Zero) CloseHandle(output);
            if (error != IntPtr.Zero) CloseHandle(error);
        }
    }

    private static int Main(string[] arguments)
    {
        IntPtr sid = IntPtr.Zero;
        try
        {
            if (arguments.Length > 0 && arguments[0] == "--proxy-pipe")
            {
                return ProxyPipe(arguments);
            }
            sid = AppContainerSid();
            SecurityIdentifier identifier = new SecurityIdentifier(sid);
            if (arguments.Length == 1 && arguments[0] == "--self-test")
            {
                Console.Out.WriteLine("{\"providerId\":\"qdevbot.windows-appcontainer-job\",\"policyRevision\":\"qdevbot.windows-appcontainer-job/3\",\"appContainerSid\":\"" + identifier.Value + "\"}");
                return 0;
            }
            if (arguments.Length > 0 && arguments[0] == "--prepare-runtime")
            {
                PrepareRuntime(ParseRuntimePreparation(arguments), sid);
                Console.Out.WriteLine("{\"prepared\":true}");
                return 0;
            }
            return Run(Parse(arguments), sid);
        }
        catch (Exception error)
        {
            Console.Error.WriteLine("qdevbot Windows sandbox host failed: " + error.Message);
            return 125;
        }
        finally
        {
            if (sid != IntPtr.Zero) FreeSid(sid);
        }
    }
}
