using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;

internal static class QDevBotProcessEnvironment
{
    private const uint ProcessQueryInformation = 0x0400;
    private const uint ProcessQueryLimitedInformation = 0x1000;
    private const uint ProcessVmRead = 0x0010;
    private const uint TokenQuery = 0x0008;
    private const int TokenUser = 1;
    private const uint MemCommit = 0x1000;
    private const uint PageGuard = 0x100;
    private const uint PageNoAccess = 0x01;
    private const int MaximumEnvironmentBytes = 4 * 1024 * 1024;

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessBasicInformation
    {
        public IntPtr Reserved1;
        public IntPtr PebBaseAddress;
        public IntPtr Reserved2_0;
        public IntPtr Reserved2_1;
        public IntPtr UniqueProcessId;
        public IntPtr Reserved3;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MemoryBasicInformation
    {
        public IntPtr BaseAddress;
        public IntPtr AllocationBase;
        public uint AllocationProtect;
        public UIntPtr RegionSize;
        public uint State;
        public uint Protect;
        public uint Type;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inheritHandle, int processId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool ReadProcessMemory(IntPtr process, IntPtr address, byte[] buffer, int size, out IntPtr bytesRead);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern UIntPtr VirtualQueryEx(IntPtr process, IntPtr address, out MemoryBasicInformation information, UIntPtr length);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool IsWow64Process(IntPtr process, out bool wow64);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr handle);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(IntPtr process, uint desiredAccess, out IntPtr token);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetTokenInformation(IntPtr token, int informationClass, IntPtr information, int informationLength, out int returnLength);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode, EntryPoint = "ConvertSidToStringSidW")]
    private static extern bool ConvertSidToStringSid(IntPtr sid, out IntPtr stringSid);

    [DllImport("ntdll.dll")]
    private static extern int NtQueryInformationProcess(
        IntPtr process,
        int informationClass,
        out ProcessBasicInformation information,
        int informationLength,
        out int returnLength);

    private static byte[] ReadBytes(IntPtr process, IntPtr address, int count)
    {
        var buffer = new byte[count];
        IntPtr bytesRead;
        if (!ReadProcessMemory(process, address, buffer, count, out bytesRead) || bytesRead.ToInt64() != count)
        {
            throw new Win32Exception(Marshal.GetLastWin32Error(), "ReadProcessMemory failed");
        }
        return buffer;
    }

    private static IntPtr ReadPointer(IntPtr process, IntPtr address)
    {
        return new IntPtr(BitConverter.ToInt64(ReadBytes(process, address, 8), 0));
    }

    private static string ReadEnvironment(int processId)
    {
        if (IntPtr.Size != 8) throw new InvalidOperationException("The release helper requires a native x64 host process.");
        var process = OpenProcess(ProcessQueryInformation | ProcessVmRead, false, processId);
        if (process == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "OpenProcess failed");
        try
        {
            bool wow64;
            if (!IsWow64Process(process, out wow64)) throw new Win32Exception(Marshal.GetLastWin32Error(), "IsWow64Process failed");
            if (wow64) throw new InvalidOperationException("A 32-bit package process cannot satisfy the x64 release boundary.");

            ProcessBasicInformation basic;
            int returned;
            var status = NtQueryInformationProcess(process, 0, out basic, Marshal.SizeOf(typeof(ProcessBasicInformation)), out returned);
            if (status != 0 || basic.PebBaseAddress == IntPtr.Zero)
            {
                throw new InvalidOperationException("NtQueryInformationProcess failed with status 0x" + status.ToString("X8"));
            }
            var parameters = ReadPointer(process, IntPtr.Add(basic.PebBaseAddress, 0x20));
            if (parameters == IntPtr.Zero) throw new InvalidOperationException("The target process has no RTL_USER_PROCESS_PARAMETERS.");
            var environment = ReadPointer(process, IntPtr.Add(parameters, 0x80));
            if (environment == IntPtr.Zero) throw new InvalidOperationException("The target process has no environment block.");

            var bytes = new List<byte>();
            var cursor = environment;
            while (bytes.Count < MaximumEnvironmentBytes)
            {
                MemoryBasicInformation region;
                if (VirtualQueryEx(process, cursor, out region, (UIntPtr)Marshal.SizeOf(typeof(MemoryBasicInformation))) == UIntPtr.Zero)
                {
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "VirtualQueryEx failed");
                }
                if (region.State != MemCommit || (region.Protect & (PageGuard | PageNoAccess)) != 0)
                {
                    throw new InvalidOperationException("The environment block crossed an unreadable memory region.");
                }
                var regionEnd = region.BaseAddress.ToInt64() + checked((long)region.RegionSize.ToUInt64());
                var available = regionEnd - cursor.ToInt64();
                if (available <= 0) throw new InvalidOperationException("VirtualQueryEx returned a non-advancing region.");
                var count = (int)Math.Min(available, MaximumEnvironmentBytes - bytes.Count);
                var chunk = ReadBytes(process, cursor, count);
                var prior = bytes.Count;
                bytes.AddRange(chunk);
                var start = Math.Max(0, prior - 4);
                if ((start & 1) != 0) start++;
                for (var index = start; index + 3 < bytes.Count; index += 2)
                {
                    if (bytes[index] == 0 && bytes[index + 1] == 0 && bytes[index + 2] == 0 && bytes[index + 3] == 0)
                    {
                        return Encoding.Unicode.GetString(bytes.ToArray(), 0, index);
                    }
                }
                cursor = new IntPtr(cursor.ToInt64() + count);
            }
            throw new InvalidOperationException("The process environment exceeded the 4 MiB evidence bound.");
        }
        finally
        {
            CloseHandle(process);
        }
    }

    private static string ReadOwnerSid(int processId)
    {
        var process = OpenProcess(ProcessQueryLimitedInformation, false, processId);
        if (process == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "OpenProcess failed");
        try
        {
            IntPtr token;
            if (!OpenProcessToken(process, TokenQuery, out token))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), "OpenProcessToken failed");
            }
            try
            {
                int required;
                GetTokenInformation(token, TokenUser, IntPtr.Zero, 0, out required);
                if (required < IntPtr.Size) throw new InvalidOperationException("GetTokenInformation returned an invalid TokenUser size.");
                var buffer = Marshal.AllocHGlobal(required);
                try
                {
                    if (!GetTokenInformation(token, TokenUser, buffer, required, out required))
                    {
                        throw new Win32Exception(Marshal.GetLastWin32Error(), "GetTokenInformation failed");
                    }
                    var sid = Marshal.ReadIntPtr(buffer);
                    IntPtr stringSid;
                    if (!ConvertSidToStringSid(sid, out stringSid))
                    {
                        throw new Win32Exception(Marshal.GetLastWin32Error(), "ConvertSidToStringSid failed");
                    }
                    try
                    {
                        return Marshal.PtrToStringUni(stringSid);
                    }
                    finally
                    {
                        LocalFree(stringSid);
                    }
                }
                finally
                {
                    Marshal.FreeHGlobal(buffer);
                }
            }
            finally
            {
                CloseHandle(token);
            }
        }
        finally
        {
            CloseHandle(process);
        }
    }

    public static int Main(string[] arguments)
    {
        var rows = new List<Dictionary<string, object>>();
        foreach (var argument in arguments)
        {
            int processId;
            if (!Int32.TryParse(argument, out processId) || processId <= 1) return 64;
            var row = new Dictionary<string, object>();
            row["pid"] = processId;
            try
            {
                row["environment"] = ReadEnvironment(processId);
                row["error"] = null;
            }
            catch (Exception error)
            {
                row["environment"] = null;
                row["error"] = error.GetType().Name + ": " + error.Message;
            }
            try
            {
                row["sid"] = ReadOwnerSid(processId);
                row["sidError"] = null;
            }
            catch (Exception error)
            {
                row["sid"] = "";
                row["sidError"] = error.GetType().Name + ": " + error.Message;
            }
            rows.Add(row);
        }
        Console.OutputEncoding = Encoding.UTF8;
        Console.WriteLine(new JavaScriptSerializer().Serialize(rows));
        return 0;
    }
}
