/**
 * Unit and integration tests for the native LabStreamingLayer `.xdf` reader (`shared/readers/xdf.ts`;
 * issue #2951): XDF 1.0 magic, chunk framing (1/4/8-byte length fields), XML FileHeader /
 * StreamHeader / StreamFooter screening, skipping large binary Sample payloads, and end-to-end
 * `screenLocalDataset` coverage.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type RangeSource,
  bufferSource,
  cachedSource,
  formatCoverage,
  readerFor,
} from "../shared/identifier-readers";
import { XDF_READER, XDF_READER_LIMITS } from "../shared/readers/xdf";
import { screenLocalDataset } from "../src/lib/dataset-screen";

const enc = new TextEncoder();
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nemar-xdf-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop() as string;
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Build a single XDF 1.0 chunk with 1-, 4-, or 8-byte variable length prefix. */
function xdfChunk(tag: number, payload: Uint8Array, numLengthBytes: 1 | 4 | 8 = 4): Uint8Array {
  const chunkLength = 2 + payload.length;
  const header = new Uint8Array(1 + numLengthBytes + 2);
  const view = new DataView(header.buffer);
  header[0] = numLengthBytes;
  if (numLengthBytes === 1) {
    view.setUint8(1, chunkLength);
  } else if (numLengthBytes === 4) {
    view.setUint32(1, chunkLength, true);
  } else {
    view.setBigUint64(1, BigInt(chunkLength), true);
  }
  view.setUint16(1 + numLengthBytes, tag, true);
  const out = new Uint8Array(header.length + payload.length);
  out.set(header, 0);
  out.set(payload, header.length);
  return out;
}

function streamPayload(streamId: number, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + body.length);
  new DataView(out.buffer).setUint32(0, streamId, true);
  out.set(body, 4);
  return out;
}

