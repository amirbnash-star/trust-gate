/* Small concurrency and rate helpers. */

/** A counting semaphore: at most `n` tasks run at once. */
export function semaphore(n: number) {
  let active = 0;
  const queue: (() => void)[] = [];
  const release = () => {
    active--;
    const next = queue.shift();
    if (next) next();
  };
  return async function run<T>(fn: () => Promise<T>): Promise<T> {
    if (active >= n) await new Promise<void>((res) => queue.push(res));
    active++;
    try {
      return await fn();
    } finally {
      release();
    }
  };
}

/** Run `fn` over items with at most `limit` in flight, keeping result order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let i = 0;
  const worker = async () => {
    while (i < items.length) {
      const k = i++;
      out[k] = await fn(items[k]!, k);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** Spaces calls so no more than `perSecond` start in any one-second window. */
export function rateLimiter(perSecond: number, now: () => number = Date.now, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))) {
  const gap = 1000 / perSecond;
  let nextAt = 0;
  return async function wait() {
    const t = now();
    const at = Math.max(t, nextAt);
    nextAt = at + gap;
    if (at > t) await sleep(at - t);
  };
}

export const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
