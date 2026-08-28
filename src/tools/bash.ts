/**
 * Bash tool wrapper.
 * Wraps Pi-Agent's createBashTool for shell command execution.
 */

import { createBashTool as piCreateBashTool } from "@mariozechner/pi-coding-agent";
import type { AgentTool } from "@mariozechner/pi-agent-core";

export function createBashTool(cwd: string, shellPath?: string): AgentTool<any> {
  return piCreateBashTool(cwd, { shellPath });
}
