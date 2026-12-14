/**
 * NEMAR's one packing rule for a biosig-zarr store as a `.bzx` (ADR 0176 decision 6), and a reader of a
 * packed file's directory.
 *
 * A `.bzx` is a ZIP archive that holds exactly one directory-form store, every entry stored uncompressed,
 * so a reader reaches any chunk with Hypertext Transfer Protocol (HTTP) `Range` requests after reading the
 * central directory.
 * Every byte is fixed by the rule, so the same store always packs to the same bytes in every writer:
 * nemar-process's writer reproduces `bzx-pack-vectors.json` byte for byte, and
 * `nemar dataset download --zarr` (#2216) will use this packer.
 *
 * - Entries: the store's objects only, no directory entries, each named by its store-relative path in
 *   UTF-8 with general-purpose flag bit 11 set and no other flag bit; no entry has a file comment.
 * - Order: the root `zarr.json`, then every other `zarr.json` by depth and then by the UTF-8 bytes of its
 *   path, then every other object by the UTF-8 bytes of its path.
 * - Fixed fields: method 0 (stored), the CRC-32, no data descriptor, version `0x002D` needed and made by,
 *   attributes 0, disk number 0, date `0x0021` and time `0x0000` (1980-01-01 00:00:00), no extended
 *   timestamp.
 * - ZIP64 everywhere: every local header has `0xFFFFFFFF` sizes and exactly the 20-byte ZIP64 field, so
 *   an entry's data begins at its local header's offset plus 50 plus its name's length; every central
 *   record has `0xFFFFFFFF` sizes and offset and exactly the 28-byte ZIP64 field; the ZIP64 end record
 *   (no extensible data) and its locator are always written; the classic end record holds disk numbers
 *   0, `0xFFFF` for both counts and `0xFFFFFFFF` for the directory's size and offset.
 *   There is one disk and no split.
 * - The comment: the RFC 8785 canonical JSON `{"biosig-zarr":{"format":F,"format_version":V}}` with `F`
 *   and `V` as the store's root `zarr.json` states them.
 * - No encryption; served as `application/zip`.
 *
 * Two ways to write: `packBzx` answers the whole file in one buffer, and for a store too large for one,
 * `layoutBzx` places every entry from its size and CRC-32 alone, so a writer streams
 * `bzxLocalHeader`, the entry's bytes, and so on, then `bzxTail` (`bzxChunks` does exactly that for
 * entries in memory).
 * The reader takes the file's tail: one `Range` read of the last `BZX_END_MAX_BYTES` bytes, and a second
 * from the offset a `BzxShortTailError` names when the central directory starts before it.
 *
 * Pure: no clock, environment, file system or network; the packer never adds itself to `generated_by`
 * and changes no byte of an entry.
 */

import { canonicalJson, readIJson } from "./view-digest.js";

/** The media type a `.bzx` is served as; a type of its own is left to the RFC. */
export const BZX_MEDIA_TYPE = "application/zip";

/** Version needed and version made by: 4.5, host system 0. */
export const BZX_ZIP_VERSION = 0x002d;

/** An entry's data begins at its local header's offset plus this plus the UTF-8 length of its name. */
export const BZX_LOCAL_HEADER_BYTES = 50;

const CENTRAL_FIXED = 46;
const LOCAL_ZIP64_EXTRA = 20;
const CENTRAL_ZIP64_EXTRA = 28;
const ZIP64_END_BYTES = 56;
const ZIP64_LOCATOR_BYTES = 20;
const END_FIXED = 22;
const MAX16 = 0xffff;
const MAX32 = 0xffffffff;

/** The end records and the longest comment: a reader's first `Range` read holds all of them. */
export const BZX_END_MAX_BYTES = ZIP64_END_BYTES + ZIP64_LOCATOR_BYTES + END_FIXED + MAX16;

/** One object of a directory-form store: its store-relative path and its bytes. */
export interface BzxEntry {
  path: string;
  bytes: Uint8Array;
}

/** One object as the layout needs it: the bytes themselves are written separately. */
export interface BzxEntryInfo {
  path: string;
  size: number;
  crc32: number;
}

/** One entry as the central directory states it. */
export interface BzxDirectoryEntry {
  name: string;
  size: number;
  crc32: number;
  localHeaderOffset: number;
  /** `localHeaderOffset + 50 + ` the UTF-8 length of `name`. */
  dataOffset: number;
}

