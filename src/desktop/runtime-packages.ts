/**
 * Direct distributions required by the Desktop control runtime.
 *
 * `qmeasure` is the installed distribution that provides the `measureit`
 * import used by InstrMCP. Keep this list distribution-based so runtime
 * discovery, artifact attestation, kernels, and packaged-runtime verification
 * all bind the same identities.
 */
export const DESKTOP_CORE_RUNTIME_DISTRIBUTIONS = [
  "ipykernel",
  "instrmcp",
  "jupyterlab",
  "qcodes",
  "qmeasure",
] as const;

export const DESKTOP_WINDOWS_RUNTIME_DISTRIBUTIONS = [
  "pywin32",
] as const;

export function desktopRuntimeDistributions(
  targetPlatform: NodeJS.Platform = process.platform,
): readonly string[] {
  return targetPlatform === "win32"
    ? [...DESKTOP_CORE_RUNTIME_DISTRIBUTIONS, ...DESKTOP_WINDOWS_RUNTIME_DISTRIBUTIONS]
    : DESKTOP_CORE_RUNTIME_DISTRIBUTIONS;
}
