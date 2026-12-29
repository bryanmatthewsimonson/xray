# Blossom Binary Media Archiving — Kickoff

**Status: Slices B.0–B.4 + Embedded Playable Media Player CODE-COMPLETE 2026-12-15 (Slice B.1 live-verified against local Blossom server; B.2–B.4 ready for live walk after companion restart + extension reload).**

Drafted from an architecture review with the maintainer (2026-12-15) after the
archive unification (JOURNAL 2026-12-14, preparing X-Ray for RAG-primary
selection) and bidirectional relay sync / single-pubkey consolidation (JOURNAL
2026-12-15). Recorded maintainer choices:

- `[RULING: maintainer, 2026-12-15]` Target **NOSTR Blossom (BUD-01 / BUD-02 /
  BUD-03)** directly; skip deprecated NIP-96.
- `[RULING: maintainer, 2026-12-15]` Support a **local self-hosted Blossom
  server** from day one, with a clean migration/mirroring path to **Cloudflare
  R2** (or other remote HTTPS Blossom servers) later.
- `[RULING: maintainer, 2026-12-15]` Default video quality cap to **720p**,
  overridable both in **Settings** and as a **one-off override at archive /
  publish time**, including **4K (2160p)** and **Original / maximum available**
  options (never enabled by default).
- `[RULING: maintainer, 2026-12-15]` Land **Slice B.0** (this kickoff + journal
  record) before writing Slice B.1 code.

Related: `companion/transcriber/README.md` (the loopback companion service this
extends), `docs/TRANSCRIBE_ANYWHERE_KICKOFF.md` (the generic `yt-dlp` funnel
and `media_key` contract), `docs/DIRECT_CLOUD_TRANSCRIBE_KICKOFF.md` (the
sibling-client isolation pattern), `docs/NIP_DRAFT.md` (kind-30023 additive
tags and W3C `FragmentSelector` time ranges), `docs/THREAT_MODEL.md` (B9/B10/B13
and the new B14/B15 boundaries), `docs/CONSTITUTION.md` Art. 10 (the wire
covenant).

---

## 1. Diagnosis — text-only captures leave audiovisual evidence fragile and unclippable

When X-Ray captures a YouTube video (or a podcast, social post, or web article)
today, it archives **text and remote URLs only**:

- `companion/transcriber/transcriber/pipeline.py` downloads audio into a
  per-job `tmp/<job_id>/` directory and deletes it in `finally` immediately
  after transcription.
- Extracted PDF/EPUB figures (`xray-figure:<sha256>`) and Facebook/Instagram/
  TikTok screenshots (`article.evidence.screenshot`) live strictly in local
  IndexedDB or extension storage; nothing uploads them on publish.
- Video bytes are never archived anywhere.

Two concrete casework problems follow:

1. **Evidentiary link rot and takedown loss.** If YouTube deletes a video,
   terminates a channel, or alters an upload, the signed `kind: 30023` event
   still holds the transcript and metadata, but the underlying audiovisual
   evidence cannot be independently verified or replayed.
2. **No durable media backing for RAG synthesis.** X-Ray already records
   diarized speaker-turn timestamps (`article.transcription.segments`) and
   emits W3C `FragmentSelector` ranges (`t=<start>,<end>`) on `kind: 30040`
   claim anchors (`docs/NIP_DRAFT.md`). Following the 2026-12-14 shift toward
   a single unified archive for RAG-primary selection, a future RAG pipeline
   needs durable, content-addressed, HTTP-range-seekable media bound to those
   timestamps so it can retrieve and assemble video clips directly from
   archived assets.

**The job to be hired:** let the operator archive a captured YouTube video's
binary media to a Blossom server (starting with a local self-hosted Blossom
server, portable later to Cloudflare R2 / remote HTTPS Blossom), bind its
verified SHA-256 and metadata additively onto the `kind: 30023` record, and
preserve a faststart container that any future RAG pipeline can range-slice by
`(sha256, start_sec, end_sec)`.

---

## 2. The design in one paragraph