/** Where every entry of a `.bzx` lies, before a byte is written. */
export interface BzxLayout {
  /** In packing order. */
  entries: BzxDirectoryEntry[];
  comment: string;
  centralDirectoryOffset: number;
  centralDirectorySize: number;
  /** The whole file's length. */
  length: number;
}

export interface BzxDirectory {
  /** In archive order, which is the packing order. */
  entries: BzxDirectoryEntry[];
  /** The archive comment's `format` and `format_version`. */
  format: string;
  formatVersion: number;
  centralDirectoryOffset: number;
  centralDirectorySize: number;
}

/** Why a store cannot be packed, or an archive is not a `.bzx` of this rule. */
export const BZX_REFUSALS = [
  "path",
  "path_conflict",
  "duplicate_path",
  "bytes",
  "no_root",
  "root_format",
  "too_large",
  "not_bzx",
  "short_tail",
  "encrypted",
  "data_descriptor",
  "version",
  "field",
  "layout",
  "order",
  "comment",
] as const;
export type BzxRefusal = (typeof BZX_REFUSALS)[number];

export class BzxError extends Error {
  constructor(
    readonly refusal: BzxRefusal,
    detail: string,
  ) {
    super(`${refusal}: ${detail}`);
    this.name = "BzxError";
  }
}

/** The tail given to `readBzxDirectory` starts after `needFrom`: read again from there. */
export class BzxShortTailError extends BzxError {
  constructor(readonly needFrom: number) {
    super("short_tail", `the tail must start at or before byte ${needFrom}`);
    this.name = "BzxShortTailError";
  }
}

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_ZIP64_END = 0x06064b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const SIG_END = 0x06054b50;

const FLAG_UTF8 = 0x0800;
/** Traditional encryption, strong encryption, and the masked local header of central directory encryption. */
const FLAGS_ENCRYPTION = 0x0001 | 0x0040 | 0x2000;
const FLAG_DATA_DESCRIPTOR = 0x0008;
/** The AE-x encryption marker in the method field. */
const METHOD_AES = 99;
const DOS_DATE = 0x0021;
const DOS_TIME = 0x0000;
const ZIP64_TAG = 0x0001;

const ROOT = "zarr.json";

const utf8 = new TextEncoder();
const utf8Strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

let crcTable: Uint32Array | null = null;

/** The CRC-32 of ZIP (the reflected polynomial `0xEDB88320`), as an unsigned 32-bit integer. */
export function crc32(bytes: Uint8Array): number {
  if (crcTable === null) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  const table = crcTable;
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = (table[(crc ^ (bytes[i] as number)) & 0xff] as number) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Why a path cannot name a store object, or null.
 * A name is a store-relative path with `/` separators: not empty, no leading or trailing `/` (so no
 * directory entry), no empty, `.` or `..` segment, no backslash, no control character (U+0000 to U+001F
 * and U+007F), no lone surrogate (UTF-8 cannot hold one), and at most 65535 UTF-8 bytes (the name field
 * is 16 bits).
 */
function pathProblem(path: string): string | null {
  if (path.length === 0) return "is empty";
  if (path.startsWith("/") || path.endsWith("/")) return "starts or ends with /";
  if (path.includes("\\")) return "holds a backslash";
  for (const segment of path.split("/")) {
    if (segment === "" || segment === "." || segment === "..")
      return "has an empty, . or .. segment";
  }
  for (let i = 0; i < path.length; i++) {
    const unit = path.charCodeAt(i);
    if (unit <= 0x1f || unit === 0x7f) return "holds a control character";
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = path.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return "holds a lone surrogate";
      i++;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return "holds a lone surrogate";
    }
  }
  if (utf8.encode(path).length > MAX16) return "is longer than 65535 UTF-8 bytes";
  return null;
}

function nameBytesOf(path: string): Uint8Array {
  const problem = pathProblem(path);
  if (problem !== null) throw new BzxError("path", `${JSON.stringify(path)} ${problem}`);
  return utf8.encode(path);
}

/** A path that is also the parent directory of another path (`a` beside `a/b`), or null. */
function conflictOf(paths: ReadonlySet<string>): string | null {
  for (const path of paths) {
    for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1)) {
      if (paths.has(path.slice(0, i))) return path.slice(0, i);
    }
  }
  return null;
}

