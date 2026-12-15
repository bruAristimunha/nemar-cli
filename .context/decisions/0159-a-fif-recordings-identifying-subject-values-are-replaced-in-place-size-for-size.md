# ADR 0159: A FIF recording's identifying subject values are replaced in place, size for size, by the import and by every correction

**Status:** accepted
**Superseded in part by:** [A mirror's FIF recording the scrub cannot read is imported unchecked, with an attestation](0183-a-mirrors-unreadable-fif-recording-is-imported-with-an-attestation.md) (first imports of unread FIFs)
**Date:** 2026-12-03
**Owner:** Seyed Yahya Shirazi

Epic #2713 (the OpenNeuro 24-hour plan), card F1.
Extends ADR 0085 (a privacy correction scrubs every version in place) and ADR 0089 (an import scrubs before it copies) from EDF and BDF to FIF, and builds on the FIF reader of card R1 (`shared/readers/fif.ts`, PR #2725).

## Context

The FIF reader made the identifier screen read Neuromag, Elekta, MEGIN and MNE-Python recordings (`.fif`, `.fif.gz`), and a read-only check of the public FIF mirrors on 2026-12-03 found subject names and birth dates in three of them, byte for byte the same as upstream's copies: on004078 (names and birthdays in all 1,440 files), on007523 (a surname in 503 files, birthdays in 233) and on007353 (birthdays in 240 files MNE-Python had not anonymized).
The owner decided the same day that the three are corrected in every version, in the open (a public issue per dataset), and stay public until each one's correction run, because making a dataset private is not a fix; each is private only for the length of its run (the owner's answer of 2026-12-03, in Consequences).
ADR 0085's tools could not do it: they planned EDF and BDF keys only (`isEdfOrBdf`), so their plan of these datasets said `needScrub=0`, a false clean; their patch was "the 256-byte header", and the hash, assembly and verify stages replaced and checked exactly that.
ADR 0089's import scrub read EDF and BDF headers only, so a re-pull or a new import of these datasets would bring the values back.

A FIF file is a list of tags, each a 16-byte header (kind, type, size, next) and its data, and a subject's names, `his_id` and birthday are tags of the subject block inside the measurement info.
A name tag's data has the length of the name; the birthday is a 32-bit Julian day.

## Decision

**What is replaced.**
Exactly what the FIF reader calls an identifier, found by the reader's own rule functions (`locateFifIdentifiers`, which `scanFifHeader` shares, so the rules are not restated): a first, middle or last name that reads as a name, a `his_id` that reads as a name, and a birthday finer than the year in a file without MNE-Python's two anonymize marks.
Each occurrence of a tag is judged on its own value, so a duplicated tag whose earlier copy holds a name is found although the header keeps the last.
Review findings (an experimenter's own name, a `his_id` that is a code, free text, measurement dates) are not identifiers and are left.
Sex, hand, weight, height, the numeric id and the comment are never touched, and a file whose subject block fires nothing is left whole, which is every MNE-anonymized file.

**How, in place and size for size** (`shared/scrub/fif-patch.ts`).
A name or `his_id` tag's data is overwritten with the file's BIDS subject label, cut to the tag's size or padded with NUL bytes to it; when the label so cut would itself read as a name (an all-letter label cut to two letters), or the path has no label, or the label is not ISO 8859-1, the data is NUL bytes only.
A birthday is set to 1 January of its own year, as ADR 0091 sets a date, so the age in years is kept.
No tag changes size and no `next` pointer or tag directory entry moves, so every byte outside the replaced tag data is the original byte.
The label is the file's own path, so the replacement adds nothing the path does not say.

**The proof.**
`proveFifPatch` reads the original and the patched file with the reader and requires that the original's identifier tags are exactly the patched ranges, that the patched file reads to the end of its measurement info with every subject tag at the same place, type and size, that each range holds the replacement, and that the rules find no identifier in it.
The complement is compared by the caller: whole in the tests (`complementEqual`), in sampled windows and around every range by the S3 verify stage, and by construction in the importer, which writes only the ranges into the downloaded file and reads them back.
MNE-Python reads the patched fixtures with their data unchanged (`scripts/dev/fif-oracle.py --data-checksum`, committed under `test/fixtures/fif/scrub/`).

**What is refused, never skipped.**
A `.fif.gz` that holds an identifier, told by its gzip magic or its name (a compressed stream has no byte that is the tag), a birthday tag that is not a Julian day, tags whose data overlap, a range that would overwrite any tag header the walk read, a file the reader could not read to the end of its measurement info (whatever was found in it), and one key whose paths carry different subject labels and so different patches: the S3 plan records each as unreadable with a fixed word (`fif-gzip`, `fif-birthday-not-julian`, `fif-tag-overlap`, `fif-range-covers-tag-header`, `fif-<reason>` for the reader's `person-field-unread` (a bound that stopped the walk before the measurement info closed, or a person tag cut short or given twice, card S3), `corrupt` or `unsupported-datatype`, `fif-labels-disagree`), which stops the plan for a person, and so do a patch range over 64 KiB (`patch-range-too-large`) and ranges spread wider than one 128 MiB upload window (`patch-span-too-large`).
The importer refuses the same cases with `scrub-unverified`, a refusal a retry cannot clear, naming each word with its count, because nothing unscrubbed is copied (ADR 0089): a FIF read that stops short refuses even when it found nothing, as an unreadable EDF header does, and a reader fault is `fif-read-failed`.
Only the reader's time bound (`fif-time`) and a failed or short read of upstream (among them `range-ignored`, a host that answers a ranged read past byte 0 with the whole object) are `header-unreadable`, which a retry can clear.
On R1's run over 471 public FIF files from 49 OpenNeuro datasets (PR #2725), one read ended partial (`corrupt`, a file cut short that MNE-Python cannot read either), 0.21%.

**ADR 0085's correction tools.**
`patches.json` becomes version 2: per old key, its format (`edf` or `fif`), for FIF the subject label the rules read it with, and a list of byte ranges, each with its offset, length, new bytes and their sha256; an EDF patch is one range, the 256-byte header.
No original byte is recorded: the old key is the sha256 of the whole original, which the hash stage checks, and a hash of a short value such as a name would give it away.
A version 1 file (the 256-byte header per key) still loads, bound as before.
The plan reads FIF keys through the screen's page cache and limits (a FIF key no manifest names is read with no label, the strict reading), the hash stage applies ranges anywhere in the stream, assembly uploads the window that holds the patch as one part (part 1 from byte 0 when the patch is within 64 MiB of the start, so a multipart's first part is at least 8 MiB and over S3's 5 MiB minimum, otherwise a window after copied parts with no runt) and copies the rest server side, and verify proves each object with the reader.
A raw copy named like a FIF file is a recording (`rawKindOf`), and the git verify counts FIF keys with EDF's.

**ADR 0089's import scrub.**
FIF recordings are judged by ranged reads of the object the copy would copy (`UpstreamReader.range`), each of which must state the key's size; one that needs a scrub is downloaded, hashed against its key, judged again from the download (it must give the same patch), patched in place and proven, and goes through the same key replacement, upload and retirement as an EDF recording.
`RECORDING_PATH` includes FIF, so the upstream re-pull (ADR 0111) scrubs its FIF delta paths the same way, and the same upstream bytes at the same path give the same patch and the same key as the correction made, so a re-pull keeps the corrected values without a declaration.
FIF measurement dates are not changed on import: ADR 0091's rule is EDF's and BDF's, and a correction of published data never changes a date.

## Consequences

- The three public mirrors can be corrected with ADR 0085's procedure as written, one dataset at a time, after the canary on `nm099999` with one FIF object (runbook, FIF section); their Zarr stores hold no subject member and need no change, and their histories need rewriting only because the keys change.
- A held MEG mirror can be fixed by its import and published.
- The corrected files differ from upstream in their subject tags only; MNE-Python reads names that hold the subject label and trailing NUL bytes, and a birthday on 1 January.
- Not closed: a subject block the reader does not reach is not read: one past the reader's bounds (8 MiB fetched, 2,000 reads, 256 MiB inflated and 60 seconds per file, `FIF_READER_LIMITS`; 20,000 tags and blocks 32 deep, `FIF_BOUNDS`), which a plan or an import meets as a refusal and never vouches clean, or one after the measurement info closes, such as a second measurement block, which the walk does not read at all; a `.fif.gz` with identifiers needs a person (re-compression changes every byte and the size).
- FIF measurement dates on a first import are not set to 1 January; whether ADR 0091 should cover FIF (`meas_date`, the file and measurement ids, and every block id's timestamp, all or nothing) is a follow-up issue (owner's answer of 2026-12-03), not part of this decision.
- A corrected dataset is private only for the length of its correction run (owner's answer of 2026-12-03): unpublished just before the run, because `delete-old` deletes only behind an anonymous refusal, and published again right after the verification of step 16; its public issue says so.

## Alternatives considered

- **Rewrite the file with MNE-Python (`anonymize_info`, then save).** Changes sizes, offsets and the tag directory, shifts every date and the birthday, re-encodes the data on save, and needs Python on every importer; the bytes outside the subject block would no longer be provably the original.
- **Remove the tags.** Changes sizes and every later offset; the tag directory would have to be rewritten.
- **A fixed placeholder (`X` repeated, or MNE-Python's `mne_anonymize`) instead of the label.** `mne_anonymize` does not fit most tags, and a run of `X` reads as nothing but says nothing; the label says which subject the file is, as its path does, and is NUL bytes whenever it could read as a name.
- **Record a sha256 of each original range in `patches.json`.** It adds nothing the old key does not bind, and a short name's digest gives the name away.
- **Make the three datasets private until the tools exist.** The owner ruled that making a dataset private is not a fix.

## Receipts

- `shared/readers/fif.ts` (`locateFifIdentifiers`, `FifRead.located`), `shared/scrub/fif-patch.ts`, `test/fif-patch.test.ts`, `test/fixtures/fif/README.md` and `test/fixtures/fif/scrub/`.
- `scripts/scrub/contract.ts` (`parsePatches`, `PatchesFileV2`, `recordingFormat`, `rawKindOf`), `scripts/scrub/s3/s3-stages.ts`, `scripts/scrub/s3/s3-lib.ts` (`planAssembly`), `scripts/scrub/hash/hash_stage.py`, `scripts/scrub/git/git-lib.ts`, `test/scrub/s3/fif.test.ts`.
- `src/lib/import-scrub.ts`, `test/import-scrub-fif.test.ts`.
- `.context/scrub-runbook.md`, the FIF section.
- The read-only exposure check of 2026-12-03 (counts only, outside the repository).
