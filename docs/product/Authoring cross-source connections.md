# Authoring cross-source connections in Research Library

**X-Ray · Design proposal for the researcher · 21 December 2026**

Companion to [Research Library](Archive%20redesign.md). This proposes future comparison tools for the standalone Library. References to My Archive below document the behavior reviewed at `6fbdd98`. Keep its code, cache and screens out of the new workflow.

## The job

**The unit is a claim.** [Philosophy P2–P4](../PHILOSOPHY.md#p2--the-claim-is-the-atomic-unit) and [Constitution 4.1, 4.2 and 4.8](../CONSTITUTION.md#article-4--universal-principles) govern this workflow. Articles and videos supply the original words, attribution and edition. Two particular assertions carry the relationship. A shared topic, reply, mention or question alone establishes no such relationship.

**Working flow.** Choose **Compare claim** on a claim in Research, or open **Compare claims**. Keep the first assertion in view while searching the [Reader’s claim pool](../../src/shared/claim-candidates.js) and verified Library publications for a second. Select words and choose **Compare passage** when a claim is missing. **Keep private draft** stores only a private comparison. **Link claims** records the pair in X-Ray. [Review for Nostr](../USER_GUIDE.md#publish-a-comparison) checks the selected pair, signing identity, relays and outgoing tags. A public explanation starts empty.

“I already have the article, interview and response. Help me put the right passages together, decide exactly what connects them and give my work to the next person in a form X-Ray understands.”

**One authoring flow across reading and project search.** Reuse the [assessment design](../ASSESSMENTS_DESIGN.md) and the [dependency test](../CLAIM_DEPENDENCY_DESIGN.md). Leave the relationship undecided until the evidence warrants it. The existing overlay, Circle, network lookup, trust controls and ranking stay as they are. The examples and advanced retrieval ideas below describe research goals beyond the working flow.

This follows the [December archive decision](../journal/2026-12.md#2026-12-14--undo-case-bound-workspaces-one-unified-archive-for-rag-primary-selection) and [product vision](../VISION.md). One archive, optional cases, useful for a solo researcher, no protocol vocabulary needed to do the work.

## What I would do with the three URLs

Start with **Project → Import links** or open each existing capture. Check the transcripts, timestamps and gaps in coverage. Find a concrete claim in one source, then search for a second claim. Projects are optional.

| What the researcher notices | What they should be able to create |
| --- | --- |
| The hosts read from the response and raise a retention question. [Commentary, 07:21](https://www.youtube.com/watch?v=B773tKHO5Jo&t=441s) · [03:22](https://www.youtube.com/watch?v=B773tKHO5Jo&t=202s) · [Newsroom](https://newsroom.churchofjesuschrist.org/article/getting-it-right-clarifying-claims-church-abuse-help-line) | Check the exact words read at 07:21 against the statement. Compare only the proposition they share. A question about retention at 03:22 supplies a lead. Find an actual assertion about retention before linking it. |
| The Newsroom piece responds to Oyler by name. The interview contains his account. [Newsroom](https://newsroom.churchofjesuschrist.org/article/getting-it-right-clarifying-claims-church-abuse-help-line) · [Interview, 40:10](https://www.youtube.com/watch?v=rmJwmIbFpQk&t=2410s) | Isolate one assertion from Oyler’s account and the precise statement addressing it. Verify the call, time, speaker and scope. A named reference alone cannot establish a contradiction. |
| Both accounts describe a self-report. [Interview, 41:54–41:56](https://www.youtube.com/watch?v=rmJwmIbFpQk&t=2514s) · [Newsroom, final call](https://newsroom.churchofjesuschrist.org/article/getting-it-right-clarifying-claims-church-abuse-help-line) | Pin precisely the shared detail on each side. Review **Same assertion** (the existing duplicates relation) only if both claims assert that narrow proposition. Keep who prompted the report and what others knew separate. Two tellings do not establish independent corroboration. |
| Oyler recalls no question about immediate safety. The response describes a conversation about family support and three contacts. [Interview, 41:13](https://www.youtube.com/watch?v=rmJwmIbFpQk&t=2473s) · [Newsroom](https://newsroom.churchofjesuschrist.org/article/getting-it-right-clarifying-claims-church-abuse-help-line) | Leave the relationship undecided and choose **Keep private draft**. Identify which call and which safety question each speaker describes. Both accounts could be true. |
| The hosts frame the advice more strongly than the recollection about whether action was needed. [Commentary, 00:09](https://www.youtube.com/watch?v=B773tKHO5Jo&t=9s) · [Interview, 41:26](https://www.youtube.com/watch?v=rmJwmIbFpQk&t=2486s) | Compare “unnecessary” with “advised against” as paraphrases. Preserve who is reporting whose speech. Review the full exchange and distinguish permission, obligation and advice before writing a critique. An assessment of one paraphrase may fit better than a relationship between two claims. |
| A speaker infers something about recording from the level of detail. [Commentary, 10:22](https://www.youtube.com/watch?v=B773tKHO5Jo&t=622s) · [Newsroom](https://newsroom.churchofjesuschrist.org/article/getting-it-right-clarifying-claims-church-abuse-help-line) | Preserve the inference and ask what would distinguish audio, a transcript, intake notes and a summary. Search the corpus for the exact records, who held them and the relevant period. Leave the medium unresolved. |

These are research exercises using public transcript text and the statement. I did not verify the audio or view the underlying 2013 records. Before publishing verbatim quotes or clips, check the cut, speaker and surrounding audio.

### Why a fourth source matters

The commentary reads AP reporting. Follow the citation, retain the next paragraph and record AP as the source of the reported point. AP itself raised a retention tension in another matter in 2023. A host repeating AP adds no independent witness. [Commentary, 05:20](https://www.youtube.com/watch?v=B773tKHO5Jo&t=320s) · [AP summary, The Helpline](https://www.bishop-accountability.org/2023/12/takeaways-from-the-aps-investigation-into-the-mormon-churchs-handling-of-sex-abuse-cases/)

FLOODLIT has already connected the interview and the statement to testimony. Credit that research and separately verify its citation. In a different Arizona matter, Roger Van Komen distinguished record keeping “at our end” from records held by lawyers. The last word of that answer is on p. 25. On p. 36 he described handwritten notes destroyed by Family Services staff he knew. Keep the full turn across the page break and the later qualification. [FLOODLIT, chapter 4](https://floodlit.org/p-chapter-4-help-line/) · [Van Komen deposition, 18 May 2022, 24:22–25:6 and 36:10–21](https://bhroberts.org/records/XYNbob-TsWxHb/roger_w_van_komen_church_helpline_employee_states_that_merrill_f_nelson_handled_the_bishop_herrod_helpline_call_in_the_bisbee_arizona_sexual_abuse_case)

**Private working hypothesis** — The apparent conflict could involve different custodians or record types. **Test** — Ask for the category, custodian, creation date and retention policy applicable to the 2013 records, without requesting sensitive case contents. Evidence that the same office held the same record class it said it destroyed during the same period would strengthen the conflict. The other deposition cannot settle these facts or identify the medium. Preserve the tension in AP’s reporting.

## The authoring interaction

### 1. Find the second claim

**When the researcher knows the sources.** Use [Pin source](../../src/library/source-compare.js) to narrow both sides to two editions. Each pane has its own text view, claim search and selection. Choosing one assertion ranks the other side. Source pins last for the tab session and cannot serve as endpoints. **Compare selected claims** opens the ordinary claim editor.

Start from the article’s Research panel, All publications or the Library toolbar. Keep A visible while searching by assertion, quotation, speaker or source. Check both sides in context. Choose **Keep private draft** to retain a pair across sessions. Simply inspecting candidates writes no comparison records.

Show the current scope above the search. The first claim can come from the open article. The second starts with **All claims** from other sources, with a visible project filter and labels on outside results. A match from a previously assessed author can use a stored snapshot locally. Verify that author’s original signed claim before publication.

**Discovery without a query.** [Compare](../../src/library/claim-suggestions.js) ranks the original claim and quotation with X-Ray’s local BM25 search, named subjects, speaker attribution and compatible cached claim vectors. Existing local and published relationships are identified in either direction. Give new leads from different sources the first slots. Show why each candidate appears. **Differences** surfaces English wording and number changes. **Same speaker** orders statements by source publication date, keeping missing dates explicit. A change may reflect a remeasurement, a new period or a genuine contradiction. Leave judgment and publication to the researcher.

Store a reference to the original document and edition, selected words and surrounding text, speaker/role, page or time range, and any stable claim, comment or quote ID. A ranked search chunk is a locator hint. Reopen the retained source before making a claim. Resolve repeated quotes, stale edits, missing transcripts and uncertain speakers explicitly. For remote-only publications offer a retained copy without overwriting a local draft.

### 2. Work on two selections at a time

**Semantic investigation.** [Review the evidence](../../src/library/investigation.js) from a selected pair, filtered source lists or a single claim against the corpus. The [evidence checks](../../src/library/investigation-model.js) use the Library’s exact edition and passage resolver with fuzzy matching disabled. [A dedicated prompt](../../src/shared/llm-investigation.js) runs through the existing gated corpus-links job after an explicit review. Request identity covers the model, prompt version, editions and evidence. Results require two exact quotes, existing claims from opposite sides, a bounded observation, a competing interpretation and a check. Record missing coverage and withheld suggestions. A lead is a prompt for human inspection. It cannot set a relationship, populate an explanation or publish anything.

Keep each assertion above its original words. **Change A** or **Change B** replaces one side. **Swap claims** changes the direction. A separate draft per order avoids reversing a prior decision. On small screens stack the selections above the same controls.

- **Source context.** Include attribution, title, date when available and edition. A citation or a response in the source can suggest where to look. A researcher must still identify two claims.
- **Passages.** Show original wording, editable assertion, speaker, cited intermediary, date and location separately. Reuse an existing claim or promote an attributed quote. For raw text open a compact version of the Reader claim form in place. One selection can produce several claims. Split composite statements, preserve exact text and mark only the intended pair. Never create a claim from an unanswered question or attach a commenter's words to the host.
- **Choose meaning deliberately.** Start with no relation selected. **Supports**, **Updates** and **Depends on** run from A to B. Use the necessity test for dependency. **Contradicts** and **Same assertion** apply to both sides. For a contradiction, compare subject, time, scope and definition. Ask “Could both be true?” A private draft can stay undecided.
- **Proposed search extensions.** With one side pinned, search by the other speaker's name, an exact phrase, matching canonical questions, cited sources, dated answers and existing links. Group by original source. Show the reason for each match. Keep manual pairing available without a model. For a case, let researchers bring accepted or pending **Suggest links** proposals into the same comparison. Keep provenance, prior dismissals and rejected reasons.
- **Proposed batch review.** Keep a private list of proposed connections, missing evidence and questions. Review or skip one pair, keep the first claim, then link it to the next. Warn if the same relationship already exists. Offer to open it. Existing link creation can return the original record, so never imply the new rationale replaced it.

### 3. Check exactly what will be published

**Private reasoning** and **Public explanation** are separate fields. Full backups include private comparisons. Shareable copies omit them. Drafts stay out of public sync, article publication and the Reader’s queues. **Link claims** adds ordinary claims and a relationship to the shared data model, eligible for future sync. The draft rationale stays private.

Review shows which signed claims will be reused and which need publication, along with the signing identity, edition, location, text, direction, public explanation, relays and outgoing tags. Recheck the reviewed events before sending. Skip unrelated pending judgments. No article is published or edited through Compare.

For a timed link, prove both claim references resolve, the relevant claim has a usable time anchor and the signed relationship points at the correct endpoints. If one half fails, keep the draft and retry the missing part. Separate local save, signing, relay evidence and an independent lookup. If an old comparison changes, preserve editions and make corrections explicit. Keep a citation usable even when the original page disappears.

## What already works and where the path breaks

| Current path verified in the checkout | Design consequence |
| --- | --- |
| [Reader selection](../../src/reader/index.js#L3016) carries a quote, context, source hash and available page or diarized time selectors. The Quote shortcut here opens a claim form. [Standalone quotes and questions](../../src/reader/atoms-panel.js) have a separate path. [Quotes → Claim](../../src/portal/rag-quotes-tab.js#L310) copies speaker, wording, anchor and source. | Reuse those inputs. Distinguish a speaker’s words, a normalized assertion and the researcher’s own open question. Verify the actual time selector after promotion. |
| [Link evidence](../../src/reader/claim-extractor.js#L462) already searches across local claims, assessed foreign claims and recently seen network claims. It displays claim and host, defaults to Contradicts, and needs an existing target claim. [Candidate search](../../src/shared/claim-candidates.js) also matches quote, speaker and URL. | Let researchers bring back raw passages and create the missing claim without leaving the pair. Avoid a default judgment. Reuse [canonicalization and deduplication](../../src/shared/evidence-linker.js#L341). |
| [Ask / Retrieve](../../src/portal/rag-view.js#L971) replaces selection with up to 18 eligible hits on each query. Current actions include opening Reader by URL, synthesizing and filing sources. [Case evidence](../../src/portal/evidence-block.js) includes inbound and outbound citations. [Suggest links](../../src/portal/links-block.js) works on existing case claims with an optional model. [Triage](../../src/portal/synthesis-review.js#L62) can create ordinary links. | Keep an explicit selection across queries. Stage suggestions for review before creating publishable links. Cases remain optional. Preserve the existing accept/dismiss workflow. |
| [Media](../../src/reader/media-modal.js) handles outbound citation roles. Existing events may also include article response metadata. | Preserve historical records as context. Compare authors claim relationships exclusively. |
| [Relationship builder](../../src/shared/metadata/builders.js#L279) puts the link note in the public body. [Reader publication](../../src/reader/index.js#L6591) can sweep all ready judgments when enabled. [Public sync](../../src/shared/relay-sync-push.js#L490) separately plans unpublished records including claims, quotes, questions and links. | Private comparisons need genuinely separate staging. Review both publishing paths. A disabled Reader flag alone is insufficient. |
| [Context projection](../../src/shared/context/projection.js#L597) indexes relationships by both claims. [Existing rendering](../../src/overlay/render.js) distinguishes details, contradictions and whole responses. [Circle lookup](../../src/shared/context/circle-index.js), [relay lookup](../../src/shared/context/relay-pull.js) and [media resolution](../../src/shared/context/media-time.js) already exist. | Use these unchanged as the acceptance test. Do not promise the same visibility for every saved object. No new discovery rules or public event kinds proposed. |

**Publication mapping for engineering.** Claim links use two 30040 references and a 30055. For the Reader path, [selection](../../src/shared/assessment-publish.js#L94) needs both endpoints resolvable and assessment publishing enabled. Preserve third-party coordinates. Symmetric pairs are canonicalized. Updates point later → earlier. [Story-change links](../../src/shared/assessment-taxonomy.js#L105) point earlier → later and use [forensic publication](../../src/shared/forensic-publish.js). Legacy claim-level `contextualizes` cannot serve as a new link. Assessments concern one claim. A captured 30072 question or 30073 quote has its own meaning and does not substitute for a 30040 endpoint.

### Historical reproductions at `6fbdd98`

I ran the following in memory using the repository modules, synthetic inputs and a stubbed extension environment. No signatures, live relays, user records or installed-extension behavior were tested. All 198 existing tests in the 17 focused test files passed. The two failures below appeared in separate checks that passed one module’s output into another. Capture both as regression tests before making changes.

- **Working.** Build a commentary capture with a response targeting the Newsroom URL, two claims with different source URLs, one timed to 41:50, and a duplicates link. Feed them to `buildPageContext` as a second user's followed events. The response appeared on the target. Both claim details resolved the other source, the media selector resolved to 2,510 seconds and the duplicate created zero contradictions.
- **Historical response metadata.** Article reconstruction at that revision dropped a response tag. Keep compatibility with existing records separate from authoring claim relationships.
- **Missing replies.** Pass a synthetic parent and reply, each a long question, through [YouTube parsing](../../src/shared/platforms/youtube-comments.js#L198), then [comment indexing](../../src/shared/rag/chunker.js#L1158) and [question detection](../../src/shared/rag/question-extract.js#L58). Two comments parsed. Each downstream step kept only the parent and rendered its author as `[object Object]`. The parser emits `children` and an author object. These consumers expect `replies` and stringify the author. Check [FAQ formatting](../../src/portal/rag-questions-tab.js#L67) too.
- **Coverage.** [Capture](../../src/shared/platforms/youtube.js#L813) depends on what the page loaded. Current ranked indexing takes the first 120 qualifying comments in tree order, drops text under 25 characters, truncates at 1,400 characters and uses article or cache time. YouTube can supply only relative date text in this path. The question candidate scanner has a separate cap of 80 comment questions. Those limits cannot define the whole corpus.

Use one comment adapter across browse, exact search, question detection and promotion. Retain native ID, parent chain, original display name, account ID if available, full text, original date label and precision, capture evidence and any referenced playback time separately. Reindex retained trees. Expose uncaptured replies and unresolved dates honestly. Keep a paginated exact search over all available permitted text and versions, separate from ranked excerpts, with an inventory of searchable, missing and unsupported records.

## Advanced research from the same selections

### 1. Ask the same question across the archive

Start from existing **Questions / FAQ** clusters or a researcher’s private question. Use the actual question and answer from each source, plus a separate column for material the source never addresses. Allow a split when a cluster combines differently scoped questions.

Choose a question, person or organization, and date range. Put the original wording of the question above each answer. Show who asked, who actually spoke, whether they were quoting somebody else, their role at the time, and the surrounding exchange. Alongside an interview, display a response, amendment or documented action. A verified action needs its own dated source. Keep a policy, promise, reported action and observed outcome distinct.

Offer **Then / Now**. “Then” shows only material demonstrably available at the selected date. Distinguish event, first publication, revision, capture and first verified public availability. A document about 2013 published later belongs in the later view. A missing date goes into **Timing unknown**. “Now” adds subsequent evidence and corrections with a visible explanation of what changed.

For a consistency test, compare the same speaker applying the same principle to different subjects. Hide names on the first pass. Reveal material differences, new information and exceptions before suggesting a double standard. Never infer motive or evasion from a missing answer. Search both aligned and challenging examples using the same inclusion rule.

### 2. Trace a sentence through its retellings

Start from an attributed quote. Follow the speaker, intermediary and original-source fields, then compare the precise language. Pin each step as a potential clip or citation.

Select **Who said it first?** to follow a paraphrase through transcripts, headlines, clips, article revisions and citations. Pair each retelling with the closest original. Highlight differences in actors, quantities, qualifiers and what was required or merely permitted. Show the first located version in the searched collection and the limits of that search. Earlier publication alone does not prove influence.

Preserve the speaker change when a host reads an article and then comments on it. Let the user play the edited clip, hear the surrounding question and answer, and compare the reply. When the same original appears in several reports, show which detail they all derive from it and where a reporter did independent work. Provenance belongs to each assertion, since a single article can contain both.

### 3. Search the audience and test a prediction

In the selected corpus, filter to **Comments** and choose **All captured** or **Examples**. Include comments without timestamps in source-level search. Only link one to a particular moment when there is a timestamp, quotation or explicit reviewer link. Preserve the parent and thread. Keep platform comments distinct from X-Ray reviews, private notes and speaker statements.

| Real lead, paraphrased and anonymized | Useful next step |
| --- | --- |
| A viewer argues that reporting should be mandatory. [Interview comment](https://www.youtube.com/watch?v=rmJwmIbFpQk&lc=Ugzcvrnb0uApVl-laZp4AaABAg) | Separate a proposed standard from a claim about what the law required at a given time and place. |
| A viewer generalizes the records issue across court cases. [Commentary thread](https://www.youtube.com/watch?v=B773tKHO5Jo&lc=Ugyu51g5zjv57vedg6N4AaABAg) | Turn it into a checkable question. Which cases actually involve the same custodian, type of record and period? Search for exceptions too. |
| A viewer recalls noticing the records issue on hearing the response. [Commentary thread](https://www.youtube.com/watch?v=B773tKHO5Jo&lc=Ugwg6n816pgR_wdNCNJ4AaABAg) | Search earlier editions and time-stamped discussions. A retrospective recollection alone cannot establish when the observation was made. |

**For a defensible audience study**

1. Define the population, sources, date window, languages, sort order and unit of analysis first. Display platform total if known, captured, unique, searchable, timing eligible and matched counts separately, with skipped reasons. Show top-level posts and replies separately. A relevance-ranked page is a source of leads.
2. To describe the captured corpus, offer a reproducible random sample stratified by source, period and thread type. Save the sampling frame, seed, selection rule, duplicate handling and denominators. Weight unequal sampling fractions for pooled estimates or report strata separately. Show common readings, dissent and counterexamples. Select illustrative quotes after coding. Distinguish the share of comments from the share of distinct accounts. Neither can establish public opinion from a partial capture.
3. For **Who saw it coming?**, freeze the question, deadline and resolution test. Hide subsequent outcomes when coding. Require a verifiable pre-cutoff version of the words. Separate explicit forecasts, observations, questions and later recollections. Preserve wrong, vague, edited, missing and unresolved examples alongside hits. Prefer a second independent review for contested classifications. Credit the insight without profiling or humiliating individuals.
4. Keep a private path back to the original thread and edition. Default public outputs to anonymized paraphrases, review identifying details and omit sensitive personal information. Comments can document audience interpretation or point to evidence. Verify factual assertions against the underlying sources.

### 4. Try to break a story before publishing

Write the strongest defensible sentence, its best rival explanation, and a finding that would distinguish them. For each sentence in a script, show **directly supported**, **inference**, **disputed** or **needs a source**, with the reviewer and relevant passages. Let users disagree with these labels. Remove one origin and all the retellings that rely on it. Show which sentences lose support and what still stands. A structural dependency is different from an estimate of truth.

**Worked edit.** Replace a proposed line asserting the calls were recorded with a narrower, checkable line about the Church citing 2013 records without specifying their medium. Put the audio hypothesis and the question for the spokesperson in private prep. [Statement](https://newsroom.churchofjesuschrist.org/article/getting-it-right-clarifying-claims-church-abuse-help-line) · [Commentary, 10:22](https://www.youtube.com/watch?v=B773tKHO5Jo&t=622s)

| Use case | Deliverable the person can actually use |
| --- | --- |
| Video essayist such as Shoe0nHead | A sequence of source moments for **setup → apparent contradiction → missing context → narrower conclusion**. Each clip has an in/out time, lead-in, full exchange, edition and source link for the description. |
| Roundtable such as The Fifth Column | One page per disputed question. Include a short playable exchange, strongest objection, what the speakers agree on, and the next question each guest could answer. Separate host, guest and quoted voice. |
| Reporter | A dated chronology, original-document requests, claims still relying on one source, questions for each party, responses received and a correction log. Track outreach privately. No automatic sending. |
| Legal researcher | Preserve the preceding question, objection, complete answer, witness, capacity, docket, jurisdiction and transcript page/line spans. Distinguish allegation, testimony, exhibit, finding and holding. Check the applicable date and later treatment before relying on authority. |

All four can produce **public source notes** with clickable timestamps, pinpoints, scope, corrections and open disagreements. The author's drafts, contact information, discarded leads and private questions stay out of exports by default.

## Proposed build and review order

1. **Start with two claims and one decision.** Search from an interview assertion, reuse or write the other claim and keep the comparison private. Return to the quotations after reload. No model, signer or case required.
2. **Publish one comparison.** Implemented for two claims. Whole-source pairs are rejected by both the Library and the publication path. [Connection tests](../../tests/library-connections.test.mjs) exercise both directions through the existing context projection without the author’s private data. The [Library browser walk](../../tools/smoke/library-walk.mjs) uses a disposable signer and simulated relay. Live delivery still depends on the reader’s relays and trust settings.
3. **Scale the researcher’s work.** Add same-question comparison, saved selection sets, source history, opt-in suggestions and comment studies. Test a reply beyond item 120, a short objection, a match beyond character 1,400, missing dates, edits, duplicate coverage, unresolved speakers and a comment mentioning 03:22. That time must never date a forecast.
4. **Make the output defensible.** Connect existing [hypotheses](../../src/shared/hypothesis-map.js), [dependencies](../../src/shared/case-dependencies.js) and [counterfactuals](../../src/shared/case-counterfactual.js) to the selected evidence. Extend single-claim removal to shared origins. Export one segment outline and a citation appendix. Have a second researcher challenge the strongest sentence against the originals. Verify private reasoning stay out.

**Proposed acceptance test.** With the captures prepared, compare the current workflow against the proposed flow. Ask five researchers to create one justified connection, keep one unresolved comparison private and find a qualifying reply. Target four completing all three unaided, at least halving median time to a first valid link, with no wrong-speaker, reversed, falsely contradictory or accidentally published records. If the bottleneck is locating passages, improve retrieval before expanding the relationship controls. Treat private disclosure, silent citation drift or a lost response as release blockers.
