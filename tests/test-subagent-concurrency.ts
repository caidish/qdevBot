import { describe, it, expect } from "vitest";
import { runWithConcurrency } from "../src/subagent/internal/concurrency.js";

function delay(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

describe("runWithConcurrency", () => {
  it("returns empty array for empty input", async () => {
    const out = await runWithConcurrency<number, number>([], async () => 0, 4);
    expect(out).toEqual([]);
  });

  it("preserves input order in the output", async () => {
    const items = [10, 30, 20, 5];
    const out = await runWithConcurrency(items, async (n) => {
      await delay(n);
      return n * 2;
    }, 2);
    expect(out.map(r => r.status === "fulfilled" ? r.value : null)).toEqual([20, 60, 40, 10]);
  });

  it("never exceeds the concurrency cap", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const items = [1, 2, 3, 4, 5, 6, 7, 8];
    await runWithConcurrency(items, async (n) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await delay(20);
      inFlight--;
      return n;
    }, 3);
    expect(maxInFlight).toBe(3);
  });

  it("captures rejections without aborting siblings", async () => {
    const items = [1, 2, 3];
    const out = await runWithConcurrency(items, async (n) => {
      if (n === 2) throw new Error("boom");
      return n * 10;
    }, 2);
    expect(out[0].status).toBe("fulfilled");
    expect(out[1].status).toBe("rejected");
    expect(out[2].status).toBe("fulfilled");
    if (out[0].status === "fulfilled") expect(out[0].value).toBe(10);
    if (out[2].status === "fulfilled") expect(out[2].value).toBe(30);
  });

  it("treats cap=1 as strictly sequential", async () => {
    const events: string[] = [];
    const items = [1, 2, 3];
    await runWithConcurrency(items, async (n) => {
      events.push(`start-${n}`);
      await delay(15);
      events.push(`end-${n}`);
      return n;
    }, 1);
    expect(events).toEqual([
      "start-1", "end-1",
      "start-2", "end-2",
      "start-3", "end-3",
    ]);
  });
});
