/**
 * The capture half of issue #1309, checked against the classify half.
 *
 * `nemarDatasets/.github`'s `onboard-openneuro.yml` posts the failing phase's real
 * error line; `classifyImportFailure` turns that text into a cause. The two halves
 * live in different repositories and are joined only by the WORDING of a message, so
 * nothing in either repo's own tests can catch them drifting apart. That is what this
 * file is for.
 *
 * Two things are pinned:
 *
 *   1. The messages the workflow actually produces classify to the causes triage
 *      needs. The strings below are not invented: each was extracted by running the
 *      workflow's own shell pipeline over a log in the shape the CLI writes.
 *   2. The workflow file kept in this repo (`.github/dataset-workflows/`) still has
 *      the properties the capture depends on. It is a copy that an owner deploys by
 *      hand, so a well-meaning edit here is the likeliest way for capture to regress.
 *
 * Before this, every machine-filed tracking issue read `terminal: prepare=failure
 * copy=failure finalize=failure` -- a stage roll-up with no error text -- and a human
 * read Actions logs and applied labels by hand.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MIXED_SHARD_PHRASE, isUpstreamObjectRefusal } from "../../shared/upstream-refusal";
import {
  classifyImportFailure,
  isDeterministicScrubRefusal,
} from "../src/services/import-failure-cause";
import { classifyQuarantineCause, classifyRecovery } from "../src/services/import-recovery";
import {
  FAST_FIRST_RETRY_QUERY,
  IMPORT_RETRY_CANDIDATES_QUERY,
} from "../src/services/import-retry";
import { freshDb } from "./helpers/d1";

/**
 * Every temporary directory a test makes comes from here, so `afterEach` can remove it. A bare
 * `mkdtempSync` left them in $TMPDIR for good (issue #1876), and a failing test left its own too,
 * because the removal sits in a hook and not at the end of the test.
 */
const madeDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  madeDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of madeDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const WORKFLOW = join(
  import.meta.dir,
  "..",
  "..",
  ".github",
  "dataset-workflows",
  "onboard-openneuro.yml",
);

function workflow(): string {
  return readFileSync(WORKFLOW, "utf8");
}

describe("what the workflow captures is what the classifier can read", () => {
  /**
   * The three causes behind the 2026-07/09 outage, in the wording the CLI emits.
   * These are the cases the taxonomy was transcribed FROM, so if any stops
   * classifying, the epic's premise has broken rather than merely a test.
   */
  const REAL_INCIDENT_CASES: { label: string; message: string; cause: string }[] = [
    {
      label: "expired NEMAR_GITHUB_PAT",
      message:
        "Failed to clone: fatal: Authentication failed for https://github.com/nemarDatasets/on008065",
      cause: "auth_invalid",
    },
    {
      label: "annex-uuid collision on re-import",
      message:
        "Failed to enable s3-PUBLIC remote: git-annex: Unable to use this special remote the annex-uuid file indicates it is used by a different special remote",
      cause: "annex_uuid_conflict",
    },
    {
      label: "branch-protection ruleset",
      message:
        "Failed to push: remote: error: GH013: Repository rule violations found for refs/heads/main.",
      cause: "branch_protection",
    },
    {
      label: "git divergence, auto-rebase failed",
      message: "Failed to push: hint: Updates were rejected because the tip has diverging commits",
      cause: "git_divergence",
    },
    { label: "fixed git auth failure", message: "git-auth-invalid", cause: "auth_invalid" },
    {
      label: "fixed branch protection failure",
      message: "git-branch-protection",
      cause: "branch_protection",
    },
    { label: "fixed git divergence", message: "git-divergence", cause: "git_divergence" },
    { label: "fixed GitHub rate limit", message: "github-rate-limit", cause: "rate_limit" },
    { label: "fixed Prepare timeout", message: "prepare-timeout", cause: "timeout" },
  ];

  for (const c of REAL_INCIDENT_CASES) {
    test(`${c.label} classifies as ${c.cause}`, () => {
      expect(classifyImportFailure({ stage: "prepare", lastError: c.message }).cause).toBe(c.cause);
      expect(
        classifyImportFailure({ stage: "prepare", lastError: `prepare-failure: ${c.message}` })
          .cause,
      ).toBe(c.cause);
    });
  }

  test("a failed attestation post is retryable", () => {
    expect(isDeterministicScrubRefusal("[nemar-identifier-scrub] refused: scrub-unrecorded")).toBe(
      false,
    );
  });

  test("the fixed upstream marker the workflow forwards still matches", () => {
    const sent = "[openneuro-upstream-inaccessible]";
    expect(workflow()).toContain(sent);
    expect(classifyImportFailure({ stage: "prepare", lastError: sent }).cause).toBe(
      "upstream_inaccessible",
    );
  });

  test("the no-line fallback is unknown, not a guess", () => {
    // Reachable whenever the CLI dies without printing a failure line -- an OOM, a
    // runner eviction. It must route to needs-triage rather than borrow whichever
    // cause happens to match some substring of the sentence.
    for (const stage of ["prepare", "copy", "finalize"]) {
      const fallback = `${stage} failed with no CLI failure line captured (see run log)`;
      expect(workflow()).toContain(fallback);
      const r = classifyImportFailure({ stage, lastError: fallback });
      expect(r.cause).toBe("unknown");
      expect(r.label).toBe("needs-triage");
    }
  });

  test("the roll-up the report job still posts remains unknown", () => {
    // It is the backstop, not the diagnosis, and `lastErrorAssignmentSql` keeps it
    // from overwriting a specific message. If it ever classified as something
    // confident, every failure would acquire that label.
    expect(
      classifyImportFailure({
        stage: "prepare",
        lastError: "terminal: prepare=failure copy=failure finalize=failure",
      }).cause,
    ).toBe("unknown");
  });
});

