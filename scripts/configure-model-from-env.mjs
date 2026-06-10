#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const DEFAULT_MODEL_ID = "claude-sonnet-4-5";
const DEFAULT_BASE_URL = "https://api.anthropic.com";

function normalizeMsysHome(home) {
  if (!home || process.platform !== "win32") return home;
  const match = /^\/([a-zA-Z])\/(.*)$/.exec(home);
  return match ? `${match[1].toUpperCase()}:\\${match[2].replace(/\//g, "\\")}` : home;
}

function qdevbotHome() {
  const home = process.env.QDEVBOT_HOME
    || (process.platform === "win32" ? process.env.USERPROFILE : process.env.HOME)
    || homedir();
  return join(normalizeMsysHome(home), ".qdevbot");
}

function readJson(path) {
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch (error) {
    throw new Error(`Could not parse ${path}: ${error.message}`);
  }
}

function modelIdFromRef(ref) {
  return ref.includes("/") ? ref.slice(ref.indexOf("/") + 1) : ref;
}

function modelEntry(id) {
  return {
    id,
    name: id,
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    contextWindow: 200000,
    maxTokens: 16384,
  };
}

const configDir = join(qdevbotHome(), "config");
mkdirSync(configDir, { recursive: true });

const modelPath = join(configDir, "model.json");
const existing = readJson(modelPath);
const existingAnthropic = existing.providers?.anthropic || {};

const requestedModel = process.env.QDEVBOT_MODEL
  || process.env.ANTHROPIC_MODEL
  || existing.defaultModel
  || `anthropic/${DEFAULT_MODEL_ID}`;
const defaultModel = requestedModel.includes("/") ? requestedModel : `anthropic/${requestedModel}`;
const primaryModelId = modelIdFromRef(defaultModel);

const apiKey = process.env.ANTHROPIC_API_KEY
  || process.env.ANTHROPIC_AUTH_TOKEN
  || existingAnthropic.apiKey
  || "REPLACE_WITH_ANTHROPIC_API_KEY";
const apiKeySource = process.env.ANTHROPIC_API_KEY
  ? "ANTHROPIC_API_KEY"
  : process.env.ANTHROPIC_AUTH_TOKEN
    ? "ANTHROPIC_AUTH_TOKEN"
    : existingAnthropic.apiKey
      ? "existing model.json"
      : "placeholder";

const modelIds = [
  primaryModelId,
  DEFAULT_MODEL_ID,
  "claude-sonnet-4-5-20250929",
  "claude-opus-4-5",
].filter((id, index, ids) => id && ids.indexOf(id) === index);

const nextConfig = {
  defaultModel,
  thinkingLevel: process.env.QDEVBOT_THINKING || existing.thinkingLevel || "high",
  providers: {
    ...(existing.providers || {}),
    anthropic: {
      ...existingAnthropic,
      baseUrl: process.env.ANTHROPIC_BASE_URL || existingAnthropic.baseUrl || DEFAULT_BASE_URL,
      apiKey,
      api: "anthropic-messages",
      models: modelIds.map(modelEntry),
    },
  },
};

writeFileSync(modelPath, `${JSON.stringify(nextConfig, null, 2)}\n`, "utf-8");

console.log(`Wrote ${modelPath}`);
console.log(`defaultModel=${nextConfig.defaultModel}`);
console.log(`baseUrl=${nextConfig.providers.anthropic.baseUrl}`);
console.log(`apiKey=${apiKeySource === "placeholder" ? "placeholder" : `loaded from ${apiKeySource}`}`);
