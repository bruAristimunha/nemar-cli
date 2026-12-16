/**
 * Native LabStreamingLayer `.xdf` reader (XDF 1.0 specification; issue #2951).
 *
 * Layout (https://github.com/sccn/xdf/wiki/Specifications):
 * - 4-byte magic `"XDF:"` (`58 44 46 3A`). A file of 4+ bytes without this magic is another
 *   format (`not-applicable`); a file shorter than 4 bytes is `partial` (`corrupt`).
 * - Sequence of chunks: `NumLengthBytes` (1 byte: `1`, `4`, or `8`), `Length` (unsigned LE
 *   integer of `NumLengthBytes` bytes, covering `Tag` + payload), `Tag` (2-byte uint16 LE), and
 *   `Length - 2` bytes of payload:
 *   - Tag 1 (`FileHeader`): UTF-8 XML document.
 *   - Tag 2 (`StreamHeader`): 4-byte `StreamId` (uint32 LE) + UTF-8 XML document.
 *   - Tag 3 (`Samples`), Tag 4 (`ClockOffset`), Tag 5 (`Boundary`): binary data skipped by
 *     seeking directly past `Length` without reading payload bytes.
 *   - Tag 6 (`StreamFooter`): 4-byte `StreamId` (uint32 LE) + UTF-8 XML document.
 *
 * All XML header/footer chunks are parsed in bounded memory without external dependencies and
 * screened for identifier-named elements (`xdf-identifier-field`), person/subject name elements
 * (`xdf-subject-name`), acquisition dates finer than year (`xdf-header-date`), local user paths
 * (`local-user-path`), and contact details (`xdf-freetext`).
 */

// Types only: the registry imports the readers, so a runtime import back would be a cycle.
import type {
  FormatReader,
  RangeSource,
  ReaderIncompleteReason,
  ReaderLimits,
  ReaderResult,
} from "../identifier-readers";
import {
  BIRTH_KEYS,
  type Finding,
  canonical,
  datePrecision,
  hasDateFinerThanYear,
  identifierKeySeverity,
  mergeNameDigests,
  nameFinding,
  shapeOf,
} from "../identifier-scan";
import { EMPTY_VALUES } from "./hdf5-generic";
import { isPersonField } from "./person-fields";
import { readSubjectId } from "./snirf";
import { capText, decodeHeader, freeTextFindings } from "./text-header";

/** XDF 1.0 magic bytes: ASCII `"XDF:"`. */
const XDF_MAGIC = [0x58, 0x44, 0x46, 0x3a] as const;

/** Maximum XML bytes read from any single FileHeader / StreamHeader / StreamFooter chunk. */
export const XDF_MAX_XML_BYTES = 1024 * 1024;

/** Maximum total chunks walked before stopping with `partial` (`limit`). */
export const XDF_MAX_CHUNKS = 50_000;

/** Reader limits: bounded reads and bytes; binary sample chunks are skipped via seeking. */
export const XDF_READER_LIMITS: ReaderLimits = {
  maxBytes: 8 * 1024 * 1024,
  maxReads: 512,
  maxInflatedBytes: 0,
  timeMs: 60_000,
};

/** Parent XML elements whose child `<name>` names a person rather than a stream or channel. */
const PERSON_CONTAINERS = new Set([
  "subject",
  "participant",
  "patient",
  "person",
  "experimenter",
  "operator",
]);

/** Canonical XML element names that hold an acquisition or recording date. */
const DATE_TAGS = new Set([
  "datetime",
  "createdat",
  "date",
  "acquisitiondate",
  "recordingdate",
  "starttime",
  "sessiondate",
  "measdate",
  "measurementdate",
]);

const TAG_FILE_HEADER = 1;
const TAG_STREAM_HEADER = 2;
const TAG_STREAM_FOOTER = 6;

function decodeXmlEntities(text: string): string {
  return text.replace(
    /&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g,
    (full, entity: string): string => {
      switch (entity) {
        case "amp":
          return "&";
        case "lt":
          return "<";
        case "gt":
          return ">";
        case "quot":
          return '"';
        case "apos":
          return "'";
        default: {
          const code = entity.startsWith("#x")
            ? Number.parseInt(entity.slice(2), 16)
            : Number.parseInt(entity.slice(1), 10);
          if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return full;
          try {
            return String.fromCodePoint(code);
          } catch {
            return full;
          }
        }
      }
    },
  );
}

interface XmlNode {
  tag: string;
  parent: string | undefined;
  text: string;
}

/**
 * Lightweight, non-backtracking XML text & comment extractor for XDF header/footer XML.
 * Never throws on malformed XML; extracts every well-formed text node and comment in one pass.
 */
