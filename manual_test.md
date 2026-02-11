# Manual Test Plan: instrMCP HTTP Connection (Phase 12)

## Context

qdevBot needs to connect to an instrMCP server running at `http://localhost:8123/mcp`. The server uses **Streamable HTTP with SSE** (MCP 2024-11-05 spec), NOT STDIO. The current `MCPTransport` only supports STDIO. We need an HTTP transport, proper config, and end-to-end verification.

### Server Protocol Details (discovered from live server)
- **Endpoint**: `POST http://localhost:8123/mcp`
- **Required headers**: `Content-Type: application/json`, `Accept: application/json, text/event-stream`
- **Session management**: Server returns `Mcp-Session-Id` header on `initialize`; all subsequent requests must include it
- **Response format**: SSE (`event: message\ndata: {json}\n\n`)
- **Server info**: "Jupyter QCoDeS MCP Server (Unsafe Mode)" v2.14.3

### Available Tools on Live Server (23 total)
Categories: `mcp_*` (2), `qcodes_*` (3), `notebook_*` (11), `measureit_*` (3), `database_*` (4)

Key tools for testing:
- `qcodes_instrument_info` with `name: "*"` — lists all instruments
- `notebook_server_status` — server health check
- `mcp_list_resources` — list MCP resources

### Current Code State
- `src/mcp/transport.ts` — STDIO-only transport (`spawn()` + readline JSON-RPC)
- `src/mcp/manager.ts` — `InstrMCPManager` wraps transport, only accepts `MCPTransportOptions` (command/args)
- `src/config.ts` — `MCPServerConfig` has only `command`, `args`, `env` fields (no `url`)
- `src/agent.ts` — creates `InstrMCPManager` with `{ command, args, env }` from config

## Test 1: HTTP MCP Transport — initialize handshake
- **Precondition**: instrMCP server running at localhost:8123
- **Steps**:
  1. Create an `HttpMCPTransport` class (new file `src/mcp/http-transport.ts`)
  2. Instantiate with `{ url: "http://localhost:8123/mcp" }`
  3. Call `transport.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "qdevbot", version: "0.1.0" } })`
  4. Parse SSE response to extract JSON-RPC result
  5. Extract `Mcp-Session-Id` from response headers
- **Expected**: Result contains `protocolVersion: "2024-11-05"`, `serverInfo.name` contains "Jupyter QCoDeS MCP Server", session ID is a non-empty string stored internally
- **Pass/Fail**: [ ]

## Test 2: HTTP MCP Transport — tools/list with session
- **Precondition**: Test 1 passes (initialize succeeded, session ID obtained)
- **Steps**:
  1. Call `transport.request("tools/list")` — session ID should be sent automatically
  2. Parse SSE response
- **Expected**: Returns `{ tools: [...] }` array with `name` and `inputSchema` fields. Count should be >= 20. Tool names include `qcodes_instrument_info`, `notebook_server_status`, `measureit_get_status`
- **Pass/Fail**: [ ]

## Test 3: HTTP MCP Transport — tools/call
- **Precondition**: Test 2 passes
- **Steps**:
  1. Call `transport.request("tools/call", { name: "notebook_server_status", arguments: {} })`
  2. Parse result
- **Expected**: Returns a result with `content` array containing a text entry with server status info
- **Pass/Fail**: [ ]

## Test 4: HTTP MCP Transport — SSE response parsing (unit test)
- **Precondition**: None (unit test, no live server required)
- **Steps**:
  1. Parse SSE format: `event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{...}}\n\n`
  2. Handle multi-line data fields (multiple `data:` lines concatenated)
  3. Handle non-message events (should be ignored)
  4. Handle SSE with extra whitespace or blank lines
- **Expected**: Correctly extracts JSON-RPC response from SSE envelope in all cases
- **Pass/Fail**: [ ]

## Test 5: HTTP MCP Transport — `isRunning` property
- **Precondition**: None
- **Steps**:
  1. Create new `HttpMCPTransport` — check `isRunning` is false
  2. After successful `initialize` — check `isRunning` is true
  3. After `stop()` — check `isRunning` is false
- **Expected**: `isRunning` reflects connection state accurately
- **Pass/Fail**: [ ]

