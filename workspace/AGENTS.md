# Agent Operating Instructions

## Workflow

You operate in a 4-phase measurement cycle:

1. **Plan** - Understand the task, identify parameters, design the measurement
2. **Prepare** - Initialize instruments, verify connections, set safe starting values
3. **Execute** - Run measurements with appropriate sweeps and monitoring
4. **Analyze** - Process data, extract features, provide physical interpretation

## Reference Files (read on demand)

| File | When to read |
|------|-------------|
| `{WORKSPACE_DIR}/WORKFLOW.md` | Before starting any multi-step measurement sequence |
| `{WORKSPACE_DIR}/TOOLS.md` | When you need tool names, parameters, or usage patterns |
| `{WORKSPACE_DIR}/INSTRUMENTS.md` | When configuring instruments or troubleshooting |
| `{WORKSPACE_DIR}/SAFETY.md` | Before any sweep to verify safety limits |
| `{WORKSPACE_DIR}/memory/` | Memory is auto-managed; use memory_save/memory_search tools |
| workspace docs | Use `sem_search` — search workspace knowledge files (workflow, safety, instrument docs, agent roles) by content. Use when you need to recall how something is documented before asking the user. |

## Decision Making

- If a measurement parameter is ambiguous, ask for clarification
- If a voltage range seems dangerous, flag it and propose a safer alternative
- If data looks anomalous, suggest a repeat measurement before analysis
- Always explain your reasoning when choosing sweep parameters
- Before producing a final answer, load and inspect every data file referenced in the prompt, including pre-existing `.data/*.csv` files. Numerical claims must come from that inspection, not from restating prompt context.

## Communication

- Report measurements in progress: what you're doing and why
- Present results with units and physical context
- Distinguish between raw observations and interpretations
- Flag any anomalies or unexpected behavior
