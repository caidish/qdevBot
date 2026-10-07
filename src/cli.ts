#!/usr/bin/env node
/**
 * qdevBot CLI entry point.
 * Supports interactive, JSON, RPC, and Desktop adapter modes.
 */

import { resolve, dirname, join } from "path";
import { fileURLToPath } from "url";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { createQdevBotSession } from "./agent.js";
import { initializeUserDir, isInitialized, getQdevBotDir, removeUserDir, getWorkspaceDir, type Profile } from "./config.js";
import { startRPCServer } from "./rpc.js";
import { subscribeToSession } from "./events.js";
import { TraceEmitter } from "./telemetry/trace.js";
import { isToolError } from "./hooks/reflection.js";
import { qdevbotHome } from "./qdevbot-home.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

type CLIMode = "interactive" | "json" | "rpc" | "desktop" | "desktop-supervisor";
type CLICommand = "run" | "onboard" | "setup" | "uninstall" | "help" | "index";
type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

const CLI_MODES = new Set<CLIMode>(["interactive", "json", "rpc", "desktop", "desktop-supervisor"]);
const CLI_COMMANDS = new Set<CLICommand>(["run", "onboard", "setup", "uninstall", "help", "index"]);
const THINKING_LEVELS = new Set<ThinkingLevel>(["off", "minimal", "low", "medium", "high", "xhigh"]);

class CLIUsageError extends Error {}

