import { createServer, type ServerResponse } from "node:http";

export type HeldProviderBarrier = {
  reached: Promise<{ method: string; url: string }>;
  release(): void;
};

export async function startHeldProviderEndpoint(): Promise<{
  baseUrl: string;
  plan(): HeldProviderBarrier;
  close(): Promise<void>;
}> {
  type PlannedRequest = {
    response?: ServerResponse;
    resolveReached(value: { method: string; url: string }): void;
    releaseRequested: boolean;
  };
  const plans: PlannedRequest[] = [];
  const allPlans: PlannedRequest[] = [];
  const finish = (plan: PlannedRequest): void => {
    if (!plan.response || !plan.releaseRequested || plan.response.writableEnded || plan.response.destroyed) return;
    plan.response.writeHead(200, { "content-type": "application/json" });
    plan.response.end(JSON.stringify({ data: [{ id: "qdb-bridge-model" }] }));
  };
  const server = createServer((request, response) => {
    const plan = plans.shift();
    if (!plan) {
      response.writeHead(503, { "content-type": "text/plain" });
      response.end("No runner-owned request barrier was armed.");
      return;
    }
    plan.response = response;
    plan.resolveReached({ method: request.method ?? "", url: request.url ?? "" });
    finish(plan);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Runner-owned provider endpoint did not bind a TCP port");
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    plan(): HeldProviderBarrier {
      let resolveReached!: (value: { method: string; url: string }) => void;
      const reached = new Promise<{ method: string; url: string }>((resolve) => { resolveReached = resolve; });
      const plan: PlannedRequest = { resolveReached, releaseRequested: false };
      plans.push(plan);
      allPlans.push(plan);
      return {
        reached,
        release(): void {
          plan.releaseRequested = true;
          finish(plan);
        },
      };
    },
    async close(): Promise<void> {
      for (const plan of allPlans) {
        plan.releaseRequested = true;
        finish(plan);
        if (plan.response && !plan.response.writableEnded) plan.response.destroy();
      }
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    },
  };
}