Media archiving splits cleanly across X-Ray's existing capability seam: the
**loopback companion** (`companion/transcriber/`) downloads the video via
`yt-dlp` at the chosen quality preset (`720p` default, overridable in Settings
or per capture/publish up to `4K` or `Original`), remuxes losslessly with
`ffmpeg -movflags +faststart` for HTTP range-seeking, computes the streaming
SHA-256 and `ffprobe` metadata, and pauses in `awaiting_auth`; the **browser
extension** probes `HEAD /<sha256>` to skip duplicate uploads, presents the
exact file size and target server for user confirmation, signs a short-TTL
BUD-02 `kind: 24242` authorization event bound strictly to that single `sha256`
via the existing `Signer` facade (Local / NIP-07 / NSecBunker), and sends the
signed `Authorization: Nostr <b64>` header back to the companion — which
streams the file directly from disk via `PUT /upload`, verifies the returned
descriptor's `sha256`, and deletes its temp directory in `finally`. Private
keys never leave the extension, large video binaries never cross
`chrome.runtime`, and `kind: 30023` records the archived asset via additive
NIP-92 `imeta` tags without minting any new custom X-Ray kind or changing the
canonical article hash (`x`).

---

## 3. Guard rails (invariants and enforcement points)

Every invariant names its enforcement point (`.claude/skills/architect`
Standard 7):

1. **Zero `nsec` outside the extension.** `[RULING: THREAT_MODEL Asset #1]`
   The companion never receives, stores, or derives a Nostr private key. It
   accepts only a single-use, single-`sha256`, short-TTL `Authorization: Nostr`
   header held memory-only (never written to disk or logs).
   *Enforcement:* `companion/transcriber/tests/test_media_archive.py` asserts
   `spec.json`, `jobs/<id>.json`, and logs never contain `Authorization` or
   `nsec1`.
2. **Loopback pin intact; sibling isolation for Blossom HTTP.**
   `src/shared/transcriber-client.js` stays pinned to `127.0.0.1`/`localhost`.
   Direct extension-side Blossom HTTP calls (`HEAD` existence checks in B.1;
   small-blob `PUT` in B.3) live in a sibling module `src/shared/blossom-client.js`
   that imports **zero** functions from `transcriber-client.js` so
   `X-Transcriber-Token` can never leak to a Blossom server (the
   `THREAT_MODEL.md` B13 invariant).
   *Enforcement:* `tests/blossom-guards.test.mjs` static import assertion.
3. **Extension-pages-only message gate & flag re-check.** Every
   `xray:blossom:*` message is handled in `src/background/blossom-handlers.js`,
   rejects content-script senders (extension origin only, matching
   `xray:llm:job:*`), and re-reads `loadFlags()` + `isEnabled('blossomArchiving')`
   on every call (MV3 wake safety).
   *Enforcement:* `tests/blossom-guards.test.mjs` + `tests/structure-guards.test.mjs`.
4. **Canonical article hash (`x`) and `d` tag untouched.** Adding `imeta` tags
   to `kind: 30023` is strictly additive: `imeta` carries `x <sha256>` *inside*
   the `imeta` tag array, never as a second top-level `['x', ...]` tag.
   *Enforcement:* `tests/wire-fixtures.test.mjs` (existing fixtures remain
   byte-identical; new `imeta` fixture asserts top-level `x` equality).
5. **Receiver-side SHA-256 verification.** Neither the companion nor
   `blossom-client.js` trusts a Blossom server's descriptor response without
   asserting `descriptor.sha256 === expectedSha256`.
   *Enforcement:* unit tests in `tests/blossom.test.mjs` and
   `companion/transcriber/tests/test_media_archive.py`.
6. **No uncleaned temp video files on disk.** The companion deletes
   `tmp/<job_id>/` in `finally` after upload or error, on `POST /jobs/{id}/cancel`,
   and via a TTL sweeper (default 30 min) for abandoned `awaiting_auth` jobs.
   *Enforcement:* `test_media_archive.py` failure/cancel/TTL tests.
7. **Graceful absence.** With `blossomArchiving` off, zero Blossom UI appears,
   zero network calls fire, and behavior is byte-identical to today. With the
   flag on and the companion stopped or outdated (`/health` missing
   `media_archive: true`), the UI surfaces a clear actionable notice naming the
   fix (restart/update companion) and never breaks ordinary capture or publish.
   *Enforcement:* unit tests + headless smoke flag-off check.

---

## 4. Deep modules, seams & execution-context placement

