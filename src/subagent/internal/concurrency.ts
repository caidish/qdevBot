/**
 * Bounded-concurrency helper used by DelegateOrchestrator.
 * Runs `worker(item, idx)` for each item, with at most `cap` in flight at once.
 * Preserves input order in the returned settled-result array.
 */

export async function runWithConcurrency<T, R>(
  items: T[],
  worker: (item: T, idx: number) => Promise<R>,
  cap: number,
): Promise<PromiseSettledResult<R>[]> {
  if (items.length === 0) return [];
  const effectiveCap = Math.max(1, Math.min(cap, items.length));
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let nextIdx = 0;

  async function run(): Promise<void> {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) return;
      try {
        const value = await worker(items[idx], idx);
        results[idx] = { status: "fulfilled", value };
      } catch (reason) {
        results[idx] = { status: "rejected", reason };
      }
    }
  }

  const runners: Promise<void>[] = [];
  for (let i = 0; i < effectiveCap; i++) runners.push(run());
  await Promise.all(runners);
  return results;
}
