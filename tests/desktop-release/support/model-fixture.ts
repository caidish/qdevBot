import { createServer, type Server } from "node:http";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type ReleaseModelObservation = {
  requestCount: number;
  requestModels: string[];
  requestEfforts: Array<string | null>;
  responseModels: string[];
  statuses: number[];
  errors: string[];
};

export type ReleaseModelFixture = {
  kind: "deterministic" | "paid";
  provider: "openai";
  model: string;
  effort: "medium" | "xhigh";
  observation: ReleaseModelObservation;
  close(): Promise<void>;
};

const DETERMINISTIC_MODEL = "qdevbot-deterministic";
const PAID_MODEL = "gpt-5.6-terra";

export function normalizePaidUpstreamUrl(raw: string): URL {
  const value = raw.trim();
  if (!value) throw new Error("paid model upstream is required");
  const hasScheme = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value);
  if (!hasScheme && !/^[A-Za-z0-9.-]+(?::\d+)?(?:\/[^\s?#]*)?$/.test(value)) {
    throw new Error("paid model upstream must be an HTTPS URL or host name");
  }
  let parsed: URL;
  try {
    parsed = new URL(hasScheme ? value : `https://${value}`);
  } catch {
    throw new Error("paid model upstream must be an HTTPS URL or host name");
  }
  if (parsed.protocol !== "https:") throw new Error("paid model upstream must use HTTPS");
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("paid model upstream must not contain credentials, query parameters, or fragments");
  }
  if (parsed.pathname === "/") parsed.pathname = "/v1";
  return parsed;
}

async function body(request: import("node:http").IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > 16 * 1024 * 1024) throw new Error("model fixture request exceeded 16 MiB");
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

function modelsInResponse(text: string): string[] {
  const values: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const candidate = line.startsWith("data:") ? line.slice(5).trim() : line.trim();
    if (!candidate || candidate === "[DONE]") continue;
    try {
      const parsed = JSON.parse(candidate) as { model?: unknown };
      if (typeof parsed.model === "string") values.push(parsed.model);
    } catch {
      // Non-JSON SSE metadata is not authoritative model evidence.
    }
  }
  if (values.length === 0) {
    try {
      const parsed = JSON.parse(text) as { model?: unknown };
      if (typeof parsed.model === "string") values.push(parsed.model);
    } catch {
      // The paid spec fails closed when no response-model field is observed.
    }
  }
  return values;
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(messageText).filter(Boolean).join("\n");
  if (!content || typeof content !== "object") return "";
  const record = content as Record<string, unknown>;
  if (typeof record.text === "string") return record.text;
  return messageText(record.content);
}

function tutorialCell(prompt: string): string {
  const match = prompt.match(/Use this Python source byte-for-byte[^\n]*:\n```python\n([\s\S]+?)\n```/);
  const source = match?.[1];
  const runId = prompt.match(/guided Tutorial run:\s*([0-9a-f-]{36})/i)?.[1];
  if (!source || !runId || !source.startsWith(`# qdevbot-tutorial-run: ${runId}\n`)) {
    throw new Error("deterministic provider did not receive the authoritative Tutorial cell source");
  }
  return source;
}

