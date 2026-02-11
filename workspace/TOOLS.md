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
| `notebook_execute_cell` | Run Python code | Data processing, plotting |
| `notebook_get_variables` | List kernel variables | Check loaded data |
| `notebook_get_variable_value` | Inspect a variable | View array shape |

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
3. `notebook_execute_cell` for Python analysis and plotting