Context placement follows capability (`.claude/skills/architect` Standard 1).
New logic lives in dedicated extracted modules so `src/background/index.js`,
`src/reader/index.js`, and `src/options/index.js` stay under their shrink-only
line ceilings (`tests/structure-guards.test.mjs`):

| Module | Context & Lane (`scripts/lanes.mjs`) | Deep Interface & Responsibility |
|---|---|---|
| `src/shared/blossom.js` | Shared pure (SW + pages, zero DOM) · `wire` | Pure BUD-02 & NIP-92 module: `buildBlossomAuthEvent`, `encodeAuthHeader`, `validateBlossomServerUrl`, `validateBlobDescriptor`, `buildImetaTag`, `parseImetaTags`, `QUALITY_PRESETS`. |
| `src/shared/blossom-client.js` | Service Worker only · `bus` | Direct Blossom HTTP adapter (sibling of `transcriber-client.js`, zero imports from it): `getBlossomConfig`, `checkBlobExists` (`HEAD`), `uploadBlobDirect` (B.3 small local blobs), `probeServer`. |
| `src/shared/transcriber-client.js` | Service Worker only · `bus` | Extends existing loopback seam with `prepareMediaArchive`, `getMediaJobStatus`, `uploadPreparedMedia`, `cancelMediaJob`, gated on `/health` `media_archive: true`. |
| `src/background/blossom-handlers.js` | Service Worker · `bus` | Extracted handler for `xray:blossom:*` (delegated from `src/background/index.js`), enforcing extension-page sender check and `blossomArchiving` flag gate. |
| `src/reader/blossom-flow.js` | Extension page (`reader`) · `reader` | Pure state machine + injectable `io` (mirroring `reader/transcribe-flow.js`): MV3-safe polling via `xray:blossom:job:<mediaKey>`, `HEAD` dedupe, consent handoff, `Signer.signEvent`, upload, adoption into `article.mediaArchive`. |
| `src/reader/blossom-modal.js` | Extension page (`reader`) · `reader` | Consent & status UI: per-capture quality override (`Audio` / `480p` / `720p` / `1080p` / `4K` / `Original`), exact prepared byte size & codec, target server(s), visibility/copyright notice, verified hash readout. |
| `src/options/blossom-section.js` | Extension page (`options`) · `options` | Settings → Relays → **Media archiving (Blossom)**: `blossomArchiving` toggle + disclosure, server list (local loopback / optional LAN / remote HTTPS), default quality preset (`720p`), server probe button. |
| `src/shared/event-builder.js` | Shared · `wire` | Emits additive `imeta` tags on `kind: 30023` from `article.mediaArchive` and parses them back in `reconstructArticleFromEvent`. |
| `companion/transcriber/transcriber/media_archive.py` | Local Python companion (worker child only) | `download_media(url, tmp_dir, quality, emit)`, `remux_faststart(src, dst)`, `probe_and_hash(path)`, streaming `upload_to_blossom(path, server_url, auth_header, expected_sha256, emit)`. |
| `companion/transcriber/transcriber/server.py` | Local Python companion (HTTP front end) | `POST /media/prepare`, `POST /media/jobs/{id}/upload`, `/health` `media_archive: true`, separate `_media_queue` (never blocks GPU WhisperX queue), `awaiting_auth` TTL sweeper. |

### `xray:blossom:*` bus messages (all extension-pages-only)
Registered in `CLAUDE.md` and `tests/structure-guards.test.mjs` in Slice B.1:

- `xray:blossom:config` — returns flag state, configured servers, default
  quality preset, and companion `media_archive` readiness.
- `xray:blossom:prepare` — starts companion download + faststart + hash job;
  returns `{ ok, job_id }` immediately (never held open).
- `xray:blossom:status` — polls `/jobs/{id}` once (resets MV3 SW idle timer).
- `xray:blossom:head` — SW `HEAD <server>/<sha256>` probe for upload dedupe.
- `xray:blossom:upload` — forwards signed `Authorization: Nostr …` header to
  companion `/media/jobs/{id}/upload` (or runs direct SW upload in B.3).
- `xray:blossom:cancel` — cancels job and removes companion temp files.

---

## 5. Quality presets & container policy (RAG-ready)

