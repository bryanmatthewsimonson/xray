# Strategy & Long-Term Plan: Making X-Ray Data Sharing Ubiquitous on Nostr

> **Implementation update, 2026-12-29.** [Single-signer publishing](ENTITY_IDENTITY_DESIGN.md)
> preserves author-scoped retrieval for Follow Packs, Circle Sync and signed
> event exports. Lens and graph clients can keep joining 30071 descriptions,
> 32125 relationships and 32126 accounts by subject reference or external ID.
> Entity profiles and key manifests are historical. Each collaborator can
> assert their own links without taking custody of another subject's keys.

> **Status:** strategy & roadmap proposal (2026-12-25) — **non-normative**
> ([CONSTITUTION.md](CONSTITUTION.md) Art. 2). This document inspires proposals
> and tracks execution priorities; it does not license features or amend
> governing law ([CONSTITUTION.md](CONSTITUTION.md),
> [PHILOSOPHY.md](PHILOSOPHY.md)). Every wire or behavioral change it proposes
> still goes through its own design/PR review and constitutional guard checks.
>
> **Grounded in:** `bryanmatthewsimonson/xray` (`main` @ `e29654e`, Dec 2026) ·
> [CONSTITUTION.md](CONSTITUTION.md) ·
> [KNOWLEDGE_SHARING_DESIGN.md](KNOWLEDGE_SHARING_DESIGN.md) ·
> [NIP_DRAFT.md](NIP_DRAFT.md) · [VISION.md](VISION.md) ·
> [THREAT_MODEL.md](THREAT_MODEL.md)

---

## Executive Thesis

**X-Ray already ships ~70% of the Nostr protocol substrate required for
URL-anchored knowledge sharing**—and in several critical areas (browse-time
privacy, verbatim grounding, content-addressed immutability, Blossom media
archiving, and anti-censorship/no-fused-consensus safeguards), X-Ray's real
architecture is *significantly ahead* of generic Nostr fact-checking proposals.

The real barrier to ubiquity is **not** inventing a new Nostr protocol from
scratch. Ubiquity fails when **receiving and reusing work requires installing a
power-user extension, flipping feature flags, and understanding Nostr**.

To make sharing X-Ray data ubiquitous (*"high value at N=1, exponential value
thereafter; dead-simple, Apple-quality; NOSTR stays invisible"* —
[VISION.md](VISION.md)), execution must combine **four interlocking pillars**:

1. **Zero-Friction Sharing & Consumption (The Virality Wedge):** Instant
   zero-install web share links, a 60-second Reader-first browser store install
   with one-click Follow Packs, and an AI-agent MCP/CLI connector.
2. **Protocol Convergence Without a Central Authority:** Closing the remaining
   NIP-73, external-ID (`wikidata:Q…`, `doi:…`), and cross-URL claim-equivalence
   gaps while strictly honoring [CONSTITUTION.md](CONSTITUTION.md).
3. **Privacy-Safe Scale & Verifiable Indexing:** K-anonymous hash-prefix /
   Bloom-filter open-web discovery plus self-hostable graph indexers that return
   **raw signed Nostr events**, never computed authority.
4. **Ecosystem Adoption & Solving Cold-Start:** Extracting X-Ray's already-pure
   modules into a zero-dependency `@xray-protocol/core` SDK + cross-language
   test vectors, publishing clean composable NIPs, and launching opt-in
   attributed data bridges (scientific retractions, primary-source linkers,
   public `ClaimReview` feeds) so Day-1 browsing lights up immediately.

---

## 1. Reality Check: Protocol Proposals vs. What X-Ray Already Built

Before building anything new, we map standard Nostr convergence mechanisms
directly against the live codebase—separating **already solved**, **genuine
remaining gaps**, and **traps that would break X-Ray's invariants**.

