import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateVitestSurveyReport, readJsonReport } from "./release-gate-lib.mjs";

export function summarizeSurveyFile(path) {
  const report = readJsonReport(path, "Vitest survey report");
  if (report.error) throw new Error(report.error);
  const result = evaluateVitestSurveyReport(report.value);
  console.log(
    `total tests: ${result.tests} | passed: ${result.passed} | failed: ${result.failed} | pending: ${result.pending} | todo: ${result.todo}`,
  );
  for (const file of result.failedFiles.sort()) {
    console.log("  FAIL", file.replace(/\\/g, "/").split("/").slice(-2).join("/"));
  }
  if (result.errors.length > 0) throw new Error(result.errors.join("; "));
  return result;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const paths = process.argv.slice(2);
    if (paths.length !== 1) throw new Error("Usage: summarize-survey.mjs <vitest-report.json>");
    summarizeSurveyFile(resolve(paths[0]));
  } catch (error) {
    console.error(`[survey] FAILED: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
