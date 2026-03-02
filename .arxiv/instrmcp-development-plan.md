# instrMCP Development Plan

## Overview

Two-track MCP architecture for qdevBot:

1. **`pi-mcp-adapter`** — for generic MCP servers (filesystem, GitHub, etc.)
2. **Custom `InstrMCPAdapter`** — for instrMCP, mimics pi-mcp-adapter's proxy pattern first, then adds instrument-specific features (dynamic parameter screening, database early discovery, etc.)

instrMCP works hardcoded first. Generic MCP via pi-mcp-adapter comes second.

---

## Current State

| Component | Status | Notes |
|-----------|--------|-------|
| `src/mcp/transport.ts` | STDIO only | Spawn + readline JSON-RPC |
| `src/mcp/manager.ts` | Eager connect | Discovers all tools at startup, no caching |
| `src/tools/instrmcp.ts` | Single bridge tool | `instrmcp_call(tool_name, args)` — direct proxy |
| `src/config.ts` | `MCPServerConfig` | Only `{ command, args, env }` — no URL |
| `src/prompts/sections/mcp.ts` | Static tool list | Lists all discovered tools in system prompt |
| System prompt token cost | ~500+ tokens | Lists all 23 instrMCP tools by name |

## Target State

| Component | Target | Benefit |
|-----------|--------|---------|
| Transport | HTTP (Streamable HTTP + SSE) + STDIO | Connect to remote instrMCP server |
| Adapter | Proxy pattern with operations | ~200 tokens vs ~500+ |
| Metadata | Cached to disk | Offline search, instant startup |
| Connection | Lazy (connect on first call) | No startup penalty when MCP unused |
| Generic MCP | pi-mcp-adapter for non-instrMCP | Plug-and-play any MCP server |

---

## Phase 12A: HTTP Transport Layer

**Goal**: New `HttpMCPTransport` that speaks Streamable HTTP + SSE to instrMCP server.

### 12A.1 — `src/mcp/http-transport.ts`

New class `HttpMCPTransport` implementing same interface as `MCPTransport`:

```typescript
interface MCPTransportInterface {
  start(): Promise<void>;
  request(method: string, params?: Record<string, unknown>): Promise<unknown>;
  stop(): Promise<void>;
  get isRunning(): boolean;
}
```

Implementation details:
- **Constructor**: Takes `{ url: string; headers?: Record<string, string> }`
- **`start()`**: No-op (HTTP is stateless, connection established on first request)
- **`request()`**:
  - POST to `url` with JSON-RPC body
  - Headers: `Content-Type: application/json`, `Accept: application/json, text/event-stream`
  - If server returns `Mcp-Session-Id`, store it and include in all subsequent requests
  - Parse response: if SSE format (`event: message\ndata: {...}\n\n`), extract JSON-RPC from data lines
  - If plain JSON response, parse directly
- **`stop()`**: Send `DELETE` request with session ID (per MCP spec), clear session state
- **`isRunning`**: Returns true after first successful request

SSE parsing helper (extract from `text/event-stream` response):
```typescript
function parseSSEResponse(text: string): JSONRPCResponse {
  // Split by double-newline, find "event: message" blocks,
  // extract "data: " lines, parse JSON-RPC from concatenated data
}
```

### 12A.2 — Extract Transport Interface

Refactor `MCPTransport` (STDIO) to implement a shared interface:

```typescript
// src/mcp/types.ts
export interface IMCPTransport {
  start(): Promise<void>;
  request(method: string, params?: Record<string, unknown>): Promise<unknown>;
  stop(): Promise<void>;
  readonly isRunning: boolean;
}
```

Both `MCPTransport` (STDIO) and `HttpMCPTransport` implement `IMCPTransport`.

### 12A.3 — Config Update

Extend `MCPServerConfig` to support both modes:

```typescript
export interface MCPServerConfig {
  // HTTP mode (Streamable HTTP)
  url?: string;
  headers?: Record<string, string>;
  // STDIO mode
  command?: string;
  args?: string[];
  env?: Record<string, string>;
}
```

Transport auto-detection in manager:
- `url` present → `HttpMCPTransport`
- `command` present → `MCPTransport` (STDIO)
- Both → prefer `url` (HTTP)

