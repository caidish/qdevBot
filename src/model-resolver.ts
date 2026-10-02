/**
 * Shared model resolution logic.
 * Extracts the 5-step resolution from agent.ts so both the parent agent
 * and SubagentRunner use the same logic for custom provider support.
 */

import type { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { resolveProviderApiKey, type QdevBotConfig } from "./config.js";

function availableProviderApiKey(name: string, config: QdevBotConfig["models"]["providers"][string]): string | undefined {
  try { return resolveProviderApiKey(name, config); }
  catch { return undefined; } // Discovery/fallback must not validate an unused credential.
}

export function firstConfiguredProviderApiKey(providers: QdevBotConfig["models"]["providers"]): string | undefined {
  for (const [name, config] of Object.entries(providers)) {
    const key = availableProviderApiKey(name, config);
    if (key) return key;
  }
  return undefined;
}

/**
 * Add configured providers without shadowing the maintained built-in catalog.
 * Official providers with their default endpoint already have exact model
 * metadata; only their in-memory credential needs to be attached.
 */
export async function registerConfiguredProviders(
  registry: ModelRegistry,
  runtime: ModelRuntime,
  providers: QdevBotConfig["models"]["providers"],
): Promise<void> {
  for (const [providerName, providerConfig] of Object.entries(providers)) {
    const apiKey = availableProviderApiKey(providerName, providerConfig);
    const usesBuiltInCatalog = !providerConfig.baseUrl.trim()
      && providerConfig.models.every((model) => registry.find(providerName, model.id) !== undefined);
    if (!usesBuiltInCatalog) {
      registry.registerProvider(providerName, {
        baseUrl: providerConfig.baseUrl,
        apiKey,
        api: providerConfig.api as "anthropic-messages",
        models: providerConfig.models,
      });
    }
    if (apiKey) await runtime.setRuntimeApiKey(providerName, apiKey);
  }
}

/**
 * Default User-Agent for every provider request.
 *
 * The OpenAI/Anthropic SDKs that pi-ai uses otherwise send "OpenAI/JS x.y.z" /
 * "Anthropic/JS x.y.z". Some Cloudflare bot rules block those SDK fingerprints
 * outright — observed on the gauge-forge DeepSeek proxy as an instant 403 before
 * the request ever reaches the model. A neutral User-Agent passes. Override per
 * provider via ProviderConfig.headers.
 *
 * This is applied here (on the resolved Model) rather than at provider
 * registration because pi-coding-agent's ModelRegistry sets Model.headers to
 * undefined, and qdevBot's main generation loop resolves only the API key — so
 * the registry's own header-merging path is never exercised. pi-ai's providers
 * read Model.headers directly, so attaching headers to the resolved Model covers
 * every api type (anthropic-messages and openai-completions alike).
 */
const DEFAULT_USER_AGENT = "qdevbot/0.1 (+pi-agent)";

/**
 * Resolve a model from config providers first, then fall back to built-in,
 * attaching request headers (default User-Agent + per-provider overrides).
 */
export function resolveModelFromConfig(
  registry: ModelRegistry,
  config: QdevBotConfig,
  provider: string,
  modelId: string,
  mode: "compatible" | "exact" = "compatible",
): ReturnType<ModelRegistry["find"]> {
  const model = resolveModelEntry(registry, config, provider, modelId, mode);
  if (!model) return model;
  const providerHeaders = config.models.providers[model.provider]?.headers;
  return {
    ...model,
    headers: {
      "User-Agent": DEFAULT_USER_AGENT,
      ...model.headers,
      ...providerHeaders,
    },
  };
}

/**
 * Resolve a model from config providers first, then fall back to built-in.
 * Config providers have the correct baseUrl and apiKey, so they must be preferred.
 *
 * Resolution order:
 * 1. Exact match in config provider (provider + modelId)
 * 2. modelId in any config provider (handles provider name mismatch)
 * 3. Prefix match in any config provider (e.g., "claude-sonnet-4-5" <-> "claude-sonnet-4-5-20250929")
 * 4. First model from first config provider (final fallback)
 * 5. Built-in model from registry (last resort)
 */
function resolveModelEntry(
  registry: ModelRegistry,
  config: QdevBotConfig,
  provider: string,
  modelId: string,
  mode: "compatible" | "exact",
): ReturnType<ModelRegistry["find"]> {
  // 1. Exact match in config provider
  const configProvider = config.models.providers[provider];
  const declaredExactly = configProvider?.models.some((candidate) => candidate.id === modelId) ?? false;
  if (configProvider && (mode === "compatible" || declaredExactly)) {
    const m = registry.find(provider, modelId);
    if (m) return m;
  }

  // Desktop sessions are explicit user selections. They must never cross a
  // provider boundary, accept a prefix match, or silently choose another
  // configured/built-in model.
  if (mode === "exact") return undefined;

  // 2. Try modelId in each config provider
  for (const providerName of Object.keys(config.models.providers)) {
    const m = registry.find(providerName, modelId);
    if (m) return m;
  }

  // 3. Prefix match in config providers
  for (const [providerName, providerConfig] of Object.entries(config.models.providers)) {
    for (const cm of providerConfig.models) {
      if (modelId.startsWith(cm.id) || cm.id.startsWith(modelId)) {
        const m = registry.find(providerName, cm.id);
        if (m) return m;
      }
    }
  }

  // 4. First model from first config provider
  for (const [providerName, providerConfig] of Object.entries(config.models.providers)) {
    if (providerConfig.models.length > 0) {
      const m = registry.find(providerName, providerConfig.models[0].id);
      if (m) return m;
    }
  }

  // 5. Built-in model (last resort)
  return registry.find(provider, modelId);
}
