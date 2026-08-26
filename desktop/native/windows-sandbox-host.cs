using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;

internal static class QDevBotWindowsSandboxHost
{
    private const string ProfileNamePrefix = "QDevBot.DriverSandbox.v2.";
    private const int ErrorAlreadyExistsHresult = unchecked((int)0x800700B7);
    private const uint CreateSuspended = 0x00000004;
    private const uint CreateNoWindow = 0x08000000;
    private const uint ExtendedStartupInfoPresent = 0x00080000;
    private const int StartfUseStdHandles = 0x00000100;
    private const int StdInputHandle = -10;
    private const int StdOutputHandle = -11;
    private const int StdErrorHandle = -12;
    private const uint DuplicateSameAccess = 0x00000002;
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
    private static extern bool CloseHandle(IntPtr handle);

    private sealed class Options
    {
        public string RunRoot;
        public string RuntimeRoot;
        public string BaseRuntimeRoot;
        public int TimeoutMilliseconds;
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
            Require(CreateProcess(
                options.Executable,
                commandLine,
                IntPtr.Zero,
                IntPtr.Zero,
                true,
                CreateSuspended | CreateNoWindow | ExtendedStartupInfoPresent,
                IntPtr.Zero,
                options.RunRoot,
                ref startup,
                out process), "CreateProcessW AppContainer");

            job = CreateJobObject(IntPtr.Zero, null);
            if (job == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateJobObjectW failed");
            JobObjectExtendedLimitInformation limits = new JobObjectExtendedLimitInformation();
            limits.BasicLimitInformation.PerProcessUserTimeLimit = 8L * 10000000L;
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
            sid = AppContainerSid();
            SecurityIdentifier identifier = new SecurityIdentifier(sid);
            if (arguments.Length == 1 && arguments[0] == "--self-test")
            {
                Console.Out.WriteLine("{\"providerId\":\"qdevbot.windows-appcontainer-job\",\"policyRevision\":\"qdevbot.windows-appcontainer-job/2\",\"appContainerSid\":\"" + identifier.Value + "\"}");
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
