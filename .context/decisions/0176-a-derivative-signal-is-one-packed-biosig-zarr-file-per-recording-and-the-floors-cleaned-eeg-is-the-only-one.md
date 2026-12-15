# ADR 0176: A derivative signal is one packed biosig-zarr file per recording, and the floor's cleaned EEG is the only one for now

**Status:** accepted
**Date:** 2026-12-10
**Accepted:** 2026-12-14
**Owner:** Seyed Yahya Shirazi

Card SIG0 of the derivative-store-direct plan.
This Architecture Decision Record (ADR) decides everything inside the form that the direct derivative store's ADR (card D0) reserves for a derivative signal:
one object per recording, beside the recording's other product files, named `{recording stem}_desc-{label}_{suffix}.bzx`,
a ZIP archive that holds exactly one biosig-zarr store with every entry stored uncompressed, so a reader reaches any chunk with Hypertext Transfer Protocol (HTTP) `Range` requests after reading the archive's central directory.
It builds on [ADR 0123](0123-derivatives-live-in-a-keyed-store-named-by-what-they-read.md) (the key and its duty), [ADR 0128](0128-the-zarr-serving-copy-is-not-an-nwb-container.md) and [ADR 0131](0131-biosig-zarr-has-its-own-home-and-packing-rules-and-its-tag-rename-waits-for-re-conversion.md) (the format and its packing rules), [ADR 0137](0137-quality-views-are-declared-data-drawn-in-the-browser-and-no-figure-image-is-stored.md) (views drawn in the browser), [ADR 0148](0148-a-recipe-may-start-from-a-stored-derivative-of-the-same-dataset-version.md) (a child pins its parent's version) and [ADR 0163](0163-a-floor-runner-jobs-memory-is-sized-from-its-own-dataset.md) (sizing a job from the serving index), and on the keep-everything ADR, "In production a stored derivative is kept" (pull request #3037, proposed).
It supersedes nothing.

Question Q15 of the plan was answered on 2026-12-10 with option C: the derivative store moves into the public Amazon Simple Storage Service (S3) bucket `nemar`, under each dataset's prefix, public by the bucket policy with the private carve-outs of [ADR 0145](0145-the-public-by-default-bucket-policy-compacts-its-private-carve-outs.md), exactly as the Zarr serving copy under `{id}/zarr/`.
Every serving and cost decision below is for that home, not for Cloudflare's object store (R2).
The bucket `nemar` is in the Amazon Web Services (AWS) Open Data program, so its storage and egress are not charged to NEMAR: every dollar figure below is sizing at AWS's list prices, not a cost to NEMAR.
Signals are designed now and ship after the first direct uploads (question Q8); no recipe writes one before this ADR is accepted.

## Context

No recipe writes a signal today.
nemar-process forbids one by test (`tests/recipes/test_product_formats.py`), the floor's cleaned signal exists only in memory, and nemar-ica's matrices are Tab-Separated Values (TSV).
It was decided on 2026-12-10 that derivative signals, such as the floor's cleaned electroencephalography (EEG) and the decomposition's products, are stored the biosig-zarr way, one `Range`-readable object per recording under each product's folder, and that signalJourney records and quality documents keep working against them.

The biosig-zarr specification is pre-beta, `format_version` 2 at release 2.0.2: one continuous recording per store; NEMAR's profile is 16-bit signed integers (`int16`) with a per-channel scale and offset;
level 0 is cut into 4-second chunks inside 300-second shards, compressed with blosc and zstd; and a store is "not a processing record".
Its packaged form, `.bzx`, is Proposed: nothing writes it, and its comment encoding, entry order, naming and timestamps are open (the specification's open questions 25 to 30).
The community is asked about them in Request for Comments (RFC) 0001 of `nemarOrg/rfcs` (its questions 8 to 15), which has not opened.

An upload is one presigned `PUT` per file, at most 5,000,000,000 bytes, with no multipart.
The store being designed for the direct upload (card D2) reads every product file back and hashes it before storing it, within a byte budget a pass; today's copy path checks sizes and entity tags only, and decision 8 makes a signal file the exception.
A pipeline job lists at most 25,000 outputs and is held to the default policy's 20 GiB a job, and the results quota claim counts every product byte against the default policy's platform total of 1,024 GiB for 30 days.
The measurements behind the numbers below are in Receipts, each labeled measured or computed.

## Decision

1. **The first and only signal is the floor's cleaned EEG, one file per recording, on the Zarr input only.**
   `nemar-floor` writes `{recording stem}_desc-nemarfloor_eeg.bzx` beside the recording's other product files, named by nemar-process's `common/naming.py` as they are (a source name that already has `desc-<x>` gives `desc-<x>nemarfloor`).
   It holds the floor's working copy after its `bad_channels` step:
   the signal channels (typed EEG or untyped) left after the flat-line and bad-channel removals, after the drift filter and, where the floor applied it, line-noise removal.
   Every sample is kept; bad windows and flat stretches stay flagged in `_badsegments.tsv` and `_samplemask.tsv`, whose sample indices count this file's samples (the record's `mask_grid`).
   It is written only on the Zarr input (profile `serving`); a run on the archive copy writes none, because its rate is the recording's own, unbounded, on a grid that no serving store shares.
   A recording whose cleaned signal holds a non-finite sample, or whose file would not fit one upload (decision 11), has no file, and its row in the recordings table says why (`signal_nonfinite`, `signal_too_large`); the rest of its product is kept.
   `nemar-ica` writes no signal (decision 2).
2. **Storing beats reconstructing for the floor's signal, and not for the decomposition's.**
   - **The floor's signal.**
     A browser cannot rebuild it: the drift filter is a whole-recording filter applied by fast Fourier transform (FFT), an hour of 64 channels at 250 Hz is 460 MB in 64-bit floating point, and line-noise removal replays the Zapline-plus stages the floor stored.
     A Python reader can rebuild it only by installing eegprep at the floor's commit and replaying the floor's decisions, as `nemar-ica` does, which takes minutes a recording.
     Stored, a window is a few `Range` reads, and the file is about 1.11 times the serving copy's level-0 bytes (decision 3).
   - **Component activations.**
     They are the matrix behind `_servingunmixing.tsv` (the unmixing matrix with the average reference folded in, taking microvolts) times the stored signal, the one multiplication the browser already applies to the serving copy.
     They equal the decomposition's own activations, to within the file's `int16` quantization (at most half of each channel's `scale`, decision 3), outside the spans that artifact subspace reconstruction (ASR) repaired, which `nemar-ica`'s `_badsegments.tsv` labels `burst` and the activation view already shades:
     `nemar-ica` replays the floor's decisions bit for bit ([ADR 0152](0152-line-noise-is-zapline-plus-in-eegprep-core-and-ica-runs-on-the-floors-data-only-when-there-is-enough.md)), and outside those spans ASR changed no sample by as much as 10⁻⁸ µV summed over the channels.
     Stored, they would add `min(N - 1, 64)` rows a recording: 4.03 TB before compression over the catalog, 65% of the 6.19 TB before compression that the floor's signal would hold (computed).
   - **EEG cleaned by independent component analysis (ICA).**
     It needs a choice of components to remove that no NEMAR recipe makes (`nemar-ica` writes ICLabel's probabilities, not a rejection).
     Given that choice, it is the stored signal minus the back-projection of those components, so it stays a reader's computation.
   - **The decomposition's own input** (ASR-repaired and average-referenced) would make activations exact inside the bursts as well, at the floor's size again: not now.
3. **Samples are `int16`, each channel scaled from its own cleaned range and never with the serving copy's scale.**
   The writer applies biosigIO's rule to the cleaned values: `scale = (max - min) / 65535` and `offset = min + 32768 * scale`, so no finite sample clips and the error is at most half of `scale`.
   The serving copy's scale and offset would clip:
   on the first 300 seconds of 57 canary stores, with a 0.5 Hz high-pass in place of the drift filter, 53.6% of the samples and 64.1% of the channels fall outside the serving range (measured), because the filter removes the offset that each channel's serving range is built around.
   32-bit floating point (`float32`) packs to 1.86 times the `int16` bytes on the same windows (measured), and thin readers support `int16` only.
   The NEMAR profile's restriction, `dtype` `int16`, holds for signals.
4. **The rate and the time axis are the source store's, sample for sample.**
   The signal has its source group's `rate` and `n_samples`, and sample `i` of both lies `i / rate` seconds after the start.
   The writer resamples nothing (its rate cap is at or above the rate), so `original_rate` and `target_rate` are the serving rate, and the source store's own attributes say how that rate was reached.
   The store's `events` group is the source store's, copied unchanged.
5. **The store is biosig-zarr `format_version` 2 in NEMAR's profile, with one channel group and no view levels, and a `nemar.derivation` member names what it was made from.**
   - The format name and version are what the pinned biosigIO writes (`biosigio-zarr` and 2, ADR 0131 decision 3).
     A signal moves to version 3 only with the serving copy's version 3 rollout and a recipe version move, and every NEMAR reader keeps refusing a version above 2 until then.
   - One channel group, `eeg_<rate>hz`, of modality `EEG`; each channel's label and type as the source store states them, and the unit `uV`, the floor's working unit, written as `nemar-ica`'s `decomposition_input` writes it, whatever the source store's unit text (serving stores say `uV` or `µV`).
     Level 0 has the serving copy's geometry and codec: 4-second chunks, 300-second shards, blosc with zstd at level 5 and byte shuffle.
   - `n_view_levels` is 0 and `view` is an empty group, which the specification allows.
     The serving copy's minimum and maximum pyramid adds 0.67 of its level-0 bytes (measured), and a viewer draws a cleaned window from level 0 and an overview from the source store's pyramid, labeled as the source signal.
   - `recording_metadata` is empty and `subject_info_excluded` is `true`; the source store's `power_line_frequency` and electrode position attributes are copied for the kept channels.
   - The root `nemar` block is the source store's block with `derived` set to `true` and `contract_url` set to `null`: a file's address is decided by the store after the run, and `derivative.json` holds it.
     `derived` stays a boolean, as the serving index's schema and every reader read it.
   - A new member, `nemar.derivation`, with `format` `nemar.derived-signal.v1`, names
     `recipe`, `recipe_version`,
     `engine` (the value of the key's `engine` line),
     `steps` (the record's step identifiers whose functions changed the samples, in order),
     `record` (the recording's signalJourney record, relative to this file),
     and `source`, the source store's `path`, `group`, `content_sha256` and `locations` (its `nemar.store-locations.v1` digest, or `none`): the row that the job's input digest states for that store (`nemar.input-digest.v2`, ADR 0123's amendment of 2026-11-16), so the positions the floor was handed are named too.
     It is an extension attribute, so a reader that ignores it still reads the signal correctly.
   - No runner hardware fact is written anywhere in the file (question Q14): its attributes name software and versions only.
     The bytes the public receives are therefore the bytes stored, and no redaction touches a `.bzx`.
6. **NEMAR packs a store into a `.bzx` by one reproducible rule, which answers the specification's open questions 25 to 30 for NEMAR.**
   - **One packer.**
     It is held to vectors (a directory-form store, its `.bzx` bytes and their Secure Hash Algorithm 256 (SHA-256) digest) kept in nemar-cli's `shared/contract/` and copied by digest; nemar-process's writer and `nemar dataset download --zarr` (#2216) both use the rule.
     The vectors move to biosig-zarr's `conformance/` if an RFC adopts the rule, as ADR 0133 does for the format's vectors.
   - **Entries.**
     The directory form's objects and nothing else, with no directory entries; each name is the object's store-relative path with `/` separators, in Unicode Transformation Format 8-bit (UTF-8), with general-purpose flag bit 11 set.
   - **Order.**
     The root `zarr.json` first, then every other `zarr.json` by depth and then by the UTF-8 bytes of its path, then every chunk and shard object by the UTF-8 bytes of its path.
   - **Fixed fields.**
     Every entry is stored (method 0) with its cyclic redundancy check (CRC-32), with no data descriptor, with `0x002D` (version 4.5, host system 0) as the version needed and the version made by, with internal and external attributes 0, and with the date and time fields set to 1980-01-01 00:00:00 (date `0x0021`, time `0x0000`) and no extended timestamp field.
   - **ZIP64 everywhere.**
     Every local header's 32-bit size fields hold `0xFFFFFFFF` and its extra field is exactly the 20-byte ZIP64 extended information field (both sizes), so an entry's data begins at its local header's offset plus 50 plus the length of its name, and a reader never reads a local header.
     Every central directory record's 32-bit sizes and local header offset hold `0xFFFFFFFF`, its disk number is 0, and its extra field is exactly the 28-byte ZIP64 field with both sizes and the offset.
     The ZIP64 end of central directory record (44 bytes after its size field, no extensible data, versions `0x002D`) and its locator (one disk) are always written with the real counts, size and offset, and the end of central directory record holds disk numbers 0, the markers `0xFFFF` for both counts and `0xFFFFFFFF` for the directory's size and offset, whatever they are; there is one disk and no split.
   - **The comment** is the UTF-8 bytes of `{"biosig-zarr":{"format":F,"format_version":V}}` in the canonical form of RFC 8785 (the JavaScript Object Notation (JSON) Canonicalization Scheme), with `F` and `V` as the store's root states them.
   - **No entry is encrypted**, and a NEMAR reader refuses an archive with one.
   - **A `.bzx` is served as `application/zip`**; a media type of its own is left to the RFC.
   - The same store always packs to the same bytes, packing changes no byte of the store, and the packer does not add itself to `generated_by`.
   - **The RFC.** These answers to the specification's open questions 25 to 30 are folded into RFC 0001's draft before it opens; RFC 0002, for derived stores, opens after RFC 0001 closes, since only one RFC is open at a time.
7. **The record names the file as it names every product file, and the quality documents can take it as an input.**
   A new last step of the floor's recording record, `signal`, takes the `bad_channels` step's working copy and writes the file as a `file` output target.
   Its `extensions.nemar.outputs` entry states `location`, `role` `signal`, `size` and `sha256`.
   Its parameters state the writer and its version, the codec and chunking, the quantization rule and the packing rule's version, so the plan hash changes with any of them.
   The step also states the signal's own `nemar.store-content.v1` digest (ADR 0123 decision 4), so a view or a child recipe names the signal as an input the way it names a serving store; a neuroschema view already accepts a derivative file named by its SHA-256 as an input.
   The recordings table gains the file's size; `derivative.json` and the public view list the file like any other, with the same size and SHA-256, because no redaction changes it.
8. **A signal file is verified by S3's own SHA-256 checksum, never by reading it back.**
   Its presigned `PUT` signs `x-amz-checksum-sha256` with the manifest's digest, so S3 refuses any other bytes, and the store verifies the file with one `HEAD` in checksum mode, which must answer the manifest's size and digest.
   That is 0 bytes read for a signal file in any pass, and one request a file inside the store's object budget.
   Read back instead, every byte would leave S3 for the Worker: about 5.15 TB for one generation over the catalog (computed), $463 at the list price of internet egress (sizing; the Open Data program does not charge it to NEMAR), plus the Worker's hashing time.
   The launcher sends no checksum header today; sending the one its answer names is a precondition of the first signal.
9. **Signals are served the way the Zarr serving copy is, and no whole signal passes through Cloudflare.**
   A `.bzx` is an object of the bucket `nemar` in its product's folder.
   A plain `GET` is redirected to the S3 object, and S3 answers `Range` itself.
   A `HEAD` is answered on the proxied path, as the Zarr copy answers one, because some HTTP clients do not follow a redirect on `HEAD`.
   A `GET` from an allowlisted browser origin is gated and proxied only when it asks for one byte range of at most 8 MiB; any other `GET` is redirected.
   The website's reader asks for the archive's end records and central directory (one or two ranges), then a shard's index and the chunk runs a window needs, so every response it needs is under that bound.
   NEMAR's reading of Cloudflare's terms (quoted in Receipts) is that the content delivery network (CDN) clause restricts serving large files through the CDN on a plan below Enterprise;
   a whole signal never passes through it, and a ranged read is a response of the size the Zarr copy's proxied branch serves today, so the terms do not forbid this delivery.
   The bucket policy carves out the derivative folder of every dataset whose license tier is `noderiv` or `unknown` (question Q13) now, as it carves out a private dataset's prefix (ADR 0145), so none of their signals is ever readable by its address.
   Each such folder is an explicit entry, because a decade wildcard covers `<id>/*` and not a sub-prefix: 40 of the 706 EEG datasets are in those tiers (2026-12-10), against about 400 explicit entries left under the policy's 20,480-byte cap.
   ADR 0145's lasting policy design, which that ADR says is still owed, comes before the full catalog's signals ship.
10. **Adding the file moves the recipe versions.**
    The floor's product changes, so `nemar-floor`'s `recipe_version` moves (ADR 0123 decision 2): under the old version, a product with a signal would take the old key and be a duplicate that is never stored.
    `nemar-ica`'s version moves with it, because it pins its parent's version (ADR 0148 decision 1), and nothing else in its product changes.
    Any later change to the writer or the packer (codec, chunking, quantization, attributes, packing rule) is a recipe version move.
11. **Limits.**
    - **One file, one upload.** The largest EEG store in the catalog is 1.99 GB before compression (computed), under the 5,000,000,000-byte bound; a file over the bound is not written (decision 1).
    - **Files a job.** The signal is one more file a recording, at most seven with it, so the recipe's 25,000 outputs bound a job at 3,570 recordings (the Worker reads an outputs request of that many entries, and the launcher sends up to the Worker's 64 MiB ceiling); the three catalog datasets above that count (5,314 to 6,477 EEG recordings) need a higher bound or more than one job.
    - **Bytes a job.** A recipe that writes signals gets its own `maxJobBytes`, sized from the serving index as its memory is (ADR 0163): at the default policy's 20 GiB, 30 of the 706 EEG datasets, holding 63% of the catalog's EEG bytes, would be refused (computed).
    - **The results quota.** A direct product's bytes never enter the results bucket, so they leave the results quota claim, or the claim is bounded per pass: one generation of the floor's signals is about 5.15 TB, 4.7 times the default policy's platform total of 1,024 GiB.
    - **The runner's disk.** A job holds its whole product before uploading it: about 1.8 TB for the largest dataset (computed).
    - How the bytes a job, the results quota and the runner's disk are held is in ADR 0175's amendment of 2026-12-10 (card SIG1c).
12. **S3 Intelligent-Tiering is optional for a signal.**
    A signal's presigned `PUT` may sign `x-amz-storage-class: INTELLIGENT_TIERING`; storage is not charged to NEMAR under the Open Data program, so the class is a choice, not a requirement.
    At list prices, a signal that nobody reads for 30 days would then be $0.0125 a GB-month instead of $0.023, and $0.004 after 90 days, still read in milliseconds with no retrieval fee, with $0.0025 a month for each 1,000 objects monitored; every other product file stays in S3 Standard.
    Nothing is locked or expired by a bucket rule (the keep-everything ADR, question Q12).

## Consequences

- One generation of the floor's signals over the catalog is about 5.15 TB (computed, Receipts).
  As sizing at list prices, not a cost to NEMAR (the Open Data program charges neither storage nor egress to it): $118 a month in S3 Standard, about $21 a month once cold in Intelligent-Tiering, and $463 of egress for each full download.
  Every generation produced in production is kept, so the stored bytes grow by that much with each generation.
- The 19 canary datasets' signals are about 23 GB ($0.53 a month at list price, as sizing).
- A reader gets NEMAR's cleaned EEG as a file in the format it already reads, carrying its license and citation inside it and naming the record that says how it was made.
- Activations drawn from the stored signal match the decomposition's to within the file's quantization outside the shaded bursts, where today's view from the serving copy is an approximation everywhere; ADR 0137 decision 9 stands, and the view's caption follows its input.
- nemar-process's rule that "a recipe annotates: nothing that carries samples is ever written" gains one exception, this file; a quality view still carries no time axis (ADR 0137), and no plugin writes a signal.
- A `.bzx` written before the RFC decides the packing rules follows NEMAR's rule; if the RFC decides otherwise, the next recipe version packs by the decided rule, and kept files stay as they were written.
- Under Q15's answer C, a byte that a public reader downloads is S3 egress, which the Open Data program does not charge to NEMAR; the Workers Cache API helps only the proxied browser branch.
- Work this ADR creates: nemar-process's writer, packer and recipe version move (with the allowance for this file in `test_product_formats.py`), and the launcher's checksum header;
  nemar-cli's packing vectors, the signed checksum and storage class in the store's presigned `PUT`, the `HEAD` verification, a recipe's own `maxJobBytes`, the quota claim and the bucket policy carve-out for `noderiv` and `unknown` datasets;
  the public host's 8 MiB proxied-range bound;
  and the website's `.bzx` reader and the activation view's new input.

## Alternatives considered

- **Directory-form stores inside the product:** the reserved form rules them out, and they would cost more: a sampled serving store is 15 to 434 objects (median 66), each a `PUT`, a hash and an output against the 25,000 bound, where a `.bzx` is one.
- **Store the component activations, or EEG cleaned by ICA:** decision 2.
- **Reuse the serving copy's scale and offset:** 53.6% of the samples clip (decision 3).
- **`float32`:** 1.86 times the bytes, and unreadable by thin readers.
- **Keep the view pyramid:** about 1.67 times the bytes of a file without it, for an overview the source store already draws.
- **Verify by reading the bytes back:** 5.15 TB moved and hashed a generation (decision 8).
- **Write a signal on the archive input too:** an unbounded rate on a grid no serving store shares (decision 1).
- **Write `format_version` 3 now:** it is a draft that no NEMAR reader accepts.
- **Keep signals in R2 and stream them through the Worker (Q15's option A):** not the answer Q15 took; for comparison, one generation would be $77 a month at R2's current Standard list price and $95 at its price from 2027, with no egress fee.
- **Wait for an RFC before deciding NEMAR's rule:** NEMAR's profile and rollout decisions stay in this repository (ADR 0131 decision 4), and signals ship after the first direct uploads, not after RFC 0001 closes.
  The rule here is NEMAR's own until then; a change to the specification's packing rules still goes through biosig-zarr's process (ADR 0131 decision 2), which is why the vectors move there only if an RFC adopts the rule.

## Receipts

Read on 2026-12-10: nemar-cli `origin/dev` at `c5d314af`; nemar-process `origin/dev` at `48353d6` (`docs/recipes.md`, `common/records.py`, `tests/recipes/test_product_formats.py`); the biosig-zarr specification at tags `2.0.2` and `3.0.0-draft.3`; RFC 0001's draft (nemarOrg/rfcs#2); the docs pages `formats/biosig-zarr`, `platform/zarr/store-contract` and `platform/zarr/format-stability`.

**The canary's serving copies (measured, 2026-12-10).**
Recordings are the index's `store_count`.
Level-0 bytes before compression are computed from the index as `n_channels * n_samples * 2` over each store's EEG group.
Level-0 shard bytes are measured: the `Content-Length` of a `HEAD` of every level-0 shard of every store (5,464 shards, every answer 200), at the index's own `data_base`.

| Dataset | Recordings | Level-0 bytes before compression (computed) | Level-0 shard bytes (measured) | Mean measured bytes a recording |
|---|---:|---:|---:|---:|
| `nm000109` | 72 | 91,098,000 | 87,418,899 | 1,214,151 |
| `nm000112` | 122 | 8,857,808,000 | 5,251,139,886 | 43,042,130 |
| `nm000114` | 181 | 793,602,000 | 691,192,825 | 3,818,744 |
| `nm000115` | 24 | 158,032,000 | 140,911,120 | 5,871,296 |
| `nm000118` | 9 | 30,729,312 | 24,797,996 | 2,755,332 |
| `nm000119` | 47 | 2,867,914,240 | 2,047,171,770 | 43,556,846 |
| `nm000120` | 55 | 2,354,336,768 | 1,720,548,832 | 31,282,706 |
| `nm000121` | 110 | 59,318,784 | 53,452,803 | 485,934 |
| `nm000122` | 12 | 188,400,896 | 171,553,485 | 14,296,123 |
| `nm000123` | 30 | 37,291,456 | 35,533,856 | 1,184,461 |
| `nm000124` | 48 | 2,285,568,000 | 2,045,962,955 | 42,624,228 |
| `nm000125` | 85 | 698,047,288 | 669,149,818 | 7,872,350 |
| `nm000126` | 34 | 1,671,168,000 | 1,463,137,432 | 43,033,453 |
| `nm000127` | 240 | 1,056,137,760 | 1,020,057,298 | 4,250,238 |
| `nm000128` | 59 | 203,904,000 | 162,200,697 | 2,749,164 |
| `nm000129` | 70 | 1,500,160,000 | 1,299,228,203 | 18,560,402 |
| `nm000130` | 700 | 2,324,202,240 | 2,256,622,331 | 3,223,746 |
| `nm000131` | 22 | 343,816,660 | 301,998,093 | 13,727,186 |
| `nm000132` | 240 | 2,242,102,500 | 1,387,494,088 | 5,781,225 |
| **All 19** | 2,160 | 27,763,637,904 | 20,829,572,387 | 9,643,320 |

The commands, for each `id` of the 19:

```sh
curl -s https://zarr.nemar.org/$id/zarr/index.json > $id.json
jq -r '[.dataset_id, .store_count, ([.stores[].groups[]? | select(.modality=="EEG") | .n_channels * .n_samples * 2] | add)] | @tsv' $id.json
jq -r '.data_base as $b | .stores[] | .zarr as $z | .groups[]? | select(.modality=="EEG") | . as $g
  | range(0; (($g.n_samples / $g.shard_samples) | ceil)) | "\($b)\($z)/\($g.name)/0/c/0/\(.)"' $id.json \
  | xargs -P 8 -n 1 curl -s -I -o /dev/null -w '%{http_code}\t%header{content-length}\n' \
  | awk -F'\t' '$1 == 200 { s += $2 } END { print s }'
```

**Ratios (measured on samples, 2026-12-10).**

- Compression of the serving copy's level 0: 20,829,572,387 / 27,763,637,904 = 0.750 over the 19 datasets.
- A cleaned signal against the serving copy, on the first 300 seconds (or the whole recording when shorter) of 57 stores, the first, middle and last of each dataset:
  the physical values high-passed at 0.5 Hz (fourth-order Butterworth, zero phase) in place of the floor's drift filter, with no line-noise or channel removal (so every channel is kept, an upper bound),
  quantized by decision 3's rule and packed with the serving copy's codec and chunking, are 1.109 times the serving digital values packed the same way (median 1.040, range 0.986 to 1.309);
  `float32` is 2.066 times; quantized with the serving scale and offset, 121,044,810 of 225,777,442 samples (53.6%) and 2,102 of 3,281 channels (64.1%) clip.
  The packing is emulated with numcodecs' blosc and comes within 2.8% of the measured first shards of the same stores.
- The view pyramid and the metadata, from a `HEAD` of every object of the same sampled stores, derived from their metadata without listing: view chunks are 0.672 of level-0 bytes (558,945,534 against 832,290,643), metadata and events are about 40 KB a store, and a store is 15 to 434 objects (median 66), every one of the 4,870 present.

**The catalog (computed from its indexes, 2026-12-10).**
The 1,000 datasets of `GET https://api.nemar.org/datasets` (paged by 200) with `zarr_status` `ready`, whose `index.json` was read at each index's `data_base` (the same object `zarr.nemar.org` serves, read there to keep 1,000 reads off the Worker):
706 datasets have an EEG group, in 161,876 stores, 90,033 hours, and 6,186,122,588,852 bytes of level 0 before compression; `min(n_channels - 1, 64)` rows instead would be 4,029,966,948,154 bytes.
The largest store is 1,986,786,000 bytes before compression, and the largest dataset holds 2,146,080,279,500.
Per dataset:

```sh
curl -s https://nemar.s3.us-east-2.amazonaws.com/$id/zarr/index.json > $id.json
jq -c '[ .stores[]? | [ .groups[]? | select(.modality=="EEG") ] | select(length > 0) ] as $s
  | { id: .dataset_id, eeg_stores: ($s | length),
      l0_bytes: ([ $s[][] | .n_channels * .n_samples * 2 ] | add // 0),
      act_bytes: ([ $s[][] | ([.n_channels - 1, 64] | min) * .n_samples * 2 ] | add // 0),
      hours: (([ $s[][] | .n_samples / .rate ] | add // 0) / 3600),
      shards: ([ $s[][] | (.n_samples / .shard_samples | ceil) ] | add // 0) }' $id.json
```

The sums over the 1,000 lines are taken with `jq -s`.

One generation of the floor's signals is then 6,186,122,588,852 × 0.750 × 1.109 = 5.15 TB, 31.8 MB a recording on average (10.7 MB on the canary), assuming the catalog compresses as the canary does and every signal channel is kept.

**Prices (read 2026-12-10).**
S3 in US East (Ohio), from the AWS price list (`https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonS3/current/us-east-2/index.json`, published 2026-12-10T17:55:31Z, and `.../AWSDataTransfer/current/us-east-2/index.json`, published 2026-12-10T17:54:02Z):
Standard storage $0.023 a GB-month for the first 50 TB; Intelligent-Tiering $0.023 frequent, $0.0125 infrequent and $0.004 archive instant access a GB-month, and $0.0025 a month for each 1,000 objects monitored;
$0.005 for each 1,000 `PUT` requests and $0.0004 for each 1,000 `GET` and other requests; data transfer out to the internet $0.09 a GB for the first 10 TB a month.
The storage figures assume the account's other storage keeps the marginal price at $0.023; above 50 TB it is $0.022.
For comparison, R2 (`https://developers.cloudflare.com/r2/pricing/`): $0.015 a GB-month for Standard storage until 2027, then $0.0185, and no egress fee.
These are list prices, used for sizing: the bucket `nemar` is in the AWS Open Data program, which charges neither its storage nor its egress to NEMAR.

```sh
jq -r '.terms.OnDemand["YPGKVRB2EKTVDJDT"][].priceDimensions[] | [.description, .pricePerUnit.USD] | @tsv' AmazonS3-us-east-2.json
jq -r '.terms.OnDemand["36H7S3NU9B7S3UT5"][].priceDimensions[] | [.description, .pricePerUnit.USD] | @tsv' AWSDataTransfer-us-east-2.json
```

**Cloudflare's terms (read 2026-12-10; both pages say "Last updated: September 28, 2026").**
The Service-Specific Terms for application services, "Content Delivery Network (Free, Pro, or Business)":
"Cloudflare's content delivery network (the "CDN") Service can be used to cache and serve web pages and websites. Unless you are an Enterprise customer, Cloudflare offers specific Paid Services (e.g., the Developer Platform, Images, and Stream) that you must use in order to serve video and other large files via the CDN. Cloudflare reserves the right to disable or limit your access to or use of the CDN, or to limit your End Users' access to certain of your resources through the CDN, if you use or are suspected of using the CDN without such Paid Services to serve video or a disproportionate percentage of pictures, audio files, or other large files."
The Service-Specific Terms for the Developer Platform: "Unlike most Cloudflare products, the Developer Platform can be used to host content."
The second sentence covers content stored on the Developer Platform, such as R2; under Q15's answer C a signal is stored in S3, so NEMAR reads the first as the binding one and keeps whole signals off the CDN (decision 9).
