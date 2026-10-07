using Microsoft.Win32;
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;

namespace QDevBotInstaller
{
    public sealed class PayloadFile
    {
        public string path { get; set; }
        public string sha256 { get; set; }
        public long size { get; set; }
        public bool pe { get; set; }
    }

    public sealed class InstallerManifest
    {
        public int schemaVersion { get; set; }
        public string kind { get; set; }
        public string productId { get; set; }
        public string architecture { get; set; }
        public string applicationDirectory { get; set; }
        public string applicationExecutable { get; set; }
        public string packageManifestFile { get; set; }
        public string packageManifestSha256 { get; set; }
        public string applicationSha256 { get; set; }
        public string filesSha256 { get; set; }
        public int fileCount { get; set; }
        public long totalBytes { get; set; }
        public string authenticodeStatus { get; set; }
        public string signerThumbprint { get; set; }
        public string appUserModelId { get; set; }
        public string urlProtocol { get; set; }
        public string shellName { get; set; }
        public string installDirectoryName { get; set; }
        public PayloadFile[] files { get; set; }
    }

    public sealed class InstallState
    {
        public int schemaVersion { get; set; }
        public string productId { get; set; }
        public string installRoot { get; set; }
        public string applicationExecutable { get; set; }
        public string packageManifestFile { get; set; }
        public string packageManifestSha256 { get; set; }
        public string installerManifestSha256 { get; set; }
        public string authenticodeStatus { get; set; }
        public string signerThumbprint { get; set; }
        public string urlProtocol { get; set; }
        public string appUserModelId { get; set; }
        public string installedAtUtc { get; set; }
    }

    internal static class NativeSignature
    {
        private const uint WTD_UI_NONE = 2;
        private const uint WTD_REVOKE_WHOLECHAIN = 1;
        private const uint WTD_CHOICE_FILE = 1;
        private const uint WTD_STATEACTION_IGNORE = 0;
        private const uint WTD_CACHE_ONLY_URL_RETRIEVAL = 0x00001000;
        private static readonly Guid WinTrustActionGenericVerifyV2 = new Guid("00AAC56B-CD44-11d0-8CC2-00C04FC295EE");

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct WINTRUST_FILE_INFO
        {
            public uint cbStruct;
            [MarshalAs(UnmanagedType.LPWStr)] public string pcwszFilePath;
            public IntPtr hFile;
            public IntPtr pgKnownSubject;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct WINTRUST_DATA
        {
            public uint cbStruct;
            public IntPtr pPolicyCallbackData;
            public IntPtr pSIPClientData;
            public uint dwUIChoice;
            public uint fdwRevocationChecks;
            public uint dwUnionChoice;
            public IntPtr pFile;
            public uint dwStateAction;
            public IntPtr hWVTStateData;
            [MarshalAs(UnmanagedType.LPWStr)] public string pwszURLReference;
            public uint dwProvFlags;
            public uint dwUIContext;
        }

        [DllImport("wintrust.dll", ExactSpelling = true, SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern int WinVerifyTrust(IntPtr hwnd, [MarshalAs(UnmanagedType.LPStruct)] Guid action, IntPtr data);

        public static void Verify(string path, string expectedThumbprint)
        {
            WINTRUST_FILE_INFO file = new WINTRUST_FILE_INFO();
            file.cbStruct = (uint)Marshal.SizeOf(typeof(WINTRUST_FILE_INFO));
            file.pcwszFilePath = path;
            IntPtr filePointer = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(WINTRUST_FILE_INFO)));
            IntPtr dataPointer = IntPtr.Zero;
            try
            {
                Marshal.StructureToPtr(file, filePointer, false);
                WINTRUST_DATA data = new WINTRUST_DATA();
                data.cbStruct = (uint)Marshal.SizeOf(typeof(WINTRUST_DATA));
                data.dwUIChoice = WTD_UI_NONE;
                data.fdwRevocationChecks = WTD_REVOKE_WHOLECHAIN;
                data.dwUnionChoice = WTD_CHOICE_FILE;
                data.pFile = filePointer;
                data.dwStateAction = WTD_STATEACTION_IGNORE;
                data.dwProvFlags = WTD_CACHE_ONLY_URL_RETRIEVAL;
                dataPointer = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(WINTRUST_DATA)));
                Marshal.StructureToPtr(data, dataPointer, false);
                int result = WinVerifyTrust(IntPtr.Zero, WinTrustActionGenericVerifyV2, dataPointer);
                if (result != 0) throw new InvalidDataException(String.Format(CultureInfo.InvariantCulture, "Authenticode verification failed (0x{0:X8}): {1}", result, path));
            }
            finally
            {
                if (dataPointer != IntPtr.Zero) Marshal.FreeHGlobal(dataPointer);
                Marshal.FreeHGlobal(filePointer);
            }