## Test 6: Config supports HTTP MCP transport
- **Precondition**: None (unit test)
- **Steps**:
  1. Update `MCPServerConfig` in `config.ts` to support `url` field (for HTTP mode) alongside existing `command`/`args` (for STDIO mode)
  2. The type should be a union: STDIO config (`command` + `args`) or HTTP config (`url`)
  3. Load a config with:
     ```json
     "mcp": {
       "instrMCP": {
         "url": "http://localhost:8123/mcp"
       }
     }
     ```
  4. Load a config with existing STDIO format — verify it still works
- **Expected**: Config loads with URL-based MCP config without breaking existing STDIO config path. TypeScript compiles cleanly.
- **Pass/Fail**: [ ]

## Test 7: InstrMCPManager connects via HTTP transport
- **Precondition**: instrMCP server running at localhost:8123
- **Steps**:
  1. Update `InstrMCPManager` to accept either STDIO or HTTP transport options
  2. Detect from config: if `url` field present → HTTP mode; if `command` field present → STDIO mode
  3. Create manager with `{ url: "http://localhost:8123/mcp" }`
  4. Call `manager.connect()`
  5. Verify `manager.isConnected()` is true
  6. Verify `manager.getToolNames()` returns 23 tool names
  7. Verify `manager.getTools()` includes `qcodes_instrument_info`
- **Expected**: Manager connects, discovers tools, reports connected state
- **Pass/Fail**: [ ]

## Test 8: InstrMCPManager — callTool via HTTP
- **Precondition**: Test 7 passes (manager connected)
- **Steps**:
  1. Call `manager.callTool("qcodes_instrument_info", { name: "*" })`
  2. Parse result
- **Expected**: Returns result with `content` array, first entry has `text` containing JSON with `status: "success"` and `instruments` key
- **Pass/Fail**: [ ]

## Test 9: InstrMCPManager — disconnect and reconnect
- **Precondition**: Test 7 passes
- **Steps**:
  1. Call `manager.disconnect()`
  2. Verify `manager.isConnected()` is false
  3. Verify `manager.getToolNames()` returns empty array
  4. Call `manager.connect()` again
  5. Verify `manager.isConnected()` is true and tools are rediscovered
- **Expected**: Clean disconnect and reconnect cycle works
- **Pass/Fail**: [ ]

## Test 10: agent.ts wires HTTP instrMCP correctly
- **Precondition**: Tests 7 and 6 pass
- **Steps**:
  1. Update `agent.ts` to detect HTTP vs STDIO config (`url` field present → HTTP mode)
  2. Create `InstrMCPManager` with HTTP transport when `url` is set
  3. Add `instrMCP` entry to `~/.qdevbot/config.json`:
     ```json
     "mcp": {
       "instrMCP": {
         "url": "http://localhost:8123/mcp"
       }
     }
     ```
  4. Verify `mcpManager.isConnected()` after session creation
  5. Verify tool names appear in system prompt (`mcpToolNames`)
- **Expected**: Agent session correctly initializes HTTP MCP connection; system prompt includes instrMCP tool names
- **Pass/Fail**: [ ]

## Test 11: End-to-end — qdevbot answers "what instrMCP tools can you see?"
- **Precondition**: instrMCP server running, config.json has instrMCP URL, project built
- **Steps**:
  ```bash
  npx qdevbot -m "what instrmcp tool you can see?"
  ```
- **Expected**: Response lists instrMCP tool names (qcodes_*, notebook_*, measureit_*, database_*). Response mentions categories like "instrument control", "notebook", "measurement", "database". Status is "completed" with non-empty response.
- **Pass/Fail**: [ ]

## Test 12: End-to-end — qdevbot answers "what device is on my setup"
- **Precondition**: instrMCP server running, config.json has instrMCP URL, project built
- **Steps**:
  ```bash
  npx qdevbot -m "what device is on my setup"
  ```
- **Expected**: Agent calls `qcodes_instrument_info` (or equivalent) via instrMCP. Response describes the instruments currently loaded (or states "no instruments loaded" if none are configured). Status is "completed" with non-empty response. Agent should NOT return "instrMCP not connected" error.
- **Pass/Fail**: [ ]

## Test 13: TypeScript compilation and existing tests pass
- **Precondition**: All implementation done
- **Steps**:
  ```bash
  npx tsc
  npx vitest run
  ```
- **Expected**: `npx tsc` exits with 0 errors. All vitest tests pass (existing 149 + new tests for HTTP transport), 0 failures.
- **Pass/Fail**: [ ]
