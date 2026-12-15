/**
 * Hostname -> sub-app fork decision for the single worker (epic #923; the
 * `mcp` arm added epic #1065 phase 2).
 *
 * The one worker answers on the api host, the data host, the zarr host, and
 * the mcp host. In production those are api/data/zarr/mcp.nemar.org; the
 * staging worker adds the data-test/zarr-test/mcp-test.nemar.org mirrors via
 * env vars. Kept pure (no I/O, no Hono context) so the fork table is
 * unit-testable without instantiating the whole worker.
 *
 * The caller passes the hostname parsed from `c.req.url` (NOT the Host header),
 * so a forged `Host:` can't steer an api-host request into the data/zarr/mcp
 * forks.
 */

import { DERIVATIVE_HOST } from "../../../shared/contract/derivative-host.js";
import type { Bindings } from "../types/bindings.js";

export type HostRoute = "data" | "zarr" | "mcp" | "api";

export function resolveHostRoute(
  hostname: string,
  env: Pick<Bindings, "DATA_HOSTNAME" | "ZARR_HOSTNAME" | "MCP_HOSTNAME">,
): HostRoute {
  const host = hostname.toLowerCase();
  const dataHost = (env.DATA_HOSTNAME || "data.nemar.org").toLowerCase();
  const zarrHost = (env.ZARR_HOSTNAME || "zarr.nemar.org").toLowerCase();
  const mcpHost = (env.MCP_HOSTNAME || "mcp.nemar.org").toLowerCase();
  if (host === dataHost) return "data";
  if (host === zarrHost) return "zarr";
  if (host === mcpHost) return "mcp";
  return "api";
}

/**
 * Whether a hostname is the public derivative host:
 * `DERIVATIVES_HOSTNAME`, else the production literal `derivatives.nemar.org`. Kept apart from
 * `resolveHostRoute`, whose kinds are also the server-failure dataset's host kinds (a contract with its
 * readers): to that table the derivative host is the api host it would otherwise be. Production and staging
 * each set `DERIVATIVES_HOSTNAME` (ADR "The public derivative host is the Zarr host's twin, and lists only
 * stored derivatives"). Its sub-app answers 404 to everything if the binding is unset.
 */
export function isDerivativesHost(
  hostname: string,
  env: Pick<Bindings, "DERIVATIVES_HOSTNAME">,
): boolean {
  return hostname.toLowerCase() === (env.DERIVATIVES_HOSTNAME || DERIVATIVE_HOST).toLowerCase();
}
