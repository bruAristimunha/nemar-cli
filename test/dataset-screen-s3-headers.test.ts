/**
 * S3 range-read header fallback for `nemar dataset screen --committed` (issue #2948).
 *
 * Verifies that unmaterialized git-annex pointers in a committed tree (and earlier commits)
 * have their recording headers range-read from the configured S3 special remote without
 * materializing full waveform payloads locally, and that S3 errors fail closed.
 *
 * CI TIER: unit-pure. Uses a loopback HTTP stand-in (`Bun.serve`) for S3 range reads.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ReadFailure } from "../shared/identifier-readers";
import { LOCAL_COPY } from "../shared/identifier-screen-copy";
import {
  LocalScreenError,
  annexS3ObjectUrl,
  discoverAnnexS3Remote,
  exitCodeFor,
  localErrorSentence,
  parseAnnexS3Remote,
  renderLocalScreen,
  screenLocalDataset,
} from "../src/lib/dataset-screen";
import {
  CLEAN,
  NAME,
  Repo,
  cleanScratch,
  git,
  named,
  recording,
  tempDir,
} from "./helpers/dataset-screen-fixture";

const DESCRIPTION = JSON.stringify({ Name: "S3 Screen Fixture", BIDSVersion: "1.9.0" });
const EDF_1 = "sub-01/eeg/sub-01_task-rest_eeg.edf";
const EDF_2 = "sub-02/eeg/sub-02_task-rest_eeg.edf";

interface RangeRequestLog {
  path: string;
  range: string | null;
}

interface MockS3 {
  url: string;
  requests: RangeRequestLog[];
  stop(): void;
}

/**
 * Start a loopback HTTP server mimicking an S3 bucket serving annex objects with HTTP Range
 * support (206 Partial Content). `objects` maps URL pathname (e.g. `/nm001283/objects/<key>`)
 * to bytes or a fixed HTTP error status.
 */
function startMockS3(objects: Record<string, Uint8Array | number>): MockS3 {
  const requests: RangeRequestLog[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      const range = req.headers.get("range");
      requests.push({ path: url.pathname, range });
      const entry = objects[url.pathname];
      if (entry === undefined) {
        return new Response("Not Found", { status: 404 });
      }
      if (typeof entry === "number") {
        return new Response(`Error ${entry}`, { status: entry });
      }
      if (range) {
        const match = /^bytes=(\d+)-(\d*)$/.exec(range);
        if (match) {
          const start = Number(match[1]);
          const end = match[2] ? Math.min(Number(match[2]), entry.length - 1) : entry.length - 1;
          if (start >= entry.length || start > end) {
            return new Response("Range Not Satisfiable", { status: 416 });
          }
          const slice = entry.subarray(start, end + 1);
          return new Response(slice, {
            status: 206,
            headers: {
              "Content-Range": `bytes ${start}-${end}/${entry.length}`,
              "Content-Length": String(slice.length),
            },
          });
        }
      }
      return new Response(entry, {
        status: 200,
        headers: { "Content-Length": String(entry.length) },
      });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    requests,
    stop: () => server.stop(true),
  };
}

/**
 * Commit a `remote.log` onto an orphan git-annex ref (`refs/heads/git-annex` by default, or
 * `refs/remotes/origin/git-annex` to simulate a fresh clone before `git annex init`).
 */