function buildXdf(chunks: Uint8Array[]): Uint8Array {
  const magic = enc.encode("XDF:");
  const total = magic.length + chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(total);
  out.set(magic, 0);
  let at = magic.length;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

const CLEAN_FILE_HEADER = `<?xml version="1.0"?><info><version>1.0</version></info>`;
const CLEAN_STREAM_HEADER = [
  `<?xml version="1.0"?>`,
  "<info>",
  "<name>BioSemi</name>",
  "<type>EEG</type>",
  "<channel_count>64</channel_count>",
  "<nominal_srate>512</nominal_srate>",
  "<hostname>EEG-LAB-01</hostname>",
  "<desc><subject><id>sub-01</id></subject><manufacturer>BioSemi</manufacturer></desc>",
  "</info>",
].join("");
const CLEAN_STREAM_FOOTER = `<?xml version="1.0"?><info><first_timestamp>10.0</first_timestamp><last_timestamp>120.5</last_timestamp><sample_count>56576</sample_count></info>`;

async function scanBytes(bytes: Uint8Array, path = "sourcedata/sub-01/sub-01_task-mobi.xdf") {
  const src = cachedSource(bufferSource(bytes), XDF_READER_LIMITS);
  const result = await XDF_READER.scan(src, path, XDF_READER_LIMITS);
  return { result, tally: src.tally };
}

describe("xdf reader registration and coverage", () => {
  test("matches .xdf files and counts them under xdf reader", () => {
    expect(readerFor("sourcedata/sub-01/session.xdf")?.id).toBe("xdf");
    expect(readerFor("sub-01/eeg/sub-01_task-mobi_eeg.XDF")?.id).toBe("xdf");
    expect(formatCoverage(["sourcedata/sub-01/session.xdf"])).toEqual({
      byReader: { xdf: 1 },
      unscreened: {},
    });
  });
});

describe("xdf reader unit checks", () => {
  test("clean XDF with FileHeader, StreamHeader, Samples, ClockOffset, Boundary, and StreamFooter is complete", async () => {
    const xdf = buildXdf([
      xdfChunk(1, enc.encode(CLEAN_FILE_HEADER), 1),
      xdfChunk(2, streamPayload(1, enc.encode(CLEAN_STREAM_HEADER)), 4),
      xdfChunk(3, streamPayload(1, new Uint8Array(4096).fill(0xaa)), 4),
      xdfChunk(4, streamPayload(1, new Uint8Array(16)), 1),
      xdfChunk(5, new Uint8Array(16).fill(0x55), 1),
      xdfChunk(6, streamPayload(1, enc.encode(CLEAN_STREAM_FOOTER)), 8),
    ]);
    const { result } = await scanBytes(xdf);
    expect(result.coverage).toBe("complete");
    expect(result.findings).toEqual([]);
  });

  test("skips huge binary Sample chunks without reading their payload bytes", async () => {
    const hugeSamplesLen = 16 * 1024 * 1024; // 16 MiB (> 8 MiB reader maxBytes)
    const headerChunks = buildXdf([
      xdfChunk(1, enc.encode(CLEAN_FILE_HEADER), 1),
      xdfChunk(2, streamPayload(1, enc.encode(CLEAN_STREAM_HEADER)), 4),
    ]);
    const sampleChunkHeader = new Uint8Array(1 + 4 + 2);
    const view = new DataView(sampleChunkHeader.buffer);
    sampleChunkHeader[0] = 4;
    view.setUint32(1, 2 + 4 + hugeSamplesLen, true);
    view.setUint16(5, 3, true); // Tag 3 = Samples

    const footerChunk = xdfChunk(6, streamPayload(1, enc.encode(CLEAN_STREAM_FOOTER)), 4);
    const totalSize =
      headerChunks.length + sampleChunkHeader.length + 4 + hugeSamplesLen + footerChunk.length;
    const footerOffset = totalSize - footerChunk.length;

    let bytesServed = 0;
    const virtualSource: RangeSource = {
      size: totalSize,
      async read(offset, length) {
        const end = Math.min(totalSize, offset + length);
        const out = new Uint8Array(Math.max(0, end - offset));
        for (let i = 0; i < out.length; i++) {
          const pos = offset + i;
          if (pos < headerChunks.length) {
            out[i] = headerChunks[pos] as number;
          } else if (pos < headerChunks.length + sampleChunkHeader.length) {
            out[i] = sampleChunkHeader[pos - headerChunks.length] as number;
          } else if (pos >= footerOffset) {
            out[i] = footerChunk[pos - footerOffset] as number;
          }
        }
        bytesServed += out.length;
        return out;
      },
    };

    const cached = cachedSource(virtualSource, XDF_READER_LIMITS);
    const result = await XDF_READER.scan(cached, "sourcedata/huge.xdf", XDF_READER_LIMITS);
    expect(result.coverage).toBe("complete");
    expect(result.findings).toEqual([]);
    // Only the initial page and the footer page should have been read, never the 16 MiB samples.
    expect(bytesServed).toBeLessThan(256 * 1024);
  });

  test("flags subject name and identifier elements in StreamHeader XML as direct identifiers", async () => {
    const xml = [
      `<?xml version="1.0"?>`,
      "<info>",
      "<name>ActiCHamp</name>",
      "<type>EEG</type>",
      "<desc>",
      "<subject><name>Jane Doe</name><dob>1991-04-22</dob><mrn>MRN-998877</mrn></subject>",
      "</desc>",
      "</info>",
    ].join("");
    const xdf = buildXdf([xdfChunk(2, streamPayload(1, enc.encode(xml)), 4)]);
    const { result } = await scanBytes(xdf);
    expect(result.coverage).toBe("complete");
    const kinds = result.findings.map((f) => f.kind);
    expect(kinds).toContain("xdf-subject-name");
    expect(kinds).toContain("xdf-identifier-field");
    expect(result.findings.every((f) => f.severity === "identifier")).toBe(true);
    expect(JSON.stringify(result.findings)).not.toContain("Jane");
    expect(JSON.stringify(result.findings)).not.toContain("Doe");
    expect(JSON.stringify(result.findings)).not.toContain("998877");
  });

  test("allows year-only birthdate (1 January) and flags acquisition dates as xdf-header-date", async () => {
    const xml = [
      `<?xml version="1.0"?>`,
      "<info>",
      "<name>EEGStream</name>",
      "<datetime>2025-06-19T14:20:00</datetime>",
      "<desc><birthdate>1990-01-01</birthdate></desc>",
      "</info>",
    ].join("");
    const xdf = buildXdf([xdfChunk(2, streamPayload(1, enc.encode(xml)), 4)]);
    const { result } = await scanBytes(xdf);
    expect(result.coverage).toBe("complete");
    expect(result.findings.map((f) => f.kind)).toEqual(["xdf-header-date"]);
    expect(result.findings[0]?.severity).toBe("review");
  });

  test("flags local user paths, contact emails, and XML comments", async () => {
    const xml = [
      `<?xml version="1.0"?>`,
      "<!-- recorded by dr.smith@clinic.org -->",
      "<info>",
      "<name>PupilCapture</name>",
      "<desc><notes>saved to C:\\Users\\jsmith\\Desktop\\session.xdf</notes></desc>",
      "</info>",
    ].join("");
    const xdf = buildXdf([xdfChunk(2, streamPayload(1, enc.encode(xml)), 4)]);
    const { result } = await scanBytes(xdf);
    expect(result.coverage).toBe("complete");
    const kinds = result.findings.map((f) => f.kind);
    expect(kinds).toContain("local-user-path");
    expect(kinds).toContain("xdf-freetext");
    expect(JSON.stringify(result.findings)).not.toContain("jsmith");
    expect(JSON.stringify(result.findings)).not.toContain("smith@clinic");
  });

  test("non-XDF file returns not-applicable; truncated or invalid chunk framing returns partial (corrupt)", async () => {
    const placeholder = await scanBytes(
      enc.encode("XDF placeholder: never read; no reader is registered for .xdf\n"),
    );
    expect(placeholder.result.coverage).toBe("not-applicable");

    const tooShort = await scanBytes(new Uint8Array([0x58, 0x44]));
    expect(tooShort.result.coverage).toBe("partial");
    expect(tooShort.result.incomplete).toBe("corrupt");

    // Valid magic followed by invalid NumLengthBytes = 3
    const badChunk = await scanBytes(new Uint8Array([0x58, 0x44, 0x46, 0x3a, 0x03, 0x00, 0x00]));
    expect(badChunk.result.coverage).toBe("partial");
    expect(badChunk.result.incomplete).toBe("corrupt");
  });
});

describe("xdf end-to-end via screenLocalDataset", () => {
  test("clean dataset with native .xdf achieves clean status with zero unscreened formats", async () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "sourcedata", "sub-01"), { recursive: true });
    writeFileSync(
      join(dir, "dataset_description.json"),
      JSON.stringify({ Name: "MoBI XDF Test", BIDSVersion: "1.9.0" }),
    );
    const xdf = buildXdf([
      xdfChunk(1, enc.encode(CLEAN_FILE_HEADER), 1),
      xdfChunk(2, streamPayload(1, enc.encode(CLEAN_STREAM_HEADER)), 4),
      xdfChunk(3, streamPayload(1, new Uint8Array(512)), 4),
      xdfChunk(6, streamPayload(1, enc.encode(CLEAN_STREAM_FOOTER)), 4),
    ]);
    writeFileSync(join(dir, "sourcedata", "sub-01", "sub-01_task-mobi.xdf"), xdf);

    const screen = await screenLocalDataset(dir, { committed: false });
    expect(screen.status).toBe("clean");
    expect(screen.report.scan?.unscreened_formats).toEqual({});
    expect(screen.report.scan?.read_by_format?.xdf).toEqual({
      files: 1,
      read: 1,
      partial: 0,
      failed: 0,
    });
  });

  test("dataset with PII in .xdf StreamHeader produces direct-identifiers verdict", async () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "sourcedata", "sub-01"), { recursive: true });
    writeFileSync(
      join(dir, "dataset_description.json"),
      JSON.stringify({ Name: "MoBI XDF PII", BIDSVersion: "1.9.0" }),
    );
    const piiXml = `<?xml version="1.0"?><info><name>EEG</name><desc><patient_name>Alice Cooper</patient_name></desc></info>`;
    const xdf = buildXdf([xdfChunk(2, streamPayload(1, enc.encode(piiXml)), 4)]);
    writeFileSync(join(dir, "sourcedata", "sub-01", "sub-01_task-mobi.xdf"), xdf);

    const screen = await screenLocalDataset(dir, { committed: false });
    expect(screen.status).toBe("direct-identifiers");
    expect(screen.report.scan?.findings_by_kind?.["xdf-identifier-field"]).toBe(1);
  });
});
