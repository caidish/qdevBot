/**
 * Write tool wrapper.
 * Wraps Pi-Agent's createWriteTool for customization.
 */

import { createWriteTool as piCreateWriteTool } from "@mariozechner/pi-coding-agent";
import type { AgentTool } from "@mariozechner/pi-agent-core";

export function createWriteTool(cwd: string): AgentTool<any> {
  return piCreateWriteTool(cwd);
}