/** A byte count or offset: a non-negative integer, at most 2^53 - 1. */
function checkCount(value: number, what: string): void {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new BzxError("bytes", `${what} is not a non-negative integer`);
  }
  if (!Number.isSafeInteger(value)) throw new BzxError("too_large", `${what} is above 2^53 - 1`);
}

function checkCrc(value: number): void {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX32) {
    throw new BzxError("bytes", "a CRC-32 is not an unsigned 32-bit integer");
  }
}

/** 0 for the root `zarr.json`, 1 for every other `zarr.json`, 2 for every other object. */
function rank(path: string): number {
  if (path === ROOT) return 0;
  return path.endsWith(`/${ROOT}`) ? 1 : 2;
}

function depth(path: string): number {
  let n = 0;
  for (let i = 0; i < path.length; i++) if (path.charCodeAt(i) === 0x2f) n++;
  return n;
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const d = (a[i] as number) - (b[i] as number);
    if (d !== 0) return d;
  }
  return a.length - b.length;
}

/** The rule's order of two distinct entries, by path and its UTF-8 bytes. */
function compareEntries(
  a: { path: string; name: Uint8Array },
  b: { path: string; name: Uint8Array },
): number {
  const ra = rank(a.path);
  const rb = rank(b.path);
  if (ra !== rb) return ra - rb;
  if (ra === 1) {
    const d = depth(a.path) - depth(b.path);
    if (d !== 0) return d;
  }
  return compareBytes(a.name, b.name);
}

function commentText(format: unknown, version: unknown, refusal: BzxRefusal): string {
  if (typeof format !== "string" || format.length === 0) {
    throw new BzxError(refusal, "format is not a non-empty text");
  }
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 0) {
    throw new BzxError(refusal, "format_version is not a non-negative integer");
  }
  let text: string;
  try {
    text = canonicalJson({ "biosig-zarr": { format, format_version: version } });
  } catch (err) {
    throw new BzxError(refusal, `format is not canonical JSON text (${(err as Error).message})`);
  }
  if (utf8.encode(text).length > MAX16) {
    throw new BzxError(refusal, "the comment is longer than 65535 UTF-8 bytes");
  }
  return text;
}

/** The comment's format and version, when `text` is exactly the rule's canonical comment. */
function commentFields(text: string): { format: string; formatVersion: number } {
  const read = readIJson(text);
  const outer = read.ok ? read.value : null;
  const inner =
    typeof outer === "object" && outer !== null && !Array.isArray(outer)
      ? (outer as Record<string, unknown>)["biosig-zarr"]
      : undefined;
  if (typeof inner !== "object" || inner === null || Array.isArray(inner)) {
    throw new BzxError("comment", "the comment is not a biosig-zarr object");
  }
  const { format, format_version } = inner as Record<string, unknown>;
  if (commentText(format, format_version, "comment") !== text) {
    throw new BzxError("comment", "the comment is not the rule's canonical text");
  }
  return { format: format as string, formatVersion: format_version as number };
}

/**
 * The archive comment for a store's root `zarr.json`: the canonical JSON of
 * `{"biosig-zarr":{"format":F,"format_version":V}}` with `F` the root's `attributes.format` (text) and `V`
 * its `attributes.format_version` (a non-negative integer, so `2.0` is written `2`).
 * The root is read as Internet JSON (I-JSON, RFC 7493), so a duplicate member is refused, not resolved;
 * a comment longer than the 65535 bytes its length field holds is refused too.
 */
export function bzxComment(rootZarrJson: Uint8Array): string {
  let text: string;
  try {
    text = utf8Strict.decode(rootZarrJson);
  } catch {
    throw new BzxError("root_format", "the root zarr.json is not UTF-8");
  }
  const read = readIJson(text);
  if (!read.ok)
    throw new BzxError("root_format", `the root zarr.json is not I-JSON (${read.reason})`);
  const root = read.value;
  const attributes =
    typeof root === "object" && root !== null && !Array.isArray(root)
      ? (root as Record<string, unknown>).attributes
      : undefined;
  if (typeof attributes !== "object" || attributes === null || Array.isArray(attributes)) {
    throw new BzxError("root_format", "the root zarr.json has no attributes object");
  }
  const { format, format_version } = attributes as Record<string, unknown>;
  return commentText(format, format_version, "root_format");
}