`[RULING: maintainer, 2026-12-15]` Default preset is **`720`** (720p),
configurable in Settings (`xray:blossom:quality`) and overridable per capture
or at publish time:

| Preset ID | UI Label | Typical Size | `yt-dlp` Selection & Remux Policy |
|---|---|---|---|
| `audio` | Audio only | ~30–60 MB/hr | `bestaudio[ext=m4a]/bestaudio/best`; remux/keep M4A or Opus container |
| `480` | 480p (compact) | ~150–300 MB/hr | `bestvideo[height<=480][vcodec^=avc1]+bestaudio[acodec^=mp4a]/best[height<=480][ext=mp4]/best[height<=480]`; `ffmpeg -c copy -movflags +faststart` |
| `720` | **720p (default)** | ~400–800 MB/hr | `bestvideo[height<=720][vcodec^=avc1]+bestaudio[acodec^=mp4a]/best[height<=720][ext=mp4]/best[height<=720]`; `ffmpeg -c copy -movflags +faststart` |
| `1080` | 1080p (HD) | ~1–2.5 GB/hr | `bestvideo[height<=1080][vcodec^=avc1]+bestaudio[acodec^=mp4a]/bestvideo[height<=1080]+bestaudio/best[height<=1080]`; lossless faststart MP4 remux |
| `2160` | 4K (2160p) | ~5–15 GB/hr | `bestvideo[height<=2160]+bestaudio/best[height<=2160]`; lossless remux (`-c copy -movflags +faststart` for MP4-compatible VP9/AV1/H.264; fallback to `.webm`/`.mkv` without slow CPU re-encode) |
| `max` | Original (max available) | source-dependent | `bestvideo+bestaudio/best`; lossless remux (`-c copy -movflags +faststart` when MP4-compatible; never forces lossy CPU transcode) |

`[ENGINEERING-FACT]` For `<= 1080p`, H.264/AAC inside a faststart MP4 guarantees
universal browser playback AND instant HTTP Range-request slicing (`ffmpeg -ss
START -to END -i <blossom_url> -c copy clip.mp4`). For `2160`/`max`, YouTube
delivers VP9/AV1 streams; lossless remuxing avoids hours of CPU transcoding
while preserving HTTP range-seekability in `ffmpeg` and modern browsers.

**Publishing a capture and archiving the source file**
- Publish and republish use the current text, transcript and existing media
  references. X-Ray uploads eligible small assets such as WebVTT captions
  directly to configured Blossom storage. Neither step needs the companion.
