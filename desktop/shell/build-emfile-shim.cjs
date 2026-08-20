// Preloaded into the Code - OSS gulp build via NODE_OPTIONS --require.
//
// bundle-extensions-build-pr opens the 102 built-in extensions concurrently and
// exhausts the process descriptor budget on Windows, aborting the build with
// "EMFILE: too many open files". graceful-fs queues operations that hit
// EMFILE/ENFILE and retries them, which is exactly this situation and is why
// the dependency already ships in the tree.
//
// Resolved from the build's working directory — the prepared Code - OSS tree —
// rather than from this repository, and skipped silently if absent so the shim
// can never be the reason a build fails.
const fs = require("node:fs");

try {
  const resolved = require.resolve("graceful-fs", { paths: [process.cwd()] });
  require(resolved).gracefulify(fs);
} catch {
  // No graceful-fs in this tree: leave fs exactly as it was.
}
