/**
 * A local stand-in for the registries, serving the RECORDED responses in this directory
 * (`index.json`; provenance in README.md). It answers each request with the status and body that
 * the real registry gave on the recording date, keyed by registry, method and URL (decoded, with
 * the query parameters order-independent), and the OpenNeuro GraphQL POST by its query.
 *
 * `override` sets an HTTP condition on a route (a status, or a delay past the client's timeout),
 * the HTTP-fixture pattern `.rules/testing.md` allows for error paths. A request with no recording
 * is answered 599 and listed in `misses`, so a test can assert it read only real responses.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DATAVERSE_HOSTS,
  DEFAULT_BASES,
  type RegistryBases,
} from "../../../shared/license-lineage";

interface Recording {
  registry: keyof RegistryBases;
  method: "GET" | "POST";
  path: string;
  body?: { query: string };
  status: number;
  file: string;
  /** Response headers the registry sent that the resolver reads (a redirect's `Location`). */
  headers?: Record<string, string>;
}

const DIR = import.meta.dir;
const RECORDINGS: Recording[] = JSON.parse(readFileSync(join(DIR, "index.json"), "utf-8"));

function keyOf(method: string, registry: string, pathAndQuery: string, body?: string): string {
  const url = new URL(pathAndQuery, "http://x");
  const params = [...url.searchParams.entries()]
    .map(([k, v]) => `${k}=${v}`)
    .sort()
    .join("&");
  const q = body ? `|${body.replace(/\s+/g, " ").trim()}` : "";
  return `${method} ${registry} ${decodeURIComponent(url.pathname)}?${params}${q}`;
}

export interface Override {
  status?: number;
  delayMs?: number;
  /** The body to answer with (with `status`), for a 200 that is not a record. */
  body?: string;
  /** Headers to answer with (with `status`), such as `Retry-After`. */
  headers?: Record<string, string>;
  /** Send `body` as a stream, so the answer carries no Content-Length. */
  streamed?: boolean;
  /**
   * Apply to only the first `times` matching requests, then answer with the recording: a
   * transient failure that a retry gets past. Every matching request when omitted.
   */
  times?: number;
}

export interface StandIn {
  bases: RegistryBases;
  origin: string;
  requests: string[];
  misses: string[];
  /**
   * Answer `GET <origin>/api<path>` (the NEMAR API a spawned CLI is configured with) with `body`,
   * and `status` (200 when omitted).
   */
  setApi(path: string, body: unknown, status?: number): void;
  /** Set an HTTP condition on every request whose key contains `match`. */
  override(match: string, o: Override): void;
  stop(): void;
}

export function startStandIn(): StandIn {
  const table = new Map<string, Recording>();
  for (const r of RECORDINGS) {
    table.set(keyOf(r.method, r.registry, r.path, r.body?.query), r);
  }
  const overrides: Array<[string, Override]> = [];
  const api = new Map<string, { body: unknown; status: number }>();
  const requests: string[] = [];
  const misses: string[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const [, registry, ...rest] = url.pathname.split("/");
      const path = `/${rest.join("/")}${url.search}`;
      let body: string | undefined;
      if (req.method === "POST") {
        const parsed = (await req.json()) as { query?: string };
        body = parsed.query;
      }
      const key = keyOf(req.method, registry, path, body);
      requests.push(key);
      if (registry === "api") {
        const sub = url.pathname.slice("/api".length);
        if (sub === "/notices") return Response.json({ notices: [] });
        const answer = api.get(sub);
        if (answer) return Response.json(answer.body, { status: answer.status });
        return Response.json({ error: "Not found" }, { status: 404 });
      }
      const entry = overrides.find(([m, ov]) => key.includes(m) && (ov.times ?? 1) > 0);
      const o = entry?.[1];
      if (o && o.times !== undefined) o.times--;
      if (o?.delayMs) await Bun.sleep(o.delayMs);
      if (o?.status) {
        const text = o.body ?? "{}";
        const body = o.streamed
          ? new ReadableStream<Uint8Array>({
              start(c) {
                const bytes = new TextEncoder().encode(text);
                for (let at = 0; at < bytes.length; at += 4096)
                  c.enqueue(bytes.slice(at, at + 4096));
                c.close();
              },
            })
          : text;
        return new Response(body, { status: o.status, headers: o.headers });
      }
      const rec = table.get(key);
      if (!rec) {
        misses.push(key);
        return new Response("no recording", { status: 599 });
      }
      return new Response(
        rec.status >= 300 && rec.status < 400 ? null : readFileSync(join(DIR, rec.file)),
        {
          status: rec.status,
          headers: {
            "Content-Type": rec.file.endsWith(".txt") ? "text/plain" : "application/json",
            ...rec.headers,
          },
        },
      );
    },
  });
  const origin = `http://localhost:${server.port}`;
  return {
    bases: {
      datacite: `${origin}/datacite`,
      crossref: `${origin}/crossref`,
      openalex: `${origin}/openalex`,
      openneuro: `${origin}/openneuro`,
      physionet: `${origin}/physionet`,
      osf: `${origin}/osf`,
      figshare: `${origin}/figshare`,
      zenodo: `${origin}/zenodo`,
      kaggle: `${origin}/kaggle`,
      // A Dataverse installation's host is appended to this prefix: `/dataverse/<host>/api/...`.
      dataverse: `${origin}/dataverse/`,
      rda: `${origin}/rda`,
      github: `${origin}/github`,
      huggingface: `${origin}/huggingface`,
      gin: `${origin}/gin`,
      osfFiles: `${origin}/osffiles`,
    },
    origin,
    requests,
    misses,
    setApi: (path, body, status = 200) => {
      api.set(path, { body, status });
    },
    override: (match, o) => {
      // A copy: `times` counts down here, never in the caller's object.
      overrides.push([match, { ...o }]);
    },
    stop: () => server.stop(true),
  };
}

/**
 * The stand-in URL for a request the resolver sends to a production registry (`DEFAULT_BASES`), for
 * a test that routes the Worker's own `fetch` to the stand-in; null for any other URL. A Dataverse
 * installation's host is kept in the path, as {@link StandIn.bases}'s `dataverse` prefix expects.
 */
export function standInUrlFor(url: URL, bases: RegistryBases): string | null {
  if (DATAVERSE_HOSTS.has(url.hostname)) {
    return `${bases.dataverse}${url.hostname}${url.pathname}${url.search}`;
  }
  for (const [name, base] of Object.entries(DEFAULT_BASES)) {
    let origin: string;
    let basePath: string;
    try {
      origin = new URL(base).origin;
      basePath = new URL(base).pathname.replace(/\/$/, "");
    } catch {
      continue; // the Dataverse prefix, `https://`, is not an origin
    }
    // A base with a path (Zenodo's `/api`) is that path's stand-in: the path is not repeated.
    if (url.origin === origin && url.pathname.startsWith(basePath)) {
      return `${bases[name as keyof RegistryBases]}${url.pathname.slice(basePath.length)}${url.search}`;
    }
  }
  return null;
}
