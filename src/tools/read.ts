/**
 * Read tool wrapper.
 * Wraps Pi-Agent's createReadTool for customization.
 */

import { createReadTool as piCreateReadTool } from "@mariozechner/pi-coding-agent";
import type { AgentTool } from "@mariozechner/pi-agent-core";

export function createReadTool(cwd: string): AgentTool<any> {
  return piCreateReadTool(cwd);
}