describe("the deployable copy keeps the properties capture depends on", () => {
  /**
   * `.github/dataset-workflows/onboard-openneuro.yml` is deployed by copying it into
   * `nemarDatasets/.github`. Nothing in CI runs it, so these are the invariants worth
   * asserting statically.
   */
  test("every phase job tees the CLI output it later reads", () => {
    const src = workflow();
    // Without the tee there is no file to extract from, and the reporter silently
    // falls back to "no CLI failure line captured" on every failure -- which looks
    // like a working capture that never captures anything.
    expect(src).toContain('tee "/tmp/prepare-${DATASET_ID}.log"');
    expect(src).toContain('tee "/tmp/copy-${DATASET_ID}-${{ matrix.shard }}.log"');
    expect(src).toContain('tee "/tmp/finalize-${DATASET_ID}.log"');
    // `set -o pipefail` is what keeps the step's exit code the CLI's rather than
    // tee's, so a failure still fails the job.
    expect(src.match(/set -o pipefail/g)?.length).toBeGreaterThanOrEqual(3);
  });

  test("each phase has a failure reporter, and each names its own stage", () => {
    const src = workflow();
    for (const stage of ["prepare", "copy", "finalize"]) {
      expect(src).toContain(`- name: Report ${stage} failure`);
      expect(src).toContain(`stage:"${stage}"`);
    }
  });

  test("the failure payloads are built with jq, never string-interpolated", () => {
    const src = workflow();
    // An extracted error line can contain a quote, a backslash or a newline. The
    // hand-rolled JSON this replaced only ever carried fixed strings, so it worked
    // until the day the message stopped being fixed -- and the failure mode is a
    // silent 400 on the one callback that carries the diagnosis.
    expect(src.match(/jq -nc/g)?.length).toBeGreaterThanOrEqual(3);
    // No reporter may fall back to interpolating the message into a JSON literal.
    expect(src).not.toContain('\\"error_message\\":\\"$msg');
  });

  test("extraction reads the tee'd log, never the Actions log", () => {
    const src = workflow();
    // Two false positives make whole-log matching wrong, and both were met while
    // diagnosing this epic: a bare `403` matches apt's "Packages [403 kB]", and the
    // marker appears in every Actions log because the step's own source is echoed.
    expect(src).toContain("grep -nF '✖' \"$log\"");
    expect(src).not.toContain("gh run view");
    expect(src).not.toContain("--log |");
  });

  test("Prepare looks up its literal failure prefix", () => {
    expect(workflow()).toContain("grep -F '✖ prepare-failure: '");
  });
});

