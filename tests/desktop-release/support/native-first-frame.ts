import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { releaseApplicationEnvironment } from "./native-app.js";
import { captureEarliestWindowsFrames } from "./windows-native-first-frame.js";

export type NativeFrameObservation = {
  ordinal: number;
  capturedAtUnixMs: number;
  capturedAtMonotonicNs: number;
  windowNumber: number;
  visualText: string;
  /** Windows: when the accessibility labels in visualText were read, and when that walk began. */
  visualTextSampledAtMonotonicNs?: number;
  visualTextWalkStartedAtMonotonicNs?: number;
  pixelVariance: number;
  sampledColors: number;
  blank: boolean;
  discoveredBy: "screencapturekit-stream" | "dwm-printwindow-stream" | "dwm-window-bounds-stream";
};

export type NativeFrameCapture = {
  captureStartedAtUnixMs: number;
  captureStartedAtMonotonicNs: number;
  prelaunchCapturedAtUnixMs: number;
  prelaunchCapturedAtMonotonicNs: number;
  launchedAtUnixMs: number;
  launchedAtMonotonicNs: number;
  windowFilterAppliedAtUnixMs: number;
  windowFilterAppliedAtMonotonicNs: number;
  targetWindowNumber: number;
  captureStoppedAtUnixMs: number;
  captureStoppedAtMonotonicNs: number;
  targetPid: number;
  frames: NativeFrameObservation[];
  /** Windows: one complete accessibility walk of the window that began after the last frame. */
  finalAccessibilityWalk?: { startedAtMonotonicNs: number; completedAtMonotonicNs: number; text: string };
};

type NativeCaptureRecord =
  | { kind: "capture-start"; unixMs: number; monotonicNs: number }
  | { kind: "prelaunch-frame"; unixMs: number; monotonicNs: number }
  | { kind: "launched"; unixMs: number; monotonicNs: number; pid: number }
  | { kind: "window-filter"; unixMs: number; monotonicNs: number; windowNumber: number }
  | { kind: "capture-stop"; unixMs: number; monotonicNs: number }
  | ({ kind: "frame" } & Omit<NativeFrameObservation, "discoveredBy">);

