# Workspace Indicator + Indicator Subarea — Manual Tests

## WI-T1: Workspace indicator dot visible in collapsed state
- **Precondition**: qdevbot running, WorkspaceBar collapsed (default)
- **Steps**: Look at the line below InputBox separator
- **Expected**: `● Workspace  ctrl+w` with a green `●` dot at col 0
- **Pass/Fail**: [ ]

## WI-T2: Workspace dot is green when all 6 files exist
- **Precondition**: `~/.qdevbot/workspace/` contains SOUL.md, AGENTS.md, WORKFLOW.md, TOOLS.md, INSTRUMENTS.md, SAFETY.md (all non-empty)
- **Steps**: Launch `npx qdevbot`, observe WorkspaceBar collapsed state
- **Expected**: Green `●` dot
- **Pass/Fail**: [ ]

## WI-T3: Separator between InputBox and indicator subarea
- **Precondition**: qdevbot running
- **Steps**: Look at the layout between the `> _` input line and the `● Workspace` line
- **Expected**: A dim gray `───` separator line between them
- **Pass/Fail**: [ ]

## WI-T4: Both indicators align at col 0 with consistent gutter
- **Precondition**: qdevbot running, instrMCP configured
- **Steps**: Compare `● Workspace  ctrl+w` and `● instrMCP  ctrl+i` lines
- **Expected**: Both `●` dots are at col 0, both labels start at col 2
- **Pass/Fail**: [ ]

## WI-T5: Ctrl+W expands WorkspaceBar (replaces indicator line)
- **Precondition**: qdevbot running
- **Steps**: Press Ctrl+W
- **Expected**: Bordered file browser panel appears, Escape or Ctrl+W closes it back to collapsed state with dot
- **Pass/Fail**: [ ]

## WI-T6: Full layout order is correct
- **Precondition**: qdevbot running
- **Steps**: Observe the full bottom section of the TUI
- **Expected**: Layout order from top to bottom:
  1. `──────` separator
  2. `> _` input line
  3. `──────` separator
  4. `● Workspace  ctrl+w`
  5. `● instrMCP  ctrl+i`
  6. `──────` separator
  7. `● qdevBot | model | ready`
- **Pass/Fail**: [ ]