### 12A.4 — Tests

- Unit tests for SSE response parsing (various formats, multi-event, error events)
- Unit tests for session ID management (store on init, include in subsequent)
- Unit tests for transport auto-detection from config
- Mock HTTP server tests (happy path, timeout, connection refused)

### Files Changed
- **New**: `src/mcp/types.ts` (IMCPTransport interface)
- **New**: `src/mcp/http-transport.ts` (HttpMCPTransport class)
- **Edit**: `src/mcp/transport.ts` (implement IMCPTransport)
- **Edit**: `src/config.ts` (MCPServerConfig.url, .headers)
- **New**: `tests/test-http-transport.ts`

---

## Phase 12B: instrMCP Adapter (Proxy Pattern)

**Goal**: Replace the current `instrmcp_call` bridge with a token-efficient proxy adapter, inspired by pi-mcp-adapter.

### 12B.1 — `src/mcp/instrmcp-adapter.ts`

New class `InstrMCPAdapter` that wraps the transport + manager:

```typescript
export class InstrMCPAdapter {
  private manager: InstrMCPManager;
  private cache: ToolMetadataCache;
  private connectionMode: "lazy" | "eager" | "keep-alive";

  constructor(config: MCPServerConfig, options?: { mode?: string });

  // Lifecycle
  async connect(): Promise<void>;      // Explicit connect
  async ensureConnected(): Promise<void>; // Lazy: connect if not already
  async disconnect(): Promise<void>;

  // Proxy operations (match pi-mcp-adapter)
  async status(): Promise<AdapterStatus>;
  async search(query: string): Promise<ToolSearchResult[]>;
  async describe(toolName: string): Promise<ToolDescription>;
  async call(toolName: string, args: Record<string, unknown>): Promise<unknown>;

  // Metadata
  getToolNames(): string[];
  getToolCount(): number;
  isConnected(): boolean;
}
```

### 12B.2 — Metadata Cache (`src/mcp/tool-cache.ts`)

Cache tool metadata to disk so search/list works without active connection:

```typescript
export class ToolMetadataCache {
  constructor(cachePath: string); // e.g., ~/.qdevbot/mcp-cache/instrMCP.json

  save(tools: MCPToolInfo[]): void;
  load(): MCPToolInfo[] | null;
  search(query: string): MCPToolInfo[];  // Fuzzy match on name + description
  isStale(maxAgeMs?: number): boolean;
}
```

Cache structure:
```json
{
  "version": 1,
  "timestamp": "2026-02-11T...",
  "serverUrl": "http://localhost:8123/mcp",
  "tools": [
    { "name": "qcodes_get_parameter", "description": "...", "inputSchema": {...} },
    ...
  ]
}
```

### 12B.3 — Proxy Tool Replacement

Replace current `instrmcp_call` with `instrmcp` proxy tool:

```typescript
// Single tool, ~200 tokens in system prompt
{
  name: "instrmcp",
  description: "Proxy to instrMCP server. Operations: status, search, describe, call.",
  parameters: {
    // Status: check connection
    status: Type.Optional(Type.Boolean()),
    // Search: find tools by keyword
    search: Type.Optional(Type.String()),
    // Describe: get full schema for a tool
    describe: Type.Optional(Type.String()),
    // Call: execute a tool
    tool: Type.Optional(Type.String()),
    args: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  }
}
```

Operations:
| Call | Action |
|------|--------|
| `instrmcp({ status: true })` | Connection status, tool count, categories |
| `instrmcp({ search: "sweep voltage" })` | Fuzzy search tools by keyword |
| `instrmcp({ describe: "measureit_sweep1d" })` | Full tool schema + description |
| `instrmcp({ tool: "qcodes_get_parameter", args: {...} })` | Execute tool call |

### 12B.4 — Lazy Connection

Default mode is lazy:
- Adapter starts disconnected
- `status()` and `search()` work from cache (no connection needed)
- `describe()` works from cache if available, connects if not
- `call()` triggers `ensureConnected()` → connect → execute

### 12B.5 — System Prompt Update

Replace the full tool list in the system prompt with compact instructions:

```markdown
## instrMCP

Use `instrmcp` to interact with lab instruments via the instrMCP server.

### Operations
- `instrmcp({ status: true })` — Check connection and list tool categories
- `instrmcp({ search: "keyword" })` — Find tools by name or description
- `instrmcp({ describe: "tool_name" })` — Get tool parameters and schema
- `instrmcp({ tool: "tool_name", args: {...} })` — Execute a tool

### Tool Categories
- `qcodes_*` — Instrument control
- `notebook_*` — Jupyter control
- `measureit_*` — Sweep measurements
- `database_*` — Data management

Always search for tools before calling. Always describe before first use.
```

~200 tokens vs current ~500+.

### 12B.6 — Tests

- Unit tests for InstrMCPAdapter (connect, disconnect, lazy connection)
- Unit tests for ToolMetadataCache (save, load, search, staleness)
- Unit tests for proxy tool operations (status, search, describe, call)
- Integration test: adapter + mock transport

### Files Changed
- **New**: `src/mcp/instrmcp-adapter.ts`
- **New**: `src/mcp/tool-cache.ts`
- **Edit**: `src/tools/instrmcp.ts` (replace instrmcp_call with instrmcp proxy)
- **Edit**: `src/prompts/sections/mcp.ts` (compact proxy instructions)
- **Edit**: `src/agent.ts` (use InstrMCPAdapter instead of InstrMCPManager)
- **Edit**: `src/tools/index.ts` (update tool creation)
- **New**: `tests/test-instrmcp-adapter.ts`
- **New**: `tests/test-tool-cache.ts`

---

## Phase 12C: Wire into Agent

**Goal**: Connect adapter to agent session, update config, verify end-to-end.

### 12C.1 — Agent Initialization

Update `createQdevBotSession()` in `src/agent.ts`:

```typescript
// Replace InstrMCPManager with InstrMCPAdapter
let instrMCPAdapter: InstrMCPAdapter | null = null;
const mcpConfig = config.mcp?.instrMCP;
if (mcpConfig) {
  instrMCPAdapter = new InstrMCPAdapter(mcpConfig, { mode: "lazy" });
  // No connect() call — lazy mode connects on first tool use
}

// Pass adapter to tool creation
const customTools = createCustomTools(instrMCPAdapter, memoryManager);
```

### 12C.2 — QdevBotSession Interface Update

```typescript
export interface QdevBotSession {
  session: AgentSession;
  sessionManager: SessionManager;
  config: QdevBotConfig;
  instrMCPAdapter: InstrMCPAdapter | null;  // was: mcpManager
  dispose: () => Promise<void>;
}
```

### 12C.3 — Config for HTTP instrMCP

User's `~/.qdevbot/config.json`:
```json
{
  "mcp": {
    "instrMCP": {
      "url": "http://localhost:8123/mcp"
    }
  }
}
```

### 12C.4 — End-to-End Verification

Manual test cases (update `manual_test.md`):
1. `npx qdevbot -m "check instrmcp status"` → shows connection status + tool categories
2. `npx qdevbot -m "search for voltage tools"` → finds qcodes_get_parameter, etc.
3. `npx qdevbot -m "describe measureit_sweep1d"` → shows full schema
4. `npx qdevbot -m "what device is on my setup"` → calls qcodes_instrument_info via proxy
5. Startup with instrMCP server down → no crash, status shows disconnected
6. Tool call with server down → meaningful error message

### Files Changed
- **Edit**: `src/agent.ts`
- **Edit**: config.json schema + documentation
- **Edit**: `manual_test.md`

---

## Phase 12D: pi-mcp-adapter for Generic MCP

**Goal**: Install `pi-mcp-adapter` for non-instrMCP servers.

### 12D.1 — Install Dependency

```bash
npm install pi-mcp-adapter
```

### 12D.2 — Config Schema

```typescript
export interface QdevBotConfig {
  // ...existing...
  mcp: {
    instrMCP?: MCPServerConfig;           // Custom adapter (phases 12A-C)
    generic?: Record<string, GenericMCPServerConfig>;  // pi-mcp-adapter
  };
}

export interface GenericMCPServerConfig {
  // STDIO
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  // HTTP
  url?: string;
  headers?: Record<string, string>;
  // pi-mcp-adapter options
  directTools?: boolean | string[];  // Promote specific tools to first-class
  mode?: "lazy" | "eager" | "keep-alive";
}
```