/** An entry's local header: 30 fixed bytes, the name, and the 20-byte ZIP64 field with both sizes. */
export function bzxLocalHeader(name: string, size: number, crc: number): Uint8Array {
  const nameBytes = nameBytesOf(name);
  checkCount(size, "a size");
  checkCrc(crc);
  const out = new Uint8Array(BZX_LOCAL_HEADER_BYTES + nameBytes.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, SIG_LOCAL, true);
  view.setUint16(4, BZX_ZIP_VERSION, true);
  view.setUint16(6, FLAG_UTF8, true);
  view.setUint16(8, 0, true);
  view.setUint16(10, DOS_TIME, true);
  view.setUint16(12, DOS_DATE, true);
  view.setUint32(14, crc, true);
  view.setUint32(18, MAX32, true);
  view.setUint32(22, MAX32, true);
  view.setUint16(26, nameBytes.length, true);
  view.setUint16(28, LOCAL_ZIP64_EXTRA, true);
  out.set(nameBytes, 30);
  const extra = 30 + nameBytes.length;
  view.setUint16(extra, ZIP64_TAG, true);
  view.setUint16(extra + 2, 16, true);
  view.setBigUint64(extra + 4, BigInt(size), true);
  view.setBigUint64(extra + 12, BigInt(size), true);
  return out;
}

/** An entry's central directory record: 46 fixed bytes, the name, and the 28-byte ZIP64 field. */
export function bzxCentralRecord(
  name: string,
  size: number,
  crc: number,
  offset: number,
): Uint8Array {
  const nameBytes = nameBytesOf(name);
  checkCount(size, "a size");
  checkCount(offset, "an offset");
  checkCrc(crc);
  const out = new Uint8Array(CENTRAL_FIXED + nameBytes.length + CENTRAL_ZIP64_EXTRA);
  const view = new DataView(out.buffer);
  view.setUint32(0, SIG_CENTRAL, true);
  view.setUint16(4, BZX_ZIP_VERSION, true);
  view.setUint16(6, BZX_ZIP_VERSION, true);
  view.setUint16(8, FLAG_UTF8, true);
  view.setUint16(10, 0, true);
  view.setUint16(12, DOS_TIME, true);
  view.setUint16(14, DOS_DATE, true);
  view.setUint32(16, crc, true);
  view.setUint32(20, MAX32, true);
  view.setUint32(24, MAX32, true);
  view.setUint16(28, nameBytes.length, true);
  view.setUint16(30, CENTRAL_ZIP64_EXTRA, true);
  // Comment length, disk number, internal and external attributes are 0, as the buffer starts.
  view.setUint32(42, MAX32, true);
  out.set(nameBytes, CENTRAL_FIXED);
  const extra = CENTRAL_FIXED + nameBytes.length;
  view.setUint16(extra, ZIP64_TAG, true);
  view.setUint16(extra + 2, 24, true);
  view.setBigUint64(extra + 4, BigInt(size), true);
  view.setBigUint64(extra + 12, BigInt(size), true);
  view.setBigUint64(extra + 20, BigInt(offset), true);
  return out;
}

/** The ZIP64 end record, its locator and the end record with the comment, for a directory of `count`. */
export function bzxEndRecords(
  count: number,
  centralSize: number,
  centralOffset: number,
  comment: string,
): Uint8Array {
  checkCount(count, "the entry count");
  checkCount(centralSize, "the central directory's size");
  checkCount(centralOffset, "the central directory's offset");
  const zip64End = centralOffset + centralSize;
  checkCount(zip64End, "the ZIP64 end record's offset");
  const text = utf8.encode(comment);
  if (text.length > MAX16) throw new BzxError("comment", "the comment is longer than 65535 bytes");
  const out = new Uint8Array(ZIP64_END_BYTES + ZIP64_LOCATOR_BYTES + END_FIXED + text.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, SIG_ZIP64_END, true);
  view.setBigUint64(4, BigInt(ZIP64_END_BYTES - 12), true);
  view.setUint16(12, BZX_ZIP_VERSION, true);
  view.setUint16(14, BZX_ZIP_VERSION, true);
  // Disk numbers 16 and 20 are 0.
  view.setBigUint64(24, BigInt(count), true);
  view.setBigUint64(32, BigInt(count), true);
  view.setBigUint64(40, BigInt(centralSize), true);
  view.setBigUint64(48, BigInt(centralOffset), true);
  const locator = ZIP64_END_BYTES;
  view.setUint32(locator, SIG_ZIP64_LOCATOR, true);
  view.setBigUint64(locator + 8, BigInt(zip64End), true);
  view.setUint32(locator + 16, 1, true);
  const end = locator + ZIP64_LOCATOR_BYTES;
  view.setUint32(end, SIG_END, true);
  view.setUint16(end + 8, MAX16, true);
  view.setUint16(end + 10, MAX16, true);
  view.setUint32(end + 12, MAX32, true);
  view.setUint32(end + 16, MAX32, true);
  view.setUint16(end + 20, text.length, true);
  out.set(text, end + END_FIXED);
  return out;
}

