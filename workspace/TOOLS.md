# Tool Usage Reference

## instrMCP Tool Categories

### Instrument Control (qcodes_*)
| Tool | Purpose | Example |
|------|---------|---------|
| `qcodes_list_instruments` | List loaded instruments | Check what's connected |
| `qcodes_get_instrument_info` | Get parameter details | Find voltage ranges |
| `qcodes_get_parameter` | Read a value | Read gate voltage |
| `qcodes_set_parameter` | Set a value | Set bias voltage |
| `qcodes_snapshot` | Full station state | Save configuration |

### Jupyter Control (notebook_*)
| Tool | Purpose | Example |
|------|---------|---------|
| `notebook_add_cell` | Add a visible cell | `cell_type`, `position`, `content` |
| `notebook_execute_active_cell` | Run the visible active cell with consent | `timeout` must be positive when supplied |
| `notebook_execute_code` | Run code directly without adding a cell | Recovery only; still requires consent |
| `notebook_list_variables` | List kernel variables | Check what is loaded |
| `notebook_read_variable` | Inspect a variable | Read a named value |
| `notebook_read_active_cell` | Read the selected cell | Verify visible source |

### Measurements (measureit_*)
| Tool | Purpose | Example |
|------|---------|---------|
| `measureit_sweep1d` | 1D parameter sweep | Gate characterization |
| `measureit_sweep2d` | 2D nested sweep | Stability diagram |
| `measureit_sweep0d` | Point measurement | Timed monitoring |

### Data Management (database_*)
| Tool | Purpose | Example |
|------|---------|---------|
| `database_initialize` | Create/open database | Start measurement session |
| `database_get_runs` | List measurements | Review past data |
| `database_get_run_data` | Retrieve data | Load for analysis |

## Common Patterns

### Start a measurement session
1. `database_initialize` with a database path
2. `qcodes_list_instruments` to see available instruments
3. `qcodes_get_instrument_info` for each instrument's parameters
4. `safety_check` with planned sweep parameters
5. Execute measurement with `measureit_*` tools

### Analyze results
1. `database_get_runs` to find the run
2. `database_get_run_data` to retrieve data
3. `notebook_add_cell` followed by `notebook_execute_active_cell` for visible, consented analysis

## Workspace Search

### `sem_search`

Workspace knowledge search via FTS5 over markdown sections of `~/.qdevbot/workspace/`.

**Args:** `query: string`, `limit?: int (default 5, max 20)`.
**Returns:** `{results: [{path, line, heading, snippet, matched_terms}], total}`.

Use for: "how do I X" / "where is Y documented" / "what is the procedure for Z" — anything you'd ask of the SOUL/AGENTS/WORKFLOW/SAFETY/INSTRUMENTS docs or the agent role files.

Distinct from:
- `fs_search` — regex over your project at cwd.
- `find_files` — glob over cwd.
- `memory_search` — past memories you saved (separate index).

## Planning & Todos

### `todo_write`

Insert, update, or remove items in the session todo list.

**Args:** `todos: Array<{content, status}>` where status is `pending | in_progress | completed | cancelled`.

Content acts as a unique key — re-use to update; status `cancelled` removes.

Use frequently. Pending items trigger an automatic reminder at the start of subsequent turns.

### `todo_read`

Returns the current todo list. Use after compaction or after a subagent call to re-orient.

### `delegate(tasks=[{role, task, context?}], maxConcurrency?)`

Spawn one or more subagents in parallel. `tasks` is always an array; pass a one-element array for a single delegation. Each entry has `role` (e.g., `"planner"`, `"qdev-research"`), `task` (the work), and optional `context`. Read-only roles run in parallel up to `maxConcurrency` (default 4, max 8); writer roles (`mcpAccess: own-readwrite`) run strictly sequentially. Returns an array of per-child summaries in input order. Available roles are defined in `workspace/agents/*.md`. See WORKFLOW.md.
