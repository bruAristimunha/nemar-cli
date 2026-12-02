// The API Worker as it would be deployed, for the tests that run it in workerd
// through Miniflare (`private-site-rpc-entry.test.ts`, `site-binding-identity.test.ts`).
//
// Moved out of the first of those when the second needed the same two functions;
// it is the bundler a real deploy uses, so a test that runs the result is
// testing the Worker rather than a stand-in for it.

import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BACKEND = join(import.meta.dir, "../..");

/** The compatibility settings the deployed Worker runs under, read from its
 *  own config so a test cannot drift onto different ones. */
export function wranglerCompatibility(): { date: string; flags: string[] } {
  const toml = readFileSync(join(BACKEND, "wrangler-sccn.toml"), "utf-8");
  const date = /^compatibility_date\s*=\s*"([^"]+)"/m.exec(toml)?.[1];
  const flags = /^compatibility_flags\s*=\s*\[([^\]]*)\]/m.exec(toml)?.[1];
  if (!date || flags === undefined)
    throw new Error("wrangler-sccn.toml: no compatibility settings");
  return { date, flags: [...flags.matchAll(/"([^"]+)"/g)].map((m) => m[1] as string) };
}

/** A module of the deployed Worker, in the shape Miniflare's `modules` option takes. */
export type WorkerModule =
  | { type: "ESModule"; path: string; contents: string }
  | { type: "Text"; path: string; contents: string }
  | { type: "Data" | "CompiledWasm"; path: string; contents: Uint8Array };

/** Wrangler's default module rules, by extension: what a deploy uploads beside `worker.js`. */
function moduleTypeOf(name: string): "Text" | "Data" | "CompiledWasm" | null {
  if (/\.(?:txt|html|sql)$/.test(name)) return "Text";
  if (/\.bin$/.test(name)) return "Data";
  if (/\.wasm$/.test(name)) return "CompiledWasm";
  return null;
}

/**
 * The Worker as it would be deployed: `wrangler deploy --dry-run --outdir`
 * bundles `main` from `wrangler-sccn.toml` with the same bundler and settings
 * a real deploy uses, and stops before uploading. No credentials are needed.
 *
 * Every module the deploy uploads, not only `worker.js`: a text-module import
 * (`shared/standard-edits/license.ts` imports the vendored license texts) is
 * emitted as its own file that `worker.js` imports by name, and workerd refuses
 * to start without it ("No such module"). A file the bundle names whose type
 * wrangler's default rules do not give fails here rather than in workerd.
 */
export function bundleWorkerModules(): WorkerModule[] {
  const outdir = mkdtempSync(join(tmpdir(), "nemar-worker-bundle-"));
  try {
    const run = Bun.spawnSync(
      [
        join(BACKEND, "node_modules/.bin/wrangler"),
        "deploy",
        "--dry-run",
        "-c",
        "wrangler-sccn.toml",
        "--outdir",
        outdir,
      ],
      { cwd: BACKEND, stdout: "pipe", stderr: "pipe", env: { ...process.env, CI: "1" } },
    );
    if (run.exitCode !== 0) {
      throw new Error(`wrangler dry-run failed: ${run.stderr.toString()}${run.stdout.toString()}`);
    }
    const worker = readFileSync(join(outdir, "worker.js"), "utf-8");
    const modules: WorkerModule[] = [{ type: "ESModule", path: "worker.js", contents: worker }];
    for (const name of readdirSync(outdir).sort()) {
      if (name === "worker.js" || !worker.includes(`"./${name}"`)) continue;
      const type = moduleTypeOf(name);
      if (type === null) throw new Error(`the bundle imports ${name}, of no known module type`);
      const path = join(outdir, name);
      modules.push(
        type === "Text"
          ? { type, path: name, contents: readFileSync(path, "utf-8") }
          : { type, path: name, contents: new Uint8Array(readFileSync(path)) },
      );
    }
    return modules;
  } finally {
    rmSync(outdir, { recursive: true, force: true });
  }
}
