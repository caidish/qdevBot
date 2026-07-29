// Stable compatibility entry point used by package scripts and CI.
// The delegated runner executes native suites and validates their reports.
await import("./release/run-release-gate.mjs");
