# Retiring My Archive

**Product and engineering proposal · Baseline [4a7f380](https://github.com/bryanmatthewsimonson/xray/commit/4a7f380bd624f8277d62baab3a4aaf15e66d2c7c) · 23 December 2026**

## What to build next

**Start from a tracked question and find the strongest relevant passages anywhere in that project.** Today Compare is useful once you have a claim. A researcher catching up on a case may have only a question, a remembered phrase or a comment pointing to a missing document. That material should be discoverable before anyone extracts a claim or asks a model.

**Keep My Archive available.** Here is the proposed order. Each step delivers something a researcher can use on its own.

| Order | Research work | Work needed to retire My Archive |
| --- | --- | --- |
| 1 | [Find evidence in this project](#1-make-the-project-searchable), inspect it, compare it and return to the question. Ship offline search first. | Establish edition identity, test restore and identify any records held only in an old cache. |
| 2 | [Review existing proposals](#2-let-researchers-act-on-the-analysis-they-already-have) without paying for another analysis. | Restore non-web imports and per-relay publication receipts, then enable reviewed exports and publishing. |
| 3 | [Trace the story](#3-restore-the-research-tools-that-change-a-conclusion) through people, dates, sources, hypotheses and audits. | Finish [prediction resolution, sync, repair and viewer access](#work-that-also-blocks-retirement). |
| 4 | Run real casework with the old entry points hidden. | Meet the [retirement checks](#retirement-checks) before deleting the portal. |

### What already works

Keep **Published by me** as the opening view, **Sources** as the first project tab and the seven existing top-level tabs. Preserve the article and transcript research panel, speaker and time anchors, assessment, adjudication, source pins, claim suggestions, semantic investigation, private comparisons and reviewed claim-link publication. Preserve the brief, per-question analysis and cited closure history. The [user guide](../USER_GUIDE.md#research-library) and [browser walkthrough](../../tools/smoke/library-walk.mjs) describe the shipped path.

The [original design](Archive%20redesign.md) and [connection plan](Authoring%20cross-source%20connections.md) still give the product direction. Follow [P2–P4, P8, P9 and P11](../PHILOSOPHY.md#1-the-twelve-principles). Two sources can narrow a search. A relationship requires two claims. Show the words, edition and speaker behind each claim and keep disagreement and earlier judgments visible.

## The first experience

Take the question **“Did anyone explicitly discourage a voluntary report?”** from the three-source help-line case. Use the [previously reviewed passages](Authoring%20cross-source%20connections.md#what-i-would-do-with-the-three-urls) as a navigation test. Leave the answer open.

1. In **Tracking**, choose **Find evidence**. The question stays visible. The existing **Evidence** tab opens with **This project** selected. A researcher can edit the search without editing the tracked question. Offer the same action on a suggested crux and an evidence gap.
2. Search for *mandatory reporter*. Return the interview at [41:26](https://www.youtube.com/watch?v=rmJwmIbFpQk&t=2486s) with the surrounding turn. Show the publication, speaker if known, timestamp, quoted words and whether a claim already exists. A search for *advised* should surface the [commentary at 00:09](https://www.youtube.com/watch?v=B773tKHO5Jo&t=9s). Let the researcher open the [written response](https://newsroom.churchofjesuschrist.org/article/getting-it-right-clarifying-claims-church-abuse-help-line) and inspect which call or action it addresses.
3. **Show passage** opens the exact edition with the claim panel focused. **Compare** puts the selections beside each other. “No obligation” and “advised against” make different assertions. The researcher may keep a private comparison, seek a primary record or leave the crux open. Similarity alone supplies no relationship.
4. **Back to question** restores the search, scope, selected evidence and scroll position. When closing, require an explanation and a current, uniquely located citation. When an edition changes, keep the earlier decision and show what needs another look.

Use the same search from the library outside a project. Within a project, widening to **Entire library** is an explicit action. An outside hit stays outside until the user adds it. Show searchable sources, unavailable editions and partial coverage beside the results. Separate primary text, attributed claims, analysis and audience comments. Keep the brief’s own citations one click away.

## Why the first release needs a little groundwork

I ran these small checks against the merged code with synthetic captures and in-memory IndexedDB. They expose limits to design around. They are not measurements of a user’s archive.

| Check | Observed result | Consequence for the design |
| --- | --- | --- |
| Put a unique word about 920 characters into two article bodies. | [Shelf search](../../src/library/browse-model.js#L75) returned **0 of 2**. It searches metadata and a bounded preview. | Keep shelf filtering fast. Offer a clearly named full-text search that gets both hits, even if the same text occurs at two URLs. |
| Give one capture 130 substantive comments and one nested `children` reply. | The [research panel](../../src/library/review-model.js#L30) produced **131** rows. The [indexer](../../src/shared/rag/chunker.js#L1162) produced **120** chunks. It also filters short text and traverses `replies` only. | Use a shared traversal, retain thread and comment IDs, and surface omissions. Search all captured text locally. Cost limits can bound model input separately. |
| Pin a publication to a project, then supply a different event and hash at the same replaceable address. | The [project pin](../../src/library/projects.js#L49) followed the replacement. A [Compare pin](../../src/library/comparison.js#L16) instead checks source ID and hash. | Distinguish following a work from citing an edition. Existing address-only pins cannot prove which version was first seen. Preserve them, label the uncertainty and offer an explicit edition choice. |
| Provide two URLs with the same body hash to [case planning](../../src/library/case-analysis.js#L69). | Two source rows became **one** analysis unit. | Reuse text processing, keep both publication records and their attribution, and report source count separately from unique text count. Copying an account adds no independent witness. |
| Sync two articles and their comment documents, then sync just one article and its comments. | [Index sync](../../src/shared/rag/index-store.js#L406) removed **2 of 4** derived documents. The archive records were untouched. | This is a whole-archive operation. Never feed a project slice into it. Filter eligible evidence at query time and test that other projects remain searchable. |

The [shared case collector](../../src/shared/case-dossier.js#L64) and [Library project list](../../src/library/projects.js#L13) also answer different questions. A tag, a claim about a case, a published case reference and a private project pin can all admit a source. Only some assertions in those sources are themselves about the case. Show why a source belongs and how many claims are eligible for each analysis. Do not turn every claim on a tagged article into a claim about the case.

## Delivery order

### 1. Make the project searchable

| Increment | What ships | Ready when |
| --- | --- | --- |
| **1A · Trust the source list** | Add **Why included**, **Remove tag**, **Unpin** and **View editions** to source actions. Resolve aliases, published references, private pins and case-linked claims into a shared list of eligible editions. Carry URL, event ID, hash, origin and inclusion reasons. Recover retained versions through [archive storage](../../src/shared/archive-cache.js#L427). | Removing a tag leaves a claim-linked source visible with an explanation. Unpinning never deletes a capture. A replaced or missing edition never silently supplies different evidence. A cited prior version opens if retained. |
| **1B · Find evidence** | Add **Search all evidence** alongside **Brief citations** and **Captured claims**. Start with local text retrieval across full articles, timestamped transcripts, claims, quotes, questions and comments. Include readable signed-only sources without importing them as writable captures. Show source type, date, context, coverage and a path back to the question. | A passage absent from every extracted claim is discoverable. The five checks above have regression tests. With model settings disabled the full path still works. Opening a case never waits for a full reindex. |
| **1C · Ask with citations** | Add semantic ranking where available and an optional **Answer from selected passages** action. Show exactly which excerpts, question and provider will be used. Cite each supported point, distinguish counterevidence and gaps, and export a cited Markdown answer. | While scoped to a project, no out-of-project passage appears in results, related hits, prompts, citations or exports. Switch projects mid-query and discard stale results. A fabricated or ambiguous citation cannot support a conclusion. An empty search never widens itself. |

Reuse [ranking and graph expansion](../../src/shared/rag/retrieval.js), [answer grounding](../../src/shared/rag/prompts.js) and [background model controls](../../src/background/rag-handlers.js). The portal’s [target case selector](../../src/portal/rag-view.js#L467) sets a destination for results. The new scope must apply **before** ranking and again after expansion. Build or update the index only from a complete, successfully read inventory. Use a separate read-only search path for published editions absent from that inventory. Keep private drafts, tracked decisions, personal notes and judgments out of model inputs by default.

### 2. Let researchers act on the analysis they already have

Add **Needs review** in Evidence, with a small count on Overview. Return the researcher to the same tab, filter and position after each decision.

- **Start with stored proposals.** The [main analysis](../../src/library/case-analysis.js#L164) saves a grounded brief and preserves triage. The [brief renderer](../../src/library/case-brief.js#L613) has no proposal review workflow. Follow-up analyses deliberately omit proposals. Read the main brief and [per-article extraction records](../../src/shared/map-artifacts.js), show their different origins and match existing claims before offering to create anything. Use the records already on the device.
- **Make one decision at a time.** Show the original span beside the proposed assertion. Offer **Use existing claim**, **Edit and accept**, **Dismiss** and **Compare**. Preserve the quote while editing the claim. Support key-claim and dependency proposals, show rejected pairs and reasons, and route link decisions through the existing Compare review. Keep a trace from proposal to resulting claim or link. Acceptance stays local.
- **Resume safely.** Reopening a project, rerunning synthesis or retrying after partial failure must neither resurrect dismissed proposals nor mint duplicates. Recheck the edition and current record before writing. Bring back selected batch acceptance, pre-analysis and case-wide link suggestions after the single-item flow passes.
- **Prove the replacement.** Reproduce the current [extraction walkthrough](../../tools/smoke/ma6-walk.mjs) entirely in Library, including an already-covered assertion and a failed publication. The saved claim must appear in the Reader, Compare and project evidence. A failure must leave publication status unconfirmed.

Use [proposal filtering](../../src/shared/case-synthesis.js#L730), [article analysis](../../src/shared/article-pass.js), [claim records](../../src/shared/claim-model.js) and [evidence links](../../src/shared/evidence-linker.js). Preserve the existing distinction between a private draft, a local link eligible for sync, and an explicitly reviewed public event.

### 3. Restore the research tools that change a conclusion

| Researcher’s question | New home and behavior | Existing logic |
| --- | --- | --- |
| **What changed since I last looked?** | Overview opens a chronology with distinct occurrence, publication, capture and judgment dates, their precision and missing values. Show contradiction groups, changed accounts, open predictions and verdict distributions. No overall case score. | [Case dossier](../../src/shared/case-dossier.js), [case graph](../../src/shared/case-graph.js) |
| **Who said what, and when?** | A person or organization opens one profile from a byline, speaker or claim. Separate their words from statements about them. Show aliases, roles, source coverage, competing readings, integrity findings, related people and a route to the exact record. Preserve a read-only public corpus view. | [Entity dossier](../../src/shared/entity-dossier.js), [identity resolution](../../src/shared/entity-resolution.js), [entity page](../../src/shared/entity-page.js) |
| **How many independent accounts are there?** | Evidence groups repeated claims by attested origin. Flag possible shared text for human review. Gaps shows missing primary documents and unresolved citations with a preview before import. | [Reference resolver](../../src/shared/reference-resolver.js), [shared-text detection](../../src/shared/wire-copy.js), [evidence groups](../../src/shared/case-dossier.js#L798) |
| **What would change my mind?** | Positions compares competing hypotheses and supporting or undermining claims. Cruxes exposes shared premises and a local **Remove or negate this claim** simulation. Show the affected reasoning and counts. Keep authored hypotheses separate from suggested cruxes. | [Hypotheses](../../src/shared/hypothesis-map.js), [dependencies](../../src/shared/case-dependencies.js), [counterfactuals](../../src/shared/case-counterfactual.js) |
| **Which findings hold up across the case?** | Offer scoped audit and behavioral analysis from Overview. Show coverage, per-dimension distributions, framing differences, changing definitions, alternative readings and unresolved caveats. Keep factual rulings separate from behavioral interpretations. | [Audit rollups](../../src/shared/audit/corpus-rollup.js), [cross-coverage](../../src/shared/audit/cross-coverage.js), [known unknowns](../../src/shared/audit/known-unknowns.js), [forensic analysis](../../src/shared/forensic-corpus.js) |
| **What could observers have known then?** | Search dated quotes, question clusters, figures, definitions and comment threads. Preserve reply context and actual comment time when available. Distinguish a comment's publication time from a video time mentioned in it. Report capture and indexing coverage. A few retrieved comments cannot estimate public opinion. | [Question clustering](../../src/shared/rag/question-extract.js), [quotes](../../src/shared/rag/quote-extract.js), [figures and definitions](../../src/shared/rag/facts-definitions.js) |

Deliver chronology and people first. Retain graph navigation through explorable relationships and the underlying edges. Decide whether a dedicated graph drawing earns its space after testing a case. A representative audience study, historical forecasting experiment and public commentary editor are later product decisions.

## Work that also blocks retirement

Start a recovery test fixture with 1A. Build these workflows alongside the research work, with publishing dependent on edition checks and reliable receipts. Each row needs a tested replacement or an explicit decision to discontinue the capability. Passing the research milestones alone is insufficient.

| Area | What remains and where it belongs | Acceptance check |
| --- | --- | --- |
| **Add material** | Library and project **Add** already support URL batches. Replace the [other importers](../../src/portal/header-chrome.js) with transcript paste/upload, media URL transcription and EPUB chapter import. Reuse [transcript parsing](../../src/shared/transcript-parse.js), [EPUB parsing](../../src/shared/epub-parse.js) and the transcription service. Book-to-chapter orchestration currently lives [inside the portal](../../src/portal/import-book.js#L92) and needs a new implementation. | Import into one project or the general collection. Confirm speaker timing, chapter grouping and source-document retention. Cancel, resume or retry failed items without duplicates. Keep Reader PDF capture available. |
| **Inspect a publication** | Expand [Details](../../src/library/panels.js#L19) beyond raw JSON. Provide readable records, local and published editions, previous versions, signing identity, publishing client, article references, relay receipts, audit/dispute lineage and raw-event copy. Restore useful date-range, platform, client and status filters under Filters. | A reopened record matches its signed event. A local edit never inherits the published edition's confirmation. Show where and when each relay was checked. A timeout means unknown. |
| **Publish research** | **Review for publication** on an extraction, brief or profile. Include per-source and batch extraction analysis (30070), cited brief download in Markdown and JSON, paired brief publication (30023 and 30068), reviewed entity pages (30023), entity profile republish and requests for review (1985). Reuse [brief builders](../../src/shared/corpus-publish.js), [extraction publishing](../../src/shared/extraction-publish.js), [entity publication](../../src/shared/entity-page-publish.js) and the [publish gate](../../src/shared/publish-gate.js). | Preview exact public content, signing key and destinations. Exclude private case history, comparison reasoning and secrets. If only one event succeeds, show which, retain its receipt and retry the missing part. Respect flags and signer limitations. |
| **Resolve predictions** | Give due and undated predictions a Library review list with case filters. Replace the [prediction strip](../../src/portal/index.js#L499) and [resolution form](../../src/portal/resolve-form.js). Show competing resolutions, proof and supersession. | Resolve an imported undated prediction and a scheduled one using the right identity. Closing a research crux never resolves a prediction or adjudicates a claim. |
| **Verify and repair** | A quiet **Publication health** view compares intended publication, confirmed sends and observed relay holdings. The [current refresh](../../src/library/publications.js) collects events and a partial flag. It lacks the [reconciliation workflow](../../src/portal/reconcile.js). Rebuild that from the [signed journal](../../src/shared/event-journal.js) and per-relay observations. Include full refresh, missing-event repair, local-only inventory, and [archived media checks and mirroring](../../src/portal/blossom-view.js). | Simulate one accepting, one empty and one unreachable relay. Distinguish failed, unconfirmed, absent, remote-only and never published. Re-send the original signed event where available. No automatic signing, mirroring or publication. |
| **Move and recover an archive** | Put advanced public [pull](../../src/shared/relay-sync-pull.js) and [push](../../src/shared/relay-sync-push.js) in a clearly separate Settings area with previews, historical keys, legacy import, progress, cancellation and retry. Keep encrypted [Cloud Vault](../../src/options/options.html#L114), backup/restore and workspace consolidation in Settings. | Restore into an empty profile and compare source documents, editions, projects, links, triage, judgments, drafts and decision history. Test private versus shareable exports, skipped records and conflicts. Public pull alone cannot restore private work. |
| **Browse other identities** | Route explicit read-only viewer archives through Network or a distinct viewer mode. Preserve [identity provenance](../../src/portal/identity.js#L81), older publishing keys and entity ownership. Use a one-time settings migration for saved viewer preferences. Keep direct reads of the portal cache and viewer storage out of Library. Never treat the reserved sync key, a viewer or an entity as a personal publication signer by default. | A viewer-only key never changes Published by me, ownership, missing-event counts or the resolver identity. Verify offline, after a key change and after removing a viewer. |

### What can stay elsewhere

- **Reader** continues to own capture, full article editing, tagging, transcription and the general publish batch. Library should open the correct local edition or a clearly read-only published copy.
- **Side panel** already handles [case reports and collaboration bundles](../../src/sidepanel/index.js#L444). Keep key-bearing collaboration exports visibly separate from public briefs. Check that project-only sources are included or explicitly reported as outside the export.
- **Settings** retains identity, model and relay configuration. **Network** retains follows and discovery. Avoid duplicating these screens. Do not bring back the discontinued Saved, Notes or generic Open Questions views. Preserve recoverable data and keep source questions distinct from private research decisions.

## Retirement checks

1. **Record coverage before removing anything.** Build an offline fixture with an alias, two projects, a shared source, a signed-only pin, a changed edition, a repeated quote, a viewer, a failed relay, a private comparison and a closed crux. Compare IDs, membership reasons, omissions and publication statuses. A matching total can conceal the wrong edition. Investigate any event available only in the old cache before purging it. Preserve the journal, archive, audit database and authored workspace records.
2. **Demonstrate the work without the portal.** Keep the [Library isolation guard](../../tests/library-isolation.test.mjs). Run a build with the old route disabled. Cover the help-line comparison, an unrelated corpus, offline search, the proposal workflow, bulk import, predictions, export, publication repair and restore. Include keyboard, narrow screens, Back, reload, a second tab, offline and changed model flags. Check Chromium and Firefox where supported. Use disposable test identities and controlled relays.
3. **Move every entry point.** Replace the [side-panel dossier link](../../src/sidepanel/index.js#L400), [Settings sync link](../../src/options/index.js#L1791), [background menu and messages](../../src/background/index.js#L242) and old page actions. Check the old [dossier, sync and search routes](../../src/portal/index.js#L1488) including bookmarks. Provide a temporary route forward from old URLs if needed. Library never imports or opens the old portal.
4. **Run real casework before deletion.** Hide the old entry points reversibly. In two sessions on different days, find a known publication within 30 seconds, follow a question to previously unextracted evidence, reopen a private comparison and recover a project on another profile. Log any return to My Archive and the task that forced it. Restore access if work is stranded, a citation drifts or a private record escapes its intended scope.
5. **Remove the old bundle last.** After sign-off, retire the shell, handlers, build entry and obsolete UI tests together. Transfer behavioral tests and browser checks first. Update packaging, bundle budgets, smoke anchors, documentation and restore compatibility. Defer cleanup of the old cache until recovery is proven.

## Review evidence

This is a repository review and a proposed sequence. I checked the [prior usability review](../PORTAL_UX_REVIEW.md#1-the-surfaces-tasks-from-real-use-not-the-feature-list), both page implementations, shared services, surrounding entry points and tests. **580 focused tests passed** at the baseline. The five small checks above used synthetic records. I did not inspect a live user profile, make a paid model call or test public relay delivery for this review.

<details>
<summary>Focused test command</summary>

```sh
node --test tests/{library-*,portal-*,case-*,rag-*,hypothesis-*,extraction-*,relay-sync-*,archive-cache,corpus-publish,entity-page-publish,identity-profiles,vault-sync,import-book,known-unknowns-block,references-block,synthesis-review,entity-corpus-view}.test.mjs
```

</details>
