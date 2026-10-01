/**
 * Write tool wrapper.
 * Wraps Pi-Agent's createWriteTool for customization.
 */

import { createWriteTool as piCreateWriteTool } from "@earendil-works/pi-coding-agent";
import type { AgentTool } from "@earendil-works/pi-agent-core";

export function createWriteTool(cwd: string): AgentTool<any> {
  return piCreateWriteTool(cwd);
}
