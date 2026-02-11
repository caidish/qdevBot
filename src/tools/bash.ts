/**
 * Bash tool wrapper.
 * Wraps Pi-Agent's createBashTool with conda instrMCPdev prefix.
 */

import { createBashTool as piCreateBashTool } from "@mariozechner/pi-coding-agent";
import type { AgentTool } from "@mariozechner/pi-agent-core";

const CONDA_PREFIX =
  "source ~/miniforge3/etc/profile.d/conda.sh && conda activate instrMCPdev && ";

export function createBashTool(cwd: string): AgentTool<any> {
  return piCreateBashTool(cwd, {
    commandPrefix: CONDA_PREFIX,
  });
}
