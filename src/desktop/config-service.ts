import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { resolveProviderApiKey, type ModelConfig, type ProviderConfig } from "../config.js";
import { qdevbotHome } from "../qdevbot-home.js";
import { applyPrivateMode, fsyncFile, renameReplaceSync } from "./platform-filesystem.js";

const DEFAULT_MODEL_CONFIG: ModelConfig = {
  defaultModel: "anthropic/claude-sonnet-4-5",
  thinkingLevel: "high",
  providers: {},
};

const THINKING_LEVELS = new Set<ModelConfig["thinkingLevel"]>(["off", "minimal", "low", "medium", "high", "xhigh"]);
const MAX_CONFIG_BYTES = 2 * 1024 * 1024;

function validateProviderName(value: string): string {
  const provider = value.trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(provider)) {
    throw new Error("Provider must use 1 to 64 letters, numbers, dots, underscores, or hyphens.");
  }
  return provider;
}

function validateModelId(value: string): string {
  const modelId = value.trim();
  if (!modelId || modelId.length > 200 || /\p{C}/u.test(modelId)) {
    throw new Error("Default model must contain 1 to 200 printable characters.");
  }
  return modelId;
}

function validateBaseUrl(provider: string, value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const configured = value.trim();
  if (!configured) return "";
  const base = new URL(configured);
  if (base.username || base.password || base.search || base.hash) {
    throw new Error("Provider Base URL must not contain credentials, query parameters, or fragments.");
  }
  const loopback = base.hostname === "127.0.0.1" || base.hostname === "localhost" || base.hostname === "::1";
  if (base.protocol !== "https:" && !(loopback && base.protocol === "http:")) {
    throw new Error(`Provider ${provider} Base URL requires HTTPS except for an explicit loopback endpoint.`);
  }
  base.pathname = base.pathname.replace(/\/$/, "") || "/";
  return base.toString().replace(/\/$/, "");
}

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
  readonly lockPath: string;

  constructor(
    configDirectory = join(qdevbotHome(), "config"),
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.configDirectory = configDirectory;
    this.modelConfigPath = join(configDirectory, "model.json");
    this.lockPath = join(configDirectory, "model.lock");
  }

  get() {
    const config = this.load();
    const environment = process.env.CONDA_PREFIX
      ? { kind: "conda" as const, path: process.env.CONDA_PREFIX }
      : process.env.VIRTUAL_ENV
        ? { kind: "venv" as const, path: process.env.VIRTUAL_ENV }
        : { kind: "managed" as const, path: join(qdevbotHome(), "runtime") };
    return {
      configuredProviders: Object.entries(config.providers).map(([provider, value]) => {
        const summary = { provider, baseUrl: value.baseUrl || undefined };
        try {
          return { ...summary, hasCredential: Boolean(resolveProviderApiKey(provider, value)) };
        } catch (error) {
          const missingEnvironment = error instanceof Error
            && error.message === `Provider ${provider} requires environment variable ${value.apiKeyEnv}.`;
          return {
            ...summary,
            hasCredential: false,
            credentialIssue: missingEnvironment ? "environment-missing" as const : "invalid" as const,
          };
        }
      }),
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
    const provider = validateProviderName(input.provider);
    const modelId = validateModelId(modelIdFromReference(provider, input.defaultModel));
    const baseUrl = validateBaseUrl(provider, input.baseUrl);
    if (input.thinkingLevel && !THINKING_LEVELS.has(input.thinkingLevel)) throw new Error("Thinking level is invalid.");
    if (/\p{C}/u.test(input.apiKey) || input.apiKey.length > 16_384) throw new Error("API key is invalid.");
    return this.withLock(() => {
      const config = this.load();
      const previous = config.providers[provider];
      const apiKey = input.apiKey.trim() || previous?.apiKey || "";
      const preserveEnvironment = !input.apiKey.trim() && previous?.apiKeyEnv !== undefined;
      if (!preserveEnvironment && !apiKey) throw new Error("API key is required for a new provider.");
      const next = previous
        ? {
            ...previous,
            baseUrl: baseUrl ?? previous.baseUrl,
            apiKey,
            models: previous.models.some((model) => model.id === modelId)
              ? previous.models
              : [...previous.models, defaultProvider(provider, baseUrl, apiKey, modelId).models[0]],
          }
        : defaultProvider(provider, baseUrl, apiKey, modelId);
      if (preserveEnvironment) {
        delete next.apiKey;
        resolveProviderApiKey(provider, next);
      } else {
        delete next.apiKeyEnv;
      }
      config.providers[provider] = next;
      config.defaultModel = `${provider}/${modelId}`;
      if (input.thinkingLevel) config.thinkingLevel = input.thinkingLevel;
      this.saveUnlocked(config);
      return {
        saved: true as const,
        provider,
        defaultModel: config.defaultModel,
        thinkingLevel: config.thinkingLevel,
      };
    });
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
    const apiKey = resolveProviderApiKey(provider, configured);
    if (!apiKey) {
      return {
        provider,
        reachable: false,
        credentialAccepted: false,
        configuredModelAvailable: false,
        latencyMs: 0,
        message: "Provider credential is missing. Configure an API key before testing the connection.",
      };
    }
    const url = verifiedModelsUrl(provider, configured.baseUrl);
    const modelId = modelIdFromReference(provider, config.defaultModel);
    const startedAt = Date.now();
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "GET",
        headers: providerApi(provider) === "openai-completions"
          ? { Authorization: `Bearer ${apiKey}`, Accept: "application/json" }
          : {
              "x-api-key": apiKey ?? "",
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
    const provider = validateProviderName(providerName);
    if (!confirm) throw new Error("Explicit confirmation is required to remove a provider credential.");
    return this.withLock(() => {
      const config = this.load();
      if (!config.providers[provider]) throw new Error(`Provider is not configured: ${provider}.`);
      delete config.providers[provider];
      if (config.defaultModel.startsWith(`${provider}/`)) {
        const replacement = Object.entries(config.providers)
          .flatMap(([name, value]) => value.models.slice(0, 1).map((model) => `${name}/${model.id}`))[0];
        config.defaultModel = replacement ?? "";
      }
      this.saveUnlocked(config);
      return {
        removed: true as const,
        provider,
        defaultModel: config.defaultModel || undefined,
      };
    });
  }

  private load(): ModelConfig {
    if (existsSync(this.configDirectory) && lstatSync(this.configDirectory).isSymbolicLink()) {
      throw new Error("Desktop configuration directory cannot be a symbolic link.");
    }
    if (!existsSync(this.modelConfigPath)) return structuredClone(DEFAULT_MODEL_CONFIG);
    if (lstatSync(this.modelConfigPath).isSymbolicLink() || !statSync(this.modelConfigPath).isFile()) {
      throw new Error("Desktop model configuration must be a regular non-symbolic-link file.");
    }
    if (statSync(this.modelConfigPath).size > MAX_CONFIG_BYTES) throw new Error("Desktop model configuration exceeds 2 MiB.");
    const parsed = JSON.parse(readFileSync(this.modelConfigPath, "utf8")) as Partial<ModelConfig>;
    if (
      typeof parsed.defaultModel !== "string"
      || typeof parsed.thinkingLevel !== "string"
      || !THINKING_LEVELS.has(parsed.thinkingLevel as ModelConfig["thinkingLevel"])
      || !parsed.providers
      || typeof parsed.providers !== "object"
      || Array.isArray(parsed.providers)
    ) throw new Error("Desktop model configuration is invalid.");
    for (const [name, provider] of Object.entries(parsed.providers)) {
      validateProviderName(name);
      if (
        !provider
        || typeof provider !== "object"
        || (provider.apiKey !== undefined && typeof provider.apiKey !== "string")
        || (provider.apiKeyEnv !== undefined && typeof provider.apiKeyEnv !== "string")
        || typeof provider.baseUrl !== "string"
        || typeof provider.api !== "string"
        || !Array.isArray(provider.models)
        || provider.models.some((model) => !model || typeof model.id !== "string" || typeof model.name !== "string")
      ) throw new Error(`Desktop provider configuration is invalid: ${name}.`);
      validateBaseUrl(name, provider.baseUrl);
    }
    applyPrivateMode(this.modelConfigPath, 0o600);
    return {
      defaultModel: parsed.defaultModel ?? DEFAULT_MODEL_CONFIG.defaultModel,
      thinkingLevel: parsed.thinkingLevel ?? DEFAULT_MODEL_CONFIG.thinkingLevel,
      providers: parsed.providers ?? {},
    };
  }

  private saveUnlocked(config: ModelConfig): void {
    const temporary = `${this.modelConfigPath}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    fsyncFile(temporary);
    renameReplaceSync(temporary, this.modelConfigPath);
    applyPrivateMode(this.modelConfigPath, 0o600);
    if (process.platform !== "win32") {
      const directoryDescriptor = openSync(this.configDirectory, "r");
      try {
        fsyncSync(directoryDescriptor);
      } finally {
        closeSync(directoryDescriptor);
      }
    }
  }

  private withLock<T>(operation: () => T): T {
    if (existsSync(this.configDirectory) && lstatSync(this.configDirectory).isSymbolicLink()) {
      throw new Error("Desktop configuration directory cannot be a symbolic link.");
    }
    mkdirSync(this.configDirectory, { recursive: true, mode: 0o700 });
    applyPrivateMode(this.configDirectory, 0o700);
    let descriptor: number;
    try {
      descriptor = openSync(this.lockPath, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !this.recoverStaleLock()) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          throw new Error("Desktop provider configuration is being changed by another process; retry after it finishes.");
        }
        throw error;
      }
      descriptor = openSync(this.lockPath, "wx", 0o600);
    }
    const inode = fstatSync(descriptor).ino;
    try {
      writeFileSync(descriptor, `${JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() })}\n`, "utf8");
      fsyncSync(descriptor);
      return operation();
    } finally {
      closeSync(descriptor);
      if (existsSync(this.lockPath) && !lstatSync(this.lockPath).isSymbolicLink() && lstatSync(this.lockPath).ino === inode) {
        unlinkSync(this.lockPath);
      }
    }
  }

  private recoverStaleLock(): boolean {
    try {
      if (lstatSync(this.lockPath).isSymbolicLink()) return false;
      const value = JSON.parse(readFileSync(this.lockPath, "utf8")) as { pid?: unknown };
      if (typeof value.pid !== "number" || !Number.isInteger(value.pid) || value.pid < 1) return false;
      try {
        process.kill(value.pid, 0);
        return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EPERM") return false;
      }
      unlinkSync(this.lockPath);
      return true;
    } catch {
      if (
        existsSync(this.lockPath)
        && !lstatSync(this.lockPath).isSymbolicLink()
        && statSync(this.lockPath).mtimeMs < Date.now() - 10 * 60_000
      ) {
        unlinkSync(this.lockPath);
        return true;
      }
      return false;
    }
  }
}
