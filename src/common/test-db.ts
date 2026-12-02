/**
 * Test helper: a stand-in for the Drizzle client. Every builder call
 * (select/update/where/returning/…) is chainable and recorded; each `await`
 * of a chain resolves to the next queued result. `transaction(cb)` runs `cb`
 * with the same fake. Only for unit tests of service control flow.
 */
export function fakeDb(results: unknown[]) {
  const queue = [...results];
  const calls: { method: string; args: unknown[] }[] = [];
  const proxy: Record<string, unknown> = new Proxy(
    {},
    {
      get(_t, prop: string) {
        if (prop === 'then') {
          return (resolve: (v: unknown) => void, reject: (e: unknown) => void) => {
            if (queue.length === 0) return reject(new Error('fakeDb: no queued result'));
            resolve(queue.shift());
          };
        }
        if (prop === 'transaction') return (cb: (tx: unknown) => unknown) => cb(proxy);
        return (...args: unknown[]) => {
          calls.push({ method: prop, args });
          return proxy;
        };
      },
    },
  );
  return { db: proxy as never, calls, remaining: () => queue.length };
}
