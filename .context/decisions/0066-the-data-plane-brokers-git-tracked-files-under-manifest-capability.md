# ADR 0066: The data plane brokers git-tracked files, and the manifest is the capability list

**Status:** accepted
**Amendment 2026-09-16 (#1419):** The `Accept-Encoding: identity` mechanism described in the
Decision below does not do what it says. The Workers runtime owns that header, so it never
reaches GitHub, and workerd also strips `Content-Length` when it decodes -- so the
manifest-vs-upstream length check this ADR records had never once run in production. The rule
stands; its enforcement moved, and it was strengthened from a length comparison to a content
one. Read "Amendment, 2026-09-16" below before relying on any `Content-Length` statement in
this document. The decision text is left as originally written.
**Amendment 2026-09-28 (#1516):** The Consequences bullet below reading "An edge-cache write
for brokered files is deliberately not here" is superseded -- brokered git-tracked files are
now cached at the edge. Read "Amendment, 2026-09-28" at that bullet for the mechanism and the
argument that made the deferred purge-on-visibility-change design unnecessary.
**Date:** 2026-09-14
**Owner:** Seyed Yahya Shirazi

## Context

About 88 percent of a dataset's manifest entries are git-tracked metadata, not annexed data:
on `on008701`, 2,802 of 3,201 files, 4.1 MB against 14.0 GB. Those entries carried
`raw.githubusercontent.com` URLs. So a dataset whose repository is private served its
recordings perfectly from S3 and 404'd on every sidecar, README and `participants.tsv`,
which is the half a reader needs to make sense of the other half.

That shape blocked anonymous deposit (epic #1406), where the repository has to stay private
while the dataset stays readable. It was also worth fixing on its own: a citable dataset
whose metadata resolves through a third party's content host has a dependency nobody
recorded, no single place to rate-limit or measure, and URLs that change when that host does.

This ADR records the phase that closed it (#1403, PR #1410). It was written after the fact,
in the phase that depends on it, because ADR 0065 needed something true to cite.

Three measurements shaped it, each taken rather than assumed:

- **The manifest's `checksum` for a git-tracked file IS the git blob SHA.** So the manifest
  already names the object to fetch; nothing new has to be stored.
- **Authenticated `raw.githubusercontent.com` serves a PRIVATE repository** (verified on
  `nm099999`) and spends none of the REST `core` budget. The blobs API spends 5,000 per hour
  per installation, shared with publishing.
- **GitHub answers 404, not 403, for a repository a credential cannot see.** An absent file
  and an unreadable repository are the same response, which is why absence has to be proven
  rather than inferred.

## Decision

**The Worker brokers git-tracked files, and every manifest entry names `data.nemar.org`.**
`buildBytesUrl` returns `${origin}/${id}/${version}/${path}` for every entry, annexed or not,
so one host serves a dataset and the citation path contains no third party.

Five capability rules, settled before the code was written, because each closes a way the
broker could be turned into a confused deputy:

- **The manifest is the capability list.** A request is served only for a path the published
  manifest names. The manifest is built from the dataset's own version document, so the set of
  readable paths is decided by the archive, never by the caller.
- **The repository comes from the dataset row, never from the request.** `dataset.dataset_id`
  resolves the repo. No request field reaches the GitHub call.
- **The visibility gate runs BEFORE the token is used.** Not alongside, not after: the token
  is never spent on a request that has not already passed ADR 0017's check.
- **Cache by request URL, NEVER by blob SHA.** Blob SHAs are content-addressed, so two
  datasets holding an identical file share one, and a SHA-keyed cache hit would serve a
  private dataset's bytes to a caller who passed the gate for a public one.
- **Refuse with 404, never 403.** A 403 distinguishes "exists but forbidden" from "does not
  exist", which is itself the disclosure.

**The raw host first, the blobs API as a bounded fallback.** Raw is read with
`Accept-Encoding: identity` (gzip otherwise makes `Content-Length` the compressed length, 717
against a manifest's 1353) and with no in-request retry, because `githubFetchWithRetry` honors
`Retry-After` and a 429 would sleep 42 seconds inside a request. The fallback is guarded by a
40-hex SHA check and a per-isolate budget, so a pathological dataset cannot drain the
installation's publishing quota.

**Amendment, 2026-09-16 (#1419): the bytes are MEASURED and IDENTIFIED, not read off a
header.** Three facts, each measured against the deployed worker rather than reasoned about:

- The `Accept-Encoding: identity` request header above does not reach GitHub. The Workers
  runtime owns that header, so the raw host gzips anyway and workerd strips `Content-Length`
  when it decodes. `outcome.contentLength` is therefore null on every real raw fetch, the
  deployed broker emitted no length at all, and the manifest-vs-upstream size check had
  never once run in production -- inert while looking present.
- Setting `Content-Length` by hand does not rescue it. The first fix did exactly that and
  deployed as `0.10.4-dev17`; the response still carried no length, because workerd sends a
  streamed body chunked and drops the header. A length that reaches a client has to belong
  to a body whose length the runtime already knows.
- A length was never the property this check wanted. The raw fetch is by REF, not by blob
  SHA, so a moved tag serves the new blob at that path and only a size CHANGE was ever
  visible. A same-size edit -- a version string bumped, one participant ID swapped for
  another -- passed every check and was served as a 200 whose `ETag` named the old blob,
  cacheable for five minutes.

So a brokered file at or below `DEFAULT_BROKER_BUFFER_MAX_BYTES` (8 MB; overridable per
environment by `BROKER_BUFFER_MAX_BYTES`, which only the tests set) is read into memory with
the read BOUNDED by the manifest's size, checked against that size, hashed as a git blob and
compared to the object name the manifest recorded, and only then answered as bytes. The
bounded read is not a detail: both size gates test the manifest's number, so draining first
and comparing afterwards would read a retagged recording into a 128 MB isolate in full, which
is an isolate kill rather than a catchable error. Above the ceiling it degrades to a stream
with a counter that errors on a short or overrun body: no declared length and no identity
there, but still no wrong-length file that finishes looking healthy.

**What a client actually receives, which is narrower than "the response carries a length".**
`Content-Length` describes the ENCODED body (RFC 9110), and Cloudflare compresses this
response for any client that accepts compression -- every browser, and most HTTP libraries.
Measured on one worker within one second on 2026-09-16: a default `fetch` negotiated zstd and
got NO `Content-Length`; the same URL with `Accept-Encoding: identity` got `1414`, the
manifest's number. So what this amendment delivers is an accurate length for the bytes the
origin emits, and an honest absence rather than a wrong number when the edge re-encodes. The
MANIFEST remains the authority on a file's decoded size for every client, which is why the
CLI verifies against `file.size` and not against a header (`file-download.ts`), and why
`test/git-broker-live.test.ts` asks for identity when it asserts the two are equal.

Two further consequences worth stating rather than discovering. The streamed branch commits
`200` and `public, max-age=300` before the length is known, so a body that later fails the counter has
already been announced as cacheable; RFC 9111 forbids storing an incomplete response and the
edge honors that, but it is someone else's correctness rather than ours, which is a further
reason for the ceiling to be generous. And TTFB on a brokered file is now the full upstream
read rather than the first byte -- invisible at 283 KB, and no Worker limit is threatened
because the wait is I/O rather than CPU.

Buffering here is not an exception to any existing decision: ADR 0030 governs the Zarr
converter's memory on the pipeline node, not the data plane's response bodies. The bound is
this broker's own, stated above.

**Brokered responses are `max-age=300`, not `immutable`.** The bytes are immutable; the
AUTHORIZATION is not. Nothing purges the edge, per-URL purge caps at 30 URLs and prefix purge
is Enterprise-only, so a long TTL would keep serving a file after the dataset that authorized
it went private.

**Absence is only absence when a token was held.** Because GitHub answers 404 for an
unreadable private repository, `absent` is reported only when a credential was actually
present; a mint failure with credentials configured is a 503, not a 404. Reporting "this file
does not exist" because our own credentials failed would be a lie about someone's data.

## Consequences

Easier: durable URLs, one host to rate-limit and measure, and a private repository no longer
means an unreadable dataset, which is what anonymous deposit is built on.

Harder, and worth stating plainly:

- **The Worker now carries bytes it used to redirect.** Small by measurement, 4.1 MB of git
  content against 14.0 GB annexed on `on008701`, and the largest single git-tracked file
  measured ON THAT DATASET was 53 KB. (The 283 KB figure the code comments cite is the
  largest across the whole catalog rather than on `on008701`; the two are different
  populations, not a revision. Noted in the 2026-09-16 amendment because the pair reads as a
  contradiction otherwise.) A 32 MB ceiling is enforced per file. But the volume varies by dataset
  (242 MB on `nm000104`), so this is a bounded cost, not a free one.
- **An edge-cache write for brokered files is deliberately not here.** It has to be designed
  together with purge-on-visibility-change, and a cache that outlives a revocation is the
  failure this ADR's TTL choice is already working around.

  **Amendment, 2026-09-28 (#1516): this is no longer true, and the reason is that
  purge-on-visibility-change turned out not to be needed.** #1494 measured a brokered file
  costing 1.8 s cold and 22.9-38.4 s on repeat requests for the SAME URL -- no `cf-cache-status`,
  no `age`, because the response was never written to the edge at all (a Worker response on a
  custom domain is not stored automatically; the manifest cache added by ADR 0072 had already
  made the same observation about its own bytes). The argument this ADR's TTL choice was already
  making, restated as the reason a cache is now safe: **the visibility gate
  (`loadPublishedDataset`) runs on EVERY request, before the manifest is read, before a git-file
  cache lookup, before a token would be minted -- exactly where it always ran.** A cached copy is
  therefore never reachable except through a request that has already re-proven the dataset is
  public, on THAT request. There is nothing to purge on a visibility change, because there is no
  code path from "dataset went private" to "cached bytes reach a client" that does not pass back
  through the gate first. This is the same property PR #1505 relies on for the manifest cache
  (tested there as "a dataset gone private is refused before the cache or S3 is touched") and
  #1516 tests identically for this cache: flip a dataset private after a cache entry exists for
  it, and the next request 404s without the cache or GitHub being consulted at all.
  _Partially superseded on 2026-12-10 by [ADR 0173](0173-the-data-planes-public-gate-answer-is-cached-and-purged-when-a-dataset-stops-being-public.md): the gate's public answer is itself cached and purged when the dataset stops being public, so that 404 comes once the purge lands, not on the next request; the gate still runs before this cache, so the argument for no purge of THIS cache stands. The passage is kept as the record._

  What actually changed to make this safe, since the ADR's original concern was real: nothing
  about the gate did. What changed is recognizing that a TTL-bounded, purge-free cache and a
  gate-that-always-runs-first are two different ways of bounding the same staleness, and this
  broker already had the second one. `manifestCacheKey`'s reasoning (dataset- and version-scoped,
  never content-addressed, under a path no data route serves) carries over unchanged: see
  `gitFileCacheKey` in `services/git-file-cache.ts`. The one addition specific to a git blob,
  which a manifest entry does not need: a stored copy is re-validated on every use against the
  CURRENT manifest's blob SHA for that path (not the SHA true when it was stored), because a
  manifest can be rewritten in place (ADR 0072) and a retag or same-size edit must not be served
  from a copy of the blob that used to be there. `cache.put` runs through `waitUntil`, so a
  stalled or faulted write never changes what a request answers, the same contract every other
  cache write in this codebase keeps.

  **The stored copy's own TTL is seven days, and it is a DIFFERENT number from the 300 seconds
  a client is told.** Found in review, before this shipped: the first version of this cache
  reused the client-facing `public, max-age=300` verbatim as the STORED response's own
  `Cache-Control`. The Workers Cache API honors that header for the entry's OWN freshness --
  `cache.match` answers `undefined` once a copy has aged past the max-age it was stored with,
  independent of anything the route decides afterward -- so every copy silently stopped
  answering after five minutes, which defeats the point for a second downloader arriving later,
  #1494's whole scenario. The two numbers answer different questions: 300 seconds bounds how
  long an AUTHORIZATION decision may go unchecked by a downstream cache, which is what this
  ADR's original TTL argument was about; seven days bounds how long a VERIFIED copy may sit
  unused in the cache before it is no longer considered fresh, which is safe to set long because
  every hit re-validates against the gate and the live manifest's blob SHA regardless of the
  entry's age -- a stale-but-unexpired entry can still only ever answer for what the CURRENT
  manifest says is at that path. `services/git-file-cache.ts` stores the client's original
  `Cache-Control` under an internal-only header and restores it verbatim on every hit, so a
  client never sees the difference between the two numbers.

  **Abuse on the brokered-bytes path is bounded three ways, not by a single number.** A cache
  hit is cheap and bounded by request volume alone (`DATA_MAX_REQUESTS`,
  `middleware/rateLimit.ts`). A cache MISS is the expensive case -- a token mint plus a real
  GitHub request -- and is bounded per IP by its own budget (`data-miss-ip`,
  `checkDataMissBudget`, 10,000/60s, sized against a real cold full-dataset download), so hits
  can never be throttled by how many other requests missed, and a scraper cannot turn "every
  file is a miss" into an unbounded amplifier. And the manifest is still the capability list: no
  request can make either bucket spend on a path the current manifest does not name, so the
  blast radius of exhausting either budget is "this IP waits a minute," never "a path outside
  the catalog is reachable." None of this is a Cloudflare zone setting; it is enforced in this
  Worker, the same way every other bucket in `rateLimit.ts` is.

## Alternatives considered

- **Redirect to `raw.githubusercontent.com` with a token in the URL.** Leaks the credential to
  the client and to every log between here and GitHub.
- **Blobs API only.** Correct, and it spends a 5,000/hour budget shared with publishing on
  traffic the raw host serves for free.
- **Serve git-tracked files from S3 instead.** Means writing them to S3 on every push, which
  duplicates the repository and adds a consistency problem where there was none.

## Receipts

- Epic #1406, issue #1403, PR #1410; the 2026-09-16 amendment is #1419, PRs #1420 (the
  attempt that deployed and did not work) and #1422 (the fix)
- The 2026-09-28 amendment (the edge cache) is #1494 (measurement) and #1516 (implementation); a
  review of #1516 found the stored-TTL bug and asked for the miss budget, both recorded above.
  Guards: `backend/test/git-file-cache.test.ts` (the cache module in isolation: key shape, hit,
  miss, a manifest-rewrite mismatch, a faulted or stalled cache), `backend/test/helpers/cache.test.ts`
  (the shared test doubles' own Workers Cache API rules: expiry from a stored max-age with an
  injectable clock, `Vary: *` refused, `Set-Cookie` never stored), and two describe blocks in
  `backend/test/git-file-broker.test.ts`: "the edge cache" (a hit skips GitHub and never mints a
  token, a private flip touches neither the cache nor GitHub, the stored copy's own freshness
  survives well past the client's 300s, the streamed branch above the buffer ceiling is never
  cached, HEAD and Range are unaffected, `Server-Timing` is present and well-formed) and "the miss
  budget" (a miss counts and trips at 10,000/60s per IP, a hit keeps being served after the miss
  budget trips, HEAD/a redirect/an ordinary 404 count toward neither budget)
- The oracle for every "measured against the deployed worker" claim in the amendment is
  `test/git-broker-live.test.ts`, run against the staging data plane; it is also what caught
  #1419
- ADR 0017 (the visibility gate this runs before the token), ADR 0005 (availability is
  reported; transport failures stay fatal), ADR 0015 (git is metadata, annex is data)
- Rules: `backend/src/services/github/git-file-broker.ts`, `backend/src/routes/data.ts`,
  `backend/src/services/data-router.ts`
- Guards: `backend/test/git-file-broker.test.ts` -- including the differential route tests
  that fail if the visibility gate is deleted
