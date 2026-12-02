/**
 * Whether a credited upstream is openly accessible (ADR 0086, amendment 2026-11-28, review round 1):
 * the access-rights statement of its DataCite record and the repository's own access field where
 * one is read. Pure: the Worker fetches the records (`backend/src/services/upstream-access.ts`).
 *
 * Open only when some record says open and none says otherwise; a restricted, embargoed or closed
 * statement anywhere wins, and a record that says nothing leaves the access unknown.
 */

export type UpstreamAccess = "open" | "restricted" | "embargoed" | "closed" | "unknown";

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** One record's word on access: a closed word, or null when it says nothing. */
type Word = Exclude<UpstreamAccess, "unknown"> | null;

function accessWord(text: string): Word {
  const t = text.trim().toLowerCase();
  const m =
    /^info:eu-repo\/semantics\/(open|restricted|embargoed|closed|metadataonly)access$/.exec(t) ??
    /^(open|restricted|embargoed|closed|metadata[ -]?only) ?access$/.exec(t);
  if (m) {
    const w = (m[1] as string).replace(/[ -]/g, "");
    return w === "metadataonly" ? "closed" : (w as Word);
  }
  // COAR access-rights concepts: open access c_abf2, embargoed c_f1cf, restricted c_16ec,
  // metadata only c_14cb.
  const coar =
    /^https?:\/\/vocabularies\.coar-repositories\.org\/access_rights\/(c_[0-9a-f]{4})\/?$/.exec(t);
  if (coar) {
    return (
      ({ c_abf2: "open", c_f1cf: "embargoed", c_16ec: "restricted", c_14cb: "closed" } as const)[
        coar[1] as "c_abf2"
      ] ?? null
    );
  }
  return null;
}

/** The access words of a DataCite record's `rightsList` (its access-rights statements). */
export function dataciteAccessWords(attributes: unknown): Word[] {
  const list = isRecord(attributes) ? attributes.rightsList : null;
  if (!Array.isArray(list)) return [];
  const out: Word[] = [];
  for (const r of list) {
    if (!isRecord(r)) continue;
    for (const v of [r.rightsUri, r.rights, r.rightsIdentifier]) {
      if (typeof v === "string") {
        const w = accessWord(v);
        if (w) {
          out.push(w);
          break;
        }
      }
    }
  }
  return out;
}

/** Zenodo's word (`/api/records/<id>`): `metadata.access_right`, and a record that is not published is closed. */
export function zenodoAccessWord(body: unknown): Word {
  if (!isRecord(body)) return null;
  if (body.status !== undefined && body.status !== "published") return "closed";
  const meta = isRecord(body.metadata) ? body.metadata : {};
  const a = meta.access_right;
  return a === "open" || a === "restricted" || a === "embargoed" || a === "closed" ? a : null;
}

/** figshare's word (`/v2/articles/<id>`): embargoed or confidential, else open. */
export function figshareAccessWord(body: unknown): Word {
  if (!isRecord(body)) return null;
  if (body.is_embargoed === true) return "embargoed";
  if (body.is_confidential === true) return "restricted";
  return body.is_embargoed === false ? "open" : null;
}

/** A Dataverse dataset's word (`/api/datasets/:persistentId/`): a restricted file, else open. */
export function dataverseAccessWord(body: unknown): Word {
  const data = isRecord(body) && isRecord(body.data) ? body.data : null;
  const v = data && isRecord(data.latestVersion) ? data.latestVersion : null;
  if (!v || !Array.isArray(v.files)) return null;
  if (v.files.some((f) => isRecord(f) && f.restricted === true)) return "restricted";
  return v.versionState === "RELEASED" ? "open" : null;
}

/** The access the records say together: any restrictive word wins; open needs one open word. */
export function combineAccess(words: readonly Word[]): UpstreamAccess {
  for (const w of ["closed", "restricted", "embargoed"] as const) if (words.includes(w)) return w;
  return words.includes("open") ? "open" : "unknown";
}
