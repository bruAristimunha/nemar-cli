/** CI TIER: process. Spawns the CLI against a loopback HTTP server. */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_URL_OVERRIDE_ENV } from "../src/lib/api/client";

const CLI = join(import.meta.dir, "../src/index.ts");

for (const version of ["1.0.0", "v1.0"]) {
  test(`content-recovery refuses --version ${version} on stderr before recovery`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "nemar-content-recovery-cli-"));
    const requests: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const { pathname, search } = new URL(req.url);
        const request = `${req.method} ${pathname}${search}`;
        requests.push(request);
        if (request === "GET /notices") return Response.json({ notices: [] });
        return new Response(null, { status: 404 });
      },
    });
    try {
      writeFileSync(
        join(dir, "config.json"),
        JSON.stringify({
          activeAccount: "local",
          accounts: { local: { apiKey: "nm_local-content-recovery-test" } },
        }),
      );
      const proc = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          "run",
          CLI,
          "admin",
          "rework",
          "annex",
          "content-recovery",
          "nm000490",
          "--version",
          version,
        ],
        {
          cwd: dir,
          env: {
            HOME: dir,
            TMPDIR: dir,
            NEMAR_CONFIG_DIR: dir,
            NEMAR_NO_UPDATE_CHECK: "1",
            NO_COLOR: "1",
            [API_URL_OVERRIDE_ENV]: server.url.origin,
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
      expect(exit).toBe(1);
      expect(stdout).toBe("");
      expect(stderr).toContain("--version must be a canonical release tag such as v1.0.0.");
      expect(requests).toEqual(["GET /notices"]);
    } finally {
      await server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
