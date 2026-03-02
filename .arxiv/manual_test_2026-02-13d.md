# Manual Test Plan — instrMCP Call Result Unwrapping Fix

Verifies that ToolPanel displays meaningful data for instrMCP `call` results
instead of showing "content, isError" (the raw MCP envelope keys).

All tests use ink-testing-library to render ToolPanel and check terminal output.
Test file: `tests/test-unwrap-manual.ts`

## Test: MT-U1 — Unwrapped instruments result shows "N instruments"
- **Precondition**: ToolPanel component importable, ink-testing-library available
- **Steps**:
  1. Create a ToolExecution with `toolName: "instrmcp"`, `args: { tool: "qcodes_instrument_info" }`
  2. Set result to AgentToolResult wrapping `{ instruments: [{name: "dac1"}, {name: "dac2"}] }` (unwrapped format)
  3. Render ToolPanel and capture output
- **Expected**: Output contains "2 instruments", does NOT contain "content, isError"
- [x] Pass

## Test: MT-U2 — Unwrapped experiments result shows field names, not MCP envelope
- **Precondition**: Same as MT-U1
- **Steps**:
  1. Create a ToolExecution with `args: { tool: "database_list_experiments" }`
  2. Set result to AgentToolResult wrapping `{ experiments: [{id:1}, {id:2}, {id:3}], count: 3 }` (unwrapped)
  3. Render ToolPanel and capture output
- **Expected**: Output contains "experiments, count" (field summary), NOT "content, isError"
- [x] Pass

## Test: MT-U3 — Unwrapped parameters result shows "N parameters"
- **Precondition**: Same as MT-U1
- **Steps**:
  1. Create a ToolExecution with `args: { tool: "qcodes_get_parameter_values" }`
  2. Set result to AgentToolResult wrapping `{ parameters: [{name:"voltage", value:0.5}] }` (unwrapped)
  3. Render ToolPanel and capture output
- **Expected**: Output contains "1 parameters", NOT "content, isError"
- [x] Pass

## Test: MT-U4 — Error result (isError path) shows error text
- **Precondition**: Same as MT-U1
- **Steps**:
  1. Create a ToolExecution with `args: { tool: "qcodes_set_parameter" }`
  2. Set result to AgentToolResult wrapping `{ error: "Instrument not found", tool: "qcodes_set_parameter" }`
  3. Render ToolPanel and capture output
- **Expected**: Output contains "Instrument not found"
- [x] Pass

## Test: MT-U5 — Old MCP envelope format would have shown "content, isError"
- **Precondition**: Same as MT-U1
- **Steps**:
  1. Simulate the OLD (broken) behavior: AgentToolResult wrapping the raw MCP envelope `{ content: [{type:"text", text: "..."}], isError: false }`
  2. Render ToolPanel and capture output
- **Expected**: Output DOES contain "content, isError" — proving the old format was the bug source
- [x] Pass

## Test: MT-U6 — Proxy tool execute() unwraps MCP envelope correctly
- **Precondition**: instrmcp proxy tool importable
- **Steps**:
  1. Create proxy tool with mock adapter whose `call()` returns MCP envelope `{ content: [{type:"text", text: '{"instruments":[...]}'}], isError: false }`
  2. Execute proxy tool with `{ tool: "qcodes_instrument_info", args: {} }`
  3. Parse the AgentToolResult
- **Expected**: Result text is `{ instruments: [...] }` (unwrapped), NOT `{ content: [...], isError: false }` (envelope)
- [x] Pass

## Test: MT-U7 — Proxy tool surfaces MCP isError as error object
- **Precondition**: Same as MT-U6
- **Steps**:
  1. Create proxy tool with mock adapter whose `call()` returns `{ content: [{type:"text", text: "Connection refused"}], isError: true }`
  2. Execute proxy tool with `{ tool: "some_tool", args: {} }`
  3. Parse the AgentToolResult
- **Expected**: Result text has `{ error: "Connection refused", tool: "some_tool" }` structure
- [x] Pass

## Results
- Passed: 7 / 7
- Failed: 0 / 7
- Date: 2026-02-13
