import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ModelConfig, ProviderConfig } from "../config.js";

const DEFAULT_MODEL_CONFIG: ModelConfig = {
  defaultModel: "anthropic/claude-sonnet-4-5",
  thinkingLevel: "high",
  providers: {},
};

function modelIdFromReference(provider: string, reference: string): string {
  const prefix = `${provider}/`;
  return reference.startsWith(prefix) ? reference.slice(prefix.length) : reference;
}

function providerApi(provider: string): string {
  return /(?:openai|gpt|azure)/i.test(provider) ? "openai-completions" : "anthropic-messages";
}

function defaultProvider(provider: string, baseUrl: string | undefined, apiKey: string, modelId: string): ProviderConfig {
  return {
    baseUrl: baseUrl ?? "",
    apiKey,
    api: providerApi(provider),
    models: [{
      id: modelId,
      name: modelId,
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 32_768,
    }],
  };
}

function defaultBaseUrl(provider: string): string | undefined {
  if (/openai/i.test(provider)) return "https://api.openai.com/v1";
  if (/anthropic/i.test(provider)) return "https://api.anthropic.com/v1";
  return undefined;
}

function verifiedModelsUrl(provider: string, configuredBaseUrl: string): URL {
  const value = configuredBaseUrl || defaultBaseUrl(provider);
  if (!value) throw new Error("A Base URL is required to verify this custom provider.");
  const base = new URL(value);
  if (base.username || base.password || base.search || base.hash) {
    throw new Error("Provider Base URL must not contain credentials, query parameters, or fragments.");
  }
  const loopback = base.hostname === "127.0.0.1" || base.hostname === "localhost" || base.hostname === "::1";
  if (base.protocol !== "https:" && !(loopback && base.protocol === "http:")) {
    throw new Error("Provider verification requires HTTPS except for an explicit loopback endpoint.");
  }
  const path = base.pathname.replace(/\/$/, "");
  base.pathname = path.endsWith("/models") ? path : `${path}/models`;
  return base;
}

export class DesktopConfigService {
  readonly configDirectory: string;
  readonly modelConfigPath: string;

  constructor(
    configDirectory = join(homedir(), ".qdevbot", "config"),
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.configDirectory = configDirectory;
    this.modelConfigPath = join(configDirectory, "model.json");
  }

  get() {
    const config = this.load();
    const environment = process.env.CONDA_PREFIX
      ? { kind: "conda" as const, path: process.env.CONDA_PREFIX }
      : process.env.VIRTUAL_ENV
        ? { kind: "venv" as const, path: process.env.VIRTUAL_ENV }
        : { kind: "managed" as const, path: join(homedir(), ".qdevbot", "runtime") };
    return {
      configuredProviders: Object.entries(config.providers).map(([provider, value]) => ({
        provider,
        baseUrl: value.baseUrl || undefined,
        hasCredential: value.apiKey.length > 0,
      })),
      defaultModel: config.defaultModel,
      thinkingLevel: config.thinkingLevel,
      environment,
    };
  }

  saveProvider(input: {
    provider: string;
    baseUrl?: string;
    apiKey: string;
    defaultModel: string;
    thinkingLevel?: ModelConfig["thinkingLevel"];
  }) {
    const provider = input.provider.trim();
    const modelId = modelIdFromReference(provider, input.defaultModel.trim());
    if (!provider) throw new Error("Provider is required.");
    if (!modelId) throw new Error("Default model is required.");
    const config = this.load();
    const previous = config.providers[provider];
    const apiKey = input.apiKey || previous?.apiKey || "";
    if (!apiKey) throw new Error("API key is required for a new provider.");
    const next = previous
      ? {
          ...previous,
          baseUrl: input.baseUrl ?? previous.baseUrl,
          apiKey,
          models: previous.models.some((model) => model.id === modelId)
            ? previous.models
            : [...previous.models, defaultProvider(provider, input.baseUrl, apiKey, modelId).models[0]],
        }
      : defaultProvider(provider, input.baseUrl, apiKey, modelId);
    config.providers[provider] = next;
    config.defaultModel = `${provider}/${modelId}`;
    if (input.thinkingLevel) config.thinkingLevel = input.thinkingLevel;
    this.save(config);
    return {
      saved: true as const,
      provider,
      defaultModel: config.defaultModel,
      thinkingLevel: config.thinkingLevel,
    };
  }