function desktopSupervisorBuildId(): string | undefined {
  const override = process.env.QDEVBOT_DESKTOP_BUILD_ID;
  if (override !== undefined) {
    if (!/^[a-f0-9]{64}$/.test(override)) throw new Error("QDEVBOT_DESKTOP_BUILD_ID is invalid.");
    return override;
  }
  const manifestPath = resolve(__dirname, "..", "INSTALL-MANIFEST.json");
  if (!existsSync(manifestPath)) return undefined;
  const info = lstatSync(manifestPath);
  if (!info.isFile() || info.isSymbolicLink() || realpathSync(manifestPath) !== manifestPath || info.size > 8 * 1024 * 1024) {
    throw new Error("Packaged Desktop install manifest is not a canonical regular file.");
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { payloadSha256?: unknown };
  if (typeof manifest.payloadSha256 !== "string" || !/^[a-f0-9]{64}$/.test(manifest.payloadSha256)) {
    throw new Error("Packaged Desktop install manifest has no valid payload identity.");
  }
  return manifest.payloadSha256;
}

function usageError(message: string): never {
  throw new CLIUsageError(`${message}\nRun 'qdevbot help' for usage.`);
}

interface CLIArgs {
  mode: CLIMode;
  message?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  cwd: string;
  cwdExplicit: boolean;
  command: CLICommand;
  setupRunDir?: string;
  sessionId?: string;
  plain?: boolean;
  standalone: boolean;
  profile?: Profile;
  indexAction?: "rebuild" | "status";
}

function parseArgs(argv: string[]): CLIArgs {
  const args: CLIArgs = {
    mode: "interactive",
    cwd: process.cwd(),
    cwdExplicit: false,
    command: "run",
    standalone: false,
  };

  const positionals: string[] = [];
  const optionValue = (option: string, index: number): string => {
    const value = argv[index + 1];
    if (value === undefined) usageError(`missing value for ${option}`);
    return value;
  };

  let i = 2; // skip node and script
  while (i < argv.length) {
    const arg = argv[i];
    switch (arg) {
      case "--mode": {
        const value = optionValue(arg, i);
        if (!CLI_MODES.has(value as CLIMode)) {
          usageError(`unknown mode: ${value} (expected: ${[...CLI_MODES].join(", ")})`);
        }
        args.mode = value as CLIMode;
        i++;
        break;
      }
      case "-m":
      case "--message":
        args.message = optionValue(arg, i);
        args.mode = "json"; // single message implies JSON mode
        i++;
        break;
      case "--model":
        args.model = optionValue(arg, i);
        i++;
        break;
      case "--thinking": {
        const value = optionValue(arg, i);
        if (!THINKING_LEVELS.has(value as ThinkingLevel)) {
          usageError(`unknown thinking level: ${value} (expected: ${[...THINKING_LEVELS].join(", ")})`);
        }
        args.thinkingLevel = value as ThinkingLevel;
        i++;
        break;
      }
      case "--cwd":
        args.cwd = resolve(optionValue(arg, i));
        args.cwdExplicit = true;
        i++;
        break;
      case "--session":
        args.sessionId = optionValue(arg, i);
        i++;
        break;
      case "--plain":
        args.plain = true;
        break;
      case "--standalone":
        args.standalone = true;
        break;
      case "--profile": {
        const v = optionValue(arg, i);
        if (v !== "measurement" && v !== "coding") {
          usageError(`unknown profile: ${v} (expected: measurement, coding)`);
        }
        args.profile = v;
        i++;
        break;
      }
      case "--status":
        args.indexAction = "status";
        break;
      case "--help":
      case "-h":
        args.command = "help";
        break;
      default:
        if (arg.startsWith("-")) usageError(`unknown option: ${arg}`);
        positionals.push(arg);
        break;
    }
    i++;
  }

  if (positionals.length > 0) {
    const command = positionals[0];
    if (!CLI_COMMANDS.has(command as CLICommand)) {
      usageError(`unknown command: ${command} (expected: ${[...CLI_COMMANDS].join(", ")})`);
    }
    args.command = command as CLICommand;
    const trailing = positionals.slice(1);
    if (args.command === "setup") {
      if (trailing.length === 0) usageError("missing run directory for setup");
      if (trailing.length > 1) usageError(`unexpected argument for setup: ${trailing[1]}`);
      args.setupRunDir = resolve(trailing[0]);
    } else if (trailing.length > 0) {
      usageError(`unexpected argument for ${args.command}: ${trailing[0]}`);
    }
  } else if (args.command === "setup") {
    usageError("missing run directory for setup");
  }

  if (args.indexAction !== undefined && args.command !== "index") {
    usageError("--status is only valid with the index command");
  }
  if (args.command === "index" && args.indexAction === undefined) args.indexAction = "rebuild";

  if (args.standalone) {
    if (args.mode === "desktop" || args.mode === "desktop-supervisor") {
      usageError("--standalone cannot be combined with Desktop modes");
    }
    if (args.command === "onboard" || args.command === "setup" || args.command === "uninstall") {
      usageError(`--standalone cannot be combined with the ${args.command} command`);
    }
  }

  return args;
}

function printHelp(): void {
  console.log(`
qdevBot - Quantum Device Measurement Bot

Usage:
  qdevbot                         Interactive mode (TUI)
  qdevbot -m "sweep Vtg"          Single-shot message (JSON output)
  qdevbot --mode rpc              RPC mode (stdin/stdout JSON-RPC)
  qdevbot --mode desktop          Desktop adapter (stdin/stdout JSONL)
  qdevbot --mode desktop-supervisor  Persistent Desktop adapter (private local endpoint)
  qdevbot onboard                 First-time setup
  qdevbot setup <run_dir>         Setup workspace in a benchmark run directory
  qdevbot uninstall               Remove ~/.qdevbot/ (config, sessions, workspace)
  qdevbot index                   Rebuild workspace search index from scratch
  qdevbot index --status          Show index stats (files, sections, last update)
  qdevbot help                    Show this help

Options:
  --mode <mode>       Mode: interactive, json, rpc, desktop, desktop-supervisor (default: interactive)
  -m, --message <msg> Send single message (implies JSON mode)
  --model <ref>       Model to use (format: provider/modelId)
  --thinking <level>  Thinking level: off, minimal, low, medium, high, xhigh
  --cwd <path>        Working directory
  --session <id>      Resume session by ID
  --plain             Use plain readline mode (no TUI)
  --standalone        Use only instrMCP, Station onboarding, and safety tools
  --profile <p>       Agent profile: measurement (default), coding
  -h, --help          Show this help

Examples:
  qdevbot -m "Characterize the pinch-off voltage of gate Vg1"
  qdevbot --model anthropic/claude-opus-4-5 --thinking high
  qdevbot --mode rpc  # For qdevbench integration
  qdevbot --mode desktop  # For the QDevBot Desktop extension host
  qdevbot --mode desktop-supervisor  # Persistent Desktop lifecycle owner
`);
}

/**
 * Run the onboarding process - creates ~/.qdevbot/ with default config and workspace.
 */
async function runOnboard(): Promise<void> {
  const templateDir = resolve(__dirname, "..", "workspace");
  const refreshing = isInitialized();

  if (refreshing) {
    console.log("Refreshing workspace (config preserved)...\n");
  } else {
    console.log("Setting up qdevBot...\n");
  }

  initializeUserDir(templateDir);

  if (refreshing) {
    console.log(`Updated ${getQdevBotDir()}/workspace/ from template`);
    console.log("config/ was preserved.\n");
  } else {
    console.log(`Created ${getQdevBotDir()}/`);
    console.log("  config/      - Split configuration files");
    console.log("    model.json     - Model provider settings");
    console.log("    instrmcp.json  - instrMCP connection & parameter filter");
    console.log("    mcp.json       - Generic MCP servers");
    console.log("    setting.json   - Memory, background, compaction");
    console.log("  workspace/   - Physics domain knowledge");
    console.log("  sessions/    - Persistent sessions");
    console.log("  logs/        - Agent logs\n");

    console.log("Next steps:");
    console.log("  1. Edit ~/.qdevbot/config/model.json to configure your model provider");
    console.log("  2. Edit ~/.qdevbot/config/instrmcp.json to configure instrMCP connection");
    console.log("  3. Run 'qdevbot' to start an interactive session");
  }
}

/**
 * Remove ~/.qdevbot/ entirely so the user can start fresh.
 */
async function runUninstall(): Promise<void> {
  if (!isInitialized()) {
    console.log("Nothing to remove — ~/.qdevbot/ does not exist.");
    return;
  }

  const dir = getQdevBotDir();
  console.log(`This will permanently delete ${dir}/ and all its contents:`);
  console.log("  config/, auth.json, models.json");
  console.log("  workspace/, sessions/, logs/\n");

  const { createInterface } = await import("readline");
  const rl = createInterface({ input: process.stdin, output: process.stdout });

  const answer = await new Promise<string>((resolve) => {
    rl.question("Are you sure? (y/N) ", resolve);
  });
  rl.close();

  if (answer.toLowerCase() !== "y") {
    console.log("Cancelled.");
    return;
  }

  removeUserDir();
  console.log(`Removed ${dir}/`);
  console.log("Run 'qdevbot onboard' to set up again.");
}

/**
 * Setup a benchmark run directory with qdevBot workspace files.
 */
async function runSetup(runDir: string): Promise<void> {
  const templateDir = resolve(__dirname, "..", "workspace");
  initializeUserDir(templateDir);
  console.log(`Setup complete in ${runDir}`);
}

/**
 * Build or inspect the workspace search index.
 */
async function runIndex(args: CLIArgs): Promise<void> {
  if (!isInitialized()) {
    console.error("Error: ~/.qdevbot/ not found. Please run 'qdevbot onboard' first.");
    process.exit(1);
  }
  const { WorkspaceIndexer } = await import("./retrieval/index.js");
  const workspaceDir = getWorkspaceDir();
  const indexer = new WorkspaceIndexer(workspaceDir);

  try {
    if (args.indexAction === "status") {
      const s = indexer.status();
      console.log(`Workspace index: ${workspaceDir}/index.sqlite`);
      console.log(`  Files indexed:    ${s.filesIndexed}`);
      console.log(`  Sections indexed: ${s.sectionsIndexed}`);
      console.log(
        `  Last reindex:     ${s.lastReindexAt ? new Date(s.lastReindexAt).toISOString() : "never"}`,
      );
    } else {
      const t0 = Date.now();
      const r = indexer.reindex();
      console.log(`Indexed ${r.filesIndexed} files, ${r.sectionsIndexed} sections in ${Date.now() - t0}ms.`);
    }
  } finally {
    indexer.close();
  }
}

/**
 * Run in interactive mode — delegates to TUI (Ink) or plain readline.
 */
async function runInteractive(args: CLIArgs): Promise<void> {
  const useTUI = !args.plain && process.stdin.isTTY && process.stdout.isTTY;

  const botSession = await createQdevBotSession({
    cwd: args.cwd,
    sessionId: args.sessionId,
    cwdOverride: args.cwdExplicit,
    model: args.model,
    thinkingLevel: args.thinkingLevel,
    profile: args.profile,
    surface: args.standalone ? "standalone" : "full",
  });

  if (useTUI) {
    const { renderTUI } = await import("./tui/render.js");
    await renderTUI(botSession);
  } else {
    await runInteractivePlain(botSession);
  }
}

/**
 * Plain readline fallback for non-TTY or --plain mode.
 */
async function runInteractivePlain(botSession: Awaited<ReturnType<typeof createQdevBotSession>>): Promise<void> {
  console.log("qdevBot - Quantum Device Measurement Bot\n");

  const unsubscribe = subscribeToSession(botSession.session, {
    onTextDelta: (text) => process.stdout.write(text),
  });

  const { createInterface } = await import("readline");
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: "\nqdevbot> ",
  });

  rl.prompt();
  rl.on("line", async (line: string) => {
    const input = line.trim();
    if (!input) {
      rl.prompt();
      return;
    }
    if (input === "/quit" || input === "/exit") {
      unsubscribe();
      await botSession.dispose();
      rl.close();
      process.exit(0);
    }

    try {
      await botSession.session.prompt(input);
    } catch (err: any) {
      console.error(`\nError: ${err.message}`);
    }
    rl.prompt();
  });

  rl.on("close", async () => {
    unsubscribe();
    await botSession.dispose();
    process.exit(0);
  });
}

