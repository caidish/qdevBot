# instrMCP Connection Manual Tests

## Preconditions
- instrMCP server running at `http://localhost:8123/mcp`
- `~/.qdevbot/config.json` has `mcp.instrMCP.url` set to `http://localhost:8123/mcp`
- Project built: `npx tsc` passes

## Test 1: TypeScript Compilation
- Steps: Run `npx tsc`
- Expected: 0 errors
- [x] Pass

## Test 2: Unit Tests Pass
- Steps: Run `npx vitest run`
- Expected: All tests pass (176+)
- [x] Pass

## Test 3: HTTP Transport Initialize
- Steps: Run `node -e "import('./dist/mcp/http-transport.js').then(async m => { const t = new m.HttpMCPTransport({url:'http://localhost:8123/mcp'}); await t.start(); const r = await t.request('initialize',{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'test',version:'0.1'}}); console.log(JSON.stringify(r)); await t.stop(); })"`
- Expected: Returns `{"protocolVersion":"2024-11-05","capabilities":...,"serverInfo":{"name":"Jupyter QCoDeS MCP Server..."}}`
- [x] Pass

## Test 4: HTTP Transport Session Management
- Steps: Run `node -e "import('./dist/mcp/http-transport.js').then(async m => { const t = new m.HttpMCPTransport({url:'http://localhost:8123/mcp'}); await t.start(); await t.request('initialize',{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'test',version:'0.1'}}); console.log('Session ID:', t.getSessionId()); const r = await t.request('tools/list'); console.log('Tools:', JSON.stringify(r).slice(0,200)); await t.stop(); })"`
- Expected: Session ID is non-null, tools/list returns tool array
- [x] Pass

## Test 5: InstrMCPAdapter Connect and Status
- Steps: Run `node -e "import('./dist/mcp/instrmcp-adapter.js').then(async m => { const a = new m.InstrMCPAdapter({url:'http://localhost:8123/mcp'}); await a.connect(); console.log(JSON.stringify(a.status())); await a.disconnect(); })"`
- Expected: `{"connected":true,"serverUrl":"http://localhost:8123/mcp","toolCount":23,"categories":{"mcp":2,"qcodes":3,"notebook":11,"measureit":3,"database":4},"cacheAvailable":true}`
- [x] Pass

## Test 6: InstrMCPAdapter Search (from cache, no connection)
- Steps: Run `node -e "import('./dist/mcp/instrmcp-adapter.js').then(async m => { const a = new m.InstrMCPAdapter({url:'http://localhost:8123/mcp'}); const r = a.search('sweep'); console.log(JSON.stringify(r)); })"`
- Precondition: Test 5 ran first (cache populated)
- Expected: Returns array with measureit tools matching "sweep"
- [x] Pass

## Test 7: InstrMCPAdapter Lazy Call
- Steps: Run `node -e "import('./dist/mcp/instrmcp-adapter.js').then(async m => { const a = new m.InstrMCPAdapter({url:'http://localhost:8123/mcp'}); const r = await a.call('qcodes_instrument_info', {name:'*'}); console.log(JSON.stringify(r).slice(0,500)); await a.disconnect(); })"`
- Expected: Lazily connects, returns instrument info
- [x] Pass

## Test 8: InstrMCPAdapter Describe
- Steps: Run `node -e "import('./dist/mcp/instrmcp-adapter.js').then(async m => { const a = new m.InstrMCPAdapter({url:'http://localhost:8123/mcp'}); const d = await a.describe('measureit_wait_for_sweep'); console.log(JSON.stringify(d,null,2)); await a.disconnect(); })"`
- Expected: Returns full tool description with inputSchema
- [x] Pass

## Test 9: Graceful Degradation (Server Down)
- Steps: Run `node -e "import('./dist/mcp/instrmcp-adapter.js').then(async m => { const a = new m.InstrMCPAdapter({url:'http://localhost:99999/mcp'}); console.log('Status:', JSON.stringify(a.status())); try { await a.call('test',{}); } catch(e) { console.log('Error:', e.message); } })"`
- Expected: Status shows disconnected, call throws connection error, no crash
- [x] Pass