function completionChunk(model: string, delta: Record<string, unknown>, finishReason: string | null) {
  return {
    id: `chatcmpl-qdevbot-${Date.now()}`,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

function deterministicRecoveryResponse(model: string): string {
  return [
    `data: ${JSON.stringify(completionChunk(model, { role: "assistant" }, null))}`,
    `data: ${JSON.stringify(completionChunk(model, {
      role: "assistant",
      content: "Persistent Session context restored. I will not replay notebook cells, tool calls, or hardware actions.",
    }, null))}`,
    `data: ${JSON.stringify(completionChunk(model, {}, "stop"))}`,
    "data: [DONE]",
  ].map((event) => `${event}\n\n`).join("");
}

function deterministicExitResponse(model: string): string {
  return [
    `data: ${JSON.stringify(completionChunk(model, { role: "assistant" }, null))}`,
    `data: ${JSON.stringify(completionChunk(model, { role: "assistant", content: "**YES EXIT**" }, null))}`,
    `data: ${JSON.stringify(completionChunk(model, {}, "stop"))}`,
    "data: [DONE]",
  ].map((event) => `${event}\n\n`).join("");
}

function deterministicResponse(model: string, step: number, prompt: string): string {
  let delta: Record<string, unknown>;
  if (step === 0) {
    delta = {
      role: "assistant",
      tool_calls: [{
        index: 0,
        id: "call_tutorial_plan",
        type: "function",
        function: {
          name: "todo_write",
          arguments: JSON.stringify({ todos: [
            { content: "Run the consented simulated gate scan", status: "in_progress" },
            { content: "Verify notebook, data, dashboard, and audit evidence", status: "pending" },
            { content: "Demonstrate recovery and stop safely", status: "pending" },
          ] }),
        },
      }],
    };
  } else if (step === 1) {
    delta = {
      role: "assistant",
      tool_calls: [{
        index: 0,
        id: "call_tutorial_add_cell",
        type: "function",
        function: {
          name: "instrmcp",
          arguments: JSON.stringify({ tool: "notebook_add_cell", args: { cell_type: "code", position: "end", content: tutorialCell(prompt) } }),
        },
      }],
    };
  } else if (step === 2) {
    delta = {
      role: "assistant",
      tool_calls: [{
        index: 0,
        id: "call_tutorial_execute_cell",
        type: "function",
        function: { name: "instrmcp", arguments: JSON.stringify({ tool: "notebook_execute_active_cell", args: {} }) },
      }],
    };
  } else {
    delta = { role: "assistant", content: "The authoritative Tutorial actions have completed. I will not replay them." };
  }
  const finish = "tool_calls" in delta ? "tool_calls" : "stop";
  return [
    `data: ${JSON.stringify(completionChunk(model, { role: "assistant" }, null))}`,
    `data: ${JSON.stringify(completionChunk(model, delta, null))}`,
    `data: ${JSON.stringify(completionChunk(model, {}, finish))}`,
    "data: [DONE]",
  ].map((event) => `${event}\n\n`).join("");
}

function writeModelConfig(home: string, input: { baseUrl: string; apiKey: string; model: string; effort: string }) {
  const directory = join(home, ".qdevbot", "config");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  const path = join(directory, "model.json");
  writeFileSync(path, `${JSON.stringify({
    defaultModel: `openai/${input.model}`,
    thinkingLevel: input.effort,
    providers: {
      openai: {
        baseUrl: input.baseUrl,
        apiKey: input.apiKey,
        api: "openai-completions",
        models: [{
          id: input.model,
          name: input.model,
          reasoning: true,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 200000,
          maxTokens: 32768,
        }],
      },
    },
  }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  chmodSync(path, 0o600);
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolvePromise);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("model fixture did not bind a loopback port");
  return address.port;
}

export async function startReleaseModelFixture(kind: "deterministic" | "paid", home: string): Promise<ReleaseModelFixture> {
  const upstreamValue = kind === "paid" ? process.env.OPENAI_BASE_URL : undefined;
  const apiKey = kind === "paid" ? process.env.OPENAI_API_KEY : "qdevbot-local-fixture";
  if (kind === "paid" && (!upstreamValue || !apiKey)) throw new Error("OPENAI_BASE_URL and OPENAI_API_KEY are required only for the paid suite");
  const upstream = upstreamValue ? normalizePaidUpstreamUrl(upstreamValue) : null;
  const model = kind === "paid" ? PAID_MODEL : DETERMINISTIC_MODEL;
  const effort = kind === "paid" ? "xhigh" : "medium";
  const observation: ReleaseModelObservation = {
    requestCount: 0,
    requestModels: [],
    requestEfforts: [],
    responseModels: [],
    statuses: [],
    errors: [],
  };
  let deterministicStep = 0;
  let authoritativePrompt = "";
  const server = createServer(async (request, response) => {
    let completionObserved = false;
    try {
      const bytes = await body(request);
      const parsed = bytes.length > 0 ? JSON.parse(bytes.toString("utf8")) as Record<string, unknown> : {};
      if (request.url?.endsWith("/models")) {
        const result = Buffer.from(JSON.stringify({ object: "list", data: [{ id: model, object: "model" }] }));
        response.writeHead(200, { "content-type": "application/json", "content-length": result.length });
        response.end(result);
        return;
      }
      completionObserved = true;
      observation.requestCount += 1;
      observation.requestModels.push(typeof parsed.model === "string" ? parsed.model : "");
      const reasoning = parsed.reasoning as { effort?: unknown } | undefined;
      const requestedEffort = parsed.reasoning_effort ?? reasoning?.effort;
      observation.requestEfforts.push(typeof requestedEffort === "string" ? requestedEffort : null);
      if (kind === "deterministic") {
        const messages = Array.isArray(parsed.messages) ? parsed.messages as Array<{ role?: unknown; content?: unknown }> : [];
        let recoveryPrompt = false;
        let exitPrompt = false;
        for (const message of messages) {
          const content = messageText(message.content);
          if (message.role === "user" && content.includes("guided Tutorial run:")) authoritativePrompt = content;
          if (message.role === "user" && content.includes("QDevBot Desktop resumed this persistent Session.")) {
            recoveryPrompt = true;
          }
          if (
            message.role === "user"
            && content.includes("The user wants to exit.")
            && content.includes("**YES EXIT**")
          ) exitPrompt = true;
        }
        if (!authoritativePrompt && !recoveryPrompt && !exitPrompt) {
          throw new Error("deterministic provider received neither an authoritative Tutorial, recovery, nor exit prompt");
        }
        const payload = exitPrompt
          ? deterministicExitResponse(model)
          : authoritativePrompt
            ? deterministicResponse(model, deterministicStep, authoritativePrompt)
            : deterministicRecoveryResponse(model);
        if (authoritativePrompt && !exitPrompt) deterministicStep += 1;
        observation.responseModels.push(model);
        observation.statuses.push(200);
        response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
        response.end(payload);
        return;
      }
      const local = new URL(request.url ?? "/", "http://127.0.0.1");
      const target = new URL(upstream!);
      const relative = local.pathname.replace(/^\/proxy\/?/, "");
      target.pathname = `${target.pathname.replace(/\/$/, "")}/${relative}`;
      target.search = local.search;
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) {
        if (!value || ["authorization", "host", "content-length", "connection"].includes(name.toLowerCase())) continue;
        headers.set(name, Array.isArray(value) ? value.join(", ") : value);
      }
      headers.set("authorization", `Bearer ${apiKey}`);
      const upstreamResponse = await fetch(target, { method: request.method, headers, body: new Uint8Array(bytes), redirect: "error" });
      const upstreamBytes = Buffer.from(await upstreamResponse.arrayBuffer());
      const responseModels = modelsInResponse(upstreamBytes.toString("utf8"));
      const responseMediaType = upstreamResponse.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
      if (
        upstreamResponse.ok
        && responseMediaType !== "application/json"
        && responseMediaType !== "text/event-stream"
      ) {
        observation.statuses.push(502);
        response.writeHead(502, { "content-type": "application/json" });
        response.end('{"error":{"message":"paid upstream returned a non-OpenAI success response"}}');
        return;
      }
      if (upstreamResponse.ok && responseModels.length === 0) {
        observation.statuses.push(502);
        response.writeHead(502, { "content-type": "application/json" });
        response.end('{"error":{"message":"paid upstream success did not attest its model"}}');
        return;
      }
      observation.statuses.push(upstreamResponse.status);
      observation.responseModels.push(...responseModels);
      const responseHeaders: Record<string, string> = {};
      for (const [name, value] of upstreamResponse.headers.entries()) {
        if (!["content-length", "content-encoding", "transfer-encoding", "connection"].includes(name.toLowerCase())) responseHeaders[name] = value;
      }
      response.writeHead(upstreamResponse.status, { ...responseHeaders, "content-length": upstreamBytes.length });
      response.end(upstreamBytes);
    } catch (error) {
      if (completionObserved) observation.statuses.push(502);
      observation.errors.push(error instanceof Error ? error.message : String(error));
      response.writeHead(502, { "content-type": "application/json" });
      response.end('{"error":{"message":"release model fixture failed"}}');
    }
  });
  const port = await listen(server);
  const baseUrl = `http://127.0.0.1:${port}/${kind === "paid" ? "proxy" : "v1"}`;
  writeModelConfig(home, { baseUrl, apiKey: apiKey!, model, effort });
  return {
    kind,
    provider: "openai",
    model,
    effort,
    observation,
    close: async () => {
      if (server.listening) await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    },
  };
}
