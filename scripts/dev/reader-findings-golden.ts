import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  READERS,
  type ReaderId,
  bufferSource,
  cachedSource,
  limitsFor,
  readerFor,
} from "../../shared/identifier-readers";
import { nameDigests } from "../../shared/identifier-scan";

const DEFAULT_FIXTURES = join(import.meta.dir, "../../test/fixtures");
export const GOLDEN_PATH = join(DEFAULT_FIXTURES, "reader-findings.json");

export interface ReaderGoldenEntry {
  version: string;
  files: string[];
  digest: string;
}

function trackedPaths(fixtures: string): string[] {
  const git = Bun.which("git");
  if (!git) throw new Error("git is required to list tracked reader fixtures");
  const result = Bun.spawnSync([git, "ls-files", "-z", "--", "."], {
    cwd: fixtures,
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
  });
  if (result.exitCode !== 0) {
    throw new Error(`cannot list tracked reader fixtures: ${result.stderr.toString().trim()}`);
  }
  return [...new Set(result.stdout.toString().split("\0").filter(Boolean))].sort();
}

export async function readerFindingsGolden(
  fixtures = DEFAULT_FIXTURES,
): Promise<Map<ReaderId, ReaderGoldenEntry>> {
  const paths = trackedPaths(fixtures).map((path) => ({ path, reader: readerFor(path) }));
  const entries = new Map<ReaderId, ReaderGoldenEntry>();
  for (const reader of READERS) {
    const files = paths.filter((file) => file.reader === reader).map((file) => file.path);
    const results = [];
    for (const path of files) {
      const bytes = await Bun.file(join(fixtures, path)).bytes();
      const limits = limitsFor(reader, path);
      const { coverage, incomplete, notes, needs, findings } = await reader.scan(
        cachedSource(bufferSource(bytes), limits),
        path,
        limits,
      );
      const sortedFindings = findings.map((f) => ({
        kind: f.kind,
        severity: f.severity,
        field: f.field,
        shape: f.shape,
        count: f.count,
        named: nameDigests.has(f),
      }));
      sortedFindings.sort((a, b) => {
        const left = JSON.stringify(a);
        const right = JSON.stringify(b);
        return left < right ? -1 : left > right ? 1 : 0;
      });
      results.push({ path, coverage, incomplete, notes, needs, findings: sortedFindings });
    }
    const digest = new Bun.CryptoHasher("sha256").update(JSON.stringify(results)).digest("hex");
    entries.set(reader.id, { version: reader.version, files, digest });
  }
  return entries;
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: { write: { type: "boolean" }, fixtures: { type: "string" } },
  });
  const entries = await readerFindingsGolden(values.fixtures);
  for (const [id, entry] of entries) {
    if (entry.files.length === 0) throw new Error(`reader ${id}: fixture corpus is empty`);
  }
  const json = JSON.stringify(Object.fromEntries(entries), null, 2);
  if (values.write) await Bun.write(GOLDEN_PATH, `${json}\n`);
  else console.log(json);
}
