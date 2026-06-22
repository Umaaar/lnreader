import { runPool } from '../runPool';

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(r => (resolve = r));
  return { promise, resolve };
};

describe('runPool', () => {
  it('processes every item', async () => {
    const seen: number[] = [];
    await runPool([1, 2, 3, 4, 5], 2, async n => {
      seen.push(n);
    });
    expect(seen.sort()).toEqual([1, 2, 3, 4, 5]);
  });

  it('never exceeds the concurrency limit', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const gates = [0, 1, 2, 3, 4, 5].map(() => deferred());
    const run = runPool([0, 1, 2, 3, 4, 5], 2, async i => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await gates[i].promise;
      inFlight--;
    });
    for (const g of gates) {
      g.resolve();
      await Promise.resolve();
    }
    await run;
    expect(maxInFlight).toBeLessThanOrEqual(2);
  });

  it('clamps concurrency below 1 to 1', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    await runPool([1, 2, 3], 0, async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Promise.resolve();
      inFlight--;
    });
    expect(maxInFlight).toBe(1);
  });

  it('stops launching new work when shouldContinue is false', async () => {
    const seen: number[] = [];
    await runPool(
      [1, 2, 3, 4, 5],
      1,
      async n => {
        seen.push(n);
      },
      () => seen.length < 2,
    );
    expect(seen).toEqual([1, 2]);
  });

  it('does not reject when a worker throws (worker owns its errors)', async () => {
    const seen: number[] = [];
    await expect(
      runPool([1, 2, 3], 2, async n => {
        try {
          if (n === 2) throw new Error('boom');
          seen.push(n);
        } catch {
          // worker swallows its own error
        }
      }),
    ).resolves.toBeUndefined();
    expect(seen.sort()).toEqual([1, 3]);
  });
});
