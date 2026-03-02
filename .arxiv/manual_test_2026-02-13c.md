# Manual Test Plan — /context Token Usage Display

## Test: CTX-1 — /context shows token usage after an agent turn
- **Precondition**: qdevBot initialized, API key valid
- **Steps**:
  1. Create a qdevBot session
  2. Send a message to the agent (establishes context usage)
  3. Read contextUsage from getContextUsage()
  4. Build contextInfo with contextUsage and call formatContextText()
  5. Verify output contains token count and percentage
- **Expected**: Output contains "Context:" line with tokens/window/percentage
- [x] Pass
- **Actual**: `**Context:** 6.9k / 200k tokens (3%)` — 6925 tokens after one turn

## Test: CTX-2 — /context omits token usage before any conversation
- **Precondition**: None
- **Steps**:
  1. Call formatContextText() with contextUsage: null
  2. Verify output does NOT contain "Context:" line
- **Expected**: No context usage shown when data unavailable
- [x] Pass
- **Actual**: Correctly omitted — no "Context:" line when null

## Test: CTX-3 — buildContextSections includes usage in Config summary
- **Precondition**: None
- **Steps**:
  1. Call buildContextSections() with contextUsage set to { tokens: 45000, contextWindow: 200000, percent: 22.5 }
  2. Check Config section summary contains "23% ctx"
  3. Check Config section details contains "Context: 45.0k / 200k tokens (23%)"
- **Expected**: Config section shows context usage in both summary and details
- [x] Pass
- **Actual**: summary="anthropic/claude-sonnet-4-5 | high | 23% ctx", details includes "Context: 45.0k / 200k tokens (23%)"

## Test: CTX-4 — buildContextSections Config summary without usage
- **Precondition**: None
- **Steps**:
  1. Call buildContextSections() with no contextUsage
  2. Check Config section summary does NOT contain "ctx"
- **Expected**: Config summary shows only model and thinking level
- [x] Pass
- **Actual**: summary="test-model | off" — no ctx suffix

## Test: CTX-5 — E2E real session: /context after agent turn
- **Precondition**: qdevBot initialized, API key valid
- **Steps**:
  1. Create a qdevBot session
  2. Send a brief prompt to the agent
  3. Get contextUsage from getContextUsage()
  4. Build full context text with usage
  5. Verify tokens > 0, contextWindow > 0, percent > 0
  6. Verify formatted text contains "Context:" with valid numbers
- **Expected**: Real context usage data flows through to formatted output
- [x] Pass
- **Actual**: 6925 tokens, 200000 context window, 3.5% — correctly formatted as "6.9k / 200k tokens (3%)"

## Results
- Passed: 5 / 5
- Failed: 0 / 5
- Date: 2026-02-13
- Method: E2E via `npx tsx e2e-test-context-usage.ts` (real LLM calls for CTX-1/5, unit for CTX-2/3/4)