function compileContinuousCoreGraphicsCapture(directory: string): string {
  const source = join(directory, "qdevbot-continuous-frame-capture.swift");
  const executable = join(directory, "qdevbot-continuous-frame-capture");
  writeFileSync(source, `
import AppKit
import CoreGraphics
import CoreImage
import CoreMedia
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers
import Vision

func monotonicNs() -> UInt64 {
  return DispatchTime.now().uptimeNanoseconds
}

func emit(_ value: [String: Any]) {
  let data = try! JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write(Data([0x0a]))
  try? FileHandle.standardOutput.synchronize()
}

func pixelEvidence(_ image: CGImage) -> (Double, Int, Bool) {
  let width = 256
  let height = 192
  var pixels = [UInt8](repeating: 0, count: width * height * 4)
  let colorSpace = CGColorSpaceCreateDeviceRGB()
  let context = CGContext(
    data: &pixels,
    width: width,
    height: height,
    bitsPerComponent: 8,
    bytesPerRow: width * 4,
    space: colorSpace,
    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
  )!
  context.interpolationQuality = .low
  context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
  var colors = Set<UInt32>()
  var sum = 0.0
  var sumSquares = 0.0
  for offset in stride(from: 0, to: pixels.count, by: 4) {
    let red = Double(pixels[offset])
    let green = Double(pixels[offset + 1])
    let blue = Double(pixels[offset + 2])
    let luminance = 0.2126 * red + 0.7152 * green + 0.0722 * blue
    colors.insert((UInt32(pixels[offset]) << 16) | (UInt32(pixels[offset + 1]) << 8) | UInt32(pixels[offset + 2]))
    sum += luminance
    sumSquares += luminance * luminance
  }
  let count = Double(width * height)
  let mean = sum / count
  let variance = max(0, sumSquares / count - mean * mean)
  return (variance, colors.count, colors.count < 4 || variance < 2)
}

func writePng(_ image: CGImage, path: String) {
  let url = URL(fileURLWithPath: path) as CFURL
  let destination = CGImageDestinationCreateWithURL(url, UTType.png.identifier as CFString, 1, nil)!
  CGImageDestinationAddImage(destination, image, nil)
  if !CGImageDestinationFinalize(destination) { fatalError("could not persist compositor frame") }
}

func visualText(path: String) -> String {
  let url = URL(fileURLWithPath: path) as CFURL
  guard let source = CGImageSourceCreateWithURL(url, nil), let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else { return "" }
  let request = VNRecognizeTextRequest()
  request.recognitionLevel = .accurate
  request.usesLanguageCorrection = true
  request.recognitionLanguages = ["en-US"]
  let handler = VNImageRequestHandler(cgImage: image, options: [:])
  do { try handler.perform([request]) } catch { return "" }
  return (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\\n")
}

struct FrameSample {
  let ordinal: Int
  let unixMs: Double
  let monotonicNs: UInt64
  let windowNumber: CGWindowID
  let variance: Double
  let colors: Int
  let blank: Bool
  let path: String
}

final class ContinuousCapture: NSObject, SCStreamOutput, @unchecked Sendable {
  private let lock = NSLock()
  private let frameDirectory: String
  private let maxFrames: Int
  private let context = CIContext(options: [.cacheIntermediates: false])
  private var targetPid: Int32 = 0
  private var targetWindowNumber: CGWindowID = 0
  private var prelaunchUnixMs: Double? = nil
  private var prelaunchMonotonicNs: UInt64? = nil
  private var samples: [FrameSample] = []

  init(frameDirectory: String, maxFrames: Int) {
    self.frameDirectory = frameDirectory
    self.maxFrames = maxFrames
  }

  func setTargetWindow(pid: Int32, windowNumber: CGWindowID) {
    lock.lock()
    targetPid = pid
    targetWindowNumber = windowNumber
    lock.unlock()
  }

  func prelaunchFrame() -> (Double, UInt64)? {
    lock.lock()
    defer { lock.unlock() }
    guard let unix = prelaunchUnixMs, let monotonic = prelaunchMonotonicNs else { return nil }
    return (unix, monotonic)
  }

  func snapshot() -> [FrameSample] {
    lock.lock()
    defer { lock.unlock() }
    return samples
  }

  func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
    guard type == .screen, CMSampleBufferIsValid(sampleBuffer),
          let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
    let captured = monotonicNs()
    lock.lock()
    if prelaunchMonotonicNs == nil {
      prelaunchMonotonicNs = captured
      prelaunchUnixMs = Date().timeIntervalSince1970 * 1000
    }
    let pid = targetPid
    let windowNumber = targetWindowNumber
    let ordinal = samples.count
    let mayCapture = pid > 0 && windowNumber > 0 && ordinal < maxFrames
    lock.unlock()
    guard mayCapture else { return }

    let image = CIImage(cvPixelBuffer: pixelBuffer)
    guard let windowImage = context.createCGImage(image, from: image.extent) else { return }
    let evidence = pixelEvidence(windowImage)
    let path = (frameDirectory as NSString).appendingPathComponent(String(format: "frame-%04d.png", ordinal))
    writePng(windowImage, path: path)
    let sample = FrameSample(
      ordinal: ordinal,
      unixMs: Date().timeIntervalSince1970 * 1000,
      monotonicNs: captured,
      windowNumber: windowNumber,
      variance: evidence.0,
      colors: evidence.1,
      blank: evidence.2,
      path: path
    )
    lock.lock()
    if samples.count == ordinal { samples.append(sample) }
    lock.unlock()
  }
}

@main
struct QDevBotContinuousCaptureMain {
  static func main() async throws {
    guard CommandLine.arguments.count >= 7,
          let maxFrames = Int(CommandLine.arguments[1]),
          let timeoutMs = Int(CommandLine.arguments[2]),
          let minimumCaptureMs = Int(CommandLine.arguments[3]) else { exit(64) }
    let frameDirectory = CommandLine.arguments[4]
    let targetExecutable = CommandLine.arguments[5]
    let targetArguments = Array(CommandLine.arguments.dropFirst(6))

    let startedUnix = Date().timeIntervalSince1970 * 1000
    let startedMonotonic = monotonicNs()
    emit(["kind": "capture-start", "unixMs": startedUnix, "monotonicNs": startedMonotonic])
    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
    guard let display = content.displays.first else { exit(65) }
    let filter = SCContentFilter(display: display, excludingApplications: [], exceptingWindows: [])
    let configuration = SCStreamConfiguration()
    configuration.width = display.width
    configuration.height = display.height
    configuration.minimumFrameInterval = CMTime(value: 1, timescale: 60)
    configuration.queueDepth = 8
    configuration.showsCursor = false
    let output = ContinuousCapture(frameDirectory: frameDirectory, maxFrames: maxFrames)
    let stream = SCStream(filter: filter, configuration: configuration, delegate: nil)
    let captureQueue = DispatchQueue(label: "qdevbot.first-frame.capture", qos: .userInteractive)
    try stream.addStreamOutput(output, type: .screen, sampleHandlerQueue: captureQueue)
    try await stream.startCapture()
    let prelaunchDeadline = monotonicNs() + 10_000_000_000
    while output.prelaunchFrame() == nil && monotonicNs() < prelaunchDeadline { try await Task.sleep(nanoseconds: 1_000_000) }
    guard let prelaunch = output.prelaunchFrame() else { try await stream.stopCapture(); exit(65) }
    emit(["kind": "prelaunch-frame", "unixMs": prelaunch.0, "monotonicNs": prelaunch.1])

    let process = Process()
    process.executableURL = URL(fileURLWithPath: targetExecutable)
    process.arguments = targetArguments
    process.environment = ProcessInfo.processInfo.environment
    // The helper's stdout is a JSONL evidence channel. Keep target diagnostics
    // on stderr so an ordinary application log can never corrupt frame records.
    process.standardOutput = FileHandle.standardError
    process.standardError = FileHandle.standardError
    try process.run()
    let launchedAt = monotonicNs()
    emit(["kind": "launched", "unixMs": Date().timeIntervalSince1970 * 1000, "monotonicNs": launchedAt, "pid": process.processIdentifier])

    let deadline = launchedAt + UInt64(timeoutMs) * 1_000_000
    var targetWindow: SCWindow? = nil
    var targetContent: SCShareableContent? = nil
    while monotonicNs() < deadline && targetWindow == nil {
      let current = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
      targetWindow = current.windows
        .filter { window in
          window.owningApplication?.processID == process.processIdentifier
            && window.windowLayer == 0
            && window.frame.width >= 200
            && window.frame.height >= 200
        }
        .max(by: { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height })
      if targetWindow != nil { targetContent = current }
      else { try await Task.sleep(nanoseconds: 1_000_000) }
    }
    guard let targetWindow, let targetContent else {
      try await stream.stopCapture()
      if process.isRunning { process.terminate() }
      exit(66)
    }
    let targetDisplay = targetContent.displays.max(by: { left, right in
      left.frame.intersection(targetWindow.frame).width * left.frame.intersection(targetWindow.frame).height
        < right.frame.intersection(targetWindow.frame).width * right.frame.intersection(targetWindow.frame).height
    }) ?? display
    let scale = targetDisplay.frame.width > 0
      ? CGFloat(CGDisplayPixelsWide(targetDisplay.displayID)) / targetDisplay.frame.width
      : 1
    configuration.width = max(1, Int(targetWindow.frame.width * scale))
    configuration.height = max(1, Int(targetWindow.frame.height * scale))
    try await stream.updateConfiguration(configuration)
    try await stream.updateContentFilter(SCContentFilter(desktopIndependentWindow: targetWindow))
    let filterAppliedAt = monotonicNs()
    emit([
      "kind": "window-filter",
      "unixMs": Date().timeIntervalSince1970 * 1000,
      "monotonicNs": filterAppliedAt,
      "windowNumber": targetWindow.windowID,
    ])
    output.setTargetWindow(pid: process.processIdentifier, windowNumber: targetWindow.windowID)

    var firstWindowAt: UInt64? = nil
    while monotonicNs() < deadline {
      let samples = output.snapshot()
      if let first = samples.first?.monotonicNs { firstWindowAt = firstWindowAt ?? first }
      if samples.count >= maxFrames { break }
      if let first = firstWindowAt, monotonicNs() - first >= UInt64(minimumCaptureMs) * 1_000_000 { break }
      try await Task.sleep(nanoseconds: 1_000_000)
    }
    try await stream.stopCapture()
    emit(["kind": "capture-stop", "unixMs": Date().timeIntervalSince1970 * 1000, "monotonicNs": monotonicNs()])
    let samples = output.snapshot()
    for sample in samples {
      emit([
        "kind": "frame",
        "ordinal": sample.ordinal,
        "capturedAtUnixMs": sample.unixMs,
        "capturedAtMonotonicNs": sample.monotonicNs,
        "windowNumber": sample.windowNumber,
        "visualText": visualText(path: sample.path),
        "pixelVariance": sample.variance,
        "sampledColors": sample.colors,
        "blank": sample.blank,
      ])
    }
    if process.isRunning {
      process.terminate()
      let terminationDeadline = Date().addingTimeInterval(5)
      while process.isRunning && Date() < terminationDeadline { try await Task.sleep(nanoseconds: 10_000_000) }
      if process.isRunning { kill(process.processIdentifier, SIGKILL) }
    }
    if samples.isEmpty { exit(66) }
  }
}
`, { mode: 0o600 });
  execFileSync("/usr/bin/xcrun", ["swiftc", "-parse-as-library", source, "-o", executable], { timeout: 120_000, stdio: "pipe" });
  chmodSync(executable, 0o700);
  return executable;
}

