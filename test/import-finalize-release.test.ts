/**
 * `finalizeImport` reports its tree check LAST (ADR 0156): after the request and after the
 * importer's hold, so a run that dies before its hold leaves nothing the server could publish. A
 * held import reports it too, for a person's approval; the server never releases it.
 *
 * Real throughout, in a child process because a failing finalize ends with `process.exit(1)`: the
 * dataset is a real git-annex repository pushed to a local bare origin (the child's git config
 * rewrites `https://github.com/nemarDatasets/` to it) and the NEMAR API is a local stand-in that
 * records every call, the import-state callback's body included. Nothing reaches GitHub, AWS or a
 * NEMAR API.
 *
 * The tree holds no annexed key: finalize's metadata-only path clones it, proves it holds none, and
 * reports the check for the commit it read with zero keys, without the bucket. A tree with a key
 * takes the S3 remote finalize enables, which NEMAR vouches for only at AWS or at a stand-in the
 * caller names (`testEndpoint`), and finalize names none; that path stays in
 * `import-finalize-gate.test.ts` (#2724).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { IMPORTER_HOLD_REASONS } from "../src/lib/import-publication";
import type { ImportManifest } from "../src/lib/s3-server-copy";
import { makeScratch, run } from "./helpers/annex-repo";
import { useTestGitIdentity } from "./helpers/git-identity";

const ID = "on099996";
const SOURCE = "ds099996";
const WEBHOOK_TOKEN = "finalize-release-webhook-token";

async function ok(cmd: string[], cwd: string): Promise<string> {
  const r = await run(cmd, cwd);
  if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

interface Call {
  route: string;
  body: string;
  token: string | null;
}

describe("finalize reports its data check last", () => {
  let root: { root: string; cleanup: () => void };
  let restore: () => void;
  let api: ReturnType<typeof Bun.serve>;
  const calls: Call[] = [];
  let denyStatus = 200;
  let importStateStatus = 200;
  let reindexStatus = 200;
  /** How long the reindex stand-in holds its answer, in ms. */
  let reindexStallMs = 0;
  /** The reindex stand-in commits a placeholder participants.tsv to origin, as enrichment does. */
  let enrichmentAddsParticipants = false;
  let originPath: string;
  let childEnv: Record<string, string>;
  let head: string;

  beforeAll(async () => {
    restore = useTestGitIdentity();
    root = makeScratch("finalize-release");
    api = Bun.serve({
      port: 0,
      async fetch(req) {
        const route = `${req.method} ${new URL(req.url).pathname}`;
        calls.push({ route, body: await req.text(), token: req.headers.get("x-webhook-token") });
        switch (route) {
          case `GET /datasets/${ID}`:
            return Response.json({
              dataset: { dataset_id: ID, status: "active", visibility: "private" },
            });
          case `POST /admin/datasets/${ID}/ci`:
            return Response.json({ message: "deployed", dataset_id: ID });
          case `GET /datasets/${ID}/ci/status`:
            // Never asked for a mirror (ADR 0179); answered red so a regression that polls it
            // shows in the routes, not as a pass.
            return Response.json({ bids_validation: { present: true, status: "failure" } });
          case "POST /webhooks/import-state":
            return Response.json({ ok: importStateStatus === 200 }, { status: importStateStatus });
          case `POST /datasets/${ID}/publish/request`:
            return Response.json({
              message: "Publication request submitted",
              dataset_id: ID,
              status: "requested",
            });
          case `POST /admin/publish/${ID}/deny`:
            return Response.json({ ok: denyStatus === 200 }, { status: denyStatus });
          case `POST /admin/datasets/${ID}/reindex`:
            if (reindexStallMs > 0) await Bun.sleep(reindexStallMs);
            if (enrichmentAddsParticipants) {
              const tmp = mkdtempSync(join(root.root, "enrich-"));
              await ok(["git", "clone", "-q", originPath, tmp], root.root);
              writeFileSync(join(tmp, "participants.tsv"), "participant_id\nsub-01\n");
              await ok(["git", "add", "participants.tsv"], tmp);
              await ok(["git", "commit", "-qm", "[nemar] placeholder participants.tsv"], tmp);
              await ok(["git", "push", "-q", "origin", "main"], tmp);
            }
            if (reindexStatus !== 200) {
              return Response.json({ error: "enrichment failed" }, { status: reindexStatus });
            }
            return Response.json({
              enrichment: { status: "ok" },
              sync: { metadata_columns_written: true },
            });
          default:
            return Response.json(
              { error: "Not Found", message: `Route ${route} not found` },
              { status: 404 },
            );
        }
      },
    });

    const origins = join(root.root, "origins");
    mkdirSync(origins, { recursive: true });
    const gitconfig = join(root.root, "gitconfig");
    writeFileSync(
      gitconfig,
      `[url "file://${origins}/"]\n\tinsteadOf = https://github.com/nemarDatasets/\n[init]\n\tdefaultBranch = main\n`,
    );
    // The dataset as prepare left it: annex-initialized, metadata only, no annexed key.
    const work = join(root.root, "work");
    mkdirSync(work, { recursive: true });
    await ok(["git", "init", "-q", "-b", "main"], work);
    await ok(["git", "annex", "init", "-q", "prepare"], work);
    writeFileSync(join(work, "dataset_description.json"), '{"Name": "finalize release"}\n');
    await ok(["git", "add", "."], work);
    await ok(["git", "commit", "-qm", "prepared"], work);
    head = (await ok(["git", "rev-parse", "HEAD"], work)).trim();
    const origin = join(origins, `${ID}.git`);
    originPath = origin;
    await ok(["git", "init", "-q", "--bare", "-b", "main", origin], root.root);
    await ok(["git", "push", "-q", origin, "main", "git-annex"], work);
    await ok(["git", "annex", "init", "-q", "origin"], origin);

    const configDir = join(root.root, "nemar-config");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      join(configDir, "config.json"),
      JSON.stringify({
        activeAccount: "importer",
        accounts: { importer: { apiKey: "k", apiUrl: `http://127.0.0.1:${api.port}` } },
      }),
    );
    childEnv = {
      GH_TOKEN: "dummy-token-for-a-local-origin",
      GIT_CONFIG_GLOBAL: gitconfig,
      GIT_CONFIG_NOSYSTEM: "1",
      NEMAR_CONFIG_DIR: configDir,
      TEST_API_URL: `http://127.0.0.1:${api.port}`,
      NEMAR_WEBHOOK_TOKEN: WEBHOOK_TOKEN,
      // No AWS credential: the metadata-only path never reaches a bucket.
      AWS_ACCESS_KEY_ID: "",
      AWS_SECRET_ACCESS_KEY: "",
    };
  }, 120_000);

  afterAll(() => {
    api?.stop(true);
    restore?.();
    root?.cleanup();
  });

  beforeEach(() => {
    calls.length = 0;
    denyStatus = 200;
    importStateStatus = 200;
    reindexStatus = 200;
    reindexStallMs = 0;
    enrichmentAddsParticipants = false;
  });

  async function finalize(
    privacy: ImportManifest["privacy"] | undefined,
    opts: { enrichmentTimeoutMs?: number } = {},
  ) {
    const manifest: ImportManifest = {
      openneuroId: SOURCE,
      nemarId: ID,
      nemarUuid: "",
      items: [],
      ...(privacy ? { privacy } : {}),
    };
    const script = join(root.root, "finalize.ts");
    writeFileSync(
      script,
      [
        `import { finalizeImport } from ${JSON.stringify(join(import.meta.dir, "../src/lib/import-openneuro.ts"))};`,
        `const d = await finalizeImport(${JSON.stringify(SOURCE)}, { workDir: process.env.FINALIZE_WORKDIR, trustUpstream: true, ...JSON.parse(process.env.FINALIZE_OPTIONS) }, JSON.parse(process.env.FINALIZE_MANIFEST));`,
        "console.log(`FINALIZE-RETURNED ${JSON.stringify(d)}`);",
        "",
      ].join("\n"),
    );
    const child = Bun.spawn(["bun", "run", script], {
      env: {
        ...process.env,
        ...childEnv,
        FINALIZE_WORKDIR: mkdtempSync(join(root.root, "finalize-work-")),
        FINALIZE_MANIFEST: JSON.stringify(manifest),
        FINALIZE_OPTIONS: JSON.stringify(opts),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { code, all: `${out}\n${err}` };
  }

  const routes = () => calls.map((c) => c.route);
  const reports = () => calls.filter((c) => c.route === "POST /webhooks/import-state");

  test("posts the check with the commit it read, after the request, and exits 0 without approving", async () => {
    const { code, all } = await finalize({ version: 1, historyHoldsOriginals: false });
    expect(code, all).toBe(0);
    expect(all).toContain('FINALIZE-RETURNED {"outcome":"requested","requestStatus":"requested"}');
    expect(reports()).toHaveLength(1);
    expect(reports()[0]?.token).toBe(WEBHOOK_TOKEN);
    expect(JSON.parse(reports()[0]?.body ?? "{}")).toEqual({
      dataset_id: ID,
      source: "openneuro",
      source_id: SOURCE,
      stage: "finalize",
      status: "finalizing",
      data_verified_commit: head,
      data_verified_keys: 0,
    });
    expect(routes().indexOf(`POST /datasets/${ID}/publish/request`)).toBeLessThan(
      routes().indexOf("POST /webhooks/import-state"),
    );
    expect(routes().filter((r) => r.includes("/approve"))).toEqual([]);
    // A mirror skips BIDS validation (ADR 0179): finalize never polls its run.
    expect(routes()).not.toContain(`GET /datasets/${ID}/ci/status`);
    expect(all).toContain("BIDS validation is not waited on");
  }, 180_000);

  test("enrichment commits before the request, so the screen starts on the final head", async () => {
    const { code, all } = await finalize({ version: 1, historyHoldsOriginals: false });
    expect(code, all).toBe(0);
    const reindex = routes().indexOf(`POST /admin/datasets/${ID}/reindex`);
    expect(reindex).toBeGreaterThanOrEqual(0);
    expect(reindex).toBeLessThan(routes().indexOf(`POST /datasets/${ID}/publish/request`));
  }, 180_000);

  test("a failed enrichment is not fatal: the request still goes out", async () => {
    reindexStatus = 500;
    const { code, all } = await finalize({ version: 1, historyHoldsOriginals: false });
    expect(code, all).toBe(0);
    expect(all).toContain("Reindex failed (non-fatal)");
    expect(all).toContain('FINALIZE-RETURNED {"outcome":"requested","requestStatus":"requested"}');
    expect(routes().indexOf(`POST /admin/datasets/${ID}/reindex`)).toBeLessThan(
      routes().indexOf(`POST /datasets/${ID}/publish/request`),
    );
    expect(reports()).toHaveLength(1);
  }, 180_000);

  test("a stalled enrichment is abandoned at its bound, and the request still goes out", async () => {
    reindexStallMs = 8_000;
    const started = Date.now();
    const { code, all } = await finalize(
      { version: 1, historyHoldsOriginals: false },
      { enrichmentTimeoutMs: 300 },
    );
    expect(code, all).toBe(0);
    expect(all).toContain("Reindex failed (non-fatal)");
    expect(all).toContain('FINALIZE-RETURNED {"outcome":"requested","requestStatus":"requested"}');
    expect(routes()).toContain(`POST /datasets/${ID}/publish/request`);
    expect(reports()).toHaveLength(1);
    // Not held for the stand-in's eight seconds.
    expect(Date.now() - started).toBeLessThan(reindexStallMs);
  }, 180_000);

  test("a held import reports its check after the hold, so a person can approve it", async () => {
    const { code, all } = await finalize(undefined);
    expect(code, all).toBe(0);
    expect(all).toContain('"outcome":"review","reason":"no-scrub-record"');
    expect(JSON.parse(calls.find((c) => c.route.endsWith("/deny"))?.body ?? "{}").reason).toBe(
      IMPORTER_HOLD_REASONS["no-scrub-record"],
    );
    expect(reports()).toHaveLength(1);
    expect(JSON.parse(reports()[0]?.body ?? "{}").data_verified_commit).toBe(head);
    expect(routes().indexOf(`POST /admin/publish/${ID}/deny`)).toBeLessThan(
      routes().indexOf("POST /webhooks/import-state"),
    );
  }, 180_000);

  test("a run that dies between the request and its hold reports no check", async () => {
    denyStatus = 500;
    const { code, all } = await finalize({ version: 1, historyHoldsOriginals: true });
    expect(code, all).toBe(1);
    expect(all).toContain("could not record the importer's hold");
    expect(routes()).toContain(`POST /datasets/${ID}/publish/request`);
    expect(reports()).toEqual([]);
  }, 180_000);

  test("a check that cannot be recorded fails the run with a line that says to run it again", async () => {
    importStateStatus = 500;
    const { code, all } = await finalize({ version: 1, historyHoldsOriginals: false });
    expect(code, all).toBe(1);
    expect(reports()).toHaveLength(3);
    expect(all).toContain(
      `✖ the data check could not be recorded (HTTP 500 {"ok":false}). Run finalize again: nemar admin import openneuro ${SOURCE} --phase finalize.`,
    );
    expect(all).not.toContain("an admin approves it");
  }, 180_000);

  // Last: it moves origin's head for good.
  test("a placeholder participants.tsv enrichment commits is inside the data check, so it is not data-moved", async () => {
    enrichmentAddsParticipants = true;
    const { code, all } = await finalize({ version: 1, historyHoldsOriginals: false });
    expect(code, all).toBe(0);
    const originHead = (await ok(["git", "rev-parse", "main"], originPath)).trim();
    expect(originHead).not.toBe(head);
    expect(await ok(["git", "ls-tree", "--name-only", originHead], originPath)).toContain(
      "participants.tsv",
    );
    // The check read the head the enrichment left: the screen's head is the checked commit.
    expect(JSON.parse(reports()[0]?.body ?? "{}").data_verified_commit).toBe(originHead);
  }, 180_000);
});