| Topic | Generic Nostr Proposal | What X-Ray Already Ships | Genuine Remaining Gap |
|---|---|---|---|
| **URL Normalization** | Lowercase host, strip tracking params, sort query, strip `www.`, force `https://`, strip fragments | [`normalize()`](../src/shared/metadata/url-normalizer.js#L99-L177), mirror recovery in [url-identity.js](../src/shared/url-identity.js), YouTube + multi-candidate lookup in [`canonicalUrlCandidates()`](../src/shared/context/anchor-resolve.js#L83-L102) | `30023` [`generateDTag`](../src/shared/event-builder.js#L653-L656) & `30040` [`generateClaimId`](../src/shared/claim-model.js#L67-L71) still hash raw unnormalized URLs; no standalone cross-language test-vector package yet |
| **NIP-73 `i`/`k` Tagging** | Tag every web event with `["i", "<url>"]` and `["k", "web"]` | Emitted on `30054`, `30055`, `30056–30059`, `30062`, `30063`, `30064`, `30072`, `30073` ([builders.js](../src/shared/metadata/builders.js), [atom-builders.js](../src/shared/atom-builders.js)) | **Missing on `30023` (articles) and `30040` (claims).** Also `30072`/`30073` are not yet in `HOP1_URL_KINDS` ([relay-pull.js](../src/shared/context/relay-pull.js#L23-L26)) or `CIRCLE_SYNC_KINDS` ([circle-index.js](../src/shared/context/circle-index.js#L28-L33)) |
| **Anti-Link-Rot Dual Anchoring** | Content hash + Blossom snapshot hash | Canonical normalized text hash `x` (`#x`), PDF `source-hash`, and full Blossom BUD-01/02/03 archiving with NIP-92 `imeta` tags | Already strong; needs documentation cleanup on `x` dual-meaning on briefs/entity pages ([wire-and-schema.md](audit-2026-09-05/wire-and-schema.md#L62-L66)) |
| **Tier 1: External Root IDs** | Wikidata Q-IDs, DOI, ISBN, OpenAlex, podcast GUIDs via `i` tags | `doi:` & `podcast:guid:`/`podcast:item:guid:` on `30023`; `entity.external_ids` (`wikidata:Q42`) emitted as `['i', ...]` on `kind 30071` ([identity-builders.js](../src/shared/identity-builders.js#L101-L103)) & `kind 0`; deterministic platform-account pubkeys on `32126` | **Not wired into UX or equivalence resolution.** Only populated by LLM entity audit today; [entity-equivalence.js](../src/shared/entity-equivalence.js) doesn't resolve `#i` external IDs; no Wikidata/ROR/ORCID/Crossref lookup-before-mint picker |
| **Tier 2: Cross-URL Claims** | Decouple claims from URLs with deterministic text-hash `d` tags | Source-anchored `30040` claims + symmetric `duplicates` links in `30055` ([assessment-taxonomy.js](../src/shared/assessment-taxonomy.js#L93-L99)) | **Cross-URL propagation isn't automatic yet:** opening Article B doesn't transitively surface verdicts/contradictions attached to a `duplicates`-linked claim from Article A, and authoring doesn't prompt lookup-before-mint against network claims |
| **Tier 3: Decentralized `sameAs`** | NIP-32 `kind 1985` equivalence labels resolved via WoT | Per-reader alias equivalence ([entity-equivalence.js](../src/shared/entity-equivalence.js)) + adopt-on-sight foreign keyless entities; published `1985` equivalence deliberately deferred for v1 ([KNOWLEDGE_SHARING_DESIGN.md](KNOWLEDGE_SHARING_DESIGN.md#L107-L114)) | Ready for opt-in v2 (`L: xray/same-as` as attributed graph claims resolved strictly inside reader's Circle/trust posture—never global silent merges) |
| **Event Layering** | `9802` quotes + `3xxxx` nodes + `1985` edges/adjudications | Rich primary records (`30040`, `30054–30064`, `30068`, `30070–30073`, `32125`, `32126`) + `kind 1985` mirrors + `kind 1` mention notes | Spec is fragmented/stale in places and cannot yet pass the "second-client test" without reading `src/` ([wire-and-schema.md](audit-2026-09-05/wire-and-schema.md#L122-L126)) |
| **Adoption & Discovery** | Canonicalizer SDK, Lookup-Before-Mint UX, Graph-Indexing Relays | Zero-leak Tier 0 Circle Sync ([circle-index.js](../src/shared/context/circle-index.js)), Tier 1 two-hop pull ([relay-pull.js](../src/shared/context/relay-pull.js)), NIP-51 Follow Packs ([follow-packs.js](../src/shared/context/follow-packs.js)), in-page + YouTube overlay | **Biggest real gaps:** 24 of 25 flags default `false` ([feature-flags.js](../src/shared/metadata/feature-flags.js)), no Web Store release, no zero-install shareable Web Viewer, no standalone SDK, no verifiable Graph Indexer, no privacy-safe open-web discovery beyond Circle |

---

### Five Traps to Explicitly Avoid

Adopting these five common recommendations naively would either violate
[CONSTITUTION.md](CONSTITUTION.md) or re-introduce real-world bugs X-Ray already
solved:

1. **Blindly stripping `www.` and forcing `https://` at write time.** Real
   domains sometimes serve different hosts on apex vs. `www.` (or legacy
   `http://` records). Keep [url-normalizer.js](../src/shared/metadata/url-normalizer.js)
   conservative on *write* and handle safe host/scheme/mirror variants via
   [`canonicalUrlCandidates()`](../src/shared/context/anchor-resolve.js#L83-L102)
   on *read*.
2. **URL-decoupled text-hash claim `d` tags.** Two people reading different
   articles almost never phrase a claim identically character-for-character, so
   hashing claim text barely increases collisions while destroying X-Ray's
   verbatim-grounded, content-addressed provenance (`CONSTITUTION` Art. 4.1–4.2,
   Art. 4.8). **Better design:** Keep `30040` strictly source-anchored, and
   solve cross-article convergence via symmetric `30055 (duplicates)` links +
   semantic lookup-before-mint + transitive hop-2 surfacing.
3. **Putting primary adjudications inside `kind 1985` with a naked confidence
   number.** That drops standard of proof, two-sided verbatim evidence,
   mandatory caveats, and supersession chains (`CONSTITUTION` Art. 4.1, Art. 5.1,
   Art. 5.4). Keep X-Ray's superior architecture: rich primary kinds (`30063`,
   `30054`, `30062`) paired with lightweight `kind 1985` mirrors for generic
   Nostr clients.
4. **Relay-computed WoT consensus or silent auto-merges.** Never let an indexer
   decide who is authoritative or collapse conflicting merges silently
   (`CONSTITUTION` Art. 3, Art. 4.4, Art. 5.5). Indexers serve **raw signed
   Nostr events** (including attributed `sameAs` labels); clients verify every
   BIP-340 signature locally and evaluate trust strictly under the reader's own
   rings (`Mine · Circle · Network · Everyone`).
5. **Querying relays by plaintext URL on every page load.** Sending
   `{"#i": ["https://..."]}` as users browse creates a real-time surveillance
   log of every reader's browsing history ([THREAT_MODEL.md](THREAT_MODEL.md)
   Asset 3). Keep Tier 0 zero-leak Circle Sync as the default, and upgrade
   open-web discovery to **k-anonymous hash-prefix / Bloom-filter lookups**
   (see Pillar 3).

---

## 2. Target Architecture: From Protocol to Ubiquitous Ecosystem

```mermaid
flowchart LR
    subgraph Producers["Producers (Any Client)"]
        XRayExt["X-Ray Studio Extension"]
        ThirdParty["Other Nostr / Fact-Check Clients"]
        Bridges["Attributed Cold-Start Bridges (Retraction Watch, ClaimReview, Courts)"]
    end

    subgraph SDK["Shared Open Core (@xray-protocol/core)"]
        Canon["Canonicalizer + URL Candidates + Article Hash"]
        Builders["Builders, Parsers & BIP-340 Verifier"]
        Vectors["Cross-Language Golden Vectors (TS / Rust / Py)"]
    end

    subgraph Substrate["Decentralized Substrate"]
        Relays["Standard Public Nostr Relays (NIP-01 / NIP-73 / NIP-65)"]
        Blossom["Blossom Media & Doc Archives (BUD-01..04)"]
        Indexers["Verifiable X-Ray Graph Indexers (Raw Signed Bundles + K-Anon Prefix / Bloom)"]
    end

    subgraph Consumers["Ubiquitous Consumption Surfaces"]
        WebLens["Zero-Install Web Lens (Shareable URLs & OpenGraph Cards)"]
        ReaderExt["X-Ray Reader Extension (60s Onboarding + Follow Packs + Overlay)"]
        AIAgents["AI Agents & Copilots (@xray-protocol/mcp + CLI)"]
        NostrApps["Generic Nostr Clients (Kind 0/1/1985/30023)"]
    end

    Producers --> SDK
    SDK --> Relays
    SDK --> Blossom
    Relays --> Indexers
    Relays --> Consumers
    Blossom --> Consumers
    Indexers -->|"Raw Signed Events (Client-Verified)"| Consumers
```

---

## 3. The Four Pillars of Ubiquity

### Pillar 1: Zero-Friction Sharing & Consumption (The Virality Wedge)

A knowledge network becomes ubiquitous when **sharing a link immediately
delivers value to someone who has never heard of X-Ray or Nostr**.

#### 1A. The Zero-Install "X-Ray Web Lens" (Highest-Leverage Product Move)
Build a lightweight, open-source, static/serverless web viewer (deployable to
GitHub Pages, Cloudflare Pages, or self-hosted by anyone) that connects straight
to relays/indexers in the browser and **verifies every BIP-340 signature
client-side**:

- **Shareable URL shapes:**
  - `/?url=<encoded-url>` — Everything the network (or a specified Follow Pack /
    `npub`) knows about any article or YouTube video: anchored claims,
    contradicting quotes side-by-side, multi-adjudicator verdicts, forensic
    findings with counter-reads, epistemic audits (hard-fenced), and Blossom
    archived media rescue.
  - `/a/<naddr>` — Deep link to a single claim (`30040`), verdict (`30063`),
    contradiction pair (`30055`), quote (`30073`), or case brief (`30068`).
  - `/e/<wikidata-qid-or-entity-pubkey>` — Public Entity Dossier & Claims Feed
    across all researchers.
  - `/pack/<naddr-kind-30000>` — One-click preview & import of a curated
    investigator Follow Pack.
- **One-click "Copy Share Link" inside X-Ray:** Add directly to the Reader,
  Research Library, Case Brief, Contradiction Card, and Overlay. If an artifact
  is still local-only, prompt with an honest one-click **Publish & Copy Link**
  pre-flight modal (solving B12).
- **Rich OpenGraph / Social Preview Cards** (via an optional tiny stateless edge
  renderer reading public relays): When someone drops an X-Ray share link on X,
  Substack, Bluesky, Discord, or iMessage, the preview shows the verbatim quote
  + contradiction/verdict badge + *"Verified cryptographic record — inspect
  sources"*.
- **Built-in Funnel:** Every Web Lens page ends with a quiet CTA: *"See notes
  like this automatically on articles & YouTube without leaking your browsing
  history → Install X-Ray Reader."*

#### 1B. Two-Tier Packaging: 60-Second "Reader Mode" vs. "Investigator Mode"
Currently, X-Ray ships **25 feature flags (24 default `false`)** in
[feature-flags.js](../src/shared/metadata/feature-flags.js) and requires
unpacked manual installation (B7).

- **Ship to Chrome Web Store & Firefox Add-ons** (after closing B5 CSP-strip
  scoping, B7 package pruning, and B8 release gate).
- **60-Second First-Run Onboarding (closing B13):**
  1. Ask one question: *"Are you here to **Read & Verify** or **Research &
     Publish**?"*
  2. **Read & Verify (default):** Generates a silent local key (or stays
     read-only), turns on `inlineOverlay` + zero-leak Tier 0 Circle Sync
     automatically, and offers **1-click NIP-51 Follow Packs** (from external
     community links/directories—respecting `CONSTITUTION` Art. 8.3: zero
     hardcoded operator keys in source). No relay config, no Nostr jargon, no
     API keys.
  3. **Research & Publish:** Unlocks capture, Library, LLM/Jev/Companion setup,
     and replaces the 10 individual publish flags with **3 transparent Sharing
     Profiles**:
     - *Private Local / Cloud Vault Only* (nothing public)
     - *Share Research Publicly* (enables `30023`, `30040`, `30054/30055`,
       `30062–30064`, `30071–30073`, `32125/32126`, `1985` mirrors—always gated
       by an honest pre-flight summary sheet showing exactly what will become
       public)
     - *Custom (Advanced)* (keeps granular per-flag control for power users)

#### 1C. AI-Native Distribution (`@xray-protocol/mcp` & `xray-cli`)
**PR #11c** adds the [read-only MCP server and CLI](../packages/mcp/README.md).
Run `npm run build:mcp` and use the offline example to exercise all five tools.
The operator selects a local bundle or specific relays. A tool call can narrow
an existing Circle and cannot change the relay list. Registry publication is
a separate release step.

Huge amounts of web reading and verification now happen through **AI agents and
research assistants** (Claude, Gemini, ChatGPT, coding agents, personal research
bots).

- Ship an open-source MCP server (`@xray-protocol/mcp`) and CLI (`xray lookup
  <url>`, `xray entity wikidata:Q42`, `xray verify <naddr>`):
  - Tools: `xray_lookup_url`, `xray_lookup_entity`, `xray_get_claim_graph`,
    `xray_list_contradictions`, `xray_verify_bundle`.
  - Takes an optional NIP-51 Follow Pack or `npub` list so the user's AI agent
    filters strictly through *their* trusted Circle—and receives
    **verbatim-grounded quotes, primary-source DOIs/URLs, competing verdicts,
    and mandatory caveats** instead of hallucinated web summaries.
  - Because MCP tools are plug-and-play, every AI user becomes an X-Ray data
    consumer overnight.

---

### Pillar 2: Universal Convergence Without a Central Authority

This upgrades X-Ray's wire layer so independent clients, researchers, and
bridges automatically land on the same canonical graph.

#### 2A. Close the Immediate NIP-73 & Discovery Wire Gaps (Strictly Additive)
Zero breaking changes to historical events; every addition is additive and
backward-compatible:

1. **Emit NIP-73 `i`/`k` (and NIP-22 `I`/`K`) web tags on `30023` and `30040`:**
   - Update [`buildArticleEvent`](../src/shared/event-builder.js#L157) and
     [`buildClaimEvent`](../src/shared/event-builder.js#L712) to co-emit
     `["i", normalize(articleUrl)]`, `["k", "web"]` alongside existing
     `["r", ...]`.
   - Keep existing `d` derivations frozen for backward compatibility (per
     [wire-and-schema.md](audit-2026-09-05/wire-and-schema.md#L196)), while
     documenting them explicitly in [NIP_DRAFT.md](NIP_DRAFT.md).
2. **Unify discovery kinds across `relay-pull.js` and `circle-index.js`:**
   - Add `30072` (Questions) and `30073` (Attributed Quotes) to
     [`HOP1_URL_KINDS`](../src/shared/context/relay-pull.js#L23-L26) and
     [`CIRCLE_SYNC_KINDS`](../src/shared/context/circle-index.js#L28-L33).
   - Expand Hop-1 `#i` queries in
     [`buildUrlLookupFilters`](../src/shared/context/relay-pull.js#L102-L115) to
     include `30023`, `30040`, `30072`, `30073`, and also query `#i` for
     page-level external IDs (`doi:...`, `arxiv:...`, `podcast:item:guid:...`)
     when present on the page.
3. **Expand `canonicalUrlCandidates()` safely for read-time resilience:**
   - Include `<link rel="canonical">` (when same-registrable-domain and
     non-homepage), `www.`-toggle fallback candidate, and `http↔https` fallback
     candidate **at query time only**, so a client never misses annotations
     published with a slightly different variant while avoiding destructive
     write-time collisions.
4. **Make the spec pass the "Second-Client Test" ([wire-and-schema.md](audit-2026-09-05/wire-and-schema.md#L209)):**
   - Create a single machine-readable `wire/kinds.json` registry that
     auto-generates the `CONSTITUTION` Art. 10 table, `NIP_DRAFT.md` kind index,
     and positive+negative CI emit guards.
   - Move reserved never-emitted kinds (`30050–30053`, `9803`, `30060`) to
     an appendix so third-party implementers see the live minimal core first.

#### 2B. Complete the 6-Rung Entity Convergence Ladder
Extending [KNOWLEDGE_SHARING_DESIGN.md](KNOWLEDGE_SHARING_DESIGN.md) §2 without
ever creating a central naming authority:

| Rung | Mechanism | Coordination Required | Status & Next Action |
|---|---|---|---|
| **R1** | Content hash `#x` (article body / Blossom media) | Zero | Live — keep; document `x` member-vs-own disambiguation on briefs/entity pages |
| **R2** | Claim `d` + `#r`/`#i` | Zero (same URL) | Live — add `i`/`k` to `30040` |
| **R3** | Normalized URL + mirror recovery (`#r`/`#i`) | Zero | Live — add `rel="canonical"` + `www.` read candidates |
| **R4a** | Deterministic Platform Account pubkey (`kind 32126`) | Zero (people/orgs with social handles) | Live — promote out of buried flag in Sharing Presets |
| **R4b *(New)*** | **External Root Identifiers via NIP-73 `i`/`k` tags** (`wikidata:Q42`, `ror:…`, `orcid:…`, `doi:…`, `isbn:…`, `lei:…`, `iso3166:…`, `openalex:…`) | **Zero (every notable person, org, place, paper, book, law, concept)** | **Build next:** Add instant Lookup-Before-Mint autocomplete (Wikidata Search API / Crossref / OpenAlex, opt-in & cached) in Entity Tagger; emit `['i', 'wikidata:Q42']` + `['k', 'wikidata']` on `30071` (and co-emit on `30040` about-entities); update [entity-equivalence.js](../src/shared/entity-equivalence.js) to join across `#i` external IDs in 1 hop |
| **R5a** | Reader-local alias & adopt-on-sight foreign pubkeys | Per-reader | Live — keep as local sovereignty boundary |
| **R5b *(New)*** | **Opt-in Attributed `sameAs` Graph Claims (`kind 1985`, `L: xray/same-as`)** | Peer-to-peer (Circle-scoped) | **Build in Horizon 2:** When a researcher merges a foreign entity pubkey or links two `30071` records, allow opt-in publishing of an attributed `kind 1985` `sameAs` claim (with rationale/evidence). Clients surface & apply `sameAs` edges strictly inside the reader's chosen ring—never global silent authority, preserving Art. 4.4 ("Disagreement is data") |

#### 2C. Cross-URL Claim Convergence *Without* Breaking Verbatim Provenance
A single real-world claim (*"Policy X reduced emissions by 12%"*) can appear in
40 different articles, and research done on Article A should automatically
surface when someone opens Article B. To achieve this within X-Ray's
Constitution:

1. **Keep `kind 30040` strictly artifact-anchored** (`r`/`i` URL + `x` hash +
   verbatim `quote` + W3C `anchor`). Never detach a claim from the bytes that
   uttered it.
2. **Lookup-Before-Mint Claim Discovery (Client + Indexer):**
   - When a user extracts or types a claim in Article B (tagged with Entity
     `wikidata:Q…` or `p`), X-Ray queries local RAG + Circle Index + (optionally)
     a Graph Indexer for existing claims sharing the same entities/keywords or
     embedding similarity.
   - UI prompt: *"Similar claim already researched in 2 other sources (1 Refuted
     verdict, 1 contradicting court filing) — link as `duplicates` /
     `contradicts`?"*
3. **Symmetric `duplicates` Edges (`kind 30055`) as the Universal Proposition
   Graph:**
   - `duplicates` is *already* a live symmetric relationship in
     [assessment-taxonomy.js](../src/shared/assessment-taxonomy.js#L93-L99).
   - Upgrade [relay-pull.js](../src/shared/context/relay-pull.js) (Hop 2) and
     [circle-index.js](../src/shared/context/circle-index.js) to traverse **1
     hop across `30055 (duplicates)`** (within the reader's active trust ring):
     if Article B's claim links via `duplicates` to Article A's claim,
     automatically surface Article A's verdicts (`30063`), assessments
     (`30054`), contradictions (`30055`), and primary-source links right inside
     Article B's overlay—explicitly badged *"From linked equivalent claim in
     [Article A] (linked by @researcher)"*.
4. **Canonical Question / FAQ Convergence (`kind 30072`):**
   - X-Ray *already* separates verbatim questions from `canonical_question` and
     clusters them via cosine similarity (`clusterCanonicalQuestions`);
     extending that pattern across Circle/Indexer gives cross-URL FAQ discovery
     out of the box.

---

### Pillar 3: Privacy-Safe Scale & Verifiable Indexing Infrastructure

#### 3A. Tier 1.5 — Offline and hash-prefix discovery
Currently, X-Ray has:
- **Tier 0 (Circle Sync):** 100% private, `<5 ms`, scales smoothly to ~200
  followed authors (~50k–100k events in IndexedDB).
- **Tier 1 (Manual Pull) & Tier 2 (Live URL Discovery):** Sends the visited URL
  in plaintext to relays (only safe on explicit click or strict allow/blocklists).

**PR #13** adds [optional coverage checks](../packages/indexer/README.md#browser-discovery)
beyond the Circle. They default to off. A possible match adds a toolbar hint.
The reader can review the destination and URL before loading signed records.
Only the offline option avoids all per-page discovery requests.

- **Option 1 — K-Anonymous Hash-Prefix Index (`sha256(canonical_url).slice(0, 4)`):**
  - Indexers bucket covered URLs by their 4-hex SHA-256 prefix (`1/65,536` of
    all URLs).
  - Browser sends only `GET /v1/prefix/a3f9` → receives the compact list of
    `{ fullHashPrefix12, countsByFamily, authorCount }` in that bucket → checks
    locally whether the current tab's URL matches.
  - **Privacy limit.** Like the [SponsorBlock client](../src/shared/sponsorblock-client.js),
    the browser reveals 16 hash bits, request timing and IP. Even a miss
    can narrow the possible pages. Small buckets can identify a single page.
- **Option 2 — Periodic Compact Bloom Filter / Golomb-Coded Set (GCS) Snapshot:**
  - Indexers serve a signed hourly GCS snapshot. In a synthetic test, 250,000
    distinct URLs used 393,278 bytes. All matched and 131 of 250,000 other
    URLs matched (0.0524%). The original 250 KB size estimate was optimistic.
  - Client checks every tab 100% offline in `<0.1 ms` with **literally zero
    network requests per page view**.

#### 3B. Open-Source, Self-Hostable "Verifiable X-Ray Graph Indexer"
Standard Nostr relays only execute flat single-letter tag filters (`#r`, `#i`,
`#x`, `#a`, `#p`). Reconstructing an article's full context graph (article +
claims + `duplicates` counterparts + contradictions + multi-adjudicator verdicts
+ entity `30071` records + `32126` accounts + `kind 0` profiles) takes 2–3
sequential relay round-trips across multiple WebSockets.

**PR #12** implements the [reference indexer and HTTP API](../packages/indexer/README.md)
with SQLite, FTS5, a Node single executable and a Docker build. Core can
verify a URL bundle locally and fall back to caller-selected relays.
PR #13 adds the prefix and GCS routes below. The latency target
still needs measurement on representative public mirrors.

Build a tiny, single-binary, self-hostable **X-Ray Graph Relay / Indexer** (e.g.,
Go/Khatru or Rust `nostr-rs-relay` + SQLite/Postgres + FTS5 + optional vector
index):
- **Ingests** X-Ray event kinds from configured public relays (and accepts
  direct NIP-01 publishes) with strict BIP-340 verification.
- **Speaks standard NIP-01 WebSocket** (so any plain Nostr client works
  immediately).
- **Adds a standardized, read-only Graph API (documented as an open spec):**
  - `GET /v1/prefix/<4hex>` & `GET /v1/filter.gcs` — privacy-preserving hit
    detection.
  - `GET /v1/url-bundle?url=<canonical>&authors=<optional>` — returns **one JSON
    bundle of raw, original signed Nostr events** spanning Hop 1 + Hop 2 +
    `duplicates` + entity `30071` + `kind 0` profiles in a single `<50 ms`
    HTTP/WS round-trip.
  - `GET /v1/entity-bundle?id=wikidata:Q42` — resolves all `30071`/`32126`
    records carrying that external ID + all linked claims/verdicts/articles as
    raw signed events.
  - `POST /v1/claim-similar` — optional semantic/lexical lookup-before-mint
    returning candidate signed `30040` events.
- **Constitutional Guarantee (Non-Negotiable):** The indexer **never** invents a
  consensus score, **never** strips dissenting events, and **never** asks to be
  trusted. Clients verify every event's `id` and BIP-340 `sig` locally and fall
  back cleanly to raw public Nostr relays if an indexer is offline or untrusted.
  Multiple independent indexers compete freely—like Bitcoin Electrum servers.

---

### Pillar 4: Ecosystem Adoption & Solving Cold-Start

#### 4A. Extract `@xray-protocol/core` (Zero-Dependency SDK + Cross-Language Conformance Suite)
**PR #11a** extracts the [local ESM package](../packages/core/README.md).
Run `npm run build:core` or `npm pack ./packages/core`. The package tests
consume the tarball, type-check an independent client, and exercise the
signed research fixtures. Transports are caller-supplied. Kind 30060
remains read-only. Right of reply (#17) enables 30061.

**PR #11b** adds the [cross-language kit](../conformance/README.md).
Its versioned JSON vectors run offline against the packaged SDK. A Python
example independently checks both hash operations. CI also reconstructs
the signed event IDs from their exact UTF-8 bytes. The [MCP server and CLI](../packages/mcp/README.md)
use the same SDK implementation.

The fastest way to make other clients interoperate is to make doing it right
**easier than rolling their own**. X-Ray's pure-module architecture
([structure-guards.test.mjs](../tests/structure-guards.test.mjs)) makes this
straightforward to extract:

- **Package contents (`@xray-protocol/core`, ESM + TypeScript `.d.ts`, zero
  DOM/chrome deps):**
  - `canonicalizeUrl(url)` + `canonicalUrlCandidates(url)` +
    `recoverOriginalUrl(url)` (from
    [url-normalizer.js](../src/shared/metadata/url-normalizer.js),
    [url-identity.js](../src/shared/url-identity.js),
    [anchor-resolve.js](../src/shared/context/anchor-resolve.js))
  - `canonicalArticleHash(markdown)` (from
    [article-hash.js](../src/shared/audit/article-hash.js))
  - `resolveAnchor(text, selectors, opts)` (W3C `TextQuoteSelector` +
    `FragmentSelector` grounding)
  - Event builders & tolerant parsers for all active X-Ray kinds (`30023`,
    `30040`, `30054–30064`, `30068`, `30071–30073`, `32125`, `32126`, `1985`)
  - `derivePlatformAccountPubkey(platform, stableId)` & external-ID normalizers
    (`wikidata:Q…`, `doi:…`, `isbn:…`, `orcid:…`, `ror:…`, `podcast:…`)
  - `pullUrlGraph()` (two-hop Nostr relay + optional Indexer client) +
    `projectUrlContext()` + `parseFollowPack()`
- **Cross-Language Conformance Kit (`conformance/`):**
  - Checked-in JSON test vectors for URL normalization, mirror recovery, article
    hashing, `d`-tag derivation, anchor resolution, and signed golden wire
    events (`tests/fixtures/wire/*.json`).
  - Rust, Go, Python and Swift clients can consume the same vectors directly
    or send JSON results to the supplied test runner.

#### 4B. Solve the Day-1 Cold-Start Problem with Attributed Open Bridges
Even with great UX, a reader who browses 30 articles and sees **zero**
annotations will forget X-Ray exists. Solve cold-start *without* compromising
epistemic standards by running (and open-sourcing) **transparently attributed
bridge publishers**, each under its own clearly labeled bot `npub` and offered
as opt-in **Follow Packs**:

| Bridge Pack | Source Data | Wire Mapping | Immediate Utility |
|---|---|---|---|
| **Science Integrity Pack** | Retraction Watch, Crossref corrections/retractions, PubPeer public threads | `30023`/`30040` anchored to `doi:...` `i` tag + original paper URL | Instant retraction & correction alerts on arXiv, PubMed, Nature, and news articles citing retracted papers |
| **Public Fact-Check Archive Pack** | Schema.org `ClaimReview` feeds (clearly attributed to each organization's bridge key, never merged as "truth") | `30040` + `30054`/`1985` with explicit `suggested-by` & source URL | Immediate multi-outlet coverage on viral claims; readers see who checked what side-by-side and can dispute/adjudicate |
| **Primary-Source & Filing Pack** | SEC EDGAR, CourtListener, Federal Register, Congress.gov | `30023` + `30071` (`lei:`, `wikidata:`) + `link` edges | One-click jump from commentary articles straight to the underlying court opinion, bill text, or financial filing |
| **Open Community Notes Bridge** | X Community Notes public open-data snapshots (`notes-*.tsv`) | `30040`/`30054` anchored to canonical `x.com/.../status/...` URL, explicitly labeled `bridge:community-notes` | Instant coverage across millions of posts, preserved permanently even if deleted on X |

Every bridge adheres strictly to `CONSTITUTION` Art. 4 & Art. 8: distinct
attributed pubkey, explicit automated-bridge badge, never mixed silently into
human verdicts, and 100% opt-in via Follow Packs.

#### 4C. Publish Modular, Composable NIPs (Not One 1,400-Line Monolith)
[NIP_DRAFT.md](NIP_DRAFT.md) remains the complete wire reference.
The [three modular drafts](nips/README.md) let a client start with one
of the following subsets and check it against signed examples.

1. **Core Web Evidence & Claims Protocol (Minimal Adoption Tier):** URL
   canonicalization + NIP-73 `i`/`k` + `x` content hash + `30023`
   (captures/rebuttals) + `30040` (verbatim-grounded claims) + `30055` (claim
   links: `contradicts`/`supports`/`duplicates`) + `30071`/`32126` (entities
   with external `i` IDs). *A lightweight browser extension or Nostr client can
   adopt just Tier 1 in a weekend.*
2. **Adjudication & Judgment Layer:** `30054` (assessments), `30062` (forensic
   findings), `30063`/`30064` (verdicts & integrity findings), `1985` mirrors,
   and `30072`/`30073` (questions & attributed quotes).
3. **Epistemic Audit & Prediction Ledger Layer:** `30056–30059` (surface
   modules, calibrated aggregates, prediction ledger & resolutions).

---

## 4. Phased Execution Roadmap

### Horizon 1 — Protocol Hardening & Zero-Install Share Loop (Weeks 1–6)
*Goal: Make every piece of X-Ray research effortlessly shareable via a link and
close the core wire convergence gaps.*

- [ ] **Wire Convergence Patch (Additive):**
  - Co-emit NIP-73 `["i", normalize(url)]` + `["k", "web"]` on `30023`
    ([event-builder.js](../src/shared/event-builder.js)) and `30040`.
  - Add `30072` & `30073` to
    [`HOP1_URL_KINDS`](../src/shared/context/relay-pull.js#L23-L26) and
    [`CIRCLE_SYNC_KINDS`](../src/shared/context/circle-index.js#L28-L33), plus
    `#i` external-ID lookups (`doi:`, `podcast:`).
  - Generate `wire/kinds.json` + positive/negative emit guards + clean
    [NIP_DRAFT.md](NIP_DRAFT.md) (closing B16, WIRE-02/03/04/13).
- [ ] **External Root IDs (Rung R4b):**
  - Wire fast opt-in Wikidata / Crossref / OpenAlex autocomplete into Entity
    Tagger & Side Panel → saves `external_ids` (`wikidata:Q…`, `doi:…`,
    `ror:…`, `orcid:…`) and emits `['i', ...]` + `['k', ...]` on `30071`.
  - Upgrade [entity-equivalence.js](../src/shared/entity-equivalence.js) to
    resolve cross-researcher entities sharing an external `i` tag.
- [ ] **Ship the Open-Source Zero-Install X-Ray Web Lens (v1):**
  - Static web app (`/?url=`, `/a/<naddr>`, `/e/<id>`, `/pack/<naddr>`) using
    X-Ray's pure parsers + BIP-340 verifier directly against Nostr relays.
  - Add **"Copy Share Link"** (with honest publish pre-flight modal, closing
    B12) to Reader, Research Library, Case Briefs, and Overlay cards.
- [ ] **Execute the First Real Two-Person Walk (closing B14 & B15):**
  - Replace raw hex authors with resolved profiles across group surfaces and run
    an end-to-end two-researcher walk covering publish → Follow Pack import →
    Circle Sync overlay → cross-user entity convergence via `wikidata:` +
    `32126` → Web Lens share link.

### Horizon 2 — Frictionless Distribution & Cross-URL Intelligence (Weeks 7–14)
*Goal: Go from power-user developer extension to 60-second store-listed consumer
& AI-agent utility.*

- [ ] **Reader-First Packaging & Web Store Launch:**
  - Close B5 (domain-scope CSP strip), B7 (prune release zip + publish to Chrome
    Web Store & Firefox AMO), and B13 (60-second Reader vs. Investigator
    onboarding + Sharing Presets replacing 10 raw publish flags).
  - Flip `inlineOverlay` + Tier 0 Circle Sync **on by default** for Reader Mode
    (zero network leak until user follows a pack or clicks "Check network").
- [ ] **Cross-URL Claim Convergence (Preserving Provenance):**
  - Add Lookup-Before-Mint semantic/entity duplicate check when creating or
    accepting claims.
  - Upgrade Hop-2 relay pull + Circle Index to traverse `30055 (duplicates)`
    edges and surface verdicts/contradictions from linked articles with clear
    provenance badges.
  - Add opt-in `kind 1985` (`L: xray/same-as`) attributed entity equivalence
    claims resolved strictly inside the reader's trust rings.
- [x] **Extract `@xray-protocol/core` for local use (#11a).**
- [x] **Check in the portable conformance kit and run it in CI (#11b).**
- [x] **Add the local MCP server and CLI with signed evidence and Circle filtering (#11c).**
- [ ] **Release the SDK, conformance suite and `@xray-protocol/mcp`.**
  - Publish zero-dependency npm package + JSON conformance test vectors
    (`url-canonicalization`, `article-hash`, `anchor-resolve`, `wire-fixtures`).
  - Publish the reviewed `@xray-protocol/mcp` package with its `xray`,
    `xray-cli` and `xray-mcp` commands.

### Horizon 3 — Privacy-Safe Scale & Verifiable Graph Infrastructure (Months 4–6)
*Goal: Sub-100ms multi-hop graph discovery across the open web with zero
browsing-history surveillance.*

- [x] **Reference Open-Source X-Ray Graph Indexer (Self-Hostable, #12):**
  - Single-binary relay/indexer (NIP-01 WS + `/v1/url-bundle`,
    `/v1/entity-bundle`, `/v1/claim-similar`) serving **raw signed Nostr event
    bundles** (verified locally by clients, zero authority claims).
  - Document the Verifiable Indexer API so anyone (research orgs, journalists,
    universities, communities) can spin up their own mirror via Docker.
- [x] **Tier 1.5 Open-Web Discovery (#13).**
  - Download a signed Golomb-Coded Set (`/v1/filter.gcs`) to check pages
    offline, or opt into four-hex SHA-256 bucket lookups (`/v1/prefix/<4hex>`).
    Both modes cover the reader's chosen mirror. Coverage can be incomplete.
- [x] **Attributed bridge publishers and Community Follow Pack directory (#14).**
  - [Build and test both packs](../packages/bridges/README.md) using local
    snapshots. Science Integrity connects Crossref, Retraction Watch and
    PubPeer notices to papers. Primary-Source Filing links commentary to
    SEC, CourtListener, Congress.gov and Federal Register records.
  - Readers verify a signed directory entry and opt into each bot separately.
    Selection and attribution remain the operator's responsibility.
- [ ] **Public launch.** Choose operators, check source reuse and update
  practices, publish reviewed batches, and share the directory and operator
  keys through independent channels. No identity ships as a default.

### Horizon 4 — Ecosystem Ubiquity & Multi-Client Standard (Months 7–12+)
*Goal: X-Ray becomes the open protocol layer any tool can read and write,
outliving any single app.*

- [x] **Draft and test three modular NIPs (#15).** [Web evidence and claims](nips/web-evidence.md),
  [judgments](nips/judgments.md) and [audits](nips/audits.md) each have
  signed examples. The [Core reader and independent Go indexer](../conformance/README.md#read-one-draft)
  check the read subset through the local NIP-01 relay.
- [ ] **Submit proposals upstream.** Resolve the [kind conflicts](nips/README.md#before-sending-any-draft-upstream)
  for `30040` and `30063`, verify full client coverage for the chosen scope,
  and submit the proposals separately.
- [x] **Third-party client and workflow integrations (#16).**
  [X-Ray Workflows](../packages/workflows/README.md) connects Obsidian,
  Logseq and Zotero to a local review page with Core and a NIP-07 signer.
  Researchers export selections and import verified signed citations.
  - Timestamped podcast and YouTube cards bind a `30040` claim or `30073`
    quote to a `30023` excerpt via a `FragmentSelector` and, for podcasts,
    `podcast:item:guid:` discovery.
  - Nostr clients can open long-form articles and optional `kind 1` mentions,
    find `kind 1985` assessment mirrors and query NIP-73 `#i` URLs.
- [x] **Prepare repeatable client checks (proposed #18).** The
  [Workflows field kit](../tools/field/README.md) serves six signed records
  on a read-only local relay. An exportable report separates observations by
  client build, platform and capability. Automated lookups leave every
  client cell untested.
- [ ] **Field-test the integrations.** Check installed plugins in disposable
  desktop profiles and article, mention, label and link support in Damus,
  Amethyst, Primal, YakiHonne and Coracle. Track coverage per client.
- [x] **Federated dispute and right of reply (#17).** The
  [Research Library](USER_GUIDE.md#right-of-reply) and
  [Workflows](../packages/workflows/README.md#right-of-reply) let anyone
  inspect, file, amend and withdraw signed `30061` replies. Each targets
  a signed finding with evidence (CONSTITUTION Art. 3 and Art. 7).
  The filer cannot issue an adjudication or change the original.

---

## 5. Success Metrics

| Dimension | Near-Term Target (Horizons 1–2) | Scale Target (Horizons 3–4) |
|---|---|---|
| **Time-to-First-Value (Reader)** | `< 60 seconds` from store install (or `< 3 seconds` via zero-install Web Lens link) | `< 1 second` automatic highlight on covered pages via offline GCS/Circle index |
| **Share-to-Verify Friction** | 1 click to copy verifiable share link; 0 installs required to view & verify signatures | Native embeds & OpenGraph cards shared routinely on X, Substack, blogs, podcasts |
| **Cross-Researcher Convergence** | >80% of named public people/orgs/papers automatically converge via `wikidata:` / `doi:` / `32126` | Cross-article claims propagate verdicts/contradictions automatically via `30055 (duplicates)` |
| **Ecosystem Independence** | 2+ clients (Extension + Web Lens / MCP) consuming the exact same `@xray-protocol/core` vectors | 3+ independent teams/clients + multiple competing self-hosted Graph Indexers |
| **Constitutional Integrity** | 100% BIP-340 verified client-side; zero fused consensus scores; zero silent browsing-history leaks | Unbroken across every indexer, bridge, and AI-agent surface |

---

## 6. Open Maintainer Decisions (Pending Ruling)

Before slicing Horizon 1 into implementation PRs, the following five directional
calls remain open for maintainer ruling:

1. **First distribution wedge:** Prioritize Zero-Install Web Lens, Chrome/Firefox
   Web Store Reader Mode, or `@xray-protocol/core` + `@xray-protocol/mcp` first?
2. **External root IDs & `sameAs` promotion:** Promote `wikidata:`/`doi:`/`ror:`/`orcid:`
   `#i` equivalence in [entity-equivalence.js](../src/shared/entity-equivalence.js)
   immediately, and promote opt-in `kind 1985` (`L: xray/same-as`) from deferred
   in [KNOWLEDGE_SHARING_DESIGN.md](KNOWLEDGE_SHARING_DESIGN.md#L107-L114) to
   Circle-scoped client resolution?
3. **Cross-URL claim convergence:** Confirm keeping `kind 30040` strictly
   artifact-anchored (rejecting URL-decoupled text-hash `d` tags) and using
   `30055 (duplicates)` + semantic Lookup-Before-Mint + Hop-2 transitive
   surfacing instead.
4. **Verifiable Graph Indexer timing:** Run a self-hostable reference Graph
   Indexer with Tier 1.5 k-anonymous prefix/GCS lookup alongside existing relay
   infrastructure, or keep Horizon 1 strictly pure public-relay + Circle Sync?
5. **Initial cold-start bridge Follow Packs:** Which attributed bridge (if any)
   ships first — Science Integrity (Retraction Watch / Crossref / PubPeer),
   Primary-Source Filings (CourtListener / SEC / Congress), or public
   `ClaimReview` / Community Notes archives?