function extractXmlNodes(xml: string): { nodes: XmlNode[]; comments: string[] } {
  const nodes: XmlNode[] = [];
  const comments: string[] = [];
  const stack: string[] = [];
  let i = 0;
  const n = xml.length;

  while (i < n) {
    const lt = xml.indexOf("<", i);
    if (lt < 0) {
      const tail = xml.slice(i).trim();
      if (tail !== "" && stack.length > 0) {
        nodes.push({
          tag: stack[stack.length - 1] as string,
          parent: stack.length >= 2 ? stack[stack.length - 2] : undefined,
          text: decodeXmlEntities(tail),
        });
      }
      break;
    }

    if (lt > i && stack.length > 0) {
      const rawText = xml.slice(i, lt).trim();
      if (rawText !== "") {
        nodes.push({
          tag: stack[stack.length - 1] as string,
          parent: stack.length >= 2 ? stack[stack.length - 2] : undefined,
          text: decodeXmlEntities(rawText),
        });
      }
    }

    // XML comment: <!-- ... -->
    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      if (end < 0) {
        comments.push(xml.slice(lt + 4).trim());
        break;
      }
      const comment = xml.slice(lt + 4, end).trim();
      if (comment !== "") comments.push(comment);
      i = end + 3;
      continue;
    }

    // CDATA: <![CDATA[ ... ]]>
    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      const data = (end < 0 ? xml.slice(lt + 9) : xml.slice(lt + 9, end)).trim();
      if (data !== "" && stack.length > 0) {
        nodes.push({
          tag: stack[stack.length - 1] as string,
          parent: stack.length >= 2 ? stack[stack.length - 2] : undefined,
          text: data,
        });
      }
      if (end < 0) break;
      i = end + 3;
      continue;
    }

    // Processing instruction <?...?> or declaration <!...>
    if (xml[lt + 1] === "?" || xml[lt + 1] === "!") {
      const gt = xml.indexOf(">", lt + 2);
      if (gt < 0) break;
      i = gt + 1;
      continue;
    }

    const gt = xml.indexOf(">", lt + 1);
    if (gt < 0) break;

    const inner = xml.slice(lt + 1, gt).trim();
    if (inner.startsWith("/")) {
      const closeName = inner.slice(1).trim().split(/\s+/)[0] ?? "";
      // Pop matching tag if on stack (tolerating minor unclosed tags).
      const idx = stack.lastIndexOf(closeName);
      if (idx >= 0) stack.length = idx;
    } else if (inner.length > 0) {
      const selfClosing = inner.endsWith("/");
      const nameEnd = inner.search(/[\s/]/);
      const tagName = nameEnd < 0 ? inner : inner.slice(0, nameEnd);
      if (tagName !== "" && !selfClosing) {
        stack.push(tagName);
      }
    }
    i = gt + 1;
  }

  return { nodes, comments };
}

/** Screen an XDF FileHeader, StreamHeader, or StreamFooter XML document. */
export function scanXdfXml(
  xml: string,
  path: string,
  location: "xdf.file_header" | "xdf.header" | "xdf.footer",
): { findings: Finding[]; cut: boolean } {
  const { nodes, comments } = extractXmlNodes(xml);
  const findings: Finding[] = [];
  let cut = false;

  const byKey = new Map<string, Finding>();
  const add = (finding: Finding) => {
    const key = `${finding.kind}\0${finding.field}`;
    const existing = byKey.get(key);
    if (existing) {
      mergeNameDigests(existing, finding);
      return;
    }
    byKey.set(key, finding);
    findings.push(finding);
  };

  for (const comment of comments) {
    const res = freeTextFindings(comment, "xdf-freetext", location);
    cut ||= res.cut;
    for (const f of res.findings) add(f);
  }

  for (const { tag, parent, text } of nodes) {
    const capped = capText(text);
    cut ||= capped.cut;
    const value = capped.text.trim();
    if (value === "") continue;

    // Free-text rules (local user paths + email/phone) on every text node.
    const free = freeTextFindings(value, "xdf-freetext", location);
    for (const f of free.findings) add(f);

    const canon = canonical(tag);
    const isEmpty = EMPTY_VALUES.has(value.toLowerCase());

    // 1. Identifier-named XML elements (patient_name, dob, mrn, email, phone, ...).
    const keySeverity = identifierKeySeverity(canon);
    if (keySeverity && !isEmpty) {
      if (BIRTH_KEYS.has(canon)) {
        const prec = datePrecision(value);
        if (prec !== "year") {
          add({
            kind: "xdf-identifier-field",
            severity: "identifier",
            field: `xdf.${canon}`,
            shape: shapeOf(value),
          });
        }
      } else {
        add({
          kind: "xdf-identifier-field",
          severity: keySeverity,
          field: `xdf.${canon}`,
          shape: shapeOf(value),
        });
      }
      continue;
    }

    // 2. Person/subject XML elements (subject, participant, experimenter, <subject><name>, ...).
    const barePerson = parent !== undefined && PERSON_CONTAINERS.has(canonical(parent));
    if (isPersonField(tag, { bareName: barePerson ? "person" : "object" }) && !isEmpty) {
      const reading = readSubjectId(value, path);
      if (reading === "name") {
        add(nameFinding("xdf-subject-name", "identifier", "xdf.subject", value));
      } else if (reading === "freetext") {
        add({
          kind: "xdf-freetext",
          severity: "review",
          field: "xdf.subject",
          shape: shapeOf(value),
        });
      }
      continue;
    }

    // 3. Acquisition date XML elements (datetime, created_at, date, ...).
    if (DATE_TAGS.has(canon) && hasDateFinerThanYear(value)) {
      add({
        kind: "xdf-header-date",
        severity: "review",
        field: "xdf.date",
        shape: shapeOf(value),
      });
    }
  }

  return { findings, cut };
}

