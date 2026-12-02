/**
 * Minimal Worker entry for the MCP smoke script (epic #1065 phase 2, issue
 * #1294; issue #1324).
 *
 * This entry was written because `wrangler dev --local` could not start
 * `backend/src/index.ts`: that module also exported plain string constants
 * alongside the default handler, and the local workerd runtime rejects any
 * named export that is not a function or `ExportedHandler` (#1324). That
 * blocker is gone: the real entry now exports only its default handler
 * (PR #2613, pinned by `backend/test/worker-entry-exports.test.ts`). This
 * entry is kept for isolation, not because the real one cannot start.
 *
 * This entry re-exports ONLY the mcp sub-app's `fetch`, so the smoke
 * script exercises the real MCP transport under real workerd without the
 * rest of the Worker's bindings. It is deliberately not `main` in any real
 * `wrangler-sccn.toml` environment -- see `mcp-smoke.wrangler.toml`, this
 * script's own throwaway config, for the bindings it declares (a local-only
 * `DB`, `ENVIRONMENT=development`, nothing else).
 */

import { mcpRoutes } from "../src/routes/mcp.js";
import type { Bindings } from "../src/types/bindings.js";

export default {
  fetch: (request: Request, env: Bindings, ctx: ExecutionContext) =>
    mcpRoutes.fetch(request, env, ctx),
};