  listModels(provider?: string) {
    const config = this.load();
    return Object.entries(config.providers)
      .filter(([name]) => !provider || name === provider)
      .flatMap(([name, value]) => value.models.map((model) => ({
        provider: name,
        modelId: model.id,
        name: model.name,
        reasoning: model.reasoning,
      })));
  }

  async verifyProvider(providerName: string) {
    const provider = providerName.trim();
    const config = this.load();
    const configured = config.providers[provider];
    if (!configured) throw new Error(`Provider is not configured: ${provider}.`);
    const url = verifiedModelsUrl(provider, configured.baseUrl);
    const modelId = modelIdFromReference(provider, config.defaultModel);
    const startedAt = Date.now();
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "GET",
        headers: providerApi(provider) === "openai-completions"
          ? { Authorization: `Bearer ${configured.apiKey}`, Accept: "application/json" }
          : {
              "x-api-key": configured.apiKey,
              "anthropic-version": "2023-06-01",
              Accept: "application/json",
            },
        signal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      return {
        provider,
        reachable: false,
        credentialAccepted: false,
        configuredModelAvailable: false,
        latencyMs: Date.now() - startedAt,
        message: `Provider endpoint was not reachable: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const latencyMs = Date.now() - startedAt;
    if (response.status === 401 || response.status === 403) {
      return {
        provider,
        reachable: true,
        credentialAccepted: false,
        configuredModelAvailable: false,
        latencyMs,
        message: "Provider rejected the stored credential.",
      };
    }
    if (!response.ok) {
      return {
        provider,
        reachable: true,
        credentialAccepted: false,
        configuredModelAvailable: false,
        latencyMs,
        message: `Provider model discovery returned HTTP ${response.status}; credential acceptance was not proven.`,
      };
    }
    let availableModelIds: string[] = [];
    try {
      const body = await response.json() as { data?: Array<{ id?: unknown }> };
      availableModelIds = Array.isArray(body.data)
        ? body.data.flatMap((model) => typeof model.id === "string" ? [model.id] : [])
        : [];
    } catch {
      return {
        provider,
        reachable: true,
        credentialAccepted: true,
        configuredModelAvailable: false,
        latencyMs,
        message: "Provider returned an invalid model-discovery response.",
      };
    }
    const configuredModelAvailable = availableModelIds.includes(modelId);
    return {
      provider,
      reachable: true,
      credentialAccepted: true,
      configuredModelAvailable,
      latencyMs,
      message: configuredModelAvailable
        ? `Credential accepted; configured model ${modelId} is available.`
        : `Credential accepted; configured model ${modelId} was not listed by the provider.`,
    };
  }

  removeProvider(providerName: string, confirm: boolean) {
    const provider = providerName.trim();
    if (!confirm) throw new Error("Explicit confirmation is required to remove a provider credential.");
    const config = this.load();
    if (!config.providers[provider]) throw new Error(`Provider is not configured: ${provider}.`);
    delete config.providers[provider];
    if (config.defaultModel.startsWith(`${provider}/`)) {
      const replacement = Object.entries(config.providers)
        .flatMap(([name, value]) => value.models.slice(0, 1).map((model) => `${name}/${model.id}`))[0];
      config.defaultModel = replacement ?? "";
    }
    this.save(config);
    return {
      removed: true as const,
      provider,
      defaultModel: config.defaultModel || undefined,
    };
  }

  private load(): ModelConfig {
    if (!existsSync(this.modelConfigPath)) return structuredClone(DEFAULT_MODEL_CONFIG);
    const parsed = JSON.parse(readFileSync(this.modelConfigPath, "utf8")) as Partial<ModelConfig>;
    return {
      defaultModel: parsed.defaultModel ?? DEFAULT_MODEL_CONFIG.defaultModel,
      thinkingLevel: parsed.thinkingLevel ?? DEFAULT_MODEL_CONFIG.thinkingLevel,
      providers: parsed.providers ?? {},
    };
  }

  private save(config: ModelConfig): void {
    mkdirSync(this.configDirectory, { recursive: true, mode: 0o700 });
    chmodSync(this.configDirectory, 0o700);
    const temporary = `${this.modelConfigPath}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(temporary, this.modelConfigPath);
    chmodSync(this.modelConfigPath, 0o600);
  }
}
