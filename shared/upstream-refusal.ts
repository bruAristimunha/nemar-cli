/**
 * A copy OpenNeuro refuses (ADR 0158 and its amendment of 2026-12-05): the one definition of what
 * the CLI's copy phase writes for it and what the Worker reads back.
 *
 * The CLI (`batchServerSideCopy` in `src/lib/s3-server-copy.ts`) tries a signed server-side read
 * of the current key, then an anonymous read of the versioned URL with curl, and writes one error
 * text per failed object. The onboard workflow forwards the shard's failure line and its first
 * object lines into `import_jobs.last_error`, and the Worker's quarantine recovery and retry lanes
 * read the texts there. Both sides import this module, so there is no second copy to keep pinned.
 */

/**
 * The words that mark a copy OpenNeuro refused. The Worker appends them, after the upstream
 * marker, to a refused copy it recognizes by its object texts, and the CLI's copy phase prints
 * them in its own marker line when every failed object of a shard was refused
 * (`formatCopyFailureMessage` in `src/lib/import-openneuro.ts`). The fast first retry leaves out
 * any job whose error carries them, since only OpenNeuro can change that outcome. No `%` or `_`,
 * so an SQL LIKE reads them literally.
 */
export const UPSTREAM_REFUSAL_PHRASE = "OpenNeuro refuses these objects";

/**
 * What a signed server-side read of an object OpenNeuro refuses answers: `aws s3 cp` fails at
 * HeadObject on the source with HTTP 403. The CLI reads it to tell a signed refusal from any other
 * server-side failure, and the refused-object texts below are built from it.
 */
export const SIGNED_READ_REFUSAL =
  "An error occurred (403) when calling the HeadObject operation: Forbidden";

/** The signed half of a refused object's text, as `batchServerSideCopy` writes it. */
const REFUSED_SIGNED_READ = `server-side failed (fatal error: ${SIGNED_READ_REFUSAL})`;

/**
 * One failed object of a copy shard whose source OpenNeuro refuses, in the LEGACY text: the signed
 * server-side read of the current key answers 403 at HeadObject, and the anonymous read of the
 * versioned whereis URL fails with `curl exit 22`. CLIs before nemar-cli #2641 ran `curl -sf`,
 * which exits 22 on any HTTP error and says nothing more, so this text does not tell a 403 from a
 * 5xx; rows those CLIs wrote stay recoverable through it.
 */
export const UPSTREAM_OBJECT_REFUSAL = `${REFUSED_SIGNED_READ}; fallback failed (curl exit 22)`;

/** What `curl -sfS` prints for an anonymous read that answered `status` (curl exit 22). */
function curlHttpError(status: number): string {
  return `curl: (22) The requested URL returned error: ${status}`;
}

/**
 * Every text of one refused object: the legacy one above, and the two the CLI writes from
 * nemar-cli #2641 on, where `curl -sfS` names the status of the anonymous read. A signed 403
 * followed by an anonymous 403 or 404 is a refusal: the object cannot be had from OpenNeuro either
 * way. Any other answer of the anonymous read (a 5xx, a timeout, a connection error) is not one
 * and takes the ordinary retry path. `isUpstreamRefusal` in `src/lib/s3-server-copy.ts` marks the
 * same objects `upstreamDenied` from the two reads themselves. The status texts follow curl's
 * wording: an older curl that prints "error: 403 Forbidden" is not matched, which fails safe (not
 * a refusal), and the CLI's marker line does not depend on it.
 */
export const UPSTREAM_OBJECT_REFUSAL_TEXTS: readonly string[] = [
  UPSTREAM_OBJECT_REFUSAL,
  `${REFUSED_SIGNED_READ}; fallback failed (${curlHttpError(403)})`,
  `${REFUSED_SIGNED_READ}; fallback failed (${curlHttpError(404)})`,
];

/**
 * The words the CLI's copy phase puts in the summary of a MIXED shard's failure line: some failed
 * objects were refused by OpenNeuro and at least one failed another way
 * (`formatCopyFailureMessage` in `src/lib/import-openneuro.ts`). They sit before the per-object
 * texts, so the reporter's 600-character cut never removes them. The CLI prints only the first
 * five failed objects and the reporter cuts the rest, so the object texts that remain visible can
 * all be refusals while the shard is not; these words are how the Worker knows.
 */
export const MIXED_SHARD_PHRASE = "the others failed for another reason";

/** Public diagnostic for a shard whose failures were all refused by OpenNeuro. The Worker classifies by the upstream marker line. */
export const COPY_OBJECT_REFUSED = "copy-object-refused";

/**
 * True when a copy shard's failure line names only objects OpenNeuro refuses: the message is a
 * copy shard's (`[copy i/n] k of m files failed ...`), every failed object in it carries one of
 * {@link UPSTREAM_OBJECT_REFUSAL_TEXTS}, and at least one does. The reporter cuts the message at
 * 600 characters, so a last object whose text is a prefix of a refusal counts as one; any other
 * failure (another status, another fallback error, no S3 source) makes it false. A line that
 * carries {@link MIXED_SHARD_PHRASE} is false whatever its visible objects say: the CLI itself
 * saw a failure of another kind in that shard.
 */
export function isUpstreamObjectRefusal(lastError: string | null | undefined): boolean {
  const msg = lastError ?? "";
  if (!/^\[copy \d+\/\d+\] \d+ of \d+ files failed /.test(msg)) return false;
  if (msg.includes(MIXED_SHARD_PHRASE)) return false;
  const opener = "server-side failed (";
  let refused = 0;
  for (let at = msg.indexOf(opener); at !== -1; at = msg.indexOf(opener, at + opener.length)) {
    const rest = msg.slice(at);
    if (UPSTREAM_OBJECT_REFUSAL_TEXTS.some((text) => rest.startsWith(text))) {
      refused++;
      continue;
    }
    // A cut tail is a prefix of a refusal and reaches the end of the message.
    if (!UPSTREAM_OBJECT_REFUSAL_TEXTS.some((text) => text.startsWith(rest))) return false;
  }
  return refused > 0;
}
