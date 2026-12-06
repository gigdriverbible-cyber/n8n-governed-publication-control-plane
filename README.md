# n8n governed publication control plane

This repository holds sanitized, read-only copies of two production n8n workflows
that govern publishing and analytics for a real YouTube channel, Gig Driver Bible,
together with the two small tools that support them.

| Path | What it is |
|---|---|
| `workflows/publication-control-plane.json` | The publication control plane: validates a job, uploads privately, verifies, flips, verifies again, and writes receipts |
| `workflows/analytics-ingestion.json` | Analytics ingestion: per-video metrics and comments, written as evidence and analysis records |
| `scripts/sanitize-export.js` | The script that produced the two workflow files from live exports |
| `scripts/provenance/provenance-tool.js` | The Ed25519 job signer and verifier that pairs with the workflow's provenance check |
| `examples/example-job.yaml` | A fabricated publication job, annotated field by field with the nodes that check it |

**These are exports for reading, not importable deployments.** Credential
references, webhook paths, webhook IDs and machine paths have been masked.
Filesystem paths read `C:/Users/<USER>/...`. Only the `name`, `nodes`,
`connections` and `settings` fields of each export are kept. To run either
workflow you would need your own credentials, your own file layout and your
own channel.

Node names are the live ones. The prefix tells you the stage: `N` is the shared
validation and receipt chain, `P` the platform (publish) branch, `S` the queue
scheduler, and `A` analytics.

Node notes reference internal decision records (D-numbers) that are not published here.

---

## Publication control plane (`publication-control-plane.json`)

46 nodes. Two entry points feed one validation chain: `N00 Manual Trigger` and
`S00 Schedule Trigger (queue poll)`. The scheduler fires hourly inside a fixed
00:00–03:00 America/New_York window, and `S01 Claim Job (queue)` moves the
oldest queued job into the active slot. Every check routes failures to
`NXX Error / Containment` and then to `NXY Terminal Failure`, which throws with
no retry, no platform call and no automatic cleanup.

### Validation chain (no platform calls)

- **Job intake and schema.** `N01 Read Job (staging)` reads the job YAML from a
  controlled staging folder only. `N02 Parse + DupKey + Schema/Workflow/Version`
  enforces exact schema and contract identifiers and rejects duplicate keys and
  the reserved `_stage8b` key. `N03 Expected Prior State` checks the job's
  declared state.
- **Emergency stop.** `N04 Emergency Stop (fail-closed)` halts the run if a
  stop flag file is present on disk. It also requires `policy.emergency_stop`
  to be an explicit boolean (`true` blocks) and blocks on either of two
  optional finer-grained stop fields.
- **Authorization and rights attestation.**
  `N05 Standing Authorization Representation` derives the run mode
  (`offline`, `proving` or `standing_auto`) from the job's policy block. It
  requires an explicit `claims_cleared: true` and a non-empty
  `music_rights_status`.
- **Metadata and target channel.** `N06 Metadata Validation (separate fields)`
  validates every metadata field on its own. Among other checks, the target
  account must equal the verified channel ID, the media filename must be a bare
  `.mp4` leaf name, the description must not contain label lines such as
  `tags:` or `privacy:`, and the publication time-window rules apply.
- **Source identity.** `N07 Read Source File (staging)` reads the staged file,
  and `N08 Source SHA-256 + Identity` checks its name, extension, MIME type,
  byte size and SHA-256 against the job.