function sanitizedEnvironment(home: string): Record<string, string> {
  const environment = Object.fromEntries(Object.entries(process.env).filter(([name, value]) => (
    value !== undefined
    && !/(?:API[_-]?KEY|BASE[_-]?URL|TOKEN|SECRET|AUTHORIZATION|CREDENTIAL|PASS(?:WORD|PHRASE)|PRIVATE[_-]?KEY|PFX)/i.test(name)
    && !/^(?:NODE_OPTIONS|NODE_PATH|PYTHONPATH|PYTHONHOME|CONDA_PREFIX|VIRTUAL_ENV|DYLD_INSERT_LIBRARIES|DYLD_LIBRARY_PATH|ELECTRON_RUN_AS_NODE)$/.test(name)
    && !/^QDEVBOT_/.test(name)
  ))) as Record<string, string>;
  return {
    ...environment,
    HOME: home,
    QDEVBOT_HOME: join(home, ".qdevbot"),
    TMPDIR: join(home, "tmp"),
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
  };
}

async function runCaptureHelper(executable: string, args: string[], environment: Record<string, string>, timeoutMs: number): Promise<string> {
  const child = spawn(executable, args, { env: environment, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.on("data", (chunk: string) => { stderr += chunk; });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const exit = await Promise.race([
    new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => child.once("exit", (code, signal) => resolve({ code, signal }))),
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("Continuous compositor capture helper exceeded its bounded runtime"));
      }, timeoutMs);
    }),
  ]).finally(() => { if (timer) clearTimeout(timer); });
  if (exit.code !== 0) throw new Error(`Continuous compositor capture helper failed (${String(exit.code ?? exit.signal)}): ${stderr.trim().slice(0, 1_000)}`);
  return stdout;
}

