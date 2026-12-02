/**
 * Tests for OpenNeuro dataset download support: the pure helpers only.
 * The tests that reach OpenNeuro's public S3 bucket live in
 * openneuro-s3.integration.test.ts, outside the required unit-pure tier (#1313).
 *
 * It also guards that split (#1313): the pure file calls nothing that reaches the bucket, and the
 * network file is named for the integration tier and still holds the S3 tests, so the move
 * cannot turn into a deletion. The workflow routes any `*.integration.test.ts` to the integration
 * tier whatever its text says (ci-tier-routing.unit.test.ts reads that rule out of the workflow).
 *
 * CI TIER: unit-pure. Offline: no network, no spawned process; it reads two files from disk.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { decodeXmlEntities, isOpenNeuroDatasetId } from "../src/lib/openneuro";

describe("OpenNeuro dataset ID validation", () => {
  test("valid OpenNeuro IDs", () => {
    expect(isOpenNeuroDatasetId("ds000001")).toBe(true);
    expect(isOpenNeuroDatasetId("ds000248")).toBe(true);
    expect(isOpenNeuroDatasetId("ds999999")).toBe(true);
  });

  test("invalid IDs", () => {
    expect(isOpenNeuroDatasetId("nm000104")).toBe(false);
    expect(isOpenNeuroDatasetId("on000001")).toBe(false);
    expect(isOpenNeuroDatasetId("xx000001")).toBe(false);
    expect(isOpenNeuroDatasetId("ds00001")).toBe(false); // too few digits
    expect(isOpenNeuroDatasetId("ds0000001")).toBe(false); // too many digits
    expect(isOpenNeuroDatasetId("DS000001")).toBe(false); // uppercase
    expect(isOpenNeuroDatasetId("")).toBe(false);
    expect(isOpenNeuroDatasetId("ds")).toBe(false);
  });
});

describe("XML entity decoding", () => {
  test("decodes all XML entities", () => {
    expect(decodeXmlEntities("file&amp;name")).toBe("file&name");
    expect(decodeXmlEntities("a&lt;b&gt;c")).toBe("a<b>c");
    expect(decodeXmlEntities("it&apos;s &quot;quoted&quot;")).toBe('it\'s "quoted"');
  });

  test("passes through strings without entities", () => {
    expect(decodeXmlEntities("normal/path/file.edf")).toBe("normal/path/file.edf");
  });
});

describe("OpenNeuro S3 tests are not in the required unit-pure tier (#1313)", () => {
  const ROOT = new URL("..", import.meta.url).pathname;
  const PURE = "test/openneuro.test.ts";
  const NETWORK = "test/openneuro-s3.integration.test.ts";
  /** The `src/lib/openneuro` functions that issue a request to the bucket. */
  const NETWORK_CALLS = ["openNeuroDatasetExists", "listOpenNeuroObjects", "downloadWithHttps"];
  const pure = readFileSync(`${ROOT}${PURE}`, "utf8");

  test("this file calls nothing that reaches the bucket", () => {
    // A call, not a mention: the list above names the functions without invoking them.
    for (const name of NETWORK_CALLS) expect(pure, name).not.toMatch(new RegExp(`${name}\\(`));
    expect(pure).not.toMatch(/\bfetch\(/);
  });

  test("the network file is named for the integration tier and still holds the S3 tests", () => {
    expect(NETWORK).toMatch(/\.integration\.test\.ts$/);
    const network = readFileSync(`${ROOT}${NETWORK}`, "utf8");
    for (const name of NETWORK_CALLS) expect(network, name).toMatch(new RegExp(`${name}\\(`));
    expect(network).toContain('describe("OpenNeuro S3 integration"');
    expect(network).toContain('describe("OpenNeuro HTTPS download"');
    expect(network).toMatch(/CI TIER: integration/);
  });
});
