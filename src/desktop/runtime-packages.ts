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
