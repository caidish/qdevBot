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
- Use **patch** for in-place file edits; **write** only when creating a new file or replacing one wholesale.
- Use **fs_search** (regex content) and **find_files** (glob) instead of bash grep/find.
- Use **bash** for system commands; prefer dedicated tools for file operations.
- Quote file paths containing spaces.
- When running measurements, always call **safety_check** before executing sweeps.`;
}
