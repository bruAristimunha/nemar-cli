/**
 * The Worker's route table, published by the entry module for the tests that need it.
 * The Hono `app` is module-local to `index.ts`, and `index.ts` exports only its default handler
 * (issue #1324), so the entry module registers a reader here when it is evaluated.
 */

type WorkerRoute = { method: string; path: string; handler: unknown };

let routeSource: (() => ReadonlyArray<WorkerRoute>) | undefined;

/** Called once by `index.ts` at module load. */
export function setWorkerRouteSource(source: () => ReadonlyArray<WorkerRoute>): void {
  routeSource = source;
}

/**
 * The Worker's whole route table, for the test that calls every route with an OpenID Connect access
 * token and requires the answer an unknown API key gets (epic #2014 phase #2018; ADR 0119 rule 4):
 * built from this table, a route added later is in that test without anyone listing it. A function
 * and not the app itself, so no object with a `fetch` method is exposed. Import `index.ts` first,
 * or this throws.
 */
export function __workerRouteTable(): ReadonlyArray<WorkerRoute> {
  if (!routeSource) {
    throw new Error("worker route table not registered: import backend/src/index.ts first");
  }
  return routeSource();
}
