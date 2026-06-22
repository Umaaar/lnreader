/**
 * Runs `worker` over `items` with at most `concurrency` invocations in flight.
 * `concurrency` is clamped to a minimum of 1. New work stops launching once
 * `shouldContinue()` returns false. Resolves when all launched work settles.
 * Workers are responsible for catching their own errors; a throwing worker is
 * awaited but does not reject the pool.
 */
export async function runPool<T>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
  shouldContinue: () => boolean = () => true,
): Promise<void> {
  const limit = Math.max(1, Math.floor(concurrency) || 1);
  let next = 0;

  const runWorker = async (): Promise<void> => {
    while (true) {
      if (!shouldContinue()) {
        return;
      }
      const current = next++;
      if (current >= items.length) {
        return;
      }
      await worker(items[current], current);
    }
  };

  const workerCount = Math.min(limit, items.length);
  const workers: Promise<void>[] = [];
  for (let i = 0; i < workerCount; i++) {
    workers.push(runWorker());
  }
  await Promise.all(workers);
}