/**
 * Where every entry of a store's `.bzx` lies, from each object's path, size and CRC-32 and the comment
 * `bzxComment` answers for its root, in any input order.
 * Throws a `BzxError` for a path the rule cannot name, a path that is another's parent directory, two
 * entries with one path, a size or CRC-32 that is not one, no root `zarr.json`, a comment that is not the
 * rule's, or a file longer than 2^53 - 1 bytes.
 */
export function layoutBzx(infos: readonly BzxEntryInfo[], comment: string): BzxLayout {
  const seen = new Set<string>();
  const items = infos.map((info) => {
    const name = nameBytesOf(info.path);
    checkCount(info.size, `the size of ${JSON.stringify(info.path)}`);
    checkCrc(info.crc32);
    if (seen.has(info.path)) {
      throw new BzxError("duplicate_path", `${JSON.stringify(info.path)} is given twice`);
    }
    seen.add(info.path);
    return { path: info.path, name, size: info.size, crc32: info.crc32 };
  });
  if (!seen.has(ROOT)) throw new BzxError("no_root", "the store has no root zarr.json");
  const conflict = conflictOf(seen);
  if (conflict !== null) {
    throw new BzxError("path_conflict", `${JSON.stringify(conflict)} is an object and a directory`);
  }
  commentFields(comment);
  items.sort(compareEntries);

  const entries: BzxDirectoryEntry[] = [];
  let at = 0;
  let centralSize = 0;
  for (const item of items) {
    const dataOffset = at + BZX_LOCAL_HEADER_BYTES + item.name.length;
    entries.push({
      name: item.path,
      size: item.size,
      crc32: item.crc32,
      localHeaderOffset: at,
      dataOffset,
    });
    at = dataOffset + item.size;
    centralSize += CENTRAL_FIXED + item.name.length + CENTRAL_ZIP64_EXTRA;
  }
  const length =
    at +
    centralSize +
    ZIP64_END_BYTES +
    ZIP64_LOCATOR_BYTES +
    END_FIXED +
    utf8.encode(comment).length;
  if (!Number.isSafeInteger(length))
    throw new BzxError("too_large", "the file is above 2^53 - 1 bytes");
  return {
    entries,
    comment,
    centralDirectoryOffset: at,
    centralDirectorySize: centralSize,
    length,
  };
}

/** The bytes after the last entry: the central directory, the ZIP64 end record and locator, the end record. */
export function bzxTail(layout: BzxLayout): Uint8Array {
  const records = layout.entries.map((e) =>
    bzxCentralRecord(e.name, e.size, e.crc32, e.localHeaderOffset),
  );
  const end = bzxEndRecords(
    layout.entries.length,
    layout.centralDirectorySize,
    layout.centralDirectoryOffset,
    layout.comment,
  );
  const out = new Uint8Array(layout.centralDirectorySize + end.length);
  let at = 0;
  for (const record of records) {
    out.set(record, at);
    at += record.length;
  }
  out.set(end, at);
  return out;
}

function infosOf(entries: readonly BzxEntry[]): { infos: BzxEntryInfo[]; comment: string } {
  const infos = entries.map((entry) => {
    if (!(entry.bytes instanceof Uint8Array)) {
      throw new BzxError("bytes", `${JSON.stringify(entry.path)} has no bytes`);
    }
    return { path: entry.path, size: entry.bytes.length, crc32: crc32(entry.bytes) };
  });
  const root = entries.find((entry) => entry.path === ROOT);
  if (root === undefined) throw new BzxError("no_root", "the store has no root zarr.json");
  return { infos, comment: bzxComment(root.bytes) };
}

