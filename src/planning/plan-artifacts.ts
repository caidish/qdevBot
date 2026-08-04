import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";

const MAX_PLAN_BYTES = 1024 * 1024;

export interface PlanArtifactSummary {
  path: string;
  name: string;
  version: string;
  steps: Array<{ text: string; status: "pending" | "in_progress" | "completed" }>;
}

/** Read the newest immutable planner artifact without following links outside the workspace. */
export function readLatestPlanArtifact(workspaceDir: string): PlanArtifactSummary | null {
  const roots = canonicalPlanRoots(workspaceDir);
  if (!roots) return null;
  const { canonicalPlans } = roots;

  const candidates = readdirSync(canonicalPlans)
    .filter((name) => name.endsWith(".md"))
    .map((name) => {
      const path = join(canonicalPlans, name);
      const info = lstatSync(path);
      return { name, path, info };
    })
    .filter(({ info }) => info.isFile() && !info.isSymbolicLink() && info.nlink === 1 && info.size <= MAX_PLAN_BYTES)
    .sort((left, right) => right.info.mtimeMs - left.info.mtimeMs || right.name.localeCompare(left.name));
  const latest = candidates[0];
  if (!latest) return null;
  return readCanonicalPlan(canonicalPlans, latest.path);
}

/** Read one Session-referenced immutable plan without accepting paths outside the workspace. */
export function readPlanArtifact(workspaceDir: string, artifactPath: string): PlanArtifactSummary | null {
  const roots = canonicalPlanRoots(workspaceDir);
  if (!roots) return null;
  const requested = resolve(artifactPath);
  return readCanonicalPlan(roots.canonicalPlans, requested);
}

function canonicalPlanRoots(workspaceDir: string): { canonicalPlans: string } | null {
  const resolvedWorkspace = resolve(workspaceDir);
  if (!existsSync(resolvedWorkspace)) return null;
  const workspaceInfo = lstatSync(resolvedWorkspace);
  if (workspaceInfo.isSymbolicLink() || !workspaceInfo.isDirectory()) return null;
  const workspace = realpathSync(resolvedWorkspace);
  const plansPath = join(workspace, "plans");
  if (!existsSync(plansPath)) return null;
  const plansInfo = lstatSync(plansPath);
  if (plansInfo.isSymbolicLink() || !plansInfo.isDirectory()) return null;
  const canonicalPlans = realpathSync(plansPath);
  return escapes(workspace, canonicalPlans) ? null : { canonicalPlans };
}

function readCanonicalPlan(canonicalPlans: string, candidatePath: string): PlanArtifactSummary | null {
  if (!basename(candidatePath).endsWith(".md")) return null;
  if (!existsSync(candidatePath)) return null;
  const info = lstatSync(candidatePath);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > MAX_PLAN_BYTES) return null;
  const canonicalFile = realpathSync(candidatePath);
  if (escapes(canonicalPlans, canonicalFile)) return null;

  const content = readFileSync(canonicalFile, "utf8");
  const filename = basename(canonicalFile, ".md");
  const match = filename.match(/^\d{4}-\d{2}-\d{2}-(.+)-([^-]+)$/);
  return {
    path: canonicalFile,
    name: match?.[1] ?? filename,
    version: match?.[2] ?? "unknown",
    steps: parsePlanSteps(content),
  };
}

function parsePlanSteps(content: string): PlanArtifactSummary["steps"] {
  return content.split(/\r?\n/).flatMap((line) => {
    const match = line.match(/^\s*-\s*\[([ xX~>])\]\s+(.+?)\s*$/);
    if (!match) return [];
    const marker = match[1].toLowerCase();
    return [{
      text: match[2],
      status: marker === "x" ? "completed" as const : marker === ">" || marker === "~" ? "in_progress" as const : "pending" as const,
    }];
  });
}

function escapes(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === ".." || rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || resolve(child) === resolve(parent);
}
