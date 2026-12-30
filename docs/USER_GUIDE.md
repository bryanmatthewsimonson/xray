# X-Ray — User Guide

A complete, feature-by-feature guide to X-Ray for people who **use** it —
not who build it. It is written for an investigator building a corpus
(the running examples come from a COVID-origins corpus), but nothing
here is COVID-specific. Where X-Ray uses a word in a precise way —
"state fact" versus "event fact", "contested" versus "insufficient
evidence" — this guide gives the exact meaning the code enforces and a
concrete example.

> **Scope.** This guide documents what the tool *does*. Where a feature
> is gated off by default, or is authored from the browser console
> rather than a polished UI, it says so plainly. For the wire format,
> see [`NIP_DRAFT.md`](NIP_DRAFT.md); for the audit philosophy, see
> [`PHILOSOPHY.md`](PHILOSOPHY.md); for per-platform capture quirks, see
> [`CAPTURE_GUIDE.md`](CAPTURE_GUIDE.md).

Screenshots are referenced inline as `[SCREENSHOT-nn]` and listed with
capture instructions in [the appendix](#appendix-screenshot-shot-list).
They are placeholders — a human with a browser fills them in.

---

## Table of contents

1. [What X-Ray is](#1-what-x-ray-is)
2. [Setup](#2-setup)
3. [Capturing a page](#3-capturing-a-page)
4. [The reader](#4-the-reader)
5. [The judgment vocabulary](#5-the-judgment-vocabulary) — the heart of the guide
6. [Publishing](#6-publishing)
   - [Research Library](#research-library)
7. [The portal ("My Archive")](#7-the-portal-my-archive)
8. [The side panel](#8-the-side-panel)
9. [Cases (the investigation workspace)](#9-cases-the-investigation-workspace)
10. [The Network (following other researchers)](#10-the-network-following-other-researchers)
11. [Glossary](#11-glossary)
12. [Troubleshooting](#12-troubleshooting)
13. [Appendix: screenshot shot list](#appendix-screenshot-shot-list)

---

## 1. What X-Ray is

X-Ray is a browser extension that turns any web page — a news article, a
Substack post, a YouTube video with its transcript, a tweet, a
Facebook/Instagram/TikTok post, a PDF — into clean Markdown, lets you
**annotate what you're reading with structured judgments** (who it's
about, what it claims, whether those claims hold up), and **publishes**
the result to [NOSTR](https://nostr.com), a decentralized network of
relays.

The four verbs, in order: **capture → structure → judge → publish.** You
capture a page, structure it (entities, claims), judge it (assessments,
verdicts, audits), and publish the artifacts as signed events anyone can
fetch and verify. Because everything is signed and content-addressed,
your corpus is portable, independently checkable, and not locked inside
any one app.

Two more verbs sit on top: **organize** and **share.** Group related
captures into a **case** — an investigation workspace that shows your
corpus as a dossier, a graph, competing hypotheses, and (optionally) an
LLM-written brief ([§9](#9-cases-the-investigation-workspace)) — and
**follow** other researchers on the **Network** to pull their claims in
and weigh them against your own
([§10](#10-the-network-following-other-researchers)).

Nothing is published until you say so, and the analytical work (tagging,
claims, verdicts, audits, dossiers, cases) is fully usable **without ever
publishing** — publishing is opt-in per feature.

---

## 2. Setup

### 2.1 Install and load

X-Ray is loaded as an unpacked extension. **A fresh `git clone` will not
load on its own** — the manifest points at `dist/*.bundle.js`, which is
a build output and is not committed. Two ways to get a loadable folder:

- **Easiest — the packaged `.zip`.** Download `xray-<version>.zip` from
  the [releases page](https://github.com/bryanmatthewsimonson/xray/releases)
  and unzip it. CI builds it, so `dist/` is already inside. No Node
  required.
- **From source.** Needs Node.js 20+. `git clone` the repo, then
  `npm install && npm run build`.

Then load the folder that contains `manifest.json`:

- **Chrome / Chromium / Brave / Edge:** `chrome://extensions` → enable
  **Developer mode** → **Load unpacked** → select that folder.
- **Firefox:** `about:debugging` → **This Firefox** → **Load Temporary
  Add-on** → pick `manifest.json`. (Firefox needs version 128 or newer,
  and unloads temporary add-ons when it restarts.)

After any rebuild, click **reload** on the extension card **and** reload
the tab you're testing — content scripts don't re-inject on their own.
`[SCREENSHOT-01]`

Everything in this guide works with the extension alone, with one
exception: transcribing audio needs a companion service you run
yourself — see [2.7](#27-the-transcription-companion-optional).

#### Choose a mode

On a fresh install, **Settings → Setup** opens with **Read & Verify**
selected. Nothing changes until you save. Existing installs can open
Setup at any time. The **User guide** button in Settings opens this guide.

Choose **Use Reader mode** to turn on highlights and Circle Sync without
a signing key. Reload any articles already open. Paste a Follow Pack
from a source you trust and choose **Follow & sync**. You can paste the
keys from Web Lens, one researcher per line, or a NIP-51 follow set
(kind 30000 JSON). The pack adds to existing follows. Relays see which
authors you request. Page matching runs locally. Automatic page lookup
is off. **Check network** sends the current page address to relays.

For casework, select **Research & Publish**, choose a profile and click
**Save sharing profile**. The toolbar captures an article without signing.
Use Research Library to organize it. The Signing, Relays and Advanced tabs
cover identity, Vault and optional tools such as AI, Jev and the companion.

| Profile | What changes |
|---|---|
| **Private Local / Cloud Vault Only** | Blocks public releases and rebroadcasts, as does Reader mode. Encrypted Cloud Vault sync remains a separate choice. |
| **Share Research Publicly** | Allows core releases and enables assessments, claim links, forensic findings, verdicts, integrity findings, labels, enriched entity descriptions, mentions and account links. Disables public audit, extraction and follow-list switches. |
| **Custom (Advanced)** | Allows core releases and keeps current switches. Adjust the optional families in Advanced and save there. Follow-list publication has a separate consent prompt. |

Saving a profile publishes nothing. Core releases include full articles,
claims, entity records and case briefs. Check the Reader or case brief
release sheet for the scope, signing key and destinations. Some later
batches depend on earlier results. Anyone with relay access can retain
copies. Changing profiles cannot retract them. Private sharing does not
disable separate AI, media, lookup or encrypted sync services. Reload
open X-Ray tabs after changing modes.

### 2.2 Signing identity

X-Ray signs your published events. It defaults to **local signing** but
never generates a key behind your back — the first time you open
**Settings → Signing** you pick a method. `[SCREENSHOT-02]`

- **Local (recommended).** X-Ray holds a NOSTR private key (`nsec`) in
  the browser and signs on-device. Choose **New identity…**, enter a label,
  then **Generate & switch**, or
  **Import nsec…** to bring an existing identity. **Show nsec** reveals
  it for backup. **Reset** discards it. X-Ray keeps your primary signing
  identity separate from public subject references.
- **NIP-07.** Signing is delegated to a separate signer extension
  (nos2x, Alby). Install it first, then pick this option; each publish
  prompts the signer in-context. When NIP-07 is active, X-Ray routes
  the signing request back through the *source tab* so your signer sees
  the right origin. Keep the source page open. For tabless captures
  and publishing directly from the Portal, use Local or NSecBunker.
  Drafting and tagging work without a signing key.
- **NSecBunker.** Remote signing over a bunker URL. Enter the URL and
  click **Test connection**.

An always-visible **Active method** line shows the current method and
`npub` (your public identifier). You can keep multiple identity
profiles and switch between them.

Your selected identity signs all new events. Each event still has its own
signature. Older signatures, keys, aliases and relationships stay in place.
Selecting another identity can publicly connect the two accounts through
shared subject references. Review the subject list before publishing.

With **Local** selected, use **Review public references** to check for
missing links in the current archive. X-Ray verifies the signed history on
this device and previews the number of repairs. Confirming updates only
the entity registry. It preserves keys, signed events and existing aliases.
Foreign subjects remain read-only. Conflicting references and IDs without
enough evidence stay unresolved. This action does not publish anything.

If you have a public reference plan from an earlier backup review, choose
**Review saved matches** in the same panel. Select the small JSON plan.
X-Ray checks it against local signed history and shows the proposed count
before changing the registry. A different signer or a conflicting match
stops the repair. Other potential matches stay outside this operation.
After confirmation, the local dry run reports the remaining gaps.

An alias review file uses the same button. X-Ray checks the identity,
names, types, public references and current links, then previews the
changes together. Reversing an alias takes one registry write. Existing
claims and signed relationships retain their original references. Future
claim descriptions follow the corrected names. Applying a completed
review again leaves the archive unchanged.

A saved claim review file selects only the listed repairs. X-Ray
rechecks the evidence locally and refuses a new repair if the profile,
claim, relationship or alternative claim evidence has changed. The
preview lists how many other matches are outside the file.

**Reprocess archive** includes public reference review, so you can skip
the JSON import. If you already applied it, only additional recoveries
appear. This operation reads saved captures, older versions, and signed
article imports on this device. It checks sources with missing claim
subjects or speakers first. It never opens the original sites or sends
content to a model.

For a missing local reference X-Ray requires a matching recorded root,
an existing tag, and supporting archived text. It calculates the original
public reference in memory without installing a signing key. For an
import, it checks the signed article, source URL, typed tag and context
against a unique read-only subject already in the registry.

Sometimes two archives used the same entity ID with different public
references. X-Ray can restore the original profile when the selected
identity signed a matching claim and relationship for that URL and
role, and signed claims account for each competing reference through a
separate existing read-only subject. Conflicting article tags or claims
on the same ID stop the repair. Original identities stay separate.
Confirming saves only the registry and runs
the local publication preview. No articles, aliases, claims, keys or
signed events are replaced. Repeating the review skips completed repairs.

A fresh capture is useful if the saved copies lack the passage or media
you need. When two historical public references disagree, review the
original identity evidence. A fresh transcript cannot resolve that choice.

**Keep recovery files private.** Full backups preserve your historical
keys, signed events and local corrections. The entity list shows only
public references. X-Ray can verify older records to recover a reference
without installing a signing key. Keep any older case bundles private
because they may contain secret keys.

### 2.3 Relays

**Settings → Relays** lists the relays you publish to and read from,
each a row with URL, **read**, **write**, and **enabled** toggles.
Disabled relays are skipped entirely; the publish picker offers only
enabled + writable relays. Start with 3–4 independently operated relays
so no single operator can drop your corpus. `[SCREENSHOT-03]`

### 2.4 LLM assist and the API key

Several X-Ray features can call a large language model on your behalf —
the **Suggest** pass (ONE reading per article: claim and entity
proposals for review, cached so a case Analyze or entity page never
re-pays for it), the **epistemic audit**, the **moral lens**, and the
corpus-level passes on the case dashboard and dossiers: the **corpus
synthesis** brief, the **cross-article link** suggester, the batch
**analyze-after-import** pass, the **corpus audit** and **forensic**
sweeps, the **entity audit**, and the **entity page**. Every one needs an **Anthropic API key**,
set in **Settings → Advanced → LLM assist**, *and* its own feature flag
(§2.5): the flag reveals the control, the key lets it run. You can also
pick the model (Claude Fable, Opus, Sonnet or Haiku); with a key saved, the list
also shows newer Claude models your Anthropic account offers, under
**Newer — not yet verified with X-Ray**. The key is stored in its own
secret slot, is never logged or exported, and no article text leaves the
device until **both** gates are satisfied. Every result is a draft you
review — nothing auto-saves or auto-publishes. `[SCREENSHOT-04]`

Cost note: a **quick** audit is **one** API call; a **thorough** audit is
**eight** (one per dimension). A lens reading is one call per
jurisdiction. A corpus synthesis is roughly one call per member article
plus a reduce — and the per-article analyses are **cached** under a
content-only key, so every surface shares one reading: a Suggest click,
a Pre-analyze, an analyze-after-import, a case Analyze, and an entity
page all reuse the same cached extract, and an article is paid for
once, ever. On Claude Fable 5.1, Opus 5.5 and Sonnet 5.5, a reply that skips
X-Ray's answer format costs one more call asking for it. You pay your
own Anthropic bill; X-Ray never proxies.

### 2.5 Feature flags

The table shows the base defaults before Setup applies a profile.
Most advanced features are **off by default**. To edit individual
publishing switches, choose **Custom (Advanced)** in Setup. Controls
for other features live under **Settings → Advanced** and
the rest are flipped in DevTools via the `chrome.storage.local` key
`xray:flags` (a plain object of `{ flagName: true }`). Importantly, the
service worker always **accepts incoming** events of every kind — flags
gate your **publish** paths and some panel tabs, not what you can read.

| Flag | Default | What it gates |
|---|---|---|
| `trustGraphFilter` | on | The Network feed's "trusted provenance only" narrow toggle (the "followed by N of your follows" chips always show) |
| `assessmentPublishing` | off | Publishing assessments (30054), claim relationships (30055), and the 1985 label mirror |
| `epistemicAuditing` | off | Publishing the audit family (30056–30061). *Running* an audit needs the API key too |
| `forensicPublishing` | off | Publishing behavioral findings (30062) + their `revision/*` story-change edges |
| `truthAdjudicationPublishing` | off | Publishing verdicts (30063) + integrity findings (30064) |
| `platformAccountPublishing` | off | Publishing platform-account identity links (32126) — discloses your account↔entity graph |
| `entityCorpusPublishing` | off | Richer subject descriptions, public entity pages and the option to approve one feed note per article edition |
| `llmAssist` | off | The reader "Suggest…" pass (the one article reading) + audit / synthesis / hypothesis / cross-article-link LLM *execution* (needs the API key) |
| `moralLens` | off | The reader's lens-reading surface (needs the API key; independent of `llmAssist`) |
| `caseSynthesis` | off | The corpus-level LLM passes: "Analyze corpus…", "Pre-analyze", "Suggest links", hypothesis-edge suggestions, and entity-page generation (needs `llmAssist` + the API key) |
| `networkPage` | off | The whole Network client surface (Feed / Queue / Follows page + its menu item and links) |
| `reviewCoordination` | off | The portal "Request review" label + the Network "re-broadcast follows" button |
| `followListPublishing` | off | Publishing a NIP-02 kind-3 mirror of who you follow (global scope only; consent dialog on first enable) |
| `inlineOverlay` | off | Highlights on pages and videos. Reader mode enables this. |
| `networkOverlay` | off | Author sync and on-demand lookups. Reader mode enables this. |
| `liveUrlDiscovery` | off | Automatic relay lookups of visited page addresses. Reader mode switches this off. |
| `extractionAnalysisPublishing` | off | Complete extraction units, including rejected or unreviewed passages and model prose. |
| `captureAutomation` | off | The `#xray:capture` URL marker a driving agent can navigate to (capture only) |
| `localTranscription` | off | The "Transcribe" surfaces: a "Capture & transcribe" right-click item on https pages, the reader's 🎙 button on captures with media, and the portal's "Transcribe a URL" panel. All of them talk to the loopback companion service (`companion/transcriber/`), which downloads audio with yt-dlp and transcribes it locally (WhisperX) or — only if you pick a cloud engine and save its key — by uploading the audio to AssemblyAI or Deepgram. |
| `transcriptClaimDrafts` | off | The optional LM Studio pass over a finished transcript: drafts claim candidates through a loopback endpoint (localhost:1234). Local-only and free; every suggestion still needs your Accept. |

The rule of thumb: **local analysis is never gated** (capturing,
tagging, claims, verdicts, audits you import, the dossier) — flags gate
what leaves your machine.

### 2.6 Backups

Everything X-Ray holds lives in your browser profile — a profile wipe,
a reinstall, or a machine change loses it unless you export. Three
tools, all under **Settings → Advanced**:

- **Full backup** ("Backups & sharing" block → **Download full backup
  (recovery)**) is the complete copy: settings, relays, feature flags,
  saved identities **including private keys**, entities, claims,
  judgments, the captured article archive, original source documents
  (PDFs — a checkbox, on by default, with a size estimate), audit
  records, and the signed-event journal. One JSON file that brings a
  fresh install back to exactly this state via **Restore from
  backup…** (restore *replaces* everything after a typed confirmation,
  and downloads a safety backup of the current state first). Treat the
  file like an `nsec`, because it contains yours — it is for
  **recovery on your own machines**, never for sending to anyone.
  API credentials (the LLM key, cloud transcription keys, the
  companion token) are never included in any export — set those again
  by hand on a new machine.
- **Shareable copy** (**Download shareable copy (no keys)**) is the
  file to give a colleague. It omits private keys, Library bookmarks,
  private project notes, questions, pins and comparison drafts. It still includes captures
  and page notes. They bring it in with **Import & merge…** — current X-Ray
  *refuses* to Restore a shareable copy, because a replace-all from a
  key-free file would erase the recipient's own identities. That
  refusal only exists in X-Ray from 2026-08-10 onward, so make sure
  the recipient is up to date before sending one (on an older version
  the file looks like a normal backup, and restoring it would wipe
  their identity keys — recoverable only from the safety backup the
  restore downloads first). This is the export to use whenever a file
  leaves your machine.
- **Workspace backup** ("Workspace" block) is the smaller,
  content-only snapshot the fresh-workspace flow offers — it does not
  cover the article archive or audit records.
- **Signed-events bundle** (**Export signed-events bundle**) is not a
  backup of your machine but of your *published corpus*: the raw
  signed JSON of every event you've published. Anyone can rebroadcast
  it to any relay — publish it alongside your work and your corpus
  survives a relay shutting down.

Make a full backup before anything risky (reset, browser profile
changes) and after any big capture or publish session.

### 2.7 The transcription companion (optional)

Transcribing audio — the **Transcribe** button on a YouTube capture, and
podcast audio — is the one X-Ray feature the extension cannot do alone.
It needs a small Python service that you run on your own machine, from
[`companion/transcriber/`](../companion/transcriber/README.md) in this
repo. Skip this whole section if you don't need transcripts.

**The thing people get wrong:** choosing a cloud engine does *not* let
you skip the companion. The audio download (yt-dlp) always runs locally,
and the companion is what uploads to AssemblyAI or Deepgram. Cloud
engines let you skip the *GPU*, not the service.

| What you want | Companion | GPU + driver | Hugging Face token | Cloud API key |
|---|---|---|---|---|
| No transcription | not needed | — | — | — |
| Local transcription | **required** | **required** (NVIDIA, R580+ / CUDA 13) | **required** | — |
| AssemblyAI / Deepgram | **required** | not needed | not needed | **required** |

Everything below runs from `companion/transcriber/` inside the repo, on
Windows. Linux x86-64 is supported by the lockfile but has no documented
command set; macOS gets CPU-only PyTorch and no NVIDIA wheels.

1. **Install [uv](https://docs.astral.sh/uv/)** — the Python manager the
   service uses. It provisions its own Python, so you don't need one.
   `winget install --id astral-sh.uv -e`
2. **Install ffmpeg** — `winget install Gyan.FFmpeg`. **Required for
   every engine, cloud included:** the service refuses to start without
   it.
3. *(Local engine only)* **Get a Hugging Face read token**, accept the
   terms for
   [`pyannote/speaker-diarization-community-1`](https://huggingface.co/pyannote/speaker-diarization-community-1),
   then `setx HF_TOKEN hf_your_token_here`. Without it a local job
   **fails outright** — you don't get a transcript missing its speaker
   labels, you get no transcript.
4. **Install dependencies** — `uv sync`. This pulls the CUDA wheel set
   (several GB), and does so even if you only ever use cloud engines.
5. **Start it** — `uv run xray-transcriber`, or double-click
   `start-transcriber.bat`. Leave the window open; it runs in the
   foreground. The extension **cannot start it for you** — browser
   extensions can't launch programs. **To stop it, press `Ctrl+C` in
   that window** (or close the window); there is no stop button in the
   extension, for the same reason.
6. **Turn the feature on** — Settings → Advanced → Transcription, check
   *Enable "Transcribe" for YouTube captures*. It's off by default, so
   nothing appears in the reader until you do.

After any `setx`, open a **new** terminal before starting the service —
`setx` never updates shells that are already open, which is the usual
reason a token "isn't picked up".

Settings → Advanced → Transcription shows a live indicator for all of
this: whether the service is reachable, which engine will actually run,
and what to do when it isn't running.

**What leaves your machine.** On the local engine, nothing — audio and
transcript stay on your computer. On AssemblyAI or Deepgram, **the audio
is uploaded to that provider**. Your API key is stored in the extension,
sent with each job, held in memory by the companion, and never written
to its disk or logs.

---

## 3. Capturing a page

### 3.1 Triggers

- **Click the toolbar icon** — captures the active tab and opens it in
  the reader.
- **`Cmd/Ctrl + Shift + X`** — the keyboard shortcut, same effect.
- **Right-click → "Capture this page with X-Ray"** — from the page or
  the toolbar icon. The toolbar icon's right-click menu also has Entity
  Browser, Settings, and Capture tips.

On `chrome://`, `file://`, or extension pages the content script can't
run, so the click opens **Settings** instead. `[SCREENSHOT-05]`

### 3.2 Per-platform notes

Plain articles, Substack, and most blogs capture cleanly with no setup.
The social platforms are finicky about URL shape and timing — a
Facebook post needs the permalink, an Instagram capture may need the
post open, TikTok wants the video page. The details live in the
[capture guide](CAPTURE_GUIDE.md); the reader will tell you when a
capture looks thin and how to improve it.

### 3.3 PDFs, books, transcripts, and batch import

X-Ray reconstructs PDF text (and tables, row-by-row) into Markdown, and
archives the original bytes so figures resolve later. A Google Drive PDF
preview routes into the PDF pipeline automatically when the tab's title
names a `.pdf`. When automatic capture can't reach a document, an import
picker lets you hand X-Ray the file directly.

The portal header adds import entry points that don't need a live tab:

- **Import transcript…** — a podcast or video transcript (URL-first, or
  paste / upload; see the
  [capture guide](CAPTURE_GUIDE.md#podcast-transcripts-import)).
- **Import book…** — an **EPUB**, parsed into one capture per chapter,
  all grouped under a single book entity so the chapters can later join a
  case.
- **Import URLs…** — paste a whole list of URLs (or a markdown worksheet;
  links are parsed out) and X-Ray batch-captures each one into your
  archive without a tab per page. On a case view it also tags every
  import into that case. Re-runs are idempotent; a page it can only
  thinly extract (paywalled) is imported and honestly flagged **thin**,
  not dropped. You can optionally **analyze** each imported page as it
  lands (one LLM reading, cached) — the reader's Suggest button then
  serves its claim and entity proposals instantly, and a later case
  Analyze finds every imported member prepaid
  ([§9](#9-cases-the-investigation-workspace)).

All of these produce markdown-canonical captures, identical in every
downstream respect to a captured web page.

### 3.4 Evidence: screenshots and HTML snapshots

For pages that can change or vanish (social posts especially), X-Ray can
attach **evidence**: a screenshot and/or an HTML snapshot, each
content-addressed by hash. These travel with the capture and can be
published alongside it so a reader can confirm you saw what you say you
saw.

### 3.5 Provenance chips

The reader shows a small **provenance chip** telling you *how* the
content was extracted — this matters when you're judging reliability:

- `graphql` — pulled from the platform's own API response (most
  reliable).
- `ssr-script` — parsed from server-rendered JSON embedded in the page.
- `dom-scrape` — scraped from the rendered DOM.
- `og-meta` — only the OpenGraph preview metadata was available
  (thinnest).
- `none` — nothing structured was recovered.

Video captures also show channel/live/short chips and a transcript-origin
chip.

### 3.6 The archive banner and URL identity

If a capture looks paywalled or truncated, X-Ray checks for a richer
version — a longer local copy or a relay-hosted one — and offers it in a
banner. `[SCREENSHOT-06]`

**Archive and mirror captures.** When you capture from an archive
(`archive.today`/`archive.ph`, the Wayback Machine) or an arXiv
rendering variant (`/pdf/`, `/html/`, ar5iv), X-Ray recovers the
**original** URL and makes *that* the article's identity — so an archive
capture and a direct capture of the same piece are treated as the same
source, and your claims, assessments, and audits don't fork across
mirrors. A note under the byline reads either:

- *"captured via archive.ph · original: `<url>`"* — the original was
  recovered; or
- *"captured via archive.ph — original URL not recovered"* — X-Ray could
  not verify the original, so it keys to the address you fetched rather
  than guess.

The fetched address is preserved as provenance and, when you publish,
rides as a `capture-url` tag. `[SCREENSHOT-07]`

### 3.7 Outbound links

X-Ray captures every external hyperlink in the article body as
structured data. On publish these become `link` tags — one per distinct
external link — so the link graph is queryable from both sides
(what this article links to, and which articles link to it). This is
**linkage only**: a `link` tag says "this article contains a link
there", not "this article endorses it".

---

## 4. The reader

The reader is where a capture becomes an annotated artifact.
`[SCREENSHOT-08]`

### 4.1 View modes and editing

Three tabs — **Reader** (clean readable view), **Markdown** (the raw
Markdown that will be published), **Preview** (the Markdown
re-rendered). The metadata fields (title, author, publication, date,
URL) and the body are editable; edits persist across tab switches. Every
edit to the body **re-keys the content hash** at publish (see below) —
X-Ray never lets a judgment silently transfer from the text it was made
on to edited text.

### 4.2 The content hash

Each capture carries a canonical hash of its body — the `x` tag on the
published article. It's the anchor that ties audits and verdicts to *the
exact text they judged*. If you edit the body, the reader shows the hash
as "recomputed at publish", and any audit that scored the prior text is
marked as anchored to that prior version — never re-shown as if it
scored the new text.

### 4.3 Entity tagging

Select a name in the body and tag it as an **entity**. Five entity types,
each with an icon:

| Icon | Type | Use for |
|---|---|---|
| 👤 | person | A named individual (Dr Ferran, a minister) |
| 🏢 | organization | An institution, company, agency (an institute, the WHO) |
| 📍 | place | A location (the Huanan market, Wuhan) |
| 🔷 | thing | A named object/concept (RaTG13, a specific dataset) |
| 🗂️ | case | An investigation container that groups everything about one topic (the origins case) |

Tagging the same entity across many captures builds a cross-capture,
cross-platform picture of that entity — and a **case** entity is what the
portal's case dossier assembles around. `[SCREENSHOT-09]`

### 4.4 Claims

Select a sentence and **mark it as a claim** (📋). A claim is an atomic,
checkable assertion lifted out of the article. On a claim you can set:

- **Key claim** (⭐) — central to the piece, not incidental.
- **Quote** — the verbatim supporting text.
- **Anchor** — a stored pointer back to the passage (so "locate" jumps to
  it even after edits).
- **About** — which entities the claim concerns.
- **Who said it** — the asserter, as an **entity**. This defaults to the
  article's author (capture a claim from the W.H.O. origins paper and
  W.H.O. is preselected as the speaker); override it when the quoted
  text attributes someone else. If the author has no entity yet, the
  picker opens prefilled with the name and a one-click **"New as:
  👤 🏢 📍 🔷 🗂️"** row creates it with the right type. Free text remains
  as a fallback, but entities are the primary way of identifying who
  asserted a claim — they're what the knowledge base joins on. Claims
  you accept from LLM suggestions get the author entity as their source
  too (when the entity already exists — bulk accept never creates one).

Claim rows also carry action buttons: assess (⚖ / ⚖✓ when you've already
assessed), adjudicate (🏛 / 🏛✓ when propositions exist), and link (🔗)
to another claim. A ⚠ badge means the claim is in a contradiction; a 🌐
means it's been published. `[SCREENSHOT-10]`

Claims have a light **type** for the picker (`factual` 📋, `causal` ➡️,
`evaluative` ⚖️, `predictive` 🔮). This is a rough sort; the *rigorous*
classification happens in adjudication (§5.4).

### 4.5 The reader icon legend

You'll see these glyphs throughout the reader and side panel:

| Glyph | Meaning |
|---|---|
| ⭐ | Key claim |
| 🔗 | Link this claim to another |
| ⚖ / ⚖✓ | Assess this claim / already assessed |
| 🏛 / 🏛✓ | Adjudicate (atomize + rule) / propositions exist |
| ⚠ | In a contradiction (or a warning banner) |
| 🌐 | Published to relays / a relay-sourced item |
| 📋 | A local claim (also the "factual" claim type) |
| 👤 🏢 📍 🔷 🗂️ | The five entity types (person / org / place / thing / case) |

---

## 5. The judgment vocabulary

This is the part worth reading slowly. X-Ray has several distinct
*layers* of judgment, each with a controlled vocabulary and a firewall
that keeps it from overreaching. The COVID examples below use claims of
the shape that corpus produces.

### 5.1 Assessments (a stance on a claim)

An **assessment** is your take on one claim: an optional **stance**, one
or more **labels**, and a rationale.

**Stance** is a discrete −2…+2 scale:

| Value | Meaning |
|---|---|
| −2 | Strongly disagree |
| −1 | Disagree |
| 0 | Unsure |
| +1 | Agree |
| +2 | Strongly agree |

**Labels** name *what's wrong* (or notable), grouped:

- **Factual:** `false`, `unsupported`, `misleading`, `cherry-picked`,
  `missing-context`, `outdated`.
- **Consistency:** `contradicts-prior-statement`, `flip-flop`,
  `moved-goalposts`.
- **Fallacy:** `fallacy/strawman`, `fallacy/ad-hominem`,
  `fallacy/false-dilemma`, `fallacy/whataboutism`, `fallacy/circular`,
  `fallacy/slippery-slope`, `fallacy/appeal-to-authority`,
  `fallacy/appeal-to-consequences`.
- **Rhetorical:** `loaded-language`, `unfalsifiable`, `ambiguous`,
  `euphemism`.
- **Provenance:** `undisclosed-interest`.

You can also add a custom label (lowercase, optionally one
`family/value` segment). *Example:* a headline says "Scientists prove lab
origin" over a body that only quotes one preprint — stance −1, labels
`misleading` + `unsupported`, with the span quoted.

### 5.2 Relationships between claims

Typed links join two claims (kind 30055 on the wire):

- `contradicts` — the two can't both be true (**symmetric**).
- `supports` — the source backs the target (directional).
- `updates` — the source is a newer statement that revises the target
  (directional: source = later, target = earlier).
- `duplicates` — the two state the same thing (**symmetric**).

A separate **revision / story-change** family (directional, source =
earlier statement, target = later) captures how a narrative *moves*:

- `narrative-patch` — a new explanation added after the original was
  damaged, so the original conclusion survives ("covered, not solved").
- `recharacterizes` — the later statement redefines a key term to dodge
  evidence.
- `walks-back` — the later statement retreats from or softens the
  earlier once it was cornered.

*Example:* an agency's January statement ("no evidence of
human-to-human transmission") and its later statement are joined
`updates`; if the later one quietly redefines "evidence", that edge is
`recharacterizes`.

### 5.3 Attestation and convergence

When you record that a source **attests** a claim, you tag an **evidence
tier**:

| Tier | Meaning |
|---|---|
| tier-1 | Primary / official — court records, filings, datasets, signed records, primary recordings |
| tier-2 | Independent reporting |
| tier-3 | Single-source / anonymous / uncorroborated |

Each attestation carries an **origin key** — the underlying source. This
is what powers **convergence**: *twelve outlets running the same wire
story are one origin, not twelve*. The dossier collapses attestations by
origin and reports how many are *demonstrably independent* (own byline,
not a pickup) versus a single origin wearing twelve mastheads.

### 5.4 Adjudication (the truth layer)

Adjudication is X-Ray's most rigorous layer. It first **classifies** a
proposition, then lets you record **verdicts** on it — with a firewall
that keeps values and interpretations out of the true/false machinery.

#### Proposition classes

This is the "state fact vs event fact" distinction the COVID corpus
lives on:

| Class | Meaning | COVID example |
|---|---|---|
| **event-fact** | *X did Y at time T* — a dated act | "The Huanan market was closed on 2020-01-01." |
| **state-fact** | *the state of the world is Z* — a standing condition, no event time | "RaTG13 is the closest published relative of SARS-CoV-2." |
| **prediction** | *Y will occur by T* | "An intermediate host will be identified by 2022." |
| **stated-commitment** | *"I will X"* — a promise | "We will release the database." |
| **stated-value** | *"I value X"* — a bare value | "Open science matters more than speed." |
| **interpretation** | a reading or value-claim | "The delayed disclosure shows bad faith." |

The **event-fact vs state-fact** line is exactly this: an event-fact has
a *time it happened*; a state-fact describes *how the world stands* with
no event time. "The lab logged the sequence on 2019-12-30" is an
event-fact. "RaTG13 is the closest known relative" is a state-fact — it
has no "when", it's a condition that either holds or doesn't.

**The firewall:** only `event-fact`, `state-fact`, `prediction`, and
`stated-commitment` are **truth-adjudicable** (can get a true/false
verdict). `interpretation` and `stated-value` are recordable — you can
classify them, which documents *why* they're firewalled — but they never
get a verdict. Their honesty is assessable through the assessment layer
(§5.1) or the moral lens (§5.7), never ruled "true" or "false". This is
deliberate: it keeps X-Ray from becoming an orthodoxy enforcer.

#### Subject role

Orthogonal to the class — the proposition's relationship to the entity:

- `stated` — the entity's own word (a profession, a promise).
- `enacted` — the entity's deed (an action-fact about them).
- `ascribed` — a third party's characterization of the entity.
- `unclassified` — no role asserted (the absence value; never defaulted
  to something substantive).

#### Occurrence time and precision

An event's time carries a **precision** so a year never masquerades as a
timestamp: `exact`, `day`, `month`, `year`. "Late 2019" is recorded at
`year` precision and rendered as a year-wide band, not a fake date.

#### Verdict states

A verdict is a **descriptive state**, never a percentage:

| State | Meaning |
|---|---|
| `established-true` | Established true to the declared standard |
| `established-false` | Established false to the declared standard |
| `contested` | Credible evidence both ways |
| `unresolved` | A permanent, honest "we don't know" — never forced |
| `insufficient-evidence` | Not enough evidence yet — a first-class state, not a failure |

`unresolved` and `insufficient-evidence` are **honest first-class
states**, not error conditions. "Disagreement is data": multiple
verdicts on one proposition render side by side and are never averaged.

#### Standard of proof

Declared per verdict, borrowed from law: `preponderance`,
`clear-and-convincing`, `beyond-reasonable-doubt`. Facts and predictions
default to `preponderance`; stated commitments and values default to
`clear-and-convincing` (they carry reputational weight). Always
overridable — but the standard is *declared*, never implied.

#### Supersession

Verdicts are **append-only**. A new verdict *supersedes* a prior one
(both remain in the chain); the record shows how a judgment changed over
time rather than overwriting it. Mandatory caveats ride each verdict.

### 5.5 Integrity findings (words vs deeds)

An **integrity finding** pairs a `stated` commitment or value against
`enacted` action-facts about the *same* entity and rules the **match**:

| Word class | Match states |
|---|---|
| stated-commitment | `fulfilled`, `broken` (+ common) |
| stated-value | `consistent`, `contradicted` (+ common) |
| *common to both* | `unrelated`, `contested`, `insufficient` |

When a match is `broken` or `contradicted`, you may record a **gap
cause** — but only *with a documented explanation*; the system never
infers one:

- `revision` — a documented change of position. Treated as potential
  **credit**, not penalty.
- `constraint` — an external constraint (evidence, not an excuse; needs a
  corroborated action-fact).
- `incapacity`, `misattribution`, `lie` — the last only recordable with
  documentation, which is how "intent is not adjudicated" survives the
  word being in the list.

*Example:* an official commits "we will publish the raw sequences"
(stated-commitment); the record shows the database was taken offline
(enacted) → match `broken`, gap cause `constraint` with the corroborating
action-fact, or `revision` if they openly changed the policy.

### 5.6 Epistemic audits

An **audit** scores an article against eight dimensions of journalistic
epistemics. You can **import** an audit produced by the external scorer
CLI, or **run** one in-extension (needs `llmAssist` + the API key).

**Quick vs thorough:**
- **Quick** — one LLM call scoring all eight dimensions. Lower rigor; the
  result carries a standing "single-shot orchestration — lower rigor"
  caveat.
- **Thorough** — one call *per dimension* (eight calls), each with the
  full methodology. Higher rigor and higher cost. Progress shows a live
  "N/8" counter, each completed dimension is saved as it lands, and an
  interrupted run offers **resume** (only the missing dimensions re-run —
  you're never billed twice). `[SCREENSHOT-11]`

**The eight dimensions** (seven scored, one unscored), with their weights:

| Dimension | Weight | Asks |
|---|---|---|
| headline_body_fidelity | 0.15 | Does the headline match the body? |
| asymmetric_language | 0.15 | Is loaded language applied unevenly to the parties? |
| number_hygiene | 0.10 | Are the numbers used honestly? |
| source_quality | 0.20 | How good is the sourcing (named vs anonymous, primary docs)? |
| internal_coherence | 0.10 | Does the piece contradict itself? |
| definitional_precision | 0.10 | Are key/contested terms used precisely? |
| omission | 0.20 | Whose voices/facts are conspicuously absent? |
| prediction_extraction | — | Extracts falsifiable predictions (not scored — they feed the ledger) |

**Scores and bands.** Each dimension returns a 0–100 score **and** a
confidence. The aggregate maps to a band:

| Band | Score |
|---|---|
| Exemplary | 90+ |
| Solid | 75–89 |
| Acceptable, with concerns | 60–74 |
| Significant problems | 40–59 |
| Severe | 20–39 |
| Catastrophic | below 20 |

**Display rules you'll see enforced:** a score is **never** shown
without its confidence (no naked numbers); if aggregate confidence is
below 0.6 the whole badge becomes **"needs human review"** with no number
and no band color. A **knowability ceiling** caps the score when the
subject is inherently hard to know from the artifact alone — and the
ceiling shows its source. These aren't cosmetic; they're the audit
philosophy ([`PHILOSOPHY.md`](PHILOSOPHY.md)) made structural.

**Prediction ledger.** The unscored `prediction_extraction` dimension
pulls falsifiable predictions out of the article into a ledger (text,
hedge level, resolution horizon, criteria). You can **atomize** any of
them into a claim — an offered action, never automatic.

#### Right of reply

Anyone can contest a claim, module result, aggregate audit, prediction
resolution, verdict or integrity finding. The reply attaches to the
signed record. It cannot change that record or its score.

1. In **Research Library**, choose **Right of reply** on a publication
   or in the navigation. Paste the target's `nostr:naddr…`, its
   `kind:pubkey:identifier` coordinate, or the signed event JSON.
   **Verify target** checks JSON locally. Looking up an address sends
   the author, kind and identifier to the listed read relays.
2. Inspect the signer and event ID. **Check replies** asks those relays
   for public challenges to that address. Each reply shows its filer,
   status and evidence. Read the original evidence independently.
   An empty or partial result says nothing about other relays.
3. To file, enable public sharing and **Publish audit events to relays**
   in Settings. Choose **Write a reply**. Select a signed field or quote
   the exact passage. Explain the correction and supply at least one
   public HTTPS URL, quote, document SHA-256 or Nostr reference.
4. **Review reply** shows the signer, destination and exact public event.
   Check the evidence for sensitive material. Confirm and choose
   **Sign and publish**. Check for relay confirmation. The Library
   publishes this reply separately from article publication.
5. Use **Check replies** with the same target to amend or withdraw your
   own reply. Reuse the signing identity that filed it. The new event
   references the previous ID. Withdrawal keeps the explanation and
   evidence visible with a withdrawn status. Others can retain copies.

One address is shared by all of your filings about the same target.
Even a new reply can replace your previous one. Save signed JSON if you
need the history. A target that has since changed will have a different
event ID. Use its original signed JSON to inspect the earlier version.
Readers without the extension can use [Workflows](../packages/workflows/README.md#right-of-reply).

### 5.7 Forensic findings (behavioral maneuvers)

A **forensic finding** names a rhetorical/behavioral **maneuver** a
subject performs *around* the truth and binds it to evidence. It carries
**no stance, no score, and no intent field** — by construction. The five
families (seeded from the criminology and thought-reform canon):

- **neutralization** (Sykes & Matza) — techniques for excusing an act:
  deny-responsibility, deny-injury, deny-victim, condemn-condemners,
  higher-loyalties, ledger, necessity, normalcy ("everybody did it"),
  deny-negative-intent.
- **DARVO** (Freyd) — Deny, Attack, Reverse Victim & Offender.
- **thought-reform** (Lifton) — milieu-control, loading-the-language,
  sacred-science, doctrine-over-person, dispensing-of-existence,
  demand-for-purity, thought-terminating-cliché.
- **defense** (Popper/Lakatos/Proctor) — ad-hoc-patch,
  immunizing-stratagem, manufactured-doubt, frame-control,
  definitional-retreat, presentism, usefulness-pivot, credibility-armor.
- **grooming** (Finkelhor et al., an ordered sequence) —
  build-vulnerability, establish-trust, redefine-boundaries,
  apply-pressure.

Every standard maneuver ships with **indicators** *and*
**counter-indicators** — "what would make this NOT this" is always on the
page (the falsifiability discipline). A finding also requires a
**counter-note** and records its evidence **basis**: `quoted`,
`paraphrased`, `behavioral-cue`, or `structural-inference` (strongest to
weakest) — *how you know*, in place of a score.

*Example:* a spokesperson answers "is the lab-leak hypothesis correct?"
with "look at all the good this research does" → `defense/usefulness-pivot`
(shifting *is it true* to *is it useful*), basis `quoted`, counter-note
noting they *might* be offering utility alongside the truth claim, not
instead of it.

### 5.8 Lens readings (the moral lens)

A **lens reading** reconstructs how a named **jurisdiction** would read a
*normative/evaluative/framing* assertion — grounded only in that
jurisdiction's own texts. Gated by `moralLens` + the API key. It is a
**derived view**: nothing is saved durably, nothing is published, there
is no wire kind.

Jurisdictions are things *you* author in a local registry (X-Ray ships
none):

- `codified` — a legal code (statutes by citation).
- `worldview` — a tradition (which can encode internal divisions).
- `persona` — an author's corpus (a living-person guardrail applies:
  only *editorially published* works are admissible, never social
  captures).

A reading assigns a **disposition** — `endorses`, `rejects`,
`partially-endorses`, `reframes`, `out-of-scope`, or `silent` (the loaded
corpus doesn't address it — never a guess) — with **cited authorities**
(a `silent`/`out-of-scope` reading cites nothing; everything else must
cite). For a *factual* assertion the lens may only report a **corpus
stance** (`asserts` / `denies` / `silent`) — never a disposition; factual
truth is the adjudication layer's job, not the lens's.

Each reading carries a **confidence** (high/medium/low) that measures
**fidelity of reconstruction** — how directly the corpus addresses the
assertion, how unified the tradition is, how much inference was needed —
**not** whether the assertion is true and **not** how strongly the
jurisdiction feels. That distinction is load-bearing.

> **Reality check:** the moral lens is authored and driven partly from
> the browser console today, not a finished point-and-click UI. It works,
> but expect rough edges; the manual walk is in the smoke test (§16).

---

## 6. Publishing

### Share a public record

Choose **Copy share link** in the Reader, Research Library, case brief or overlay. The first time, enter the HTTPS address of a [deployed Web Lens](../web-lens/README.md) you trust. Hold **Shift** while choosing the action to change that address. X-Ray remembers it in the local extension profile. No viewer is selected by default.

- The Reader shares public records for the source URL. A previously published source can have newer private edits. Copying its link leaves those edits on your device. Use **Publish** to release an update.
- Supported published Library records, overlay cards and relationships open by their signed address. A local capture can be opened in the Reader for review. A private note has no public link.
- A new case brief produces a readable article and a structured brief. The link targets the structured record. Reopening a saved brief may require confirming publication again.
- In a public Follow Pack, choose **Copy for import**, review the keys, then paste them into Settings under **Import investigator Follow Pack** and choose **Import Follow Pack & sync**.

Web Lens formats article snapshots and case briefs for reading. Follow a numbered citation to open a referenced snapshot when available. Expand **View raw Markdown** to see the article text or the Markdown generated from the structured brief. **Inspect signed event** shows the original record.

### Review before publishing

The Reader and case brief show the signing key, write relays and public material before sending. The Reader counts the initial records and names enabled batches whose size depends on earlier results. Check the source URL, full text, tags and publishing options. Additional events can disclose related identities and casework. Public copies may persist indefinitely.

For an unpublished source or brief, **Publish & copy link** waits for relay confirmation of the linked record. A relay may accept the article while rejecting an associated claim or brief. Read the results. If automatic copying is blocked, copy the displayed address manually. Recipients can see only records available to their viewer. The viewer host and its relays learn what the recipient opens.

### What reaches the relays

Publishing turns your local artifacts into signed NOSTR events. From the
reader's **Publish** flow, signing happens via your Active method (local
toast, NIP-07 signer prompt, or bunker), and you get per-relay accept/
reject results. `[SCREENSHOT-12]`

**What publishes.** The Reader reviews the article (30023), selected
comments, your claims (30040), referenced local subject records (30071)
and relationships (32125). Expand the subject list to inspect identifiers,
aliases and descriptions. Foreign references stay references. Confirmed
records can be skipped for the same signer, content and destination.
Older profile stamps do not count as confirmations of a new description.

The switches in §2.5 enable additional batches. With corpus publishing on,
the Reader offers an unchecked option to post one note to your own feed
after article confirmation. The note links the article and references a
non-case subject. Historical entity feeds stay readable. Their followers
continue to follow the original keys.

**Relay Sync.** Scan before sending. Other authors are excluded by default.
Opting into historical replay sends their original signed events unchanged.
The new publishing path never re-signs someone else's journal entries.
Legacy entity profiles and key manifests stay archived.

**Privacy at publish.** Everything published is public and signed with
your `npub`. Your `nsec` never leaves the device. Publishing a
platform-account link (32126) discloses your captured-account → entity
graph — that's why it's separately opt-in. A published article carries a
`capture-url` tag only for archive/mirror captures, and `link` tags for
its external links.

**Ledger and re-publish.** X-Ray tracks what you've published so a
re-publish only re-emits what actually changed. Editing the body derives
a new content hash — a republish becomes a *new* addressable event rather
than silently replacing the old one; the portal's reconcile view absorbs
this.

---

## Research Library

Right-click X-Ray and choose **Open Research Library**. You can also open
**Research Library** in Settings or **Library** in the side panel. It opens
in its own tab. **My Archive** remains available separately.

**Published by me** starts with articles signed by your publishing identity,
including material you captured from other authors. The byline credits the
original author. **All publications** also shows claims, commentary and other
records. Use the filters to choose a source, year or publishing identity.
With a browser signer, the Library can identify past publishing keys from
local publication history. Refresh checks your read relays for more work.

Open a headline to read that edition. **On this device** shows local
captures, which may contain unpublished edits.

**Research** opens alongside the article on wide screens. On a small
screen, tap **Research** in the reading toolbar. Search the captured
material or filter it by type. Choose **Show passage** to jump to the
source text, or click highlighted wording to find its record. If X-Ray
cannot locate a passage uniquely or it belongs to another edition, the
record remains visible without a jump. Audits are separate and tied to
the edition reviewed.

On a claim card for the current edition, **Assess** records your stance,
labels and rationale. Use the pin beside a selected label to mark an
exact span in the article. **Adjudicate** lets you define the proposition,
state what would settle it, weigh the evidence and record a ruling with
caveats. Interpretations and stated values stay outside factual rulings.
Use **Edit assessment** or **Review ruling** to revisit the work.

These controls share the Reader’s records. Saving here does not publish
to Nostr. You can assess a signed claim directly. If it exists only as a
publication, adjudication asks before adding a local copy. That copy
remains even if you cancel the ruling.

For diarized videos, the Library shows the names assigned with the Reader’s
**Speakers** control, including names carried by a published transcript.
Unidentified voices keep their numbers. If the published video and the
local transcript differ, choose **Read local diarized transcript** to
switch editions. Select words from one turn to carry the speaker and,
when the saved timing matches, the turn’s start and end times into Compare.

### Find related claims before saving

When you save or accept a claim, X-Ray looks for related wording or
shared subjects in other sources on this device and in the synced Circle.
It can also compare cached embeddings when it already has a vector for
the same input. Your draft stays on this device during this check.

Review up to three suggestions. Counts of known verdicts and contradictions
refer to the suggested claim. Choose **Same assertion** for another
account of the same claim, **Contradicts** for a conflict, or **Save
without linking** to keep them independent. A shared name alone can
produce a suggestion. Check the wording, dates and scope before linking.
Each saved claim keeps its own source, quote, hash and anchor when available.
The relationship stays local until you choose to publish it.

In the overlay, **From linked claim** identifies evidence attached to the
other source. Check who made the link and who assessed the claim. Open
the cited article to inspect the original wording. The overlay follows
one **Same assertion** link at a time. The other article's verdict
doesn't change the verdict on this article.

### Compare claims

If you already know which two articles or videos to compare, choose
**Pin source** on a Library card or inside a source. Search for the other
edition in the second column, or choose **Browse Library** and pin it
from there. **Pinned sources** brings you back while this tab stays open.

- **Read text** lets you read either or both editions side by side.
  Return to **Claims** to search each list separately. Choosing a claim on
  one side ranks the other list for related assertions.
- **Investigate** checks the selected claims or, on an unselected side,
  the filtered list. **Compare selected claims** opens the pair for
  review. Pinning sources only sets the scope. No relationship exists
  until you explicitly link or publish two claims.
- **Change** replaces one edition. **Clear pins** returns to corpus search.

#### Find a comparison across the corpus

Choose **Compare claim** on a claim in **Research** or **All publications**.
You can also start with **Compare claims** in the Library or an article.
A project is optional.

1. Select claim A. **Suggested** immediately looks across **All claims**
   for a second assertion from another source. This includes local claims,
   your published claims and claims you’ve assessed from other people.
   Matches outside the current project are labelled. Choose the project
   in the scope menu to narrow the list. This leaves membership unchanged.
   - **Suggested** explains each match. It uses wording in claims and
     quotations, named subjects, speakers, existing links and compatible
     claim embeddings already on this device. New leads from different
     sources appear first. No model call or relay request is needed.
   - **Differences** highlights cues such as a negation, changed figures,
     opposing terms or a shift from “will” to “might”. Check dates,
     definitions and the original words before deciding whether the
     statements conflict. These English wording checks can miss paraphrases.
   - **Same speaker** orders other statements by source publication date.
     This date may differ from the date of the statement. Undated sources
     follow. Check the attribution, especially when two people share a
     name. Generic labels such as “Speaker 1” cannot identify a person
     across videos.
   - **Browse** includes claims with no suggested match. Search the claim,
     quotation, speaker, title or URL in any word order. Typing in
     **Differences** or **Same speaker** filters that view.
2. If a claim is missing, select the original words in the article and
   choose **Compare passage**, or choose **Use as claim** on a captured
   quotation. Write one precise assertion beneath the quotation or choose
   **Use exact words**. Both sides need a claim before you can link them.
   **View in context** returns to the selected edition when available.
3. Check the speaker, time and scope of each assertion. **Contradicts**
   and **Same assertion** work in either direction. **Supports**,
   **Updates** and **Depends on** run from A to B. For **Updates**, put
   the later account in A. For **Depends on**, ask whether A could still
   be true if B were false. Use **Swap claims** to change direction.
4. Choose how to keep the comparison.
   - **Keep private draft** lets you return to the pair with the relationship
     undecided. It stores the selections and private reasoning separately
     from publishable records. Reopen it in **Compare claims**. Full recovery
     backups include drafts. Shareable copies omit them.
   - **Link claims** adds the claims and relationship to X-Ray on this
     device. They are eligible for later sync or publication through
     X-Ray’s normal controls. Private reasoning stays out of the link.
   - **Review for Nostr** lets you publish just this pair. You can go
     directly to review without first creating a local link.

### Investigate claims with verbatim evidence

Choose **Investigate** from the pinned sources, the suggestions for a
captured claim or a selected pair. Suggested results come first in a
corpus investigation. Later batches can include claims with little
wording in common. Narrow the scope or search first to focus the review.

X-Ray checks passages locally against the retained editions. A quotation
must resolve unambiguously and match the original words. When a claim has
no separate quotation, its own wording must appear verbatim. X-Ray shows
how many claims qualified and why others were skipped. An unavailable
edition or a missing quote can leave a batch without enough evidence.

To use a model, enable **LLM assist** and **Case synthesis** in Settings
and configure the selected provider’s key. Check the provider, model and
outgoing data before choosing **Run investigation**. Each run covers
one batch of up to 24 claims. The provider receives claim IDs, assertions,
verbatim passages, source titles, speaker names and available source
dates. Private reasoning and article bodies stay out of the request.
Calls may incur charges. An identical batch can reuse the local job
until expiry or **Dismiss results**.

Look for possible shifts in definitions, certainty or scope, a shared
upstream source, later disclosures and new explanations. Each lead
includes a competing interpretation and a follow-up check. X-Ray verifies
the cited words and claim IDs. The interpretation still requires human
review. Choose **View passage** to inspect the context and **Back to
investigation** to return. **Compare these claims** opens the pair.
You choose the relationship and whether to link or publish it.

### Publish a comparison

Check the two assertions, quotations, direction, signing key and relays.
The optional **Public explanation** starts empty. Inspect the outgoing
events and tags before choosing **Publish to Nostr**. Research Library
reuses published claims, signs any missing claims and checks that both
are retrievable before it sends the relationship. It never publishes an
article from Compare. If one step fails, choose **Review again** to check
what was confirmed before retrying.

With **Custom (Advanced)**, enable **Settings → Advanced → Publish assessments & claim links to
relays**. That switch also enables the Reader’s batch publication of
judgments. Compare uses Local or NSecBunker signing. NIP-07 requires a
captured browser tab. Enable read and write relays so X-Ray can check
current versions and look up the signed events after publication. Relay
confirmation and successful lookup are reported separately. Other
people’s X-Ray results depend on their relays and trust settings.
Public copies can persist.

### Projects

**Projects** show your existing X-Ray cases. Choose **New project** to
start with a name and an optional case question.
This uses X-Ray’s local primary identity. Project sources include tagged
articles and sources linked through claims. **Add sources** lets you
choose several editions from your Library. Local copies get a case tag.
Published editions are pinned privately. **Import links** brings new
articles into the project. These actions stay local. Open **Compare
claims** in a project to start with one of its claims, then explore
the full corpus or limit the second claim to the same project.

#### Work from a case brief

1. Projects open on **Sources**. Use the tabs above the list to switch
   sections, or focus a tab and use the arrow keys. **Set question** lets
   you confirm or revise a project description as the case question.
   **Edit question** keeps the description and other case fields intact.
2. **Overview** shows the brief, source coverage and recent activity.
   Select a recent judgment to return to the claim, or resume a tracked
   question. Reading and tracking work locally. **Analyze corpus** needs
   LLM assist, Case synthesis and a configured model key. Review the
   provider, source list, cached extracts and call count before you
   choose **Run analysis**. The analysis covers
   the whole project even when a search hides some sources.
3. **Positions** groups the accounts. In **Evidence**, search the
   brief’s citations or switch to **Captured claims** to search quoted
   claims across the project, even before running analysis. Select a
   title to read the passage in context. Back returns to the same tab.
   In **Gaps**, **Research this gap** starts a question with the missing
   evidence filled in as its resolution test.
4. **Cruxes** lists questions whose answers could change your conclusion.
   Expand one to see competing interpretations and what would settle it.
   **Compare these claims** opens a pair when both quotes identify
   distinct claims from different sources. **Track question** keeps the
   crux and its evidence through future analyses.
5. In **Tracking**, **Add a crux** accepts your own question and resolution
   test. **Start investigating** marks work in progress. **Analyze this
   question** runs a separate, reviewed analysis against the same project.
   It preserves the main brief. You can track follow-up cruxes from here.
6. **Resolve…** requires your answer and at least one uniquely located
   passage from the current evidence or a captured project claim.
   **Closed** lists completed decisions. **Reopen question** keeps earlier
   answers, citations and dates. Review warnings after the corpus, claims
   or case question change. A closure records your judgment.

Tracking, follow-ups and resolution history stay private to the workspace.
These research questions are separate from questions quoted in a source.
Running analysis shares the selected question and analysis inputs with
your configured provider. Nothing is published to Nostr by this workflow.

The Library downloads missing publisher covers or video thumbnails as
cards come into view. It keeps up to 1,024 thumbnails on this device and
shows a text-only card if there is no usable image. Turn off **Download
missing covers** in **Filters** to use only cached covers. Article images
load by default as you read. The host can see the request. Use **Hide
images** in an article or disable **Load article images from their hosts**
in Filters. The Library remembers your choice across sessions.

---

## 7. The portal ("My Archive")

The portal is a full-tab, read-mostly view of everything you've
published, reconciled against your relays. Its header also carries
authoring-adjacent controls — add a viewer `npub`, **Import transcript…**,
**Import book…**, **Import URLs…**, **Refresh**, and **Resync**.
`[SCREENSHOT-13]`

- **Library + facets + brush** — browse your corpus, filter by facets,
  brush a time range.
- **Reconcile** — compares local records against what the relays
  actually hold.
- **Inspector** — the raw event behind any item.
- **Case dashboard** — for a `case` entity, the assembled **case
  dossier**:
  - **Shape of knowledge** — the *distribution* of verdict states over
    the case's propositions, coverage counts, standards-of-proof chips,
    and the open/resolved prediction tally. Deliberately **not** a single
    fused "case score".
  - **Knots** — contradiction clusters, words-vs-deeds integrity
    findings, and forensic maneuvers.
  - **Four-axis timeline** — a world-time spine (with precision bands — a
    year-precision event is a year-wide band) plus publication, capture,
    and judgment overlays on one shared scale. Three **gap callouts**
    flag when something was *published before it occurred*, *captured
    long after publication*, or when the *story changed after the event*.
  - **Convergence-collapsed evidence** — one row per source with its
    capture completeness, per-claim quotes, origin convergence, its audit
    band (through the shared display rules), and its **link edges**
    ("links to N external sources · linked from M case articles").
  - **Entities × roles** — routing into each entity's coverage-capped
    record.
  - **Add sources…** — an inline picker of archived articles not yet in
    the case; choosing them tags them with the case entity (local only —
    re-publish from the reader to update the wire `p`-tags).
  - **Hypothesis map** — competing answers to the scope question side by
    side, with shared claims surfaced as **cruxes**; no winner is picked
    and there are no scores
    ([§9.3](#9-cases-the-investigation-workspace)).
  - **Trace dependencies** (per claim) — a structural **counterfactual**:
    what changes if a claim is removed or negated, as counts that show
    their derivation, never a probability
    ([§9.4](#9-cases-the-investigation-workspace)).
  - **Analyze corpus…** and **Suggest links** — the optional, flag-gated
    LLM **corpus synthesis** brief over every member article, and a
    lighter cross-article claim-link pass that proposes
    supports / contradicts / updates / duplicates edges between existing
    captured claims from different sources
    ([§9.5](#9-cases-the-investigation-workspace)).
- **Entity view** — a person/org's audit dossier, integrity record, and
  forensic lenses; the ego graph; viewer `npub`s.
- **Entity page** — on the full entity dossier, a grounded
  Wikipedia-like page synthesized from the subject's captured corpus
  (with `caseSynthesis` + the API key): cited prose sections whose every
  quote is machine-checked (sections whose citations all fail grounding
  are badged **uncited**), a **key-facts box** that is a curated list of
  claims — each entry shows its verbatim quote as the verification — the
  disputes side by side, and what the corpus does *not* establish. You
  review it (edit or remove sections, curate the key facts) before
  anything persists; a **stale** chip appears when the corpus changes;
  with `entityCorpusPublishing` you can publish it as a replaceable
  `kind 30023` signed by *you* (it's your synthesis — entity keys never
  sign it). Inside a case you've already analyzed, generation reuses the
  cached per-article analyses and usually costs one synthesis call.

Everything in the dossier is **derived and computed-on-read** — same
events in, same dossier out. Nothing new is published to build it.

---

## 8. The side panel

The side panel is the **entity browser** — where you create, edit, and
organize the people, organizations, places, things, and cases you've
tagged. `[SCREENSHOT-14]`

- **Entity browser** — every entity you've tagged, filterable by type,
  with a **＋ New** button, search, and merge/alias tools to collapse
  cross-platform accounts into one person. A **Health** view in the footer
  reports likely duplicates.
- **Entity dossier** — open an entity for a compact summary (claim and
  article coverage); **Open full dossier** hands off to the portal, where
  the **Entity page** block lives ([§7](#7-the-portal-my-archive)).
- **Cases** — use **Show coverage** for the dossier counts and expand **Add
  archived articles** to select sources. **Save scope** records the reporting
  question. **Export case** saves JSON or Markdown.
- **Case Trash** — choose **Move to Trash** on a case. Select **Trash** above
  the search box to restore it or permanently delete an empty case. Permanent
  deletion requires the exact case name and a check for remaining references.
  For an alias, choose **View main case**.
  The signing keys and alias links stay intact. Previously archived cases
  can be restored under **Archived**.
- **Subject reference** — copy the public `npub` used to connect an
  entity with claims and relationships. You can share these references in
  a case bundle. Use a full backup to preserve historical private keys.
- **Network activity about this entity** — an on-demand relay query for
  claims and other events about the open entity, with **assess** controls
  and **Adopt…** for foreign entity pubkeys seen in the feed
  (adopt-on-sight — always a confirm, as an alias or a separate entity).
  For the standalone follows feed, see
  [§10](#10-the-network-following-other-researchers).
- **Sync** — use your selected Local identity to encrypt and sign subject
  references for your other devices. Pull can still read historical
  encrypted records. It recovers their public references and leaves
  archived keys untouched.

### Find the same subject under another name

1. In the Reader, select a name. In the side panel, use **＋ New** or open
   a local entity. Choose **Search Wikidata** only if you want to send
   that name and subsequent edits to Wikidata. **Stop Wikidata search**
   ends the search. You can always create an entity offline.
2. Check the description and item number, such as **Q42**. Pick the result,
   then choose **New as** in the Reader or **Create** or **Save changes**
   in the side panel. Keep your own spelling and type. To change a link
   later, choose **Remove**, optionally find another item, then save.
   Cases and adopted foreign keys have no picker.
3. Publishing a linked entity shares its item number. Removing the link
   locally cannot recall copies already on relays.
4. In **Network activity**, choose **Find researchers via Q42** to send
   the saved ID to your enabled read relays. Check the signer and subject
   key. A researcher can link the wrong item. **Include** adds one matching
   subject key to this view's network query. **Exclude this key** reloads
   your usual feed. Returning to the entity list also clears the choice.

### Review an identity match from your Circle

In **Network activity about this entity**, choose **Check Circle for
identity matches**. The check reads the local cache. Review the signing
researcher, reason and suggested key. **Include** sends that key to your
read relays for this lookup. **Exclude this key** returns to the usual
feed. The choice leaves your aliases and follows unchanged.

To share a match yourself, open the alias after linking it to a canonical
entity. Choose **Share alias match…** and supply a public reason or
evidence. Check both keys, the signing identity and write relays before
choosing **Publish**. Anyone may retain this connection and your reason.
Reader and Private modes block publication.

---

## 9. Cases (the investigation workspace)

A **case** is a special entity (type `case`) that acts as an
investigation *workspace* — a folder for everything you've gathered on
one question, not a subject you make claims about. You create cases by
hand in the side panel (**＋ New → Case**); they are never auto-extracted
from an article. A case carries only authored fields: a **scope
question**, a **status**, and opened / closed dates.

### 9.1 What's "in" a case

An archived capture belongs to a case if **either** one of its claims is
*about* the case **or** the article itself is **tagged** with the case
entity — the tag-∪-claim union. So there are a few ways to add a source:

- **Tag it** — from the reader's entity tagger, or the portal / side-panel
  **Add sources…** and **Add to case** pickers. Tagging outside the reader
  is local-only; an already-published capture keeps its old wire `p`-tags
  until you re-publish it from the reader.
- **Claim about it** — mark a claim whose subject is the case.
- **Batch-import into it** — a case view's **Import URLs…** panel captures
  a pasted URL list straight into the case (§3.3).

### 9.2 The case dashboard

Open a case in the portal to see its **dossier** — all derived and
computed-on-read, with nothing extra published to build it: the shape of
knowledge, contradiction knots, a four-axis timeline, convergence-
collapsed evidence, and entities × roles (detailed in
[§7](#7-the-portal-my-archive)). Alongside it, an **ego-graph** plots the
case at the center with its member articles and the entities they share.

The dashboard is organized as **collapsible workflow sections**
(Evidence and Analysis open by default; Shape / Graph / Published record
and the rest collapsed until you need them — each remembers its state
per case), with a **Sources ▾** menu gathering the add/import actions.
The **Analysis** section is the LLM workbench: the corpus synthesis and
link passes (§9.5) plus the corpus-level **epistemic audit** and
**forensic** sweeps — run the audit across every unaudited member, see
per-dimension **distributions** (never a fused number), and run the
per-subject behavioral pass with its counter-read-first review.

There is deliberately **no case-level score of any kind**. Where sources
disagree, the disagreement is shown side by side, never averaged away.

### 9.3 Hypothesis maps

A scope question usually has more than one candidate answer. The
**hypothesis map** lays those answers out side by side and files each
attached claim as **supports** or **undermines** — a claim edged to two
hypotheses with opposing roles surfaces as a **crux**. Add a hypothesis,
attach a claim, or (with `caseSynthesis` + an API key) run **Suggest
edges…**. There is no weight, probability, or confidence anywhere, and
nothing here is published — it has no wire kind.

### 9.4 Structural counterfactuals

Each claim in a case offers a **trace dependencies** expander: what in the
case graph *structurally* changes if this claim is removed or negated. The
answer is always **counts that show their derivation** — contradiction
knots that fragment, typed-support edges lost, propositions that fall,
entities left with no claim — never "more/less likely" or a percentage. It
runs locally, saves nothing, and publishes nothing.

### 9.5 Corpus synthesis and link suggestion (optional, LLM)

With the `caseSynthesis` flag on and an API key set, the case dashboard
offers two LLM passes:

- **Analyze corpus…** runs a map/reduce over **every** member article and
  produces a **grounded brief** — a summary, the positions in play, the
  cruxes, the claims the brief turns on, and coverage gaps — where every quote
  is checked verbatim against its source. It also proposes claims and
  relationships to accept or reject one at a time.
- **Suggest links** is a lighter, standalone pass over just the case's
  captured claim texts (no article bodies): it proposes
  supports / contradicts / updates / duplicates edges between claims from
  different sources. Already-existing pairs are rejected with a reason,
  never silently dropped.

**Pre-analyze** runs just the per-article half of Analyze (the map
stage) ahead of time, so the eventual Analyze — and any entity page —
starts from a warm cache; the per-article analyses are keyed to the
article text alone (no case frame, no claims), so extracting claims
later never invalidates them and one analysis serves every case.
Since the One Article Pass, every **Suggest** click IS that same map
call (cache-first), so Suggesting an article analyzes it — there is
nothing separate left to prepay. Naming consistency is handled at
accept time by the **resolution ladder**: when a proposed entity
matches an existing record (same name and type, a recorded alias, an
overlapping name, or an initial + surname), the review modal offers
the existing record as a ranked "use existing" choice — identity
matches pre-select, near-name matches wait for your pick, and nothing
ever links without your Accept.

Accepted proposals become ordinary `kind 30040` / `30055` events through
the normal publish path; the brief is stored **locally**. You can also
**publish the brief itself** as a readable `kind 30023` article plus a
structured `kind 30068` CaseBrief, signed by *you* — it's your synthesis,
not an entity's.

### 9.6 Sharing a case

Two exports (side panel → **Export case**):

- **Case file (JSON / Markdown)** — a machine-readable case file plus a
  readable report of the claims, assessments, and contradictions.
- **Collaboration bundle** — share the case and related subject references
  with a collaborator. Matching subject references let you find both
  researchers’ claims together. Each researcher signs with their own
  identity. Version 2 bundles contain no private keys. When importing a
  version 1 bundle, X-Ray uses any included key to recover the public
  reference and skips conflicts with existing subjects.

---

## 10. The Network (following other researchers)

X-Ray reads and writes NOSTR, so other people's captures, claims, and
verdicts are already out on the relays. The **Network** page turns that
into a working feed. It ships **off by default** — enable the `networkPage`
flag (Settings → Advanced), then open it from the toolbar icon's
right-click menu, the Settings page, or the side panel.

The design is deliberately conservative: it **pulls, it doesn't stream**;
it shows work **newest-first and never re-ranks it**; and it collapses
material from people you *don't* follow into counts, so a hostile relay
can't flood your view. `npub`s sit beside names everywhere.

The Reader and side panel prefer your local follow label, then a cached
profile name, then an abbreviated npub. **Profile** marks a self-reported
name. Hover over the byline to compare the full npub and hexadecimal key.
The same name can belong to several keys. The Reader credits incorporated
claims and marks them as excluded from your publications.

See the [two-researcher walk](TWO_RESEARCHER_WALK.md) to test a Follow Pack,
Circle Sync, a shared subject and a reply.

Three tabs:

- **Feed** — the newest published work from the researchers you follow
  (articles, claims, assessments, verdicts, integrity and forensic
  findings, case briefs). An optional **"trusted provenance only"** toggle
  narrows the feed to items whose provenance is entirely inside the people
  you follow (it only ever hides — it never reorders).
- **Follows** — add researchers by `npub` (with an optional local label),
  relabel, or unfollow. Unfollowing keeps anything you already
  incorporated — no memory-holing.
- **Queue** — inbound work arrives here as **proposals**, never as facts.
  Accept or decline each one. Accepted foreign **claims** enter your claim
  model tagged with their author's key as provenance; foreign
  **assessments and verdicts** land in a separate read-only store, so they
  can never be mistaken for — or republished as — your own.

**Publishing on the Network is opt-in and separately gated:**

- **Follow-list mirror** (`followListPublishing`) — publish a standard
  NIP-02 **kind-3** contact list of who you follow (global scope only;
  case- and entity-scoped follows never publish). The first enable shows a
  consent dialog — who you follow becomes public and is irrevocable in
  practice — and every publish first merges with your existing remote
  kind-3 so a contact list from another client is never clobbered.
- **Request review / re-broadcast** (`reviewCoordination`) — ask your
  followers for adversarial review of a published artifact, or
  re-broadcast the events of people you follow (verbatim, under their own
  signatures).

Following someone also **widens your relay reach**: X-Ray harvests each
followee's NIP-65 relay list (`kind 10002`) so your reads reach where they
actually publish.

### Find other editions of a paper or podcast episode

Under **In-page &amp; YouTube overlay**, enable in-page highlighting and
network annotations. Open the X-Ray context drawer and look for **Related
editions**. The first results come from your synced Circle, entirely on
your device.

- For papers, X-Ray checks the DOI and arXiv ID separately. A paper can
  have several revisions. Compare the version labels and open a source
  to inspect its own text and annotations.
- For podcasts, save the **Episode GUID** in **Media & source**. X-Ray
  matches it exactly, including capital letters. A show or feed GUID
  alone cannot identify an episode.

To search relays, choose **Check people I follow** or **Check all authors**
under the identifier you want to use. Relays see the whole displayed key,
which can include a URL in an episode GUID. Checking the current URL
separately never adds these keys. Conflicting declarations suppress the
affected search.

---

## 11. Glossary

- **Anchor** — a stored pointer from a claim/quote back to its passage.
- **Assessment** — your stance + labels on one claim (§5.1).
- **Attestation / origin key** — a source vouching for a claim; the
  origin key collapses reprints into one source (§5.3).
- **Audit** — an eight-dimension epistemic score of an article (§5.6).
- **Band** — the qualitative bucket a score falls in (Exemplary …
  Catastrophic).
- **Case** — an entity type that groups everything about one
  investigation; the unit the dossier assembles around.
- **`capture-url`** — the address an archive/mirror capture was fetched
  from, when it differs from the recovered original.
- **`link`** — a published tag naming one external link in the article
  (linkage, not endorsement).
- **Content hash (`x` tag)** — the canonical hash of an article body;
  ties judgments to exact text.
- **Convergence** — collapsing attestations by origin so reprints count
  once (§5.3).
- **Corpus synthesis / brief** — the optional LLM map/reduce over a case's
  member articles: a grounded, source-linked brief plus reviewable
  proposals (§9.5).
- **Counterfactual (structural)** — a "what depends on this claim" trace
  over a case, reported as counts, never a probability (§9.4).
- **Crux** — a claim attached to two hypotheses with opposing roles (§9.3).
- **Disposition** — how a jurisdiction reads a non-factual assertion
  (§5.8).
- **Dossier** — an entity's (or case's) provenance-pinned knowledge base,
  derived on read; every fact links back to a published claim.
- **Event-fact vs state-fact** — a dated act vs a standing condition
  (§5.4).
- **Firewall** — the rule that values/interpretations never get
  true/false verdicts (§5.4).
- **Follow / follow-list** — the researchers you track on the Network; an
  opt-in kind-3 mirror publishes the list (§10).
- **Forensic finding** — a named rhetorical maneuver bound to evidence,
  no score/intent (§5.7).
- **Hypothesis map** — competing answers to a case's scope question, with
  cruxes surfaced and no winner picked (§9.3).
- **Incorporation** — accepting another researcher's Network claim as a
  proposal, tagged with their key as provenance (§10).
- **Integrity finding** — a words-vs-deeds match on one entity (§5.5).
- **Jurisdiction** — a legal code, worldview, or author corpus you author
  for the lens (§5.8).
- **Knowability ceiling** — a cap on an audit score when the subject is
  inherently hard to know (§5.6).
- **Network** — the follows-based feed of other researchers' published
  work; pull-not-live, newest-first (§10).
- **`nsec` / `npub`** — your private / public NOSTR key. `nsec` never
  leaves the device.
- **Proposition** — a classified claim that can carry verdicts (§5.4).
- **Provenance chip** — how the content was extracted (§3.5).
- **Relationship** — a typed link between two claims (§5.2).
- **Stance** — the −2…+2 agree/disagree scale (§5.1).
- **Standard of proof** — the declared bar a verdict meets (§5.4).
- **Supersession** — a new verdict replacing a prior one, both retained
  (§5.4).
- **Verdict state** — established-true/false, contested, unresolved,
  insufficient-evidence (§5.4).

**Icon legend:** ⭐ key claim · 🔗 link · ⚖/⚖✓ assess · 🏛/🏛✓ adjudicate
· ⚠ contradiction/warning · 🌐 published/relay · 📋 local claim (factual)
· 👤 person · 🏢 organization · 📍 place · 🔷 thing · 🗂️ case · ➡️ causal
claim · ⚖️ evaluative claim · 🔮 predictive claim.

---

## 12. Troubleshooting

- **Capture is thin / wrong title / scrambled.** Check the provenance
  chip (§3.5) and the platform notes in [CAPTURE_GUIDE.md](CAPTURE_GUIDE.md).
  Social platforms need the right URL shape and the post fully loaded.
  The reader's "this capture looks thin" hint links to specifics.
- **Audit ran but the panel is empty / stuck on "Auditing…".** This was
  a known bug (a long single call lost to a service-worker restart) and
  is fixed: thorough runs are now per-dimension and resumable, quick runs
  time out and restore the button. If a thorough run is interrupted,
  reopen the capture and click **Thorough audit** again — it offers
  **Resume** and only the missing dimensions re-run. If the panel shows a
  draft note, that's paid-for work waiting to resume.
- **"Audit import failed".** The import firewall re-hashes and validates
  before storing — a mismatch means the audit scored different text than
  the current capture (usually an edit after the run). Re-run against the
  current text.
- **Nothing published / relay rejected.** Check **Settings → Relays**
  (enabled + writable), that your Active signing method is set, and the
  per-relay result in the publish toast. A relay may reject oversized
  events — link-heavy or evidence-heavy articles brush size limits first.
- **Archive capture keyed to the wrong URL.** If the original wasn't
  recovered the note says so and it keys to the fetched address (never a
  guess). Click **Set original URL…** on the note (or edit the URL field
  in the header) to re-key it yourself — claims, the local archive copy,
  and audits follow, and the alias is remembered so future captures
  through either address join the same work. If recovery produced a
  *wrong* original, that's a bug — the archive site likely changed its
  markup.
- **A feature's UI is missing.** It's probably flag-gated (§2.5) or needs
  the API key (audit/lens). The moral lens is partly console-driven
  today.
- **Lost data after a reset / new machine.** Restore from a full backup
  (§2.6): Settings → Advanced → Full backup → **Restore from
  backup…**. It replaces the current state with the file's contents.
  If you only have a signed-events bundle, your published events can
  be rebroadcast to relays and re-read via the portal, but local-only
  work (unpublished drafts, source bytes, audit records) only comes
  back from a full backup.

---

## Appendix: screenshot shot list

Numbered placeholders referenced above, with what to capture. Extension
pages (reader, portal, side panel, settings) are quick; live-site shots
need the named page.

| # | Page / state | Frame |
|---|---|---|
| 01 | `chrome://extensions` with Developer mode on, X-Ray loaded | The extension card + reload button |
| 02 | Settings → Signing, first run | The method picker + Active-method line |
| 03 | Settings → Relays | A few relay rows with read/write/enabled toggles |
| 04 | Settings → Advanced → LLM assist | The API-key field + model selector (key blurred) |
| 05 | Toolbar icon right-click menu | The context menu items |
| 06 | Reader with the archive/richer-version banner | The banner offering a better capture |
| 07 | Reader on an archive.ph capture | The "captured via … · original:" note under the byline |
| 08 | Reader, main view | The three tabs + a captured article |
| 09 | Reader, entity tagger open on a selection | The five entity-type buttons |
| 10 | Reader, claims bar with several claims | Rows showing ⭐/⚠/🌐 and the action buttons |
| 11 | Reader, thorough audit mid-run | The "⏳ Auditing N/8…" counter |
| 12 | Reader, publish flow | The per-relay results toast |
| 13 | Portal, a case dashboard | Shape-of-knowledge header + timeline + evidence table |
| 14 | Side panel, entity browser + network feed | The grouped feed (⚖/🏛) and entity list |

*(Live-site shots — 06, 07 — need a real archive/paywalled page. All
others are extension surfaces, ~30 min total.)*
