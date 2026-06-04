# Cloudflare 403 on OpenAI/Anthropic-compatible providers (empty agent response)

**Date:** 2026-06-04
**Affects:** any provider whose endpoint sits behind a Cloudflare bot rule that blocks SDK User-Agents (first observed on the `Deepseek` provider → `https://api1.gauge-forge.com/v1`).
**Status:** fixed in `src/model-resolver.ts` (default User-Agent) + `src/config.ts` (per-provider `headers` override).

---

## Symptom

A configured provider returns an **empty response** through qdevBot even though the API key is valid:

```bash
node dist/cli.js -m "What is 6*7?" --model "Deepseek/deepseek/deepseek-v4-pro"
# {
#   "status": "completed",
#   "response": "",
#   "tool_calls": []
# }
```

`status` is `completed`, exit code `0`, no error shown to the user. The run finishes in ~0.3s — far too fast for a real model round-trip.

## Root cause

The endpoint is behind **Cloudflare**, and its bot rule blocks the **User-Agent that the OpenAI/Anthropic JS SDKs send**. pi-ai talks to OpenAI-compatible endpoints (`api: "openai-completions"`) via the OpenAI JS SDK, which sets `User-Agent: OpenAI/JS <version>`. Cloudflare rejects that fingerprint with an **instant 403** (an HTML "Sorry, you have been blocked" page) before the request ever reaches the model.

Evidence chain (all reproduced 2026-06-04):

1. **Credential is valid.** A raw `curl`/`fetch` to `https://api1.gauge-forge.com/v1/chat/completions` with the key returns HTTP 200 and a real completion (`"42"`). Cost is billed. So the key, URL, and model id are all correct.
2. **pi-ai gets a 403.** Calling pi-ai's `completeSimple()` directly with the same provider config returns `stopReason: "error"`, `errorMessage` = a Cloudflare 403 HTML page, `usage: 0 tokens`, `content: []`, in 0.2s.
3. **It's the User-Agent, nothing else.** Intercepting `fetch` shows pi-ai's request is byte-identical in URL and body to the working `curl`, except the OpenAI SDK adds `user-agent: OpenAI/JS 6.26.0` and `x-stainless-*` headers. Replaying via plain `fetch`:
   - `User-Agent: OpenAI/JS 6.26.0` alone → **403** (instant)
   - `x-stainless-*` headers alone → 200
   - `stream: true` → 200
   - any browser/curl/neutral UA → 200

   So the single trigger is the `OpenAI/JS` User-Agent.
4. **The 403 is swallowed.** In single-shot/JSON mode the CLI builds `response` only from `onTextDelta` events (`src/cli.ts`). An errored assistant turn emits no text deltas, so the failure surfaces as an empty string rather than an error.

### Why a config-only workaround does **not** work

pi-coding-agent's `ModelRegistry` *can* attach per-model/per-provider request headers (`storeModelHeaders` → `getApiKeyAndHeaders` merges `model.headers + providerHeaders + modelHeaders`). **But qdevBot's main generation loop never uses that path:**

- The registry hard-sets `Model.headers = undefined` when it builds Model objects (`applyProviderConfig`).
- `getApiKeyAndHeaders` (which does the merging) is only called by pi-coding-agent's **summarization/compaction**, not the main turn.
- qdevBot's core `Agent` is constructed with `getApiKey:` only (`src/agent.ts`), which resolves the **API key alone** — no headers. The model object it streams with is `state.model`, whose `.headers` is `undefined`.

Net: adding `headers` to `model.json` is stored but never reaches the main request. A code change is required.

### Why it affects multiple providers, not just OpenAI

Each `api` type uses its own SDK with its own User-Agent:

| `api` | SDK | Default User-Agent |
|-------|-----|--------------------|
| `openai-completions` | OpenAI JS | `OpenAI/JS <version>` |
| `anthropic-messages` | Anthropic JS | `Anthropic/JS <version>` (or `claude-cli/<v>` on OAuth) |

