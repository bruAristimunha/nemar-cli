/**
 * The reads behind `shared/upstream-access.ts`: whether the credited upstream a batch
 * acknowledgment of recording dates rests on is openly accessible (ADR 0086, amendment
 * 2026-11-28). One DataCite read, and one read of the repository's own record for Zenodo, figshare
 * and the Dataverse installations of `DATAVERSE_HOSTS`. A read that fails, or a record that says
 * nothing, is `unknown`, which is not eligible.
 */

import {
  DATAVERSE_HOSTS,
  DEFAULT_BASES,
  type LineageSource,
  type RegistryBases,
} from "../../../shared/license-lineage.js";
import {
  type UpstreamAccess,
  combineAccess,
  dataciteAccessWords,
  dataverseAccessWord,
  figshareAccessWord,
  zenodoAccessWord,
} from "../../../shared/upstream-access.js";

const TIMEOUT_MS = 15_000;

type Got = { ok: true; body: unknown } | { ok: false };

async function getJson(url: string): Promise<Got> {
  try {
    const res = await fetch(url, {
      headers: { Accept: "application/json", "User-Agent": "NEMAR-API (upstream access)" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.body?.cancel();
      return { ok: false };
    }
    return { ok: true, body: await res.json() };
  } catch {
    return { ok: false };
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const DATAVERSE_LANDING =
  /^https:\/\/([a-z0-9.-]+)\/(?:citation|dataset\.xhtml)\?(?:[^#]*&)?persistentId=(doi:10\.\d{4,9}\/[^&#\s]+)/i;

/** The credited upstream's access, from its own records. */
export async function readUpstreamAccess(
  source: Pick<LineageSource, "id" | "resolver" | "raw">,
  bases: RegistryBases = DEFAULT_BASES,
): Promise<UpstreamAccess> {
  // OpenNeuro's snapshot was read anonymously, so it is public; PhysioNet states its policy.
  if (source.resolver === "openneuro") return "open";
  if (source.resolver === "physionet")
    return /\bOpen\b/.test(source.raw ?? "") ? "open" : "unknown";
  if (source.resolver !== "datacite") return "unknown";
  const doi = source.id.toLowerCase();
  const dc = await getJson(`${bases.datacite}/dois/${encodeURIComponent(doi)}`);
  if (!dc.ok) return "unknown";
  const attrs = isRecord(dc.body) && isRecord(dc.body.data) ? dc.body.data.attributes : null;
  const words = dataciteAccessWords(attrs);
  const zenodo = /^10\.5281\/zenodo\.(\d+)$/.exec(doi);
  const figshare = /^10\.6084\/m9\.figshare\.(\d+)(?:\.v(\d+))?$/.exec(doi);
  const landing = isRecord(attrs) && typeof attrs.url === "string" ? attrs.url : "";
  const dataverse = DATAVERSE_LANDING.exec(landing);
  if (zenodo) {
    const z = await getJson(`${bases.zenodo}/records/${zenodo[1]}`);
    if (!z.ok) return "unknown";
    const word = zenodoAccessWord(z.body);
    // A repository record that answers but says nothing (or a state it does not release) is
    // unknown: DataCite's word never stands in for the repository's own.
    if (word === null) return "unknown";
    words.push(word);
  } else if (figshare) {
    const f = await getJson(
      `${bases.figshare}/v2/articles/${figshare[1]}${figshare[2] ? `/versions/${figshare[2]}` : ""}`,
    );
    if (!f.ok) return "unknown";
    const word = figshareAccessWord(f.body);
    if (word === null) return "unknown";
    words.push(word);
  } else if (dataverse && DATAVERSE_HOSTS.has((dataverse[1] as string).toLowerCase())) {
    const host = (dataverse[1] as string).toLowerCase();
    const v = await getJson(
      `${bases.dataverse}${host}/api/datasets/:persistentId/?persistentId=${encodeURIComponent(decodeURIComponent(dataverse[2] as string))}`,
    );
    if (!v.ok) return "unknown";
    const word = dataverseAccessWord(v.body);
    if (word === null) return "unknown";
    words.push(word);
  }
  return combineAccess(words);
}