- For a video or audio capture without an archived source file, **Review public
  release** offers an unchecked option to archive the file. Selecting it uses
  the [X-Ray companion](../companion/transcriber/README.md#on-demand-setup)
  to download the file without loading any transcription models. If that fails, the operator can publish
  without the file or cancel. Cancelling an upload stops publication.
- The toolbar archive dialog and the optional file archive during publication
  both offer a **Quality** dropdown. It defaults to the setting (`720p` on
  installation) and applies the chosen preset to that single job.
- Re-archiving the same capture at a different quality produces a new `sha256`
  and updates the `role: 'primary'` entry in `article.mediaArchive` (keeping
  older hashes in `article.mediaArchive` only if explicitly retained as
  secondary roles). `[INTERPRETATION: default — replace role:'primary' in place
  so kind:30023 emits one unambiguous primary video imeta]`

---

## 6. Wire format, local-vs-remote URLs & storage schema

### Local-vs-wire argument (`ecosystem-pm` Standard 9)
- **No new custom X-Ray kind is minted.** Existing `kind: 30023` carries
  archived media via standard **NIP-92 `imeta`** tags (`ecosystem-pm`
  Standard 4: compose with existing NIPs).
- **Wire format classification:** **ADDITIVE.** Existing `kind: 30023` events
  without `imeta` parse identically; pre-change and non-X-Ray clients either
  render NIP-92 `imeta` natively or ignore it cleanly while rendering the
  Markdown article/transcript.
- **`kind: 24242` (BUD-02 auth):** Ephemeral HTTP authorization header only,
  never published to relays; kind literal confined to `src/shared/blossom.js`.
- **`kind: 10063` (BUD-03 server list):** Standard upstream kind (CONSTITUTION
  Art. 10); deferred to Slice B.4, where any publish MUST fetch-and-UNION merge
  (`ecosystem-pm` Standard 7).

### Handling local self-hosted Blossom vs. future Cloudflare R2 / remote HTTPS
`[INTERPRETATION: 2026-12-15 — local-vs-wire URL hygiene for self-hosted Blossom]`

Because Blossom is content-addressed (`<server>/<sha256>.<ext>`), separating
the **immutable content hash** from **server location** makes migrating from a
local self-hosted Blossom server today to Cloudflare R2 tomorrow lossless and
zero-migration:

- **In local IndexedDB (`article.mediaArchive`):** Always store the full local
  record including the exact server URL (`http://127.0.0.1:<port>/<sha256>.mp4`
  or `https://...`), `sha256`, `mime`, `size`, `dim`, `dur`, `quality`,
  `vcodec`, `acodec`, `faststart`, `archivedAt`, and `fallbacks`.
- **On signed `kind: 30023` wire events (`imeta` tag):**
  - When at least one **public `https://` Blossom URL** exists (e.g., future
    Cloudflare R2 / domain-fronted Blossom): emit full NIP-92 `imeta`:
    ```json
    [
      "imeta",
      "url https://blossom.example.com/<sha256>.mp4",
      "m video/mp4",
      "x <sha256>",
      "size 184523019",
      "dim 1280x720",
      "dur 1842.4",
      "alt Archived source video (720p faststart MP4)",
      "fallback https://mirror.example.com/<sha256>.mp4"
    ]
    ```
  - When archived **only on a loopback or LAN Blossom server** (`127.0.0.1`,
    `localhost`, `192.168.x.x`, `*.local`): **omit the non-routable local `url`
    from signed `imeta` by default** and emit:
    ```json
    [
      "imeta",
      "x <sha256>",
      "m video/mp4",
      "size 184523019",
      "dim 1280x720",
      "dur 1842.4",
      "alt Archived source video (720p faststart MP4)"
    ]
    ```
    *Rationale:* prevents leaking private LAN IP addresses or baking dead
    `127.0.0.1` ports into immutable signed events, while pinning the exact
    `sha256` and media metadata on the wire. Any local RAG consumer (or BUD-03
    client) resolves `<configured_blossom_base>/<sha256>.<ext>` directly from
    `x <sha256>` + `m <mime>`, and once the operator mirrors the blob to
    Cloudflare R2 later, `x <sha256>` matches byte-for-byte with zero
    re-encoding. *(If a future user explicitly opts into emitting a loopback
    URL on a private-only relay, that can be an explicit opt-in toggle later;
    default stays non-leaking.)*

### Storage schema (`schema-evolution`)
- **IndexedDB (`xray-archive`, `DB_VERSION = 3`):** **No `DB_VERSION` bump.**
  `article.mediaArchive` is an optional additive array inside the existing
  `articles` object store. Old records read cleanly; `backup.js` exports,
  restores, and merges `articles` automatically; rollback is safe because older
  builds ignore unknown properties on `article`.
- **`chrome.storage.local` keys (one-way namespace — recorded in JOURNAL
  2026-12-15):**
  - `xray:blossom:servers` — JSON array of `{ url, enabled, allowLan? }`.
  - `xray:blossom:quality` — `'audio' | '480' | '720' | '1080' | '2160' | 'max'`
    (default `'720'`).
  - `xray:blossom:job:<mediaKey>` — transient job handle (7-day TTL sweep),
    **excluded from `backup.js`** via `isBlossomJobKey()` alongside
    `isLlmJobKey()` (`src/shared/backup.js:143`).
- **Feature flag:** `blossomArchiving: false` in `FLAGS_DEFAULTS`
  (`src/shared/metadata/feature-flags.js`).
- **`docs/NIP_DRAFT.md` parity:** Same PR as Slice B.1 adds the `imeta`
  archived-media subsection under `kind: 30023` additive tags.

---

## 7. Security & Threat Model Delta (`security-threat-modeler`)

Slice B.1 adds two rows to `docs/THREAT_MODEL.md` §3:

| # | Boundary | Crossing data | Receiver-side controls |
|---|---|---|---|
| **B14** | **companion → Blossom server** | Streamed media bytes + one-time `Authorization: Nostr <b64>` (`kind: 24242`) | User-initiated only behind `blossomArchiving` flag; companion validates `server_url` (`https://` for public hosts; `http://` permitted for loopback `127.0.0.1`/`localhost`/`[::1]`; private LAN IPs require explicit `TRANSCRIBER_ALLOW_LAN_BLOSSOM=1`; embedded creds and link-local/metadata `169.254.0.0/16` / `fe80::/10` always refused); `auth_header` memory-only (never disk/logs); returned `sha256` verified against local hash; `tmp/<job_id>/` deleted in `finally` + TTL sweeper. |
| **B15** | **extension SW → Blossom server** | `HEAD /<sha256>` dedupe probe (B.1) and small-blob `PUT /upload` (B.3) | Lives in `src/shared/blossom-client.js` (guard-tested zero imports from `transcriber-client.js`, so `X-Transcriber-Token` never leaks); re-checks `blossomArchiving` flag on every call; applies identical server URL validator + descriptor `sha256` equality check; `xray:blossom:*` messages refuse content-script senders (extension pages only). |

**Required user disclosures (Settings + Consent modal + `THREAT_MODEL.md`):**
- **Public Blossom visibility (Asset #3 — capture pattern):** Public Blossom
  servers serve blobs to anyone holding `<sha256>` and often expose
  `/list/<pubkey>`. Using a local self-hosted or access-controlled Blossom
  server avoids disclosing unpublished casework to third parties.
- **Copyright / DMCA:** Uploading copyrighted third-party video to public
  Blossom servers may result in takedowns or host removal.
- **Manifest permissions:** Zero new `manifest.json` permissions required
  (extension already holds `<all_urls>` and `http://127.0.0.1/*`; justify
  Blossom under existing permissions in `docs/THREAT_MODEL.md`).

---

## 8. Falsifiable Success Criteria, Kill Criteria & Non-Goals (`product-manager`)

### Check date
**2027-01-26** (6 weeks from B.0 ratification) or the first release tag after
Slice B.1 merges, whichever comes first.

### Falsifiable success criteria
1. **Casework pull:** ≥ **5 real YouTube captures** in active casework archived
   to the maintainer's local Blossom server and published with verified `imeta`
   hashes (`x <sha256>`).
2. **RAG range-slice proof:** On ≥ **1 archived YouTube video**, an independent
   command using only the published `kind: 30023` `x <sha256>` + timestamped
   transcript/claim `FragmentSelector` extracts a clean clip via HTTP Range
   request (`ffmpeg -ss <start> -to <end> -i <blossom_base>/<sha256>.mp4 -c copy
   clip.mp4`) without downloading the full video or contacting YouTube.

### Kill criteria at birth
If by the check date fewer than 5 real captures used Blossom archiving across
real casework, or operational friction (upload/remux time, disk management,
YouTube throttling) outweighs evidentiary value:
- Retire the upload UI behind `blossomArchiving: false` (or remove the emit
  path),
- Keep `imeta` parsing tolerant on read forever (`ecosystem-pm` Standard 10),
- Record the kill rationale in `docs/journal/YYYY-MM.md` (Art. 11
  kill-and-revisit, git-recoverable).

### Non-goals (for Slice B.1)
- **No NIP-96 support** (deprecated upstream; `[RULING: maintainer, 2026-12-15]`).
- **No automatic archival on capture** (bandwidth, disk, and privacy consent
  require explicit user initiation).
- **No client-side blob encryption** (breaks direct HTTP range-request clipping
  for RAG; private/local Blossom server is the privacy boundary).
- **No RAG indexer or compilation-video UI** (this wave produces the durable,
  range-seekable, timestamp-anchored assets that RAG consumes).
- **No `kind: 10063` publishing in B.1** (deferred to B.4 after B.1 proves
  casework pull).

---

## 9. Phased Slice Plan & Maintainer Attention Budget

| Slice | Scope | Reversibility | Maintainer Attention |
|---|---|---|---|
| **B.0** *(this doc)* | Kickoff doc + JOURNAL entry ratifying protocol, local+R2 posture, quality presets, and one-way doors (`xray:blossom:*`, additive `imeta`). | One-way door record | ~5 min review |
| **B.1** *(MVP — dogfood first)* | YouTube video → companion (`yt-dlp` + faststart remux + streaming SHA-256 + `awaiting_auth` + streaming `PUT /upload`) → extension (`blossom.js`, `blossom-client.js`, `blossom-handlers.js`, `blossom-flow.js`, `blossom-modal.js`, `options/blossom-section.js` with `720p` default + per-capture/publish override up to `4K`/`Original`, `event-builder.js` additive `imeta`, `NIP_DRAFT.md`, `THREAT_MODEL.md`, `backup.js`, guards + headless smoke). | Wire additive (one-way); UI/companion (two-way) | ~15–20 min PR review + 1 live YouTube walk against local Blossom + 1 `ffmpeg` range-slice check |
| **B.2** *(after B.1 pull)* | Combined Transcribe + Archive (download once, extract audio locally via `ffmpeg -vn`), optional WebVTT/JSON diarized-transcript sidecar on Blossom for zero-IDB external RAG, BUD-04 multi-server mirroring (local Blossom → Cloudflare R2 / remote HTTPS), widen companion archival from YouTube to all `media_url`-admitted URLs. | Two-way (sidecar uses same additive `imeta`) | ~15 min review + 1 combined walk |
| **B.3** *(after B.1 pull)* | Direct SW uploads via `blossom-client.js` (no companion) for small local assets: social screenshots (`article.evidence.screenshot`, populating existing `screenshot_url`), PDF/EPUB figures (`xray-figure:<sha256>`), and opt-in web article images. | Two-way (reuses `imeta` + existing `screenshot_url`) | ~15 min review + 1 screenshot/PDF walk |
| **B.4** *(optional)* | Opt-in BUD-03 `kind: 10063` server list sync (fetch-and-UNION merge) + Portal archive health / liveness (`HEAD`) / one-click mirror to R2. | Standard upstream kind (fetch-and-merge) | ~10 min review |

---

## 10. Verification Risk-to-Layer Matrix (`verification-engineer`)

Note on existing debt (`docs/SMOKE_TEST.md` ledger): LT.1–LT.14 (Transcribe
Anywhere companion paths) remain unwalked; Slice B.1's live walk will directly
observe the companion's YouTube download + Blossom upload path.

| Principal Risk | Verification Layer | What Observes It |
|---|---|---|
| BUD-02 `kind: 24242` event shape, header encoding, URL/SSRF validator (loopback vs LAN vs public HTTPS), descriptor `sha256` mismatch, `imeta` build/tolerant parse | **Unit test** (`node --test tests/blossom.test.mjs`) | Pure tests + unknown-tag tolerance fixtures + tampered-hash refusal |
| Existing `kind: 30023` events or canonical `x` hashes altered | **Golden wire fixtures** (`tests/wire-fixtures.test.mjs`) | Existing fixtures byte-identical; new `imeta` fixtures (public URL + local hash-only) verified |
| `X-Transcriber-Token` leak to Blossom, content-script access to `xray:blossom:*`, kind literals outside builders, job keys in backups | **Guard tests** (`tests/blossom-guards.test.mjs`, `tests/structure-guards.test.mjs`) | Static import check, closed message registry, backup exclusion test |
| Companion `yt-dlp` preset mapping (`audio`/`480`/`720`/`1080`/`2160`/`max`), `-movflags +faststart`, lossless 4K/Original remux, streaming upload + hash check, `finally`/TTL cleanup, SSRF block | **Python unit test** (`pytest companion/transcriber/tests/test_media_archive.py`) | Local mock Blossom HTTP server + mocked `yt-dlp`/`ffmpeg` args + forced failure/cancel cleanup assertions |
| Full prepare → MV3 poll → `Signer` sign → upload → `imeta` publish → flag-off absence | **Agent-runnable headless smoke** (`tools/smoke/`) | Headless Chromium + local stub companion + local stub Blossom server BIP-340-verifying `kind: 24242` |
| Live YouTube download, real local self-hosted Blossom server upload, per-publish quality override, NIP-07 approval popup, remote `ffmpeg -ss ... -to ... -i <blossom_url>` range-slice | **Live manual walk** *(needs-human-eyes, recorded in `docs/SMOKE_TEST.md` ledger)* | Real YouTube video → local Blossom → `ffmpeg` range-slice clip verification + companion-stopped graceful degradation |
