/**
 * Where the public derivative store is read: the host that goes with the API in use, or the one a
 * `--store` option names. It sits beside `dataHostForApi` (data-hosts.ts) and follows the same rule:
 * the default derives from the API host this CLI is pointed at, never from a repository or a listing.
 *
 *   - `api.nemar.org` and `nemar-api.sccn-org.workers.dev` read `https://derivatives.nemar.org`;
 *   - `api-test.nemar.org` and `nemar-api-dev.sccn-org.workers.dev` read `https://derivatives-test.nemar.org`;
 *   - any other API host (a loopback stand-in, a self-hosted backend, an unreadable URL) has no default,
 *     and the command asks for `--store`.
 *
 * The store is public: no API key or cookie is ever sent to it.
 */

import { DERIVATIVE_HOST, DERIVATIVE_TEST_HOST } from "../../shared/contract/derivative-host.js";
import { parseDataHostOrigin } from "./data-hosts.js";
import { normalizeHostname } from "./production-hosts.js";

export const PRODUCTION_DERIVATIVE_STORE = `https://${DERIVATIVE_HOST}`;
export const DEV_DERIVATIVE_STORE = `https://${DERIVATIVE_TEST_HOST}`;

/** The API hosts that have a derivative store, and that store. Every other API host has none. */
const STORE_BY_API_HOST: Readonly<Record<string, string>> = {
  "api.nemar.org": PRODUCTION_DERIVATIVE_STORE,
  "nemar-api.sccn-org.workers.dev": PRODUCTION_DERIVATIVE_STORE,
  "api-test.nemar.org": DEV_DERIVATIVE_STORE,
  "nemar-api-dev.sccn-org.workers.dev": DEV_DERIVATIVE_STORE,
};

/**
 * The derivative store that goes with the API at `apiUrl`, or null when it has none.
 *
 * Only the host decides, as for `dataHostForApi`: a URL that does not parse, is not `https`, carries
 * credentials or names a port has none, and so does every host but the four known API names.
 */
export function derivativeStoreForApi(apiUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(apiUrl.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.username !== "" || url.password !== "" || url.port !== "") return null;
  const host = normalizeHostname(url.hostname);
  return Object.hasOwn(STORE_BY_API_HOST, host) ? (STORE_BY_API_HOST[host] as string) : null;
}

/**
 * The origin a `--store` option names, or null when it is not one: the data hosts' rule
 * (`parseDataHostOrigin`), a bare `https` origin with no path, query, fragment or credentials, and
 * plain `http` for a loopback address only, so a test can serve a store on its own machine.
 */
export function parseDerivativeStore(value: string): string | null {
  return parseDataHostOrigin(value.trim().replace(/\/+$/, "/"));
}