/**
 * The `.bzx` of entries in memory, as the pieces a writer streams in order: each entry's local header and
 * then its bytes (the caller's own array, not a copy), and last the tail.
 * Every check runs before the first piece is answered.
 */
export function* bzxChunks(entries: readonly BzxEntry[]): Generator<Uint8Array> {
  const { infos, comment } = infosOf(entries);
  const layout = layoutBzx(infos, comment);
  const byPath = new Map(entries.map((entry) => [entry.path, entry.bytes]));
  const tail = bzxTail(layout);
  for (const entry of layout.entries) {
    yield bzxLocalHeader(entry.name, entry.size, entry.crc32);
    yield byPath.get(entry.name) as Uint8Array;
  }
  yield tail;
}

/**
 * The `.bzx` bytes of a directory-form store in one buffer, by ADR 0176 decision 6.
 * The entries may come in any order; a store the rule cannot pack throws a `BzxError`, and so does a file
 * too long for one buffer (`too_large`): stream `bzxChunks` instead.
 */
export function packBzx(entries: readonly BzxEntry[]): Uint8Array {
  const chunks = [...bzxChunks(entries)];
  const length = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  let out: Uint8Array;
  try {
    out = new Uint8Array(length);
  } catch (err) {
    if (err instanceof RangeError) {
      throw new BzxError("too_large", `${length} bytes do not fit one buffer; stream bzxChunks`);
    }
    throw err;
  }
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/**
 * The entries of a `.bzx` and its comment, read from the end records and the central directory only,
 * never from a local header.
 * `tail` is the file's last bytes, starting at byte `tailOffset` of a file of `fileLength` bytes; without
 * them, `tail` is the whole file.
 * A first read of the last `BZX_END_MAX_BYTES` bytes holds every end record; when the central directory
 * starts before the tail, a `BzxShortTailError` names the byte to read from, and any first read
 * finishes in at most three.
 * The directory's size is checked against its entry count before it is read, but it can still be large:
 * a client caps its second read (the website proxy's bound is 8 MiB) and refuses a longer directory.
 * Every field the rule fixes is checked, and an archive outside the rule throws a `BzxError`:
 * `encrypted` for an encrypted entry (an encryption flag bit or method 99), `data_descriptor` for one
 * written with a data descriptor, `version` for a version other than `0x002D`, `field` for any other
 * fixed field, `path` for a name the rule cannot write, `path_conflict` for a name that is another's
 * parent directory, `no_root` for an archive with no entry, `layout` when the entries do not lie back to
 * back from byte 0 up to the central directory, `order` when they are not in the rule's order,
 * `comment` for a comment that is not the rule's, and `not_bzx` when the end records are missing,
 * inconsistent or past the file.
 */
export function readBzxDirectory(
  tail: Uint8Array,
  where: { tailOffset: number; fileLength: number } = { tailOffset: 0, fileLength: tail.length },
): BzxDirectory {
  const { tailOffset, fileLength } = where;
  if (
    !Number.isSafeInteger(tailOffset) ||
    !Number.isSafeInteger(fileLength) ||
    tailOffset < 0 ||
    tailOffset + tail.length !== fileLength
  ) {
    throw new BzxError("not_bzx", "the tail does not end the file");
  }
  const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  /** The tail's index of the file's byte `at`, `length` bytes of which must lie in the tail. */
  const index = (at: number, length: number): number => {
    if (at < 0 || at + length > fileLength)
      throw new BzxError("not_bzx", "a record lies past the file");
    if (at < tailOffset) throw new BzxShortTailError(at);
    return at - tailOffset;
  };
  const u16 = (at: number) => view.getUint16(index(at, 2), true);
  const u32 = (at: number) => view.getUint32(index(at, 4), true);
  const u64 = (at: number, what: string) => {
    const v = view.getBigUint64(index(at, 8), true);
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new BzxError("not_bzx", `${what} is too large`);
    return Number(v);
  };
  const minimum = ZIP64_END_BYTES + ZIP64_LOCATOR_BYTES + END_FIXED;
  if (fileLength < minimum)
    throw new BzxError("not_bzx", "the file is shorter than its end records");

  // The end record is the one that ends exactly at the end of the file; its comment is canonical JSON,
  // which escapes every control character, so it cannot hold the end record's signature.
  let end = -1;
  const lowest = Math.max(0, fileLength - END_FIXED - MAX16);
  for (let at = fileLength - END_FIXED; at >= Math.max(lowest, tailOffset); at--) {
    if (u32(at) === SIG_END && at + END_FIXED + u16(at + 20) === fileLength) {
      end = at;
      break;
    }
  }
  if (end === -1) {
    // Read again from where every end record fits, so the next read needs no third for them.
    if (tailOffset > lowest)
      throw new BzxShortTailError(Math.max(0, fileLength - BZX_END_MAX_BYTES));
    throw new BzxError("not_bzx", "no end of central directory record ends the file");
  }
  if (end < ZIP64_END_BYTES + ZIP64_LOCATOR_BYTES) {
    throw new BzxError("not_bzx", "no ZIP64 end records before the end record");
  }
  // The ZIP64 end record and its locator lie just before the end record: ask for both at once.
  const zip64End = end - ZIP64_LOCATOR_BYTES - ZIP64_END_BYTES;
  index(zip64End, ZIP64_END_BYTES + ZIP64_LOCATOR_BYTES);
  if (
    u16(end + 4) !== 0 ||
    u16(end + 6) !== 0 ||
    u16(end + 8) !== MAX16 ||
    u16(end + 10) !== MAX16 ||
    u32(end + 12) !== MAX32 ||
    u32(end + 16) !== MAX32
  ) {
    throw new BzxError("field", "the end of central directory record is not the rule's");
  }

  const locator = end - ZIP64_LOCATOR_BYTES;
  if (u32(locator) !== SIG_ZIP64_LOCATOR) throw new BzxError("not_bzx", "no ZIP64 locator");
  if (u32(locator + 4) !== 0 || u32(locator + 16) !== 1) {
    throw new BzxError("field", "the ZIP64 locator names more than one disk");
  }
  if (u64(locator + 8, "the ZIP64 end record's offset") !== zip64End) {
    throw new BzxError("layout", "the ZIP64 end record does not lie just before its locator");
  }
  if (u32(zip64End) !== SIG_ZIP64_END) throw new BzxError("not_bzx", "no ZIP64 end record");
  if (u64(zip64End + 4, "the ZIP64 end record's size") !== ZIP64_END_BYTES - 12) {
    throw new BzxError("field", "the ZIP64 end record has extensible data");
  }
  if (u16(zip64End + 12) !== BZX_ZIP_VERSION || u16(zip64End + 14) !== BZX_ZIP_VERSION) {
    throw new BzxError("version", "the ZIP64 end record's versions are not 0x002D");
  }
  if (u32(zip64End + 16) !== 0 || u32(zip64End + 20) !== 0) {
    throw new BzxError("field", "the ZIP64 end record names a disk other than 0");
  }
  const count = u64(zip64End + 24, "the entry count");
  if (u64(zip64End + 32, "the entry count") !== count) {
    throw new BzxError("field", "the ZIP64 end record's two counts differ");
  }
  const centralSize = u64(zip64End + 40, "the central directory's size");
  const centralOffset = u64(zip64End + 48, "the central directory's offset");
  if (centralOffset + centralSize !== zip64End) {
    throw new BzxError("layout", "the central directory does not end at the ZIP64 end record");
  }
  if (count === 0) throw new BzxError("no_root", "the archive has no entry");
  // A record is 75 to 74 + 65535 bytes (46 fixed, a name of 1 to 65535 bytes, the 28-byte field).
  if (
    centralSize < count * (CENTRAL_FIXED + 1 + CENTRAL_ZIP64_EXTRA) ||
    centralSize > count * (CENTRAL_FIXED + MAX16 + CENTRAL_ZIP64_EXTRA)
  ) {
    throw new BzxError("layout", "the central directory's size does not fit its count");
  }

  const entries: BzxDirectoryEntry[] = [];
  const names: Uint8Array[] = [];
  let at = centralOffset;
  let expectedOffset = 0;
  for (let n = 0; n < count; n++) {
    if (at + CENTRAL_FIXED > zip64End || u32(at) !== SIG_CENTRAL) {
      throw new BzxError("not_bzx", `central directory record ${n} is missing`);
    }
    const flags = u16(at + 8);
    if (flags & FLAGS_ENCRYPTION || u16(at + 10) === METHOD_AES) {
      throw new BzxError("encrypted", `entry ${n} is encrypted`);
    }
    if (flags & FLAG_DATA_DESCRIPTOR) {
      throw new BzxError("data_descriptor", `entry ${n} has a data descriptor`);
    }
    if (u16(at + 4) !== BZX_ZIP_VERSION || u16(at + 6) !== BZX_ZIP_VERSION) {
      throw new BzxError("version", `entry ${n}'s versions are not 0x002D`);
    }
    if (
      flags !== FLAG_UTF8 ||
      u16(at + 10) !== 0 ||
      u16(at + 12) !== DOS_TIME ||
      u16(at + 14) !== DOS_DATE ||
      u32(at + 20) !== MAX32 ||
      u32(at + 24) !== MAX32 ||
      u16(at + 30) !== CENTRAL_ZIP64_EXTRA ||
      u16(at + 32) !== 0 ||
      u16(at + 34) !== 0 ||
      u16(at + 36) !== 0 ||
      u32(at + 38) !== 0 ||
      u32(at + 42) !== MAX32
    ) {
      throw new BzxError("field", `entry ${n}'s central directory record is not the rule's`);
    }
    const nameLength = u16(at + 28);
    const extra = at + CENTRAL_FIXED + nameLength;
    if (extra + CENTRAL_ZIP64_EXTRA > zip64End) {
      throw new BzxError("layout", `entry ${n}'s record runs past the central directory`);
    }
    if (u16(extra) !== ZIP64_TAG || u16(extra + 2) !== 24) {
      throw new BzxError("field", `entry ${n}'s extra field is not the 28-byte ZIP64 field`);
    }
    const nameBytes = tail.subarray(index(at + CENTRAL_FIXED, nameLength), index(extra, 0));
    let name: string;
    try {
      name = utf8Strict.decode(nameBytes);
    } catch {
      throw new BzxError("path", `entry ${n}'s name is not UTF-8`);
    }
    const problem = pathProblem(name);
    if (problem !== null) throw new BzxError("path", `${JSON.stringify(name)} ${problem}`);
    const size = u64(extra + 4, "an entry's size");
    if (u64(extra + 12, "an entry's size") !== size) {
      throw new BzxError("field", `entry ${n} is compressed`);
    }
    const localHeaderOffset = u64(extra + 20, "an entry's offset");
    if (localHeaderOffset !== expectedOffset) {
      throw new BzxError("layout", `entry ${n} does not follow the one before it`);
    }
    const dataOffset = localHeaderOffset + BZX_LOCAL_HEADER_BYTES + nameLength;
    expectedOffset = dataOffset + size;
    if (n > 0) {
      const previous = entries[n - 1] as BzxDirectoryEntry;
      const order = compareEntries(
        { path: previous.name, name: names[n - 1] as Uint8Array },
        { path: name, name: nameBytes },
      );
      if (order >= 0) throw new BzxError("order", `${JSON.stringify(name)} is out of order`);
    } else if (name !== ROOT) {
      throw new BzxError("order", "the first entry is not the root zarr.json");
    }
    entries.push({ name, size, crc32: u32(at + 16), localHeaderOffset, dataOffset });
    names.push(nameBytes);
    at = extra + CENTRAL_ZIP64_EXTRA;
  }
  if (at !== zip64End)
    throw new BzxError("layout", "the central directory has bytes after its records");
  if (expectedOffset !== centralOffset) {
    throw new BzxError("layout", "the last entry does not end at the central directory");
  }
  const conflict = conflictOf(new Set(entries.map((e) => e.name)));
  if (conflict !== null) {
    throw new BzxError("path_conflict", `${JSON.stringify(conflict)} is an object and a directory`);
  }

  let comment: string;
  try {
    comment = utf8Strict.decode(tail.subarray(index(end + END_FIXED, 0)));
  } catch {
    throw new BzxError("comment", "the comment is not UTF-8");
  }
  const { format, formatVersion } = commentFields(comment);
  return {
    entries,
    format,
    formatVersion,
    centralDirectoryOffset: centralOffset,
    centralDirectorySize: centralSize,
  };
}