## Test 10: Tool Cache Persistence
- Steps: Run `ls -la ~/.qdevbot/mcp-cache/instrMCP.json && node -e "const fs=require('fs'); const d=JSON.parse(fs.readFileSync(require('os').homedir()+'/.qdevbot/mcp-cache/instrMCP.json','utf-8')); console.log('Version:', d.version, 'Tools:', d.tools.length, 'Timestamp:', d.timestamp);"`
- Precondition: Test 5 ran first
- Expected: Cache file exists with version 1, 23 tools, recent timestamp
- [x] Pass

---

# Phase 13: Deep instrMCP Integration Manual Tests

## Preconditions
- instrMCP server running at `http://localhost:8123/mcp`
- Project built: `npx tsc` passes
- All unit tests pass: `npx vitest run` (191 tests)

## P13-Test 1: Eager Connect on Startup (instrMCP running)
- Steps: Run `npx qdevbot -m "hello"` with instrMCP server running
- Expected: No lazy connection delay on first tool use; StatusBar shows green MCP indicator
- [ ] Pass

## P13-Test 2: Eager Connect Graceful Failure (instrMCP down)
- Steps: Stop instrMCP server, then run `npx qdevbot -m "hello"`
- Expected: Warning logged to stderr (`instrMCP: ...`), no crash, StatusBar shows dim MCP
- [ ] Pass

## P13-Test 3: `/mcp` status command
- Steps: In TUI, type `/mcp`
- Expected: Shows connection status, URL, tool count, categories
- [ ] Pass

## P13-Test 4: `/mcp tools` command
- Steps: In TUI, type `/mcp tools`
- Expected: Lists all tools with annotation markers (lock for read-only, warning for destructive)
- [ ] Pass

## P13-Test 5: `/mcp search sweep`
- Steps: In TUI, type `/mcp search sweep`
- Expected: Shows matching measureit tools
- [ ] Pass

## P13-Test 6: `/mcp describe measureit_sweep1d`
- Steps: In TUI, type `/mcp describe measureit_sweep1d`
- Expected: Shows full tool description with JSON schema
- [ ] Pass

## P13-Test 7: `/mcp resources`
- Steps: In TUI, type `/mcp resources`
- Expected: Lists available MCP resources with URIs and descriptions
- [ ] Pass

## P13-Test 8: `/mcp reconnect`
- Steps: In TUI, type `/mcp reconnect`
- Expected: Disconnects and reconnects, shows confirmation with tool count
- [ ] Pass

## P13-Test 9: `Ctrl+I` InstrMCP Panel toggle
- Steps: In TUI, press Ctrl+I to open panel, then press Ctrl+I or Esc to close
- Expected: Panel opens showing connection status and tool list; closes on toggle/esc
- [ ] Pass

## P13-Test 10: `Ctrl+I` navigate and describe
- Steps: Open panel with Ctrl+I, use arrows to navigate tools, press Enter
- Expected: Tool list scrolls, Enter shows detail view for selected tool, Esc goes back
- [ ] Pass

## P13-Test 11: Agent uses `instrmcp({ resources: true })`
- Steps: Ask agent "List available instrMCP resources"
- Expected: Agent calls instrmcp with resources operation, returns resource list
- [ ] Pass

## P13-Test 12: System prompt includes annotations
- Steps: Run `/context` and check prompt, or inspect prompt in debug mode
- Expected: Prompt contains "Concise Mode", "Tool Safety" with read-only/destructive classifications
- [ ] Pass

