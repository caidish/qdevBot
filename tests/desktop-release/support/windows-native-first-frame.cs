using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;

internal static class QDevBotWindowsFrameCapture
{
    private const uint DwmExtendedFrameBounds = 9;
    private const uint JobObjectLimitKillOnJobClose = 0x00002000;
    private const uint ProcessQueryLimitedInformation = 0x00001000;
    private const uint SetWindowPositionNoSize = 0x0001;
    private const uint SetWindowPositionNoMove = 0x0002;
    private const uint SetWindowPositionNoActivate = 0x0010;
    private const uint SetWindowPositionShowWindow = 0x0040;
    private const int ShowWindowRestore = 9;
    private static readonly IntPtr TopmostWindow = new IntPtr(-1);
    private static readonly IntPtr NotTopmostWindow = new IntPtr(-2);
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    private static Process StartedProcess;
    private static IntPtr LifetimeJob = IntPtr.Zero;
    private static long AccessibilityWindow;
    private static Thread AccessibilitySampler;
    private static volatile AccessibilitySample LatestAccessibilitySample = new AccessibilitySample { text = String.Empty };
    private static readonly AutoResetEvent AccessibilityWalkRequested = new AutoResetEvent(false);
    private static volatile bool AccessibilitySamplerStopping;
    private static bool PrintWindowAvailable = true;
    private static string LastObscurer = String.Empty;

    [StructLayout(LayoutKind.Sequential)]
    private struct Rect { public int Left; public int Top; public int Right; public int Bottom; }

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

    private sealed class Frame
    {
        public int ordinal;
        public long capturedAtUnixMs;
        public long capturedAtMonotonicNs;
        public long windowNumber;
        public string visualText;
        public long visualTextSampledAtMonotonicNs;
        public long visualTextWalkStartedAtMonotonicNs;
        public double pixelVariance;
        public int sampledColors;
        public bool blank;
        public string captureMethod;
    }

    private sealed class AccessibilitySample
    {
        public string text;
        public long walkStartedAtMonotonicNs;
        public long sampledAtMonotonicNs;
    }

    private sealed class PixelEvidence
    {
        public double variance;
        public int sampledColors;
        public bool blank;
    }

