/**
 * The install docs (#1449): `bun install -g nemar-cli` can leave the `nemar` command without its
 * executable bit on some Bun versions (the reporter hit it on two machines), and the README must
 * say so and give the one-line fix. The published tarball itself ships `dist/index.js` without the
 * bit (the build rewrote the file through `sed` and `mv`, which drops the mode); observed on Bun 1.4.4:
 * `bun install -g` sets the bit at link time, so the missing bit never showed there. The build now restores it, the last test
 * builds and checks the mode, and the README keeps the workaround for older Bun versions.
 *
 * CI TIER: process. The last test runs `bun run build`, which spawns Bun and writes `dist/`.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

const README = readFileSync(join(import.meta.dir, "..", "README.md"), "utf8");

const section = (heading: string): string => {
  const start = README.indexOf(heading);
  if (start === -1) return "";
  const rest = README.slice(start + heading.length);
  const next = rest.search(/\n#{2,3} /);
  return next === -1 ? rest : rest.slice(0, next);
};

describe("README install docs (#1449)", () => {
  const installIssues = section("### Installation Issues");

  test("Troubleshooting has an Installation Issues section", () => {
    expect(installIssues).not.toBe("");
  });

  test("it names the permission-denied symptom and the chmod fix", () => {
    expect(installIssues).toContain("permission denied");
    expect(installIssues).toContain('chmod +x "$(bun pm bin -g)/nemar"');
  });

  test("the Installation section points at it", () => {
    const install = section("\n## Installation\n");
    expect(install).toContain("bun install -g nemar-cli");
    expect(install).toContain("(#installation-issues)");
  });
});

describe("build output (#1449)", () => {
  test("bun run build leaves the dist/index.js bin entry executable", () => {
    const root = join(import.meta.dir, "..");
    const dist = join(root, "dist");
    const hadDist = existsSync(dist);
    try {
      const built = Bun.spawnSync(["bun", "run", "build"], {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(built.exitCode).toBe(0);
      for (const bin of ["index.js", "git-annex-remote-nemar.js"]) {
        expect(statSync(join(dist, bin)).mode & 0o777).toBe(0o755);
      }
      expect(readFileSync(join(dist, "index.js"), "utf8").startsWith("#!/usr/bin/env bun\n")).toBe(
        true,
      );
    } finally {
      if (!hadDist) rmSync(dist, { recursive: true, force: true });
    }
  }, 60_000);
});
