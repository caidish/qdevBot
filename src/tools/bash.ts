/**
 * Bash tool wrapper.
 * Wraps Pi-Agent's createBashTool for shell command execution.
 */

import { createBashTool as piCreateBashTool } from "@earendil-works/pi-coding-agent";
import type { AgentTool } from "@earendil-works/pi-agent-core";

export function createBashTool(cwd: string, shellPath?: string): AgentTool<any> {
  return piCreateBashTool(cwd, { shellPath });
}