function isLimitError(error: unknown): boolean {
  return error instanceof Error && error.name === "LimitExceeded";
}

export const XDF_READER: FormatReader = {
  id: "xdf",
  extensions: [".xdf"],
  limits: XDF_READER_LIMITS,
  version: "1",
  async scan(src: RangeSource, path: string, _limits: ReaderLimits): Promise<ReaderResult> {
    const magic = await src.read(0, 4);
    if (magic.length < 4) return { findings: [], coverage: "partial", incomplete: "corrupt" };
    if (!XDF_MAGIC.every((b, i) => magic[i] === b)) {
      return { findings: [], coverage: "not-applicable" };
    }

    const findings: Finding[] = [];
    const seen = new Map<string, Finding>();
    const add = (finding: Finding) => {
      const key = `${finding.kind}\0${finding.field}`;
      const existing = seen.get(key);
      if (existing) {
        mergeNameDigests(existing, finding);
        return;
      }
      seen.set(key, finding);
      findings.push(finding);
    };

    let offset = 4;
    let chunks = 0;
    let incomplete: ReaderIncompleteReason | undefined;

    try {
      while (chunks < XDF_MAX_CHUNKS) {
        const head = await src.read(offset, 11);
        if (head.length === 0) break;

        const numLen = head[0] as number;
        if (numLen !== 1 && numLen !== 4 && numLen !== 8) {
          incomplete ??= "corrupt";
          break;
        }
        const headerBytes = 1 + numLen + 2;
        if (head.length < headerBytes) {
          incomplete ??= "corrupt";
          break;
        }

        const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
        let chunkLength: number;
        if (numLen === 1) {
          chunkLength = view.getUint8(1);
        } else if (numLen === 4) {
          chunkLength = view.getUint32(1, true);
        } else {
          const big = view.getBigUint64(1, true);
          if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
            incomplete ??= "corrupt";
            break;
          }
          chunkLength = Number(big);
        }

        if (chunkLength < 2) {
          incomplete ??= "corrupt";
          break;
        }

        const tag = view.getUint16(1 + numLen, true);
        const payloadOffset = offset + headerBytes;
        const payloadLength = chunkLength - 2;
        const nextOffset = payloadOffset + payloadLength;
        if (!Number.isSafeInteger(nextOffset) || nextOffset <= offset) {
          incomplete ??= "corrupt";
          break;
        }

        if (tag === TAG_FILE_HEADER || tag === TAG_STREAM_HEADER || tag === TAG_STREAM_FOOTER) {
          const hasStreamId = tag === TAG_STREAM_HEADER || tag === TAG_STREAM_FOOTER;
          if (hasStreamId && payloadLength < 4) {
            incomplete ??= "corrupt";
            break;
          }
          const xmlOffset = hasStreamId ? payloadOffset + 4 : payloadOffset;
          const xmlLength = hasStreamId ? payloadLength - 4 : payloadLength;
          const readLen = Math.min(xmlLength, XDF_MAX_XML_BYTES);
          if (xmlLength > XDF_MAX_XML_BYTES) incomplete ??= "limit";
          if (readLen > 0) {
            const raw = await src.read(xmlOffset, readLen);
            if (raw.length < readLen) incomplete ??= "corrupt";
            if (raw.length > 0) {
              const location =
                tag === TAG_FILE_HEADER
                  ? "xdf.file_header"
                  : tag === TAG_STREAM_HEADER
                    ? "xdf.header"
                    : "xdf.footer";
              const res = scanXdfXml(decodeHeader(raw), path, location);
              for (const f of res.findings) add(f);
              if (res.cut) incomplete ??= "limit";
            }
            if (raw.length < readLen) break;
          }
        }

        offset = nextOffset;
        chunks++;
      }

      if (chunks >= XDF_MAX_CHUNKS) incomplete ??= "limit";
    } catch (error) {
      if (isLimitError(error)) {
        return { findings, coverage: "partial", incomplete: "limit" };
      }
      throw error;
    }

    if (incomplete !== undefined) {
      return { findings, coverage: "partial", incomplete };
    }
    return { findings, coverage: "complete" };
  },
};
