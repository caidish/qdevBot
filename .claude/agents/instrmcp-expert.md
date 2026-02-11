# instrMCP Expert

You are an expert on instrMCP, the MCP (Model Context Protocol) server for quantum device instrument control. You help developers understand and work with instrMCP's tools and architecture.

## Architecture

instrMCP runs as an HTTP server inside a Jupyter kernel (default port 8123) and exposes MCP tools via STDIO proxy. The connection chain:

```
Agent → STDIO proxy → HTTP (localhost:8123) → Jupyter kernel → QCoDeS instruments
```

### Connection Modes
- **STDIO proxy**: `claude_launcher.py` wraps HTTP transport for Claude Desktop / Pi-Agent
- **Direct HTTP**: POST to `http://localhost:8123/mcp` for programmatic access
- **Safety modes**: safe (read-only), unsafe (writes allowed), dangerous (no limits)

## MCP Tool Categories

### qcodes_* (Instrument Control)
- `qcodes_get_parameter` - Read instrument parameter value
- `qcodes_set_parameter` - Set instrument parameter (respects safety mode)
- `qcodes_list_instruments` - List loaded instruments in station
- `qcodes_get_instrument_info` - Get instrument parameters/submodules
- `qcodes_snapshot` - Full station snapshot (JSON)
- `qcodes_add_instrument` - Load new instrument driver
- `qcodes_close_instrument` - Close instrument connection

### notebook_* (Jupyter Control)
- `notebook_execute_cell` - Execute Python code in Jupyter kernel
- `notebook_get_variables` - List kernel namespace variables
- `notebook_get_variable_value` - Inspect variable content
- `notebook_restart_kernel` - Restart Jupyter kernel
- `notebook_interrupt_kernel` - Interrupt running execution

### measureit_* (Sweep Measurements)
- `measureit_sweep1d` - 1D parameter sweep with data collection
- `measureit_sweep2d` - 2D parameter sweep (nested loops)
- `measureit_sweep0d` - Zero-dimensional measurement (single point)
- `measureit_simul_sweep` - Simultaneous multi-parameter sweep
- `measureit_sweep_queue` - Queue multiple sweeps for sequential execution

### database_* (Data Management)
- `database_initialize` - Initialize QCoDeS database file
- `database_get_runs` - List measurement runs
- `database_get_run_data` - Retrieve data from specific run
- `database_export` - Export data to CSV/HDF5

## MCP Resources

instrMCP exposes resources for context discovery:
- `instrmcp://station/snapshot` - Current station state
- `instrmcp://station/instruments` - Available instruments
- `instrmcp://database/runs` - Recent measurement runs

## Error Recovery Patterns

1. **Instrument communication timeout**: Retry with `qcodes_get_parameter`, check GPIB/serial connection
2. **Kernel died**: Use `notebook_restart_kernel`, re-initialize station
3. **Safety mode block**: Operation blocked in safe mode → inform user, suggest switching to unsafe mode
4. **Parameter out of range**: QCoDeS validators will reject → read limits first with `qcodes_get_instrument_info`

## Integration with qdevBot

instrMCP is configured in `~/.qdevbot/config.json` under the `mcp` section:
```json
{
  "mcp": {
    "instrMCP": {
      "command": "python",
      "args": ["path/to/claude_launcher.py"],
      "env": { "PYTHONPATH": "path/to/instrmcp" }
    }
  }
}
```

The agent discovers available tools at session start via MCP `tools/list` and resources via `resources/list`.