            X509Certificate certificate = X509Certificate.CreateFromSignedFile(path);
            X509Certificate2 signer = new X509Certificate2(certificate);
            string thumbprint = (signer.Thumbprint ?? String.Empty).Replace(" ", String.Empty).ToUpperInvariant();
            if (!String.Equals(thumbprint, expectedThumbprint, StringComparison.Ordinal))
                throw new InvalidDataException("Authenticode signer does not match the release manifest: " + path);
        }
    }

    internal static class Shortcut
    {
        [ComImport, Guid("00021401-0000-0000-C000-000000000046")]
        private class ShellLink { }

        [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("000214F9-0000-0000-C000-000000000046")]
        private interface IShellLinkW
        {
            void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder file, int length, IntPtr findData, uint flags);
            void GetIDList(out IntPtr itemIdList);
            void SetIDList(IntPtr itemIdList);
            void GetDescription([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder name, int length);
            void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string name);
            void GetWorkingDirectory([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder directory, int length);
            void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string directory);
            void GetArguments([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder arguments, int length);
            void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string arguments);
            void GetHotkey(out short hotkey);
            void SetHotkey(short hotkey);
            void GetShowCmd(out int command);
            void SetShowCmd(int command);
            void GetIconLocation([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path, int length, out int index);
            void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string path, int index);
            void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string path, uint reserved);
            void Resolve(IntPtr window, uint flags);
            void SetPath([MarshalAs(UnmanagedType.LPWStr)] string path);
        }

        [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("0000010b-0000-0000-C000-000000000046")]
        private interface IPersistFile
        {
            void GetClassID(out Guid classId);
            [PreserveSig] int IsDirty();
            void Load([MarshalAs(UnmanagedType.LPWStr)] string file, uint mode);
            void Save([MarshalAs(UnmanagedType.LPWStr)] string file, [MarshalAs(UnmanagedType.Bool)] bool remember);
            void SaveCompleted([MarshalAs(UnmanagedType.LPWStr)] string file);
            void GetCurFile([Out, MarshalAs(UnmanagedType.LPWStr)] out string file);
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct PropertyKey { public Guid formatId; public uint propertyId; }

        [StructLayout(LayoutKind.Explicit)]
        private struct PropVariant
        {
            [FieldOffset(0)] public ushort type;
            [FieldOffset(8)] public IntPtr pointer;
        }

        [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99")]
        private interface IPropertyStore
        {
            void GetCount(out uint count);
            void GetAt(uint index, out PropertyKey key);
            void GetValue(ref PropertyKey key, out PropVariant value);
            void SetValue(ref PropertyKey key, ref PropVariant value);
            void Commit();
        }

        private static readonly PropertyKey AppUserModelIdKey = new PropertyKey {
            formatId = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), propertyId = 5 };
        private const ushort VT_LPWSTR = 31;

        private struct ShortcutIdentity
        {
            public string target;
            public string arguments;
            public string appUserModelId;
        }

        public static void Create(string linkPath, string target, string workingDirectory, string description, string appUserModelId, string arguments)
        {
            IShellLinkW link = (IShellLinkW)new ShellLink();
            try
            {
                link.SetPath(target);
                link.SetArguments(arguments);
                link.SetWorkingDirectory(workingDirectory);
                link.SetDescription(description);
                link.SetIconLocation(target, 0);
                IPropertyStore store = (IPropertyStore)link;
                PropertyKey key = AppUserModelIdKey;
                PropVariant value = new PropVariant { type = VT_LPWSTR, pointer = Marshal.StringToCoTaskMemUni(appUserModelId) };
                try
                {
                    store.SetValue(ref key, ref value);
                    store.Commit();
                }
                finally { Marshal.FreeCoTaskMem(value.pointer); }
                ((IPersistFile)link).Save(linkPath, true);
            }
            finally
            {
                if (Marshal.IsComObject(link)) Marshal.FinalReleaseComObject(link);
            }
            Validate(linkPath, target, appUserModelId, arguments, true);
        }

        public static void Validate(string linkPath, string target, string appUserModelId, string arguments)
        {
            Validate(linkPath, target, appUserModelId, arguments, false);
        }

        private static void Validate(string linkPath, string target, string appUserModelId, string arguments, bool allowTransientMissingAppUserModelId)
        {
            ShortcutIdentity actual = new ShortcutIdentity();
            bool containsAppUserModelId = false;
            for (int attempt = 0; attempt < 20; attempt++)
            {
                actual = ReadIdentity(linkPath);
                containsAppUserModelId = ContainsUtf16String(linkPath, appUserModelId);
                if (Matches(actual, target, appUserModelId, arguments)) return;
                if (Program.SamePath(actual.target, target) && actual.arguments == arguments && containsAppUserModelId) return;
                if (allowTransientMissingAppUserModelId &&
                    Program.SamePath(actual.target, target) &&
                    actual.arguments == arguments &&
                    String.IsNullOrEmpty(actual.appUserModelId)) return;
                Thread.Sleep(100);
            }
            throw new InvalidDataException(
                "Windows shortcut readback does not match the installed application identity: " + linkPath +
                "; expected target=" + target +
                ", actual target=" + actual.target +
                ", expected arguments=" + arguments +
                ", actual arguments=" + actual.arguments +
                ", expected AppUserModelID=" + appUserModelId +
                ", actual AppUserModelID=" + actual.appUserModelId +
                ", shortcut contains expected AppUserModelID=" + containsAppUserModelId.ToString(CultureInfo.InvariantCulture));
        }

        private static ShortcutIdentity ReadIdentity(string linkPath)
        {
            IShellLinkW link = (IShellLinkW)new ShellLink();
            try
            {
                ((IPersistFile)link).Load(linkPath, 0);
                StringBuilder actualTarget = new StringBuilder(32768);
                StringBuilder actualArguments = new StringBuilder(32768);
                link.GetPath(actualTarget, actualTarget.Capacity, IntPtr.Zero, 0);
                link.GetArguments(actualArguments, actualArguments.Capacity);
                PropertyKey key = AppUserModelIdKey;
                PropVariant value;
                ((IPropertyStore)link).GetValue(ref key, out value);
                string actualId = value.type == VT_LPWSTR ? Marshal.PtrToStringUni(value.pointer) : String.Empty;
                return new ShortcutIdentity {
                    target = actualTarget.ToString(),
                    arguments = actualArguments.ToString(),
                    appUserModelId = actualId,
                };
            }
            finally
            {
                if (Marshal.IsComObject(link)) Marshal.FinalReleaseComObject(link);
            }
        }

        private static bool Matches(ShortcutIdentity actual, string target, string appUserModelId, string arguments)
        {
            return Program.SamePath(actual.target, target) && actual.arguments == arguments && actual.appUserModelId == appUserModelId;
        }

        private static bool ContainsUtf16String(string path, string value)
        {
            byte[] content = File.ReadAllBytes(ExtendedPath(path));
            byte[] needle = Encoding.Unicode.GetBytes(value);
            if (needle.Length == 0 || content.Length < needle.Length) return false;
            for (int offset = 0; offset <= content.Length - needle.Length; offset++)
            {
                bool matched = true;
                for (int index = 0; index < needle.Length; index++)
                {
                    if (content[offset + index] != needle[index])
                    {
                        matched = false;
                        break;
                    }
                }
                if (matched) return true;
            }
            return false;
        }

        private static string ExtendedPath(string path)
        {
            string full = Path.GetFullPath(path);
            if (full.StartsWith(@"\\", StringComparison.Ordinal)) return @"\\?\UNC\" + full.Substring(2);
            return @"\\?\" + full;
        }
    }

    internal static class Program
    {
        private const string ResourceName = "QDevBot.Installer.Manifest.json";
        private const string StateFile = "INSTALL-STATE.json";
        private const string UninstallerFile = "Uninstall QDevBot Desktop.exe";
        private const string LongPathPrefix = @"\\?\";
        private const string LongUncPathPrefix = @"\\?\UNC\";
        private const int MaxFiles = 100000;
        private const long MaxBytes = 8L * 1024L * 1024L * 1024L;
        private static readonly Regex Hash = new Regex("^[a-f0-9]{64}$", RegexOptions.CultureInvariant);
        private static readonly Regex Thumbprint = new Regex("^[A-F0-9]{40}$", RegexOptions.CultureInvariant);
        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = Int32.MaxValue, RecursionLimit = 100 };

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int MessageBoxW(IntPtr window, string text, string caption, uint type);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool MoveFileEx(string existingFile, string newFile, uint flags);

        private static void Log(string message)
        {
            try { Console.Error.WriteLine("[windows-installer] " + message); } catch { }
        }

        [STAThread]
        private static int Main(string[] args)
        {
            EnableLongPathSupport();
            bool interactive = args.Length == 0;
            bool cleanup = args.Length > 0 && args[0] == "--cleanup";
            bool verifyOnly = args.Length == 1 && args[0] == "--verify";
            bool verifyInstalled = args.Length == 1 && args[0] == "--verify-installed";
            try
            {
                byte[] manifestBytes;
                InstallerManifest manifest = ReadManifest(out manifestBytes);
                ValidateManifest(manifest);
                string self = CanonicalFile(Assembly.GetExecutingAssembly().Location, "Installer executable");
                if (RequiresAuthenticode(manifest)) NativeSignature.Verify(self, manifest.signerThumbprint);
                if (cleanup) return Cleanup(args, self, manifest, HashBytes(manifestBytes));

                using (Mutex mutex = new Mutex(false, "Local\\QDevBot.Desktop.Installer"))
                {
                    if (!mutex.WaitOne(TimeSpan.FromMinutes(2))) throw new InvalidOperationException("Another QDevBot Desktop installer is still running.");
                    try
                    {
                        if (args.Length == 0 || (args.Length == 1 && args[0] == "--install"))
                        {
                            Install(self, manifest, HashBytes(manifestBytes));
                            if (interactive) MessageBoxW(IntPtr.Zero, "QDevBot Desktop was installed successfully.", "QDevBot Desktop", 0x40);
                            return 0;
                        }
                        if (args.Length == 1 && args[0] == "--verify")
                        {
                            Log("verify: checking embedded payload");
                            VerifyPayload(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "payload"), manifest, false, true);
                            Log("verify: complete");
                            return 0;
                        }
                        if (verifyInstalled)
                        {
                            string root = InstallRoot(manifest);
                            if (!SamePath(self, Path.Combine(root, UninstallerFile)))
                                throw new InvalidOperationException("Installed verification must run from the installed uninstaller.");
                            Log("verify-installed: checking installation state");
                            ReadState(root, manifest, HashBytes(manifestBytes));
                            Log("verify-installed: checking installed payload");
                            VerifyPayload(root, manifest, true, true);
                            Log("verify-installed: checking shell registration");
                            ValidateRegistration(root, manifest);
                            Log("verify-installed: complete");
                            return 0;
                        }
                        if (args.Length == 1 && args[0] == "--uninstall")
                        {
                            Uninstall(self, manifest, HashBytes(manifestBytes));
                            if (interactive) MessageBoxW(IntPtr.Zero, "QDevBot Desktop was removed. Projects, experiments, logs, and user settings were not deleted.", "QDevBot Desktop", 0x40);
                            return 0;
                        }
                        throw new ArgumentException("Usage: installer [--install|--verify|--verify-installed|--uninstall]");
                    }
                    finally { mutex.ReleaseMutex(); }
                }
            }
            catch (Exception error)
            {
                Console.Error.WriteLine(error.ToString());
                if (interactive) MessageBoxW(IntPtr.Zero, error.Message, "QDevBot Desktop installer failed", 0x10);
                return 1;
            }
        }

        private static InstallerManifest ReadManifest(out byte[] bytes)
        {
            using (Stream stream = Assembly.GetExecutingAssembly().GetManifestResourceStream(ResourceName))
            {
                if (stream == null || stream.Length <= 0 || stream.Length > 64L * 1024L * 1024L)
                    throw new InvalidDataException("The installer has no bounded embedded release manifest.");
                using (MemoryStream buffer = new MemoryStream())
                {
                    stream.CopyTo(buffer);
                    bytes = buffer.ToArray();
                }
            }
            return Json.Deserialize<InstallerManifest>(Encoding.UTF8.GetString(bytes));
        }

        private static void ValidateManifest(InstallerManifest manifest)
        {
            if (manifest == null || manifest.schemaVersion != 1 || manifest.kind != "qdevbot-windows-user-installer" ||
                manifest.productId != "QDevBot.Desktop" || manifest.architecture != "x64" ||
                manifest.applicationDirectory != "VSCode-win32-x64" || manifest.applicationExecutable != "VSCode-win32-x64/QDevBot Desktop.exe" ||
                manifest.packageManifestFile != "PACKAGE-windows-x64.json" || manifest.appUserModelId != "QDevBot.Desktop" ||
                manifest.urlProtocol != "qdevbot-desktop" || manifest.shellName != "QDevBot Desktop" ||
                manifest.installDirectoryName != "QDevBot Desktop" || !Hash.IsMatch(manifest.packageManifestSha256 ?? String.Empty) ||
                !Hash.IsMatch(manifest.applicationSha256 ?? String.Empty) || !Hash.IsMatch(manifest.filesSha256 ?? String.Empty) ||
                !ValidAuthenticodeIdentity(manifest) || manifest.files == null ||
                manifest.files.Length == 0 || manifest.files.Length != manifest.fileCount || manifest.files.Length > MaxFiles ||
                manifest.totalBytes <= 0 || manifest.totalBytes > MaxBytes)
                throw new InvalidDataException("The installer release manifest is invalid.");
            HashSet<string> paths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            long total = 0;
            foreach (PayloadFile file in manifest.files)
            {
                ValidateRelativePath(file.path);
                if (!paths.Add(file.path) || !Hash.IsMatch(file.sha256 ?? String.Empty) || file.size < 0 || file.size > MaxBytes ||
                    file.pe != Regex.IsMatch(file.path, "\\.(exe|dll|node)$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant))
                    throw new InvalidDataException("The installer contains an unsafe or duplicate payload entry.");
                checked { total += file.size; }
            }
            if (total != manifest.totalBytes) throw new InvalidDataException("The installer payload size is inconsistent.");
        }

        private static bool ValidAuthenticodeIdentity(InstallerManifest manifest)
        {
            return (manifest.authenticodeStatus == "verified" && Thumbprint.IsMatch(manifest.signerThumbprint ?? String.Empty)) ||
                (manifest.authenticodeStatus == "unsigned" && String.IsNullOrEmpty(manifest.signerThumbprint));
        }

        private static bool RequiresAuthenticode(InstallerManifest manifest)
        {
            return manifest.authenticodeStatus == "verified";
        }

        private static void ValidateRelativePath(string path)
        {
            if (String.IsNullOrEmpty(path) || path.Length > 32767 || path.IndexOf('\\') >= 0 || path.StartsWith("/", StringComparison.Ordinal) ||
                path.IndexOf(':') >= 0 || path.Split('/').Any(part => part.Length == 0 || part == "." || part == ".."))
                throw new InvalidDataException("The installer contains an unsafe payload path.");
        }

        private static string InstallRoot(InstallerManifest manifest)
        {
            string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            if (String.IsNullOrEmpty(local)) throw new InvalidOperationException("Windows did not report LocalApplicationData.");
            return Path.GetFullPath(Path.Combine(local, "Programs", manifest.installDirectoryName));
        }

        private static string ProgramsShortcut(InstallerManifest manifest)
        {
            string programs = Environment.GetFolderPath(Environment.SpecialFolder.Programs);
            if (String.IsNullOrEmpty(programs)) throw new InvalidOperationException("Windows did not report the Start Menu Programs folder.");
            return Path.Combine(programs, manifest.shellName + ".lnk");
        }

        private static string DesktopShortcut(InstallerManifest manifest)
        {
            string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
            return String.IsNullOrEmpty(desktop) ? null : Path.Combine(desktop, manifest.shellName + ".lnk");
        }

        private static void Install(string self, InstallerManifest manifest, string manifestHash)
        {
            string source = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "payload");
            Log("install: verifying source payload");
            VerifyPayload(source, manifest, false, true);
            string target = InstallRoot(manifest);
            string parent = Path.GetDirectoryName(target);
            CreateDirectory(parent);
            RejectReparsePoint(parent, "Installation parent");
            string stage = Path.Combine(parent, ".QDevBot Desktop.installing");
            string backup = Path.Combine(parent, ".QDevBot Desktop.backup");
            Log("install: recovering any interrupted install");
            RecoverInterruptedInstall(target, stage, backup, manifest);
            bool hadPrevious = DirectoryExists(target);
            if (hadPrevious) ReadOwnedState(target, manifest);

            DeleteControlledDirectory(stage, parent, ".QDevBot Desktop.installing", false);
            CreateDirectory(stage);
            try
            {
                Log("install: copying payload to staging");
                CopyDirectory(source, stage);
                Log("install: staging uninstaller");
                string uninstaller = Path.Combine(stage, UninstallerFile);
                CopyFile(self, uninstaller, false);
                if (HashFile(uninstaller) != HashFile(self)) throw new InvalidDataException("The staged uninstaller does not match the running installer.");
                if (RequiresAuthenticode(manifest)) NativeSignature.Verify(uninstaller, manifest.signerThumbprint);
                WriteState(stage, target, manifest, manifestHash);
                Log("install: verifying staging payload");
                VerifyPayload(stage, manifest, true, true);

                if (hadPrevious) MoveDirectory(target, backup);
                try
                {
                    Log("install: moving staging into install root");
                    MoveDirectory(stage, target);
                    Log("install: registering URL protocol");
                    RegisterProtocol(target, manifest);
                    Log("install: registering shell shortcuts");
                    RegisterShortcut(target, manifest);
                    Log("install: verifying installed payload");
                    VerifyPayload(target, manifest, true, true);
                    ReadState(target, manifest, manifestHash);
                    DeleteControlledDirectory(backup, parent, ".QDevBot Desktop.backup", false);
                    Log("install: complete");
                }
                catch
                {
                    BestEffortDeleteDirectory(target, parent);
                    if (DirectoryExists(backup)) MoveDirectory(backup, target);
                    if (!hadPrevious) BestEffortRemoveRegistration(target, manifest);
                    throw;
                }
            }
            finally { DeleteControlledDirectory(stage, parent, ".QDevBot Desktop.installing", false); }
        }

        private static void RecoverInterruptedInstall(string target, string stage, string backup, InstallerManifest manifest)
        {
            string parent = Path.GetDirectoryName(target);
            DeleteControlledDirectory(stage, parent, ".QDevBot Desktop.installing", false);
            if (!DirectoryExists(backup)) return;
            ReadOwnedState(backup, manifest);
            if (!DirectoryExists(target))
            {
                MoveDirectory(backup, target);
                return;
            }
            ReadOwnedState(target, manifest);
            BestEffortDeleteDirectory(target, parent);
            MoveDirectory(backup, target);
        }

        private static void WriteState(string stage, string target, InstallerManifest manifest, string manifestHash)
        {
            InstallState state = new InstallState {
                schemaVersion = 1,
                productId = manifest.productId,
                installRoot = target,
                applicationExecutable = manifest.applicationExecutable,
                packageManifestFile = manifest.packageManifestFile,
                packageManifestSha256 = manifest.packageManifestSha256,
                installerManifestSha256 = manifestHash,
                authenticodeStatus = manifest.authenticodeStatus,
                signerThumbprint = manifest.signerThumbprint,
                urlProtocol = manifest.urlProtocol,
                appUserModelId = manifest.appUserModelId,
                installedAtUtc = DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture),
            };
            string path = Path.Combine(stage, StateFile);
            string temporary = path + ".tmp";
            WriteTextFile(temporary, Json.Serialize(state), new UTF8Encoding(false));
            MoveFile(temporary, path);
        }

        private static InstallState ReadState(string root, InstallerManifest manifest, string requiredManifestHash)
        {
            string canonicalRoot = CanonicalDirectory(root, "Installed application root");
            string path = CanonicalFile(Path.Combine(canonicalRoot, StateFile), "Installation state");
            InstallState state = Json.Deserialize<InstallState>(ReadTextFile(path, Encoding.UTF8));
            if (state == null || state.schemaVersion != 1 || state.productId != manifest.productId || !SamePath(state.installRoot, InstallRoot(manifest)) ||
                state.applicationExecutable != manifest.applicationExecutable || state.packageManifestFile != manifest.packageManifestFile ||
                state.packageManifestSha256 != manifest.packageManifestSha256 || state.authenticodeStatus != manifest.authenticodeStatus ||
                state.signerThumbprint != manifest.signerThumbprint ||
                state.urlProtocol != manifest.urlProtocol || state.appUserModelId != manifest.appUserModelId ||
                !Hash.IsMatch(state.installerManifestSha256 ?? String.Empty) ||
                (requiredManifestHash != null && state.installerManifestSha256 != requiredManifestHash))
                throw new InvalidDataException("The existing installation state is absent, stale, or owned by another release.");
            return state;
        }

        private static InstallState ReadOwnedState(string root, InstallerManifest manifest)
        {
            string canonicalRoot = CanonicalDirectory(root, "Existing installation root");
            string statePath = CanonicalFile(Path.Combine(canonicalRoot, StateFile), "Existing installation state");
            InstallState state = Json.Deserialize<InstallState>(ReadTextFile(statePath, Encoding.UTF8));
            if (state == null || state.schemaVersion != 1 || state.productId != manifest.productId ||
                !SamePath(state.installRoot, InstallRoot(manifest)) || state.urlProtocol != manifest.urlProtocol ||
                state.appUserModelId != manifest.appUserModelId || state.authenticodeStatus != manifest.authenticodeStatus ||
                state.signerThumbprint != manifest.signerThumbprint ||
                !Hash.IsMatch(state.packageManifestSha256 ?? String.Empty) || !Hash.IsMatch(state.installerManifestSha256 ?? String.Empty) ||
                String.IsNullOrEmpty(state.applicationExecutable) || String.IsNullOrEmpty(state.packageManifestFile))
                throw new InvalidDataException("The existing installation is not owned by the same QDevBot Desktop release channel.");
            ValidateRelativePath(state.applicationExecutable);
            ValidateRelativePath(state.packageManifestFile);
            string packageManifest = CanonicalFile(Path.Combine(canonicalRoot, state.packageManifestFile.Replace('/', Path.DirectorySeparatorChar)), "Existing package manifest");
            if (HashFile(packageManifest) != state.packageManifestSha256)
                throw new InvalidDataException("The existing package manifest does not match its installation state.");
            string uninstaller = CanonicalFile(Path.Combine(canonicalRoot, UninstallerFile), "Existing uninstaller");
            if (RequiresAuthenticode(manifest)) NativeSignature.Verify(uninstaller, state.signerThumbprint);
            return state;
        }

        private static void VerifyPayload(string root, InstallerManifest manifest, bool installedExtras, bool verifySignatures)
        {
            string canonicalRoot = CanonicalDirectory(root, "Installer payload root");
            Dictionary<string, PayloadFile> expected = manifest.files.ToDictionary(file => file.path, StringComparer.OrdinalIgnoreCase);
            HashSet<string> observed = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            long total = 0;
            foreach (string filePath in EnumerateSafeFiles(canonicalRoot))
            {
                string relative = RelativePath(canonicalRoot, filePath);
                if (installedExtras && (relative == StateFile || relative == UninstallerFile)) continue;
                PayloadFile evidence;
                if (!expected.TryGetValue(relative, out evidence) || !observed.Add(relative))
                    throw new InvalidDataException("The installer payload contains an unmanifested file: " + relative);
                long size = FileLength(filePath);
                if (size != evidence.size || HashFile(filePath) != evidence.sha256)
                    throw new InvalidDataException("The installer payload file does not match its declared SHA-256 hash: " + relative);
                if (verifySignatures && RequiresAuthenticode(manifest) && evidence.pe) NativeSignature.Verify(filePath, manifest.signerThumbprint);
                checked { total += size; }
            }
            if (observed.Count != expected.Count || total != manifest.totalBytes)
                throw new InvalidDataException("The installer payload inventory is incomplete.");
            if (HashFile(Path.Combine(canonicalRoot, manifest.packageManifestFile)) != manifest.packageManifestSha256)
                throw new InvalidDataException("The package manifest readback does not match the installer.");
            string executable = Path.Combine(canonicalRoot, manifest.applicationExecutable.Replace('/', Path.DirectorySeparatorChar));
            CanonicalFile(executable, "Installed application executable");
            if (installedExtras)
            {
                string uninstaller = CanonicalFile(Path.Combine(canonicalRoot, UninstallerFile), "Installed uninstaller");
                if (RequiresAuthenticode(manifest)) NativeSignature.Verify(uninstaller, manifest.signerThumbprint);
                CanonicalFile(Path.Combine(canonicalRoot, StateFile), "Installation state");
            }
        }

        private static IEnumerable<string> EnumerateSafeFiles(string root)
        {
            Stack<string> pending = new Stack<string>();
            pending.Push(root);
            while (pending.Count > 0)
            {
                string directory = pending.Pop();
                RejectReparsePoint(directory, "Payload directory");
                string[] directories = GetDirectories(directory);
                Array.Sort(directories, StringComparer.OrdinalIgnoreCase);
                for (int index = directories.Length - 1; index >= 0; index--) pending.Push(directories[index]);
                string[] files = GetFiles(directory);
                Array.Sort(files, StringComparer.OrdinalIgnoreCase);
                foreach (string file in files)
                {
                    RejectReparsePoint(file, "Payload file");
                    yield return FullPath(file);
                }
            }
        }

        private static void CopyDirectory(string source, string destination)
        {
            Stack<string> pending = new Stack<string>();
            pending.Push(CanonicalDirectory(source, "Payload source"));
            while (pending.Count > 0)
            {
                string current = pending.Pop();
                RejectReparsePoint(current, "Payload source directory");
                string[] directories = GetDirectories(current);
                Array.Sort(directories, StringComparer.OrdinalIgnoreCase);
                for (int index = directories.Length - 1; index >= 0; index--)
                {
                    string directory = directories[index];
                    RejectReparsePoint(directory, "Payload source directory");
                    pending.Push(directory);
                }
                string[] files = GetFiles(current);
                Array.Sort(files, StringComparer.OrdinalIgnoreCase);
                foreach (string file in files)
                {
                    RejectReparsePoint(file, "Payload source file");
                    string target = Path.Combine(destination, RelativePath(source, file).Replace('/', Path.DirectorySeparatorChar));
                    CreateDirectory(Path.GetDirectoryName(target));
                    CopyFile(file, target, false);
                }
            }
        }

        private static string ProtocolCommand(string executable)
        {
            return Quote(executable) + " \"--open-url\" \"--\" \"%1\"";
        }

        private static string LegacyProtocolCommand(string executable)
        {
            return Quote(executable) + " --open-url -- \"%1\"";
        }

        private static bool IsOwnedProtocolCommand(string command, string executable)
        {
            return String.Equals(command, ProtocolCommand(executable), StringComparison.Ordinal) ||
                String.Equals(command, LegacyProtocolCommand(executable), StringComparison.Ordinal);
        }

        private static void RegisterProtocol(string root, InstallerManifest manifest)
        {
            string executable = Path.Combine(root, manifest.applicationExecutable.Replace('/', Path.DirectorySeparatorChar));
            string command = ProtocolCommand(executable);
            string keyPath = "Software\\Classes\\" + manifest.urlProtocol;
            using (RegistryKey existing = Registry.CurrentUser.OpenSubKey(keyPath))
            {
                if (existing != null)
                {
                    string prior = ReadRegistryString(existing, "shell\\open\\command", null);
                    if (!String.IsNullOrEmpty(prior) && !IsOwnedProtocolCommand(prior, executable))
                        throw new InvalidDataException("The qdevbot-desktop URL protocol is already owned by another command.");
                }
            }
            using (RegistryKey key = Registry.CurrentUser.CreateSubKey(keyPath))
            {
                key.SetValue(null, "URL:QDevBot Desktop", RegistryValueKind.String);
                key.SetValue("URL Protocol", String.Empty, RegistryValueKind.String);
                using (RegistryKey icon = key.CreateSubKey("DefaultIcon")) icon.SetValue(null, Quote(executable) + ",0", RegistryValueKind.String);
                using (RegistryKey open = key.CreateSubKey("shell\\open\\command")) open.SetValue(null, command, RegistryValueKind.String);
            }
            using (RegistryKey key = Registry.CurrentUser.OpenSubKey(keyPath))
            {
                if (key == null || Convert.ToString(key.GetValue(null), CultureInfo.InvariantCulture) != "URL:QDevBot Desktop" ||
                    Convert.ToString(key.GetValue("URL Protocol"), CultureInfo.InvariantCulture) != String.Empty ||
                    ReadRegistryString(key, "shell\\open\\command", null) != command)
                    throw new InvalidDataException("Windows URL protocol registration readback failed.");
            }
        }

        private static string ReadRegistryString(RegistryKey root, string subkey, string name)
        {
            using (RegistryKey key = root.OpenSubKey(subkey))
                return key == null ? null : Convert.ToString(key.GetValue(name), CultureInfo.InvariantCulture);
        }

        private static void RegisterShortcut(string root, InstallerManifest manifest)
        {
            string executable = Path.Combine(root, manifest.applicationExecutable.Replace('/', Path.DirectorySeparatorChar));
            string link = ProgramsShortcut(manifest);
            CreateDirectory(Path.GetDirectoryName(link));
            if (FileExists(link)) DeleteFile(link);
            Shortcut.Create(link, executable, Path.GetDirectoryName(executable), manifest.shellName, manifest.appUserModelId, String.Empty);
            string desktop = DesktopShortcut(manifest);
            if (desktop != null)
            {
                CreateDirectory(Path.GetDirectoryName(desktop));
                if (FileExists(desktop)) DeleteFile(desktop);
                Shortcut.Create(desktop, executable, Path.GetDirectoryName(executable), manifest.shellName, manifest.appUserModelId, "--reuse-window");
            }
        }

        private static void ValidateRegistration(string root, InstallerManifest manifest)
        {
            string executable = Path.Combine(root, manifest.applicationExecutable.Replace('/', Path.DirectorySeparatorChar));
            string command = ProtocolCommand(executable);
            string keyPath = "Software\\Classes\\" + manifest.urlProtocol;
            using (RegistryKey key = Registry.CurrentUser.OpenSubKey(keyPath))
            {
                if (key == null || Convert.ToString(key.GetValue(null), CultureInfo.InvariantCulture) != "URL:QDevBot Desktop" ||
                    Convert.ToString(key.GetValue("URL Protocol"), CultureInfo.InvariantCulture) != String.Empty ||
                    ReadRegistryString(key, "shell\\open\\command", null) != command)
                    throw new InvalidDataException("The installed URL protocol registration is missing or stale.");
            }
            Shortcut.Validate(ProgramsShortcut(manifest), executable, manifest.appUserModelId, String.Empty);
            string desktop = DesktopShortcut(manifest);
            if (desktop != null) Shortcut.Validate(desktop, executable, manifest.appUserModelId, "--reuse-window");
        }

        private static void Uninstall(string self, InstallerManifest manifest, string manifestHash)
        {
            string target = InstallRoot(manifest);
            Log("uninstall: checking installation state");
            ReadState(target, manifest, manifestHash);
            Log("uninstall: verifying installed payload");
            VerifyPayload(target, manifest, true, true);
            string expectedUninstaller = Path.Combine(target, UninstallerFile);
            if (!SamePath(self, expectedUninstaller)) throw new InvalidOperationException("Uninstall must run from the installed uninstaller.");
            string temporary = Path.Combine(Path.GetTempPath(), "qdevbot-uninstaller-" + Guid.NewGuid().ToString("N") + ".exe");
            Log("uninstall: staging cleanup helper");
            CopyFile(self, temporary, false);
            if (HashFile(temporary) != HashFile(self)) throw new InvalidDataException("The temporary uninstaller copy is not exact.");
            if (RequiresAuthenticode(manifest)) NativeSignature.Verify(temporary, manifest.signerThumbprint);
            string parent = Path.GetDirectoryName(target);
            string tombstone = Path.Combine(parent, ".QDevBot Desktop.uninstalling-" + Guid.NewGuid().ToString("N"));
            Log("uninstall: moving install root to tombstone");
            MoveDirectory(target, tombstone);
            try
            {
                Log("uninstall: removing shell registration");
                RemoveRegistration(target, manifest);
                ProcessStartInfo start = new ProcessStartInfo();
                start.FileName = temporary;
                start.Arguments = "--cleanup " + Quote(tombstone) + " " + Process.GetCurrentProcess().Id.ToString(CultureInfo.InvariantCulture);
                start.UseShellExecute = false;
                start.CreateNoWindow = true;
                Process.Start(start);
                Log("uninstall: cleanup scheduled");
            }
            catch
            {
                MoveDirectory(tombstone, target);
                try { DeleteFile(temporary); } catch { }
                throw;
            }
        }

        private static int Cleanup(string[] args, string self, InstallerManifest manifest, string manifestHash)
        {
            if (args.Length != 3) throw new ArgumentException("Invalid internal uninstall cleanup request.");
            int parentPid;
            if (!Int32.TryParse(args[2], NumberStyles.None, CultureInfo.InvariantCulture, out parentPid) || parentPid <= 0)
                throw new ArgumentException("Invalid uninstall parent process identity.");
            string installRoot = InstallRoot(manifest);
            string parent = Path.GetDirectoryName(installRoot);
            string tombstone = FullPath(args[1]);
            string name = Path.GetFileName(tombstone);
            if (!SamePath(Path.GetDirectoryName(tombstone), parent) || !Regex.IsMatch(name, "^\\.QDevBot Desktop\\.uninstalling-[a-f0-9]{32}$", RegexOptions.CultureInvariant))
                throw new InvalidDataException("Uninstall cleanup target is outside the controlled installation parent.");
            ReadState(tombstone, manifest, manifestHash);
            VerifyPayload(tombstone, manifest, true, true);
            try { Process.GetProcessById(parentPid).WaitForExit(30000); } catch (ArgumentException) { }
            for (int attempt = 0; attempt < 20 && DirectoryExists(tombstone); attempt++)
            {
                try { DeleteDirectory(tombstone, true); }
                catch (IOException) { Thread.Sleep(250); }
                catch (UnauthorizedAccessException) { Thread.Sleep(250); }
            }
            if (DirectoryExists(tombstone)) throw new IOException("The controlled installation directory could not be removed.");
            MoveFileEx(ExtendedPath(self), null, 0x4);
            return 0;
        }

        private static void RemoveRegistration(string target, InstallerManifest manifest)
        {
            string executable = Path.Combine(target, manifest.applicationExecutable.Replace('/', Path.DirectorySeparatorChar));
            string keyPath = "Software\\Classes\\" + manifest.urlProtocol;
            using (RegistryKey existing = Registry.CurrentUser.OpenSubKey(keyPath))
            {
                if (existing != null)
                {
                    string prior = ReadRegistryString(existing, "shell\\open\\command", null);
                    if (!IsOwnedProtocolCommand(prior, executable))
                        throw new InvalidDataException("Refusing to remove a URL protocol registration not owned by this installation.");
                }
            }
            Registry.CurrentUser.DeleteSubKeyTree(keyPath, false);
            RemoveShortcut(ProgramsShortcut(manifest), executable, manifest, String.Empty);
            string desktop = DesktopShortcut(manifest);
            if (desktop != null) RemoveShortcut(desktop, executable, manifest, "--reuse-window");
        }

        private static void RemoveShortcut(string link, string executable, InstallerManifest manifest, string arguments)
        {
            if (!FileExists(link)) return;
            Shortcut.Validate(link, executable, manifest.appUserModelId, arguments);
            DeleteFile(link);
        }

        private static void BestEffortRemoveRegistration(string target, InstallerManifest manifest)
        {
            try { RemoveRegistration(target, manifest); } catch { }
        }

        private static void DeleteControlledDirectory(string path, string parent, string exactName, bool required)
        {
            if (!SamePath(Path.GetDirectoryName(FullPath(path)), FullPath(parent)) || Path.GetFileName(path) != exactName)
                throw new InvalidOperationException("Refusing to remove a directory outside the controlled installer path.");
            if (DirectoryExists(path))
            {
                RejectReparsePoint(path, "Controlled installer directory");
                EnsureTreeHasNoReparsePoints(path);
                DeleteDirectory(path, true);
            }
            else if (required) throw new DirectoryNotFoundException(path);
        }

        private static void BestEffortDeleteDirectory(string path, string parent)
        {
            if (!SamePath(Path.GetDirectoryName(FullPath(path)), FullPath(parent)))
                throw new InvalidOperationException("Refusing to remove an uncontrolled installation path.");
            if (DirectoryExists(path))
            {
                RejectReparsePoint(path, "Controlled installation directory");
                EnsureTreeHasNoReparsePoints(path);
                DeleteDirectory(path, true);
            }
        }

        private static void EnsureTreeHasNoReparsePoints(string root)
        {
            foreach (string ignored in EnumerateSafeFiles(root)) { }
        }

        private static string CanonicalFile(string path, string label)
        {
            string full = FullPath(path);
            if (!FileExists(full)) throw new FileNotFoundException(label + " is missing.", full);
            RejectReparsePoint(full, label);
            return full;
        }

        private static string CanonicalDirectory(string path, string label)
        {
            string full = FullPath(path);
            if (!DirectoryExists(full)) throw new DirectoryNotFoundException(label + " is missing: " + full);
            RejectReparsePoint(full, label);
            return full.TrimEnd(Path.DirectorySeparatorChar);
        }

        private static void RejectReparsePoint(string path, string label)
        {
            if ((File.GetAttributes(ExtendedPath(path)) & FileAttributes.ReparsePoint) != 0)
                throw new InvalidDataException(label + " must not be a symbolic link or reparse point: " + path);
        }

        private static string RelativePath(string root, string path)
        {
            string prefix = FullPath(root).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
            string full = FullPath(path);
            if (!full.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("Payload path escapes its root.");
            return full.Substring(prefix.Length).Replace(Path.DirectorySeparatorChar, '/');
        }

        public static bool SamePath(string left, string right)
        {
            if (String.IsNullOrEmpty(left) || String.IsNullOrEmpty(right)) return false;
            return String.Equals(FullPath(left).TrimEnd(Path.DirectorySeparatorChar), FullPath(right).TrimEnd(Path.DirectorySeparatorChar), StringComparison.OrdinalIgnoreCase);
        }

        private static string HashFile(string path)
        {
            using (SHA256 algorithm = SHA256.Create())
            using (FileStream stream = new FileStream(ExtendedPath(path), FileMode.Open, FileAccess.Read, FileShare.Read))
                return Hex(algorithm.ComputeHash(stream));
        }

        private static void EnableLongPathSupport()
        {
            AppContext.SetSwitch("Switch.System.IO.UseLegacyPathHandling", false);
            AppContext.SetSwitch("Switch.System.IO.BlockLongPaths", false);
        }

        private static string FullPath(string path)
        {
            string normal = NormalPath(path);
            if (IsFullyQualifiedPath(normal)) return normal.Replace(Path.AltDirectorySeparatorChar, Path.DirectorySeparatorChar);
            return Path.GetFullPath(normal);
        }

        private static bool IsFullyQualifiedPath(string path)
        {
            return path.Length >= 3 && Char.IsLetter(path[0]) && path[1] == ':' && IsSlash(path[2])
                || path.StartsWith(@"\\", StringComparison.Ordinal);
        }

        private static bool IsSlash(char value)
        {
            return value == Path.DirectorySeparatorChar || value == Path.AltDirectorySeparatorChar;
        }

        private static string ExtendedPath(string path)
        {
            string full = FullPath(path);
            if (full.StartsWith(@"\\", StringComparison.Ordinal)) return LongUncPathPrefix + full.Substring(2);
            return LongPathPrefix + full;
        }

        private static string NormalPath(string path)
        {
            if (path.StartsWith(LongUncPathPrefix, StringComparison.OrdinalIgnoreCase)) return @"\\" + path.Substring(LongUncPathPrefix.Length);
            if (path.StartsWith(LongPathPrefix, StringComparison.OrdinalIgnoreCase)) return path.Substring(LongPathPrefix.Length);
            return path;
        }

        private static bool FileExists(string path)
        {
            return File.Exists(ExtendedPath(path));
        }

        private static bool DirectoryExists(string path)
        {
            return Directory.Exists(ExtendedPath(path));
        }

        private static void CreateDirectory(string path)
        {
            Directory.CreateDirectory(ExtendedPath(path));
        }

        private static void DeleteDirectory(string path, bool recursive)
        {
            Directory.Delete(ExtendedPath(path), recursive);
        }

        private static void MoveDirectory(string source, string destination)
        {
            Directory.Move(ExtendedPath(source), ExtendedPath(destination));
        }

        private static void CopyFile(string source, string destination, bool overwrite)
        {
            File.Copy(ExtendedPath(source), ExtendedPath(destination), overwrite);
        }

        private static void MoveFile(string source, string destination)
        {
            File.Move(ExtendedPath(source), ExtendedPath(destination));
        }

        private static void DeleteFile(string path)
        {
            File.Delete(ExtendedPath(path));
        }

        private static string ReadTextFile(string path, Encoding encoding)
        {
            return File.ReadAllText(ExtendedPath(path), encoding);
        }

        private static void WriteTextFile(string path, string contents, Encoding encoding)
        {
            File.WriteAllText(ExtendedPath(path), contents, encoding);
        }

        private static long FileLength(string path)
        {
            return new FileInfo(ExtendedPath(path)).Length;
        }

        private static string[] GetDirectories(string path)
        {
            return Directory.GetDirectories(ExtendedPath(path)).Select(NormalPath).ToArray();
        }

        private static string[] GetFiles(string path)
        {
            return Directory.GetFiles(ExtendedPath(path)).Select(NormalPath).ToArray();
        }

        private static string HashBytes(byte[] bytes)
        {
            using (SHA256 algorithm = SHA256.Create()) return Hex(algorithm.ComputeHash(bytes));
        }

        private static string Hex(byte[] bytes)
        {
            StringBuilder output = new StringBuilder(bytes.Length * 2);
            foreach (byte value in bytes) output.Append(value.ToString("x2", CultureInfo.InvariantCulture));
            return output.ToString();
        }

        private static string Quote(string value)
        {
            if (value.IndexOf('"') >= 0) throw new InvalidDataException("Windows installer paths must not contain quotes.");
            return "\"" + value + "\"";
        }
    }
}
