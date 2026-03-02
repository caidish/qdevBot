# Manual Test Plan — Planning System (instrMCP + Model Selection)

Tests use ink-testing-library and vitest. Focus areas: instrMCP tool behavior during plan mode, model selection with different models (haiku, sonnet).

## Test: PLAN-MCP-T1 — instrMCP status works during plan mode
- **Precondition**: PlanManager in plan mode, instrmcp tool created with null adapter
- **Steps**:
  1. Enter plan mode via planManager.enterPlanMode()
  2. Call instrmcp({ status: true })
- **Expected**: Returns status result (not blocked by sandbox since instrmcp is a custom tool, not a base tool)
- [x] Pass

## Test: PLAN-MCP-T2 — instrMCP search works during plan mode
- **Precondition**: PlanManager in plan mode, instrmcp tool with null adapter
- **Steps**:
  1. Enter plan mode
  2. Call instrmcp({ search: "sweep" })
- **Expected**: Returns search result (empty for null adapter, but no sandbox error)
- [x] Pass

## Test: PLAN-MCP-T3 — instrMCP call works during plan mode (no sandbox block)
- **Precondition**: PlanManager in plan mode, instrmcp tool with null adapter
- **Steps**:
  1. Enter plan mode
  2. Call instrmcp({ tool: "qcodes_list", args: {} })
- **Expected**: Returns "not configured" error from null adapter (NOT plan_mode_restricted)
- [x] Pass

## Test: PLAN-MCP-T4 — instrMCP param_config during plan mode
- **Precondition**: PlanManager in plan mode
- **Steps**:
  1. Enter plan mode
  2. Call instrmcp({ param_config: true })
- **Expected**: Returns param filter config (not blocked)
- [x] Pass

## Test: PLAN-MCP-T5 — bash blocked but instrmcp free during plan mode (contrast)
- **Precondition**: createBaseToolsOverride + createCustomTools with planManager
- **Steps**:
  1. Enter plan mode
  2. Call bash({ command: "ls" }) → blocked
  3. Call instrmcp({ status: true }) → not blocked
- **Expected**: bash gets plan_mode_restricted, instrmcp returns normally
- [x] Pass

## Test: PLAN-MODEL-T1 — formatModelText with Haiku model
- **Precondition**: ModelInfo with claude-haiku-4-5 as current
- **Steps**:
  1. Create ModelInfo with haiku model details
  2. Call formatModelText()
- **Expected**: Displays haiku model name, lower cost, correct context window
- [x] Pass

## Test: PLAN-MODEL-T2 — formatModelText with Sonnet model
- **Precondition**: ModelInfo with claude-sonnet-4-5 as current
- **Steps**:
  1. Create ModelInfo with sonnet model details
  2. Call formatModelText()
- **Expected**: Displays sonnet model name, correct cost and context window
- [x] Pass

## Test: PLAN-MODEL-T3 — formatModelText shows both haiku and sonnet available
- **Precondition**: ModelInfo with both models in available list
- **Steps**:
  1. Create ModelInfo with both haiku and sonnet in availableModels
  2. Call formatModelText()
- **Expected**: Both models listed, current model has *(current)* marker
- [x] Pass (2 sub-tests: current on sonnet, current on haiku)

## Test: PLAN-SPLIT-T1 — New config split preserves instrMCP connection during plan flow
- **Precondition**: Full QdevBotConfig with instrMCP url
- **Steps**:
  1. splitOldConfig() the full config
  2. Verify instrMcp.url present
  3. composeConfig() back
  4. Verify mcp.instrMCP.url preserved
- **Expected**: instrMCP connection details survive split/compose round-trip
- [x] Pass (2 sub-tests: basic url, full config with headers + paramFilter + disabledTools + haiku model)

## Results
- Passed: 10 / 10
- Failed: 0 / 10
- Date: 2026-02-13
