/**
 * NEMAR's packing rule for a biosig-zarr store as a `.bzx` (ADR 0176 decision 6), held to
 * `shared/contract/bzx-pack-vectors.json`: every fixture store packs to its vector's SHA-256 in any input
 * order, whole or streamed; every header vector's record is written byte for byte, sizes and offsets
 * above 4 GiB included; `readBzxDirectory` finds each entry's data at its local header's offset plus 50
 * plus its name's length from the file's tail alone, without reading a local header; the comment states
 * the store's format and version; and an archive outside the rule is refused with a `BzxError`, never a
 * bare `RangeError`. Never change a vector to make code pass.
 *
 * A second implementation checks the vectors: one `uv run --no-project --python 3.12 python -I -c
 * HARNESS` call packs every fixture and writes every header vector with its own standard-library code,
 * and lists the TypeScript packer's bytes with Python's `zipfile`, which must find the same entries,
 * CRC-32s, offsets and bytes.
 * That suite is skipped on a machine without `uv` and FAILS where `NEMAR_REQUIRE_SCRUB_TOOLS=1` (CI's
 * `unit-pure-shard` job sets it and installs `uv`). Needs network when `uv` has no Python 3.12.
 *
 * Real code, no mocks: the module is pure, so every test calls it.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BZX_END_MAX_BYTES,
  BZX_LOCAL_HEADER_BYTES,
  type BzxEntry,
  type BzxEntryInfo,
  BzxError,
  type BzxRefusal,
  BzxShortTailError,
  bzxCentralRecord,
  bzxChunks,
  bzxComment,
  bzxEndRecords,
  bzxLocalHeader,
  bzxTail,
  crc32,
  layoutBzx,
  packBzx,
  readBzxDirectory,
} from "../shared/contract/bzx-pack.js";
import { toolOrFail } from "./scrub/helpers/require-tools";

const CONTRACT = join(import.meta.dir, "../shared/contract");
const VECTORS_PATH = join(CONTRACT, "bzx-pack-vectors.json");

interface Vector {
  name: string;
  fixture: string;
  fixture_sha256: string;
  comment: string;
  entries: Array<{
    name: string;
    size: number;
    crc32: number;
    local_header_offset: number;
    data_offset: number;
  }>;
  central_directory_offset: number;
  central_directory_size: number;
  bzx_size: number;
  bzx_sha256: string;
}

type HeaderVector =
  | { name: string; record: "local"; path: string; size: number; crc32: number; hex: string }
  | {
      name: string;
      record: "central";
      path: string;
      size: number;
      crc32: number;
      offset: number;
      hex: string;
    }
  | {
      name: string;
      record: "end";
      count: number;
      central_size: number;
      central_offset: number;
      comment: string;
      hex: string;
    };

const FILE = JSON.parse(readFileSync(VECTORS_PATH, "utf8")) as {
  format: string;
  note: string;
  rule: string;
  media_type: string;
  vectors: Vector[];
  header_vectors: HeaderVector[];
};

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const utf8 = new TextEncoder();
const FOUR_GIB = 2 ** 32;

/**
 * A fixture store's entries, read strictly: each entry is a path and exactly one of `text` or `base64`,
 * the base64 is canonical (it round-trips), and no path is given twice.
 */
function readFixture(raw: Uint8Array): BzxEntry[] {
  const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)) as {
    format?: unknown;
    entries?: unknown;
  };
  if (parsed.format !== "nemar.bzx-pack-fixture.v1") throw new Error("not a fixture store");
  if (!Array.isArray(parsed.entries)) throw new Error("no entries");
  const seen = new Set<string>();
  return parsed.entries.map((entry: Record<string, unknown>) => {
    const keys = Object.keys(entry).sort().join(",");
    const { path, text, base64 } = entry;
    if (typeof path !== "string" || seen.has(path))
      throw new Error("a path is missing or repeated");
    seen.add(path);
    if (keys === "path,text" && typeof text === "string") return { path, bytes: utf8.encode(text) };
    if (keys === "base64,path" && typeof base64 === "string") {
      const bytes = new Uint8Array(Buffer.from(base64, "base64"));
      if (Buffer.from(bytes).toString("base64") !== base64)
        throw new Error("base64 is not canonical");
      return { path, bytes };
    }
    throw new Error(`${path} holds neither exactly text nor exactly base64`);
  });
}

function fixture(vector: Vector): { raw: Uint8Array; entries: BzxEntry[] } {
  const raw = new Uint8Array(readFileSync(join(CONTRACT, vector.fixture)));
  return { raw, entries: readFixture(raw) };
}

