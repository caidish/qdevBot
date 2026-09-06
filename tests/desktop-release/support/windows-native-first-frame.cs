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
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();

    [StructLayout(LayoutKind.Sequential)]
    private struct Rect { public int Left; public int Top; public int Right; public int Bottom; }

    private sealed class Frame
    {
        public int ordinal;
        public long capturedAtUnixMs;
        public long capturedAtMonotonicNs;
        public long windowNumber;
        public string visualText;
        public double pixelVariance;
        public int sampledColors;
        public bool blank;
        public string captureMethod;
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
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr window);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool PrintWindow(IntPtr window, IntPtr deviceContext, uint flags);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);

    [DllImport("dwmapi.dll")]
    private static extern int DwmFlush();

    [DllImport("dwmapi.dll")]
    private static extern int DwmGetWindowAttribute(IntPtr window, uint attribute, out Rect value, int size);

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

    private static IntPtr FindWindow(int processId)
    {
        var best = IntPtr.Zero;
        long bestArea = 0;
        EnumWindows(delegate(IntPtr candidate, IntPtr unused)
        {
            uint owner;
            GetWindowThreadProcessId(candidate, out owner);
            if (owner != processId || !IsWindowVisible(candidate)) return true;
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

    private static string AccessibilityText(IntPtr window)
    {
        try
        {
            var root = AutomationElement.FromHandle(window);
            var labels = new List<string>();
            Action<AutomationElement> add = delegate(AutomationElement element)
            {
                foreach (var value in new[] { element.Current.Name, element.Current.HelpText, element.Current.AutomationId })
                {
                    if (!String.IsNullOrWhiteSpace(value) && !labels.Contains(value)) labels.Add(value);
                }
            };
            add(root);
            var nodes = root.FindAll(TreeScope.Descendants, Condition.TrueCondition);
            var count = Math.Min(nodes.Count, 4000);
            for (var index = 0; index < count; index++) add(nodes[index]);
            return String.Join("\n", labels.ToArray());
        }
        catch { return String.Empty; }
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

    private static Frame Capture(IntPtr window, int ordinal)
    {
        Rect bounds;
        if (DwmGetWindowAttribute(window, DwmExtendedFrameBounds, out bounds, Marshal.SizeOf(typeof(Rect))) != 0
            && !GetWindowRect(window, out bounds)) throw new Win32Exception("Could not resolve the exact target window bounds.");
        var width = bounds.Right - bounds.Left;
        var height = bounds.Bottom - bounds.Top;
        if (width < 200 || height < 200) throw new InvalidOperationException("The exact target window became too small to attest.");
        using (var bitmap = new Bitmap(width, height, PixelFormat.Format32bppArgb))
        using (var graphics = Graphics.FromImage(bitmap))
        {
            var device = graphics.GetHdc();
            bool rendered;
            try { rendered = PrintWindow(window, device, 0); }
            finally { graphics.ReleaseHdc(device); }
            var evidence = Analyse(bitmap, rendered);
            var captureMethod = "print-window";
            if (evidence.blank)
            {
                SetForegroundWindow(window);
                if (DwmFlush() != 0 || GetForegroundWindow() != window)
                    throw new InvalidOperationException("Could not bind the DWM bounds fallback to the exact foreground target window.");
                graphics.CopyFromScreen(bounds.Left, bounds.Top, 0, 0, new Size(width, height), CopyPixelOperation.SourceCopy);
                rendered = true;
                evidence = Analyse(bitmap, rendered);
                captureMethod = "foreground-dwm-bounds";
            }
            return new Frame {
                ordinal = ordinal,
                capturedAtUnixMs = UnixMs(),
                capturedAtMonotonicNs = MonotonicNs(),
                windowNumber = window.ToInt64(),
                visualText = AccessibilityText(window),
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

    public static int Main(string[] arguments)
    {
        if (arguments.Length < 6) return 64;
        var maxFrames = Int32.Parse(arguments[0]);
        var timeoutMs = Int32.Parse(arguments[1]);
        var minimumCaptureMs = Int32.Parse(arguments[2]);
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
        process.OutputDataReceived += delegate(object sender, DataReceivedEventArgs item) { if (item.Data != null) Console.Error.WriteLine(item.Data); };
        process.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs item) { if (item.Data != null) Console.Error.WriteLine(item.Data); };
        if (!process.Start()) return 66;
        process.BeginOutputReadLine(); process.BeginErrorReadLine();
        var launchedAtMonotonicNs = MonotonicNs();
        Emit(new { kind = "launched", unixMs = UnixMs(), monotonicNs = launchedAtMonotonicNs, pid = process.Id });

        var deadline = launchedAtMonotonicNs + timeoutMs * 1000000L;
        var window = IntPtr.Zero;
        while (MonotonicNs() < deadline && window == IntPtr.Zero) { window = FindWindow(process.Id); if (window == IntPtr.Zero) Thread.Sleep(1); }
        if (window == IntPtr.Zero) { if (!process.HasExited) process.Kill(); return 67; }
        var filterAt = MonotonicNs();
        Emit(new { kind = "window-filter", unixMs = UnixMs(), monotonicNs = filterAt, windowNumber = window.ToInt64() });

        var frames = new List<Frame>();
        long firstFrameAt = 0;
        while (MonotonicNs() < deadline && frames.Count < maxFrames)
        {
            if (DwmFlush() != 0) break;
            var frame = Capture(window, frames.Count);
            frames.Add(frame);
            if (firstFrameAt == 0) firstFrameAt = frame.capturedAtMonotonicNs;
            if (frame.capturedAtMonotonicNs - firstFrameAt >= minimumCaptureMs * 1000000L) break;
            Thread.Sleep(1);
        }
        Emit(new { kind = "capture-stop", unixMs = UnixMs(), monotonicNs = MonotonicNs() });
        foreach (var frame in frames) Emit(new {
            kind = "frame",
            ordinal = frame.ordinal,
            capturedAtUnixMs = frame.capturedAtUnixMs,
            capturedAtMonotonicNs = frame.capturedAtMonotonicNs,
            windowNumber = frame.windowNumber,
            visualText = frame.visualText,
            pixelVariance = frame.pixelVariance,
            sampledColors = frame.sampledColors,
            blank = frame.blank,
            captureMethod = frame.captureMethod,
        });
        if (!process.HasExited) { process.CloseMainWindow(); if (!process.WaitForExit(5000)) process.Kill(); }
        return frames.Count == 0 ? 68 : 0;
    }
}