- **Idempotency and duplicate detection.** `N09 Deterministic Idempotency Key`
  computes a canonical key from the job's identity fields. `N10 Read Receipts
  (duplicate lookup)` and `N11 Duplicate Receipt Decision` block any job whose
  key already has a successful receipt.
- **Locking.** `N12 Acquire Lock (never auto-break)` takes a lock that the
  workflow never breaks on its own. A stale lock needs a human.
  `N16 Verify + Release/Preserve Lock` releases it only after the receipt has
  been written and read back.

`P00 Mode Router` sends `offline` jobs straight to the receipt chain. The
online modes go to the platform branch.

### Platform branch

1. **Provenance.** `P01 Provenance Verify (Ed25519)` re-reads the job and
   rebuilds its canonical JSON (recursively key-sorted, with
   `provenance.signature` and `_stage8b` removed). It verifies the Ed25519
   signature against a public key read from disk. The timestamp must lie within
   72 hours in the past and 5 minutes in the future. A replay guard rejects any
   `run_id` already recorded as seen.
2. **Duplicate on channel.** `P02 Channel Duplicate Check` looks for a durable
   publish-intent marker. If one exists, `P02G Channel Confirm Read-Back` reads
   the recorded video back from YouTube, and `P02V Channel Confirm Decide`
   decides. If the video is still on the channel, the run is blocked as a
   duplicate. If it is gone, the stale marker is parked and the run continues.
   An errored or ambiguous read-back fails closed, and so does a marker that is
   unreadable or has no recorded video ID.
3. **Private upload.** `P03 Preflight`, then `P03 Read Source`, then
   `P03U Upload Private`, which hardcodes `privacyStatus: "private"`. Then
   `P03V Upload Capture`.
4. **Gate-1.** `P04G Gate-1 Read-Back` reads the video back. `P04 Gate-1 Verify`
   requires the read-back privacy to be `private` and compares the stored
   metadata with what was intended.
5. **Second stop check and authorization mode.**
   `P05 Emergency Stop Re-check` checks a stop flag on disk before the flip; if
   it is tripped, the video stays private. `P06 Authorization-Mode Gate` and
   `P06R Route by Publish Mode` send `proving` runs to `P-AWAIT Owner GO
   (paused)`, a deliberate stop that waits for a human. Only `standing_auto`
   runs continue.
6. **Flip.** `P07 Flip Preflight` requires Gate-1's verified-private result.
   `P07U Flip Public` then updates the video, `P07V Flip Capture` records the
   result, and `P07W Gate-2 Settle` waits before the second read-back.
7. **Gate-2 and auto-revert.** `P08G Gate-2 Read-Back` reads the video again.
   `P08 Gate-2 Classify` classifies the result as `verified_public` or
   `mismatch`. `P08R Route by Gate-2` sends a verified result to the receipt
   chain and a mismatch to `P08X Revert to Private`, which is checked by
   `P08XV Revert Verify`.

### Receipts

`N13 Compose Receipt` builds the receipt and `N14 Write Pending Receipt
(temporary)` writes it to a temporary path. `N15 Re-read Receipt` reads it back
from disk, and `N16 Verify + Release/Preserve Lock` creates the final receipt
only after that read-back verifies. Receipts are what `N10`/`N11` consult on the
next run.

### Publication posture: always public, on purpose

The shell publishes **public**, whatever `metadata.privacy` says.
`P07 Flip Preflight` sets `privacyStatus: 'public'` in the flip parameters,
`P07U Flip Public` sends `"public"`, and `P08 Gate-2 Classify` treats any other
read-back value as a mismatch that `P08X` reverts to private. `metadata.privacy`
is validated by `N06`, but it never reaches the platform. To publish a video as
unlisted or scheduled, set the visibility by hand in YouTube Studio after
Gate-2. This is a deliberate choice, not an oversight: the automated path has
exactly one target state, and every other state is a human act.

---

## Analytics ingestion (`analytics-ingestion.json`)

16 nodes. `A00 Schedule Trigger` (daily) or `A0W Webhook Trigger` (an inbound
POST guarded by header authentication) starts a run. `A01 Read Receipts` and
`A02 Select Targets` choose videos from the publication receipts, and
`A0L Loop Over Targets` runs per video:

- `A03 Fetch Metrics`: YouTube Analytics `v2/reports` for that video over a
  rolling 28-day window.
- `A04 Fetch Comments`: YouTube Data API `v3/commentThreads` with
  `part=snippet`, paginated to a bounded number of pages.
- `A05 Validate + Normalize`, `A06 Write Raw Evidence`,
  `A07 Link Publication Identity`, `A08 Compose Analysis Record` and
  `A09 Write Analysis + Read-Back` validate the responses, store the raw
  evidence, tie each record to its publication receipt, and write the analysis
  with a read-back.
- `AXF Per-Target Failure Record` records a single video's failure without
  stopping the loop. `A10 Run Summary + Ledger Verify` closes the run.
  `AXX Containment` and `AXY Terminal` are the fail-closed sinks.

### Read/write separation

The separation is built from three structural pieces:

- **Two OAuth clients**, each behind its own n8n credential.
- **One-node credential binding.** Each credential is bound to exactly one node:
  the analytics credential to `A03 Fetch Metrics`, and the comments credential to
  `A04 Fetch Comments`.
- **GET-only topology.** Both outbound HTTP nodes issue GET requests only. No
  node in this workflow sends a write request to YouTube.

The comments credential holds the write-capable `youtube.force-ssl` grant,
because Google offers no read-only scope for reading comments. The workflow
confines that grant by structure, not by the grant itself: it is bound to one
node, and that node issues only `commentThreads.list`.

---

## Tools

### `scripts/sanitize-export.js`

This script produced the two workflow files. It is included so you can see
exactly how they were made.

- **JSON inputs:** keeps only `name`, `nodes`, `connections` and `settings`. It
  refuses an export whose draft version is not the published version.
- **Every input:** applies the replacement table, then reconciles the
  replacement counts against an expected-count table keyed by output file name.
  A count mismatch fails the run, and so does any replaced string that
  survives.
- **All-or-nothing:** if any input fails, or any output file already exists,
  nothing is written.
- **Quiet reports:** it prints pattern IDs and counts, never the matched
  strings.
- `--assert-tree <dir>` scans every file under a directory, skipping `.git`,
  for any string in the table.

```
node scripts/sanitize-export.js <patterns.json> <in> <out> [<in> <out> ...]
node scripts/sanitize-export.js <patterns.json> --assert-tree <dir>
```

The replacement table (`<patterns.json>`) holds the sensitive strings
themselves. It is deliberately kept out of this repository, and the script
contains no sensitive literal.

### `scripts/provenance/provenance-tool.js`

This is the Ed25519 signer and verifier for publication jobs. Its
`canonicalize()` and `canonicalJson()` functions match the ones inside
`P01 Provenance Verify (Ed25519)` token for token, so a signature that verifies
here passes P01's signature check. P01 separately enforces the timestamp window
and the replay guard.

To verify a job locally against a public key:

```
npm install yaml
node provenance-tool.js verify <job.yaml> <public-key.pem>
```

Signing is done by the channel owner and is not delegated. No key of any kind
is in this repository. Note that the default key paths inside the script are
masked machine paths.

---

## What has been observed at runtime

These results come from controlled test runs and test content on the live
channel. They are not routine publishing.

- **Terminal outcomes.** All nine core terminal classifications were
  triggered with test fixtures on an inactive copy of the workflow, with no
  platform calls. The nine are:
  - offline validation passed (the success outcome)
  - duplicate receipt
  - emergency stop
  - validation failure
  - source-identity mismatch
  - unexpected prior state
  - stale lock
  - active lock
  - unclassified failure

  The stale lock was preserved, not broken.
- **Auto-revert.** In one test run the video was flipped public, but Gate-2
  read it back immediately and saw `private`, because YouTube was still
  processing it. The workflow classified that as a mismatch, and
  `P08X Revert to Private` put the video back to private, so no unverified
  public video was left behind. That run is why `P07W Gate-2 Settle` (a
  30-second wait) now sits before Gate-2. The re-run passed Gate-2 and wrote a
  verified receipt. The test videos were deleted afterwards.
- **Scheduled test publication.** On 2026-08-07 a test publication fired from
  the schedule trigger, passed Gate-2 read-back verification, and ended with a
  verified receipt.
- **Analytics.** The analytics workflow has run unattended on its daily
  schedule and fetched real metrics. It has also ingested real comments (three,
  posted from the channel's own account) while keeping commenter identity and
  comment text out of the analysis records.

**Not yet observed:** an unattended publication of real production content.

Six nodes in the publication workflow were renamed after these runs. The change
also updated the internal references to those nodes and rewrote five node
notes. No logic changed. This was checked by reversing the renames: the result
matched the pre-change export byte for byte across all 46 nodes, apart from the
five rewritten notes. The renamed nodes have not yet run in a publication.
