# Research Library

**Product and usability review · Proposal for feedback · 21 December 2026**

This proposal started with a review of X-Ray at `6fbdd98`. The [user guide](../USER_GUIDE.md#research-library) covers the working Library, research panel, private comparison drafts and selective publication from Compare. Project-wide retrieval remains proposed.

## The problem

“I know I published this article. I want to find it, read what it actually said, see who disagreed, and come back tomorrow to the question I still can't answer.”

Today the article is one row in a list of events. The user must understand where the signed copy lives, where the local research lives, and which tool can search it. That knowledge is the cost of every investigation.

**Research Library opens on the reader's own publications.** A headline opens the text. A claim opens the surrounding evidence. Compare keeps the first assertion in view while the reader finds a second.

### Decisions from the maintainer

**Saved, Notes and Open Questions have been removed from Research Library.** Retain prior private records for recovery. Any future proposal needs a separate design review covering purpose, Nostr kinds, visibility, sync and existing data. Questions captured from sources remain reviewable evidence in Research.

- **Research Library is independent.** Keep My Archive available separately until all necessary workflows have replacements. Build each feature inside the Library, including Projects. Share X-Ray records and services. Do not import portal code, read its database, or send users there.

- **Published by me** covers everything published under my identity, including work I captured from other authors. Keep source authorship visible.
- Reading should lead first to **investigating claims, comparing sources and asking across a project**.
- A comparison may remain a private draft. Creating an ordinary claim link and publishing a reviewed pair are explicit actions.

**Research follow-up.** [Authoring cross-source connections](Authoring%20cross-source%20connections.md) describes how to find and link two claims and check what will reach existing X-Ray surfaces. Articles and videos provide context for the claims.

### First session

Imagine revisiting [the collider case](../../EXAMPLE-case-briefs/case-brief-will-cern-generate-a-black-hole.md#cruxes-of-disagreement). One source cites the number of collisions in nature. Another asks whether the resulting particles would be stopped. Both mention cosmic rays. A keyword match alone cannot tell you if they disagree.

1. Open **Research Library**. Recognize the article by its headline, original outlet and cover. Click the headline.
2. Open **Research** and choose **Compare claim** beside the assertion about collision frequency.
3. Search for “white dwarf stopping” to find a second claim. Check the project scope or widen to **All claims**. Read either passage in context.
4. Look for the precise assumption connecting collision frequency and stopping. If the relationship remains uncertain, choose **Keep private draft**.
5. Tomorrow, open **Compare claims** and return to the pair. Choose a relationship only when you can defend it from the cited words.

The investigation succeeds even if nothing is published, no model is configured and the answer is still unknown.

## The interface

### 1. Browse

Use the separate **Research Library** entry point and a quiet navigation column. The default view is **Published by me → Articles**, newest publication first, across publishing clients. A visible **All publications** choice includes other published work. A separate **On this device** view makes unpublished material findable without a signer. **Projects** provide shortcuts into the same archive.

| Visible on arrival | One action away | Only when needed |
| --- | --- | --- |
| Identity, search, publication scope, readable headlines, bylines, dates, excerpts | Filter by year, outlet, author, format or project. Switch to a compact list. Select multiple items. Add sources. | Details, versions, original links, publishing client, relay receipts, raw signed event and repair |
| Named projects and Compare claims | Project sources, claim search, private comparisons | People, graph, timelines, predictions, assessments, audits, synthesis, brief and export |
| A small status indicator only if action is needed | Library tools, refresh, identity and read-only viewing, imports | Full resync, reconciliation, backup, legacy consolidation, provider and index settings |

**Why this layout.** The reference is the ease of finding a long-form read in a consumer app. [Primal describes its reading and publishing products here](https://primal.net/about). The X-Ray-specific design choice is to keep project context a single step from the text. The first screen has no chart, job log, key string or table of event types.

- Give the title the strongest contrast. Use restrained violet for selection and actions, a neutral surface, a system sans for controls and a readable serif for headlines and prose. Show real publisher covers and video thumbnails by default. Check the local cache before downloading a missing image. Offer a cached-only preference. Use a text-only row when an image is unavailable.
- The main row opens the article. Details has its own button. Preserve query, filters, sort, loaded page, focused row and scroll on Back. Keep reading position by version. Offer previous and next within the same results. A background refresh offers **Show new articles** without moving the list under the pointer.
- Search within the named view immediately by title, outlet, byline, tag or URL. Group matching passages beneath their sources as the local index becomes available. Show the active scope and a way to widen it. **Ask** starts a research query. Typing into search never invokes a provider.
- Bulk actions appear after **Select**. Show selected count and destination, allow adding to a project and exporting citations. Report added, already present, needs a local copy and failures separately. Undo only the changes just made. Removing a bookmark, project tag or local copy are different operations. Keep destructive actions out of bulk selection initially. Explain references at risk before local deletion and preserve signed history.

### 2. Read

Replace the feed with a clean reading column in the same tab. Keep Back, source, author, version, **Research** and a project shortcut available. Use a comfortable 62–72 character measure, adjustable type, generous line spacing and the original structure of tables, math, figures, PDF pages and timed transcripts. Include a distraction-free reading option.

**Published by me** opens the exact signed edition. **On this device** opens the chosen local edition. Both start in reading mode. A visible version switch appears when the text differs. Editing a local capture remains explicit. Never let viewing the publication replace a draft.

Reuse the [Margin design](../MARGIN_DESIGN.md) for passage interactions. Light emphasis marks located claims. An optional index lists claims with jump links. Select a passage to start a comparison even if nothing was extracted. A proposed claim stays labelled until reviewed. Keep captured third-party comments, quotations, machine suggestions and my commentary distinguishable.

### 3. Investigate

Keep the first claim visible while searching for the second. Show original wording, title, speaker, available location and **View in context**. Let the user change one side or swap the claims. A passage needs an explicit assertion before a relationship is available.

**Scope is a promise.** A named project searches just its eligible sources. An article in several projects offers a choice. Without a project, offer the archive or a project picker. A starting passage from outside the scope stays labelled **Outside this project** and excluded from answers unless explicitly added. **Add to project** changes membership, never search scope silently.

- Show explicit supports, contradicts and updates links with their origin. Otherwise say **Related passage**. A similar phrase is insufficient evidence of agreement. Offer the primary source and reveal when two excerpts share one source. Preserve minority positions, missing context and competing accounts.
- **Ask this project** returns matching passages and coverage first. Optional synthesis names the provider and the material to be sent before it runs. Only selected, eligible passages enter the answer. Numbered citations return to exact evidence. Distinguish quoted text, model interpretation and unanswered points. If no passage supports a statement, show the gap. Never quietly broaden the search.
- Keep provider settings, embeddings and reranking controls out of the reading path. Local keyword retrieval and manual comparison still work without credentials.

### 4. Return to the work

Each **Project** is a view of an existing X-Ray case. Start with its sources and provide access to claim search. One source can belong to many projects.

**Compare claims** brings back private comparisons. Choose the pair to review its two assertions, their original context and the intended direction.

A comparison never silently expands project membership. Widening search scope leaves the project unchanged.

Keep a private draft separate from ordinary X-Ray records. **Link claims** creates a relationship available for later sync. **Review for Nostr** shows exactly which claims and link will be published. Keep private reasoning out of public records.

### Essential states

| Situation | Response |
| --- | --- |
| No signer or no published work | Surface available local captures immediately, plus identity setup, import and refresh. Distinguish an incomplete check from a genuine empty result. |
| Missing article after switching devices | Show last successful check, coverage, account and refresh or sync. Read an available signed copy immediately. Explicitly save a local copy before workflows that require one. |
| No source URL or different local text | Read the signed text and cite its event. Explain the unavailable action. Offer compare versions. Never silently attach the published passage to today's URL text. |
| No results or partial index | Show filters, number of eligible and searchable sources and skipped reasons. Offer clear filters, retry, add sources or expand scope. |
| Passage changed or missing | Show the saved quotation, date and edition with **Couldn’t locate in this version**. Offer the retained edition or manual reattachment. |
| Narrow window or keyboard navigation | Collapse navigation into a labelled menu. Compare stacked passages under the same question. Restore focus after Back, expose all pointer actions by keyboard, support zoom, high contrast and reduced motion. Never rely on hue or hover alone. |

## What needs to change underneath

The following findings come from the checked-out source and previous [UX review](../PORTAL_UX_REVIEW.md). They are separate from a live-profile usability test.

| Impact on a task | Current behavior | Recommended change |
| --- | --- | --- |
| Misleading ownership | [Identity resolution](../../src/portal/identity.js) separates owned and viewer keys. The [portal](../../src/portal/index.js) builds a combined list from the cache. A local publish stamp can survive recapture. | Scope by verified event author on every render, including cached and offline views. Derive the edition independently. |
| Misleading project scope | In [Ask / Retrieve](../../src/portal/rag-view.js), the target case preselects where to add results. Retrieval and graph expansion can use the full archive. | Enforce membership before ranking and again through expansion, citation, export and answer generation. |
| Reading obstructed | Both headline and info button open the inspector. The [inspector](../../src/portal/inspector.js) has two different Reader actions. | Route the headline to a stable edition. Keep the inspector under Details. |
| Research interrupted | [Local records](../../src/shared/archive-cache.js) hold bodies, while the main list starts from published events. | Make local captures browsable and preserve the edition for each side of a private comparison. |
| Attention divided | [Portal chrome](../../src/portal/index.html) stacks identity, tabs, facets, timeline, status and reconciliation before the list. | Give each tool a home in the task it serves. Keep diagnostic detail accessible. |

### Implementation boundaries

1. **A standalone Library.** Build from the [Library cache](../../src/library/database.js), [event journal](../../src/shared/event-journal.js), local captures and verified results from the X-Ray worker. Default to the active publishing identity. Let the user explicitly include corroborated historical identities. Exclude viewer-only, unrelated entity and backup keys. Never infer authorship from byline, client, matching URL or a local boolean. A confirmed receipt or verified relay record is evidence of publication. Pending and assumed-only attempts belong in status. Show freshness separately.
2. **One publication per current address.** Apply existing replacement rules after identity filtering. Retain exact event IDs for citations and available history. Sort by the published event's creation time, labelling updates where known. The source date can be much older. Include ordinary long-form articles from any client, even without an original URL. Distinguish brief and entity-page markers. Keep all other signed material accessible via All publications and Details. Audit the [Library publication types](../../src/library/browse-model.js) against sync and journal coverage, including attributed quotes and questions. Show unsupported formats and incomplete history honestly.
3. **A version-aware reader.** Use the [Library reader](../../src/library/browse-article.js) for signed editions. Open a local copy in X-Ray’s separate Reader through the worker for explicit editing. Match work by event and body identity, using URLs for discovery. Confirm before materializing a relay-only source. Preserve local text on clashes. Use [context projection](../../src/shared/context/projection.js) and anchor resolution in a non-editable layer. Keep citation and highlight markup out of source Markdown.
4. **One archive, optional projects.** Respect the [December decision](../journal/2026-12.md#2026-12-14--undo-case-bound-workspaces-one-unified-archive-for-rag-primary-selection). Use [case membership](../../src/shared/case-membership.js) and stable case IDs. Explain sources linked through claims that remain after removing a manual tag. Separate eligibility for local search from availability to read. Filter every retrieval path by permitted document IDs, including private material exclusions. A multi-source item must never smuggle in out-of-scope text.
5. **Private comparisons and navigation.** Preserve the selected edition, claim and original words. Reopen the same pair and direction. Allow a private draft without adding any pending publication records.
6. **Performance.** Page lightweight metadata first. Fetch full bodies on demand. Avoid repeating whole-store reads or indexing before showing a shelf. Cancel stale searches, preserve running analyses on refresh and isolate identity changes. Test warm and cold starts with thousands of publications and long transcripts. Proposed warm targets on the maintainer's machine are a usable first page within one second and local filter feedback within 200 ms.

## Delivery and decision points

| Step | Usable outcome | Suggested review |
| --- | --- | --- |
| 1 · Browse and read | A separate extension page using real published records, identity filtering, local fallback, direct reading, Back and Details. The original entry stays available separately. | 10 minutes. Find three known articles including one captured from someone else and one from another client or device. Verify date, author, version and return position. |
| 2 · Investigate | Project shortcuts, source management, claim selection, claim-level comparison and genuinely scoped retrieval. | 15 minutes. Compare a disputed claim, inspect both originals, then try a query whose best match is deliberately outside the project. |
| 3 · Review a pair | Private comparison drafts, local claim linking and selective publication. | Reopen a draft, compare both claims in context and verify which events leave the device. |
| 4 · Review feature coverage | Verify specialist tools, deep links, backup and recovery in a real case session. Keep My Archive until the maintainer confirms that the needed replacements are complete. | 5 minutes. Find imports, an existing case, a person, a missing publication and sync repair without coaching. |

**Release checks.** Exercise ownership changes, foreign viewers, old clients, two editions of one URL, missing metadata, pending vs confirmed sends, offline start, failed index, mixed-project graph links, stale citations and private-data exclusions with fixtures. In Chromium and Firefox test the rendered journey by keyboard and pointer, including reload, Back, failure recovery and a second tab. Confirm no unexpected external requests. The latest [walk ledger](../SMOKE_TEST.md#walk-ledger) does not establish that the new end-to-end journey works.

**Proposed success check, 14 days after the first complete preview.** In two real research sessions, find a known publication within 30 seconds without the inspector, compare two claims in the intended project and resume at least one private comparison on another day without repeating the search. Ask a first-time reader to find and open an article unaided. Record observed friction manually, with no usage tracking.

**Reconsider if** ownership, scope, edition or privacy fails even once. Keep the old route available until corrected. If browsing still sends the user to another client, fix recognition, coverage and ordering before adding more tools. Record accepted changes in the project journal.

**Deferred** — public commentary authoring, a new social feed, workspace partitions, automatic verdicts and a new search backend. None is needed to validate the path from published article to a private, resumable investigation.
