# Threat model

**Status:** living document. Every PR that adds or changes a surface
updates its row here in the same PR (`.claude/skills/security-threat-modeler`
Standard 1).
**Date:** 2026-08-09. **Scope:** the extension, the loopback companion
service, and the data they hold.

X-Ray holds NOSTR private keys in browser storage, injects scripts into
the MAIN world of every page, strips CSP via `declarativeNetRequest`,
hooks `fetch`/XHR on hostile platforms, and ships prompts and audio to
cloud providers — on behalf of an operator running adversarial
casework. This document says what is worth stealing, which boundaries
an input crosses to reach it, and what checks that boundary.

It is written to be read by someone deciding whether to trust the tool
with their own investigation, not only by its authors.

---

## 1. Assets, in order

1. **Signing keys.** `local_primary_identity` (the operator's `nsec`)
   and `local_keys` (per-entity keys plus the `xray:user` entity-sync
   key), both in `chrome.storage.local`. Compromise means an attacker
   publishes as the operator or as any entity they speak for, and can
   decrypt entity sync. Irrecoverable: NOSTR identity is the key.
2. **The unpublished casework corpus.** Captures, claims, assessments,
   verdicts, audit runs, case briefs, extraction records. This is the
   deliverable — an investigation is months of work — and much of it is
   deliberately not yet public.
3. **The operator's capture pattern.** What they captured, whose pages,
   and when. For adversarial casework this is arguably more sensitive
   than the corpus: it discloses who is under scrutiny before any
   finding is published.
4. **Third-party credentials.** The Anthropic API key, AssemblyAI /
   Deepgram keys, the companion auth token. Financially abusable, and
   their traffic reveals asset 3.

Everything else — caches, derived views, UI state — is replaceable.

---

## 2. Attacker classes

| Class | Capability assumed |
|---|---|
| **Malicious captured page** | Runs arbitrary script in its own MAIN world; can read and post `window.postMessage`; authored the text the capture pipeline and the LLM will read. **Assume every captured page is hostile** — the tool is pointed at people who would rather not be captured. |
| **Malicious relay** | Returns arbitrary events for any filter, including events forged to look like a followed author's. |
| **Malicious peer / shared file** | A collaborator's backup, case bundle, or entity-sync payload — semi-trusted at best, and at 1.0 this is a routine group workflow. |
| **Compromised cloud provider** | Anthropic, AssemblyAI, Deepgram: sees whatever is sent, and returns text the tool will act on. |
| **Local software** | Anything on the machine that can reach `127.0.0.1` and thus the companion. |
| **Shoulder / screenshot** | Whatever the UI renders on screen, including into a screenshot pasted into a bug report — and, since 2026-09-07, whatever the `browser-smoke` CI job uploads as a public Actions artifact (screenshots of every extension page and of the seeded case dashboard, the built kind-30070 event, page-error text), readable by any logged-in GitHub user. |

Explicitly **out of scope**: an attacker with the operator's unlocked
browser profile, and a malicious NIP-07 signer extension the operator
installed. Both already hold the assets.

---

## 3. Trust boundaries and their controls

| # | Boundary | Crossing data | Receiver-side control |
|---|---|---|---|
| B1 | page DOM → content script | captured HTML/text | Readability + Turndown; handlers return plain data, never DOM or code |
| B2 | page MAIN world → content script | NIP-07 `postMessage` replies | **Unguessable request id; returned event must match the requested pubkey/kind/tags/content and pass BIP-340 verification** (`content/nip07-client.js`) |
| B3 | page MAIN world → content script | `xr:apihook:event` GraphQL captures | shape-checked in `shared/api-hook-buffer.js` — **see gap G1** |
| B4 | extension page ↔ service worker | `xray:*` runtime messages | typed dispatch, one handler per type — **see gap G2** |
| B5 | relay → extension | signed events | id-hash + BIP-340 verified at one choke point before storage or render |
| B6 | imported file → storage | backup / case bundle / entity sync | shape validation; `local_keys` **never** accrues on merge (`MERGE_EXCLUDED_KEYS`); import verifies rather than trusts. Keys enter the keystore only through writes that hold the `xray.local_keys` lock: a bundle key through `importKey` (refuses an occupied name holding different material); a pulled sync key through `upsertKeys` (replaces its own name only; pubkey/npub/nsec derived from the private key, never taken from the payload), and only under `entity:<the pulled record's own id>` — a stored record whose `keyName` names any other slot (the reserved `xray:user`, another entity's) is refused, logged and counted malformed, as is a key that is not 64 hex or that secp256k1 rejects (0, or ≥ the curve order); a replace-all backup restore rewrites `local_keys` wholesale under the same lock (`withKeyStoreLock`). The pull installs keys BEFORE it writes entity rows (a failed key write writes no rows), and the rows merge into a fresh registry read under the `xray.entities` lock. Every entity-row import (bundle `importRecord`, sync pull, backup merge and restore) reads the registry strictly: a failed read writes nothing, where it used to read as empty (erasing the other records). A backup restore or merge also re-reads the workspace pointer strictly and refuses unless it agrees with the page's cached pointer, and re-verifies it before its storage phase and each database it fills (not in its version pre-check, which opens each database through the cache — a follow-up). A case-bundle import pins the workspace it planned in: a key or record step that finds another is refused, and a row's "is a key installed?" is judged from a strict `local_keys` read (made through the page's pointer; the row's write is refused unless the pointer held still from before that read, so a switch there and back writes nothing) |
| B7 | captured content → LLM prompt | article text (the one article pass; the UA.1 supplied-claim-index loop existed only for the UA.1–UA.2 bridge and retired with the standalone pass) | attacker-authored by definition; grounding rules treat model quotes as search keys, never evidence; **no model output is ever auto-applied**. Extract entity mentions are machine-grounded, per-atom `about` refs resolve only against the extract's own ref set, and every artifact still passes the human Accept |
| B8 | LLM → extension state | proposals, briefs | every suggestion is human-accepted; nothing durable without an explicit Accept. Since 2026-09-05 the RAW result of a corpus-map / corpus-reduce / entity-page call — and since 2026-09-25 of a hypothesis-edge, claim-link, forensic-corpus, entity-audit, or Quick-audit call — also rests in `chrome.storage.local` as an LLM job record (`xray:llm-job:*`, `shared/llm-jobs.js`) between the worker finishing and the page persisting or showing it — the page still validates, grounds, and human-gates it exactly as before. The record holds the raw RESULT, never the request or key material; but results quote the casework they read, and a Quick-audit result embeds the audited article's normalized text and capture metadata (the assembled audit's `body_markdown`). It is excluded from every backup path and deleted by the page's ack; otherwise it is swept lazily — the first job start in each worker lifetime drops records older than 7 days. Job records are not among the named workspace-content keys, so a workspace reset or removal leaves them on disk until that sweep (a recorded follow-up). A record the page never received outlives the tab that asked and is served to the next start with the same scope in the same workspace — for the five 2026-09-25 passes only to a start carrying the very request it answered (the worker re-hashes the request against the key) |
| B9 | extension → cloud provider (**via the companion**) | prompts, audio, API keys | user-initiated only; keys memory-only in the companion child process, never written to its disk or logs. **This row covers the COMPANION-MEDIATED path only** — its central control (keys held in a child process) does not exist when there is no companion; see B13. The audio may now come from any URL the companion admitted (Transcribe Anywhere), not only a YouTube video — the admission gate is B10's, not this row's |
| B10 | extension → companion | transcription jobs, incl. the target media URL | **Companion-mediated path only** — the direct path (B13) never reaches this admission gate and ports it extension-side instead.  pinned to `127.0.0.1`/`localhost`; optional shared token on every path except `/health`. The companion accepts any user-designated public https URL, not a YouTube allowlist (Transcribe Anywhere), and shells out to yt-dlp with it. Two enforcement points, not one: SYNCHRONOUS admission (`media_url.validate_media_url`, 400 on failure, no job created) requires https-only, refuses embedded credentials, and resolves the hostname to deny any non-global address (including NAT64/IPv4-mapped decoding so a wrapped `169.254.169.254` is caught); a separate ASYNCHRONOUS probe inside the worker child (`download.download_audio`, after the `202`, once yt-dlp has resolved the URL) refuses live streams and enforces the `TRANSCRIBER_MAX_DURATION_S` cap (4h default) — a too-long or live URL is admitted, then fails the job, never a `400`. **See gap G8**: the admission check is best-effort, not a closed SSRF gate |
| B11 | storage → screen | keys and tokens | presence-only rendering; credential inputs are `type="password"` and never repopulate a secret into a visible field |
| B12 | companion → target host | the configured `TRANSCRIBER_COOKIES_FILE` (a full browser cookie export) | opt-in **per host** via `TRANSCRIBER_COOKIES_HOSTS` (default: the five YouTube hosts, exact-match, no subdomain wildcard) — `media_url.cookies_allowed_for`. Before Transcribe Anywhere this was unconditional, safe only because B10's admission gate was YouTube-only; a user who widens `TRANSCRIBER_COOKIES_HOSTS` is deliberately trusting those hosts with those cookies |
| B13 | **extension → cloud provider (direct, no companion)** | a media URL and an API key | `shared/direct-transcribe.js` (AssemblyAI) and `shared/direct-transcribe-deepgram.js` (Deepgram, DC.3) — SIBLING modules, each with its own pinned origin and its own credential key, sharing ONLY the provider-neutral URL admission gate (a second copy of a security gate would drift). Both behind the SAME `directCloudTranscription` flag: one consent decision covers "may X talk to a transcription provider directly", never one per vendor. Service worker only, behind the default-off `directCloudTranscription` flag **re-checked on every call including the poll** (an MV3 worker wakes mid-job; a credentialed request must not outlive the flag that authorized it). Origin PINNED to an `https://api.assemblyai.com` literal — no base-URL preference, no request URL built from stored state or from a response body (`tests/provider-host-pin.test.mjs`). The module imports NO function from `transcriber-client.js`, only the credential key name: `companionFetch` attaches `X-Transcriber-Token` to every request, so reuse would send the companion secret to AssemblyAI. B10's admission gate is ported extension-side as `blockedDirectMediaUrl` — https-only, embedded-credential refusal, non-global-address deny with v4-mapped and NAT64 decoding — refusing before any network call. Key never leaves the SW, is scrubbed from every returned error, and pages see presence booleans only. `model_info` is CONSTRUCTED, never echoed, so a provider response cannot dictate published provenance. **See gap G9** |
| B14 | **companion → Blossom server** | streamed media binary + one-time BUD-02 `Authorization: Nostr <b64>` (`kind: 24242`) + optional combined-transcribe cloud API key | User-initiated only behind default-off `blossomArchiving` flag; `nsec` never leaves the extension — the companion receives only single-use, single-`sha256`, short-TTL `Authorization` header(s) (primary + optional mirrors) held memory-only (passed to the upload worker via `BLOSSOM_AUTH_HEADER` / `BLOSSOM_UPLOAD_TARGETS` env vars, cleared on spawn, never written to `spec.json` or logs). When `also_transcribe` uses a cloud provider, the API key likewise rides memory-only env (`ASSEMBLYAI_API_KEY` / `DEEPGRAM_API_KEY`). `media_url.validate_blossom_url` enforces `https://` for public hosts, allows loopback (`127.0.0.1`/`localhost`/`[::1]`) out of the box for local self-hosted Blossom, requires explicit `TRANSCRIBER_ALLOW_LAN_BLOSSOM=1` for private LAN hosts, and unconditionally refuses embedded credentials and link-local/cloud-metadata ranges (`169.254.0.0/16`, `fe80::/10`, NAT64/v4-mapped). Returned Blob Descriptor `sha256` is verified against the locally computed hash on every target; `tmp/<job_id>/` is deleted in `finally`, on cancel, and by the `awaiting_auth` TTL sweeper. **Visibility disclosure (Asset 3):** public Blossom servers serve blobs to anyone holding `<sha256>` and often expose `/list/<pubkey>`, disclosing archived casework before publish; local/private Blossom is recommended for sensitive unpublished work. |
| B15 | **extension SW → Blossom server** | `HEAD /<sha256>` dedupe/health probe, `OPTIONS /upload` reachability probe, direct small-blob `PUT /upload` (≤ 50 MB), BUD-04 `PUT /mirror`, verified `GET /<sha256>` for local→remote migration, and BUD-03 `kind: 10063` relay sync | Lives in `src/shared/blossom-client.js`, a SIBLING of `transcriber-client.js` importing zero functions from it so `X-Transcriber-Token` can never leak (`tests/blossom-guards.test.mjs`). Re-checks `loadFlags()` + `isEnabled('blossomArchiving')` on every operational call (MV3 wake safety). Applies the same URL/SSRF validator (`validateBlossomServerUrl`) and receiver-side descriptor / byte SHA-256 verification (`validateBlobDescriptor`, `fetchVerifiedBlobBytes`). Remote `<img>` archiving enforces `blockedImageUrl()` SSRF protection and a 50 MB direct cap. BUD-03 `kind: 10063` publishing excludes loopback/LAN servers and uses fetch-and-UNION merge. All 10 `xray:blossom:*` runtime messages are handled in `src/background/blossom-handlers.js` and refuse content-script senders (`fromExtensionPage(sender)` — extension pages only). Reuses existing `<all_urls>` host permission (no manifest expansion). |
| B16 | **host page ↔ cross-origin overlay iframe (`src/overlay/overlay-card.html`) ↔ service worker** | minimal locate-only metadata (`xray:overlay:lookup`), full corpus cards/notes (`xray:overlay:card`, `xray:overlay:note:*`, `xray:overlay:incorporate`, `xray:overlay:pull`), and `postMessage` resize/seek/close frames | Default-off behind `inlineOverlay`. Content script NEVER receives private note text, verdicts, assessments, rationales, audit scores, forensic notes, or pubkeys — `toLookupItems` / `toLookupSummary` (`shared/context/lookup-strip.js`) enforce an explicit field allow-list guarded by `LOOKUP_FORBIDDEN_KEYS`. Full content renders strictly inside the extension-origin iframe (`overlay-card.html`) or Sidepanel fallback (`src/sidepanel/overlay-focus.js`). `overlay/index.js` stays inert if nested inside a third-party iframe (`window.parent !== window.top`) and validates a per-instance random nonce on `postMessage`. SW handlers in `src/background/overlay.js` enforce `senderAllowed`: extension-origin exact-path check (`overlay-card.html` or `sidepanel/index.html`) AND canonical tab-URL binding (`sender.tab.url` matches `message.url`) for every read/write card/note/pull/incorporate call; `xray:overlay:syncCircle` requires `fromExtensionPage(sender)` (refuses content scripts). Every web capture (`capturePage` / `withOverlaySuspended` + `stripOverlayNodes`) tears down overlay DOM before Readability/Turndown/snapshot extraction so markers never pollute canonical text or `articleHash`. **See gap G11.** |
| B17 | **extension SW → NOSTR relays (overlay context discovery: Tier 0 Circle Sync, Tier 1 explicit pull, Tier 2 opt-in live discovery)** | Tier 0: `authors`-axis filter for followed investigators only (zero visited URLs sent); Tier 1: user-clicked per-page two-hop URL + graph-join filters (`#r`, `#i`, `#x`, `#a`, `#d`, `kind: 0`); Tier 2: automatic public-HTTPS URL lookup when opted in | Default-off behind `networkOverlay` (Tiers 0–1) and `liveUrlDiscovery` (Tier 2, default `false`). Tier 0 (`shared/context/circle-index.js`) downloads events strictly by `authors` (followed Circle + NIP-65 outbox relays via `widenRelays`) into local derived IndexedDB `xray-context-index` (excluded from backups; wiped on reset/erase), so passive browsing leaks ZERO browsing history to relays. Tier 1 (`shared/context/relay-pull.js`) fires only on explicit user click inside the authenticated overlay card/drawer. Tier 2 additionally passes `isSafeForLiveDiscovery` before any relay query: public `https://` only, refuses embedded credentials, non-global/LAN/loopback/link-local hosts, `.local`/`.internal` TLDs, default sensitive-site blocklist (banks, webmail, auth/admin hosts), and user-configured domain blocklist. All pulled events pass standard BIP-340 verification at `nostr-client.js` (B5) and remain outside the local corpus until explicit human acceptance across the Membrane (`incorporation.js`, R-015). |
| B18 | **Reader or entity side panel → Wikidata** | Entity name and subsequent edits during an explicit search. The service also sees the request IP. | The [picker](../src/shared/identity/wikidata-picker.js) sends a bounded query to the fixed [Wikibase search API](https://www.mediawiki.org/wiki/Wikibase/API) with an [application identifier](https://www.mediawiki.org/wiki/API:Etiquette). It omits credentials and referrer, rejects redirects, and sends no article URL, additional context or keys. Results are text only. It validates QIDs, builds links locally and caches up to 32 searches in page memory for 15 minutes. Closing the page discards the cache. |
| B19 | **Extension → clipboard → Web Lens host and public relays** | Source URL or public coordinate. The viewer operator and read relays see the request and client IP. | The user selects an HTTPS viewer. Source sharing strips fragments and rejects private hosts and common credential parameters. Sharing never embeds signing material, relay configuration or drafts. New publications require an explicit review and relay confirmation before automatic copy. The viewer accepts only supported routes, ignores relay hints, bounds untrusted frames and checks filter, ID and signature. It separates audits. Its Markdown renderer escapes embedded HTML, suppresses image loads and limits links to public HTTPS sources or generated member article paths. Trust the serving host to deliver the reviewed code. |

**Development and CI surfaces (2026-09-07).** The `browser-smoke` CI
job (`.github/workflows/ci.yml`, `tools/smoke/`) runs the built
extension in a headless Chromium on a GitHub-hosted runner with a
signing identity generated per run, and uploads its outputs as a public
artifact. Controls, all of them in the tree: egress is killed at the
browser level — every launch proxies non-loopback traffic to a dead
loopback port (`tools/smoke/lib/browser.mjs`), so neither the product
nor Chromium itself can reach a relay or anything else, and the `pages`
scenario re-verifies it every run (a navigation to a public https
origin must fail with a proxy error or the run stops); the MA.6 walk
additionally pins `default_relays` to `ws://127.0.0.1:1` and verifies
the pin by read-back before anything is clickable, stopping the run if
it did not take; the identity lives in a throwaway profile that is
deleted on `close()`, by a synchronous exit hook on every other exit
path, and by the runner's sweep after each scenario (the SIGKILL case),
and is never exported; seeds are fiction, never derived from a real
backup, bundle or capture, and no scenario screenshots a surface after
revealing a key — screenshots are the one output the key scan does not
read; the runner fails the run when any text output file matches an
`nsec1…` string or a private-key field name (`tools/smoke/run.mjs`); the job holds the workflow's read-only
`contents: read` token, uses no secrets, and is not a dependency of
`release.yml`, so a compromised Playwright browser download (fetched
without a checksum; `--with-deps` runs `sudo apt-get`) can lie about
the gate but cannot reach a release artifact or a secret. Written
invariant, checked at review: **browser-smoke never becomes a
dependency of `release.yml`, and this workflow never gains a secret.**

---

## 4. Standing invariants

- **Receiver-side validation.** Data crossing a boundary is
  attacker-controlled until validated *at the receiving end*. A
  sender-side sanitizer is a courtesy, not a control.
- **Custody.** `local_primary_identity` is stored outside the entity
  key registry, so exporting entity keys can never leak the operator's
  `nsec`. Guard-tested.
- **Keys never in artifacts.** No key material in logs, journal
  entries, issues, commits, test fixtures, or error strings. Test keys
  are generated at test time.
- **Loopback pinning.** The companion client only ever talks to
  `127.0.0.1`/`localhost`.
- **No keystore write erases what it did not touch.** Every
  `LocalKeyManager` write is a read-modify-write of FRESH storage under
  the `xray.local_keys` Web Lock that applies only its own names, and a
  read that FAILS aborts it (`Storage.getStrict`) instead of reading as
  empty; a write never dumps a page's in-memory copy. Replacing the key
  under an occupied name is only through `upsertKeys` (the entity-sync
  pull and the side panel's `xray:user` reinstall). The three writers
  that replace or clear `local_keys` wholesale — the replace-all backup
  restore (`applyBackup`), the workspace reset (`resetWorkspace`) and
  the workspace removal (`Workspaces.remove`) — take the same lock
  (`withKeyStoreLock`), so a write in flight on another page cannot land
  after them and undo them. No `src/` path writes `local_keys` outside
  the lock (`Storage.removeWorkspaceData` takes none itself; its one
  caller, `Workspaces.remove`, does). Every locked path refuses to run
  under any `location` other than a `chrome-extension:` /
  `moz-extension:` one (a context with no `location` at all, as in the
  Node tests, passes), because a Web Lock belongs to the requesting
  document's origin. Guard-tested in `tests/local-key-store.test.mjs`
  for every incremental writer and for the restore and reset races.
  Not guarded: the `Workspaces.remove` lock has no race test, and no
  static check stops a future wholesale writer from skipping the lock.
- **No observation of the operator.** No telemetry, no analytics, no
  usage measurement — refused, not deferred. The tool must not watch
  its user's investigations.
- **Nothing model-produced becomes durable without a human accept.**

---

## 5. Known gaps

Recorded honestly; each is either scheduled in `docs/ROAD_TO_1_0.md` or
accepted with its consequence stated.

- **G1 — the `xr:apihook:event` channel is unauthenticated.** Any script
  on Facebook, Instagram or YouTube can post a forged capture envelope
  that the content script will buffer. Impact is bounded (it corrupts a
  capture the operator is about to review, rather than reaching keys or
  storage directly), but the fix is cheap: a per-page token minted in
  the existing configure envelope. *Scheduled, T2.*
- **G2 — `xray:forward:*` is an untyped passthrough.** One wildcard
  branch in the service worker forwards any message type to the active
  tab, serving a surface removed in 2026-06. It is the single hole that
  makes "exactly one handler in exactly one context" unenforceable.
  *Scheduled for replacement with a typed message, T3 kill list.*
- **G3 — CSP is stripped globally.** `rules/csp-strip.json` rule 1
  removes `Content-Security-Policy` on **every page on every site**,
  while three documents describe it as YouTube-scoped. Whether it is
  still needed at all must be re-derived empirically before it is
  scoped or retired — not argued. *Scheduled, T2.*
- **G4 — full backups contain the operator's `nsec` in cleartext.** A
  recorded, deliberate decision (a recovery artifact that omits your
  identity is not a recovery artifact), but it means the routine
  "download a backup" step drops an unprotected key in Downloads. The
  mitigation is a **key-free share export** so the sharing path and the
  recovery path stop being the same file. *Scheduled, T1 follow-up.*
- **G5 — case bundles carry entity private keys by design.** Sharing
  one grants co-signing authority for those entities. Documented at the
  top of `case-bundle.js`; the confirm dialog must state the entity and
  key counts before export. *Scheduled, T6.*
- **G6 — no passphrase encryption** on bundles or backups. NIP-44 v2 is
  already in the tree if a later release wants it. *Accepted for 1.0;
  superseded in practice by G4's share export.*
- **G7 — prompt injection through captured content is possible by
  construction.** The reversed-table attack (Phase 18 C5) proved it.
  Countered by never auto-applying model output and by quote grounding,
  not by trying to sanitize adversarial prose.
- **G8 — the companion's URL admission is blind to DNS rebinding.**
  B10's address check (`transcriber/media_url.py`) resolves the
  hostname and denies non-global addresses **once, at admission**;
  yt-dlp then re-resolves DNS and follows redirects entirely on its
  own, so a host that answers global at admission and private at fetch
  time is not caught. Stated plainly: this is blind SSRF, and this
  wave does not close it. What bounds the residual risk: the service
  binds loopback only and is single-user, no response body ever
  reaches a third party (the job's output is transcript text, not the
  fetched bytes), and the URL is one the user chose to transcribe — **with the
  correction recorded 2026-08-15 below**: off the known platforms
  `transcribeSourceUrl` prefers a `mediaHints.fileUrl` discovered in
  the captured page's DOM, which the reader never displays, so on
  those captures the URL is chosen by the PAGE and merely approved
  by the user. On the direct path (B13) that approval is now
  explicit: a confirm dialog shows the exact URL and host whenever
  the submitted address differs from the page the user is looking
  at. The companion path still has no such prompt. A malicious captured **page** cannot reach the
  companion at all (CORS + optional token, B10) — but a user who
  pastes a hostile URL into the portal panel or the Media modal is
  trusting that URL exactly as they trust any URL they capture.
  *Accepted for Transcribe Anywhere; revisit if the companion ever
  serves more than one local, trusted user.*

---
- **G9 — on the direct cloud path, the captured PAGE influences which
  address is disclosed to a third party.** B13 sends AssemblyAI a media
  URL that, off the known platforms, comes from the page's own DOM
  (`mediaHints.fileUrl`). A hostile page can therefore choose what
  address is transcribed under the operator's paid API key: a billing
  cost, and a disclosure of that address to the provider. What bounds
  it: the flag is default-off; a run needs an explicit picker click
  (the direct engine is picker-only in DC.1, so the right-click
  auto-start path cannot reach it at all); the submitted URL is shown in
  a confirm dialog whenever it differs from the page URL; embedded
  credentials are refused before submission, so a private-feed token in
  a `user:pass@` URL is never disclosed. What remains: a token carried
  in a QUERY STRING is disclosed to the provider verbatim, and the
  provider learns the source address in a way the companion path — which
  uploads bytes — never revealed. Accepted, and stated in the picker's
  own sub-line rather than only here. *Smaller than G8: the fetch is the
  provider's, from the provider's network, so there is no path to the
  operator's LAN; a service worker cannot pin DNS in any case.*
- **G10 — NARROWED 2026-09-24: every tab's content script held the entity
  keystore.** `src/content/index.js` ran `LocalKeyManager.init()` on
  `<all_urls>`, loading every `local_keys` private key into the isolated
  world of each tab, although nothing in the content bundle read that
  Map (verified against the bundle's esbuild metafile) and the content
  script never wrote keys. Page script cannot reach an isolated world,
  so the exposure was a compromised renderer sharing the page's process.
  The module carried a second exposure there: a Web Lock is scoped to
  the requesting document's origin, which in a content script is the
  web page's, so a hostile page could hold `xray.local_keys`. Narrowed by
  dropping the init and its import — the content bundle no longer
  contains `local-key-manager.js` (a metafile guard in
  `tests/local-key-store.test.mjs`) — and every locked keystore path
  refuses outside an extension origin in any case. Outside this gap:
  the content script still reads `local_primary_identity` when signing
  is Local (its signing-state probe and `Signer`'s Local path); that is
  the primary identity, not the entity keystore. What remains open:
  this removed the keys from each tab's in-memory copy, not the
  content script's `chrome.storage.local` access, so a compromised
  renderer can still read `local_keys` through the storage API — and
  everything else in `chrome.storage.local`, including the LLM job
  records (raw results of casework passes; a Quick-audit record holds
  the article's text). The 2026-09-25 sender check closes the message
  path to those records, not the storage one.

- **G11 — in-page overlay marker presence is observable by host page scripts (B16).** When `inlineOverlay` is enabled and a visited page has matching local or Circle annotations, the host page's DOM can observe that X-Ray mounted its corner chip, gutter pips, or (on Firefox 128–139 fallback) `<mark>` wrappers, and can infer *which* passages or YouTube timestamps have annotations (though never the annotation text, verdicts, pubkeys, or author identities — those never cross to the content script). Primary highlighting uses the CSS Custom Highlight API (`CSS.highlights`), which mutates zero article DOM nodes on Chrome/Edge/Firefox 140+. Additionally, exposing `src/overlay/overlay-card.html` in `web_accessible_resources` allows a hostile site to probe for extension presence (an already-accepted property alongside existing static WAR entries when the user opts into the overlay). Mitigations: `inlineOverlay` is default-off; per-site hide (`overlay_site_off`) suppresses all in-page DOM injection while keeping the silent extension toolbar badge; users on hostile origins can suppress injection per host in one click. *Accepted with opt-in flag and per-site mute.*

## 6. Changes recorded here

| Date | Change |
|---|---|
| 2026-08-09 | Document created (T2). NIP-07 return path hardened: unguessable ids, request/response equality checks, BIP-340 verification (B2). `nip04Encrypt`/`nip04Decrypt` removed from the bridge — unreachable from the client, callable by any page. `web_accessible_resources` entry for `nip07-bridge.js` removed: no `getURL` call site, and it let any site fingerprint the extension by its stable ID. `__xrApiHookSetPatterns`/`__xrApiHookMatch` removed from the MAIN world. |
| 2026-08-09 | `local_keys` excluded from `mergeBackup` accrual (B6) — importing a colleague's file no longer installs their signing keys. Companion auth-token field made `type="password"` (B11). |
| 2026-08-12 | UA.1 (One Article Pass): B7 row extended — the cached corpus extract (prior model output, merge-importable via B6) now feeds the Suggest prompt as the SUPPLIED CLAIM INDEX, with the controls listed on the row. Map-pass spend gate relaxed `corpusGate`→`assistGate` (llmAssist + key, no `caseSynthesis`): exact parity with `xray:llm:suggest`'s existing consent level, same user-click trigger, not page-forgeable (no `externally_connectable`; web pages cannot send `chrome.runtime` messages). New model-output field `claim_refs` crosses B8 as entity→claim links; receiver inverts against the local ref set only and unknown refs are dropped. |
| 2026-08-12 | UA.2: the Phase-28 vocabulary injection REMOVED — the entity registry no longer rides the SUGGEST prompt (data minimization on B7's outbound side for the per-article pass; naming moved to the accept-time resolution ladder, which is local and score-free). The registry digest still legitimately rides the user-invoked E2 entity-audit prompt (`runEntityAuditPass`) — that pass's whole purpose is registry review, unchanged. The map extract additionally carries entities + about refs (same B7 posture: model output, human-accepted per item across B8; entity mentions are machine-grounded, `about` refs resolve only against the extract's own ref set). The reader's live Suggest no longer sends `xray:llm:suggest` (one fewer prompt surface per click; the message remains for the import-time batch until UA.3). |
| 2026-08-12 | UA.3: the `xray:llm:suggest` message type, `runSuggestionPass`, and the `propose_capture` tool schema REMOVED outright — one fewer B4 message type and one fewer B7 prompt surface; a stale sender gets unhandled-message behavior, never an LLM spend. The batch import's analyze-after-import now runs the same `xray:llm:corpus-map` pass every other surface uses (no new boundary; proposals are no longer parked — the pending-suggestions store stops accruing but existing records still render). `autoPreAnalyze` flag removed (the unknown-flag read fail-closes). |
| 2026-08-15 | Transcribe Anywhere: B10's admission gate widened from a YouTube host allowlist to any user-designated public https URL — https-only, embedded-credential refusal, non-global-address deny with NAT64/IPv4-mapped decoding (all synchronous, `media_url.validate_media_url`, 400 on failure). Live-stream refusal and the `TRANSCRIBER_MAX_DURATION_S` cap (unchanged, 4h default) are a SEPARATE, asynchronous check in the worker child (`download.download_audio`, after the `202`) — a too-long or live URL is admitted, then fails the job, never a 400. New B12: `TRANSCRIBER_COOKIES_FILE`, previously handed to yt-dlp unconditionally (safe only because B10 admitted YouTube alone), is now opt-in per host via `TRANSCRIBER_COOKIES_HOSTS` (default: the YouTube hosts, exact-match). New gap G8: DNS rebinding is not closed — yt-dlp re-resolves and redirects on its own after admission — bounded by loopback-only + single-user + no third-party response exposure + user-chosen URLs. No wire-format change (`docs/TRANSCRIBE_ANYWHERE_KICKOFF.md`). |
| 2026-08-15 | Direct cloud transcription (DC.1): new boundary **B13**, the extension itself sending a media URL and an API key to a third-party host with no companion in the loop — default-off `directCloudTranscription`, re-checked on the poll as well as the start; origin pinned to an `https://api.assemblyai.com` literal and guarded by `tests/provider-host-pin.test.mjs`; B10's admission gate ported extension-side (`blockedDirectMediaUrl`) since the direct path never reaches the companion's; key scrubbed from every error and never sent to a page. **B9 and B10 narrowed** to say explicitly that they cover the companion-mediated path only — B9's central control (keys held in the companion child process) does not exist without a companion. **G8's bounding claim corrected**: "the URL is always one the user personally chose" was already false for every non-known-platform capture, where `transcribeSourceUrl` prefers a `mediaHints.fileUrl` read from the page's DOM that the reader never displays. New gap **G9** for the residual on the direct path, mitigated by a confirm dialog showing the exact URL and host whenever it differs from the page URL. `host_permissions` gained `https://api.assemblyai.com/*`, which grants nothing (`<all_urls>` is already declared) and is documentary for the T5 narrowing sweep. No wire-format change (`docs/DIRECT_CLOUD_TRANSCRIBE_KICKOFF.md`). |
| 2026-08-15 | Two receiver-side hardening fixes surfaced by the DC.1 work, both outside it. `blockedImageUrl` (`shared/vision-image.js`, the vision fetch's address filter) now strips a fully-qualified trailing root label before its host comparisons — `https://localhost./x.png` and `https://box.local./x.png` were admitted because the WHATWG parser normalizes numeric host forms but not a trailing dot on a NAMED host. And the published `transcript_lang` tag, which joins three externally-sourced components with `:`, now clamps each to `[A-Za-z0-9._-]` at the emitter (`event-builder.js` `transcriptLangValue`) so a component can no longer forge tag structure for a consumer filtering on it; `extractionMethodFor`'s local branch clamps to match its cloud branch. Byte-identical for every genuine value, so no wire-format change. |
| 2026-08-16 | DC.2 + DC.3. **DC.2**: no boundary change — UI text, gating and one pure function's inputs; the companion-free configuration stops rendering as an error, and companion setup advice is now gated on the ROUTE rather than on an error substring (it was one careless string away from firing on the companion-free path). **DC.3**: B13 widened to a second provider, `api.deepgram.com`, in its own sibling module with its own pinned origin and credential key, behind the SAME flag — a second flag would let a user believe the capability was off while another vendor still had it. The shared piece is exactly one thing: the URL admission gate. New property worth recording rather than a new gap: Deepgram's pre-recorded call is SYNCHRONOUS and they do not store transcripts, so a service-worker teardown mid-request loses that request unrecoverably — bounded (measured 12.9s for a 48-minute episode) and mitigated by a pre-flight record that reports a possible charge and NEVER auto-retries. `host_permissions` gained `https://api.deepgram.com/*`, documentary as before (`<all_urls>` already grants it). No wire-format change. |
| 2026-09-07 | Browser smoke in CI (RESET_PLAN R0, PR #377): new development/CI surface recorded above §4 — no product boundary changes (the one `src/` change is a `data-xr` anchor from a shared table plus a ready stamp each extension page sets as the last act of its init; no `xray:*` message, no manifest change, no new fetch target). Attacker class **Shoulder / screenshot** widened to the job's public artifacts. Controls named: browser-level egress kill, relay pin verified by read-back, per-run identity in a deleted profile, fictional seeds, artifact key scan, read-only token, no secrets, never a `release.yml` dependency. Two adversarial review rounds on the slice found, in turn, that the egress claim was an argument from the empty profile rather than a control, that the throwaway profile was never deleted, and then that the deletion covered only the clean exit and the egress kill had no observer; all four fixed before merge. |
| 2026-09-05 | LLM jobs (JOURNAL 2026-09-05). **B4**: three message types REMOVED — `xray:llm:corpus-map`, `xray:llm:corpus-reduce`, `xray:llm:entity-page`, each a single held-open message that MV3 killed at ~5 minutes with the paid result — and four ADDED, `xray:llm:job:{start,status,find,ack}`, validated at `shared/llm-jobs.js` on receipt: `pass` against a frozen three-name allowlist (fail-closed; a pass present in the worker but not allowlisted is refused before lookup), `request` must be a plain object, `scopeKey` / `jobId` clamped to `[A-Za-z0-9:._-]` with length caps, `waitMs` clamped to 15s so no single request can approach the MV3 kill. Same senders as before (extension pages only; no `externally_connectable` — until 2026-09-25 a description of the callers, not a check: see that row), same gates inside the passes (flags + key), same page-side firewall. **B8** row extended: the raw result rests in `chrome.storage.local` under the job id until the page acks — no request, no key material, backup-excluded as a prefix class (`isExcludedStorageKey`), TTL-swept, and **workspace-scoped at the receiver** (`jobStorageKey(id, workspace)` — the workspace comes from the active-workspace pointer, never from the message; a result started in one workspace is never found, reused, or served in another, even for a case bundle imported into both with identical ids — the review's one finding, closed in the same PR). New worker property, not a gap: while a job runs the worker heartbeats its own record (an extension API call resets the idle timer), bounded by the pass's own AbortController timeout — a job can never keep the worker alive past the model call it was started for. No new network destination; no wire-format change. Guards: `tests/llm-jobs.test.mjs` (validation, restart pickup, never-reuse of lost/failed, the held-open-shape source pin) and `tests/backup-hygiene.test.mjs` (records never export/restore/merge). |
| 2026-09-24 | Keystore write path (JOURNAL 2026-09-24). No new boundary, message or destination; asset 1's handling changed. Every `local_keys` write is now a read-modify-write of fresh storage under the Web Lock `xray.local_keys`, re-checking the workspace pointer before it writes and aborting when its read fails; the whole-Map `save()` is removed, because it let one page erase another page's keys and copy one workspace's keys into another. The replace-all backup restore, the workspace reset and the workspace removal take the same lock (`withKeyStoreLock`), and every locked path refuses to run outside an extension origin. The entity-sync pull (B6) installs keys through `upsertKeys` BEFORE it writes entity rows, only under `entity:<its own id>`, and counts a key secp256k1 rejects as malformed; `upsertKeys` replaces its own names only and derives pubkey/npub/nsec from the private key instead of trusting the payload. Every extension page that runs `init()` re-reads `local_keys` on each storage change. The content script's unused `init()` is removed, so no web page's tab loads the keystore: gap **G10**, recorded and narrowed the same day (the content script's storage-API access to `local_keys` remains). New standing invariant: no keystore write erases what it did not touch. `local_keys` shape unchanged; no wire-format change. Guard: `tests/local-key-store.test.mjs`. |
| 2026-09-25 | LLM jobs, the remaining single-call passes (JOURNAL 2026-09-05 and its 2026-09-25 addendum). **B4**: five message types REMOVED — `xray:llm:hypothesis-edges`, `xray:llm:corpus-links`, `xray:llm:forensic-corpus`, `xray:llm:entity-audit`, `xray:audit:run` — each a held-open message MV3 could kill with its paid result. Nothing ADDED: the five passes ride the existing `xray:llm:job:{start,status,find,ack}`, validated at `shared/llm-jobs.js` on receipt exactly as the 2026-09-05 row records; the frozen pass allowlist grows from three names to eight (still fail-closed; a guard now pins the worker's pass table set-equal to it, so a pass cannot be reachable without being allowlisted or allowlisted without a function). Senders are now CHECKED, for all eight passes: `respondLlmJob` (`background/llm-jobs.js`) answers only a sender whose URL is on the extension's own origin (the portal, side panel, and reader) and refuses anything else synchronously, before the runner. A content script runs in every web page's isolated world and could otherwise start paid calls, read a kept result by job id, or release a paid record; until this row, "extension pages only" described the callers and was not checked. Same gates inside each pass (flags + key), same page-side firewalls (`validateHypothesisEdges` → grounding → filter; `prepareLinkProposals`; `validateForensicProposals`; `validateEntityOps`; `importAuditJson`'s re-hash + schema validation). Every proposal is still a human Accept; the Quick audit, as before, enters the local audit ledger on import through `importAuditJson` (local; publishing stays its own flagged flow). **B8** row extended to the five. The scope key is the reuse criterion, so for these five (`LLM_JOB_REQUEST_SCOPED`) the receiver VERIFIES it rather than trusting it: the key must end in the SHA-256 of the request the start carries, or the start is refused — a kept result is only ever served for the request it answered. The key also carries each prompt version (none for the Quick audit, whose result records its per-module versions for the panel's staleness check), and `llmJobScopeKey` shortens the leading parts past its 200-character cap, never the hash (a case id that arrived by backup merge is not shape-checked). The 2026-09-05 row's three passes keep page-derived keys: fingerprints the worker cannot rebuild, a dedupe key within one workspace. A kept result is served without re-running the pass, so without re-running its gates: no call is made, and the page-side firewall runs on it exactly as on a fresh one. New worker property closed in the same PR: `runEntityAuditPass` and `runForensicCorpusPass` had no abort (the 5-minute kill was their bound); a job heartbeats its worker alive, so both now abort at `timeoutForBudget` of their caps — no job holds the worker past its call. Still held-open, named in a guard: `xray:audit:module`, `xray:lens:read`, `xray:vision:describe`, `xray:llm:extract` (one unit each). No new network destination; no wire-format change. Guards: `tests/llm-jobs.test.mjs` (pass table = allowlist; every client pass a job or a named held-open exception; no retired type sent or handled; every consumer registered, scoping by prompt version + request hash, and flagging dropped channels; the receiver-verified key; the hash-preserving key cap; every dispatch line passing its sender), `tests/llm-job-consumers.test.mjs` (each consumer through the real runner; the worker's door refusing a web page, a look-alike origin, and a missing sender), `tests/structure-guards.test.mjs` rule 4 (the closed registry). |
| 2026-09-25 | Entity-registry write path (JOURNAL 2026-09-25). No new boundary, message or destination. **B6**'s control is tightened: every `entities` write — bundle import, sync pull, backup restore / merge, and every local edit — is a read-modify-write of a fresh STRICT read under the Web Lock `xray.entities`, with the keystore's extension-origin refusal. A failed registry or storage-area read now writes nothing; it used to be read as an empty registry, erasing every other record and letting a staler pulled key replace a local one. The workspace pointer: ONE per page. Every read and write — the keystore Map and `signEvent`, the entity list, the IndexedDB names and the LLM-job scope included — resolves the workspace through `storage.js`'s cached pointer, which reads a failed pointer read as the default workspace (origin/main's rule) and caches it until the pointer next changes; callers that find the cache empty share one read, and a read that started before a switch never fills the cache after it. Under that fault a page's writes are misrouted consistently into the default workspace, as before (an open follow-up). The keystore Map serves a key only while the pointer names the workspace the Map was loaded under, so a Map kept across a switch (a failed refresh, or one still in flight) serves none, and records are read through the same pointer: WITHIN ONE `get`/`getAll` call — a display, the entity-sync push — a record is paired only with its own workspace's key (this relies on storage answering reads in the order they were made). A record held ACROSS a switch gets a refused signature, not a wrong one: `signEvent` refuses a key that does not hold the event's pubkey, so a kind-0 or mention note opened before another page's switch fails instead of being signed with the new workspace's key. The case bundle (which ships private keys) joins from one `getAll` snapshot and produces no file if the pointer moved at any point while it was collected. A step of an operation planned in one workspace — entity create and delete, `importRecord` and `importForeign`, the case-bundle import, the sync pull, key restore — is refused, never redone in another, so a switch from another page mid-operation no longer replaces or deletes that workspace's key or files a bundle's record beside another workspace's key; the two imports judge "is a key installed?" from a strict `local_keys` read, never the Map (with the Map guard alone, a Map that had not caught up made a keyed entity import as foreign); that read goes through the page's pointer, and the write is refused unless the pointer held still from before it (`Storage.workspaceEpoch`), so a switch there and back between the read and the write writes nothing instead of judging from the other workspace's keys. The destructive wholesale operations (reset, workspace removal, backup restore / merge / export, the reset's safety backup) first re-read the pointer strictly and refuse, nothing written or downloaded, when it is unreadable or differs from the page's cache; then each later step that resolves the workspace through the cache re-verifies first — each database a restore, merge or export fills or dumps, each key the safety backup reads or the reset clears, the restore's and merge's storage phase under the locks — stopping when it moved (a merge reports each database it did not merge); a failed raw storage remove or write now fails the restore or merge (a restore had reported success over a workspace it emptied). Before this, a page whose cache had fallen back reset (cleared) the DEFAULT workspace, a restore or merge whose own uncached pointer read failed wrote the file into the DEFAULT workspace, and a switch mid-restore cleared the OTHER workspace's databases. A reset handed its safety file's workspace (Options passes it) refuses any other. Backup restore, reset and removal nest the registry lock inside the keystore lock; the merge takes only the registry lock; nothing takes them in the other order. Residuals, named follow-ups (JOURNAL 2026-09-25): a record held across a switch is refused at signing rather than refreshed (the user reopens the entity); the removal does not re-check the pointer between its deletes; the version pre-checks (`collectDbVersions` in the export, `assertBackupNotNewer` in the restore and merge) open each database through the cache unverified, so a switch landing there can open (creating it empty) the other workspace's database; the other registries (claims, assessments, platform accounts, `workspaces`, …) still read-modify-write through the fail-open `Storage.get`; a failed pointer read still misroutes the page's ordinary reads and writes into the default workspace until the pointer changes or the page reloads. Trade, stated: the IndexedDB-only paths and the service worker's LLM-job scope now follow the page's cached pointer too, so after one failed pointer read they stay on the default workspace until the pointer changes (on main only that one call was misrouted); this narrows the 2026-09-05 row's B8 claim — after such a fault in the worker, a job started from another workspace's page is scoped to the default workspace and a default-workspace page could find it. `entities` shape unchanged; the reset's safety file gains a `workspace` field (nothing reads that file back); no wire-format change. Guard: `tests/entity-registry-store.test.mjs`. |
| 2026-09-29 | Tool choice per model (JOURNAL 2026-09-29, PR #407). No new boundary, message or destination. **B7**: on Claude Fable 5.1, Opus 5.5 and Sonnet 5.5, and on any model id the roster does not list, each pass adds one fixed system line naming its tool (code text, no captured content). A reply that ends without the tool gets ONE follow-up turn: the model's own reply goes back as the assistant turn, followed by a fixed request for the tool. The follow-up carries no captured content beyond what the pass already sent, and an injection in the article gains nothing by it, since the article was already in the prompt. **B8** unchanged: every result still passes its page-side validators and a human Accept, and nothing auto-applies. Failure results never carry the request messages, which hold the article, so no article text reaches a persisted job record through them. Guards: `tests/llm-tool-choice.test.mjs` (every pass's wire shape on both kinds of model; the follow-up bounded to one; no request text in a failure result), `tests/corpus-map-retry.test.mjs`. |
| 2026-09-29 | Newer models from the user's Anthropic account (JOURNAL 2026-09-29, the second entry). **B4**: one message ADDED, `xray:llm:models`, which carries no request fields. It is validated at `background/llm-models.js` (`respondLlmModels`), using the LLM-job door's own `fromExtensionPage` check: the sender's URL must be on the extension's own origin, and anything else is refused synchronously before any call. **Destination**: the host B7 already uses, `api.anthropic.com`, at a new endpoint, `GET /v1/models?limit=1000`. Data sent: the API key, in a header, and nothing else (no article, no casework). Anthropic learns only that the key listed its models at that moment. Trigger: the Options page opening with a key saved, or a new key being saved; never in the background, never from a content script. Disclosure: `docs/USER_GUIDE.md` §2.4 and the picker's "Newer — not yet verified with X-Ray" group. **Inbound** (cloud output into the worker and the Options page): `newerThanRoster` (`shared/llm-prompts.js`) re-validates each entry in the worker on receipt and again on every read, in both Options and the worker. An id must match `^claude-[a-z0-9]+(-[a-z0-9]+)*$` before it can go back to Anthropic as `model`. Labels are capped at 80 characters and rendered with `textContent`. At most ten entries are kept, only those created after `ROSTER_AS_OF`. A listed model is only offered, never chosen for the user, and it runs on `auto` tool choice. Stored under `xray:llm:discovered_models` (raw storage): excluded from backup export, restore and merge (`EXCLUDED_STORAGE_KEYS`), cleared by "erase all". Guards: `tests/llm-model-discovery.test.mjs`, `tests/backup-hygiene.test.mjs`, `tests/structure-guards.test.mjs` rule 4. |
| 2026-12-17 | In-page & YouTube NOSTR context overlay (JOURNAL 2026-12-17). New boundaries **B16** (cross-origin overlay iframe `src/overlay/overlay-card.html` ↔ SW via 9 `xray:overlay:*` messages with strict extension-origin + canonical tab-URL binding, `LOOKUP_FORBIDDEN_KEYS` privacy boundary, nested-iframe inertness, and pre-capture overlay teardown) and **B17** (three-tier context discovery: Tier 0 zero-URL-leak author-axis Circle Sync into derived IndexedDB `xray-context-index`, Tier 1 explicit user-clicked two-hop URL/graph relay pull, Tier 2 default-off opt-in `liveUrlDiscovery` gated by `isSafeForLiveDiscovery` public-HTTPS + sensitive-host/user blocklist). New gap **G11** recorded for host-observable marker presence (mitigated by CSS Custom Highlight API zero-body-mutation primary path, default-off `inlineOverlay` flag, and per-site mute `overlay_site_off` with silent toolbar badge). `page_notes` added to `WORKSPACE_CONTENT_KEYS` (included in backups/resets); `xray-context-index` added to `DERIVED_CACHE_DATABASES` (excluded from backups, deleted on reset/erase). No wire-format change (`Wire format: none`). |
| 2026-12-28 | B16 and B17 now cover related editions. A top-frame metadata hint is untrusted. The page receives only DOI availability and a count, and the extension drawer holds the related records. The worker rechecks the displayed DOI against current metadata and the capture, applies site policy, and sends one kind 30023 filter only on an explicit DOI action. This reveals the DOI and optionally followed authors to the selected relays. Automatic discovery never adds this identifier filter. Circle v3 indexes signed article metadata locally. Other editions cannot supply anchors, archive restoration or graph expansion through this lookup. |
| 2026-12-28 | B16 and B17 extend the same boundary to arXiv and podcast episodes. Circle v4 indexes the three identifiers offline. The page summary exposes availability and match booleans alongside aggregate counts. Only a saved capture supplies an episode GUID. Each explicit search discloses one visible key, including the full case-sensitive GUID even if it is a URL. A paper search sends the base arXiv ID without the revision. Stale tabs and conflicting declarations cannot authorize that search. |
| 2026-12-28 | B18 covers optional Wikidata search. Publishing a linked subject discloses its QID. A separate manual lookup sends that ID to enabled read relays. Under B5 a signed match is still an untrusted assertion. The panel checks the ID, type and subject key and shows who signed the record. Including a key discloses its association with the local set in the feed query. The choice stays in the view and creates no alias or adoption. |
| 2026-12-28 | B19 covers the standalone Web Lens and extension share actions. A signature authenticates the record's signer. External source and media destinations are untrusted. Following a link can disclose the reader's interest. The viewer never signs or sends publication events. Browser checks use synthetic relay traffic. |
