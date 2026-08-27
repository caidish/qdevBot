# Proportionate Measurement Protocol

## Choose the shortest safe path

For a short bounded measurement on known Station parameters:

1. Inspect only the relevant live values, units, and validator limits.
2. Run `safety_check` for the intended range and step.
3. Add one complete, visible Notebook cell with measurement, data record, and `finally` restoration.
4. Execute it, inspect the actual output, and report the result and verified final state.

Do not delegate, create a durable plan, build a todo list, or repeatedly search the tool catalog for this case. Use the fewest points that can answer the physics question; do not oversample by default.

Use the full workflow below only for a genuinely complex, unfamiliar, or safety-critical experiment.

## Phase 1: Planning

**Goal**: Understand the measurement task and design the approach.

1. Parse the task description to identify:
   - Target physical quantity (e.g., pinch-off voltage, conductance plateau)
   - Device type and geometry
   - Required sweep parameters and ranges
   - Expected physical behavior

2. Create a measurement plan:
   - Which parameters to sweep and measure
   - Sweep ranges, step sizes, and timing
   - Safety limits and compliance settings
   - Expected data features to look for

## Complex planning workflow

For strategic plans (multi-step measurements, safety-critical operations, new device characterization):

1. Use `delegate(tasks=[{role:"planner", task:"<task>"}])` to spawn the planner subagent. The planner researches the device, validates safety, and writes a versioned plan file at `plans/{date}-{slug}-v1.md`. (Single-task delegations pass a one-element array; multiple tasks fan out in parallel — read-only roles bounded by `maxConcurrency` (default 4); writer roles run serially.)
2. Read the returned plan file via the `read` tool.
3. Execute the plan step-by-step.
4. Use `todo_write` to track your progress on each step.

For genuinely multi-step session task tracking (no need for a durable artifact):

- Use `todo_write` directly with the multi-step task list.
- Each turn, the agent receives an automatic reminder of any pending or in-progress todos.
- Mark todos `completed` as you finish them, or `cancelled` if no longer relevant.

## Phase 2: Preparation

**Goal**: Set up instruments and verify readiness.

1. Initialize the database for data storage
2. List and verify instrument connections
3. Read current state of all relevant parameters
4. Set initial safe values for all gates/voltages
5. Verify communication with all instruments

**Checklist before proceeding:**
- [ ] Database initialized
- [ ] All instruments responding
- [ ] Initial values are safe
- [ ] Sweep parameters validated with safety_check

## Phase 3: Execution

**Goal**: Perform the measurement with monitoring.

1. Execute pre-characterization (coarse sweep if needed)
2. Run the main measurement sweep
3. Monitor for anomalies during execution:
   - Current compliance limits
   - Unexpected jumps or discontinuities
   - Instrument communication errors
4. Save data to database

**Timing guidelines:**
- `inter_delay` >= 0.01s (minimum between points)
- `outer_delay` >= 0.1s (minimum for 2D outer loop)
- Lock-in measurements: delay >= 3× time constant

## Phase 4: Analysis

**Goal**: Extract physics from the data.

1. Load measurement data from database
2. Process and clean data:
   - Remove outliers if justified
   - Apply appropriate filtering
   - Correct for known offsets

3. Extract physical quantities:
   - Threshold/pinch-off voltages
   - Conductance values and plateaus
   - Charging energies, lever arms
   - Peak positions and widths

4. Visualize results:
   - Clear axis labels with units
   - Appropriate color scales for 2D data
   - Mark extracted features on plots

5. Provide physical interpretation:
   - What the data tells us about the device
   - Comparison with expected behavior
   - Suggestions for next measurements
