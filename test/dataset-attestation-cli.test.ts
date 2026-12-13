/** The standalone attestation command uses the existing endpoint and resolver. */
import { expect, test } from "bun:test";
import { startIsolatedCli } from "./helpers/isolated-cli";

test("attestation sends the resolved declaration and reports the server result", async () => {
  const cli = startIsolatedCli(() => Response.json({ recorded: true }));
  try {
    const result = await cli.run([
      "dataset",
      "attestation",
      "nm099999",
      "--deposit-type",
      "redistribution",
      "--key-status",
      "destroyed",
      "--confirm-deidentified",
      "--affirm-no-duplicate",
      "--upstream-source",
      "10.5281/zenodo.11048929",
      "--json",
    ]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(cli.requests).toEqual([
      {
        method: "PUT",
        path: "/datasets/nm099999/attestation",
        query: undefined,
        body: {
          attestation: {
            deposit_type: "redistribution",
            key_status: "destroyed",
            deidentified: true,
            no_duplicate: true,
            upstream_source: "10.5281/zenodo.11048929",
          },
        },
      },
    ]);
    expect(JSON.parse(result.stdout)).toMatchObject({ dataset_id: "nm099999", recorded: true });
  } finally {
    cli.stop();
  }
});
