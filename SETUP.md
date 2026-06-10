# Setup Guide

## Prerequisites

- **Node.js** 20.x or >= 22 ([download](https://nodejs.org/))
- **npm** (comes with Node.js)
- (Optional) **Python** >= 3.10 with conda — for instrument control and qdevbench
- (Optional) **instrMCP** server — for quantum device instrument access

## Installation

```bash
git clone https://github.com/caidish/qdevBot.git
cd qdevBot
npm install
npm run build
```

## First-Time Setup

Run the onboard command to create the user state directory (`~/.qdevbot/`;
on Windows this is `%USERPROFILE%\.qdevbot\` unless `QDEVBOT_HOME` is set):

```bash
npx qdevbot onboard
```

This creates:

```
~/.qdevbot/
├── config/          # Configuration files (edit these)
│   ├── model.json
│   ├── instrmcp.json
│   ├── mcp.json
│   └── setting.json
├── workspace/       # Physics domain knowledge (customizable)
├── sessions/        # Persistent session history
└── logs/            # Agent logs
```

## Configuration

All config lives in `~/.qdevbot/config/` as 4 focused files (Windows:
`%USERPROFILE%\.qdevbot\config\`). Edit the ones relevant to your setup.

### model.json — Model Provider

Configure which LLM to use. You need at least one provider with an API key.

**Anthropic (direct):**

```json
{
  "defaultModel": "anthropic/claude-sonnet-4-5-20250929",
  "thinkingLevel": "high",
  "providers": {
    "anthropic": {
      "baseUrl": "https://api.anthropic.com",
      "apiKey": "sk-ant-your-key-here",
      "api": "anthropic-messages",
      "models": [
        {
          "id": "claude-sonnet-4-5-20250929",
          "name": "Claude Sonnet 4.5",
          "reasoning": true,
          "input": ["text", "image"],
          "cost": { "input": 3, "output": 15, "cacheRead": 0.3, "cacheWrite": 3.75 },
          "contextWindow": 200000,
          "maxTokens": 16384
        }
      ]
    }
  }
}
```

**OpenAI-compatible provider:**

```json
{
  "defaultModel": "my-provider/gpt-4o",
  "thinkingLevel": "off",
  "providers": {
    "my-provider": {
      "baseUrl": "https://api.openai.com/v1",
      "apiKey": "sk-your-key-here",
      "api": "openai-chat",
      "models": [
        {
          "id": "gpt-4o",
          "name": "GPT-4o",
          "reasoning": false,
          "input": ["text", "image"],
          "cost": { "input": 2.5, "output": 10, "cacheRead": 1.25, "cacheWrite": 2.5 },
          "contextWindow": 128000,
          "maxTokens": 16384
        }
      ]
    }
  }
}
```

### instrmcp.json — Instrument Control (Optional)

Configure how qdevBot connects to an [instrMCP](https://github.com/caidish/instrMCP) server for quantum device control.

**HTTP mode** (connect to a running instrMCP server):

```json
{
  "url": "http://localhost:8123/mcp"
}
```

**STDIO mode** (qdevBot launches instrMCP as a subprocess):

```json
{
  "command": "python",
  "args": ["/path/to/instrMCP/claude_launcher.py"],
  "env": {
    "PYTHONPATH": "/path/to/instrMCP"
  }
}
```

Leave as `{}` if you don't need instrument control.

### mcp.json — Generic MCP Servers (Optional)

Add other MCP tool servers beyond instrMCP:

```json
{
  "my-server": {
    "command": "npx",
    "args": ["my-mcp-server"]
  }
}
```

Leave as `{}` if not needed.

### setting.json — Advanced Settings (Optional)

Tune memory, background execution, compaction, and subagent behavior. All fields are optional with sensible defaults:

```json
{
  "memory": {
    "autoRecall": { "enabled": true, "limit": 3 }
  },
  "background": {
    "enabled": true,
    "instrMcpTimeoutMs": 60000,
    "bashTimeoutMs": 120000
  }
}
```

Leave as `{}` to use defaults.

## Verify Setup

```bash
# Start an interactive session
npx qdevbot

# Or send a single test message
npx qdevbot -m "Hello, what can you do?"
```

If the model provider is configured correctly, you should see a response describing the bot's capabilities.

## Workspace Customization

The workspace at `~/.qdevbot/workspace/` contains physics domain knowledge that the agent uses. Key files to customize:

| File | Purpose |
|------|---------|
| `SOUL.md` | Agent persona and experimental context — **edit this** for your setup |
| `INSTRUMENTS.md` | Instrument reference (loaded on demand) |
| `SAFETY.md` | Safety boundaries and voltage limits |
| `memory/` | Persistent memory (populated during sessions) |

To reset the workspace to defaults: `npx qdevbot uninstall` then `npx qdevbot onboard`.

## Python / qdevbench Integration (Optional)

```bash
conda activate instrMCPdev  # or your preferred Python environment
python -m pip install -e "./qdevbot[bench]"
```

PowerShell:

```powershell
conda activate instrMCPdev  # after `conda init powershell`
python -m pip install -e ".\qdevbot[bench]"
```

See the [README](README.md) for programmatic Python usage.