export async function captureEarliestNativeFrames(input: {
  executable: string;
  home: string;
  userData: string;
  args?: string[];
  maxFrames?: number;
  timeoutMs?: number;
  minimumCaptureMs?: number;
  /** Windows only: budget for the final accessibility walk; 0 skips it. */
  finalAccessibilityWalkMs?: number;
}): Promise<NativeFrameCapture> {
  if (process.platform === "win32") {
    return captureEarliestWindowsFrames({
      executable: input.executable,
      userData: input.userData,
      environment: releaseApplicationEnvironment(input.home, input.executable),
      args: input.args,
      maxFrames: input.maxFrames,
      timeoutMs: input.timeoutMs,
      minimumCaptureMs: input.minimumCaptureMs,
      finalAccessibilityWalkMs: input.finalAccessibilityWalkMs,
    });
  }
  const directory = mkdtempSync(join(tmpdir(), "qdevbot-first-frame-observer-"));
  const framesDirectory = join(directory, "frames");
  const helper = compileContinuousCoreGraphicsCapture(directory);
  execFileSync("/bin/mkdir", ["-m", "700", framesDirectory], { stdio: "pipe" });
  const timeoutMs = input.timeoutMs ?? 20_000;
  try {
    const output = await runCaptureHelper(helper, [
      String(input.maxFrames ?? 600),
      String(timeoutMs),
      String(input.minimumCaptureMs ?? 8_000),
      framesDirectory,
      input.executable,
      `--user-data-dir=${input.userData}`,
      "--disable-updates",
      ...(input.args ?? []),
    ], sanitizedEnvironment(input.home), timeoutMs + 120_000);
    const records = output.split("\n").filter(Boolean).map((line, index) => {
      try { return JSON.parse(line) as NativeCaptureRecord; }
      catch { throw new Error(`Continuous compositor capture emitted invalid JSON at line ${index + 1}`); }
    });
    const starts = records.filter((record): record is Extract<NativeCaptureRecord, { kind: "capture-start" }> => record.kind === "capture-start");
    const prelaunch = records.filter((record): record is Extract<NativeCaptureRecord, { kind: "prelaunch-frame" }> => record.kind === "prelaunch-frame");
    const launches = records.filter((record): record is Extract<NativeCaptureRecord, { kind: "launched" }> => record.kind === "launched");
    const windowFilters = records.filter((record): record is Extract<NativeCaptureRecord, { kind: "window-filter" }> => record.kind === "window-filter");
    const stops = records.filter((record): record is Extract<NativeCaptureRecord, { kind: "capture-stop" }> => record.kind === "capture-stop");
    if (starts.length !== 1 || prelaunch.length !== 1 || launches.length !== 1 || windowFilters.length !== 1 || stops.length !== 1) {
      throw new Error("Continuous compositor capture omitted its exact prelaunch/launch/window-filter/stop attestation");
    }
    const frames = records.filter((record): record is Extract<NativeCaptureRecord, { kind: "frame" }> => record.kind === "frame")
      .map(({ kind: _kind, ...frame }) => ({ ...frame, discoveredBy: "screencapturekit-stream" as const }));
    if (frames.length === 0) throw new Error("Continuous compositor capture observed zero target-window frames");
    return {
      captureStartedAtUnixMs: starts[0].unixMs,
      captureStartedAtMonotonicNs: starts[0].monotonicNs,
      prelaunchCapturedAtUnixMs: prelaunch[0].unixMs,
      prelaunchCapturedAtMonotonicNs: prelaunch[0].monotonicNs,
      launchedAtUnixMs: launches[0].unixMs,
      launchedAtMonotonicNs: launches[0].monotonicNs,
      windowFilterAppliedAtUnixMs: windowFilters[0].unixMs,
      windowFilterAppliedAtMonotonicNs: windowFilters[0].monotonicNs,
      targetWindowNumber: windowFilters[0].windowNumber,
      captureStoppedAtUnixMs: stops[0].unixMs,
      captureStoppedAtMonotonicNs: stops[0].monotonicNs,
      targetPid: launches[0].pid,
      frames,
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
