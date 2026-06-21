import type { Api, Model, SimpleStreamOptions } from "@mariozechner/pi-ai";

const SEEDED_APIS = new Set<Api>(["openai-completions"]);

export function parseDeterministicSeed(value: string | undefined): number | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;

  const seed = Number(trimmed);
  return Number.isSafeInteger(seed) && seed >= 0 ? seed : undefined;
}

export function addDeterministicSeedToPayload(
  payload: unknown,
  model: Model<Api>,
  seed: number | undefined,
): unknown | undefined {
  if (seed === undefined || !SEEDED_APIS.has(model.api)) return undefined;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  return { ...payload, seed };
}

export function createDeterministicSeedPayloadHook(
  seed: number | undefined,
): SimpleStreamOptions["onPayload"] | undefined {
  if (seed === undefined) return undefined;
  return (payload, model) => addDeterministicSeedToPayload(payload, model, seed);
}