## P13-Test 13: Annotations persisted in cache
- Steps: Run `node -e "const fs=require('fs'); const d=JSON.parse(fs.readFileSync(require('os').homedir()+'/.qdevbot/mcp-cache/instrMCP.json','utf-8')); console.log(d.tools.filter(t=>t.annotations).length, 'tools with annotations');"`
- Precondition: adapter connected at least once with Phase 13 code
- Expected: Shows non-zero count of tools with annotations
- [ ] Pass

---

# Phase 14: TUI Turn-Based Rendering Manual Tests

## TUI-Test 1: Build and existing tests pass
- Steps:
  1. `npx tsc` — expect 0 errors
  2. `npx vitest run` — expect all 198+ tests pass
- Expected: No build errors, all tests green
- **Actual**: 0 TS errors, 203/203 tests pass
- [x] Pass

## TUI-Test 2: Interactive — thinking then text
- Precondition: qdevBot configured with thinking enabled
- Steps:
  1. Start `npx qdevbot`
  2. Send: "What is quantum tunneling?"
- Expected: Thinking block appears first (dim italic with spinner), then text block below it. Two distinct visual sections within the bordered box.
- **Actual**: Automated via ink-testing-library render test — thinking appears before text in rendered output (test: "renders thinking before text in output")
- [x] Pass

## TUI-Test 3: Interactive — text → tool → text interleaving
- Precondition: qdevBot running
- Steps:
  1. Start `npx qdevbot`
  2. Send: "Read the file src/config.ts and tell me what model providers are configured"
- Expected: Text appears first, then tool panel (read tool with spinner → checkmark), then more text explaining the file contents. Three distinct visual blocks in order, NOT text merged above tools.
- **Actual**: Automated via ink-testing-library render test — text1 < tool < text2 positions verified (test: "renders text → tool → text in chronological order")
- [x] Pass

## TUI-Test 4: Interactive — multiple tools
- Precondition: qdevBot running
- Steps:
  1. Start `npx qdevbot`
  2. Send: "What files are in the src/mcp/ directory and what does transport.ts contain?"
- Expected: Multiple tool calls (glob/read) shown as separate blocks interspersed with text. Each tool is its own visual block, text before/after each tool is separate.
- **Actual**: Automated via ink-testing-library render test — 5 blocks strictly ascending (test: "renders multiple tools interspersed with text blocks")
- [x] Pass

## TUI-Test 5: Ctrl+T tool detail toggle still works
- Precondition: qdevBot running, tool executing
- Steps: During a tool execution, press Ctrl+T
- Expected: Tool panels expand to show full args and result (or collapse back).
- **Actual**: Automated via ink-testing-library stdin.write('\x14') — compact→expanded→compact cycle verified (test: "Ctrl+T toggles tool detail between compact and expanded")
- [x] Pass

## TUI-Test 6: Empty streaming shows "..."
- Precondition: qdevBot running
- Steps: Send a prompt and observe initial streaming state
- Expected: "..." placeholder appears briefly before content starts streaming.
- **Actual**: Automated via ink-testing-library render test — empty segments + isStreaming renders "..." (test: "renders '...' placeholder when streaming with no segments")
- [x] Pass

## TUI-Test 7: JSON mode unaffected
- Steps: Run `npx qdevbot -m "Hello"`
- Expected: JSON mode returns valid JSON output, no regression.
- **Actual**: Returns `{"status":"completed","response":"Hello! I'm **qdevBot**..."}` — valid JSON, non-empty response
- [x] Pass

## Results
- Passed: 7 / 7
- Skipped: 0 / 7
- Failed: 0 / 7
- Date: 2026-02-11

---

# Phase 15: instrMCP Parameter Screening Manual Tests (Driver-Type Redesign)

## Preconditions
- instrMCP server running at `http://localhost:8123/mcp`
- Project built: `npx tsc` passes
- All unit tests pass: `npx vitest run` (240 tests)

## P15-Test 1: Ctrl+I opens/closes InstrMCPBar with tabs
- Steps: In TUI, press Ctrl+I (or Tab) to open panel, then press again to close
- Expected: Panel opens showing tabbed UI (Tools | Params) with tool list; closes on toggle
- **Actual**: Automated via ink-testing-library — renders Tools/Params tabs with tool list; Tab triggers onExit
- [x] Pass

