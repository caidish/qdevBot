import type { Api, Model } from "@earendil-works/pi-ai";

type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

interface ExactModelSelection {
  provider: string;
  modelId: string;
  thinkingLevel: ThinkingLevel;
}

/**
 * Pi's model catalogue clamps xhigh to high for model families it does not yet
 * know. Desktop exact-mode selections are already explicit and fail closed, so
 * preserve an explicit xhigh selection for OpenAI-compatible request payloads.
 */
export function preserveExactOpenAIThinking(
  payload: unknown,
  model: Model<Api>,
  selection: ExactModelSelection,
): unknown | undefined {
  if (selection.thinkingLevel !== "xhigh" || !model.reasoning) return undefined;
  if (model.provider !== selection.provider || model.id !== selection.modelId) {
    throw new Error("Exact model identity changed before the provider request.");
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Exact OpenAI provider payload was not an object.");
  }

  const body = payload as Record<string, unknown>;
  if (body.model !== selection.modelId) {
    throw new Error("Exact model identity changed in the provider payload.");
  }

  if (model.api === "openai-completions") {
    return { ...body, reasoning_effort: "xhigh" };
  }
  if (model.api === "openai-responses" || model.api === "azure-openai-responses") {
    const reasoning = body.reasoning && typeof body.reasoning === "object" && !Array.isArray(body.reasoning)
      ? body.reasoning as Record<string, unknown>
      : {};
    return { ...body, reasoning: { ...reasoning, effort: "xhigh" } };
  }
  return undefined;
}