/** A fixed permutation, so a failure reproduces. */
function shuffled<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  let state = seed >>> 0;
  for (let i = out.length - 1; i > 0; i--) {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    const j = state % (i + 1);
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

function refusalOf(call: () => unknown): BzxRefusal | "none" | "other" {
  try {
    call();
    return "none";
  } catch (err) {
    return err instanceof BzxError ? err.refusal : "other";
  }
}

const packed = (vector: Vector): Uint8Array => packBzx(fixture(vector).entries);
const minimal = FILE.vectors[0] as Vector;
const COMMENT = '{"biosig-zarr":{"format":"biosigio-zarr","format_version":2}}';

/** The offset of entry `index`'s central directory record. */
function centralRecord(bytes: Uint8Array, index: number): number {
  const directory = readBzxDirectory(bytes);
  let at = directory.centralDirectoryOffset;
  for (let i = 0; i < index; i++) at += 46 + utf8.encode(directory.entries[i]?.name).length + 28;
  return at;
}

function edited(bytes: Uint8Array, edit: (view: DataView) => void): Uint8Array {
  const copy = bytes.slice();
  edit(new DataView(copy.buffer));
  return copy;
}

/** What a client does: read the last `first` bytes, and read again from where a short tail says. */
function readAsClient(
  file: { length: number; slice: (from: number) => Uint8Array },
  first: number,
): { reads: number; directory: ReturnType<typeof readBzxDirectory> } {
  let from = Math.max(0, file.length - first);
  for (let reads = 1; reads <= 10; reads++) {
    try {
      const directory = readBzxDirectory(file.slice(from), {
        tailOffset: from,
        fileLength: file.length,
      });
      return { reads, directory };
    } catch (err) {
      if (!(err instanceof BzxShortTailError)) throw err;
      expect(err.needFrom).toBeLessThan(from);
      from = err.needFrom;
    }
  }
  throw new Error("more than ten reads");
}

describe("the vectors file", () => {
  test("names its format and rule and says a vector is never changed to make code pass", () => {
    expect(FILE.format).toBe("nemar.bzx-pack-vectors.v1");
    expect(FILE.rule).toBe("ADR 0176 decision 6");
    expect(FILE.media_type).toBe("application/zip");
    expect(FILE.note).toContain("Never change a vector to make code pass");
    expect(FILE.note).toContain("header_vectors cover sizes and offsets above 4 GiB");
  });

  test("holds the stores the card and the review ask for, each fixture at its SHA-256", () => {
    expect(FILE.vectors.map((v) => v.fixture)).toEqual([
      "bzx-pack-fixtures/minimal.json",
      "bzx-pack-fixtures/nested.json",
      "bzx-pack-fixtures/non-ascii.json",
      "bzx-pack-fixtures/empty-data.json",
      "bzx-pack-fixtures/version-float.json",
    ]);
    for (const vector of FILE.vectors)
      expect(sha256(fixture(vector).raw)).toBe(vector.fixture_sha256);
    expect(FILE.vectors[3]?.entries.filter((e) => e.size === 0).length).toBe(2);
    expect(FILE.vectors[3]?.entries.at(-1)?.size).toBe(0);
    const floatRoot = new TextDecoder().decode(
      fixture(FILE.vectors[4] as Vector).entries.find((e) => e.path === "zarr.json")?.bytes,
    );
    expect(floatRoot).toContain('"format_version": 2.0,');
    expect(FILE.vectors[4]?.comment).toBe(COMMENT);
  });

  test("its header vectors hold a size, an offset and a directory above 4 GiB", () => {
    expect(FILE.header_vectors.map((v) => v.record)).toEqual([
      "local",
      "central",
      "central",
      "end",
    ]);
    for (const v of FILE.header_vectors) {
      if (v.record === "end") expect(v.central_offset).toBeGreaterThan(FOUR_GIB);
      else expect(v.size).toBe(0x1_0000_0005);
      if (v.record === "central") expect(v.offset).toBeGreaterThanOrEqual(0x2_0000_0000);
    }
  });

  test("the fixture reader is strict", () => {
    const bad = (entries: unknown) => () =>
      readFixture(utf8.encode(JSON.stringify({ format: "nemar.bzx-pack-fixture.v1", entries })));
    expect(bad([{ path: "a", text: "x", base64: "" }])).toThrow("neither exactly");
    expect(bad([{ path: "a" }])).toThrow("neither exactly");
    expect(bad([{ path: "a", base64: "AAE" }])).toThrow("not canonical");
    expect(bad([{ path: "a", base64: "A A=" }])).toThrow("not canonical");
    expect(
      bad([
        { path: "a", text: "x" },
        { path: "a", text: "y" },
      ]),
    ).toThrow("repeated");
    expect(bad([{ path: "a", base64: "AAE=" }])()).toEqual([
      { path: "a", bytes: new Uint8Array([0, 1]) },
    ]);
  });
});

describe("packBzx, bzxChunks and layoutBzx", () => {
  for (const vector of FILE.vectors) {
    test(`${vector.name}: packs to the vector's SHA-256 and size`, () => {
      const bytes = packed(vector);
      expect(bytes.length).toBe(vector.bzx_size);
      expect(sha256(bytes)).toBe(vector.bzx_sha256);
    });

    test(`${vector.name}: shuffled and reversed input packs to the same bytes`, () => {
      const { entries } = fixture(vector);
      for (const order of [[...entries].reverse(), shuffled(entries, 7), shuffled(entries, 1234)]) {
        expect(sha256(packBzx(order))).toBe(vector.bzx_sha256);
      }
    });

    test(`${vector.name}: streamed pieces are the same bytes, each entry's own array unchanged`, () => {
      const { entries } = fixture(vector);
      const before = entries.map((e) => e.bytes.slice());
      const pieces = [...bzxChunks(shuffled(entries, 99))];
      expect(pieces.length).toBe(2 * entries.length + 1);
      expect(sha256(Buffer.concat(pieces))).toBe(vector.bzx_sha256);
      vector.entries.forEach((entry, index) => {
        const own = entries.find((e) => e.path === entry.name)?.bytes;
        expect(pieces[2 * index + 1]).toBe(own as Uint8Array);
        expect(own).toEqual(before[entries.findIndex((e) => e.path === entry.name)] as Uint8Array);
      });
    });

    test(`${vector.name}: the layout from sizes and CRC-32s alone places every entry`, () => {
      const { entries } = fixture(vector);
      const root = entries.find((e) => e.path === "zarr.json")?.bytes as Uint8Array;
      const infos: BzxEntryInfo[] = entries.map((e) => ({
        path: e.path,
        size: e.bytes.length,
        crc32: crc32(e.bytes),
      }));
      const layout = layoutBzx(infos, bzxComment(root));
      expect(layout.comment).toBe(vector.comment);
      expect(layout.length).toBe(vector.bzx_size);
      expect(layout.centralDirectoryOffset).toBe(vector.central_directory_offset);
      expect(layout.centralDirectorySize).toBe(vector.central_directory_size);
      expect(
        layout.entries.map((e) => [e.name, e.size, e.crc32, e.localHeaderOffset, e.dataOffset]),
      ).toEqual(
        vector.entries.map((e) => [e.name, e.size, e.crc32, e.local_header_offset, e.data_offset]),
      );
      expect(sha256(bzxTail(layout))).toBe(
        sha256(packed(vector).subarray(layout.centralDirectoryOffset)),
      );
    });
  }

  test("the CRC-32 is ZIP's", () => {
    expect(crc32(new Uint8Array())).toBe(0);
    expect(crc32(utf8.encode("123456789"))).toBe(0xcbf43926);
  });

  const root = utf8.encode(
    JSON.stringify({
      zarr_format: 3,
      node_type: "group",
      attributes: { format: "f", format_version: 1 },
    }),
  );
  const withRoot = (rootBytes: Uint8Array, ...rest: BzxEntry[]) =>
    refusalOf(() => packBzx([{ path: "zarr.json", bytes: rootBytes }, ...rest]));
  const chunk = (path: string): BzxEntry => ({ path, bytes: new Uint8Array([1]) });

  test("refuses a path the rule cannot name, a duplicate, a conflict and a store without a root", () => {
    expect(withRoot(root)).toBe("none");
    for (const bad of [
      "",
      "/a",
      "a/",
      "a//b",
      "a/./b",
      "../a",
      "a\\b",
      "a\ud800b",
      "a\u0000b",
      "a\nb",
      "a\u001fb",
      "a\u007fb",
      "x".repeat(65536),
    ]) {
      expect({ bad, refusal: withRoot(root, chunk(bad)) }).toEqual({ bad, refusal: "path" });
    }
    expect(withRoot(root, chunk("a\u0080b"))).toBe("none");
    expect(withRoot(root, chunk("a/c/0"), chunk("a/c/0"))).toBe("duplicate_path");
    expect(withRoot(root, chunk("a"), chunk("a/b"))).toBe("path_conflict");
    expect(withRoot(root, chunk("a/b/c"), chunk("a/b"))).toBe("path_conflict");
    expect(withRoot(root, chunk("a"), chunk("ab/c"))).toBe("none");
    expect(refusalOf(() => packBzx([chunk("a/zarr.json")]))).toBe("no_root");
    expect(refusalOf(() => packBzx([]))).toBe("no_root");
  });

  test("refuses an entry without bytes before anything else about it", () => {
    const noBytes = { path: "a/c/0", bytes: "x" } as unknown as BzxEntry;
    expect(withRoot(root, noBytes)).toBe("bytes");
    expect(withRoot(root, chunk("a/c/0"), noBytes)).toBe("bytes");
  });

  test("refuses a root that does not state its format and integer version", () => {
    const rootOf = (text: string) => withRoot(utf8.encode(text));
    expect(rootOf('{"attributes":{"format":"f","format_version":"1"}}')).toBe("root_format");
    expect(rootOf('{"attributes":{"format":"f","format_version":1.5}}')).toBe("root_format");
    expect(rootOf('{"attributes":{"format":"f","format_version":-1}}')).toBe("root_format");
    expect(rootOf('{"attributes":{"format":"","format_version":1}}')).toBe("root_format");
    expect(rootOf('{"attributes":{"format_version":1}}')).toBe("root_format");
    expect(rootOf('{"format":"f","format_version":1}')).toBe("root_format");
    expect(rootOf('{"attributes":{"format":"f","format":"g","format_version":1}}')).toBe(
      "root_format",
    );
    expect(rootOf("not json")).toBe("root_format");
    expect(withRoot(new Uint8Array([0xff, 0xfe]))).toBe("root_format");
    expect(rootOf('{"attributes":{"format":"f","format_version":2.0}}')).toBe("none");
  });

  test("refuses a root whose comment would not fit the 16-bit comment length", () => {
    const rootWith = (format: string) =>
      utf8.encode(JSON.stringify({ attributes: { format, format_version: 2 } }));
    // The comment adds 48 bytes around the format: 65487 bytes of format make 65535, the most.
    expect(utf8.encode(bzxComment(rootWith("f".repeat(65487)))).length).toBe(65535);
    expect(withRoot(rootWith("f".repeat(65487)))).toBe("none");
    expect(withRoot(rootWith("f".repeat(65488)))).toBe("root_format");
    expect(withRoot(rootWith("é".repeat(40000)))).toBe("root_format");
  });

  test("layoutBzx refuses sizes, CRC-32s and comments the rule cannot write", () => {
    const info = (path: string, size: number, crc = 0): BzxEntryInfo => ({
      path,
      size,
      crc32: crc,
    });
    const layout = (infos: BzxEntryInfo[], comment = COMMENT) =>
      refusalOf(() => layoutBzx([info("zarr.json", 10), ...infos], comment));
    expect(layout([info("a/c/0", 1.5)])).toBe("bytes");
    expect(layout([info("a/c/0", -1)])).toBe("bytes");
    expect(layout([info("a/c/0", 1, 2 ** 32)])).toBe("bytes");
    expect(layout([info("a/c/0", 2 ** 53)])).toBe("too_large");
    expect(layout([info("a/c/0", 2 ** 52), info("a/c/1", 2 ** 52)])).toBe("too_large");
    expect(layout([], '{"biosig-zarr":{"format_version":2,"format":"biosigio-zarr"}}')).toBe(
      "comment",
    );
    expect(layout([], "{}")).toBe("comment");
  });

  test("the record writers refuse what their fields cannot hold, with a BzxError", () => {
    expect(refusalOf(() => bzxLocalHeader("a", 2 ** 53, 0))).toBe("too_large");
    expect(refusalOf(() => bzxLocalHeader("a", -1, 0))).toBe("bytes");
    expect(refusalOf(() => bzxLocalHeader("a/", 1, 0))).toBe("path");
    expect(refusalOf(() => bzxCentralRecord("a", 1, 0, 2 ** 53))).toBe("too_large");
    expect(refusalOf(() => bzxCentralRecord("a", 1, -1, 0))).toBe("bytes");
    expect(refusalOf(() => bzxEndRecords(1, 2 ** 52, 2 ** 52, COMMENT))).toBe("too_large");
    expect(refusalOf(() => bzxEndRecords(1, 1, 1, "x".repeat(65536)))).toBe("comment");
  });
});

describe("the header vectors", () => {
  for (const vector of FILE.header_vectors) {
    test(`${vector.name}: written byte for byte`, () => {
      const bytes =
        vector.record === "local"
          ? bzxLocalHeader(vector.path, vector.size, vector.crc32)
          : vector.record === "central"
            ? bzxCentralRecord(vector.path, vector.size, vector.crc32, vector.offset)
            : bzxEndRecords(
                vector.count,
                vector.central_size,
                vector.central_offset,
                vector.comment,
              );
      expect(hex(bytes)).toBe(vector.hex);
    });
  }

  test("a size above 4 GiB is the 64-bit field and 0xFFFFFFFF in the 32-bit ones", () => {
    const header = bzxLocalHeader("a", 0x1_0000_0005, 7);
    const view = new DataView(header.buffer);
    expect(view.getUint32(18, true)).toBe(0xffffffff);
    expect(view.getUint32(22, true)).toBe(0xffffffff);
    expect(view.getBigUint64(31 + 4, true)).toBe(0x1_0000_0005n);
    expect(view.getBigUint64(31 + 12, true)).toBe(0x1_0000_0005n);
  });
});

describe("readBzxDirectory", () => {
  for (const vector of FILE.vectors) {
    test(`${vector.name}: answers the vector's entries, each with its data at offset plus 50 plus the name`, () => {
      const bytes = packed(vector);
      const directory = readBzxDirectory(bytes);
      expect(directory.centralDirectoryOffset).toBe(vector.central_directory_offset);
      expect(directory.centralDirectorySize).toBe(vector.central_directory_size);
      expect(
        directory.entries.map((e) => ({
          name: e.name,
          size: e.size,
          crc32: e.crc32,
          local_header_offset: e.localHeaderOffset,
          data_offset: e.dataOffset,
        })),
      ).toEqual(vector.entries);
      const { entries } = fixture(vector);
      for (const entry of directory.entries) {
        const name = utf8.encode(entry.name);
        expect(entry.dataOffset).toBe(
          entry.localHeaderOffset + BZX_LOCAL_HEADER_BYTES + name.length,
        );
        // The local header itself, read here and never by the reader: the name at 30 and a 20-byte extra.
        const view = new DataView(bytes.buffer, bytes.byteOffset);
        expect(view.getUint32(entry.localHeaderOffset, true)).toBe(0x04034b50);
        expect(view.getUint16(entry.localHeaderOffset + 28, true)).toBe(20);
        expect(
          bytes.subarray(entry.localHeaderOffset + 30, entry.localHeaderOffset + 30 + name.length),
        ).toEqual(name);
        const data = bytes.subarray(entry.dataOffset, entry.dataOffset + entry.size);
        expect(data).toEqual(entries.find((e) => e.path === entry.name)?.bytes as Uint8Array);
        expect(crc32(data)).toBe(entry.crc32);
      }
    });

    test(`${vector.name}: the comment parses as the store's format and version`, () => {
      const bytes = packed(vector);
      const directory = readBzxDirectory(bytes);
      const rootBytes = fixture(vector).entries.find((e) => e.path === "zarr.json")?.bytes;
      const attributes = (
        JSON.parse(new TextDecoder().decode(rootBytes)) as {
          attributes: { format: string; format_version: number };
        }
      ).attributes;
      expect(directory.format).toBe(attributes.format);
      expect(directory.formatVersion).toBe(attributes.format_version);
      const comment = new TextDecoder().decode(
        bytes.subarray(bytes.length - utf8.encode(vector.comment).length),
      );
      expect(comment).toBe(vector.comment);
      expect(JSON.parse(comment)).toEqual({
        "biosig-zarr": { format: attributes.format, format_version: attributes.format_version },
      });
    });

    test(`${vector.name}: reads from a tail that starts at the central directory, and no later`, () => {
      const bytes = packed(vector);
      const from = vector.central_directory_offset;
      const where = { tailOffset: from, fileLength: bytes.length };
      expect(readBzxDirectory(bytes.subarray(from), where)).toEqual(readBzxDirectory(bytes));
      const needFrom = (start: number): number | string => {
        try {
          readBzxDirectory(bytes.subarray(start), { tailOffset: start, fileLength: bytes.length });
          return "read";
        } catch (err) {
          return err instanceof BzxShortTailError ? err.needFrom : String(err);
        }
      };
      expect(needFrom(from + 1)).toBe(from);
      // A tail that holds the end record but not the ZIP64 locator and end record before it names
      // the ZIP64 end record, so one more read holds both.
      const zip64End = bytes.length - 22 - utf8.encode(vector.comment).length - 20 - 56;
      expect(needFrom(zip64End + 57)).toBe(zip64End);
      expect(needFrom(zip64End + 1)).toBe(zip64End);
      const client = readAsClient({ length: bytes.length, slice: (f) => bytes.subarray(f) }, 30);
      expect(client.directory).toEqual(readBzxDirectory(bytes));
    });
  }

  test("reads a hand-built tail whose sizes and offsets are above 4 GiB, in two reads at most", () => {
    const big = 0x1_0000_0005;
    const infos: BzxEntryInfo[] = [{ path: "zarr.json", size: 300, crc32: 5 }];
    // Enough entries that the central directory is longer than the first read.
    for (let i = 0; i < 1000; i++) infos.push({ path: `eeg/0/c/${i}/0`, size: big, crc32: i });
    const layout = layoutBzx(infos, COMMENT);
    const tail = bzxTail(layout);
    expect(layout.centralDirectoryOffset).toBeGreaterThan(1000 * FOUR_GIB);
    expect(tail.length).toBeGreaterThan(BZX_END_MAX_BYTES);
    const file = {
      length: layout.length,
      slice: (from: number) => tail.subarray(from - layout.centralDirectoryOffset),
    };
    const { reads, directory } = readAsClient(file, BZX_END_MAX_BYTES);
    expect(reads).toBe(2);
    expect(directory.entries).toEqual(layout.entries);
    expect(directory.entries[1]?.localHeaderOffset).toBe(300 + 50 + 9);
    expect(directory.entries.at(-1)?.localHeaderOffset).toBeGreaterThan(999 * FOUR_GIB);
    expect(directory.centralDirectoryOffset).toBe(layout.centralDirectoryOffset);
  });

  test("the first read pins BZX_END_MAX_BYTES, and any first read finishes in three", () => {
    // The longest comment (a format of 65487 bytes makes 65535) and a directory before the first read.
    const comment = bzxComment(
      utf8.encode(JSON.stringify({ attributes: { format: "f".repeat(65487), format_version: 2 } })),
    );
    expect(utf8.encode(comment).length).toBe(65535);
    const infos: BzxEntryInfo[] = [{ path: "zarr.json", size: 300, crc32: 5 }];
    for (let i = 0; i < 100; i++)
      infos.push({ path: `eeg/0/c/${i}/0`, size: 0x1_0000_0005, crc32: i });
    const layout = layoutBzx(infos, comment);
    const tail = bzxTail(layout);
    const file = {
      length: layout.length,
      slice: (from: number) => tail.subarray(from - layout.centralDirectoryOffset),
    };
    expect(layout.length - layout.centralDirectoryOffset).toBeGreaterThan(BZX_END_MAX_BYTES);
    const first = readAsClient(file, BZX_END_MAX_BYTES);
    expect(first.reads).toBe(2);
    expect(first.directory.entries).toEqual(layout.entries);
    expect(readAsClient(file, BZX_END_MAX_BYTES - 1).reads).toBeGreaterThan(2);
    // Every first read, from one byte to past the end records, finishes in at most three.
    const endRecord = 22 + 65535;
    for (const size of [
      1,
      30,
      endRecord - 1,
      endRecord,
      endRecord + 10,
      endRecord + 21,
      endRecord + 76,
    ]) {
      expect({ size, reads: readAsClient(file, size).reads <= 3 }).toEqual({ size, reads: true });
    }
    const small = packed(minimal);
    const smallFile = { length: small.length, slice: (from: number) => small.subarray(from) };
    for (let size = 1; size <= small.length; size++) {
      expect({ size, reads: readAsClient(smallFile, size).reads <= 3 }).toEqual({
        size,
        reads: true,
      });
    }
  });

  test("refuses a directory size its entry count cannot explain", () => {
    // Too short: five records counted as 100, which need at least 100 * 75 bytes.
    const bytes = packed(minimal);
    const zip64End = minimal.central_directory_offset + minimal.central_directory_size;
    const many = edited(bytes, (v) => {
      v.setBigUint64(zip64End + 24, 100n, true);
      v.setBigUint64(zip64End + 32, 100n, true);
    });
    expect(refusalOf(() => readBzxDirectory(many))).toBe("layout");
    // Too long: three records of 30000-byte names counted as one, which holds at most 74 + 65535.
    const layout = layoutBzx(
      [
        { path: "zarr.json", size: 1, crc32: 0 },
        { path: `a/${"x".repeat(30000)}`, size: 1, crc32: 0 },
        { path: `b/${"x".repeat(30000)}`, size: 1, crc32: 0 },
      ],
      COMMENT,
    );
    const tail = bzxTail(layout);
    const at = layout.centralDirectorySize;
    const one = edited(tail, (v) => {
      v.setBigUint64(at + 24, 1n, true);
      v.setBigUint64(at + 32, 1n, true);
    });
    const where = { tailOffset: layout.centralDirectoryOffset, fileLength: layout.length };
    expect(refusalOf(() => readBzxDirectory(tail, where))).toBe("none");
    expect(refusalOf(() => readBzxDirectory(one, where))).toBe("layout");
  });

  test("a tail whose numbers pass 2^53 - 1 or the file is a BzxError, never a RangeError", () => {
    const layout = layoutBzx([{ path: "zarr.json", size: 1, crc32: 0 }], COMMENT);
    const tail = bzxTail(layout);
    const where = { tailOffset: layout.centralDirectoryOffset, fileLength: layout.length };
    const zip64End = tail.length - 22 - COMMENT.length - 76;
    const huge = edited(tail, (v) => v.setBigUint64(zip64End + 48, 2n ** 60n, true));
    expect(refusalOf(() => readBzxDirectory(huge, where))).toBe("not_bzx");
    const past = edited(tail, (v) => v.setUint16(28, 2000, true));
    expect(refusalOf(() => readBzxDirectory(past, where))).toBe("layout");
    expect(refusalOf(() => readBzxDirectory(tail, { tailOffset: 0, fileLength: 5 }))).toBe(
      "not_bzx",
    );
  });

  test("every cut, tail and one-byte change of a file answers a directory or a BzxError", () => {
    const bytes = packed(minimal);
    const outcomes = new Set<string>();
    const run = (call: () => unknown) => {
      try {
        call();
        outcomes.add("ok");
      } catch (err) {
        expect(err).toBeInstanceOf(BzxError);
        outcomes.add((err as BzxError).refusal);
      }
    };
    for (let k = 0; k <= bytes.length; k++) {
      run(() => readBzxDirectory(bytes.subarray(0, k)));
      run(() => readBzxDirectory(bytes.subarray(k), { tailOffset: k, fileLength: bytes.length }));
    }
    for (let at = minimal.central_directory_offset; at < bytes.length; at++) {
      for (const flip of [0x01, 0x80, 0xff]) {
        const changed = edited(bytes, (v) => v.setUint8(at, v.getUint8(at) ^ flip));
        run(() => readBzxDirectory(changed));
        for (const from of [minimal.central_directory_offset, bytes.length - 30]) {
          run(() =>
            readBzxDirectory(changed.subarray(from), {
              tailOffset: from,
              fileLength: bytes.length,
            }),
          );
        }
      }
    }
    expect(outcomes.has("ok")).toBe(true);
    expect(outcomes.has("short_tail")).toBe(true);
    expect(outcomes.has("not_bzx")).toBe(true);
  });

  test("never reads a local header: a broken local signature still reads", () => {
    const bytes = edited(packed(minimal), (v) => v.setUint32(0, 0, true));
    expect(readBzxDirectory(bytes).entries.length).toBe(minimal.entries.length);
  });

  test("refuses an encrypted entry, a data descriptor and a version other than 0x002D", () => {
    const bytes = packed(minimal);
    const second = centralRecord(bytes, 1);
    const flag = (bit: number) => edited(bytes, (v) => v.setUint16(second + 8, 0x0800 | bit, true));
    expect(refusalOf(() => readBzxDirectory(flag(0x0001)))).toBe("encrypted");
    expect(refusalOf(() => readBzxDirectory(flag(0x0040)))).toBe("encrypted");
    expect(refusalOf(() => readBzxDirectory(flag(0x2000)))).toBe("encrypted");
    const aes = edited(bytes, (v) => v.setUint16(second + 10, 99, true));
    expect(refusalOf(() => readBzxDirectory(aes))).toBe("encrypted");
    expect(refusalOf(() => readBzxDirectory(flag(0x0008)))).toBe("data_descriptor");
    expect(refusalOf(() => readBzxDirectory(flag(0x0002)))).toBe("field");
    const madeBy = edited(bytes, (v) => v.setUint16(second + 4, 0x0314, true));
    const needed = edited(bytes, (v) => v.setUint16(second + 6, 0x0014, true));
    expect(refusalOf(() => readBzxDirectory(madeBy))).toBe("version");
    expect(refusalOf(() => readBzxDirectory(needed))).toBe("version");
    const zip64End = minimal.central_directory_offset + minimal.central_directory_size;
    const endVersion = edited(bytes, (v) => v.setUint16(zip64End + 12, 0x002e, true));
    expect(refusalOf(() => readBzxDirectory(endVersion))).toBe("version");
  });

  test("refuses every other field outside the rule", () => {
    const bytes = packed(minimal);
    const first = centralRecord(bytes, 0);
    const last = centralRecord(bytes, minimal.entries.length - 1);
    const lastExtra = last + 46 + utf8.encode(minimal.entries.at(-1)?.name).length;
    const lastSize = BigInt(minimal.entries.at(-1)?.size as number);
    const end = bytes.length - 22 - utf8.encode(minimal.comment).length;
    const count = BigInt(minimal.entries.length);
    const cases: Array<[string, (v: DataView) => void, BzxRefusal]> = [
      ["no UTF-8 flag", (v) => v.setUint16(first + 8, 0, true), "field"],
      ["deflated", (v) => v.setUint16(first + 10, 8, true), "field"],
      ["a time", (v) => v.setUint16(first + 12, 1, true), "field"],
      ["a date", (v) => v.setUint16(first + 14, 0x0022, true), "field"],
      ["a 32-bit size", (v) => v.setUint32(first + 24, 5, true), "field"],
      ["an extra field length", (v) => v.setUint16(first + 30, 32, true), "field"],
      ["an entry comment length", (v) => v.setUint16(first + 32, 1, true), "field"],
      ["a disk number", (v) => v.setUint16(first + 34, 1, true), "field"],
      ["an internal attribute", (v) => v.setUint16(first + 36, 1, true), "field"],
      ["an external attribute", (v) => v.setUint32(first + 38, 0x81a40000, true), "field"],
      ["a 32-bit offset", (v) => v.setUint32(first + 42, 0, true), "field"],
      ["an extended timestamp tag", (v) => v.setUint16(first + 46 + 9, 0x5455, true), "field"],
      ["a compressed size", (v) => v.setBigUint64(first + 46 + 9 + 12, 1n, true), "field"],
      ["a root renamed", (v) => v.setUint8(first + 46 + 8, 0x6f), "order"],
      [
        "a moved offset",
        (v) => v.setBigUint64(centralRecord(bytes, 1) + 46 + 19 + 20, 1n, true),
        "layout",
      ],
      [
        "a last entry shorter than its place",
        (v) => {
          v.setBigUint64(lastExtra + 4, lastSize - 1n, true);
          v.setBigUint64(lastExtra + 12, lastSize - 1n, true);
        },
        "layout",
      ],
      [
        "one entry fewer counted",
        (v) => {
          v.setBigUint64(end - 76 + 24, count - 1n, true);
          v.setBigUint64(end - 76 + 32, count - 1n, true);
        },
        "layout",
      ],
      ["end record disk", (v) => v.setUint16(end + 4, 1, true), "field"],
      ["end record counts", (v) => v.setUint16(end + 8, 5, true), "field"],
      ["end record offset", (v) => v.setUint32(end + 16, 0, true), "field"],
      ["locator disk", (v) => v.setUint32(end - 20 + 4, 1, true), "field"],
      ["two disks", (v) => v.setUint32(end - 20 + 16, 2, true), "field"],
      ["ZIP64 end record disk", (v) => v.setUint32(end - 76 + 16, 1, true), "field"],
      ["ZIP64 counts that differ", (v) => v.setBigUint64(end - 76 + 32, 9n, true), "field"],
      ["extensible data", (v) => v.setBigUint64(end - 76 + 4, 45n, true), "field"],
      ["no locator", (v) => v.setUint32(end - 20, 0, true), "not_bzx"],
    ];
    for (const [what, edit, refusal] of cases) {
      expect({ what, refusal: refusalOf(() => readBzxDirectory(edited(bytes, edit))) }).toEqual({
        what,
        refusal,
      });
    }
  });

  test("refuses bytes between the last central record and the ZIP64 end record", () => {
    // Four zero bytes after the last record, with the directory's size and the locator moved to match:
    // every count, offset and entry still agrees, so only the directory's own end can refuse it.
    const bytes = packed(minimal);
    const zip64End = minimal.central_directory_offset + minimal.central_directory_size;
    const padded = new Uint8Array(bytes.length + 4);
    padded.set(bytes.subarray(0, zip64End));
    padded.set(bytes.subarray(zip64End), zip64End + 4);
    const view = new DataView(padded.buffer);
    view.setBigUint64(zip64End + 4 + 40, BigInt(minimal.central_directory_size + 4), true);
    view.setBigUint64(zip64End + 4 + 56 + 8, BigInt(zip64End + 4), true);
    expect(refusalOf(() => readBzxDirectory(padded))).toBe("layout");
  });

  test("refuses an entry out of the rule's order", () => {
    // Swap the two chunk names of equal length in the central directory, and in the local headers so
    // the archive is otherwise a consistent ZIP: c/0/0 now follows c/1/0.
    const original = packed(minimal);
    const bytes = original.slice();
    const a = utf8.encode("eeg_250hz/0/c/0/0");
    const b = utf8.encode("eeg_250hz/0/c/1/0");
    for (const [index, name] of [
      [3, b],
      [4, a],
    ] as const) {
      bytes.set(name, centralRecord(original, index) + 46);
      bytes.set(name, (minimal.entries[index]?.local_header_offset as number) + 30);
    }
    expect(refusalOf(() => readBzxDirectory(bytes))).toBe("order");
  });

  test("refuses an archive whose only entry is not the root zarr.json", () => {
    const layout = layoutBzx([{ path: "zarr.json", size: 1, crc32: 0 }], COMMENT);
    const where = { tailOffset: layout.centralDirectoryOffset, fileLength: layout.length };
    const renamed = bzxTail(layout);
    renamed[46 + 8] = 0x6f; // zarr.json becomes zarr.jsoo
    expect(refusalOf(() => readBzxDirectory(renamed, where))).toBe("order");
  });

  test("refuses a name that is another's parent directory", () => {
    // Lay out a, then rename the third central name "b/c/0/1" to "a/c/0/1" (same length): it still
    // follows "a/c/0" in byte order, and "a/c/0" is now its parent directory.
    const layout = layoutBzx(
      [
        { path: "zarr.json", size: 1, crc32: 0 },
        { path: "a/c/0", size: 1, crc32: 0 },
        { path: "b/c/0/1", size: 1, crc32: 0 },
      ],
      COMMENT,
    );
    const where = { tailOffset: layout.centralDirectoryOffset, fileLength: layout.length };
    const tail = bzxTail(layout);
    expect(refusalOf(() => readBzxDirectory(tail, where))).toBe("none");
    const renamed = tail.slice();
    renamed[46 + 9 + 28 + (46 + 5 + 28) + 46] = 0x61;
    expect(refusalOf(() => readBzxDirectory(renamed, where))).toBe("path_conflict");
  });

  test("refuses a comment that is not the rule's canonical text, and a cut or padded file", () => {
    const bytes = packed(minimal);
    const comment = utf8.encode(minimal.comment);
    const swapped = utf8.encode('{"biosig-zarr":{"format_version":2,"format":"biosigio-zarr"}}');
    expect(swapped.length).toBe(comment.length);
    const reordered = bytes.slice();
    reordered.set(swapped, bytes.length - comment.length);
    expect(refusalOf(() => readBzxDirectory(reordered))).toBe("comment");
    const padded = new Uint8Array(bytes.length + 1);
    padded.set(bytes);
    expect(refusalOf(() => readBzxDirectory(padded))).toBe("not_bzx");
    expect(refusalOf(() => readBzxDirectory(bytes.subarray(0, bytes.length - 1)))).toBe("not_bzx");
    expect(refusalOf(() => readBzxDirectory(new Uint8Array(40)))).toBe("not_bzx");
  });
});

/**
 * The second implementation: a packer and record writers of its own from the rule's text with `struct`
 * and `zlib`, a fixture reader as strict as this file's, and Python's `zipfile` reading the TypeScript
 * packer's bytes (sent on stdin as base64).
 * `String.raw` keeps the Python backslashes as written.
 */
const HARNESS = String.raw`
import base64, binascii, hashlib, io, json, os, struct, sys, zipfile, zlib

vectors_path = sys.argv[1]
with open(vectors_path, encoding="utf-8") as handle:
    document = json.load(handle)
archives = json.load(sys.stdin)

def read_fixture(raw):
    store = json.loads(raw.decode("utf-8"))
    if store.get("format") != "nemar.bzx-pack-fixture.v1":
        raise ValueError("not a fixture store")
    entries = {}
    for entry in store["entries"]:
        path = entry.get("path")
        if not isinstance(path, str) or path in entries:
            raise ValueError("a path is missing or repeated")
        keys = sorted(entry)
        if keys == ["path", "text"] and isinstance(entry["text"], str):
            entries[path] = entry["text"].encode("utf-8")
        elif keys == ["base64", "path"] and isinstance(entry["base64"], str):
            data = base64.b64decode(entry["base64"], validate=True)
            if base64.b64encode(data).decode("ascii") != entry["base64"]:
                raise ValueError("base64 is not canonical")
            entries[path] = data
        else:
            raise ValueError(path + " holds neither exactly text nor exactly base64")
    return entries

def comment_of(root):
    attributes = json.loads(root.decode("utf-8"))["attributes"]
    fmt = attributes["format"]
    version = attributes["format_version"]
    # RFC 8785 writes a number as ECMAScript does: 2.0 is 2.
    if isinstance(version, float) and version.is_integer():
        version = int(version)
    if isinstance(version, bool) or not isinstance(version, int) or version < 0:
        raise ValueError("format_version is not a non-negative integer")
    if not isinstance(fmt, str) or not fmt:
        raise ValueError("format is not a non-empty text")
    return json.dumps({"biosig-zarr": {"format": fmt, "format_version": version}},
                      separators=(",", ":"), sort_keys=True, ensure_ascii=False)

def local_header(name, size, crc):
    return (struct.pack("<IHHHHHIIIHH", 0x04034B50, 0x2D, 0x800, 0, 0, 0x21, crc,
                        0xFFFFFFFF, 0xFFFFFFFF, len(name), 20)
            + name + struct.pack("<HHQQ", 1, 16, size, size))

def central_record(name, size, crc, offset):
    return (struct.pack("<IHHHHHHIIIHHHHHII", 0x02014B50, 0x2D, 0x2D, 0x800, 0, 0, 0x21, crc,
                        0xFFFFFFFF, 0xFFFFFFFF, len(name), 28, 0, 0, 0, 0, 0xFFFFFFFF)
            + name + struct.pack("<HHQQQ", 1, 24, size, size, offset))

def end_records(count, central_size, central_offset, comment):
    text = comment.encode("utf-8")
    return (struct.pack("<IQHHIIQQQQ", 0x06064B50, 44, 0x2D, 0x2D, 0, 0, count, count,
                        central_size, central_offset)
            + struct.pack("<IIQI", 0x07064B50, 0, central_offset + central_size, 1)
            + struct.pack("<IHHHHIIH", 0x06054B50, 0, 0, 0xFFFF, 0xFFFF, 0xFFFFFFFF, 0xFFFFFFFF,
                          len(text))
            + text)

def order_key(path):
    name = path.encode("utf-8")
    if path == "zarr.json":
        return (0, 0, name)
    if path.endswith("/zarr.json"):
        return (1, path.count("/"), name)
    return (2, 0, name)

def pack(entries):
    local = bytearray()
    central = bytearray()
    paths = sorted(entries, key=order_key)
    for path in paths:
        name = path.encode("utf-8")
        data = entries[path]
        crc = zlib.crc32(data) & 0xFFFFFFFF
        central += central_record(name, len(data), crc, len(local))
        local += local_header(name, len(data), crc) + data
    return bytes(local + central
                 + end_records(len(paths), len(central), len(local), comment_of(entries["zarr.json"])))

headers = []
for vector in document["header_vectors"]:
    if vector["record"] == "local":
        record = local_header(vector["path"].encode("utf-8"), vector["size"], vector["crc32"])
    elif vector["record"] == "central":
        record = central_record(vector["path"].encode("utf-8"), vector["size"], vector["crc32"],
                                vector["offset"])
    else:
        record = end_records(vector["count"], vector["central_size"], vector["central_offset"],
                             vector["comment"])
    headers.append(binascii.hexlify(record).decode("ascii"))

answers = []
for vector, archive in zip(document["vectors"], archives):
    with open(os.path.join(os.path.dirname(vectors_path), vector["fixture"]), "rb") as handle:
        entries = read_fixture(handle.read())
    own = pack(entries)
    with zipfile.ZipFile(io.BytesIO(base64.b64decode(archive))) as zf:
        listing = [{
            "name": info.filename, "crc32": info.CRC, "size": info.file_size,
            "compress_size": info.compress_size, "compress_type": info.compress_type,
            "flag_bits": info.flag_bits, "header_offset": info.header_offset,
            "create_version": info.create_version, "extract_version": info.extract_version,
            "create_system": info.create_system, "date_time": list(info.date_time),
            "external_attr": info.external_attr, "internal_attr": info.internal_attr,
        } for info in zf.infolist()]
        answers.append({
            "own_sha256": hashlib.sha256(own).hexdigest(), "own_size": len(own),
            "comment_of_root": comment_of(entries["zarr.json"]),
            "listing": listing,
            "same_bytes": all(zf.read(info) == entries[info.filename] for info in zf.infolist()),
            "names": sorted(entries) == sorted(i["name"] for i in listing),
            "testzip": zf.testzip(), "comment": zf.comment.decode("utf-8"),
        })
print(json.dumps({"headers": headers, "vectors": answers}))
`;

const uvAvailable = toolOrFail("uv", spawnSync("uv", ["--version"]).status === 0);

describe.skipIf(!uvAvailable)("a second implementation in Python", () => {
  let python: {
    headers: string[];
    vectors: Array<{
      own_sha256: string;
      own_size: number;
      comment_of_root: string;
      listing: Array<Record<string, unknown>>;
      same_bytes: boolean;
      names: boolean;
      testzip: string | null;
      comment: string;
    }>;
  };

  beforeAll(() => {
    const input = JSON.stringify(
      FILE.vectors.map((v) => Buffer.from(packed(v)).toString("base64")),
    );
    const run = spawnSync(
      "uv",
      ["run", "--no-project", "--python", "3.12", "python", "-I", "-c", HARNESS, VECTORS_PATH],
      { input, encoding: "utf8", timeout: 300_000 },
    );
    if (run.status !== 0) {
      throw new Error(`the Python harness failed (status ${run.status}): ${run.stderr}`);
    }
    python = JSON.parse(run.stdout);
  }, 310_000);

  test("Python's struct writes every header vector's bytes", () => {
    expect(python.headers).toEqual(FILE.header_vectors.map((v) => v.hex));
  });

  FILE.vectors.forEach((vector, index) => {
    test(`${vector.name}: Python's own packer gives the vector's bytes and comment`, () => {
      expect(python.vectors[index]?.own_sha256).toBe(vector.bzx_sha256);
      expect(python.vectors[index]?.own_size).toBe(vector.bzx_size);
      expect(python.vectors[index]?.comment_of_root).toBe(vector.comment);
    });

    test(`${vector.name}: Python's zipfile lists the same entries, CRC-32s, offsets and bytes`, () => {
      const answer = python.vectors[index];
      expect(answer?.names).toBe(true);
      expect(answer?.same_bytes).toBe(true);
      expect(answer?.testzip).toBeNull();
      expect(answer?.comment).toBe(vector.comment);
      expect(answer?.listing).toEqual(
        vector.entries.map((e) => ({
          name: e.name,
          crc32: e.crc32,
          size: e.size,
          compress_size: e.size,
          compress_type: 0,
          flag_bits: 0x0800,
          header_offset: e.local_header_offset,
          create_version: 45,
          extract_version: 45,
          create_system: 0,
          date_time: [1980, 1, 1, 0, 0, 0],
          external_attr: 0,
          internal_attr: 0,
        })),
      );
    });
  });
});
