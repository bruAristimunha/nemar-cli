/** CI TIER: process. The CLI reads the ledger over HTTP from a loopback server. */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_URL_OVERRIDE_ENV } from "../src/lib/api/client";

const CLI = join(import.meta.dir, "../src/index.ts");
const KEY = "nm_local-heartbeats-test";
const LAST_OK = "2026-11-28 03:00:00";
const LEDGER = {
  generated_at: "2026-11-29T04:00:00.000Z",
  jobs: [
    { id: "tick-daily", status: "late", row: { last_ok_at: LAST_OK, last_outcome: "ok" } },
    {
      id: "tick-30m",
      status: "failing",
      row: { last_ok_at: "2026-11-29 03:30:00", last_outcome: "failed" },
    },
    {
      id: "tick-mesh",
      status: "on_time",
      row: { last_ok_at: "2026-11-29 03:20:00", last_outcome: "ok" },
    },
    { id: "tick-import-release", status: "unreadable", row: null },
  ],
  ticks: [
    {
      cron: "*/30 * * * *",
      started_at: "2026-11-29 04:00:00",
      d1_calls: null,
      d1_statements: null,
    },
    { cron: "0 3 * * *", started_at: "2026-11-29 03:00:00", d1_calls: 21, d1_statements: 34 },
    { cron: "20 3 * * *", started_at: "2026-11-29 03:20:00", d1_calls: 0, d1_statements: 0 },
  ],
  credentials: [
    {
      label: "private-fixture",
      source: "ci",
      state: "expiring",
      expires_at: "2026-12-10 00:00:00",
      checked_at: "2026-11-29 03:00:00",
    },
  ],
  credential_counts: { ok: 0, expiring: 1, expired: 0, rejected: 0, no_expiry: 0 },
  future_field: { keep: true },
};

