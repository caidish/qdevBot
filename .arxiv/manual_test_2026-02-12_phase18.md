# Manual Test Plan — Phase 18: ToolPanel + SystemMessage

## Test: MT-1 instrMCP status shows Connected summary (AgentToolResult wrapper)
- **Precondition**: Build passes (`npx tsc`)
- **Steps**:
  1. Render ToolPanel with instrMCP status tool, result wrapped in AgentToolResult format `{ content: [{type: "text", text: JSON.stringify({connected: true, toolCount: 12, ...})}], details: {} }`
  2. Check stripped ANSI output
- **Expected**: Header shows `instrMCP(status)`, summary shows `⎿  Connected (12 tools)`
- [x] Pass

## Test: MT-2 instrMCP search shows Found N tools (AgentToolResult wrapper)
- **Precondition**: Build passes
- **Steps**:
  1. Render ToolPanel with instrMCP search tool, result wrapped in AgentToolResult with `{search: "voltage", results: [{name: "t1"}, {name: "t2"}]}`
  2. Check stripped ANSI output
- **Expected**: Header shows `instrMCP(search: voltage)`, summary shows `⎿  Found 2 tools`
- [x] Pass

## Test: MT-3 instrMCP call with instrument list shows N instruments
- **Precondition**: Build passes
- **Steps**:
  1. Render ToolPanel with instrMCP call to `qcodes_instrument_info`, result with `{instruments: [{name: "dac1"}, {name: "dac2"}]}`
  2. Check stripped ANSI output
- **Expected**: Header shows `instrMCP(call: qcodes_instrument_info)`, summary shows `⎿  2 instruments`
- [x] Pass

## Test: MT-4 instrMCP describe shows Schema summary
- **Precondition**: Build passes
- **Steps**:
  1. Render ToolPanel with instrMCP describe of `measureit_sweep1d`, result with `{name: "measureit_sweep1d", description: "Run 1D sweep", inputSchema: {}}`
  2. Check stripped ANSI output
- **Expected**: Header shows `instrMCP(describe: measureit_sweep1d)`, summary shows `⎿  Schema for measureit_sweep1d`
- [x] Pass

## Test: MT-5 instrMCP resources shows N resources
- **Precondition**: Build passes
- **Steps**:
  1. Render ToolPanel with instrMCP resources, result with `{resources: [{uri: "r1"}, {uri: "r2"}, {uri: "r3"}]}`
  2. Check stripped ANSI output
- **Expected**: Header shows `instrMCP(resources)`, summary shows `⎿  3 resources`
- [x] Pass

## Test: MT-6 instrMCP resource_uri shows line count
- **Precondition**: Build passes
- **Steps**:
  1. Render ToolPanel with instrMCP resource_uri, result with `{uri: "resource://template", content: "line1\nline2\nline3\nline4"}`
  2. Check stripped ANSI output
- **Expected**: Header shows `instrMCP(resource:`, summary shows `⎿  4 lines`
- [x] Pass

## Test: MT-7 instrMCP call with variables shows N variables
- **Precondition**: Build passes
- **Steps**:
  1. Render ToolPanel with instrMCP call to `notebook_list_variables`, result with `{variables: [{name: "station"}, {name: "db"}]}`
  2. Check stripped ANSI output
- **Expected**: Summary shows `⎿  2 variables`
- [x] Pass

## Test: MT-8 Full pipeline: reducer TOOL_START→TOOL_END with AgentToolResult renders summary
- **Precondition**: Build passes
- **Steps**:
  1. Build state via reducer: STREAM_START → TEXT_DELTA → TOOL_START(instrmcp, search) → TOOL_END(AgentToolResult with results) → TEXT_DELTA → AGENT_END
  2. Render AssistantMessage with resulting message
  3. Check stripped ANSI output
- **Expected**: Output contains `instrMCP(search:` header AND `Found N tools` summary in correct order between text blocks
- [x] Pass

## Test: MT-9 SystemMessage renders /context markdown (headings, bold, bullets)
- **Precondition**: Build passes
- **Steps**:
  1. Build state via reducer: SESSION_READY → SYSTEM_MESSAGE with markdown text containing `## Agent Context`, `**Model:** test`, `- item1`
  2. Render MessageList with resulting messages
  3. Check stripped ANSI output
- **Expected**: Output does NOT contain raw `##` or `**` markers. Contains rendered heading text "Agent Context", rendered bold "Model:", and bullet items.
- [x] Pass

## Test: MT-10 SystemMessage is NOT rendered as cyan user message
- **Precondition**: Build passes
- **Steps**:
  1. Build state via reducer: SYSTEM_MESSAGE with text "## Help"
  2. Render MessageList
  3. Check stripped ANSI output
- **Expected**: Output does NOT contain `> ## Help` (user message prefix). System message renders independently without `>` prefix.
- [x] Pass

## Results
- Passed: 10 / 10
- Failed: 0 / 10
- Date: 2026-02-12
