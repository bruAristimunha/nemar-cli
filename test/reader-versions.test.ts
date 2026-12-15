/**
 * CI TIER: unit-pure. Reads tracked local fixtures and scans their bytes offline.
 *
 * The guard covers the projected scan results on committed fixtures.
 * It ignores raw values, name digest contents and resolution, finding order,
 * fields outside the projection (such as unscreened), and dataset-level behavior
 * such as recognizing a constant name across subjects.
 */

import { beforeAll, test } from "bun:test";
import {
  GOLDEN_PATH,
  type ReaderGoldenEntry,
  readerFindingsGolden,
} from "../scripts/dev/reader-findings-golden";
import { READERS, type ReaderId } from "../shared/identifier-readers";

const REGENERATE = "regenerate the golden with scripts/dev/reader-findings-golden.ts --write";
let golden: Partial<Record<ReaderId, ReaderGoldenEntry>>;
let current: Awaited<ReturnType<typeof readerFindingsGolden>>;

beforeAll(async () => {
  golden = await Bun.file(GOLDEN_PATH).json();
  current = await readerFindingsGolden();
});

for (const { id } of READERS) {
  test(`reader ${id}: fixture findings match the recorded version`, () => {
    const actual = current.get(id);
    if (!actual?.files.length) throw new Error(`reader ${id}: fixture corpus is empty`);
    const expected = golden[id];
    if (!expected) throw new Error(`reader ${id}: missing golden entry; ${REGENERATE}`);
    if (JSON.stringify(actual.files) !== JSON.stringify(expected.files)) {
      throw new Error(`reader ${id}: corpus changed; ${REGENERATE}`);
    }
    if (actual.version !== expected.version) {
      throw new Error(`reader ${id}: version changed; ${REGENERATE}`);
    }
    if (actual.digest !== expected.digest) {
      throw new Error(`reader ${id}: findings changed without a version bump`);
    }
  });
}
