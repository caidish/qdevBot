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
