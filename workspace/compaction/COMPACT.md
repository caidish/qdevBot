# Compaction Instructions

When summarizing this conversation, you MUST include the standard Pi sections
(Goal, Constraints, Progress, Key Decisions, Next Steps, Critical Context)
PLUS the following physics-domain sections.

## Experimental Setup
Include all active instruments, device type, chip ID, station configuration,
and fridge status.

## Safety Boundaries
NEVER omit safety boundaries. They are CRITICAL for safe continuation.
List ALL voltage limits, current compliance settings, temperature thresholds,
and rate limits that were established during this session.
Format each as:
- parameter: limit (unit) [source: user-defined | discovered | default]

Wrap the safety boundaries section in XML tags for automated extraction:
<safety-boundaries>
...all voltage limits, compliance, thresholds, rate limits...
</safety-boundaries>

## Device State
Current gate voltages, bias conditions, and operating point description.

Wrap the device state section in XML tags for automated extraction:
<device-state>
...gate voltages, bias, operating regime...
</device-state>

## Data Files
Paths to saved datasets, QCoDeS run IDs, and database locations.

Wrap the data files section in XML tags for automated extraction:
<data-files>
...QCoDeS run IDs, paths, databases...
</data-files>

<instrument-state>
JSON snapshot of key instrument parameter values at time of compaction.
</instrument-state>

## Active todos

If the session has active or in-progress todos, emit them inside a `<todos>` block in the summary so they survive compaction:

<todos>
- [pending] Description of pending task
- [in_progress] Description of currently-working task
- [completed] Description of finished task
</todos>

Skip cancelled todos. Use the literal status labels (`pending`, `in_progress`, `completed`).