Any of these can be blocked by a Cloudflare rule that filters on SDK User-Agents. The fix therefore targets **all** providers, not just `openai-completions`. Both pi-ai SDK providers read `Model.headers` and use it as `defaultHeaders`, so overriding the User-Agent there works uniformly.

## The fix

**Default a neutral User-Agent for every provider, overridable per provider.** Applied on the resolved `Model` (not at registry registration) because that object is what the main loop streams with, and pi-ai's providers read `Model.headers` for every `api` type.

`src/model-resolver.ts`:

```ts
const DEFAULT_USER_AGENT = "qdevbot/0.1 (+pi-agent)";

export function resolveModelFromConfig(registry, config, provider, modelId) {
  const model = resolveModelEntry(registry, config, provider, modelId); // existing 5-step logic
  if (!model) return model;
  const providerHeaders = config.models.providers[model.provider]?.headers;
  return {
    ...model,
    headers: { "User-Agent": DEFAULT_USER_AGENT, ...model.headers, ...providerHeaders },
  };
}
```

This is the single shared resolver used by both the parent agent (`src/agent.ts`) and subagents (`src/subagent/runner.ts`), so the override applies everywhere.

`src/config.ts` — `ProviderConfig` gains an optional `headers` for per-provider overrides:

```ts
export interface ProviderConfig {
  baseUrl: string;
  apiKey: string;
  api: string;
  headers?: Record<string, string>; // overrides the default User-Agent
  models: Array<{ ... }>;
}
```

### Per-provider override (optional)

To send a specific User-Agent (or extra headers) for one provider, add `headers` to that provider in `~/.qdevbot/config/model.json`:

```json
"Deepseek": {
  "baseUrl": "https://api1.gauge-forge.com/v1",
  "apiKey": "sk-...",
  "api": "openai-completions",
  "headers": { "User-Agent": "my-custom-agent/1.0" },
  "models": [ ... ]
}
```

Provider `headers` win over the default. The default alone is enough to clear the gauge-forge block.

## Verification

```bash
npx tsc                       # exit 0
# DeepSeek (openai-completions) — previously empty, now works:
node dist/cli.js -m "What is 6 multiplied by 7? Reply with just the number." \
  --model "Deepseek/deepseek/deepseek-v4-pro" --thinking low
#   -> {"status":"completed","response":"42","tool_calls":[]}

# Default anthropic model — no regression (UA now overridden here too):
node dist/cli.js -m "Reply with just the number: what is 6 times 7?" --thinking off
#   -> {"status":"completed","response":"42","tool_calls":[]}

npx vitest run                # 1013 pass; 1 pre-existing env failure (see note)
```

Both `openai-completions` and `anthropic-messages` paths confirmed end-to-end through the real CLI with **no config headers** — the default UA alone fixes it.

> Pre-existing test note: `config > should return default config when no config file exists` fails in this environment because the test calls `loadConfig()` without stubbing `HOME`, so it reads the real `~/.qdevbot/config/model.json` (`thinkingLevel: "medium"`) instead of a clean default. Reproduces with the fix stashed; unrelated to this change.

## Caveats

- **This fix lives in the qdevBot repo** (`/Users/andrewwayne/qdevbot`, which reads `~/.qdevbot/`). The DeepSeek credential itself lives in `~/.qlaybot/config/model.json`, used by a separate install. If that other install is a different qdevBot build, it needs to be rebuilt from this source (or have the same change) to pick up the fix.
- **Anthropic OAuth identity.** pi-ai's Anthropic provider, on the OAuth path, sets `user-agent: claude-cli/<v>` and then merges `model.headers` *after* it — so our default UA would override the Claude Code identity header. This is not exercised here (these providers use API-key auth). If you add an OAuth-based Anthropic provider and need its `claude-cli` identity preserved, give that provider an explicit `headers` override or special-case it.
- The DeepSeek model is a **reasoning model**. Independently of the 403: with a tiny `max_tokens`, reasoning tokens consume the whole budget and `content` comes back empty (`finish_reason: "length"`). Give it adequate `max_tokens`.
