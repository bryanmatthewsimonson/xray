# X-Ray — NOSTR URL Metadata & Article Capture

Chrome / Firefox WebExtension that captures the page you're looking at —
articles, Substack posts, YouTube videos with transcripts, tweets,
social-media posts on Facebook / Instagram / TikTok, PDFs, academic
papers (arXiv / PubMed Central), podcast transcripts, and EPUB books —
as Markdown, and publishes it to NOSTR as long-form (`kind: 30023`) and
structured-claim events. It then lets you **structure and judge** what
you captured — entities, claims, assessments, epistemic audits, truth
verdicts — and organize it into **cases** you can analyze and share.
Built as a native MV3 WebExtension; ships its own NOSTR crypto
(secp256k1 / BIP-340 / bech32 / NIP-44 v2) and signs locally by default.

*"X-Ray" — because it lets you see through a page to what the network
has already said about it.*

Building an independent client? The [protocol SDK](packages/core/README.md)
provides the same URL identity, anchor resolution, research event formats
and verified discovery in a standalone ESM package. Use the
[cross-language conformance kit](conformance/README.md) to test a port
against the same URLs, hashes, anchors and signed events.

For a smaller starting point, choose one [modular Nostr draft](docs/nips/README.md)
and [compare the JavaScript and Go readers](conformance/README.md#read-one-draft)
on a signed bundle. Each draft lists its supported records and examples.

For local research assistants and terminal use, the [MCP server and CLI](packages/mcp/README.md)
read signed bundles or selected relays. The offline example includes a
source snapshot, a contradiction and competing verdicts.

Run the [self-hosted graph indexer](packages/indexer/README.md) to serve
signed research over Nostr and HTTP. Try the same example on loopback, or
build a standalone executable or Docker image for a mirror you control.
For optional discovery beyond your Circle, [configure a signed offline
download or a four-digit hash lookup](packages/indexer/README.md#browser-discovery).
The toolbar can suggest pages to check before you send a URL.

Try the [Science Integrity and Primary-Source Filing bridges](packages/bridges/README.md)
with `npm run smoke:bridges`. Readers can inspect signed community packs in
**Settings → Advanced** and choose individual automated feeds. Operators
can build notices offline and review each release before publishing.

Use [X-Ray Workflows](packages/workflows/README.md) to publish selected
passages from Obsidian, Logseq or Zotero, import signed citations and embed
timestamped source cards. Run `npm run workflows` for the local review page
or `npm run smoke:workflows` for a demo with fixture keys and a local relay.
Run `npm run field:workflows` for the [client compatibility checks](tools/field/README.md)
and a local report of observations in installed apps.

Use [Right of reply](docs/USER_GUIDE.md#right-of-reply) in the Library
or Workflows to check a signed finding, publish an evidence-bound
challenge or withdraw your own filing. Try `npm run smoke:replies` locally.

## Status

**v0.9.0** uses the identity selected in Signing for new publications.
Existing signed events and subject references stay intact. See the
[release notes](CHANGELOG.md) for archive recovery and compatibility.
Parity with the v4.2 userscript is long past; the project now spans the
full **capture → structure → judge → publish** arc, plus a case
workspace, a follow-based network layer, and corpus-intake automation.
Highlights beyond capture parity:

- **Claims & assessments (Phases 10–11).** Atomized claim events
  (`kind 30040`), typed claim↔claim relationships (`kind 30055`), and
  personal assessments (`kind 30054` — graded stance + issue labels):
  opinions to debate, never automated truth verdicts.
- **"My Archive" portal (Phase 12).** A full-tab, read-mostly view of
  everything you've published, reconciled against relays, with faceted
  filters and per-case dashboards.
- **Epistemic audits (Phase 13).** An eight-dimension audit of an
  article's journalistic quality (`kind 30056`–`30061`), governed by a
  normative constitution ([`docs/PHILOSOPHY.md`](docs/PHILOSOPHY.md)):
  evidence-bound, calibrated, code-computed aggregates with a knowability
  ceiling — never naked scores.
- **Forensic findings (Phase 14).** A behavioral-pattern layer
  (`kind 30062`) that names structural *maneuvers* with a required
  counter-read and quoted evidence — structure, never a verdict on intent.
- **LLM assist (Phase 14.5, opt-in).** A user-invoked **Suggest** pass
  proposes capture artifacts for review, and an in-extension **epistemic
  auditor** runs the audit (**Quick** single-shot or **Thorough**
  per-module). Every LLM feature needs both its feature flag **and** your
  own Anthropic key; nothing auto-saves or auto-publishes.
- **Truth adjudication (Phase 15).** Per-proposition verdicts on a
  declared standard of proof (`kind 30063`) and words-vs-deeds integrity
  findings (`kind 30064`).
- **Moral lens (Phase 16).** Per-jurisdiction perspectival readings of
  normative / evaluative / framing assertions — a derived view only, no
  wire kind.
- **Complex content (Phase 18).** Tables and math, scholarly metadata,
  and PDF routing with pdf.js text + figure extraction.
- **Entity dossiers & Entity Pages (Phase 19, reworked 2026-07-20).**
  A claims-first dossier per entity, and a grounded **entity page** —
  Wikipedia-like prose synthesized from the captured corpus, every
  citation a verbatim machine-checked quote, disagreement side by side,
  human-reviewed, publishable as a user-signed replaceable article.
  (The earlier typed fact layer and its `kind 30067` fact sheet were
  retired as too stringent to be useful — the claim is the fact.)
- **Cases (Phase 20).** Group captures into an investigation workspace,
  see the corpus as a dossier and graph, and run an optional LLM
  **corpus synthesis** brief over all member articles.
- **One signing identity per release.** The researcher selected under
  Settings → Signing signs every new event. Existing subject references
  and earlier signed work keep their original keys.
- **The Network client (Phase 25).** A standalone "truth-seeker" surface:
  follow researchers by npub, pull their published work newest-first, and
  incorporate others' claims **as proposals** on your own terms — plus an
  opt-in NIP-02 follow-list mirror (`kind 3`).
- **Corpus analysis, deepened (Phase 26).** Per-case **hypothesis maps**
  (competing answers, cruxes surfaced, no winner picked) and **structural
  counterfactuals** ("what depends on this claim") — both local-only, no
  scores, no wire kind.
- **Capture automation & hardening (Phase 27).** A flag-gated
  `#xray:capture` URL marker a driving agent can navigate to, plus EPUB
  book import, scholarly-reference / full-text enrichment (PMC, ar5iv,
  Crossref), corpus-synthesis v2, and selectable LLM models (Fable 5 /
  Sonnet 5 / Opus).
- **Corpus intake automation (Phase 28).** Batch-import a whole URL
  list (a pasted worksheet) into your archive and a case in one pass,
  optionally seed each page with parked LLM suggestions to review later,
  and get cross-article claim-link suggestions between sources — every
  suggestion still human-accepted.
- **Corpus-level analysis passes (post-28).** Run the epistemic audit
  and the forensic (behavioral) pass across a whole case from its
  dashboard — per-article findings joined back to claims, distributions
  never fused into a score — plus an opt-in per-capture **pre-analyze**
  prepay so later corpus runs start from a warm cache.

The extension still captures across every shipped platform handler,
publishes end-to-end, syncs entity data across devices (`kind 30078`),
and reconstructs paywalled content from cached or relay copies. For the
full wire format, see [`docs/NIP_DRAFT.md`](docs/NIP_DRAFT.md).

The [**roadmap**](docs/ROADMAP.md) tracks per-phase scope; the
[**user guide**](docs/USER_GUIDE.md) is a complete feature-by-feature
walkthrough. The [**engineering journal**](docs/JOURNAL.md) logs
significant bugs, design decisions, and external-platform changes — worth
a skim when a capture target breaks. Before any release tag (or after a
cross-cutting refactor), run the [**smoke test**](docs/SMOKE_TEST.md) — a
manual checklist that exercises every shipped surface.

## Features

- **Reader-mode article extraction** — Mozilla Readability + Turndown
  produces clean markdown from article-shaped pages.
- **Long-form publishing** — articles land as NIP-23 (`kind: 30023`)
  events with a rich tag set (`title`, `author`, `published_at`,
  `summary`, `image`, `word_count`, `lang`, `t` topic tags, etc.).
- **Substack handler** — paywalled-body unlock when the user is signed
  in, rich author / publication metadata, comment tree captured as
  opt-in `kind 30041` events with proper reply-to threading.
- **YouTube handler** — `ytInitialPlayerResponse`-derived metadata,
  origin + user-language transcripts (human and auto-generated),
  clickable `&t=Ns` timestamps on every transcript paragraph, video-
  shaped reader layout, rich structured event tags (`video_id`,
  `channel_id`, `duration`, `category`, `view_count`,
  `origin_language`, `transcript_lang`, …). Shorts supported.
- **Twitter / X handler** — focal-tweet detection, multi-tweet thread
  capture by the same author, replies captured as comments.
- **Generic comment extractor** — heuristic walker for WordPress and
  other native-comment platforms; cross-origin Disqus iframes flagged
  as captured-but-not-included.
- **Facebook / Instagram / TikTok handlers** — anti-obfuscation stack
  (MAIN-world `fetch`/XHR interception, scoped DOM scraping, HTML
  snapshot + element-cropped screenshot evidence). Recognizes every
  Facebook post URL shape, Instagram posts/reels/IGTV, TikTok video
  URLs.
- **PDFs & academic papers** — in-page PDF capture with page-anchored
  provenance (pdf.js text + figure extraction), plus scholarly-metadata
  enrichment for arXiv and PubMed Central (PMC).
- **Podcast transcripts, EPUB books & batch URL import** — import a
  transcript (URL-first, or paste / upload), an entire EPUB (one capture
  per chapter, grouped under a book entity), or a whole pasted URL list
  in one pass. All become markdown-canonical captures.
- **Entity system** — tag people, organizations, places, things and cases.
  Each has a stable public reference. Researchers describe them with
  `kind 30071` records. Aliases and identifiers connect dossiers, articles,
  claims and evidence. New entities need no private keys.
- **Claims, assessments & relationships** — structured claim events
  (`kind 30040`), entity↔article relationships (`kind 32125`), and typed
  claim↔claim links + personal assessments (`kind 30055` / `30054`). The
  old evidence `kind 30043` is retired. Stances and labels are opinions to
  debate, never automated verdicts.
- **Epistemic audits** — an eight-dimension journalistic-quality audit
  (`kind 30056`–`30061`) governed by [`docs/PHILOSOPHY.md`](docs/PHILOSOPHY.md);
  import a scorer-CLI JSON or run it in-extension (see LLM assist).
  Aggregates are computed in code with a knowability ceiling; a score
  never shows without its confidence.
- **Forensic findings** — a behavioral-pattern layer (`kind 30062`) that
  names structural maneuvers with a required counter-read and quoted
  evidence — structure, not a verdict on intent.
- **Truth adjudication** — per-proposition verdicts on a declared
  standard of proof (`kind 30063`), each carrying two-sided verbatim
  evidence, plus words-vs-deeds integrity findings (`kind 30064`).
  Descriptive, append-only, publish-gated.
- **Moral lens** — per-jurisdiction perspectival readings of normative /
  evaluative / framing assertions, grounded in each jurisdiction's own
  corpus. A derived view only — no wire kind, nothing published.
- **Entity dossiers & pages** — a claims-first dossier per entity
  (identity, content, judgment distributions, relationships), and a
  grounded **entity page** synthesized from the corpus: cited prose
  sections, a key-facts box that is a curated list of claims (the quote
  is the verification), disputes side by side, honest gaps — reviewed by
  you, published as a user-signed replaceable `kind 30023`.
- **Cases & corpus synthesis** — group captures into an investigation
  workspace with a derived dossier and ego-graph; an optional, flag-gated
  LLM pass produces a grounded, source-linked brief over all member
  articles (and standalone cross-article claim-link suggestions),
  publishable as `kind 30023` + `kind 30068`.
- **Hypothesis maps & structural counterfactuals** — per-case competing
  answers with cruxes surfaced (no winner picked), and a "what depends on
  this claim" trace over the case graph. Both local-only, no scores.
- **Network client** — follow researchers by npub, pull their published
  work newest-first, and incorporate their claims as reviewable
  proposals; opt-in NIP-02 follow-list mirror (`kind 3`).
- **"My Archive" portal** — a full-tab, read-mostly view of everything
  you've published, reconciled against relays, with faceted filters and
  per-case dashboards.
- **LLM assist (opt-in)** — a **Suggest** pass extracts entities and
  claims from each capture (extraction only — judgment lives in the
  corpus-level passes: cross-article links, corpus audit, forensic pass,
  entity audit, entity page), and an **in-extension auditor**
  (Quick / Thorough) runs the audit. Everything requires the `llmAssist`
  flag **and** your own Anthropic key; every result is a draft you
  review, and nothing auto-saves or publishes.
- **Entity sync across devices** — NIP-78 (`kind 30078`) with NIP-44 v2
  encrypt-to-self.
- **Archive reader** — IndexedDB cache + paywall detection +
  relay-backed reconstruction; surfaces a richer cached/published copy
  when the live page is paywalled or stripped.
- **Three signing methods, local by default**:
  - **Local** — keypair stored in `chrome.storage.local`; signs
    in-browser via BIP-340 Schnorr. *(Default for new users.)*
  - **NIP-07** — sign through an installed browser extension (nos2x,
    Alby, nostr-connect, …).
  - **NSecBunker** — remote signing over WebSocket with the selected identity.
- **Background service-worker relay pool** — WebSockets survive tab
  navigation and aren't subject to page CSP.
- **Real NOSTR crypto** — secp256k1 / BIP-340 / bech32 / NIP-44 v2,
  unit-tested against the BIP-340 vectors.

## Read a shared link in your browser

[X-Ray Web Lens](web-lens/README.md) opens public research links without an extension or account. It checks signatures in the browser and shows sources and disagreements together. You can host the viewer on a static HTTPS site. See [sharing and publishing](docs/USER_GUIDE.md#6-publishing) for the extension controls.

## Install

**The manifest loads `dist/*.bundle.js`, and `dist/` is not in the
repo** — it is a build output. A fresh clone will not load until you
build it. Pick whichever path fits you.

### Option A — the packaged `.zip` (no toolchain)

1. Download `x-ray_nostr_url_metadata_article_capture-<version>.zip`
   from the
   [latest release](https://github.com/bryanmatthewsimonson/xray/releases)
   and unzip it. The zip is built by CI and already contains `dist/`.
2. Chrome / Chromium / Brave / Edge: open `chrome://extensions`, enable
   **Developer mode**, click **Load unpacked**, select the unzipped
   folder (the one holding `manifest.json`).
3. Firefox: open `about:debugging#/runtime/this-firefox` → **Load
   Temporary Add-on…** → pick `manifest.json`. Firefox 128+ only, and
   it unloads temporary add-ons on restart.

### Option B — from source (needed to develop, or to run the transcriber)

Requires [Node.js](https://nodejs.org/) 22 or newer.

```sh
git clone https://github.com/bryanmatthewsimonson/xray.git
cd xray
npm install
npm run build
```

Then load the clone exactly as in Option A step 2 or 3 — select the
repo root, which holds `manifest.json`.

To pick up source changes: `npm run build` (or `npm run watch`), click
the reload icon on the X-Ray card, **and** reload any tab you're testing
in — content scripts don't re-inject on extension reload.

For a persistent Firefox install, package and sign via
[`web-ext sign`](https://extensionworkshop.com/documentation/develop/web-ext-command-reference/).

### Optional X-Ray companion

Install the [companion](companion/transcriber/README.md#on-demand-setup)
once for full YouTube archives to Blossom and companion-routed AssemblyAI
or Deepgram transcription. **Settings → Advanced → Transcription** shows
the browser-specific command and the optional on-demand startup switch.
The browser launches the companion for work and closes it when idle.
Add `--local` only for WhisperX and speaker diarization on your machine.
Existing manual HTTP setups still work. Republishing a capture with its
existing transcript and media references works without the companion.

## First-run setup

A new install opens **Settings → Setup**. Updates keep existing settings.

- **Read & Verify** is selected first. Choose **Use Reader mode** for
  highlights and local page matching. No signing key is needed. Paste a
  trusted Follow Pack and choose **Follow & sync** to see those authors’
  work. **Check network** sends the page address to relays on request.
- **Research & Publish** starts with **Private Local / Cloud Vault Only**.
  Capture pages with the toolbar button and organize them in Research
  Library. To publish, choose **Share Research Publicly** or **Custom
  (Advanced)** and save. [Review the disclosure scope](docs/USER_GUIDE.md#21-install-and-load)
  before enabling a public profile.

For local signing, open **Settings → Signing → New identity…**, enter a
label and choose **Generate & switch**. You can also use **Import nsec…**,
NIP-07 or NSecBunker. You can capture and read without a signing key.

## Usage

> **New to X-Ray?** The [**user guide**](docs/USER_GUIDE.md) is a
> complete, feature-by-feature walkthrough — setup, capturing, the
> reader, and the full judgment vocabulary (what "state fact" vs "event
> fact" means, the verdict states, the audit dimensions, the moral
> lens) with concrete examples.

- **Click the toolbar icon** to capture the active tab and open it in
  the **reader** — where you preview the article (Readable / Markdown),
  tag entities, mark claims, and publish. On `chrome://`, `file://`, or
  extension pages where the content script can't run, the click opens
  **Settings** instead.
- **`Cmd/Ctrl + Shift + X`** captures from the keyboard.
- **Right-click** a page (or the toolbar icon) → **Capture this page
  with X-Ray** does the same. The toolbar icon's right-click menu also
  opens: Entity Browser, My Archive, "Open a PDF by URL…", Settings…, and
  Capture tips (plus the Network page when its flag is on).
- **Per-platform capture instructions** — Facebook, Instagram, and
  TikTok have URL-shape and timing requirements; see the
  [capture guide](docs/CAPTURE_GUIDE.md).

## Settings

Open via the toolbar icon's right-click → **Settings…**, the reader's
header, or `chrome://extensions` → X-Ray → **Details** →
**Extension options**.

Settings has four tabs.

- **Setup** — choose Reader or Investigator and set the sharing profile.
- **Relays** — per-relay rows (URL, read, write, enabled). Disabled
  relays are skipped entirely; the reader's publish-time picker shows
  only enabled+writable relays. The structured shape is persisted as
  `preferences.relays`; `preferences.default_relays` (URL list) is
  auto-synced for back-compat.
- **Signing** — choose Local / NIP-07 / NSecBunker. Local panel:
  New identity… / Import nsec… / Show nsec… / Review public references… / Review saved matches… / Reprocess archive…
  NIP-07 panel: detection
  status. NSecBunker panel: URL + Test connection. An always-visible
  *Active method* line shows the chosen method and current npub.
- **Advanced** — a **Reader** group (archive banner sensitivity) and a
  **Power user** group (debug logging plus engine-tuning overrides for
  article cache enabled/budget, min content length, and max claim
  length), then a Danger zone (clear all storage).

Quick-action buttons in the Options header (Capture Page, Entity
Browser, Capture tips) cover the jump-to-other-surfaces actions
without needing a separate popup.

## Layout

ES modules bundled by esbuild into **ten bundles** — one per entry point
(`npm run build` produces `dist/*.bundle.js`, which the manifest and HTML
shells load; there is no transpile step). The build also copies pdf.js
runtime assets (cmaps / standard fonts / wasm) into `dist/`.

```
.
├── manifest.json                  MV3 manifest (Chrome + Firefox)
├── icons/                         16 / 48 / 128 px
├── rules/
│   └── csp-strip.json             disabled YouTube-only header rules
├── esbuild.config.mjs             bundle entry points → dist/
├── src/
│   ├── background/index.js        SW: context menus, action click,
│   │                              message routing, relay pool, youtube
│   │                              transcript fetch, screenshot capture
│   ├── page/
│   │   ├── nip07-bridge.js        MAIN world (unbundled): window.nostr
│   │   │                          via postMessage envelope
│   │   └── api-interceptor.js     MAIN world: fetch/XHR hook for GraphQL
│   │                              response capture (FB / IG / YouTube)
│   ├── content/                   bootstrap + capture pipeline
│   │                              (openReader) + NIP-07 client + toast
│   ├── reader/                    reader page (Reader / Markdown /
│   │                              Preview, publish flow, claims &
│   │                              findings bars, audit / lens sections,
│   │                              pdf.js capture engine + worker)
│   ├── options/                   single settings hub (Relays /
│   │                              Signing / Advanced)
│   ├── sidepanel/                 entity browser + per-entity dossier
│   ├── portal/                    "My Archive" — reconciled published
│   │                              corpus, case dashboards, imports
│   ├── network/                   the Network client (Feed / Queue /
│   │                              Follows), flag-gated
│   └── shared/                    the pure-ish modules imported by the
│       │                          bundles above. Highlights:
│       ├── crypto.js              secp256k1 / BIP-340 / bech32 / NIP-44 v2
│       ├── signer.js              unified Local / NIP-07 / NSecBunker
│       ├── storage.js             chrome.storage wrapper (source of truth)
│       ├── content-{detector,extractor}.js   platform detection +
│       │                          Readability / Turndown → Markdown
│       ├── event-builder.js       NIP-23 / 30040 / 30041 / 32125 builders
│       │                          (+ metadata/, audit/, truth-builders.js,
│       │                          forensic-*, entity-*, corpus-publish.js,
│       │                          follow-publish.js for the other kinds)
│       ├── local-key-manager.js   archived subject references and storage locks
│       ├── entity-{model,sync,dossier,page}.js   entities, NIP-78 sync,
│       │                          dossiers + grounded entity pages
│       ├── case-{dossier,graph,membership,synthesis,export}.js  cases
│       ├── hypothesis-*.js / case-counterfactual.js   Phase 26 analysis
│       ├── url-import.js          Phase 28 batch URL-list import
│       ├── {follow,network}-*.js / incorporation.js   the network layer
│       ├── archive-cache.js       IndexedDB cache + paywall reconstruction
│       ├── llm-*.js / lens-*.js / *-modal.js   LLM assist + authoring UI
│       └── platforms/             substack, youtube (+ comments), twitter,
│                                  facebook, instagram, tiktok, arxiv, pmc,
│                                  scholar-meta, comment-extractor, …
└── tests/                         node --test suite
```

## Permissions

- `storage` — persist preferences, entities, keypair registry, primary
  identity.
- `unlimitedStorage` — let the IndexedDB archive keep every capture
  instead of running into the browser's default quota.
- `notifications` — surface publish results as native notifications.
- `scripting`, `activeTab` — forward action / context-menu commands to
  the content script; run the YouTube transcript fetch in the page's
  main world.
- `contextMenus` — shortcuts on the toolbar icon's right-click menu.
- `sidePanel` — entity-browser side panel.
- `declarativeNetRequest` — the legacy YouTube header rules are disabled.
  X-Ray leaves page CSP in place.
- `<all_urls>` host permission — read the current page, query NOSTR
  relays over WebSocket, fetch titles for related-link submissions, and
  batch-import a pasted URL list.
- `https://api.anthropic.com/*` host permission — the opt-in LLM-assist
  features (Suggest, epistemic auditor, moral lens, corpus synthesis)
  call the Anthropic API with **your own** key; X-Ray never proxies.
- `nativeMessaging` (optional) — start the installed companion on demand
  and exchange job requests and results.
- `http://127.0.0.1/*`, `http://localhost/*` host permissions — reach
  services on your own machine: the opt-in local transcription
  companion (`companion/transcriber/`) and a local LM Studio server.
- `https://api.assemblyai.com/*`, `https://api.deepgram.com/*` host
  permissions — opt-in direct cloud transcription (flag
  `directCloudTranscription`, default off) sends the media URL to the
  provider you choose, with **your own** key; the provider fetches the
  audio.

## Development notes

- **Build:** `npm install`, then `npm run build` to produce
  `dist/*.bundle.js` and `dist/*.bundle.js.map`. esbuild handles all
  bundling; no transpile step. `npm run watch` for incremental.
- **Tests:** `npm test` runs `node --test tests/*.test.mjs` — more
  than 3,000 tests in more than 200 files (it prints the exact count),
  covering crypto, event-builder, every
  platform handler, entity sync/identity, claim model, archive cache, the
  Signer façade, the URL normalizer, and the assessment / audit /
  forensic / truth-adjudication / moral-lens / case / network model and
  wire layers.
- **MAIN-world bridge** — `src/page/nip07-bridge.js` is injected into
  the page's main world (`content_scripts[0].world: "MAIN"` in the
  manifest) and exposes `window.nostr` to the extension via tagged
  `window.postMessage` envelopes.
- **API interception** — `src/page/api-interceptor.js` runs in the
  page's main world on Facebook / Instagram / YouTube and posts captured
  GraphQL responses to the content script (`api-hook-buffer.js`).
- **Session handoff** — the capture pipeline (toolbar/keyboard/menu
  trigger) stashes the
  extracted article in `chrome.storage.session` keyed by a UUID, then
  opens the reader with `?id=<uuid>`. The reader's publish flow
  routes signing back through the source tab when NIP-07 is the
  active method, so the user's signer extension approves in-context.
- **Storage:** `chrome.storage.local` is the canonical source of
  truth.

## Related

- **[`nostr-article-capture`](https://github.com/bryanmatthewsimonson/nostr-article-capture)**
  — the legacy userscript X-Ray was ported from.

## License

MIT — see `LICENSE`.
