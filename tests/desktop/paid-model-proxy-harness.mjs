#!/usr/bin/env node

import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const MODEL_ID = "gpt-5.6-terra";
const PROVIDER = "openai";
const THINKING_LEVEL = "xhigh";
const upstreamBase = process.env.OPENAI_BASE_URL;
const apiKey = process.env.OPENAI_API_KEY;
if (!upstreamBase || !apiKey) throw new Error("OPENAI_BASE_URL and OPENAI_API_KEY are required.");
const parsedUpstream = new URL(upstreamBase);
if (parsedUpstream.protocol !== "https:") throw new Error("The paid upstream must use HTTPS.");

const testHome = mkdtempSync(join(tmpdir(), "qdevbot-paid-home-"));
process.env.HOME = testHome;
process.env.QDEVBOT_HOME = join(testHome, ".qdevbot");
const configDirectory = join(testHome, ".qdevbot", "config");
mkdirSync(configDirectory, { recursive: true, mode: 0o700 });

const observed = {
  requests: [],
  responseModels: [],
  statuses: [],
};

function upstreamUrl(requestUrl) {
  const local = new URL(requestUrl, "http://127.0.0.1");
  const relativePath = local.pathname.replace(/^\/proxy\/?/, "");
  const target = new URL(parsedUpstream.toString());
  target.pathname = `${target.pathname.replace(/\/$/, "")}/${relativePath}`;
  target.search = local.search;
  return target;
}

function parseResponseModels(text) {
  const values = [];
  for (const line of text.split(/\r?\n/)) {
    const payload = line.startsWith("data:") ? line.slice(5).trim() : line.trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const value = JSON.parse(payload);
      if (typeof value.model === "string") values.push(value.model);
    } catch {
      // Non-JSON SSE metadata is not release evidence.
    }
  }
  if (values.length === 0) {
    try {
      const value = JSON.parse(text);
      if (typeof value.model === "string") values.push(value.model);
    } catch {
      // The caller will fail closed when no authoritative response model exists.
    }
  }
  return values;
}

async function readBody(request) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > 16 * 1024 * 1024) throw new Error("Provider request exceeded 16 MiB.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const proxy = createServer(async (request, response) => {
  try {
    const body = await readBody(request);
    let requestJson;
    try {
      requestJson = JSON.parse(body.toString("utf8"));
    } catch {
      requestJson = null;
    }
    observed.requests.push({
      method: request.method,
      model: requestJson?.model,
      reasoningEffort: requestJson?.reasoning_effort ?? requestJson?.reasoning?.effort,
      stream: requestJson?.stream,
    });

    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers)) {
      if (!value || ["authorization", "host", "content-length", "connection"].includes(name.toLowerCase())) continue;
      headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    }
    headers.set("authorization", `Bearer ${apiKey}`);
    const upstream = await fetch(upstreamUrl(request.url ?? "/"), {
      method: request.method,
      headers,
      body: request.method === "GET" || request.method === "HEAD" ? undefined : body,
      redirect: "error",
    });
    const upstreamBytes = Buffer.from(await upstream.arrayBuffer());
    const upstreamText = upstreamBytes.toString("utf8");
    observed.statuses.push(upstream.status);
    observed.responseModels.push(...parseResponseModels(upstreamText));
    const responseHeaders = {};
    for (const [name, value] of upstream.headers.entries()) {
      if (!["content-length", "content-encoding", "transfer-encoding", "connection"].includes(name.toLowerCase())) {
        responseHeaders[name] = value;
      }
    }
    response.writeHead(upstream.status, { ...responseHeaders, "content-length": upstreamBytes.length });
    response.end(upstreamBytes);
  } catch {
    response.writeHead(502, { "content-type": "application/json" });
    response.end('{"error":{"message":"Paid test proxy upstream failure"}}');
  }
});

async function listen() {
  await new Promise((resolvePromise, reject) => {
    proxy.once("error", reject);
    proxy.listen(0, "127.0.0.1", resolvePromise);
  });
  const address = proxy.address();
  if (!address || typeof address === "string") throw new Error("Paid test proxy did not bind a TCP port.");
  return `http://127.0.0.1:${address.port}/proxy`;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

let bot;
try {
  const proxyBaseUrl = await listen();
  const modelConfig = {
    defaultModel: `${PROVIDER}/${MODEL_ID}`,
    thinkingLevel: THINKING_LEVEL,
    providers: {
      [PROVIDER]: {
        baseUrl: proxyBaseUrl,
        apiKey,
        api: "openai-completions",
        models: [{
          id: MODEL_ID,
          name: MODEL_ID,
          reasoning: true,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 200_000,
          maxTokens: 256,
        }],
      },
    },
  };
  const modelConfigPath = join(configDirectory, "model.json");
  writeFileSync(modelConfigPath, `${JSON.stringify(modelConfig, null, 2)}\n`, { mode: 0o600 });

  const { createQdevBotSession } = await import("../../dist/agent.js");
  bot = await createQdevBotSession({
    cwd: testHome,
    ephemeral: true,
    profile: "measurement",
    model: `${PROVIDER}/${MODEL_ID}`,
    modelResolution: "exact",
    thinkingLevel: THINKING_LEVEL,
    instrumentAccess: "disabled",
  });
  assert(bot.session.model?.provider === PROVIDER, "Resolved provider did not match the exact selection.");
  assert(bot.session.model?.id === MODEL_ID, "Resolved model did not match the exact selection.");
  assert(bot.session.thinkingLevel === THINKING_LEVEL, "Resolved thinking level did not match xhigh.");

  await bot.session.prompt("Reply with exactly QDEVBOT_PAID_OK. Do not call tools.");
  const assistantText = bot.session.getLastAssistantText()?.trim() ?? "";
  const responseModels = [...new Set(observed.responseModels)];
  assert(observed.requests.length === 1, `Expected one paid provider request, observed ${observed.requests.length}.`);
  assert(observed.requests[0]?.model === MODEL_ID, "Outbound paid request model did not match gpt-5.6-terra.");
  assert(observed.requests[0]?.reasoningEffort === THINKING_LEVEL, "Outbound paid request reasoning effort did not match xhigh.");
  assert(observed.statuses.length === 1 && observed.statuses[0] >= 200 && observed.statuses[0] < 300, "Paid provider response was not successful.");
  assert(
    responseModels.length === 1 && responseModels[0] === MODEL_ID,
    `Authoritative paid response model did not match gpt-5.6-terra: ${JSON.stringify(responseModels)}.`,
  );
  assert(assistantText.includes("QDEVBOT_PAID_OK"), "Paid assistant response did not contain the expected synthetic marker.");

  console.log(JSON.stringify({
    schemaVersion: 1,
    provider: PROVIDER,
    requestedModel: MODEL_ID,
    requestedThinkingLevel: THINKING_LEVEL,
    outboundModel: observed.requests[0].model,
    outboundReasoningEffort: observed.requests[0].reasoningEffort,
    responseModel: responseModels[0],
    requestCount: observed.requests.length,
    responseStatus: observed.statuses[0],
    assistantMarkerObserved: true,
    fallbackObserved: false,
  }));
} finally {
  await bot?.dispose().catch(() => {});
  if (proxy.listening) {
    await new Promise((resolvePromise) => proxy.close(() => resolvePromise()));
  }
  rmSync(resolve(testHome), { recursive: true, force: true });
}
