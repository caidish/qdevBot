# Tool Usage Reference

The tools exposed in the current Session are the source of truth. instrMCP versions and Station adapters differ, so never assume a tool exists because an older example named it.

## Instrument access

1. Call `instrmcp({ status: true })` once to see the current categories.
2. Use the preloaded tool schemas in the system prompt. Search or describe only when a needed tool is not already described.
3. Use `qcodes_get_parameter_values` for supported read-only multi-reads.
4. If no direct write tool is listed, do not keep searching for `qcodes_set_parameter`. Add a visible notebook cell and write through the Station-bound QCoDeS parameter:

```python
# Use the instrument names already bound in this Experiment kernel.
dac.ch01.voltage.set(0.05)  # parameter(0.05) is also valid for QCoDeS parameters
measured = dac.ch01.voltage()
```

Notebook execution remains subject to the visible Jupyter consent prompt and Desktop safety policy.

## Desktop Measurement Dashboard

Desktop control kernels preload `qdevbot_publish_observability(payload)`. Its exact outer shape is `qdevbot_publish_observability({"measurements": [measurement], "outputs": outputs})`; never pass the measurement object directly or nest outputs inside it. Publish the current accumulated measurement snapshot from the visible notebook cell after the first point, periodically during acquisition, and at completion. Use a stable measurement ID and finite values; include a complete row-major `map` for a finished rectangular 2D scan.

This is Agent-owned plumbing. Never ask the user to provide measurement IDs, source IDs, or channel strings. Measurement status must be one of `queued`, `running`, `completed`, `failed`, or `aborted`; never use `error`.

Only publish an output after it exists under the current Experiment's managed data directory. In a control Notebook, use `experiment_data_dir = Path(qdevbot_database_path).resolve().parent`, derive `project_root = Path(qdevbot_database_path).resolve().parents[2]`, and pass `output_path.relative_to(project_root).as_posix()` as `relativePath`. The preloaded variable is `qdevbot_database_path`; do not invent project/Experiment globals. Valid `sourceKind` values are `measureit`, `qdevbot`, and `instrmcp`; use `qdevbot` for files written directly by the Notebook. A publication error does not erase valid Notebook or saved data, but it must be reported honestly.

## Visible notebook work

- Add complete measurement or analysis code with `notebook_add_cell` at the end.
- Execute that cell with `notebook_execute_active_cell`.
- Use `notebook_execute_code` only after two matching notebook-bridge failures. It does not create a visible record by itself.
- Do not use `time.sleep()` to pace measurements. Use MeasureIt delays and sweep lifecycle controls.

## MeasureIt sweeps

Read the matching MeasureIt resource template before the first sweep. The server may provide a template rather than a callable `measureit_sweep1d` or `measureit_sweep2d` tool.

In the same visible cell that starts a sweep:

```python
from measureit.tools import ensure_qt
ensure_qt()
```

Use `inter_delay` and `outer_delay` for settling. Monitor with bounded `measureit_get_status` calls when that tool is present. If progress stays at zero after two checks while setpoints moved, stop, restore the declared safe state, and report the failure.

## QCoDeS data analysis

Use the current Experiment database and run IDs:

```python
from qcodes.dataset import load_by_id
dataset = load_by_id(run_id)
parameter_data = dataset.get_parameter_data()
print(parameter_data.keys())
```

Do not pass a `path` keyword to `load_by_id` in the packaged runtime. Inspect the actual keys before indexing; setpoints are commonly nested under the dependent parameter.

## Workspace tools

- `sem_search`: search the workspace instructions and physics notes.
- `todo_write` / `todo_read`: track a genuinely multi-step task.
- `delegate`: use only when an independent specialist is needed. A short bounded measurement should be executed directly.
