/**
 * qdevBot - Quantum Device Measurement Bot
 *
 * Public API for embedding qdevBot as a library.
 */

export { createQdevBotSession, type CreateQdevBotSessionOptions, type QdevBotSession } from "./agent.js";
export { loadConfig, saveConfig, initializeUserDir, removeUserDir, isInitialized, type QdevBotConfig } from "./config.js";
export { loadWorkspaceContext, loadSkills, loadMemory, type ContextFile } from "./context.js";
export { buildQdevBotSystemPrompt, PromptMode, type PromptBuildContext } from "./prompts/index.js";
export { createBaseToolsOverride, createCustomTools } from "./tools/index.js";
export { InstrMCPAdapter } from "./mcp/instrmcp-adapter.js";
export { InstrMCPManager } from "./mcp/manager.js";
export { subscribeToSession, type QdevBotEventCallbacks, type SubscribeOptions } from "./events.js";
export { startRPCServer } from "./rpc.js";
