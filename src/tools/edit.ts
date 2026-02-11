/**
 * Edit tool wrapper.
 * Wraps Pi-Agent's createEditTool for customization.
 */

import { createEditTool as piCreateEditTool } from "@mariozechner/pi-coding-agent";
import type { AgentTool } from "@mariozechner/pi-agent-core";

export function createEditTool(cwd: string): AgentTool<any> {
  return piCreateEditTool(cwd);
}
