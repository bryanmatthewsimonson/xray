# <img src="icons/icon-48.png" width="36" height="36" alt=""> X-Ray

Capture articles, social posts, papers and transcripts as Markdown in Chrome
or Firefox. Keep the original wording alongside claims, compare sources,
organize a case and, when you choose, publish signed records to NOSTR.

[User guide](docs/USER_GUIDE.md) · [Capture tips](docs/CAPTURE_GUIDE.md) ·
[Documentation index](docs/README.md) · [Changes](CHANGELOG.md) ·
[Security](SECURITY.md)

## Status

**X-Ray 0.9.0** uses the identity selected in Signing for new publications.
Existing signed events and subject references stay intact. See the
[release notes](CHANGELOG.md) for recovery and compatibility, and
[project status](docs/STATUS.md) for verification gaps and cleanup priorities.

## What you can do

| Start here | What you can do |
|---|---|
| [Capture](docs/CAPTURE_GUIDE.md) | Save a web page, YouTube video transcript, social post, PDF or scholarly paper. Import a transcript, EPUB or list of URLs. Check provenance and compare versions. |
| [Reader](docs/USER_GUIDE.md#4-the-reader) | Edit Markdown, tag people and organizations, mark claims, attribute quotes, save questions and attach transcripts. Review optional classification, image descriptions and extraction proposals. |
| [Judgments](docs/USER_GUIDE.md#5-the-judgment-vocabulary) | Assess and connect claims, trace necessary premises, record evidence for and against a verdict, audit reporting or opinion, and document behavioral findings. |
| [Research Library](docs/USER_GUIDE.md#research-library) | Read signed editions or local captures, pin sources, compare claims and track decisions in a project brief. |
| [My Archive](docs/USER_GUIDE.md#7-the-portal-my-archive) | Filter records, inspect signed events, reconcile relay copies and run [Ask / Retrieve](docs/USER_GUIDE.md#ask--retrieve) over local evidence. |
| [Entity Browser](docs/USER_GUIDE.md#8-the-side-panel) and [cases](docs/USER_GUIDE.md#9-cases-the-investigation-workspace) | Resolve aliases, build dossiers, add sources to a case, map hypotheses, review a synthesis and export a case file. |
| [In-page context](docs/USER_GUIDE.md#in-page-and-youtube-notes) and [Network](docs/USER_GUIDE.md#10-the-network-following-other-researchers) | Annotate a passage or video timestamp, follow other researchers, and review their proposals before incorporating them. |
| [Publishing](docs/USER_GUIDE.md#6-publishing) and [sync](docs/USER_GUIDE.md#sync-and-recovery) | Publish articles and selected records, archive media on Blossom, move signed events between relays, or sync an encrypted Cloud Vault. |

## Install

**The manifest loads `dist/*.bundle.js`, and `dist/` is not in the
repo** — it is a build output. A fresh clone will not load until you
build it. Pick whichever path fits you.

### Option A — the packaged `.zip` (no toolchain)

1. Download the extension ZIP asset
   from the
   [latest release](https://github.com/bryanmatthewsimonson/xray/releases)
   and unzip it. The zip is built by CI and already contains `dist/`.
2. Chrome / Chromium / Brave / Edge: open `chrome://extensions`, enable
   **Developer mode**, click **Load unpacked**, select the unzipped
   folder (the one holding `manifest.json`).
3. Firefox: open `about:debugging#/runtime/this-firefox` → **Load
   Temporary Add-on…** → pick `manifest.json`. Firefox 128+ only, and
   it unloads temporary add-ons on restart.

### Option B — build the current source

Requires [Node.js](https://nodejs.org/) 22 or newer.

```sh
git clone https://github.com/bryanmatthewsimonson/xray.git
cd xray
npm ci
npm run build
```

Then load the clone exactly as in Option A step 2 or 3 — select the
repo root, which holds `manifest.json`.

To pick up source changes: `npm run build` (or `npm run watch`), click
the reload icon on the X-Ray card, **and** reload any tab you're testing
in — content scripts don't re-inject on extension reload.

For a persistent Firefox install, package and sign via
[`web-ext sign`](https://extensionworkshop.com/documentation/develop/web-ext-command-reference/).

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

## First capture

1. Pin the purple X-Ray icon. For local casework choose **Research &
   Publish → Private Local / Cloud Vault Only** and save the profile.
2. If you set up a Local identity, back up the key privately. A **full
   backup contains private keys**. Keep it offline.
3. Open a public article and click X-Ray or press **Ctrl+Shift+X**
   (**Command+Shift+X** on macOS). Check the title, author, URL and body
   in Reader. Select a sentence and choose **Add as claim**.
4. Right-click X-Ray → **Open Research Library → On this device** to
   find the local capture. Publishing is optional. Before choosing
   **Publish**, review the content, signer, enabled write relays and
   [disclosures](docs/USER_GUIDE.md#6-publishing).

Right-click the icon for My Archive, the Entity Browser and Settings.
For imports, open **My Archive → Add ▾**. **Settings → User guide** opens the walkthrough on GitHub.

### Optional services

- **Transcription** — import existing text for free. For public direct
  media files, AssemblyAI or Deepgram can fetch the URL themselves.
  The [on-demand companion](companion/transcriber/README.md#on-demand-setup) handles yt-dlp
  downloads, local WhisperX or cloud audio uploads, and prepares large
  media for Blossom. See [engine selection](docs/USER_GUIDE.md#27-transcription).
- **Research assistance** — keyword retrieval works without an API key.
  Optional services include Anthropic, OpenAI, Google Gemini, TypeSafe Jev,
  SponsorBlock and a local LM Studio endpoint. Review the [data each
  feature sends](docs/USER_GUIDE.md#24-models-and-data-sharing) before use.
- **Storage** — one local archive spans cases and signing profiles.
  [File backups](docs/USER_GUIDE.md#26-backups), encrypted Cloud Vault,
  public relay sync and public media uploads have different recovery and
  privacy properties. Keep an independent copy of the primary key.

## Tools and integrations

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

## Layout

ES modules bundled by esbuild into **twelve bundles** — one per entry point
(`npm run build` produces `dist/*.bundle.js`, which the manifest and HTML
shells load; there is no transpile step). The build also copies pdf.js
runtime assets (cmaps / standard fonts / wasm / ICC profiles) into `dist/`.

```
.
├── manifest.json                  MV3 manifest (Chrome + Firefox)
├── icons/                         16 / 48 / 128 px
├── rules/
│   └── csp-strip.json             disabled legacy YouTube header rules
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
│   │                              findings bars, audit and quote panels,
│   │                              pdf.js capture engine + worker)
│   ├── options/                   single settings hub (Relays /
│   │                              Signing / Advanced)
│   ├── sidepanel/                 entity browser + per-entity dossier
│   ├── library/                   Research Library, comparisons, project briefs
│   ├── portal/                    My Archive, cases, retrieval, imports and sync
│   ├── overlay/                   isolated page and YouTube context frame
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
│       ├── local-key-manager.js   derived per-entity keypair registry
│       ├── entity-{model,sync,dossier,page}.js   entities, NIP-78 sync,
│       │                          dossiers + grounded entity pages
│       ├── case-{dossier,graph,membership,synthesis,export}.js  cases
│       ├── hypothesis-*.js / case-counterfactual.js   case analysis
│       ├── url-import.js          batch URL-list import
│       ├── {follow,network}-*.js / incorporation.js   the network layer
│       ├── rag/                   indexing, retrieval and grounded answers
│       ├── vault-sync.js          encrypted sync and restore
│       ├── archive-cache.js       IndexedDB cache + paywall reconstruction
│       ├── llm-*.js / lens-*.js / *-modal.js   LLM assist + authoring UI
│       └── platforms/             substack, youtube (+ comments), twitter,
│                                  facebook, instagram, tiktok, arxiv, pmc,
│                                  scholar-meta, comment-extractor, …
└── tests/                         node --test suite
```

## Permissions

- `nativeMessaging` (optional) — launch the optional companion on demand.
- `alarms` — scheduled Cloud Vault checks and pending sync work.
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
- `api.anthropic.com`, `api.openai.com`, `generativelanguage.googleapis.com`,
  `api.typesafe.ai` and `sponsor.ajay.app` — model requests, embeddings,
  classification, reranking and sponsor-segment lookup when configured.
- `http://127.0.0.1/*`, `http://localhost/*` host permissions — reach
  services on your own machine: the opt-in local transcription
  companion (`companion/transcriber/`) and a local LM Studio server.
- `https://api.assemblyai.com/*`, `https://api.deepgram.com/*` host
  permissions — opt-in direct cloud transcription (flag
  `directCloudTranscription`, default off) sends the media URL to the
  provider you choose, with **your own** key; the provider fetches the
  audio.

## Development notes

See [Contributing](CONTRIBUTING.md) for setup and CI checks,
[the smoke test](docs/SMOKE_TEST.md) for browser walks, and
[the protocol draft](docs/NIP_DRAFT.md) for NOSTR event formats.
[The journal](docs/JOURNAL.md) records design decisions and fixes.

- **Build:** `npm ci`, then `npm run build` to produce
  `dist/*.bundle.js` and `dist/*.bundle.js.map`. esbuild handles all
  bundling; no transpile step. `npm run watch` for incremental.
- **Tests:** `npm test` runs `node --test tests/*.test.mjs` — covering crypto, event-builder, every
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
- **Storage:** extension local storage holds settings, identities and
  authored records. IndexedDB holds captures, source files, audits,
  signed events and rebuildable indexes.

## Related

- **[`nostr-article-capture`](https://github.com/bryanmatthewsimonson/nostr-article-capture)**
  — the legacy userscript X-Ray was ported from.

## License

MIT — see `LICENSE`.
