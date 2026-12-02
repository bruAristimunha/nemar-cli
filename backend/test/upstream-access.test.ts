/**
 * `readUpstreamAccess` (`backend/src/services/upstream-access.ts`; ADR 0086, amendment 2026-11-28)
 * over the registries' RECORDED answers (test/fixtures/license-lineage/ 93 to 101, served by the
 * local stand-in): open only when a record says open and none says otherwise. No request leaves
 * this machine.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type StandIn, startStandIn } from "../../test/fixtures/license-lineage/stand-in";
import { readUpstreamAccess } from "../src/services/upstream-access";

const LL = join(import.meta.dir, "../../test/fixtures/license-lineage");
let registries: StandIn;
beforeEach(() => {
  registries = startStandIn();
});
afterEach(() => {
  registries.stop();
});

const datacite = (id: string) => ({ id, resolver: "datacite" as const, raw: null });

describe("readUpstreamAccess", () => {
  test("each recorded upstream reads as its records say", async () => {
    const got: Record<string, string> = {};
    for (const id of [
      "10.5281/zenodo.1419151",
      "10.6084/m9.figshare.29979727.v1",
      "10.5281/zenodo.5149972",
      "10.5281/zenodo.1344430",
      "10.5061/dryad.bvq83bksg",
    ]) {
      got[id] = await readUpstreamAccess(datacite(id), registries.bases);
    }
    expect(got).toEqual({
      "10.5281/zenodo.1419151": "open",
      "10.6084/m9.figshare.29979727.v1": "open",
      "10.5281/zenodo.5149972": "restricted",
      "10.5281/zenodo.1344430": "embargoed",
      "10.5061/dryad.bvq83bksg": "unknown",
    });
    expect(registries.misses).toEqual([]);
  });

  test("a failed read of either record is unknown", async () => {
    registries.override("/records/1419151", { status: 500 });
    expect(await readUpstreamAccess(datacite("10.5281/zenodo.1419151"), registries.bases)).toBe(
      "unknown",
    );
    registries.override("zenodo.1419151", { status: 503 });
    expect(await readUpstreamAccess(datacite("10.5281/zenodo.1419151"), registries.bases)).toBe(
      "unknown",
    );
  });

  test("OpenNeuro's public snapshot is open; another resolver is unknown", async () => {
    expect(
      await readUpstreamAccess({
        id: "10.18112/openneuro.ds003645.v2.0.2",
        resolver: "openneuro",
        raw: "CC0",
      }),
    ).toBe("open");
    expect(await readUpstreamAccess({ id: "x", resolver: "crossref", raw: null })).toBe("unknown");
    expect(registries.requests).toEqual([]);
  });

  test("a repository record that says nothing is unknown, even beside DataCite's open", async () => {
    const zenodo = JSON.parse(readFileSync(join(LL, "94-zenodo-records-1419151.json"), "utf-8"));
    const { access_right: _gone, ...meta } = zenodo.metadata;
    registries.override("/records/1419151", {
      status: 200,
      body: JSON.stringify({ ...zenodo, metadata: meta }),
    });
    expect(await readUpstreamAccess(datacite("10.5281/zenodo.1419151"), registries.bases)).toBe(
      "unknown",
    );
  });

  test("Dataverse: a released version with no restricted file is open; a deaccessioned one is unknown", async () => {
    // Recording 72 states no access in DataCite; the open word comes from the installation (73).
    expect(await readUpstreamAccess(datacite("10.57745/hnzbv9"), registries.bases)).toBe("open");
    expect(registries.misses).toEqual([]);
    // DataCite saying open does not stand in for an installation whose version is not released.
    const dc = JSON.parse(readFileSync(join(LL, "72-datacite-rdg-hnzbv9.json"), "utf-8"));
    dc.data.attributes.rightsList = [{ rightsUri: "info:eu-repo/semantics/openAccess" }];
    registries.override("/dois/10.57745", { status: 200, body: JSON.stringify(dc) });
    const dv = JSON.parse(readFileSync(join(LL, "73-dataverse-rdg-hnzbv9.json"), "utf-8"));
    dv.data.latestVersion.versionState = "DEACCESSIONED";
    registries.override("HNZBV9", { status: 200, body: JSON.stringify(dv) });
    expect(await readUpstreamAccess(datacite("10.57745/hnzbv9"), registries.bases)).toBe("unknown");
  });

  test("PhysioNet: an open project is open, a credentialed one unknown", async () => {
    expect(
      await readUpstreamAccess({
        id: "10.13026/c28g6p",
        resolver: "physionet",
        raw: "Open Data Commons Attribution License v1.0 | Open",
      }),
    ).toBe("open");
    expect(
      await readUpstreamAccess({
        id: "10.13026/5ntk-km72",
        resolver: "physionet",
        raw: "PhysioNet Credentialed Health Data License 1.5.0 | Credentialed",
      }),
    ).toBe("unknown");
  });
});
