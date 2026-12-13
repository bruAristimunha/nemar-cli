/**
 * Real HTTP through the transport entry point in a child process. No replaced fetch or clock.
 * Synthetic refusal responses are needed to exercise Retry-After boundaries deterministically.
 */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { startIsolatedCli } from "./helpers/isolated-cli";

async function exercise(
  header: string | null,
  options: {
    method?: string;
    always?: boolean;
    credentials?: boolean;
    approval?: boolean;
    optedOut?: boolean;
    status?: number;
  } = {},
) {
  let attempts = 0;
  const cli = startIsolatedCli(() => {
    attempts++;
    if (attempts > 1 && !options.always) return Response.json({ ok: true });
    return Response.json(
      { error: "Rate limit exceeded" },
      {
        status: options.status ?? 429,
        headers: header === null ? {} : { "Retry-After": header },
      },
    );
  });
  try {
    const module = join(
      import.meta.dir,
      "../src/lib/api",
      options.credentials ? "data.ts" : options.approval ? "publish.ts" : "client.ts",
    );
    const expression = options.credentials
      ? 'requestUploadCredentials("nm099999")'
      : options.approval
        ? 'approvePublication("nm099999")'
        : `request("/test", { method: ${JSON.stringify(options.method ?? "GET")}, retryTransient: ${!options.optedOut},
          body: ${options.method === "POST" ? 'JSON.stringify({ value: "unchanged" })' : "undefined"} })`;
    const source = `import { ${options.credentials ? "requestUploadCredentials" : options.approval ? "approvePublication" : "request"} } from ${JSON.stringify(module)};
      try { console.log(JSON.stringify(await ${expression})); }
      catch (e) { console.error(e.message); process.exitCode = 1; }`;
    const proc = Bun.spawn([process.execPath, "-e", source], {
      env: cli.env({ NEMAR_APPROVE_RETRY_DELAY_MS: "0" }),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, exitCode, attempts, requests: [...cli.requests] };
  } finally {
    cli.stop();
  }
}

test.each(["0", "1", "30"])(
  "429 retries after %s seconds",
  async (header) => {
    const started = Date.now();
    const r = await exercise(header);
    expect(r.exitCode, r.stderr).toBe(0);
    expect(r.attempts).toBe(2);
    expect(r.stderr).toContain(`retrying in ${header} s`);
    expect(Date.now() - started).toBeGreaterThanOrEqual(Number(header) * 1000);
  },
  40_000,
);

test.each(["31", "3600"])(
  "429 refuses immediately and prints a %s second wait",
  async (header) => {
    const started = Date.now();
    const r = await exercise(header);
    expect(r.exitCode).toBe(1);
    expect(r.attempts).toBe(1);
    expect(r.stderr).toContain(`retry after ${header} s`);
    expect(Date.now() - started).toBeLessThan(10_000);
  },
  15_000,
);

test.each([null, "", "invalid", "-1", "0.5", "Wed, 21 Oct 2030 07:28:00 GMT"])(
  "429 does not invent a wait for %s",
  async (header) => {
    const r = await exercise(header);
    expect(r.exitCode).toBe(1);
    expect(r.attempts).toBe(1);
    expect(r.stderr).not.toContain("retrying");
  },
);

test("429 retries a refused write with the identical body", async () => {
  const r = await exercise("0", { method: "POST" });
  expect(r.exitCode, r.stderr).toBe(0);
  expect(r.attempts).toBe(2);
  expect(r.requests.map((r) => [r.method, r.body])).toEqual([
    ["POST", { value: "unchanged" }],
    ["POST", { value: "unchanged" }],
  ]);
});

test("429 stops after two retries", async () => {
  const r = await exercise("0", { always: true });
  expect(r.exitCode).toBe(1);
  expect(r.attempts).toBe(3);
  expect(r.stderr).toContain("retry after 0 s");
});

test("429 respects a caller's retry opt-out", async () => {
  const r = await exercise("0", { optedOut: true });
  expect(r.exitCode).toBe(1);
  expect(r.attempts).toBe(1);
});

test("upload credentials keep their own retry ladder", async () => {
  const r = await exercise("0", { credentials: true });
  expect(r.exitCode).toBe(1);
  expect(r.attempts).toBe(1);
  expect(r.requests[0]?.path).toBe("/datasets/nm099999/upload-credentials");
});

test("503 still never repeats a write", async () => {
  const r = await exercise("0", { method: "POST", status: 503 });
  expect(r.exitCode).toBe(1);
  expect(r.attempts).toBe(1);
});

test("publication approval keeps its resume-aware retry ladder", async () => {
  const r = await exercise("0", { approval: true });
  expect(r.exitCode, r.stderr).toBe(0);
  expect(r.attempts).toBe(2);
  expect(r.requests.map((r) => r.body?.resume)).toEqual([false, true]);
  expect(r.stderr).not.toContain("retrying in");
});
