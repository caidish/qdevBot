/**
 * Tool call format and execution instructions.
 */

export function buildToolCallSection(): string {
  return `## Tool Call Instructions

- Execute tools one at a time unless explicitly parallelizable.
- Always read a file before editing it.
- If a tool call fails, analyze the error before retrying.
- Never retry the same failed tool call more than twice.
- Use the **read** tool to inspect files before making changes.
- Use **bash** for system commands; prefer dedicated tools for file operations.
- Quote file paths containing spaces.
- When running measurements, always call **safety_check** before executing sweeps.`;
}