### 12D.3 — Agent Integration

Register pi-mcp-adapter's proxy tool alongside instrMCP adapter:
- instrMCP gets `instrmcp` tool
- Generic MCP gets `mcp` tool (pi-mcp-adapter's proxy)
- If `directTools` is set, promoted tools registered individually

### Files Changed
- **Edit**: `package.json` (add pi-mcp-adapter)
- **Edit**: `src/config.ts` (GenericMCPServerConfig)
- **New**: `src/mcp/generic-adapter.ts` (pi-mcp-adapter wrapper)
- **Edit**: `src/agent.ts` (initialize both adapters)
- **Edit**: `src/tools/index.ts` (register both proxy tools)

---

## Phase 12E: instrMCP-Specific Features (Future)

**Goal**: Features that only make sense for instrMCP, not generic MCP.

### 12E.1 — Dynamic Parameter Screening

On connect (or periodically), query instrument parameters and expose a compact summary to the agent without full tool calls:

```typescript
// After connect, auto-call qcodes_snapshot
async screenParameters(): Promise<InstrumentSummary> {
  const snapshot = await this.call("qcodes_snapshot", {});
  return {
    instruments: extractInstrumentList(snapshot),
    parameters: extractSettableParameters(snapshot),
    currentValues: extractCurrentValues(snapshot),
  };
}
```

Inject into system prompt as `<instrument-context>` block — agent knows what's connected without asking.

### 12E.2 — Database Early Discovery

On connect, auto-query database state:

```typescript
async discoverDatabase(): Promise<DatabaseSummary> {
  const runs = await this.call("database_get_runs", { limit: 10 });
  return {
    initialized: true,
    recentRuns: runs,
    totalRuns: runs.length,
  };
}
```

Inject as `<database-context>` — agent knows experiment history.

### 12E.3 — Real-Time Instrument Status (Keep-Alive)

For long sessions, periodically check instrument health:
- Poll `qcodes_snapshot` every N seconds
- Detect disconnected instruments
- Alert agent if values drift unexpectedly

### 12E.4 — Tool Result Enrichment

Post-process instrMCP tool results before returning to agent:
- Parse measurement data into structured summaries
- Auto-generate inline plots (base64 images in tool result)
- Highlight anomalies in sweep data

---

## Implementation Order

```
Phase 12A  →  Phase 12B  →  Phase 12C  →  Phase 12D  →  Phase 12E
(HTTP)        (Adapter)     (Wire up)     (Generic)     (Advanced)
   ↓              ↓             ↓             ↓             ↓
 types.ts    adapter.ts     agent.ts     pi-mcp-dep    screening
 http.ts     cache.ts       config       generic.ts    database
 transport   proxy tool     e2e test     mcp tool      real-time
```

Phases 12A–12C are the MVP. Phase 12D adds generic MCP. Phase 12E is future work.

---

## Risk & Dependencies

| Risk | Mitigation |
|------|-----------|
| instrMCP server SSE format varies | Test with actual server early; parser handles both plain JSON and SSE |
| pi-mcp-adapter API breaks | Pin version; adapter is a thin wrapper |
| Token budget with many MCP servers | Proxy pattern caps at ~200 tokens each |
| Lazy connect latency on first call | Cache metadata; show "connecting..." status |
| Session ID lost on network hiccup | Re-initialize on 4xx; clear stale session |

---

## Success Criteria

- [ ] `instrmcp({ status: true })` returns connection info + tool categories
- [ ] `instrmcp({ search: "sweep" })` finds measureit tools from cache (no connection needed)
- [ ] `instrmcp({ tool: "qcodes_snapshot", args: {} })` connects lazily and returns data
- [ ] System prompt token cost < 250 tokens for instrMCP section
- [ ] All existing 149 tests pass + new tests for adapter, cache, HTTP transport
- [ ] `npx tsc` — 0 errors
- [ ] Graceful degradation when instrMCP server is down
