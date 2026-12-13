/** #2878: real CLI and loopback HTTP; no retry behavior in this PR. */
import { expect, test } from "bun:test";
import { startIsolatedCli } from "./helpers/isolated-cli";

test("publish status explains known reasons and preserves unknown reasons", async () => {
  const cli = startIsolatedCli(() =>
    Response.json({
      dataset_id: "nm099999",
      status: "denied",
      denied_reason: "question_failed, future_reason",
      denied_by_kind: "agent",
    }),
  );
  try {
    const result = await cli.run(["dataset", "publish", "status", "nm099999"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(
      "question_failed (A question of the review failed.); future_reason",
    );
    expect(cli.requests.filter((r) => r.path.includes("publish"))).toHaveLength(1);
  } finally {
    cli.stop();
  }
});