async function invokeHeartbeats(
  args: string[],
  {
    ledger = LEDGER,
    response,
    offline = false,
    config = { activeAccount: "local", accounts: { local: { apiKey: KEY } } },
  }: {
    ledger?: Record<string, unknown>;
    response?: { status: number; error: string };
    offline?: boolean;
    config?: Record<string, unknown>;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "nemar-heartbeats-cli-"));
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (req.method !== "GET") return new Response(null, { status: 405 });
      if (url.pathname === "/notices") return Response.json({ notices: [] });
      if (url.pathname !== "/admin/heartbeats" || url.search) {
        return new Response(null, { status: 404 });
      }
      if (req.headers.get("authorization") !== `Bearer ${KEY}`) {
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      }
      if (response) {
        return Response.json({ error: response.error }, { status: response.status });
      }
      return Response.json(ledger);
    },
  });
  try {
    const apiUrl = server.url.origin;
    if (offline) await server.stop(true);
    writeFileSync(join(dir, "config.json"), JSON.stringify(config));
    const proc = Bun.spawn(
      [process.execPath, "--no-env-file", "run", CLI, "admin", "heartbeats", "list", ...args],
      {
        env: {
          HOME: dir,
          TMPDIR: dir,
          NEMAR_CONFIG_DIR: dir,
          NEMAR_NO_UPDATE_CHECK: "1",
          NO_COLOR: "1",
          [API_URL_OVERRIDE_ENV]: apiUrl,
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [exit, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { exit, stdout, stderr };
  } finally {
    await server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}

async function readLedger(args: string[], ledger?: Record<string, unknown>) {
  const { exit, stdout, stderr } = await invokeHeartbeats(args, { ledger });
  expect([exit, stderr]).toEqual([0, ""]);
  return stdout;
}

test("prints job status, tick readings and credential counts", async () => {
  const output = await readLedger([]);
  expect(output).toContain("Jobs (UTC)");
  expect(output).toContain(`tick-daily  late  last ok: ${LAST_OK}  last outcome: ok`);
  expect(output).toContain("tick-30m  failing  last ok: 2026-11-29 03:30:00  last outcome: failed");
  expect(output).toContain("tick-import-release  unreadable  last ok: never  last outcome: none");
  expect(output).toContain("Recent ticks (UTC)");
  expect(output).toContain("2026-11-29 03:00:00  0 3 * * *  D1 calls: 21  D1 statements: 34");
  expect(output).toContain("D1 calls: unknown  D1 statements: unknown");
  expect(output).toContain("D1 calls: 0  D1 statements: 0");
  expect(output).toContain("Credential states\n  ok: 0\n  expiring: 1");
  expect(output).not.toContain("private-fixture");
});

test("prints the pull time only for GitHub jobs", async () => {
  const pullTime = "2026-12-10 12:00:00";
  const row = { last_ok_at: "2026-12-10 11:50:00", last_outcome: "ok", updated_at: pullTime };
  const output = await readLedger([], {
    ...LEDGER,
    jobs: [
      { id: "health-monitor", source: "github", status: "on_time", row },
      { id: "nightly-tests", source: "github", status: "unreadable", row: null },
      { id: "tick-30m", source: "worker", status: "late", row },
    ],
  });
  expect(output.split("\n").filter((line) => line.includes("pulled:"))).toEqual([
    `  health-monitor  on_time  last ok: ${row.last_ok_at}  last outcome: ok  pulled: ${pullTime}`,
    "  nightly-tests  unreadable  last ok: never  last outcome: none  pulled: never",
  ]);
});

test("--late shows jobs that are late, failing or never reported", async () => {
  const output = await readLedger(["--late"]);
  expect(output).toContain("tick-daily");
  expect(output).toContain("tick-30m");
  expect(output).not.toContain("tick-mesh");
  expect(output).toContain("tick-import-release  unreadable");
  expect(output).toContain("Recent ticks");
  expect(output).toContain("Credential states");
});

test("explains empty sections when every job is on time and no ticks or credentials exist", async () => {
  const output = await readLedger(["--late"], {
    ...LEDGER,
    jobs: LEDGER.jobs.filter(({ status }) => status === "on_time"),
    ticks: [],
    credentials: [],
    credential_counts: { ok: 0, expiring: 0, expired: 0, rejected: 0, no_expiry: 0 },
  });
  expect(output).toContain("No late, failing or never reported jobs.");
  expect(output).toContain("No tick runs recorded.");
  expect(output).toContain("No credential states recorded.");
});

test("--json passes through the full response, including with --late", async () => {
  for (const args of [["--json"], ["--json", "--late"]]) {
    expect(JSON.parse(await readLedger(args))).toEqual(LEDGER);
  }
});

test("counts credential rows when an older Worker omits the summary", async () => {
  const output = await readLedger([], {
    ...LEDGER,
    credential_counts: undefined,
    credentials: [...LEDGER.credentials, { ...LEDGER.credentials[0], label: "another-fixture" }],
  });
  expect(output.trimEnd().split("\n\n").at(-1)).toBe(
    "Credential states\n  ok: 0\n  expiring: 2\n  expired: 0\n  rejected: 0\n  no_expiry: 0",
  );
});

const failures = [
  {
    name: "HTTP 401",
    options: { response: { status: 401, error: "Unauthorized" } },
    message: "Unauthorized",
  },
  {
    name: "HTTP 503",
    options: { response: { status: 503, error: "Service unavailable" } },
    message: "Service unavailable",
  },
  {
    name: "a network failure",
    options: { offline: true },
    message: "Network error: Could not connect",
  },
  {
    name: "a config without an API key",
    options: { config: {} },
    message: "Run 'nemar auth login' first",
  },
];

for (const { name, options, message } of failures) {
  test(`reports ${name} on stderr in both modes`, async () => {
    for (const args of [[], ["--json"]]) {
      const { exit, stdout, stderr } = await invokeHeartbeats(args, options);
      expect(exit).toBe(1);
      expect(stdout).toBe("");
      expect(stderr).toContain(message);
      expect(stderr).not.toMatch(/^\s+at\s+\S/m);
    }
  });
}
