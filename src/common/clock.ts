import { AsyncLocalStorage } from 'node:async_hooks';

const scope = new AsyncLocalStorage<Date>();

/**
 * Business clock. Every business timestamp (payments, incidents, reservations, stock
 * movements) comes from here, never from `new Date()` or a database default, so that
 * reports by period are right.
 *
 * Outside a scope it is the real time. `runAt` pins the time for one async flow only:
 * the simulator runs a simulated day inside it while real requests, handled concurrently
 * in other flows, keep seeing the real time.
 */
export const clock = {
  now(): Date {
    const pinned = scope.getStore();
    return pinned ? new Date(pinned) : new Date();
  },
  runAt<T>(at: Date, fn: () => Promise<T>): Promise<T> {
    return scope.run(new Date(at), fn);
  },
};