    private delegate bool EnumWindowsCallback(IntPtr window, IntPtr value);

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsCallback callback, IntPtr value);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr window);

    [DllImport("user32.dll")]
    private static extern bool GetWindowRect(IntPtr window, out Rect rectangle);

    [DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr window);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr window, StringBuilder value, int maximum);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetWindowPos(IntPtr window, IntPtr insertAfter, int x, int y, int width, int height, uint flags);

    [DllImport("user32.dll")]
    private static extern bool ShowWindowAsync(IntPtr window, int command);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool PrintWindow(IntPtr window, IntPtr deviceContext, uint flags);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);

    [DllImport("dwmapi.dll")]
    private static extern int DwmFlush();

    [DllImport("dwmapi.dll")]
    private static extern int DwmGetWindowAttribute(IntPtr window, uint attribute, out Rect value, int size);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr attributes, string name);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int informationClass, IntPtr information, uint informationLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inheritHandle, uint processId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr value);

    private static long UnixMs() { return DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(); }

    private static long MonotonicNs()
    {
        return checked((long)(Stopwatch.GetTimestamp() * (1000000000.0 / Stopwatch.Frequency)));
    }

    private static void Emit(object value)
    {
        Console.Out.WriteLine(Json.Serialize(value));
        Console.Out.Flush();
    }

    private static void ReportError(string stage, Exception error)
    {
        try
        {
            var type = error == null || error.GetType() == null ? "unknown" : error.GetType().FullName;
            var message = error == null ? "unknown error" : error.Message;
            Console.Error.WriteLine("Windows compositor " + stage + " failed: " + type + " (0x" +
                (error == null ? 0 : error.HResult).ToString("X8") + "): " + message);
            if (error != null && !String.IsNullOrWhiteSpace(error.StackTrace)) Console.Error.WriteLine(error.StackTrace);
        }
        catch
        {
            Console.Error.WriteLine("Windows compositor " + stage + " failed and its exception metadata was unavailable.");
        }
    }

    private static void AttachLifetimeJob(Process process)
    {
        var job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "Could not create the capture lifetime job.");
        var information = new JobObjectExtendedLimitInformation();
        information.BasicLimitInformation.LimitFlags = JobObjectLimitKillOnJobClose;
        var size = Marshal.SizeOf(typeof(JobObjectExtendedLimitInformation));
        var buffer = Marshal.AllocHGlobal(size);
        try
        {
            Marshal.StructureToPtr(information, buffer, false);
            if (!SetInformationJobObject(job, 9, buffer, (uint)size))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "Could not configure the capture lifetime job.");
            if (!AssignProcessToJobObject(job, process.Handle))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "Could not bind the target application to the capture lifetime job.");
            LifetimeJob = job;
            job = IntPtr.Zero;
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
            if (job != IntPtr.Zero) CloseHandle(job);
        }
    }

    private static void CleanupStartedProcess()
    {
        var process = StartedProcess;
        if (process != null)
        {
            try
            {
                if (!process.HasExited)
                {
                    process.CloseMainWindow();
                    process.WaitForExit(5000);
                }
            }
            catch (Exception error) { ReportError("graceful cleanup", error); }
        }
        if (LifetimeJob != IntPtr.Zero)
        {
            CloseHandle(LifetimeJob);
            LifetimeJob = IntPtr.Zero;
        }
        if (process != null)
        {
            try
            {
                if (!process.HasExited)
                {
                    var taskkill = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "taskkill.exe");
                    using (var killer = Process.Start(new ProcessStartInfo(taskkill, "/PID " + process.Id + " /T /F") {
                        UseShellExecute = false,
                        CreateNoWindow = true,
                    }))
                    {
                        if (killer != null) killer.WaitForExit(10000);
                    }
                }
            }
            catch (Exception error)
            {
                ReportError("forced cleanup", error);
                try { if (!process.HasExited) process.Kill(); } catch { }
            }
            process.Dispose();
            StartedProcess = null;
        }
    }

    private static bool BelongsToLaunchedTree(IntPtr window, int processId)
    {
        uint owner;
        GetWindowThreadProcessId(window, out owner);
        if (owner == processId) return true;
        if (owner <= 1 || LifetimeJob == IntPtr.Zero) return false;
        // This runs for every top-level window on the desktop. A managed Process
        // per window (GetProcessById, then Handle with full access) cost about
        // 75 ms each on a desktop with 1,900 windows and 830 processes, so one
        // window search outlasted the whole capture budget. IsProcessInJob only
        // needs query-limited access.
        var candidate = OpenProcess(ProcessQueryLimitedInformation, false, owner);
        if (candidate == IntPtr.Zero) return false;
        try
        {
            bool belongs;
            return IsProcessInJob(candidate, LifetimeJob, out belongs) && belongs;
        }
        finally { CloseHandle(candidate); }
    }

    private static IntPtr FindWindow(int processId)
    {
        var best = IntPtr.Zero;
        long bestArea = 0;
        EnumWindows(delegate(IntPtr candidate, IntPtr unused)
        {
            if (!BelongsToLaunchedTree(candidate, processId) || !IsWindowVisible(candidate)) return true;
            Rect bounds;
            if (!GetWindowRect(candidate, out bounds)) return true;
            var width = bounds.Right - bounds.Left;
            var height = bounds.Bottom - bounds.Top;
            var area = (long)width * height;
            if (width >= 200 && height >= 200 && area > bestArea) { best = candidate; bestArea = area; }
            return true;
        }, IntPtr.Zero);
        return best;
    }

    // outerDocumentOnly reads the window and its own document but does not descend into nested
    // documents (the QDevBot webview iframes), nor into the window's other children (panes hosting
    // the webview's widgets, the caption buttons). Listing the children of those nested documents and
    // panes is what blocks: traced on the fatal app, a walk stalled for seconds, or past the whole
    // capture, in GetFirstChild/GetNextSibling under them, while every property read took under 2 ms.
    private static string AccessibilityText(IntPtr window, Action<string> progress, bool outerDocumentOnly = false)
    {
        try
        {
            var root = AutomationElement.FromHandle(window);
            var labels = new List<string>();
            var seen = new HashSet<string>();
            var characters = 0;
            Action<AutomationElement> add = delegate(AutomationElement element)
            {
                foreach (var value in new[] { element.Current.Name, element.Current.HelpText, element.Current.AutomationId })
                {
                    if (String.IsNullOrWhiteSpace(value) || seen.Contains(value) || characters + value.Length > 16384) continue;
                    seen.Add(value);
                    labels.Add(value);
                    characters += value.Length;
                    progress(String.Join("\n", labels.ToArray()));
                }
            };
            var queue = new Queue<KeyValuePair<AutomationElement, int>>();
            queue.Enqueue(new KeyValuePair<AutomationElement, int>(root, 0));
            var queued = 1;
            var visited = 0;
            var walker = TreeWalker.ControlViewWalker;
            while (queue.Count > 0 && visited < 512)
            {
                var entry = queue.Dequeue();
                var node = entry.Key;
                var documents = entry.Value;
                visited++;
                try { add(node); } catch { }
                try { if (node.Current.ControlType == ControlType.Document) documents++; } catch { }
                if (outerDocumentOnly && (documents > 1 || (documents == 0 && visited > 1))) continue;
                AutomationElement child = null;
                try { child = walker.GetFirstChild(node); } catch { }
                while (child != null && queued < 512)
                {
                    queue.Enqueue(new KeyValuePair<AutomationElement, int>(child, documents));
                    queued++;
                    try { child = walker.GetNextSibling(child); } catch { child = null; }
                }
            }
            return String.Join("\n", labels.ToArray());
        }
        catch { return String.Empty; }
    }

    // UI Automation calls into the Electron window can each block for seconds
    // while it loads (2-7 s per navigation on one desktop, and a single call can
    // wait out UIA's 20 s transaction timeout), although the window itself keeps
    // answering messages. Walking inside the capture loop therefore stopped
    // frame capture past the helper's own deadline. Walk on a background thread
    // instead, publish labels as they are read, and give each frame the latest.
    // A frame's text can therefore be a whole walk older than the frame. Each
    // sample says when its labels were read and when its walk began, and after
    // the last frame the capture runs one full walk (FinalAccessibilityWalk).
    // The sampler reads the window and its own document
    // only (see AccessibilityText), where a stock Code OSS surface, the startup
    // text and the fatal panel all are. A walk that also listed the webview's
    // subtrees could stall past the whole capture and miss the fatal panel that
    // appeared after it began.
    private static AccessibilitySample SampleAccessibilityText(IntPtr window)
    {
        Interlocked.Exchange(ref AccessibilityWindow, window.ToInt64());
        if (AccessibilitySampler == null)
        {
            AccessibilitySampler = new Thread(delegate()
            {
                while (!AccessibilitySamplerStopping)
                {
                    var target = new IntPtr(Interlocked.Read(ref AccessibilityWindow));
                    var started = MonotonicNs();
                    AccessibilityText(target, delegate(string labels)
                    {
                        LatestAccessibilitySample = new AccessibilitySample { text = labels, walkStartedAtMonotonicNs = started, sampledAtMonotonicNs = MonotonicNs() };
                    }, true);
                    AccessibilityWalkRequested.WaitOne(2000);
                }
            });
            AccessibilitySampler.IsBackground = true;
            AccessibilitySampler.Start();
        }
        return LatestAccessibilitySample;
    }

    // One complete walk of the window, begun after the last captured frame, on its own thread so a slow
    // sampler walk cannot hold it up. It covers the window and its outer document, where a stock Code OSS
    // surface (Welcome, Explorer, editor) would appear (see AccessibilityText for what it skips). Measured
    // on the Windows release host: under a second for the normal and the fatal app (it took 117 s, and did
    // not finish for the fatal app, while it still listed the window's other panes). Bounded; null when the
    // walk did not complete or found no label.
    private static AccessibilitySample FinalAccessibilityWalk(IntPtr window, long budgetMs)
    {
        AccessibilitySamplerStopping = true;
        AccessibilityWalkRequested.Set();
        AccessibilitySample result = null;
        var walker = new Thread(delegate()
        {
            var started = MonotonicNs();
            var text = AccessibilityText(window, delegate(string labels) { }, true);
            if (!String.IsNullOrWhiteSpace(text)) result = new AccessibilitySample { text = text, walkStartedAtMonotonicNs = started, sampledAtMonotonicNs = MonotonicNs() };
        });
        walker.IsBackground = true;
        walker.Start();
        return walker.Join((int)budgetMs) ? result : null;
    }

    private static PixelEvidence Analyse(Bitmap bitmap, bool rendered)
    {
        using (var sample = new Bitmap(256, 192, PixelFormat.Format32bppArgb))
        using (var sampleGraphics = Graphics.FromImage(sample))
        {
            sampleGraphics.DrawImage(bitmap, 0, 0, sample.Width, sample.Height);
            var colors = new HashSet<int>();
            double sum = 0;
            double squares = 0;
            for (var y = 0; y < sample.Height; y++)
            for (var x = 0; x < sample.Width; x++)
            {
                var pixel = sample.GetPixel(x, y);
                colors.Add(pixel.ToArgb());
                var luminance = 0.2126 * pixel.R + 0.7152 * pixel.G + 0.0722 * pixel.B;
                sum += luminance;
                squares += luminance * luminance;
            }
            var count = sample.Width * sample.Height;
            var mean = sum / count;
            var variance = Math.Max(0, squares / count - mean * mean);
            return new PixelEvidence {
                variance = variance,
                sampledColors = colors.Count,
                blank = !rendered || colors.Count < 4 || variance < 2,
            };
        }
    }

    private static bool IsUnobscured(IntPtr window, int processId, Rect bounds)
    {
        var reachedTarget = false;
        var clear = true;
        LastObscurer = String.Empty;
        EnumWindows(delegate(IntPtr candidate, IntPtr unused)
        {
            if (candidate == window) { reachedTarget = true; return false; }
            if (!IsWindowVisible(candidate) || IsIconic(candidate)) return true;
            if (BelongsToLaunchedTree(candidate, processId)) return true;
            uint owner;
            GetWindowThreadProcessId(candidate, out owner);
            Rect candidateBounds;
            if (!GetWindowRect(candidate, out candidateBounds)) return true;
            var intersects = Math.Max(bounds.Left, candidateBounds.Left) < Math.Min(bounds.Right, candidateBounds.Right)
                && Math.Max(bounds.Top, candidateBounds.Top) < Math.Min(bounds.Bottom, candidateBounds.Bottom);
            if (intersects)
            {
                var title = new StringBuilder(256);
                GetWindowText(candidate, title, title.Capacity);
                LastObscurer = "HWND=" + candidate.ToInt64() + " PID=" + owner + " title=" + title;
                clear = false;
                return false;
            }
            return true;
        }, IntPtr.Zero);
        return reachedTarget && clear;
    }

    private static Frame Capture(IntPtr window, int processId, int ordinal)
    {
        if (!BelongsToLaunchedTree(window, processId) || !IsWindowVisible(window))
            throw new InvalidOperationException("The exact target window identity changed before capture.");
        Rect bounds;
        var dwmBounds = DwmGetWindowAttribute(window, DwmExtendedFrameBounds, out bounds, Marshal.SizeOf(typeof(Rect))) == 0;
        var width = bounds.Right - bounds.Left;
        var height = bounds.Bottom - bounds.Top;
        // DWM can transiently return a successful zero-sized extended frame
        // while Electron updates its non-client area. The Win32 window bounds
        // remain valid and refer to the same already-attested HWND.
        if ((!dwmBounds || width < 200 || height < 200) && GetWindowRect(window, out bounds))
        {
            width = bounds.Right - bounds.Left;
            height = bounds.Bottom - bounds.Top;
        }
        if (width < 200 || height < 200)
        {
            ShowWindowAsync(window, ShowWindowRestore);
            Thread.Sleep(25);
            DwmFlush();
            dwmBounds = DwmGetWindowAttribute(window, DwmExtendedFrameBounds, out bounds, Marshal.SizeOf(typeof(Rect))) == 0;
            width = bounds.Right - bounds.Left;
            height = bounds.Bottom - bounds.Top;
            if ((!dwmBounds || width < 200 || height < 200) && GetWindowRect(window, out bounds))
            {
                width = bounds.Right - bounds.Left;
                height = bounds.Bottom - bounds.Top;
            }
        }
        if (width < 200 || height < 200) throw new InvalidOperationException("The exact target window became too small to attest.");
        using (var bitmap = new Bitmap(width, height, PixelFormat.Format32bppArgb))
        using (var graphics = Graphics.FromImage(bitmap))
        {
            var rendered = false;
            if (PrintWindowAvailable)
            {
                var device = graphics.GetHdc();
                try { rendered = PrintWindow(window, device, 0); }
                finally { graphics.ReleaseHdc(device); }
            }
            var evidence = Analyse(bitmap, rendered);
            var captureMethod = "print-window";
            if (evidence.blank)
            {
                // Electron's DirectComposition surface is not available through
                // WM_PRINT. Do not invoke the synchronous API again after it has
                // returned an empty frame: a later renderer transition can make
                // that call block for the remainder of the evidence window.
                PrintWindowAvailable = false;
                var positionFlags = SetWindowPositionNoSize | SetWindowPositionNoMove
                    | SetWindowPositionNoActivate | SetWindowPositionShowWindow;
                if (!SetWindowPos(window, TopmostWindow, 0, 0, 0, 0, positionFlags))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "Could not raise the exact target window for bounds capture.");
                try
                {
                    if (DwmFlush() != 0) throw new InvalidOperationException("DWM did not flush the exact target window before bounds capture.");
                    if (!BelongsToLaunchedTree(window, processId) || !IsWindowVisible(window) || !IsUnobscured(window, processId, bounds))
                        throw new InvalidOperationException("The raised target window could not be re-attested before bounds capture: " + LastObscurer);
                    graphics.CopyFromScreen(bounds.Left, bounds.Top, 0, 0, new Size(width, height), CopyPixelOperation.SourceCopy);
                }
                finally
                {
                    SetWindowPos(window, NotTopmostWindow, 0, 0, 0, 0, positionFlags);
                }
                rendered = true;
                evidence = Analyse(bitmap, rendered);
                captureMethod = "raised-dwm-bounds";
            }
            if (evidence.blank) throw new InvalidOperationException("The exact target window capture remained blank.");
            var sample = SampleAccessibilityText(window);
            return new Frame {
                ordinal = ordinal,
                capturedAtUnixMs = UnixMs(),
                capturedAtMonotonicNs = MonotonicNs(),
                windowNumber = window.ToInt64(),
                visualText = sample.text,
                visualTextSampledAtMonotonicNs = sample.sampledAtMonotonicNs,
                visualTextWalkStartedAtMonotonicNs = sample.walkStartedAtMonotonicNs,
                pixelVariance = evidence.variance,
                sampledColors = evidence.sampledColors,
                blank = evidence.blank,
                captureMethod = captureMethod,
            };
        }
    }

    private static string Quote(string value)
    {
        if (value.Length > 0 && value.IndexOfAny(new[] { ' ', '\t', '"' }) < 0) return value;
        var output = new StringBuilder("\"");
        var slashes = 0;
        foreach (var character in value)
        {
            if (character == '\\') slashes++;
            else if (character == '"') { output.Append('\\', slashes * 2 + 1); output.Append('"'); slashes = 0; }
            else { output.Append('\\', slashes); output.Append(character); slashes = 0; }
        }
        output.Append('\\', slashes * 2);
        output.Append('"');
        return output.ToString();
    }

    private static int Run(string[] arguments)
    {
        if (arguments.Length < 6) return 64;
        var maxFrames = Int32.Parse(arguments[0]);
        var timeoutMs = Int32.Parse(arguments[1]);
        var minimumCaptureMs = Int32.Parse(arguments[2]);
        // How long the final accessibility walk may take (see FinalAccessibilityWalk).
        var finalWalkBudgetMs = Int32.Parse(arguments[3]);
        var targetExecutable = arguments[4];
        var targetArguments = new List<string>(arguments).GetRange(5, arguments.Length - 5);
        var startedAtUnixMs = UnixMs();
        var startedAtMonotonicNs = MonotonicNs();
        Emit(new { kind = "capture-start", unixMs = startedAtUnixMs, monotonicNs = startedAtMonotonicNs });
        if (DwmFlush() != 0) return 65;
        Emit(new { kind = "prelaunch-frame", unixMs = UnixMs(), monotonicNs = MonotonicNs() });

        var start = new ProcessStartInfo(targetExecutable, String.Join(" ", targetArguments.ConvertAll(Quote).ToArray())) {
            UseShellExecute = false,
            WorkingDirectory = Path.GetDirectoryName(targetExecutable),
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        var process = new Process { StartInfo = start };
        process.OutputDataReceived += delegate(object sender, DataReceivedEventArgs item) { try { if (item.Data != null) Console.Error.WriteLine(item.Data); } catch { } };
        process.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs item) { try { if (item.Data != null) Console.Error.WriteLine(item.Data); } catch { } };
        if (!process.Start()) return 66;
        StartedProcess = process;
        try { AttachLifetimeJob(process); }
        catch (Exception error) { ReportError("lifetime-job setup", error); }
        process.BeginOutputReadLine(); process.BeginErrorReadLine();
        var launchedAtMonotonicNs = MonotonicNs();
        Emit(new { kind = "launched", unixMs = UnixMs(), monotonicNs = launchedAtMonotonicNs, pid = process.Id });

        var deadline = launchedAtMonotonicNs + timeoutMs * 1000000L;
        var window = IntPtr.Zero;
        while (MonotonicNs() < deadline && window == IntPtr.Zero) { window = FindWindow(process.Id); if (window == IntPtr.Zero) Thread.Sleep(1); }
        if (window == IntPtr.Zero) return 67;
        var filterAt = MonotonicNs();
        Emit(new { kind = "window-filter", unixMs = UnixMs(), monotonicNs = filterAt, windowNumber = window.ToInt64() });

        var frameCount = 0;
        var captureFailures = 0;
        long firstFrameAt = 0;
        while (MonotonicNs() < deadline && frameCount < maxFrames)
        {
            if (DwmFlush() != 0) break;
            Frame frame;
            try { frame = Capture(window, process.Id, frameCount); }
            catch (Exception error)
            {
                captureFailures++;
                if (captureFailures == 1 || captureFailures % 100 == 0) ReportError("frame capture", error);
                if (process.HasExited) break;
                var replacement = FindWindow(process.Id);
                if (replacement != IntPtr.Zero && replacement != window)
                {
                    var previous = window;
                    window = replacement;
                    Emit(new {
                        kind = "window-rebind",
                        unixMs = UnixMs(),
                        monotonicNs = MonotonicNs(),
                        previousWindowNumber = previous.ToInt64(),
                        windowNumber = window.ToInt64(),
                    });
                }
                Thread.Sleep(10);
                continue;
            }
            if (firstFrameAt == 0) firstFrameAt = frame.capturedAtMonotonicNs;
            Emit(new {
                kind = "frame",
                ordinal = frame.ordinal,
                capturedAtUnixMs = frame.capturedAtUnixMs,
                capturedAtMonotonicNs = frame.capturedAtMonotonicNs,
                windowNumber = frame.windowNumber,
                visualText = frame.visualText,
                visualTextSampledAtMonotonicNs = frame.visualTextSampledAtMonotonicNs,
                visualTextWalkStartedAtMonotonicNs = frame.visualTextWalkStartedAtMonotonicNs,
                pixelVariance = frame.pixelVariance,
                sampledColors = frame.sampledColors,
                blank = frame.blank,
                captureMethod = frame.captureMethod,
            });
            frameCount++;
            if (frame.capturedAtMonotonicNs - firstFrameAt >= minimumCaptureMs * 1000000L) break;
            Thread.Sleep(1);
        }
        var stoppedAt = MonotonicNs();
        Emit(new { kind = "capture-stop", unixMs = UnixMs(), monotonicNs = stoppedAt });
        if (frameCount == 0) return 68;
        // The per-frame text cannot prove the window's last state: require one
        // complete accessibility walk that began after the last frame.
        var finalWalk = process.HasExited ? null : FinalAccessibilityWalk(window, finalWalkBudgetMs);
        if (finalWalk != null) Emit(new {
            kind = "accessibility-final",
            walkStartedAtMonotonicNs = finalWalk.walkStartedAtMonotonicNs,
            walkCompletedAtMonotonicNs = finalWalk.sampledAtMonotonicNs,
            text = finalWalk.text,
            scope = "window and outer document",
        });
        return stoppedAt - firstFrameAt >= minimumCaptureMs * 1000000L ? 0 : 69;
    }

    public static int Main(string[] arguments)
    {
        try { return Run(arguments); }
        catch (Exception error)
        {
            ReportError("helper", error);
            return 70;
        }
        finally { CleanupStartedProcess(); }
    }
}
