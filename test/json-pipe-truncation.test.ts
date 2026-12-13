/**
 * Regression test for #2879: CLI JSON output must not truncate
 * at 64 KiB when stdout is a pipe.
 *
 * Spawns real CLI child processes writing >1 MiB JSON through a real OS
 * pipe against a local Bun.serve({ port: 0 }) server (NO MOCKS).
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("shared JSON writer over a pipe (#2879)", () => {
  for (const command of [
    ["dataset", "list", "-n", "200"],
    ["dataset", "status", "nm099999"],
    ["dataset", "search", "eeg", "--limit", "200"],
  ])
    test(`${command.join(" ")} writes a complete document over 200 KiB`, async () => {
      const datasets = Array.from({ length: 200 }, (_, i) => ({
        id: `nm${String(1000 + i).padStart(6, "0")}`,
        name: `Dataset ${i} `.repeat(10),
        description: "A".repeat(8000),
        modality: "eeg",
        status: "active",
        visibility: "private",
        subjects_count: 10,
        size_bytes: 1024,
        created_at: "2025-01-01T00:00:00Z",
      }));

      const server = Bun.serve({
        port: 0,
        fetch(request) {
          if (new URL(request.url).pathname === "/notices") return Response.json({ notices: [] });
          if (new URL(request.url).pathname === "/datasets/search")
            return Response.json({ results: datasets, count: 200 });
          if (new URL(request.url).pathname === "/datasets/nm099999") {
            return Response.json({
              dataset: { ...datasets[0], description: "A".repeat(2 * 1024 * 1024) },
            });
          }
          return Response.json({ datasets, total_count: 200, count: 200, query: "eeg" });
        },
      });

      try {
        const cfgDir = mkdtempSync(join(tmpdir(), "nemar-2879-"));
        tempDirs.push(cfgDir);
        writeFileSync(
          join(cfgDir, "config.json"),
          JSON.stringify({
            version: 2,
            activeAccount: "test",
            accounts: { test: { apiUrl: `http://127.0.0.1:${server.port}` } },
          }),
        );

        const proc = Bun.spawn([process.execPath, "run", "src/index.ts", ...command, "--json"], {
          cwd: join(import.meta.dir, ".."),
          env: {
            PATH: process.env.PATH ?? "",
            HOME: cfgDir,
            NEMAR_CONFIG_DIR: cfgDir,
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        // A slow downstream reader must not change the result or allow an early exit.
        await Bun.sleep(1000);
        const [stdout, stderr] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ]);
        const exitCode = await proc.exited;

        expect(exitCode, stderr + stdout.slice(0, 200)).toBe(0);
        expect(stdout.length).toBeGreaterThan(200 * 1024);
        const parsed = JSON.parse(stdout) as { datasets: unknown[] };
        if (command[1] === "status") {
          expect((parsed as unknown as { description: string }).description).toBe(
            "A".repeat(2 * 1024 * 1024),
          );
        } else if (command[1] === "search")
          expect((parsed as unknown as { results: unknown[] }).results).toHaveLength(200);
        else expect(parsed.datasets).toEqual(datasets);
      } finally {
        server.stop();
      }
    }, 30_000);
  for (const serialized of [false, true])
    test(`a caller can exit nonzero after writing (serialized: ${serialized})`, async () => {
      const proc = Bun.spawn(
        [
          process.execPath,
          "-e",
          serialized
            ? 'import { writeJsonText } from "./src/lib/json-output.ts"; await writeJsonText(JSON.stringify({value: "x".repeat(2 * 1024 * 1024)}) + "\\n"); process.exit(2);'
            : 'import { writeJson } from "./src/lib/json-output.ts"; await writeJson({value: "x".repeat(2 * 1024 * 1024)}); process.exit(2);',
        ],
        { cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" },
      );
      await Bun.sleep(1000);
      const stdout = await new Response(proc.stdout).text();
      expect(await proc.exited).toBe(2);
      expect(JSON.parse(stdout).value).toBe("x".repeat(2 * 1024 * 1024));
    });
});