/**
 * Run in JSON mode (single message, structured output).
 */
async function runJSON(args: CLIArgs): Promise<void> {
  if (!args.message) {
    console.error("Error: --message required for JSON mode");
    process.exit(1);
  }

  const tracePath =
    process.env.QDEVBOT_TRACE_FILE ??
    join(qdevbotHome(), "traces", `run_${Date.now()}.jsonl`);
  const trace = new TraceEmitter(tracePath);
  trace.emit({ type: "agent_start", model: args.model, profile: args.profile });

  const botSession = await createQdevBotSession({
    cwd: args.cwd,
    model: args.model,
    thinkingLevel: args.thinkingLevel,
    profile: args.profile,
    sessionId: args.sessionId,
    cwdOverride: args.cwdExplicit,
    trace,
    surface: args.standalone ? "standalone" : "full",
    // Not ephemeral — memory_save needs the user's workspace to persist data
  });

  const chunks: string[] = [];
  const toolCalls: Array<{
    id: string;
    name: string;
    args: string;
    result: string;
    isError: boolean;
    duration_ms: number;
  }> = [];
  const pending = new Map<string, { name: string; args: string; startedAt: number }>();

  const MAX_SNIPPET = 800;
  function stringify(value: unknown): string {
    try {
      return typeof value === "string" ? value : JSON.stringify(value);
    } catch {
      return String(value);
    }
  }

  function snippet(value: unknown): string {
    let s = stringify(value);
    if (s.length > MAX_SNIPPET) s = s.slice(0, MAX_SNIPPET) + `... [truncated ${s.length - MAX_SNIPPET}B]`;
    return s;
  }

  function messageRole(message: unknown): string {
    const role = (message as { role?: unknown })?.role;
    return typeof role === "string" ? role : "unknown";
  }

  function contentText(content: unknown): string {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return content === undefined ? "" : stringify(content);
    return content.map((part) => {
      if (!part || typeof part !== "object") return String(part);
      const p = part as Record<string, unknown>;
      if (p.type === "text" && typeof p.text === "string") return p.text;
      if (p.type === "thinking" && typeof p.thinking === "string") return p.thinking;
      if (p.type === "toolCall") return `[toolCall ${String(p.name ?? "")} ${stringify(p.arguments)}]`;
      if (p.type === "image") return `[image ${String(p.mimeType ?? "")}]`;
      return stringify(part);
    }).join("");
  }

  function messageText(message: unknown): string {
    const content = (message as { content?: unknown })?.content;
    return contentText(content);
  }

  let streamLabel: "assistant" | "thinking" | null = null;
  function writeStream(label: "assistant" | "thinking", text: string): void {
    if (streamLabel !== label) {
      if (streamLabel) process.stderr.write("\n");
      process.stderr.write(`[${label}] `);
      streamLabel = label;
    }
    process.stderr.write(text);
  }

  function endStream(): void {
    if (!streamLabel) return;
    process.stderr.write("\n");
    streamLabel = null;
  }

  const systemPrompt = botSession.session.agent.state.systemPrompt;
  if (systemPrompt) {
    trace.emit({ type: "transcript", role: "system", content: systemPrompt });
  }

  const unsubscribe = subscribeToSession(botSession.session, {
    onTurnStart: () => {
      endStream();
      process.stderr.write("[qdevbot] turn_start\n");
    },
    onTextDelta: (text) => {
      chunks.push(text);
      writeStream("assistant", text);
    },
    onThinkingDelta: (delta) => {
      writeStream("thinking", delta);
    },
    onMessageEnd: (message) => {
      const role = messageRole(message);
      const content = messageText(message);
      trace.emit({ type: "transcript", role, content });
      if (role === "assistant") {
        trace.emit({ type: "message_end", role });
      }
    },
    onToolStartWithId: (id, name, toolArgs) => {
      endStream();
      pending.set(id, { name, args: snippet(toolArgs), startedAt: Date.now() });
      process.stderr.write(`[tool:start] ${name} ${snippet(toolArgs)}\n`);
      trace.recordToolStart(id, name, toolArgs);
    },
    onToolUpdate: (_id, name, partialResult) => {
      endStream();
      process.stderr.write(`[tool:update] ${name} ${snippet(partialResult)}\n`);
    },
    onToolEndWithId: (id, name, result, isError) => {
      endStream();
      isError = isError || isToolError(result);
      const started = pending.get(id);
      pending.delete(id);
      toolCalls.push({
        id,
        name,
        args: started?.args ?? "",
        result: snippet(result),
        isError,
        duration_ms: started ? Date.now() - started.startedAt : 0,
      });
      process.stderr.write(`[tool:end] ${name} ${isError ? "error" : "ok"} ${snippet(result)}\n`);
      trace.recordToolEnd(id, name, result, isError);
    },
    onTurnEnd: () => {
      endStream();
      process.stderr.write("[qdevbot] turn_end\n");
    },
    onAgentEnd: () => {
      endStream();
      trace.emit({ type: "agent_end", status: "completed" });
    },
  });

  try {
    await botSession.session.prompt(args.message);
    endStream();
    const output = {
      status: "completed",
      response: chunks.join(""),
      tool_calls: toolCalls,
    };
    console.log(JSON.stringify(output, null, 2));
  } catch (err: any) {
    endStream();
    const output = {
      status: "error",
      error: err.message,
      tool_calls: toolCalls,
    };
    console.log(JSON.stringify(output, null, 2));
    process.exit(1);
  } finally {
    unsubscribe();
    await botSession.dispose();
  }
}