function writeAnnexRemoteLog(repo: Repo, remoteLog: string, ref = "refs/heads/git-annex"): void {
  const blobFile = join(tempDir("remote-log"), "remote.log");
  writeFileSync(blobFile, remoteLog);
  const blobOid = git(repo.dir, "hash-object", "-w", blobFile);
  const treeProc = Bun.spawnSync(["git", "-C", repo.dir, "mktree"], {
    stdin: Buffer.from(`100644 blob ${blobOid}\tremote.log\n`),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (treeProc.exitCode !== 0) {
    throw new Error(`mktree failed: ${treeProc.stderr.toString()}`);
  }
  const treeOid = treeProc.stdout.toString().trim();
  const commitOid = git(repo.dir, "commit-tree", treeOid, "-m", "annex remote.log");
  git(repo.dir, "update-ref", ref, commitOid);
}

function nemarS3RemoteLog(publicUrl: string, prefix = "nm001283/objects/"): string {
  return `11111111-1111-1111-1111-111111111111 autoenable=true bucket=nemar datacenter=us-east-2 encryption=none fileprefix=${prefix} name=nemar-s3 partsize=1GiB protocol=https publicurl=${publicUrl} signature=v4 type=S3 timestamp=1700000000.0s\n`;
}

afterAll(cleanScratch);

describe("parseAnnexS3Remote and annexS3ObjectUrl", () => {
  test("prefers nemar-s3 and ignores exporttree, encrypted, and chunked S3 remotes", () => {
    const log = [
      "aaaa-1 type=S3 bucket=openneuro.org datacenter=US encryption=none exporttree=yes fileprefix=ds000001/ name=s3-PUBLIC publicurl=https://s3.amazonaws.com/openneuro.org timestamp=100.0s",
      "bbbb-2 type=S3 bucket=enc-bucket datacenter=us-east-2 encryption=shared fileprefix=enc/ name=enc-s3 timestamp=100.0s",
      "cccc-3 type=S3 bucket=chunk-bucket datacenter=us-east-2 encryption=none chunk=1GiB fileprefix=ch/ name=chunk-s3 timestamp=100.0s",
      "dddd-4 type=S3 bucket=other-bucket datacenter=us-west-2 encryption=none fileprefix=other/ name=other-s3 timestamp=100.0s",
      "eeee-5 type=S3 bucket=nemar datacenter=us-east-2 encryption=none fileprefix=nm001283/objects/ name=nemar-s3 publicurl=https://nemar.s3.us-east-2.amazonaws.com timestamp=100.0s",
    ].join("\n");

    const remote = parseAnnexS3Remote(log);
    expect(remote).toEqual({
      name: "nemar-s3",
      bucket: "nemar",
      fileprefix: "nm001283/objects/",
      region: "us-east-2",
      publicUrl: "https://nemar.s3.us-east-2.amazonaws.com",
    });
  });

  test("uses the latest timestamp entry for a UUID", () => {
    const log = [
      "eeee-5 type=S3 bucket=old datacenter=us-east-1 encryption=none fileprefix=old/ name=nemar-s3 timestamp=100.0s",
      "eeee-5 type=S3 bucket=nemar datacenter=us-east-2 encryption=none fileprefix=nm001283/objects/ name=nemar-s3 timestamp=200.0s",
    ].join("\n");

    const remote = parseAnnexS3Remote(log);
    expect(remote?.bucket).toBe("nemar");
    expect(remote?.fileprefix).toBe("nm001283/objects/");
    expect(remote?.region).toBe("us-east-2");
  });

  test("builds object URLs from publicurl (with or without prefix), custom host, or AWS bucket", () => {
    const key = "SHA256E-s2000--abcd.edf";
    expect(
      annexS3ObjectUrl(
        {
          name: "nemar-s3",
          bucket: "nemar",
          fileprefix: "nm001283/objects/",
          region: "us-east-2",
          publicUrl: "https://nemar.s3.us-east-2.amazonaws.com",
        },
        key,
      ),
    ).toBe(`https://nemar.s3.us-east-2.amazonaws.com/nm001283/objects/${key}`);

    // Does not duplicate fileprefix if publicurl already ends with it
    expect(
      annexS3ObjectUrl(
        {
          name: "nemar-s3",
          bucket: "nemar",
          fileprefix: "nm001283/objects/",
          region: "us-east-2",
          publicUrl: "https://nemar.s3.us-east-2.amazonaws.com/nm001283/objects/",
        },
        key,
      ),
    ).toBe(`https://nemar.s3.us-east-2.amazonaws.com/nm001283/objects/${key}`);

    // Path-style custom host
    expect(
      annexS3ObjectUrl(
        {
          name: "nemar-s3",
          bucket: "nemar",
          fileprefix: "nm001283/objects/",
          region: "us-east-2",
          host: "127.0.0.1",
          port: "9000",
          protocol: "http",
          requestStyle: "path",
        },
        key,
      ),
    ).toBe(`http://127.0.0.1:9000/nemar/nm001283/objects/${key}`);

    // Standard AWS virtual-host URL when publicurl and host are absent
    expect(
      annexS3ObjectUrl(
        {
          name: "nemar-s3",
          bucket: "nemar",
          fileprefix: "nm001283/objects/",
          region: "us-east-2",
        },
        key,
      ),
    ).toBe(`https://nemar.s3.us-east-2.amazonaws.com/nm001283/objects/${key}`);
  });
});

describe("dataset screen --committed S3 range-read header fallback", () => {
  test("reads clean unmaterialized annex recording headers via HTTP Range requests", async () => {
    const repo = new Repo("s3-clean");
    const bytes = recording(CLEAN);
    repo.file("dataset_description.json", DESCRIPTION);
    const key = repo.annexLink(EDF_1, bytes, { content: false });
    repo.commit("annexed clean");

    const s3 = startMockS3({ [`/nm001283/objects/${key}`]: bytes });
    try {
      writeAnnexRemoteLog(repo, nemarS3RemoteLog(s3.url));

      const screen = await screenLocalDataset(repo.dir, { committed: true });
      const scan = screen.report.scan;
      expect(scan?.status).toBe("clean");
      expect(scan?.incomplete).toBe(false);
      expect(scan?.incomplete_reasons).toEqual([]);
      expect(scan?.read_by_format?.edf).toEqual({ files: 1, read: 1, partial: 0, failed: 0 });
      expect(exitCodeFor(screen.status)).toBe(0);
      expect(screen.remoteReads).toBe(1);

      // Verify HTTP Range request was used for header bytes only (not the full 2000-byte file)
      expect(s3.requests.length).toBeGreaterThan(0);
      expect(s3.requests[0]?.path).toBe(`/nm001283/objects/${key}`);
      expect(s3.requests[0]?.range).toMatch(/^bytes=0-\d+$/);

      const rendered = renderLocalScreen(screen);
      expect(rendered.head[0]).toContain("Read 1 unmaterialized annex object from S3");
      expect(rendered.head[0]).not.toContain("Nothing was sent");
    } finally {
      s3.stop();
    }
  });

  test("flags identifier hits in unmaterialized annex recording headers read from S3", async () => {
    const repo = new Repo("s3-hit");
    const bytes = recording(named(1));
    repo.file("dataset_description.json", DESCRIPTION);
    const key = repo.annexPointer(EDF_1, bytes, { content: false });
    repo.commit("annexed hit");

    const s3 = startMockS3({ [`/nm001283/objects/${key}`]: bytes });
    try {
      writeAnnexRemoteLog(repo, nemarS3RemoteLog(s3.url));

      const screen = await screenLocalDataset(repo.dir, { committed: true });
      const scan = screen.report.scan;
      expect(scan?.status).toBe("direct-identifiers");
      expect(scan?.incomplete).toBe(false);
      expect(scan?.findings_by_kind?.["edf-patient-name"]).toBe(1);
      expect(scan?.read_by_format?.edf).toEqual({ files: 1, read: 1, partial: 0, failed: 0 });
      expect(exitCodeFor(screen.status)).toBe(3);
      expect(screen.remoteReads).toBe(1);

      const text = [...renderLocalScreen(screen).head, ...renderLocalScreen(screen).body].join(
        "\n",
      );
      expect(text).not.toContain(NAME);
    } finally {
      s3.stop();
    }
  });

  test("reads local annex objects from disk and falls back to S3 only for unmaterialized ones", async () => {
    const repo = new Repo("s3-mixed");
    const localBytes = recording(CLEAN);
    const remoteBytes = recording("P02 M X X");
    repo.file("dataset_description.json", DESCRIPTION);
    const localKey = repo.annexLink(EDF_1, localBytes, { content: true });
    const remoteKey = repo.annexLink(EDF_2, remoteBytes, { content: false });
    expect(remoteKey).not.toBe(localKey);
    repo.commit("mixed");

    const s3 = startMockS3({
      [`/nm001283/objects/${localKey}`]: localBytes,
      [`/nm001283/objects/${remoteKey}`]: remoteBytes,
    });
    try {
      writeAnnexRemoteLog(repo, nemarS3RemoteLog(s3.url));

      const screen = await screenLocalDataset(repo.dir, { committed: true });
      expect(screen.status).toBe("clean");
      expect(screen.report.scan?.read_by_format?.edf).toEqual({
        files: 2,
        read: 2,
        partial: 0,
        failed: 0,
      });
      expect(screen.remoteReads).toBe(1);
      expect(s3.requests.every((r) => r.path === `/nm001283/objects/${remoteKey}`)).toBe(true);
    } finally {
      s3.stop();
    }
  });

  test("discovers remote.log from refs/remotes/origin/git-annex when refs/heads/git-annex is absent", async () => {
    const repo = new Repo("s3-origin-ref");
    const bytes = recording(CLEAN);
    repo.file("dataset_description.json", DESCRIPTION);
    const key = repo.annexLink(EDF_1, bytes, { content: false });
    repo.commit("annexed");

    const s3 = startMockS3({ [`/nm001283/objects/${key}`]: bytes });
    try {
      writeAnnexRemoteLog(repo, nemarS3RemoteLog(s3.url), "refs/remotes/origin/git-annex");
      const discovered = await discoverAnnexS3Remote(repo.dir);
      expect(discovered?.name).toBe("nemar-s3");

      const screen = await screenLocalDataset(repo.dir, { committed: true });
      expect(screen.status).toBe("clean");
      expect(screen.remoteReads).toBe(1);
    } finally {
      s3.stop();
    }
  });

  test("screens superseded unmaterialized annex recordings from S3 and treats 404 as superseded-absent", async () => {
    const oldBytes = recording(named(1));
    const newBytes = recording(CLEAN);

    // Case 1: superseded object still on S3 -> flagged as direct-identifiers
    const repoFlagged = new Repo("s3-superseded-hit");
    repoFlagged.file("dataset_description.json", DESCRIPTION);
    const oldKey = repoFlagged.annexLink(EDF_1, oldBytes, { content: false });
    repoFlagged.commit("before");
    repoFlagged.remove(EDF_1);
    const newKey = repoFlagged.annexLink(EDF_1, newBytes, { content: false });
    repoFlagged.commit("fixed");

    const s3Present = startMockS3({
      [`/nm001283/objects/${oldKey}`]: oldBytes,
      [`/nm001283/objects/${newKey}`]: newBytes,
    });
    try {
      writeAnnexRemoteLog(repoFlagged, nemarS3RemoteLog(s3Present.url));
      const screen = await screenLocalDataset(repoFlagged.dir, { committed: true });
      expect(screen.status).toBe("direct-identifiers");
      expect(screen.supersededNotRead).toBe(0);
      expect(screen.remoteReads).toBe(2);
    } finally {
      s3Present.stop();
    }

    // Case 2: superseded object deleted from S3 (404) -> clean, matches server semantics
    const repoGone = new Repo("s3-superseded-404");
    repoGone.file("dataset_description.json", DESCRIPTION);
    repoGone.annexLink(EDF_1, oldBytes, { content: false });
    repoGone.commit("before");
    repoGone.remove(EDF_1);
    const cleanKey = repoGone.annexLink(EDF_1, newBytes, { content: false });
    repoGone.commit("fixed");

    const s3Gone = startMockS3({
      [`/nm001283/objects/${cleanKey}`]: newBytes,
    });
    try {
      writeAnnexRemoteLog(repoGone, nemarS3RemoteLog(s3Gone.url));
      const screen = await screenLocalDataset(repoGone.dir, { committed: true });
      expect(screen.status).toBe("clean");
      expect(screen.report.scan?.incomplete).toBe(false);
      expect(screen.supersededNotRead).toBe(0);
    } finally {
      s3Gone.stop();
    }
  });

  test("fails closed when S3 returns 403, 404, or 503 for an unmaterialized tree recording", async () => {
    for (const status of [403, 404, 503] as const) {
      const repo = new Repo(`s3-http-${status}`);
      const bytes = recording(CLEAN);
      repo.file("dataset_description.json", DESCRIPTION);
      const key = repo.annexLink(EDF_1, bytes, { content: false });
      repo.commit("annexed");

      const s3 = startMockS3({ [`/nm001283/objects/${key}`]: status });
      try {
        writeAnnexRemoteLog(repo, nemarS3RemoteLog(s3.url));

        const screen = await screenLocalDataset(repo.dir, { committed: true });
        const scan = screen.report.scan;
        expect(scan?.status).toBe("unchecked");
        expect(scan?.incomplete).toBe(true);
        expect(scan?.read_by_format?.edf).toEqual({ files: 1, read: 0, partial: 0, failed: 1 });
        expect(scan?.read_failures?.[`edf/http-${status}`]).toBe(1);
        expect(exitCodeFor(screen.status)).toBe(2);
      } finally {
        s3.stop();
      }
    }
  });

  test("fails closed when S3 endpoint is unreachable (connection refused)", async () => {
    const repo = new Repo("s3-unreachable");
    const bytes = recording(CLEAN);
    repo.file("dataset_description.json", DESCRIPTION);
    repo.annexLink(EDF_1, bytes, { content: false });
    repo.commit("annexed");

    // Grab an unused loopback port by starting and immediately stopping a server
    const closed = startMockS3({});
    const deadUrl = closed.url;
    closed.stop();

    writeAnnexRemoteLog(repo, nemarS3RemoteLog(deadUrl));

    const screen = await screenLocalDataset(repo.dir, { committed: true });
    const scan = screen.report.scan;
    expect(scan?.status).toBe("unchecked");
    expect(scan?.incomplete).toBe(true);
    expect(scan?.read_by_format?.edf).toEqual({ files: 1, read: 0, partial: 0, failed: 1 });
    expect(scan?.read_failures?.["edf/network"]).toBe(1);
    expect(exitCodeFor(screen.status)).toBe(2);
  });

  test("throws LocalScreenError('s3-unreachable') when S3 failure streak trips the breaker", async () => {
    const repo = new Repo("s3-breaker");
    repo.file("dataset_description.json", DESCRIPTION);
    for (let i = 1; i <= 30; i++) {
      const sub = String(i).padStart(2, "0");
      repo.annexLink(`sub-${sub}/eeg/sub-${sub}_task-rest_eeg.edf`, recording(`P${sub} F X X`), {
        content: false,
      });
    }
    repo.commit("many annexed");

    const error = await screenLocalDataset(repo.dir, {
      committed: true,
      readRemoteAnnex: async () => {
        throw new ReadFailure("network", { retryable: true });
      },
    }).then(
      () => null,
      (e) => e,
    );
    expect(error).toBeInstanceOf(LocalScreenError);
    expect((error as LocalScreenError).code).toBe("s3-unreachable");
    expect(localErrorSentence(error)).toBe(LOCAL_COPY.errors["s3-unreachable"]);
  });

  test("working-tree mode (committed: false) does not contact S3 even when remote.log exists", async () => {
    const repo = new Repo("s3-working-tree");
    const bytes = recording(CLEAN);
    repo.file("dataset_description.json", DESCRIPTION);
    const key = repo.annexLink(EDF_1, bytes, { content: false });
    repo.commit("annexed");

    const s3 = startMockS3({ [`/nm001283/objects/${key}`]: bytes });
    try {
      writeAnnexRemoteLog(repo, nemarS3RemoteLog(s3.url));

      const screen = await screenLocalDataset(repo.dir, { committed: false });
      expect(s3.requests).toEqual([]);
      expect(screen.status).toBe("unchecked");
      expect(screen.report.scan?.incomplete_reasons).toContain("content-absent");
      expect(screen.remoteReads).toBe(0);
    } finally {
      s3.stop();
    }
  });
});