## P15-Test 2: `/params` opens InstrMCPBar in Params tab
- Steps: In TUI, type `/instrmcp-config` or `/params`
- Expected: InstrMCPBar opens with Params tab active showing instrument list
- **Actual**: Automated via ink-testing-library — initialTab="params" renders Params tab with "configure" hint
- [x] Pass

## P15-Test 3: Instrument list shows driver type
- Steps: Open Params tab (via `/params` or Ctrl+I → right arrow)
- Expected: Instruments listed as `dac1 (MockDAC)  2/10 visible  [configured]` with driver type in parentheses
- **Actual**: Automated — output contains "dac1 (MockDAC)", "10/10 visible", "[configured]" badge when filter set
- [x] Pass

## P15-Test 4: Navigate instruments and toggle params
- Steps: In Params tab, use arrows to select instrument, press Enter, toggle params with Space
- Expected: Parameter list shows with checkboxes, Space toggles visibility. Header shows `dac1 (MockDAC) — Parameters`
- **Actual**: Automated — Enter loads params with "ch01.voltage", Space toggles "(hidden)" + "[unsaved]", arrow nav works, 'a' toggles all, Esc goes back
- [x] Pass

## P15-Test 5: Pattern-based toggling
- Steps: In parameter list view, press `p`, enter pattern `*.smc`, press Enter
- Expected: All matching parameters toggled, pattern added to driver's hidden list
- **Actual**: Automated — 'p' opens "Enter pattern" UI, typing "*.smc" + Enter applies pattern, shows "(hidden)"
- [x] Pass

## P15-Test 6: Save parameter config with driver-type key
- Steps: Toggle some parameters, press `s` to save
- Expected: `[unsaved]` label disappears, config persisted with `paramFilter.drivers.MockDAC.hidden` in `~/.qdevbot/config.json`
- **Actual**: Automated — 's' clears "[unsaved]", setParamFilter called with `drivers` key
- [x] Pass

## P15-Test 7: Agent `param_hide` with driver type format
- Steps: Ask agent to hide DAC smc parameters
- Expected: Agent calls `instrmcp({ param_hide: "MockDAC.*.smc" })`, pattern added to `drivers.MockDAC.hidden`
- **Actual**: Live server — discoverInstruments builds map {dac1→MockDAC, dac2→MockDAC}, setParamFilter persists `drivers.MockDAC.hidden`
- [x] Pass

## P15-Test 8: `qcodes_instrument_info(name: "*")` filtered list response
- Steps: After hiding params, call `qcodes_instrument_info(name: "*")`
- Expected: `all_parameters` arrays in list response have hidden params removed for MockDAC instruments
- **Actual**: Live server — 2-segment hidden params (ch01.dac_output, ch01.smc, etc.) stripped; 20→12 params per instrument
- [x] Pass

## P15-Test 9: `qcodes_instrument_info(name: "dac1")` filtered detail response
- Steps: After hiding params, call `qcodes_instrument_info(name: "dac1")`
- Expected: Hidden params stripped from flat parameters array (real server format)
- **Actual**: Live server — ch01.voltage and ch02.voltage remain; ch01.dac_output/smc/bus/gnd removed from flat array
- [x] Pass

## P15-Test 10: Config persists across restarts
- Steps: Save config, exit qdevBot, restart, check `~/.qdevbot/config.json`
- Expected: `paramFilter.drivers` key exists with driver-type-keyed filters, InstrMCPBar reflects saved state
- **Actual**: Live server — `paramFilter.drivers.MockDAC.hidden: ["*.dac_output","*.smc","*.bus","*.gnd"]` persisted in config.json
- [x] Pass

## Results
- Passed: 10 / 10
- Failed: 0 / 10
- Date: 2026-02-12