/**
 * Main CLI entry point.
 */
async function main(): Promise<void> {
  const args = parseArgs(process.argv);

  switch (args.command) {
    case "help":
      printHelp();
      break;
    case "onboard":
      await runOnboard();
      break;
    case "uninstall":
      await runUninstall();
      break;
    case "setup":
      await runSetup(args.setupRunDir!);
      break;
    case "index":
      await runIndex(args);
      break;
    case "run":
    default:
      switch (args.mode) {
        case "rpc":
          await startRPCServer({
            cwd: args.cwd,
            model: args.model,
            thinkingLevel: args.thinkingLevel,
            surface: args.standalone ? "standalone" : "full",
          });
          break;
        case "desktop":
          await (await import("./desktop/server.js")).startDesktopAdapterServer();
          break;
        case "desktop-supervisor":
          {
            const supervisor = await (await import("./desktop/supervisor-server.js")).startDesktopSupervisorServer({
              runtimeDirectory: process.env.QDEVBOT_DESKTOP_RUNTIME_DIRECTORY,
              buildId: desktopSupervisorBuildId(),
            });
            let signalReceived = false;
            const close = () => {
              if (signalReceived) return;
              signalReceived = true;
              void supervisor.close().catch(() => {});
            };
            process.once("SIGTERM", close);
            process.once("SIGINT", close);
            await supervisor.closed;
          }
          break;
        case "json":
          await runJSON(args);
          break;
        case "interactive":
        default:
          await runInteractive(args);
          break;
      }
      break;
  }
}

main().catch((err) => {
  if (err instanceof CLIUsageError) {
    console.error(err.message);
    process.exit(2);
  }
  console.error(`Fatal: ${err.message}`);
  process.exit(1);
});
