// CI TIER: unit-pure. Reads the local Worker config and calls pure routing predicates.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { DERIVATIVE_HOST, DERIVATIVE_TEST_HOST } from "../../shared/contract/derivative-host";
import { derivativesHostLit } from "../src/routes/derivatives-host";
import { isDerivativesHost } from "../src/services/host-routing";

type HostConfig = {
  routes: Array<{ pattern: string }>;
  vars: { DERIVATIVES_HOSTNAME?: string };
};

const config = Bun.TOML.parse(
  readFileSync(new URL("../wrangler-sccn.toml", import.meta.url), "utf8"),
) as HostConfig & { env: { dev: HostConfig } };

function hostnameLocations(value: unknown, path: string[] = []): Array<[string, unknown]> {
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, child]) => {
    const next = [...path, key];
    return key === "DERIVATIVES_HOSTNAME"
      ? [[next.join("."), child]]
      : hostnameLocations(child, next);
  });
}

test("production declares the derivative host as a custom domain like Zarr", () => {
  const routes = config.routes.filter(({ pattern }) => pattern === DERIVATIVE_HOST);
  expect(routes).toEqual([{ pattern: DERIVATIVE_HOST, custom_domain: true }]);

  const zarrRoute = config.routes.find(({ pattern }) => pattern === "zarr.nemar.org");
  if (!zarrRoute) throw new Error("Missing production Zarr route");
  expect(Object.keys(routes[0]).sort()).toEqual(Object.keys(zarrRoute).sort());
  expect(config.routes.some(({ pattern }) => pattern === DERIVATIVE_TEST_HOST)).toBe(false);
});

test("staging declares only the staging derivative custom domain", () => {
  const routes = config.env.dev.routes;
  expect(routes.filter(({ pattern }) => pattern === DERIVATIVE_TEST_HOST)).toEqual([
    { pattern: DERIVATIVE_TEST_HOST, custom_domain: true },
  ]);
  expect(routes.some(({ pattern }) => pattern === DERIVATIVE_HOST)).toBe(false);
});

test("only production and staging declare their respective derivative hostname bindings", () => {
  expect(hostnameLocations(config).sort(([left], [right]) => left.localeCompare(right))).toEqual([
    ["env.dev.vars.DERIVATIVES_HOSTNAME", DERIVATIVE_TEST_HOST],
    ["vars.DERIVATIVES_HOSTNAME", DERIVATIVE_HOST],
  ]);
});

test("production variables enable the derivative host fork for its own domain", () => {
  expect(derivativesHostLit(config.vars)).toBe(true);
  expect(isDerivativesHost(DERIVATIVE_HOST, config.vars)).toBe(true);
  expect(isDerivativesHost(DERIVATIVE_TEST_HOST, config.vars)).toBe(false);
});