/**
 * The reporters RUN here, rather than being asserted as text.
 *
 * Every test above reads the file, and that is what let issue #1364 ship: the
 * fallback assertion was `expect(workflow()).toContain(fallback)`, which passed
 * over dead code. Actions runs a `run:` step under `bash -e {0}` and these steps
 * add `pipefail`, so a log with no `✖` made `grep` exit 1, pipefail promoted it to
 * the pipeline's status, and `-e` killed the step at the assignment -- before the
 * fallback that the test was busy confirming the existence of. Nothing was posted,
 * and the stage roll-up this epic replaced is what landed, for exactly the failure
 * modes the fallback exists for: an OOM, an evicted runner, a cancellation, or a
 * failure early enough that the log was never written.
 *
 * The script is extracted from the file and executed up to the point where `msg` is
 * final; the `jq` payload and the `curl` POST are cut off, so nothing here needs jq
 * and nothing can reach `api.nemar.org`. `bash -e` is passed explicitly because
 * that is what Actions does and it is the whole point.
 */
describe("the reporters survive a log with no failure marker", () => {
  /** The `run:` body of one reporter step, dedented, cut where `msg` is final. */
  function reporterScript(stage: "prepare" | "copy" | "finalize"): string {
    const src = workflow();
    const start = src.indexOf(`- name: Report ${stage} failure`);
    expect(start).toBeGreaterThan(-1);
    const runAt = src.indexOf("run: |", start);
    expect(runAt).toBeGreaterThan(-1);
    const body = src.slice(src.indexOf("\n", runAt) + 1);
    const lines: string[] = [];
    for (const line of body.split("\n")) {
      // The step's body is indented under `run: |`; the first line at or below the
      // step's own indentation ends it.
      if (line.trim() !== "" && !line.startsWith("          ")) break;
      lines.push(line.replace(/^ {10}/, ""));
      if (line.includes('payload="$(jq -nc')) break;
    }
    const cut = lines.findIndex((l) => l.includes('payload="$(jq -nc'));
    const kept = (cut === -1 ? lines : lines.slice(0, cut)).join("\n");
    // `${{ matrix.shard }}` is an Actions expression, not shell: the copy reporter
    // interpolates it into its log path. Substituted with a literal so the script
    // runs, exactly as Actions would have substituted it before bash saw it.
    return `${kept.replace(/\$\{\{ matrix\.shard \}\}/g, "0")}\nprintf '%s\\n' "$msg"\n`;
  }

  async function runReporter(
    stage: "prepare" | "copy" | "finalize",
    logContents: string | null,
  ): Promise<{ code: number; out: string }> {
    const dir = tempDir("reporter-");
    const datasetId = "ds000001";
    if (logContents !== null) {
      const name = stage === "copy" ? `copy-${datasetId}-0.log` : `${stage}-${datasetId}.log`;
      writeFileSync(join(dir, name), logContents);
    }
    const script = join(dir, "reporter.sh");
    // The reporters hardcode /tmp; point them at the scratch directory instead so a
    // parallel test (or a real /tmp file) cannot feed them.
    writeFileSync(script, reporterScript(stage).replaceAll('"/tmp/', `"${dir}/`));
    const proc = Bun.spawn(["bash", "-e", script], {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: dir,
        DATASET_ID: datasetId,
        RUN_URL: "https://example/run/1",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { code: await proc.exited, out: out + err };
  }

  for (const stage of ["prepare", "copy", "finalize"] as const) {
    test(`${stage}: a log with no marker yields the named fallback`, async () => {
      const { code, out } = await runReporter(stage, "cloning...\nsome output\nno marker here\n");
      expect(code).toBe(0);
      expect(out).toContain(`${stage} failed with no CLI failure line captured`);
    });

    test(`${stage}: a MISSING log yields the named fallback`, async () => {
      // The OOM and evicted-runner case: the step that would have written the log
      // never got far enough to create it.
      const { code, out } = await runReporter(stage, null);
      expect(code).toBe(0);
      expect(out).toContain(`${stage} failed with no CLI failure line captured`);
    });

    test(`${stage}: a real CLI failure line still wins over the fallback`, async () => {
      // The fix must not have turned every report into the fallback.
      const { code, out } = await runReporter(
        stage,
        stage === "prepare"
          ? "some output\n✖ prepare-failure: git-auth-invalid\nprivate/recording.fif\n"
          : "some output\n[31m✖[39m Failed to push: remote: Invalid username or token.\nmore\n",
      );
      expect(code).toBe(0);
      expect(out).toContain(stage === "prepare" ? "git-auth-invalid" : "Failed to push");
      expect(out).not.toContain("private/recording.fif");
      expect(out).not.toContain("no CLI failure line captured");
      // ANSI stripped, marker removed, collapsed to one line.
      expect(out).not.toContain("[");
      expect(out).not.toContain("✖");
    });
  }

  test("a refusal the CLI really prints reaches the classifier with its marker first (ADR 0111)", async () => {
    // The CLI's own `refuseImport`, run in a child process exactly as prepare reaches it, and its
    // output fed to the workflow's prepare reporter. The marker must reach the Worker unchanged
    // for the retry engine to recognize mirror lag.
    const repo = join(import.meta.dir, "..", "..");
    const dir = mkdtempSync(join(tmpdir(), "refusal-"));
    const script = join(dir, "refuse.ts");
    writeFileSync(
      script,
      [
        `import { ImportRefused, OPENNEURO_MIRROR_LAG_MARKER } from ${JSON.stringify(join(repo, "src/lib/import-markers.ts"))};`,
        `import { refuseImport } from ${JSON.stringify(join(repo, "src/lib/import-openneuro.ts"))};`,
        'console.log("Cloning OpenNeuro dataset...");',
        'await refuseImport(new ImportRefused(OPENNEURO_MIRROR_LAG_MARKER, "ds000001: upstream tag 1.0.2 is not on github.com/OpenNeuroDatasets/ds000001 yet. Nothing was created; the retry engine retries it."), "on000001", {});',
      ].join("\n"),
    );
    let childOut: string;
    let childErr: string;
    try {
      const child = Bun.spawn(["bun", script], {
        env: { PATH: process.env.PATH ?? "", HOME: dir, FORCE_COLOR: "1" },
        stdout: "pipe",
        stderr: "pipe",
      });
      [childOut, childErr] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(await child.exited).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const { code, out } = await runReporter("prepare", childOut + childErr);
    expect(code).toBe(0);
    const msg = out.trim();
    expect(msg, childOut + childErr).toBe("[openneuro-mirror-lag]");
    expect(classifyImportFailure({ stage: "prepare", lastError: msg }).cause).toBe("mirror_lag");
  });

  test("prepare accepts fixed upstream and scrub classes and rejects raw failures", async () => {
    for (const failure of [
      "[openneuro-upstream-inaccessible]",
      "[nemar-identifier-scrub] refused: scrub-unverified",
      "[nemar-identifier-scrub] refused: scrub-unrecorded",
    ]) {
      const { code, out } = await runReporter("prepare", `✖ prepare-failure: ${failure}\n`);
      expect(code).toBe(0);
      expect(out.trim()).toBe(failure);
    }
    for (const raw of [
      "✖ git-annex failed on private/recording.fif",
      "✖ prepare-failure: git-annex-failed private/recording.fif",
    ]) {
      const { code, out } = await runReporter("prepare", `${raw}\n`);
      expect(code).toBe(0);
      expect(out).toContain("no CLI failure line captured");
      expect(out).not.toContain("private/recording.fif");
    }
  });

  test("copyShard upstream 403 failure survives the copy reporter, classifies upstream_inaccessible, and quarantines instead of rolling back", async () => {
    // Run the real `copyShard` (with a real loopback HTTP 403 server and a PATH
    // `aws` stand-in) in a child process with ANSI enabled, feed the captured
    // output into the workflow's real copy reporter, and verify both
    // classification and recovery.
    const repo = join(import.meta.dir, "..", "..");
    const dir = tempDir("copy-403-");
    const binDir = join(dir, "bin");
    const { chmodSync, mkdirSync } = await import("node:fs");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(
      join(binDir, "aws"),
      [
        "#!/bin/sh",
        'case "$1 $2" in',
        '  "s3api list-objects-v2") echo \'{"Contents":[]}\'; exit 0 ;;',
        '  *) echo "fatal error: An error occurred (403) when calling the HeadObject operation: Forbidden" >&2; exit 1 ;;',
        "esac",
        "",
      ].join("\n"),
    );
    chmodSync(join(binDir, "aws"), 0o755);

    const server = Bun.serve({
      port: 0,
      fetch() {
        return new Response("Access Denied", { status: 403 });
      },
    });
    const script = join(dir, "copy-fail.ts");
    writeFileSync(
      script,
      [
        `import { copyShard } from ${JSON.stringify(join(repo, "src/lib/import-openneuro.ts"))};`,
        'await copyShard("ds008798", { index: 0, count: 1 }, {}, {',
        '  openneuroId: "ds008798",',
        '  nemarId: "on008798",',
        '  nemarUuid: "00000000-0000-0000-0000-000000000001",',
        "  items: [{",
        '    key: "SHA256E-s100--a.snirf",',
        `    sourceUrl: "http://127.0.0.1:${server.port}/sub-01/nirs/a.snirf",`,
        '    source: { bucket: "openneuro.org", key: "ds008798/sub-01/nirs/a.snirf" },',
        '    destUri: "s3://nemar/on008798/objects/SHA256E-s100--a.snirf",',
        "  }],",
        "});",
      ].join("\n"),
    );
    let childOut: string;
    let childErr: string;
    try {
      // The child's environment is built from nothing: the `aws` stand-in ahead of the real
      // tools, and color on so the reporter has ANSI to strip. No credential, endpoint or
      // configuration of the machine running the test reaches the CLI code under test.
      const child = Bun.spawn(["bun", script], {
        env: {
          FORCE_COLOR: "1",
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      [childOut, childErr] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(await child.exited).toBe(1);
    } finally {
      server.stop(true);
    }

    const { code, out } = await runReporter("copy", childOut + childErr);
    expect(code).toBe(0);
    const msg = out.trim();
    expect(msg.startsWith("[openneuro-upstream-inaccessible] [copy 0/1] 1 of 1 files failed")).toBe(
      true,
    );
    expect(msg).toContain("copy-object-refused x1");
    expect(msg).not.toContain("SHA256E-s100--a.snirf");
    expect(msg).not.toContain("sub-01/nirs/a.snirf");
    expect(classifyImportFailure({ stage: "copy", lastError: msg }).cause).toBe(
      "upstream_inaccessible",
    );
    expect(
      classifyRecovery(msg, {
        exists: true,
        visibility: "private",
        conceptDoi: null,
        latestVersionDoi: null,
        versionCount: 0,
        ownerUserId: 1,
        importReachedComplete: false,
      }),
    ).toEqual({ action: "quarantine", reason: "upstream_inaccessible" });

    // One refusal lane (ADR 0158): the exact line the CLI printed carries the refusal phrase, so
    // the retry lanes' real SQL keeps the job in the daily engine and out of the fast first
    // retry. The control row is the same job with a marker line that lacks the phrase.
    const db = freshDb();
    const quarantine = db.prepare(
      `INSERT INTO import_jobs
         (dataset_id, source, source_id, stage, status, last_error, completed_at, updated_at)
       VALUES (?, 'openneuro', ?, 'copy', 'quarantined', ?, '2026-12-01 00:00:00',
               '2026-12-01 00:00:00')`,
    );
    quarantine.run("on008798", "ds008798", msg);
    quarantine.run(
      "on008799",
      "ds008799",
      "[openneuro-upstream-inaccessible] [copy 0/1] 1 of 1 files failed",
    );
    const ids = (rows: unknown[]) => (rows as { dataset_id: string }[]).map((r) => r.dataset_id);
    const now = "2026-12-05 00:00:00";
    expect(ids(db.prepare(IMPORT_RETRY_CANDIDATES_QUERY).all(now, 25)).sort()).toEqual([
      "on008798",
      "on008799",
    ]);
    expect(ids(db.prepare(FAST_FIRST_RETRY_QUERY).all(now, 25, "2026-12-04 23:30:00"))).toEqual([
      "on008799",
    ]);
  });

  test("a mixed shard remains distinguishable without printing its per-object errors", async () => {
    // Two upstream refusals and four destination errors travel through the real copy phase
    // and reporter. Only aggregate diagnostics survive, including the mixed-shard marker.
    const repo = join(import.meta.dir, "..", "..");
    const dir = tempDir("copy-mixed-");
    const binDir = join(dir, "bin");
    const { chmodSync, mkdirSync } = await import("node:fs");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(
      join(binDir, "aws"),
      [
        "#!/bin/sh",
        'case "$*" in',
        "  *list-objects-v2*) echo '{\"Contents\":[]}'; exit 0 ;;",
        '  *deny-dest*) echo "upload failed: An error occurred (AccessDenied) when calling the PutObject operation: Access Denied" >&2; exit 1 ;;',
        '  *) echo "fatal error: An error occurred (403) when calling the HeadObject operation: Forbidden" >&2; exit 1 ;;',
        "esac",
        "",
      ].join("\n"),
    );
    chmodSync(join(binDir, "aws"), 0o755);

    const server = Bun.serve({
      port: 0,
      fetch(req) {
        return new URL(req.url).pathname.startsWith("/refused/")
          ? new Response("Access Denied", { status: 403 })
          : new Response("x".repeat(100));
      },
    });
    // Keys as long as real ones (a SHA-256 in hex), so the cut falls where it does in production.
    const key = (n: number) => `SHA256E-s100--${String(n).repeat(64)}.snirf`;
    const item = (n: number, refused: boolean) => ({
      key: key(n),
      sourceUrl: `http://127.0.0.1:${server.port}/${refused ? "refused" : "ok"}/${n}.snirf`,
      source: { bucket: "openneuro.org", key: `ds008798/sub-0${n}/nirs/${n}.snirf` },
      destUri: `s3://nemar/${refused ? "on008798" : "deny-dest"}/objects/${key(n)}`,
    });
    const items = [item(1, true), item(2, true), ...[3, 4, 5, 6].map((n) => item(n, false))];
    const script = join(dir, "copy-mixed.ts");
    writeFileSync(
      script,
      [
        `import { copyShard } from ${JSON.stringify(join(repo, "src/lib/import-openneuro.ts"))};`,
        'await copyShard("ds008798", { index: 0, count: 1 }, {}, {',
        '  openneuroId: "ds008798",',
        '  nemarId: "on008798",',
        '  nemarUuid: "00000000-0000-0000-0000-000000000001",',
        `  items: ${JSON.stringify(items)},`,
        "});",
      ].join("\n"),
    );
    let childOut: string;
    let childErr: string;
    try {
      const child = Bun.spawn(["bun", script], {
        env: { FORCE_COLOR: "1", PATH: `${binDir}:${process.env.PATH ?? ""}` },
        stdout: "pipe",
        stderr: "pipe",
      });
      [childOut, childErr] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(await child.exited).toBe(1);
    } finally {
      server.stop(true);
    }
    expect(childOut + childErr).not.toContain("AccessDenied");
    expect(childOut + childErr).not.toContain("deny-dest");

    const { code, out } = await runReporter("copy", childOut + childErr);
    expect(code).toBe(0);
    const msg = out.trim();
    expect(msg).toStartWith(
      `[copy 0/1] 6 of 6 files failed (2 of them refused by OpenNeuro with HTTP 403 or 404; ${MIXED_SHARD_PHRASE})`,
    );
    expect(msg).not.toContain("HeadObject operation");
    expect(msg).not.toContain("SHA256E");
    expect(msg).not.toContain("AccessDenied");
    expect(msg).not.toContain("[openneuro-upstream-inaccessible]");

    expect(isUpstreamObjectRefusal(msg)).toBe(false);
    expect(classifyQuarantineCause({ stage: "copy", lastError: msg })).not.toBe(
      "upstream_object_refused",
    );
    expect(classifyQuarantineCause({ stage: "copy", lastError: msg })).toBe("listed");
  });
});
