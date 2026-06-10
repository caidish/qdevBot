/**
 * plan tool — creates immutable versioned plan files in the workspace.
 *
 * Used exclusively by the `planner` subagent role. Each call creates a new
 * file at {workspaceDir}/plans/{YYYY-MM-DD}-{slug}-{version}.md and refuses
 * to overwrite. Bump the version (v1 → v2) to revise.
 */

import { existsSync, mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { Type, type Static } from "typebox";
import type { AgentToolResult } from "@mariozechner/pi-agent-core";
import type { ToolDefinition } from "@mariozechner/pi-coding-agent";

function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function todayIso(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function createPlanTool(workspaceDir: string): ToolDefinition {
  const params = Type.Object({
    plan_name: Type.String({
      description: "Short descriptive name for the plan (e.g. 'charge-stability-sweep'). Will be slugified.",
    }),
    version: Type.String({
      description: "Version label (e.g. 'v1', 'v2'). Bump this to create a revision; same version on the same day cannot be overwritten.",
    }),
    content: Type.String({
      description:
        "Full plan body in Markdown. Must include sections: ## Objective, ## Implementation Plan (with `- [ ]` checkboxes), ## Verification, ## Risks.",
    }),
  });

  return {
    name: "plan",
    label: "Create Plan",
    description:
      "Create a new versioned plan file in the workspace. Use for strategic measurement or device-operation plans " +
      "that should persist as durable artifacts. Each call creates an immutable file; to revise, bump the version. " +
      "Available only to the planner subagent role.",
    parameters: params,
    async execute(
      _toolCallId: string,
      p: Static<typeof params>,
    ): Promise<AgentToolResult<unknown>> {
      const plansDir = join(workspaceDir, "plans");
      mkdirSync(plansDir, { recursive: true });

      const slug = slugify(p.plan_name);
      const filename = `${todayIso()}-${slug}-${p.version}.md`;
      const filepath = join(plansDir, filename);

      if (existsSync(filepath)) {
        return ok({
          error: "plan_exists",
          filepath: toPortablePath(filepath),
          message: `Plan file already exists at ${filepath}. Bump the version to create a revision.`,
        });
      }

      writeFileSync(filepath, p.content, "utf-8");
      return ok({
        filepath: toPortablePath(filepath),
        plan_name: p.plan_name,
        version: p.version,
      });
    },
  };
}

function ok(data: unknown): AgentToolResult<unknown> {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
    details: {},
  };
}

function toPortablePath(path: string): string {
  return path.replace(/\\/g, "/");
}
