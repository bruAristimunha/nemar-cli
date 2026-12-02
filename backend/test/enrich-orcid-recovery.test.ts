/**
 * #530: authors are recovered from a corrupt `.nemar/metadata.json` even when
 * nested affiliations sit between the author's name and its ORCID, and the
 * recovery never invents an author or pairs an ORCID with the wrong name.
 *
 * WHY enrichDataset ITSELF IS NOT DRIVEN HERE
 * enrichDataset reads the file through the GitHub API (`api.github.com` is a
 * constant in services/github-auth.ts, with no base-URL override), needs D1
 * and a GitHub App token first, and calls the Claude API before it returns.
 * None of those can be pointed at a local stand-in without a design change.
 * The nearest entry point that runs without a network is
 * `readExistingMetadata`, which enrichDataset calls with the blob content and
 * which holds the whole parse, v1-migration and recovery path; its result is
 * fed to the real `seedFromBids` below, as enrichDataset does. The one
 * source-text check that remains is a tripwire that the call is still there.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  readExistingMetadata,
  recoverAuthorsFromCorruptJson,
} from "../src/services/enrich-dataset";
import { seedFromBids } from "../src/services/llm-enrich";

describe("recoverAuthorsFromCorruptJson (#530)", () => {
  test("ORCID directly inside the author object", () => {
    const content = `{"version": "2.0",, "authors": {"Jane Roe": {"orcid": "0000-0002-1825-0097"}}}`;
    expect(recoverAuthorsFromCorruptJson(content)).toEqual({
      "Jane Roe": { orcid: "0000-0002-1825-0097" },
    });
  });

  test("ORCID after a nested affiliations array (the reported case)", () => {
    const content = `{"version": "2.0" "authors": {"John Doe": {"affiliations": [{"name": "UCSD"}], "orcid": "0000-0001-2345-6789"}}}`;
    expect(recoverAuthorsFromCorruptJson(content)).toEqual({
      "John Doe": { orcid: "0000-0001-2345-6789" },
    });
  });

  test("a doubled root brace still finds the top-level authors", () => {
    const content = `{{"version": "2.0", "authors": {"John Doe": {"orcid": "0000-0001-2345-6789"}}}`;
    expect(recoverAuthorsFromCorruptJson(content)).toEqual({
      "John Doe": { orcid: "0000-0001-2345-6789" },
    });
  });

  test("a doubled { inside authors is looked through", () => {
    const content = `{"authors": {{"A": {"orcid": "0000-0001-0000-0001"}, "B": {"orcid": "0000-0002-0000-0002"}}}}`;
    expect(recoverAuthorsFromCorruptJson(content)).toEqual({
      A: { orcid: "0000-0001-0000-0001" },
      B: { orcid: "0000-0002-0000-0002" },
    });
  });

  test("several authors, one without an ORCID, and braces and quotes inside strings", () => {
    const content = `{"version": "2.0", "authors": {
      "A One": {"affiliations": [{"name": "Lab {B}"}], "orcid": "0000-0001-0000-000X"},
      "B Two": {"affiliations": [{"name": "Dept \\"C\\" }"}]},
      "C Three": {"orcid": "0000-0003-0000-0001"},
    }`;
    expect(recoverAuthorsFromCorruptJson(content)).toEqual({
      "A One": { orcid: "0000-0001-0000-000X" },
      "B Two": {},
      "C Three": { orcid: "0000-0003-0000-0001" },
    });
  });

  test("v1 shape with a sibling affiliation string", () => {
    const content = `{"version": "1.0" "authors": {"Ann Lee": {"affiliation": "UCSD", "orcid": "0000-0002-0000-0002"}}}`;
    expect(recoverAuthorsFromCorruptJson(content)).toEqual({
      "Ann Lee": { orcid: "0000-0002-0000-0002" },
    });
  });

  test("names are decoded as JSON strings", () => {
    const content = `{"authors": {"Jos\\u00e9 Ruiz": {"orcid": "0000-0002-0000-0003"}, "Tab\\tName": {"affiliations": []}},}`;
    expect(recoverAuthorsFromCorruptJson(content)).toEqual({
      "José Ruiz": { orcid: "0000-0002-0000-0003" },
      "Tab\tName": {},
    });
  });

  test("an unclosed authors object does not turn later fields into authors", () => {
    // The closing brace of `authors` is missing, so everything after it reads
    // as a child of `authors`.
    const content = `{"version": "2.0", "authors": {"A One": {"orcid": "0000-0001-0000-0001"},
      "funding": {"Grant": {"orcid": "0000-0009-0000-0009"}},
      "contributors": {"orcid": "0000-0009-0000-0008"},
      "notes": {"text": "no author key here"},
      "title": "T"}`;
    expect(recoverAuthorsFromCorruptJson(content)).toEqual({
      "A One": { orcid: "0000-0001-0000-0001" },
    });
  });

  test("ORCIDs outside the top-level authors object are never taken", () => {
    const content = `{"version": "2.0", "contributors": [{"name": "X", "orcid": "0000-0001-0000-0001"}],
      "extra": {"authors": {"Nested": {"orcid": "0000-0001-0000-0002"}}},,
      "authors": {"Y": {"affiliations": [{"name": "Z", "orcid": "0000-0001-0000-0003"}]}}}`;
    expect(recoverAuthorsFromCorruptJson(content)).toEqual({ Y: {} });
  });

  test("a stray } loses the authors after it but never mis-pairs an ORCID", () => {
    // The extra } inside A's affiliations closes A early; the ] then closes
    // `authors`, so A's ORCID and author B fall outside it.
    const strayInAuthor = `{"authors": {"A": {"affiliations": [{"name": "X"}}], "orcid": "0000-0001-0000-0001"}, "B": {"orcid": "0000-0002-0000-0002"}}}`;
    expect(recoverAuthorsFromCorruptJson(strayInAuthor)).toEqual({ A: {} });

    // An extra } after A closes `authors` early: B and C are not recovered.
    const strayAfterAuthor = `{"authors": {"A": {"orcid": "0000-0001-0000-0001"}}}, "B": {"orcid": "0000-0002-0000-0002"}, "C": {"orcid": "0000-0003-0000-0003"}}`;
    expect(recoverAuthorsFromCorruptJson(strayAfterAuthor)).toEqual({
      A: { orcid: "0000-0001-0000-0001" },
    });
  });

  test("a repeated author name keeps its last occurrence, as JSON.parse does", () => {
    const content = `{"authors": {"A": {"orcid": "0000-0001-0000-0001"}, "B": {"affiliations": []}, "A": {"orcid": "0000-0001-0000-0002"}},}`;
    expect(recoverAuthorsFromCorruptJson(content)).toEqual({
      A: { orcid: "0000-0001-0000-0002" },
      B: {},
    });
  });

  test("a file cut off inside an author still yields that author", () => {
    expect(
      recoverAuthorsFromCorruptJson(`{"authors": {"A": {"orcid": "0000-0001-0000-0001"`),
    ).toEqual({ A: { orcid: "0000-0001-0000-0001" } });
  });

  test("a malformed ORCID is not kept, and nothing found means nothing returned", () => {
    expect(recoverAuthorsFromCorruptJson(`{"authors": {"Q": {"orcid": "not-an-orcid"}},}`)).toEqual(
      { Q: {} },
    );
    expect(recoverAuthorsFromCorruptJson("{{ not json at all")).toEqual({});
  });

  test("a `__proto__` name stays an ordinary key", () => {
    const out = recoverAuthorsFromCorruptJson(
      `{"authors": {"__proto__": {"orcid": "0000-0001-0000-0001"}},}`,
    );
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.keys(out)).toEqual(["__proto__"]);
  });
});

describe("readExistingMetadata: the enrichment read of .nemar/metadata.json", () => {
  const bids = { Name: "D", Authors: ["John Doe", "New Person"] };

  test("corrupt JSON: recovered ORCIDs reach the seed, and BIDS authors are added", () => {
    const corrupt = `{"version": "2.0", "title": "x",, "authors": {"John Doe": {"affiliations": [{"name": "UCSD"}], "orcid": "0000-0001-2345-6789"}}}`;
    const existing = readExistingMetadata(corrupt, "nm000001");
    expect(existing).toEqual({
      version: "2.0",
      authors: { "John Doe": { orcid: "0000-0001-2345-6789" } },
    });
    expect(seedFromBids(bids, existing, "nm000001").authors).toEqual({
      "John Doe": { orcid: "0000-0001-2345-6789" },
      "New Person": {},
    });
  });

  test("corrupt JSON with nothing recoverable yields null", () => {
    expect(readExistingMetadata(`{"version": "2.0",, "title": "x"}`, "nm000001")).toBeNull();
  });

  test("valid v1 authors are migrated to v2", () => {
    const v1 = JSON.stringify({
      version: "1.0",
      authors: { "Ann Lee": { orcid: "0000-0002-0000-0002", affiliation: "UCSD" } },
    });
    expect(readExistingMetadata(v1, "nm000001")).toEqual({
      version: "2.0",
      authors: { "Ann Lee": { orcid: "0000-0002-0000-0002", affiliations: [{ name: "UCSD" }] } },
    });
  });

  test("tripwire: enrichDataset still reads the file through readExistingMetadata", () => {
    const source = readFileSync(
      join(import.meta.dir, "../src/services/enrich-dataset.ts"),
      "utf-8",
    );
    expect(source).toContain("existingMetadata = readExistingMetadata(nemarContent, datasetId);");
  });
});
