/**
 * Shared model resolution logic.
 * Extracts the 5-step resolution from agent.ts so both the parent agent
 * and SubagentRunner use the same logic for custom provider support.
 */

import type { ModelRegistry } from "@mariozechner/pi-coding-agent";
import type { QdevBotConfig } from "./config.js";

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
export function resolveModelFromConfig(
  registry: ModelRegistry,
  config: QdevBotConfig,
  provider: string,
  modelId: string
): ReturnType<ModelRegistry["find"]> {
  // 1. Exact match in config provider
  const configProvider = config.models.providers[provider];
  if (configProvider) {
    const m = registry.find(provider, modelId);
    if (m) return m;
  }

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
