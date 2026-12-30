# X-Ray — End-to-end smoke test

Use this checklist for pre-release and cross-cutting changes in Chromium
and Firefox. Start with [setup](#setup). The [walk ledger](#walk-ledger)
records actual runs. Older numbered sections are regression recipes from
specific phases. For current names and availability check the
[user guide](USER_GUIDE.md) and [feature switches](USER_GUIDE.md#25-feature-flags).
Use disposable identities, synthetic sources and controlled relays.
Keep credentials and key-bearing files out of reports.

## Current regression checks

Run `npm run smoke` after building. It covers the seven page boots,
the Research Library and extraction review. The following manual checks
extend that coverage. Record any skipped browsers, services and roles.

| Area | Steps and expected evidence |
|---|---|
| Identity and brand | Compare the toolbar and tab art with each [page heading](../src/shared/brand.css). Narrow the side panel and open a context card and a note editor. Check that the title and buttons remain readable. Settings → User guide should open the current guide. |
| Capture and review | Follow the [first investigation](USER_GUIDE.md#your-first-investigation). Reload the same URL with one changed sentence, then a counter-only change. Check the word diff and published baseline. Accept one quote and one question, check attribution, and inspect the result after reopening. |
| Library and cases | Compare two sources, inspect a verbatim passage, save to a project and reopen the brief. Switch signing profiles and check that the local case remains visible with its original authorship. |
| Ask / Retrieve | With vector search and reranking off, find a distinctive sentence and open the source. Restrict by case and confirm unrelated sources disappear. Test optional enrichment and cited answers separately with approved test services. |
| Media and analysis | Compare direct cloud with a companion job and check the disclosure before sending. Inspect small-asset uploads on open and cancel a large archive job before authorization. Check the provider name and destination when switching models. |
| Sync and recovery | Compare a full backup, a shareable file and a signed bundle. In a second clean profile, recover Cloud Vault with the original primary and verify notes and original bytes. Preview and cancel a public push. Confirm no event was sent. Test a partial relay failure separately. |
| Context and Network | Create a passage note and YouTube timestamp. Test local-only lookup, Circle Sync with a second person and explicit URL discovery separately. Verify attribution, URL filters and what happens on an unfollow. |

## Walk ledger

Walks **performed**, dated — not walks owed. An empty row means nothing
was walked, never that nothing is outstanding
(`.claude/skills/verification-engineer` Standard 8). A completed walk
that goes unrecorded is indistinguishable from one never run, which is
how `ROADMAP.md` came to advertise finished walks as pending for weeks.

| Date | Walk | Result |
|---|---|---|
| 2026-08-11 | **NIP-07 publish, real signer (nos2x, Chromium)** — Settings → Signing → NIP-07, provider detected, capture + publish from the reader | **PASS.** The T2 verification gate (`nip07-client.js` — pubkey/kind/tags/content/`created_at` equality + BIP-340 `verifySignature`) did NOT reject a real signer. Converts T2 from argued-safe to observed-safe; no test in the suite executes this path. |
| 2026-08-11 | Options → Signing load + method switch, after the `web_accessible_resources` restore | **PASS** (same session). Settings renders, tabs work, method selectable and saveable. |
| 2026-08-15 | **Transcribe Anywhere — LT.6 acceptance walk, AssemblyAI engine** — a PowerPress/Blubrry podcast episode page (`mormondiscussionpodcast.org`, the same site family as the named slice-1 target), captured and transcribed end to end | **PASS**, on the second attempt. The first attempt found the wave's headline case broken: no Transcribe button, and three stacked blockers behind it — the media-hint detector was blind to `<a href="….mp3">` PowerPress links, yt-dlp could not resolve the page URL at all (only the direct file URL), and the pre-download duration guard refused any file whose duration a probe could not establish, which is every direct `.mp3`. Fixed in `b9d4976`; the walk then passed with the AssemblyAI engine. **Local (WhisperX) was NOT exercised** — this machine has no `HF_TOKEN` and reports `device: cpu`. LT.1–LT.5 and LT.7–LT.14 remain unwalked. |
| 2026-08-15 | **Direct cloud transcription — DC.1 acceptance walk (DC-2, DC-3, DC-4, DC-6)** | **PASS.** Three episodes transcribed end to end through the direct route on the maintainer's Mac, **from a fresh browser profile** (no companion-era extension storage: no engine preference, no port, no token, `localTranscription` off — so the direct-ONLY code paths were the ones exercised) — `architectureofabuse.com` (PodBean) and Mormon Discussions with the companion service RUNNING, then a rerun with the service **STOPPED**, which also passed. The stopped run is the one that matters: it is the only observation that can establish the direct path has no hidden companion dependency, and no unit test can reach it (the module imports no function from `transcriber-client.js`, but that is an argument, not evidence). The URL-consent dialog fired and named the address being sent — DC-5's disclosure clause and THREAT_MODEL G8's corrected bounding claim observed working rather than asserted. First attempt on the PodBean page FAILED ("Transcoding failed. File type text/html" — the mp3 was in schema.org JSON-LD the detector did not read; fixed in `22d9d94`, which also made the direct route refuse a page URL before spending an API call). **Not a hotlink failure** — `mcdn.podbean.com` serves a non-browser agent a 302 and no 403, so kill criterion 2 still has no evidence against it. **DC-3 PASS** — a job survived a service-worker teardown mid-run and RESUMED the same provider transcript id rather than submitting a second billable one. Observable by no automated layer, and the reason the background handler answers one request and returns instead of looping. **DC-6 PASS** — the published event carries `extraction-method: assemblyai-<model>`, byte-identical to what a companion-routed AssemblyAI run publishes, with no transport in it; the "Wire format: none" claim is now observed on a real signed event rather than argued from unit tests. **DC-4 mechanism PASS** — the provider's own failure text surfaced verbatim ("Transcoding failed. File type text/html") and nothing silently fell back to the companion, which is the behavior the row tests; the specific hotlink-protected case was not exercised, and DC-4 stays a STANDING measurement for kill criterion 2 rather than a one-time pass. **Not confirmed: DC-1** (flag-off ⇒ the engine absent from the picker) **and DC-5's picker sub-line wording** — both cheap, neither blocking. |
| | **DC.1 §5 acceptance criterion** | **MET except one clause, deliberately deferred.** Three transcripts by the direct route, **on a FRESH BROWSER PROFILE** — the never-configured state — and **one of them with the companion service verifiably stopped**. **(a) "A machine where the companion has never been installed" — SATISFIED.** The fresh profile is the faithful reproduction and is what the criterion can actually test: the extension has no filesystem check anywhere, it probes `127.0.0.1:<port>/health` and gets connection refused whether a companion is absent or merely stopped, so what distinguishes a newcomer is the EXTENSION's own storage — empty flags, no engine preference, no port or token. The host machine still carries the companion on disk, which the extension has no way to know and never asks; the direct path touches no part of it (`uv`, Python, GPU, `HF_TOKEN` are all unreachable from it). Worth more than the criterion: this is the direct-ONLY configuration (`localTranscription` off), which is where BOTH defects found on 2026-08-15 were reachable and where a walk on the maintainer's configured profile would have sailed past them. **(b) One transcript feeding a claim or an entity page — DEFERRED by the maintainer 2026-08-15**, to be satisfied during real corpus-building rather than manufactured for the walk. That is the better evidence: the clause exists to test whether these transcripts are USEFUL, and casework answers that where a staged run would not. Revisit at the §5 check date (2026-10-01, or the release tag after DC.1, whichever comes first). Transcript-count reading recorded rather than assumed: §5 says "three transcripts produced with no companion service running" and a strict count of runs-while-stopped is 1; taking all three as qualifying, because the stopped run establishes the independence that qualifier exists to test. Disagree with the arithmetic here rather than rediscover it. |
| 2026-08-16 | **DC.2 — the companion-free state** (DC-7, DC-8, DC-9) + a direct-path regression check | **PASS, all four.** Observed by the maintainer on the reloaded build: (1) DC-9 — a YouTube capture shows "AssemblyAI (direct)" greyed with its reason, and clicking explains instead of starting a job; (2) the REGRESSION check — a podcast capture still offers the direct engine normally with its cost line, so the availability gate did not over-apply and break the working case (this was the worst possible outcome of the change and it did not happen); (3) DC-7 — the Options panel reads amber "Not installed" rather than red "Not running" with terminal commands; (4) DC-8 — no surface in a direct-only configuration instructs the user to install or start a companion. DC-7/DC-8 were walked on the FRESH PROFILE (direct-only), which is the configuration they describe. |
| 2026-08-16 | **DC.2 + DC.3 acceptance walk** (DC-7..DC-11) + three regression checks | **PASS, all rows.** On the maintainer's machine across both profiles. DC-7/DC-8 on the FRESH direct-only profile: the Options panel reads amber "Not installed", and no surface instructs the user to install or start a companion. DC-9: a YouTube capture greys BOTH direct engines with their reason and explains on click. DC-10: a Deepgram (direct) run transcribed a real episode end to end. DC-11: tearing the worker down mid-request produced the persistent amber "may still have been charged" banner on the next run, with no auto-retry — the inverse of DC-3, observed. Regressions: the captured show notes survive adoption; the companion path is unchanged. **The walk found five defects that the whole test suite was green on**, each fixed and guarded: the consent dialog named AssemblyAI while running Deepgram; `priorSubmission` was returned and consumed by nothing; the charge notice used the single-slot `toast()` and was overwritten by the success toast milliseconds later; adoption read `a.markdown || ''` and so replaced every generic capture's body with its own transcript (pre-existing, older than all three slices); and yt-dlp's ANSI colour codes leaked into the error banner. A YouTube 403 seen mid-walk was yt-dlp being blocked upstream, NOT a regression — confirmed by the maintainer after a yt-dlp update. |
| 2026-08-23 | **Book import — chapter reachability, naming, idempotence** (PR #341 soak walk) | **PASS, all three.** Observed by the maintainer on the branch build: (1) artifacts-list chapter titles open in the reader with content; (2) the book entity page's Captured-content lines open the same way; (3) re-importing the same EPUB left 31 chapters and one book entity — no growth — with titles now leading with the book name and junk spine pages named by their spine ids. First PR merged under the soak rule: used in a real session on the branch before merge. |
| 2026-08-23 | **Diagnostics ring — self-test walk** (PR #343 soak) | **PASS.** Maintainer pressed Log test entry → Copy diagnostics on the branch build and pasted the result back: build header (`0.8.0 90dbfb7`) followed by the ISO-stamped `[options] diagnostics self-test` line — capture, flush, read and copy all observed working end to end. The walk itself was the fix's second iteration: the first suggested trigger (a keyless transcribe refusing) was unreachable because the DC.1 picker routes that case to Settings, which forced the self-test button into the design. |
| 2026-08-23 | **Paid-Substack transcription via companion cookies** + the PR #345 soak walk | **PASS, both.** A members-only wethefifth.com post transcribed end to end via companion-routed Deepgram (~26s) once TRANSCRIBER_COOKIES_FILE/HOSTS were verifiably loaded. The failures on the way in were config-invisibility, not code: identical `url must be a string` errors with and without the env set, resolved only after the companion gained a startup `cookies:` line and a /health cookies field. #345's capture fix verified by the maintainer's own diagnostics paste — both transcribe failures landed in the ring with timestamps, where the previous copy had come back empty. |
| 2026-08-23 | **Portal UX PR-4 — header imports inherit the active case** (PR #346 soak walk) | **PASS, both.** On the branch build with a case active: (1) a URL import's status line ended "· added to case" and the library refreshed itself; (2) a re-import of the 31-chapter EPUB reported "· added to case" and the chapters appeared in the case view — the maintainer's books-join-the-case ruling observed working on its first exercise. |
| 2026-08-23 | **Portal UX PR-6 — the back stack** (PR #347 soak walk) | **PASS (3); 4 surfaced a defect, not a failure.** (3) Case → Across workspaces → ← Back returned to the CASE, where main dumps you in the library. (4) The two-hop person path could not be exercised: the case view showed no "People & organizations" section although the case has people entities — that section is built ONLY from `p` tags on PUBLISHED claim events (case-view.js ~417), so locally-tagged entities never appear until a claim naming them is published. Filed as a follow-up (local-first people section). |
| 2026-08-23 | **Portal UX PR-2 — string truth** (PR #349 soak walk) | **PASS.** Header "X-Ray — Archive"; identity chips "your signer" / "seen in your published events" (raw tokens gone); "Unpublished local items (86)"; "key ownership proof" badge; inspector reads "View published copy (read-only)" with the field labelled EVENT ADDRESS. C1's vocabulary verified UNTOUCHED as designed ("Local ledger says 68 published", "remote-only"). Empty-state check skipped — archive resolves normally. Settings: opens on Capture Page (no longer force-jumps to Signing), no first-run banner, "Active method: Local — npub1wmqrxfjvz…" — the signing-banner defect this walk surfaced (Settings claimed "not configured yet" on an archive with 68 published events) is fixed and verified in the same PR. |
| 2026-08-23 | **Portal UX PR-7 — tab layering** (PR #350 soak walk) | **PASS.** Library strip paints All / Articles / Claims / Cases / Entities and stays stable; Comments (391), Accounts (204) and Other (37) fold into "More ▾" with their counts intact; picking one from the menu renders it as a real tab beside the menu so the active filter stays visible. No count changed — the computation was deliberately untouched and is guard-pinned. |
| 2026-08-23 | **Portal case view — People & organizations, local-first** (PR #351 soak walk) | **PASS.** People tagged locally now appear on the case dashboard with nothing published, each chip reading `Name · N sources · M published claims`, with a **dossier →** chip beside it; the fold carries its count in the title (`People & organizations (N)`) and remembers its open state. Fixes the 2026-08-23 field report on the PR #347 walk ("there is not people and organizations in the current case even though there are definitely people entities in it") — the section had been built ONLY from p-tags on published claim events. |
| 2026-08-23 | **Agent walk — the capture marker, AW-2…AW-7 (agent)** · dist `0.8.0 · main · 8126952` | **PASS 2–5 and 7; 6 PASSED THE PRODUCT AND FAILED THE ROW.** Driven through claude-in-chrome by the agent; the human flipped Capture automation on and reloaded the card. AW-2 BBC article → `{stamp: ok, title: "The people who think AI might become conscious", len: 14776}`. AW-3 Substack (astralcodexten) → `ok`, post title, 8299. AW-4 YouTube → `ok`, title with the " - YouTube" suffix, 10055 (after a 9s settle). AW-5 re-capture of AW-2 by full navigation via example.com → `ok` again, 14758. AW-6 PDF → `stamp: ok, contentType: application/pdf` where the row had said `undefined`: the content script runs in Chrome's PDF viewer and hands off to the Phase 18 PDF route — the PRODUCT was right, the row (and the skill's failure table it was copied from) was stale; both corrected in this commit. AW-7 Web Store → unscriptable by the connector; the marker survived in the tab URL after 4s, the only observable — PASS as rewritten. Console filtered `X-Ray`: no messages (tracking starts at first read — see the row note). Four reader tabs + one PDF reader tab opened outside the group. **AW-1 (flag OFF) PASS**, run last after the human flipped the flag off: the same BBC URL → `{stamp: "flag-off", hash: "#xray:capture"}` with the real headline as the title — the page loaded fully, the marker was seen and REFUSED, and it stayed in the address bar (only a fired capture strips it). Inert by default, as the security half requires. The walk ends with Capture automation OFF. **Full AW section PASS (agent), 7/7 as corrected.** |
| 2026-08-23 | **Portal UX PR-3 — import panels swap in one click** (PR #353 soak walk) | **PASS.** With Import transcript open, one click on Import book brought up the BOOK panel (the old behaviour only closed the transcript panel and needed a second click); Import book again closed it; the book panel now has a Close button. |
| 2026-08-23 | **Portal UX PR-5 — visible ⓘ inspector opener + timeline caption** (PR #354 soak walk) | **PASS.** Every Library row shows a small ⓘ after its title and clicking it opens the inspector exactly as the title click does (screenshot: ⓘ on every ACCOUNT row). Under the timeline, unbrushed, the caption "Drag across the bars to filter by time"; after dragging a range the caption is gone and the ✕ 8/21–8/22 chip sits in the head. |
| 2026-08-23 | **Portal UX PR-8 — header regroup + identity fold** (PR #355 soak walk) | **PASS, 4/4.** Header shows three controls (Add ▾ · ↻ Refresh · ⋯). Add ▾ → Import book opened its panel; Add ▾ → Import URLs with the book panel open swapped in ONE click; Import URLs again closed it; the menu resets to "Add ▾" after each pick. ⋯ → Across workspaces opened the graph and ← Back returned. The identity line reads "Showing events signed by 76c03326…0039 ▸" and opens to the chips, viewer box and Identity settings (▸ → ▾). With localTranscription ON, Add ▾ lists 🎙 Transcribe a URL… (the OFF case is unit-tested). |
| 2026-08-25 | **Session-record quota eviction** (PR #359 soak walk) | **PASS.** On a session area that had been FULL an hour earlier (the field failure), a fresh capture registered with no quota toast and published normally — the first write evicted stale records silently, exactly the self-heal designed. |
| 2026-08-25 | **Forensic Accept in place** (PR #360 soak walk) | **PASS.** Accepting one proposal turned its row into "✓ … recorded"; every other proposal stayed on screen; the subject picker did not move; no scroll jump. |
| 2026-08-25 | **Claim proposals — Accept all + Link all covered** (PR #361 soak walk) | **PASS** (second round; the first walk failed and diagnosed the covered-fold dead end). On an all-covered article fold: the covered section opened itself, explained the duplicate refusal, and "Link all covered (N)" resolved the atoms to their existing claims with a running count — no minting, no reload. The first-round observation is the design input of record: after reader Accept-alls, every fold was covered and the block offered no controls at all ("every fold is similarly devoid of Accept"). |
| 2026-08-25 | **Suggest shape-repair round + dossier bandText fix** (PR #358 soak walk) | **PASS, both halves.** Retry half by field evidence: the morning's six consecutive shape failures gave way to three completed Suggest runs — 72, 60 and 86 proposals on a long diarized transcript (screenshots on record). Dossier half confirmed post-merge on the main build: the LDS-church dossier (269 claims · 22 articles) assembled with its Captured content dates after a stale pre-fix bundle first reproduced the crash — the maintainer's walk path (People & organizations → chip → dossier →) is now the documented route, recorded here after the initial "I don't know how to find an entity dossier" report. |
| 2026-09-24 | **Corpus reduce as a JOB — rows 20.m + 20.n** (PR #374; agent walk, headless Chromium 141, fresh profile, `api.anthropic.com` stubbed in-process with a valid SSE tool-use stream, a dead proxy as the backstop — no spend, no traffic left the machine; an independent verifier re-ran the script, 18/18 checks) | **PASS.** 20.m: reload 15 s into a 60 s reduce, reopen the case → "A synthesis for this corpus is still running in the background — Analyze corpus… attaches to it"; the confirm ended "(no new synthesis call)"; **one** reduce request in total; the brief rendered; the `xray:llm-job:default:corpus-reduce:…` key was acked (gone) after the brief rendered. 20.n: worker stopped 15 s into a 75 s reduce (CDP `ServiceWorker.stopWorker`, the internals page's Stop) → a new worker instance woke on the next poll and ~2 s later the status read "Synthesis failed: the service worker restarted during the call, so its result was never produced. Retry re-runs only the synthesis stage — the per-article extracts are cached and free — but that synthesis call is billed again."; the old "retry cheap" copy never appeared; the retry made map 0, reduce 1. The in-worker heartbeat was seen rewriting the record ~every 20 s. **Limit, stated plainly:** Playwright's attached debugger switches off MV3 idle termination, so this walk proves reattach/dedupe across a reload and the honest failure after a kill — it cannot show whether a long REAL reduce now completes without DevTools attached; the maintainer's next large Analyze is that observation. Three small notes from the walk fixed on the PR (previous-brief sentence on failure, elapsed counter anchored to the record, the 20.m key shape). |
| 2026-09-24 | **PDF link annotations — real-world PDF** (PR #391 soak walk) | **PASS (Chrome); Firefox not walked.** The maintainer, on the branch build, captured a web PDF that links to other sites from the toolbar. They reported the check as passed against its Expect line: 🎙 Media… → "Outbound links — how they're cited (N)" appeared, each row was labelled with the words the link sits on in the PDF, and hovering a row showed its URL. Which PDF and how many links were not reported. This is the first real-world observation of the Phase 27 PDF-link path, which had never produced a link since pdf.js 6 (JOURNAL 2026-09-24). Those row labels are the anchor text each `link` tag publishes. The optional Firefox step was skipped; the change uses no browser-specific API. |
| 2026-09-24 | **Option C — the named refusal, and legacy entities after the upgrade** (PR #324; **AGENT walk, headless** Chromium `--headless=new`, a brand-new profile per case — not a human soak row; outcomes from the PR's 2026-09-24 comment) | **PASS (agent).** In the reader, an article was captured, a name drag-selected, and the tagger's "New as: person" clicked. On the PR build with no local primary — under default signing and under NIP-07 — the popover read "Create failed: Entity identities need a local primary identity to derive from — create or import one under Settings → Signing. …" and no entity, key or tag was written. With a primary seeded from fixture key TV1, the entity was created with `derived_from` = TV1's pubkey. `main` before the PR silently created one with a random key (`derived_from: null`), the behaviour the PR removes. An independent verifier re-ran these and seven more cases on head `1bdb167`, including explicit Local and NIP-07 with a primary: 11/11 matched, no page or console errors. The legacy half ran in node over the real modules with a `chrome.storage` stub, not in a browser: an entity `main` made with no primary kept its pubkey after the upgrade, `restoreDerivedKeys()` left it alone, and `LocalKeyManager.signEvent` gave a valid BIP-340 signature (a tampered copy failed). This covers the creation half of the walk NIP07_IDENTITY_KICKOFF §6 owes ("entity creation under Local and under NIP-07 (expect the refusal without a local primary, derived creation with one)"), at one door, the entity tagger. **Not on the record:** §6's "one entity-tagged publish under NIP-07", and the other creation doors §6 names — "the claim modal's picker", "the sidepanel import", `createCase`, and "the LLM review's accept-all". |
| 2026-09-24 | **pdf.js 6.2.108 → 6.3.289 — PDF capture, PR build against `main`** (PR #387; **AGENT walk, headless** Chromium 141 `--headless=new`, three locally served PDFs opened via `?pdf=<url>`, a fresh profile per build — in place of the human PDF row RESET_PLAN §9.1 set for #376; outcomes from the PR's 2026-09-24 comment) | **PASS (agent), confirmed by an independent re-run.** The reader's `extraction.method` named the engine that ran (`pdfjs-6.3.289` vs `pdfjs-6.2.108`). Text + images (core fonts, a JPEG photo, a PNG chart): markdown byte-identical across builds, two figures each, identical figure pixel hashes. CJK (non-embedded fonts that need `dist/cmaps/`): all six `.bcmap` loads OK, full CJK text, markdown byte-identical. JPX + JBIG2 (need `dist/wasm/`): all four decoder assets loaded, both figures decoded, markdown byte-identical. No page errors and no failed pdf.js asset requests; the runtime assets are byte-identical between builds apart from two LICENSE files. Found on the way, present on `main` too: PDF links were dropped on every capture (fixed by #391; its row is above), and the extension's CSP blocks pdf.js's `.wasm` decoders, so it uses its JavaScript decoders (slower, still correct). |
| 2026-09-24 | **Key store — extension pages stop erasing each other's keys** (PR #392; **AGENT checks, headless** Chrome with the real extension — not a human soak row; outcomes as reported in the PR body, which does not date each check) | **PASS (agent).** Three reader tabs, the side panel and the Settings page were all loaded before any write, then each wrote keys, including the side panel's identity save and forget and Settings' restore. Concurrent creates from two pages kept 12 of 12 keys. A workspace switch made in one page while another stayed open: the open page followed it, and its write landed only in the new workspace. A replace-all backup restore raced a key write in 7 interleavings: "It was never undone, and no key came back." The original repro script fails 20 of its 41 checks on `main` and passes 41/41 on the PR. Firefox not run. |
| 2026-09-25 | **Instagram URL identity** (PR #368 soak walk, maintainer, branch build) | **PARTIAL: 1 PASS, 2 FAIL.** (1) A reel opened from a profile's Reels grid: PASS (verdict as reported; no details given). (2) A reel reached by in-app navigation in the Reels viewer (`/reels/<code>/`) captured with title `Jeff Dye on Instagram: "No one cares about self driving cars"`, AUTHOR blank, no Instagram chips or profile block, PUBLISHED blank, and URL `https://www.instagram.com/reel/DcwbjmXy0B5` (no trailing slash). That is the generic extractor: the URL grammar did not know `/reels/` (JOURNAL 2026-09-25). Fixed on the branch. An agent replay (headless Chromium, fake instagram.com) shows the Instagram path, the constructed URL and the author. **Re-walked 2026-09-25 on the fixed branch (`b1520d1`): PASS.** The maintainer reports that every retest step passed: scrolling two reels on in the Reels viewer (`/reels/<code>/`), the grid regression, and a direct `/reels/<code>/` load (verdict as reported; no details given). |
| 2026-09-25 | **The five remaining single-call LLM passes as JOBS — rows LJ.a–LJ.d** (agent walk on the branch, headless Chromium 141, fresh profile, `api.anthropic.com` answered by a canned SSE tool-use stream patched into the worker's `fetch`, the smoke launcher's dead proxy as the backstop — no spend, no traffic left the machine; 43/43 checks, then 53/53 on the re-walk after the security review) | **PASS after one fix the walk forced.** LJ.a: a reader reload 12 s into a 45 s Quick audit; the second click reattached, the button read "⏳ Auditing… 27s" (the record's clock — a page clock would have read ~15 s), the audit imported ("8 modules valid, 1 prediction"), ONE call in total, and the `xray:llm-job:default:audit-run:…` key was gone after the import. LJ.b: a CDP `ServiceWorker.stopWorker` mid-call gave "Audit failed: the service worker restarted during the call, so its result was never produced. Quick audit makes a new call, billed again." — still on the audit status line after the 7 s toast was gone — and the same honest copy, naming Suggest edges (LLM)…, on the portal's callback + `lastError` transport. LJ.c: a portal reload mid–Suggest links left the finished run on disk un-acked; the next Suggest links rendered it with no second call and the key was acked after the save. Suggest edges across a round trip to the library: kept, then shown free on return — **this is the check that failed first**: the case view is only HIDDEN behind the library, so the first cut (release on `isConnected`) acked a result nobody could see and the next Suggest paid again; fixed as `isShown` (`portal/dom.js`) with a unit test that fails on the old rule. LJ.d: a side-panel audit that finished while another view was up waited on disk and rendered on return, one call. Forensic Analyze subject: rendered and acked through the real transport. **Re-walk (the worker's door):** X-Ray's real content script, in a web page served on loopback, sent all four job ops through its own isolated world (CDP `Runtime.evaluate`) and each came back "LLM jobs answer extension pages only" — no model call, no job record written or removed; the same `find` from the portal was answered by the runner, and a portal start presenting another request's scope key was refused at the worker ("LLM job scope key does not match its request"); rows A–G passed again unchanged. **Limit:** the attached debugger keeps the worker alive, so LJ.e (a real call past 5 minutes, no DevTools) is unobserved |
| 2026-09-25 | **LLM jobs — hand check 1, a real Quick audit in Chrome** (maintainer, branch build, real key) | **PASS on the rerun** (the maintainer's verdict; no further detail given). First attempt: "Audit failed: Unknown LLM job pass: audit-run." on the audit status line and as a toast — not a valid run: the reader page was the branch build while the service worker still ran `main`'s (that string exists only in the worker's job runner, and `main`'s allowlist holds three passes). Reloading the extension card and re-capturing the article cleared it, which confirms that diagnosis: an unpacked extension's pages load from disk on open, but its worker can keep running the build it was registered with until the card is reloaded. Checks 2 (the same Quick audit in Firefox) and 3 (a pass running past ~5 minutes with no DevTools attached): **SKIPPED by the maintainer** (2026-09-26) — unobserved, not passed; both are in the "Not yet walked" note below. |
| 2026-09-29 | **Newest models + the account model list** (PRs #407 and #408 smoke, maintainer, #408 branch build loaded as a separate unpacked copy in Chrome, real key) | **PASS 1–4; 5 not applicable.** (1)–(3) Suggest on a never-analyzed article with **Claude Opus 5.5**, **Claude Sonnet 5.5** and **Claude Fable 5.1**: proposals appeared each time (verdict as reported; no further detail given), so every pass now reaches these models on `auto` tool choice and returns its tool. Not observed: whether a forced tool would still 400 on them (no request was sent that way). (4) The account check: no error line under the Model dropdown and a fresh `fetched_at` in `xray:llm:discovered_models`. (5) No "Newer — not yet verified with X-Ray" group appeared, so no discovered model has run a pass — unobserved, not passed. Soak (one casework session on the maintainer's usual install, CONTRIBUTING) still owed for both PRs. |
| 2026-09-29 | **Soak: PRs #407 and #408** (maintainer, everyday install — the main checkout switched to #408's commit `1fec289`, own archive and key) | **PASS** ("soak ok", the maintainer's verdict; no further detail given). One casework session with the branch loaded, per CONTRIBUTING's soak rule. |
| 2026-11-14 | **Re-capture banner and tweet capture, after PRs #417 and #411** (maintainer, everyday install in Edge, the `main` build of 2026-11-12; both PRs had merged with the soak waived) | **1 FAIL, then PASS on the re-walk; 2 did not test the case asked for.** (1) A YouTube video (2 h 20 min, archived two days earlier) captured again raised "Content changed since your last capture" with most of the transcript marked. The maintainer: "the majority of the detected differences are near the timestamp breaks". Their screenshot shows the header's Views line changed (1,734,097 → 1,773,844), and sentences moved from the start of one paragraph to the end of the one before, with the next paragraph's time stamp moved (0:56 → 1:00). No changed word is visible in the part of the screenshot that can be read (the header and the first dozen paragraphs). A false alarm: JOURNAL 2026-11-14, fixed in the PR that adds this row. **Re-walked 2026-11-14 on the fix (PR #445, `2dc6ed0`): PASS.** Asked "Does the same video now capture with no banner on this branch's build?", the maintainer answered "Pass" (verdict as reported; no further detail given). The everyday checkout's `HEAD` read `2dc6ed0` at the time; that it was rebuilt and the extension reloaded is as reported, not observed. A targeted re-walk, not a soak session. Firefox not walked. (2) An article with an embedded tweet was archived, published, refreshed and archived again: no banner. Both captures were made by the same build, so this shows two captures of a tweet page agree. It does not exercise the one-time hash change for a page archived before #411, which stays unobserved. |
| 2026-11-16 | **Baseline before the RESET_PLAN R3 refactor** (issue #449; `main` at `3775a55`, Windows 11, Node 24.18.1: the gates, `npm run smoke`, then an **AGENT walk, headless** — Edge 157.0.4341.46 `--headless=new`, a fresh profile, one invented article page and a stub NIP-01 relay both served on loopback, the smoke launcher's dead proxy as the backstop; no live site, no real relay, no API key, no spend — not a human soak row) | **PARTIAL: what a headless agent can reach works, with one defect (issue #468); what only a person can see is unobserved.** **Gates.** `npm install`, `npm run build` (ten bundles), `npm run lint` (0 errors, 250 warnings), `npm run lint:js` (every file at its baseline), `npm run check:version` (0.8.0 twice) and `npm run check:budget` (8970.6 of 9033.0 KiB) exit 0. `npm test`: 3549 tests, 3542 pass, 7 fail — the seven Windows-only failures of issue #448 (two fixture-hash tests, five path guards), and none beyond them. **`npm run smoke`.** Playwright's own Chromium (build 1248) would not start on this machine (`spawn UNKNOWN`; started by hand, Windows reports a side-by-side configuration error), so the smoke is **unobserved on Chromium here**. With `XR_CHROME` set to Edge: `pages` PASS (network, options, portal, reader and sidepanel each reach the ready stamp with no error) and `ma6` PASS, 9 s in all. **Walk: 56 checks, 54 pass.** Two controls first: the observers saw a canary exception and a canary `[X-Ray]` console.error, and a navigation to a public https origin died at the proxy. Then, by section row. (S.1, S.2, O.1, O.2) Settings opens on Signing with the first-run banner and "not configured yet"; the three default relay rows render; Remove ×3 → Add relay → Save → reload leaves the one relay; New identity… → Generate & switch → Save reads "Active method: Local — npub1…", after the rotation confirm. (0.4, 2.1–2.4, 7.1, 7.3) The toolbar **handler** — called in the worker as `chrome.action.onClicked.dispatch(tab)`, never clicked — opened a reader tab with the title, AUTHOR, PUBLICATION, PUBLISHED and URL, ten paragraphs, the outbound link kept and the page's nav and footer left out; the captured tab kept its URL and markup with nothing injected; the Markdown tab kept the list numbered 14 and 15; Reader → Markdown → Preview → Reader left the content hash alone; the `articles` row carried the reader's hash. (0.5, on `about:blank` in place of `chrome://newtab`) The same handler opened Settings and the worker logged why. (4.1–4.3) A real mouse drag over a name opened the popover with the search box filled in; "New as: person" made the entity (`derived_from` = the signing pubkey), underlined the name and added a chip; a second mention took the existing entity from the results list. (5.1, 5.2) "Add as claim" opened the modal with the sentence filled in; saved with an About entity and ⭐ key, it showed a card and marked the passage. (4.3a) Captured again unchanged, nothing published: the same hash, no "Content changed" banner and no archive banner after a 6 s wait, one archive version, the tag and the claim back (the name underlined at its first mention only, which is how `rehydrateEntityMarks` is written). (2.7, the failure path) Publish to a relay that refuses the connection (`ws://127.0.0.1:1`): "Published: article REJECTED by all 1 relays, 0/1 entity profile, 0/1 claim, 0/1 relationship. …", nothing marked published, the button back to "Publish". (2.7, 2.15, 4.7, 5.6, 5.7, S.5) Publish to the stub relay: toast "Published: article on 1/1 relays, 1/1 entity profile, 1/1 claim, 1/1 relationship."; the relay received kinds 30023, 0, 30040 and 32125; every id and BIP-340 signature verified with the repo's own `crypto.js`; the article was signed by the Local identity, its `x` tag the hash shown at capture, its first `r` the page URL, one `link` tag with its anchor text and no `cites`, a `p` tag for the entity's own key, which signed the kind 0. The archive row was marked published with the event id and the claim showed 🌐. (7.15; 7.7 without its Load archive step) The published, unedited page captured again raised no banner, and a second publish sent one 30023 with the same `d`, the same `x` and a byte-identical body. My Archive and the entity browser, each opened as a tab: the article read back from the stub relay ("Articles 1 Claims 1 Entities 1"), the entity listed with 🌐. One changed word ("safe" → "unsafe") against a prior captured since the publish: "1 paragraph edited"; Show changes struck the old word and inserted the new one in that paragraph alone; Dismiss removed the banner; the displaced versions were kept. (7.5) The relay archive banner offered the published copy, and Load archive brought back its body and its hash. (7.3a, and the first half of 7.3b) 🗑 named the article, "its 3 prior versions" and what is KEPT; the row went and the claim stayed. No uncaught exception on any page; the only console errors were the refused relay's. **The two failed checks have one root — issue #468.** After the publish, a re-capture in which only "Updated 3 hours ago · 1,204 views" had moved raised "Content changed since your last capture … 2 paragraphs edited", and Show changes marked nothing but backslashes. Three more runs narrowed it: with an unpublished prior, no banner; with no escaped character in the body, no banner; with a published prior and one changed word, "2 paragraphs edited" where one changed. The second failed check, on row 2.5, is the gap JOURNAL 2026-09-30 already records: the Preview tab, and the body after Load archive, show `5 \* 3`, `\[1\]` and `final\_budget\_v2\_draft` with their backslashes. **Not observed — a headless walk cannot see it:** a click on the toolbar icon, `Ctrl/Cmd+Shift+X` and the right-click menu (the handler ran, its triggers did not); the worker going to sleep and waking (the attached debugger keeps it alive); any live site, so no platform handler, no MAIN-world script on a real page and no CSP-strict page; a real relay, and how another client shows the events (2.8); NIP-07 and bunker signing; Firefox; the entity browser in the browser's own side panel; a profile that already holds data, or an upgrade across schema versions; the OS notification behind row 0.5; whether any surface looks right. Out of scope and not walked: LLM passes, transcription, PDFs, cases, audits, backup and restore, the Network client. The 2026-11-14 row's live-page captures in Edge were made on this source: `git diff 2dc6ed0 3775a55` touches only this file. The walk script is a one-off kept outside the repo, so this row cannot be re-run from a checkout. **Handed to the maintainer, not run:** five checks, written out in the PR that adds this row — the everyday profile's own data, a publish after the worker has slept, the three real capture triggers, a tweet and a Substack post on the live sites, and Firefox. |
| 2026-11-24 | **Pre-refactor baseline — maintainer checks 1–5** (issue #449 follow-up; maintainer, everyday Chromium-family profile on macOS, freshly built `main` at `503a5e9`) | **PARTIAL: 1–2 PASS, 3–5 SKIPPED by the maintainer ("not priority").** (1) Existing data in My Archive and Entity Browser: **PASS** (verdict as reported; the five tab counts were not reported). (2) Publish after the service worker slept ≥ 2 min to a real relay: **PASS** (verdict as reported; toolbar-icon capture trigger confirmed via check 2). (3) Remaining capture triggers (`Cmd+Shift+X` and right-click menu), (4) live X tweet and Substack handlers, and (5) Firefox: **SKIPPED by the maintainer** as not priority — unobserved, not passed; listed in "Not yet walked" below. Maintainer accepted 3–5 as skipped to close #449. |
| 2026-12-18 | **Dec 15–17 feature wave (PRs #488–#495)** — unified archive & bidirectional Relay Sync (#488), Blossom media archiving + inline image linking (#489/#491/#493), TypeSafe Jev classification/triage/sponsors/cleanup/vision (#490), multi-provider OpenAI & Google Gemini LLM integration (#492/#495), and local In-Page & YouTube Overlay (#494) | **PASS (single-user surfaces); Circle Sync UNOBSERVED.** Maintainer tested all features in the Dec 15–17 wave except multi-user NOSTR Circle Sync (currently sole user, so cross-user Circle Sync remains unobserved). |
| 2026-12-30 | **Agent, headless Chromium, disposable profile** on #512 plus the guide and branding changes | **Passed** `pages`, `library` and `ma6`. Checked the shared icon reference and rendered header mark on all seven extension pages, including an in-page note editor. Captured a synthetic article. Firefox, real providers, public relay writes and multi-user Circle Sync were outside this run. |

**Outstanding manual coverage** includes NIP-46 signing, real multi-user
Circle Sync, a complete LT.1–LT.14 run (some individual transcription
paths have been walked), DC-1 and DC-5 wording, and a model job lasting
over five minutes without DevTools attached. Check Firefox sender handling
and discovered models separately. Historical gaps in K9, K15 and the
Settings capture action need rechecking against the current UI. See
[release readiness](STATUS.md#release-readiness) for more context.

> **Capture model (no FAB).** There is no in-page floating button or
> capture panel. Trigger capture by **clicking the toolbar icon**,
> pressing **`Ctrl/Cmd+Shift+X`**, or **right-click → "Capture this page
> with X-Ray"** — each extracts the page and opens it directly in the
> **reader**. Signing status shows on the **Settings → Signing** "Active
> method" line (not in-page); a prior capture surfaces via the reader's
> archive banner on re-capture (there is no FAB archive badge).

## Setup

```sh
git clone https://github.com/bryanmatthewsimonson/xray.git
cd xray
npm ci                  # Node.js 22+
npm run build           # twelve bundles
npx playwright install --no-shell chromium
npm run smoke
npm test                # must exit 0 — a hardcoded count here rots silently
```

### Chrome / Chromium / Brave / Edge

1. `chrome://extensions`
2. Enable **Developer mode** (top-right toggle).
3. **Load unpacked** → select the repo root.
4. Pin the purple [X-Ray icon](../icons/icon-48.png).

### Firefox (latest stable; 128 ESR if you can)

1. `about:debugging#/runtime/this-firefox`
2. **Load Temporary Add-on…** → pick `manifest.json` at the repo
   root.
3. Firefox unloads temporary add-ons on restart — re-load as
   needed.

### Test prereqs

Run `npm run smoke:setup` for a disposable install check. For manual
publishing tests use a dedicated test profile. In Setup choose Research
& Publish and Custom (Advanced) so the individual controls are available.
For the disabled header rules, capture a captioned YouTube video, open
its transcript and confirm the text matches the video.

Have these set up in the test browser:

- A signing identity. Pick one method up front to drive the smoke
  test from a known-good baseline:
  - **Local** (default) — Settings → Signing → **New identity…** → enter a label → **Generate & switch**.
    No external dependency. Fastest path for first-time setup.
  - **NIP-07** — install [nos2x](https://github.com/fiatjaf/nos2x)
    or [Alby](https://getalby.com/) with at least one identity, then
    Settings → Signing → **NIP-07**.
  - **NSecBunker** — point at a running bunker WebSocket and click
    **Test connection**.
- For Phase 6 sync testing: a separate browser profile (Chrome
  user-data-dir or a fresh Firefox profile) so you can simulate
  "second device".

---

## Pass criteria — abbreviation key

- ✅  expected, observed, no surprises
- ⚠️  works but with a known caveat noted in `JOURNAL.md` or this doc
- ❌  bug — open a separate issue (see "Reporting" at the end)

---

## Agent-runnable subset

> **Machine-run in CI since 2026-09-07** (`npm run smoke`, `tools/smoke/`):
> `pages` — every extension page loads, runs its init to the ready
> stamp, and throws nothing — is machine-run and GATING on every PR.
> The MA.6 extraction-review walk is machine-run and ADVISORY until the
> flip (criterion and date in `docs/JOURNAL.md` 2026-09-07); read its
> artifact on any red. Until it gates, the MA.6 rows below still owe a
> human at release time. The sections below describe what an agent
> driving a real browser can additionally cover.

A subset of this checklist can be driven by a browser-aware agent
(any tool that exposes Chrome MCP-shaped APIs against Edge or
Chrome — see `docs/JOURNAL.md` 2026-04-21 entry for the proof of
concept run that established this). Useful when iterating on a
single platform handler and you want fast regression coverage
without manually clicking through.

### One-time human setup

The agent CANNOT do these. You do them once per test profile:

1. Load X-Ray unpacked at `edge://extensions` (or `chrome://extensions`).
2. Install a NIP-07 signer (nos2x or Alby) with at least one
   identity loaded.
3. Configure relays under Options.
4. Make sure the agent's MCP-helper extension is also installed in
   the same browser, and the agent has connected to it.

### What the agent CAN verify solo

For each platform handler:

1. **Navigate** to the test URL (a YouTube video, Substack post,
   X status, WordPress article, etc.).
2. **Read console** filtered by `X-Ray` — look for the init
   sequence. With Local signing selected (the default):
   ```
   [X-Ray] Starting X-Ray content script v0.5.x
   [X-Ray] Local signing identity ready: npub1…
   [X-Ray] Initialization complete
   ```
   With NIP-07 selected the third line is
   `[X-Ray] NIP-07 extension detected` instead. With NSecBunker
   selected the third line is `[X-Ray] NSecBunker connected`.
   If the line for the chosen method is absent after a tab reload,
   the bridge / connection isn't reaching the content script — file
   as a separate bug.
3. **Click** the X-Ray toolbar icon (browser-action button) to capture.
   (Or press `Ctrl/Cmd+Shift+X`.) There is no in-page button to find.
5. **Wait** 8–12 seconds for the capture pipeline to finish.
6. **Re-read console** filtered by `X-Ray` — the platform handler's
   diagnostics narrate the run. Healthy YouTube run looks like:
   ```
   [X-Ray YouTube] fetchTranscript via SW: …            ← signed-URL attempt
   [X-Ray YouTube] transcript fetch failed: PO-token…   ← expected fail
   [X-Ray YouTube] All signed-URL fetches returned empty. Falling back to DOM scrape.
   [X-Ray YouTube] fetch-hook returned no events: …    ← expected on modern UI
   [X-Ray YouTube] DOM probe before/after click + wait
   [X-Ray YouTube] found N transcript segments
   [X-Ray YouTube] extracted N events from N segments  ← 1:1 ratio = healthy
   ```
   If the segment-to-event ratio is > 3, the dedup fix has
   regressed (`docs/JOURNAL.md` 2026-04-21 entry).
7. **Take a screenshot** of the originating tab. For YouTube, the
   transcript panel should be open (the X-Ray click triggered it).
   For Twitter, the focal tweet should be highlighted. For
   Substack, no visible side-effect on the page.

### What the agent must hand off to the user

**The reader tab opens outside the MCP-managed tab group**, so the
agent can't directly verify reader contents. After the capture
pipeline completes successfully, hand off:

> "Capture pipeline completed for `<URL>`. Reader tab opened in your
> Edge window. Please verify the reader content matches expectations
> from the per-phase checklist below, then drag that tab into the
> MCP group if you'd like the agent to continue verification."

If the user does drag the reader tab into the agent's group, the
agent CAN then verify reader content via `get_page_text`, check the
banner state, click view-mode tabs, etc. — but cannot trigger
**Publish** (NIP-07 prompt requires a real user-extension click).

### Per-phase agent coverage

| Phase | Agent can verify | Needs user |
|---|---|---|
| 2 (article) | toolbar capture, content script, capture-pipeline console | Reader content, publish |
| 3a Substack | toolbar capture, capture pipeline, comment-tree extraction in console | Reader content, publish |
| 3b YouTube | Full pipeline including DOM-scrape segment count + dedup ratio | Reader content, publish |
| 3c Twitter | Capture pipeline, focal-tweet detection, console diagnostics | Reader content, publish |
| 3d generic | WordPress comment count via `_commentsSource` console hint | Reader content, publish |
| 4 entity tagger | After user-assisted reader open, can drive selection + popover via `find` and `click` | Side panel, all signing |
| 4 side panel | Extension page — opens via right-click menu / reader header / Options quick-action | Sidepanel actions, signing |
| 5 claims | Same as Phase 4 — text selection in reader is drivable; modal is testable; publish blocked | Signing |
| 6 sync | None — sidepanel + cross-device | All of it |
| 7 cache | (none — archive surfaces in the reader) | Reader's archive banner UX on revisit |
| 7 archive integrity (7.7–7.16) | Nothing. The unit tests simulate this state machine; they cannot drive it | **All of it.** Hash drift, wrong-article loads, and the empty-body publish all render correctly in the reader while being wrong on the wire — the event body is the only witness |
| Polish #2 | The init-sequence signing-method line | — |

### Suggested agent-driven loop

Quick regression script (~3 minutes per platform handler):

```text
for platform in [YouTube, Substack, X, WordPress-blog]:
    1. navigate(test_url[platform])
    2. wait 3s
    3. read_console("X-Ray", limit=10) → must see init sequence
    4. click the X-Ray toolbar icon (browser action) to capture
    5. click(ref_*)
    6. wait 10s
    7. read_console("X-Ray", limit=50) → check for completion signals
       - YouTube: "extracted N events from N segments" with ratio
       - Substack: comment-fetch success
       - Twitter: "focal tweet not found in DOM" → bug, escalate
    8. screenshot → save for the report
    9. Hand off to user: "Reader opened. Verify content + publish."
```

This gives you fast regression coverage on the parts of the test
that historically break (DOM-scrape selectors, focal-tweet
detection, init-sequence completeness) without burning human time
clicking through every URL.

---

## Phase 0 — Infrastructure

| # | Test | Pass criteria |
|---|---|---|
| 0.1 | `npm run build` exits 0 | ✅ twelve bundles and PDF assets in `dist/`, `npm run check:budget` passes |
| 0.2 | `npm test` exits 0 | ✅ no failed tests |
| 0.3 | Reload extension after a build → no console errors in the SW log | ✅ the SW log under `chrome://extensions` → "Inspect views: service worker" is clean |
| 0.4 | Click toolbar icon on a normal http page | ✅ captures the page → a reader tab opens (no popup window, no in-page panel) |
| 0.5 | Click toolbar icon on `chrome://newtab` | ✅ Options page opens (fallback, since content script can't run there) |
| 0.6 | Right-click toolbar icon | ✅ menu links to Research Library, My Archive, Entity Browser, PDF by URL, Settings and Capture tips |

---

## Phase 1 — Real crypto

| # | Test | Pass criteria |
|---|---|---|
| 1.1 | `npm test -- --test-name-pattern crypto` | ✅ 13 crypto + 5 nip44 tests pass |

---

## Phase 2 — Article capture

Use any plain article page (e.g. a New York Times, Vox, or BBC
piece — anything Readability handles cleanly).

| # | Test | Pass criteria |
|---|---|---|
| 2.1 | Page loads with the X-Ray content script active | ✅ no console errors; no in-page FAB/panel injected |
| 2.2 | Click the toolbar icon → a new tab opens with the X-Ray reader | ✅ reader title + byline + body visible |
| 2.3 | Reader has three tabs: **Reader**, **Markdown**, **Preview** | ✅ all three switch without error |
| 2.4 | **Markdown** tab shows the body as markdown | ✅ recognizable headings, paragraphs, links |
| 2.5 | **Preview** tab shows the markdown re-rendered as HTML | ✅ matches the Reader tab output approximately |
| 2.6 | Edit a metadata field (title, byline, URL, published date) → blur → switch tabs → return | ✅ edit persists |
| 2.7 | Click **Publish** → signing happens via the Active method (toast says "Signing locally…" for Local, prompts a signer extension for NIP-07, talks to the bunker for NSecBunker) → toast reports per-relay results | ✅ at least one configured relay accepts |
| 2.8 | Look up the published article on a NOSTR client (e.g. snort, primal, nostr.band) by your npub → the kind-30023 should be there | ✅ event id matches the toast; pubkey matches the Active method's npub |

**URL identity — archive/mirror captures (url-identity.js; LIVE-SITE check — the archive.today DOM markers cannot be verified from tests)**

| # | Test | Pass criteria |
|---|---|---|
| 2.9 | Capture an article via a Wayback snapshot (`web.archive.org/web/<ts>/<url>`) | ✅ reader URL field shows the ORIGINAL url; the note under the byline reads "captured via web.archive.org · original: <url>" |
| 2.10 | Capture a **short-code** archive.today snapshot (`archive.ph/<code>`) | ✅ the original is recovered from the page's own markers (`input#HIDDEN_URL` / header "saved from" link) and shown in the note; if archive.today has changed its DOM, the note must degrade to "original URL not recovered" — NEVER show a wrong original (then update `archiveTodayDomOriginal`) |
| 2.11 | Publish an archive capture → inspect the event | ✅ first `r` = the original URL; one `capture-url` tag with the archive address; a second `r` with the archive address AFTER the primary |
| 2.12 | Capture an arXiv `/pdf/` link | ✅ article URL reads `arxiv.org/abs/<id>`; capture note names the pdf variant |
| 2.13 | On any capture with a provenance note, click **Set original URL…** and enter a different URL | ✅ the reader re-keys to it (URL field + note update); claims made under the OLD address still list; the archive banner finds the old capture; re-opening either address joins the same work |
| 2.14 | Capture through one of the newer mirror families (a 12ft.io/`/proxy?q=` link, an AMP-cache `*.cdn.ampproject.org/c/s/…` page, or a ghostarchive `/varchive/` video) | ✅ the original is recovered as identity and the note names the mirror host; a ghostarchive `/archive/<code>` snapshot degrades honestly to "original URL not recovered" |
| 2.15 | Publish an article whose body contains external hyperlinks → inspect the event | ✅ one `link` tag per distinct EXTERNAL target (`["link", url, anchorText?]`, document order; internal/same-host links absent); NO `cites` tags (pre-rename name); indexed `r` co-emits for the first 25 targets after the primary `r` |

---

## Phase 3 — Platform handlers

### 3a — Substack

URL: any free Substack post (e.g. `https://noahpinion.substack.com/p/<slug>`).

| # | Test | Pass criteria |
|---|---|---|
| 3a.1 | Toolbar-icon capture → reader opens with the post body | ✅ paywall-unlock works if you're signed in to Substack |
| 3a.2 | Comments section appears below the body | ✅ tree renders with avatars + handles |
| 3a.3 | Toggle "Include all N in publish" → publish → batch shows article + comments | ✅ comment count in the toast matches the tree |

### 3b — YouTube

URL: any video with auto-generated captions (e.g.
`https://www.youtube.com/watch?v=pOlZ-E7tgCQ`).

| # | Test | Pass criteria |
|---|---|---|
| 3b.1 | Toolbar-icon capture → reader opens with the video header (thumbnail + duration + chips) | ✅ thumbnail clickable, duration badge visible |
| 3b.2 | Transcript section appears as prose paragraphs | ✅ no 3× repetition (the bug fixed in `09f99ab`) |
| 3b.3 | Each paragraph starts with a clickable `[0:05]`-style timestamp | ✅ link href ends with `&t=Ns` |
| 3b.4 | Console shows `extracted N events from M segments` with `N ≈ M` (within 1.3×) | ✅ no `high segment/event ratio` warning |

### 3c — Twitter / X

URL: any status detail page (e.g.
`https://x.com/<handle>/status/<id>`).

| # | Test | Pass criteria |
|---|---|---|
| 3c.1 | Toolbar-icon capture → reader opens with the focal tweet body | ✅ title format `@handle: "first-60-chars…"` |
| 3c.2 | URL field reads `https://x.com/<handle>/status/<actual-id>` | ✅ NOT `.../status/null` (the bug fixed in `94ef0c7`) |
| 3c.3 | If multi-tweet thread by the same author: title says `(thread, N tweets)` and body has `1/N…N/N` sections | ✅ tweet ordering matches the on-page order |
| 3c.4 | Replies by other users appear as comments | ✅ comment-publish toggle works |

### 3d — Generic comments (WordPress)

URL: any WordPress blog with native comments enabled.

| # | Test | Pass criteria |
|---|---|---|
| 3d.1 | Article captures via Readability | ✅ body text is reasonable |
| 3d.2 | Comments section populated by the generic extractor | ✅ shows author + body for each top-level WP comment |

### 3d — Generic comments (Disqus)

URL: any Disqus-using page (e.g. older arstechnica.com posts —
verify the page actually shows Disqus comments inline).

| # | Test | Pass criteria |
|---|---|---|
| 3d.3 | Reader shows the **`_commentsNote`** explaining iframe-blocked | ⚠️ no comments captured (cross-origin iframe) — document only, not a regression |

---

## Phase 4 — Entity system

### Tagger

| # | Test | Pass criteria |
|---|---|---|
| 4.1 | In the reader, select text in the body | ✅ a popover appears near the selection with type buttons + search box |
| 4.2 | Click "👤" (or any type) → a new entity is created and the selection gets a colored underline | ✅ underline color matches the type |
| 4.3 | Re-select the same text → the popover's autocomplete shows the entity you just created | ✅ click it to re-tag |
| 4.3a | Tag entities (do NOT publish), close the reader, re-capture the same URL | ✅ the tags come back — entities bar populated, underlines rehydrated (the debounced tag save + reload hydration) |
| 4.3b | On a re-capture where the archive banner offers "Load archive", click it | ✅ archived tags MERGE with any tags made this session (nothing dropped) |
| 4.3c | Publish an article with tags, then portal → inspector → **Open in reader** | ✅ the read-only reconstruction shows the tagged entities (rebuilt from the event's name tags); nothing writes to the archive row |

### Side panel

| # | Test | Pass criteria |
|---|---|---|
| 4.4 | Open via the X-Ray toolbar icon header's entity-browser icon, the right-click menu's **Entity Browser**, or the Options page's **Entity Browser** quick-action | ✅ side panel slides in (Chrome) or new tab opens (Firefox fallback) |
| 4.5 | Type-filter chips work; search filters by name | ✅ entity count in the footer updates |
| 4.6 | Click an entity → detail view shows editable fields + npub + nsec (behind reveal) | ✅ Save enables only when a field changes |

### Entity publishing

Use the selected publishing identity and a newly created entity.
Choose a public profile and turn off Entity corpus for the first check.

| # | Test | Pass criteria |
|---|---|---|
| 4.7 | Tag the new entity, check the release sheet and publish to a test relay | ✅ kind 30071 uses the selected identity, no legacy profile |
| 4.8 | Enable Entity corpus and publish a newly tagged article | ✅ check the expanded description and separate, initially unchecked feed-note option |
| 4.9 | Side panel detail view shows 🌐 published indicator + recent date | ✅ |

### Aliases

| # | Test | Pass criteria |
|---|---|---|
| 4.10 | Create two same-type entities (e.g. "Donald J. Trump" + "Donald Trump") | ✅ |
| 4.11 | On the alias's detail view → click "Link to…" → pick the canonical | ✅ alias chevron appears in the list |
| 4.12 | Publish an article tagging the alias | ✅ check the alias record's canonical reference against the selected entity |

---

## Phase 5/10 — Claims (thin model)

| # | Test | Pass criteria |
|---|---|---|
| 5.1 | Select text → entity popover → click "📋 Add as claim" | ✅ claim modal opens with text pre-filled |
| 5.2 | Pick **About** entities, optionally "who said it" + ⭐ key, save | ✅ claim card appears in the claims bar; selection gets dashed colored underline (exact passage, not first occurrence) |
| 5.2a | Select a SPOKEN sentence → popover → **"❝ Quote"** → the modal opens as **"Capture quote"** with the speaker picker FIRST (entity mode preselected, hint "The speaker is what makes this a quote") → pick e.g. W.H.O. → save | ✅ toast "Quote saved"; the claims bar renders the row **speaker-first** ("W.H.O. — “…”" on the quote line; no separate "Per …" line); the record is an ordinary claim (edit/link/assess/adjudicate all work) and it appears in the evidence pickers speaker-first |
| 5.2b | On an article whose **Author** field matches an entity you already have (e.g. byline "World Health Organization" with the W.H.O. org entity in the registry) → Add as claim | ✅ "Who said it" opens in ENTITY mode with the author entity **preselected** as the speaker pill; saving with no changes records the author as the asserter |
| 5.2c | On an article whose author has NO entity yet → Add as claim | ✅ "Who said it" opens in entity mode with the author name **prefilled in the search** and a **"New as: 👤 🏢 📍 🔷 🗂️"** row; one click on the right type creates the entity and selects it (same row appears in the About picker when a search has no match — the "tag from the article body first" dead end is gone) |
| 5.2d | LLM assist → accept a suggested claim on an article whose author entity exists | ✅ the accepted claim's row shows the author as its source ("Per …"/speaker-first); on an article with no author entity the accepted claim has no source (bulk accept never creates entities) |
| 5.3 | Click ✎ on a claim → edit a field → save | ✅ card updates |
| 5.4 | Click 🔗 on a claim → link modal opens (see 11.x for the cross-source flow) | ✅ pick target + relationship + (optional) note → save |
| 5.5 | Both linked claims show the link block | ✅ relationship label correct; ↔ for contradicts/duplicates, →/← otherwise |
| 5.6 | Publish | ✅ batch toast names: article + N claims + M relationships + (entity profiles for any new entities referenced) — **no evidence links** (kind 30043 retired in Phase 11) |
| 5.7 | Look up your published article on a NOSTR client → its `p` tags should include each tagged entity's pubkey | ✅ |

---

## Phase 11 — Assessments, contradictions & cases

The "Community Notes for the internet" loop, end to end on a real
story. Use a real case (e.g. two YouTube videos from opposing sides).
Everything here is **local-first** — no relay publish is involved
except where marked, and assessment/link publishing stays off until
the `assessmentPublishing` flag ships.

**Setup: the case entity**

| # | Test | Pass criteria |
|---|---|---|
| 11.1 | Side panel → ➕ → type chips include 🗂️ **Case** → create "My test case" | ✅ case entity appears in the list; 🗂️ chip filters to it |
| 11.2 | Open its detail view | ✅ sections present: *Your claims about this entity* (empty hint), *Claims about this entity* (Load button), *⚠ Inconsistencies* (empty hint), **Export case** (JSON + Markdown buttons — case entities only) |

**Capture + assess (reader)**

| # | Test | Pass criteria |
|---|---|---|
| 11.3 | Capture page 1 → select a quote → "Add as claim" → About = the case entity (+ a person) → save | ✅ claim row in the bar |
| 11.4 | Add a second claim on the same page | ✅ the About picker **pre-fills the last-used entities** (sticky session default) |
| 11.5 | Click **⚖** on a claim → stance **Disagree** → labels `misleading` + `fallacy/strawman` → note on `misleading` → rationale → Save | ✅ button shows ⚖✓; row shows the 👎 stance chip + label badges |
| 11.6 | Re-open ⚖ → click the active stance to clear → Save | ✅ badges show labels only (label-only assessment is valid) |
| 11.7 | In the assess modal, add a custom label "my made up label" | ✅ normalizes to `my-made-up-label`, renders with the dashed *custom* style |
| 11.8 | Select a label → **📍** → modal minimizes to the pill → select a passage in the article → Done | ✅ label badge gains 📍; re-opening shows ✓ on the mark button |
| 11.9 | ⚖ → **Remove** | ✅ badges disappear; button back to plain ⚖ |
| 11.10 | 🌐 **Others' claims** → any foreign claim → ⚖ → judge it | ✅ badges render on the foreign card; if the "foreign" claim is actually yours, the claims bar badge updates too after closing the modal |

**Cross-source contradiction (reader)**

| # | Test | Pass criteria |
|---|---|---|
| 11.11 | Capture page 2 (different site/video) → add a claim contradicting page 1's claim, About = same case | ✅ |
| 11.12 | 🔗 on it → candidate list shows **claims from page 1** (📋) and any assessed-foreign claims (⚖) with hostnames; search box filters | ✅ |
| 11.13 | Pick page 1's claim → relationship **Contradicts** (default) → note → Save | ✅ both claims' rows show the **⚠ badge**; link row highlighted, ↔ arrow, other endpoint shows text + source host |
| 11.14 | Create the same link from the other claim's 🔗 in the opposite direction | ✅ no duplicate — the existing link is returned (symmetric identity) |

**Case dashboard (side panel)**

| # | Test | Pass criteria |
|---|---|---|
| 11.15 | Open the case entity | ✅ *Your claims* lists every claim about it with stance chips + label badges; ⚖ Assess works here too |
| 11.16 | *⚠ Inconsistencies* | ✅ the contradiction pair renders: both quotes, source hosts, your note; **label tally** on top (e.g. `2× misleading`) |
| 11.17 | Assess/link something in the reader while the panel is open | ✅ the dashboard refreshes live (storage listener) |
| 11.18 | **Load from relays** (needs the case published/p-tagged or returns the empty hint) | ✅ rows render with badges + ⚖; republished claims appear **once** (latest-wins dedupe) |

**Export**

| # | Test | Pass criteria |
|---|---|---|
| 11.19 | **Export JSON** | ✅ `xray-case-<name>-<date>.json` downloads: case header, claims (incl. the foreign endpoint with its snapshot), per-label notes/anchors/`suggested_by`, contradictions with embedded endpoint texts, `label_counts` |
| 11.20 | **Export Markdown** | ✅ readable report: claims grouped by stance, labels + notes per claim, *Inconsistencies* pairing the quotes, label tally |
| 11.21 | Re-export without changing anything | ✅ identical content (deterministic set — viewed-only network claims are excluded) |

**Regression guards (flag OFF — the default)**

| # | Test | Pass criteria |
|---|---|---|
| 11.22 | With the publish toggle **off**, publish an article with claims | ✅ batch summary names article + claims + relationships, but **no assessment / mirror / claim-link events** |
| 11.23 | Delete a claim that has an assessment + links | ✅ confirm lists the blast radius; assessment and links are removed with it |
| 11.24 | Settings → Advanced → Experimental shows **"Publish assessments & claim links"**, **unchecked** by default | ✅ the toggle exists and is off (`xray:flags` → `assessmentPublishing` absent/false) |

---

## Phase 11b — Publishing judgments + case collaboration

The follow-up slices: putting your judgments on the wire (flag-gated) and
sharing a case so a collaborator's claims aggregate with yours.

**Enable + publish (reader)**

| # | Test | Pass criteria |
|---|---|---|
| 11b.1 | Settings → Advanced → Experimental → check **"Publish assessments & claim links to relays"** → Save | ✅ persists across an Options reload; the copy warns judgments become public |
| 11b.2 | On a case you've assessed (stance + labels) and linked, hit **Publish** in the reader | ✅ a second toast announces the judgment sub-batch; summary lists `N assessments` (+ `label mirrors` + `claim links`); progress bar completes |
| 11b.3 | Re-publish the same article with no changes | ✅ judgments are **not** re-emitted (only fresh/edited ones publish) |
| 11b.4 | Edit an assessment's stance → Publish again | ✅ that one assessment re-emits (replaces by `d`); its **🌐** badge stays |
| 11b.5 | A published assessment's row | ✅ shows a **🌐** badge alongside the stance/label badges |
| 11b.6 | Inspect a published kind-30054 on a NOSTR client / relay explorer | ✅ carries `a`=claim coord, `stance`, `l` labels under `xray/assessment`, and the claim's `r` URL **as captured** (tracking params intact — matches the 30040's `r`) |
| 11b.7 | A labeled assessment's kind-1985 mirror | ✅ present once; carries `L`/`l` + `a` + `r`, and **no `p`** (it must not label the claim's author) |

**Case collaboration (two installs, or two browser profiles)**

| # | Test | Pass criteria |
|---|---|---|
| 11b.8 | Export a collaboration bundle from a disposable case | ✅ version 2 includes public subject references and excludes private keys |
| 11b.9 | Import the bundle in a second profile | ✅ the case and subjects appear, and the second identity remains selected |
| 11b.10 | Compare a shared subject on both installs | ✅ both use the same public reference |
| 11b.11 | Publish a related claim from the second profile to a test relay | ✅ the first profile sees attribution to the second signer |
| 11b.12 | Import the same bundle again | ✅ review duplicate handling and verify existing local links |
| 11b.13 | Clear signing key and settings in the disposable profile | ✅ verify the extra publishing switches reset |

---

## Publish completeness — journal + rebroadcast + unpublished inventory

| # | Test | Pass criteria |
|---|---|---|
| PC.1 | Publish an article with claims/judgments, then open the portal reconcile panel | ✅ every published event appears in the journal (DevTools → IndexedDB → `xray-events` → row count matches the publish summary); "Unpublished local artifacts" lists any never-published records itemized by type, not a bare count |
| PC.2 | Disable all relays but one dead one → publish → re-enable | ✅ nothing marks published (no confirmed OK); the summary reports unconfirmed/failed rather than success; re-clicking Publish re-emits everything |
| PC.3 | On a "missing from relays" reconcile row, click **Rebroadcast** | ✅ the journaled signed event re-sends verbatim (no signer prompt) and the row reports "N relays confirmed"; a pre-journal publish shows the honest "re-publish from the reader" message instead |

## Full backup & restore

| # | Test | Pass criteria |
|---|---|---|
| BK.1 | Options ▸ Advanced ▸ Full backup: the source-documents checkbox | ✅ checked by default; the label shows a size estimate (document count + approximate file size with/without bytes) |
| BK.2 | **Download full backup**, open the file | ✅ `"format": "xray-backup/1"`; contains your settings, identities (nsec present — by design), archive articles, audit runs, and the `xray-events` journal; the string from Options ▸ LLM key appears **nowhere** in the file |
| BK.3 | Capture one more article, change a setting, then **Restore from backup…** with the BK.2 file | ✅ typed RESTORE confirmation required; a safety backup downloads first; after the reload the extra article and setting change are gone (replace-all), the backup's contents are back, and the LLM key still works |
| BK.4 | Restore a backup that included a captured PDF | ✅ the source document reopens from the archive byte-identical (reader renders it; no "bytes missing") |
| BK.5 | **Export signed-events bundle** after publishing anything | ✅ `xray-events-bundle-<date>.json` downloads with `"format": "xray-events-bundle/1"`; every event has `id` + `sig`; with an empty journal the button reports "Journal is empty" instead of writing an empty file |

## Phase 12 — "My Archive" portal

The read-back surface (docs/PORTAL_DESIGN.md). Best run on a profile
that has already published a case or two: claims, comments,
assessments, a cross-video `contradicts` link, entities, a couple of
captured articles (the Phase 11/11b walkthrough leaves exactly this
behind). The portal is **read-only** — nothing here publishes,
deletes, or writes the local publish ledger.

**Open + identity**

| # | Test | Pass criteria |
|---|---|---|
| 12.1 | Toolbar right-click → **Open My Archive** (also: Options header → **My Archive**, side panel header → **Archive**) | ✅ full-tab portal opens from all three; relay list in the footer + the privacy note ("Relays can see that request") |
| 12.2 | Header identity chips | ✅ your pubkey(s) render with provenance tags (`signer` / `sync-key` / `publish-history` / `manual`); entity-keys chip shows the count, hover lists names |
| 12.3 | Paste a second npub → **Add identity** | ✅ chip appears tagged `manual` with a ✕; ✕ removes it |
| 12.4 | (NIP-07 profile with no history) open the portal | ✅ honest empty state explains NIP-07 can't answer here and points to the npub field — no silent blank |

**Corpus + Library**

| # | Test | Pass criteria |
|---|---|---|
| 12.5 | First open | ✅ status walks resolve → query → "N item(s)"; list renders newest-first with kind chips |
| 12.6 | Close and reopen the portal | ✅ items render **instantly from cache**, then "refreshing…" then "+N new" (or no change) |
| 12.7 | Type tabs | ✅ counts per type; clicking filters; Articles / Claims / Comments / Assessments / Links / Entities / Cases / Accounts / Other |
| 12.8 | **Search** a person's name | ✅ claims/comments/entities mentioning them filter live; tab counts follow |
| 12.9 | Facets | ✅ platform / source domain / case / ledger-status selects filter; "Group by source" renders domain headers; an event published by another client wears a `via <client>` badge but is **not hidden**; >200 rows reveal incrementally via **Show more** |
| 12.10 | Publish something new (reader) → portal **↻ Refresh** | ✅ status reports `+1 new`; the item appears |
| 12.11 | **Full resync** | ✅ cache drops and rebuilds to the same state |

**Timeline**

| # | Test | Pass criteria |
|---|---|---|
| 12.12 | Density strip above the list | ✅ capture sessions show as spikes; gaps stay visible |
| 12.13 | Drag across a spike | ✅ list filters to the brushed range; chip shows it; ✕ clears |

**Graph + case (the acceptance walk)**

| # | Test | Pass criteria |
|---|---|---|
| 12.14 | An entity row → **✳ Spokes** | ✅ radial ego graph: claims ring the focus; co-tagged people/orgs; containing cases; linked accounts |
| 12.15 | Claim nodes | ✅ assessed claims tint by stance (red/green/amber); hover shows label count |
| 12.16 | The `contradicts` link | ✅ ⚠ dashed red edge between the two claims; if the counterpart claim belongs to another entity it renders as a **ghost node** — never hidden |
| 12.17 | Click a co-tagged entity node | ✅ graph refocuses on it |
| 12.18 | Locate box + pan/zoom | ✅ typing pulses the first match; drag pans; wheel zooms |
| 12.19 | More than 24 claims → "+K more" node | ✅ clicking expands the sector |
| 12.20 | A case badge or case row → **☰ Dashboard** | ✅ artifact rollup by type, density strip, **People & organizations (N)** — LOCAL-FIRST (2026-08-23): everyone on the case's member sources appears even with nothing published, each chip reading `Name · N sources · M published claims` (click → spokes; **dossier →** beside each; a keyless entity's name is a plain chip), claims with stance + ⚠ contradicted badges |

**Inspector + reconciliation**

| # | Test | Pass criteria |
|---|---|---|
| 12.21 | Click any row title | ✅ drawer: coordinate, event id, author, **relays holding it**, ledger status, raw signed JSON |
| 12.22 | **Copy raw event** | ✅ clipboard gets the JSON ("Copied ✓") |
| 12.23 | An article row → **Open in reader** | ✅ the capture reconstructs from its signed event and opens read-only in the reader |
| 12.24 | Reconciliation line above the list | ✅ "Local ledger says N published; the relays confirm M…" — counts agree with reality |
| 12.25 | Publish to a relay, then remove that relay from Settings → portal **Full resync** | ✅ the item moves to **missing**; the panel lists it with its event id |
| 12.26 | Query a pubkey you've published with from another device | ✅ those items render fully with the **◌ remote-only** chip — informational, not an error |
| 12.27 | After all of the above, check the side panel / reader / options | ✅ untouched — the portal wrote nothing (no markPublished changes, no new local claims/entities) |

**Firefox**

| # | Test | Pass criteria |
|---|---|---|
| 12.28 | Repeat 12.1, 12.5–12.7, 12.14, 12.21 on Firefox ≥128 | ✅ identical behavior (the portal is plain SVG/IDB/`chrome.*`-polyfilled APIs) |

---

## Phase 13 — Epistemic audits

The audit pipeline (docs/EPISTEMIC_AUDIT_DESIGN.md; organic statute
docs/PHILOSOPHY.md, under docs/CONSTITUTION.md). Needs one captured
article and the
companion scorer CLI (`docs/auditor-prototype/scorer/` — an Anthropic
API key and a few cents per run). Publishing is **off by default**;
everything before 13.13 below must work with the flag off.

**Setup: score an article**

| # | Test | Pass criteria |
|---|---|---|
| 13.1 | Capture an article (any platform) → reader | ✅ the metadata header shows the `hash:` line (16-hex prefix); no "content changed" banner on a fresh capture |
| 13.2 | Run the scorer CLI against the captured markdown → JSON output | ✅ JSON carries `article.hash` equal to the reader's hash line prefix (full hash in the file) |
| 13.3 | Edit one character of the article body markdown → rerun the scorer | ✅ different hash — the audit is text-bound, not URL-bound |

**Import (the RQ1 gate)**

| # | Test | Pass criteria |
|---|---|---|
| 13.4 | Options ▸ Advanced ▸ Epistemic audits → import the JSON | ✅ summary toast: modules valid/failed, predictions imported/skipped; re-import of the same file reports already-imported, never duplicates |
| 13.5 | Import a JSON whose `article.hash` matches **no local capture** | ✅ refused with a clear error — audits must be about text you actually captured |
| 13.6 | Hand-edit the JSON body or hash → import | ✅ refused (re-hash mismatch); tamper with one module's top-level `score` so it diverges from `findings.score` → that module imports as **failed**, the rest survive |
| 13.7 | Reader → the same article → audit panel | ✅ aggregate badge with score **and** confidence; binding ceiling shows its provenance; per-module rows expand with caveats; evidence quotes click-to-locate in the body |

**Run audit — the in-extension LLM path (needs `llmAssist` on + an API key; see Phase 14.5 setup)**

| # | Test | Pass criteria |
|---|---|---|
| 13.7a | `llmAssist` **off** → reader audit bar | ✅ **no** "Run audit" button (only "Import audit JSON…") — no network call is reachable |
| 13.7b | Enable `llmAssist` + save a key (Settings ▸ Advanced ▸ LLM assist), reopen the reader | ✅ "Run audit" appears enabled; with the flag on but **no** key it is **disabled** with a key hint |
| 13.7c | Click **Quick audit** on a fresh capture | ✅ button shows "⏳ Auditing…", then a summary toast (modules valid/failed, predictions); the audit panel fills exactly as an imported run does |
| 13.7d | Expand the module rows | ✅ each carries the standing **"single-shot orchestration — lower rigor"** caveat; auditor reads `model · anthropic/<model>`; the aggregate's ceiling-source is `heuristic:source-quality/1.0` |
| 13.7e | Edit one character of the body → **Quick audit** again | ✅ binds to the edited text's hash (no capture-mismatch error); the prior run stays side-by-side, **never averaged** |
| 13.7f | Click **Thorough audit** → confirm the cost prompt | ✅ both audit buttons disable during the run; the active button counts up "⏳ Auditing N/8…" as modules land; on completion the toast says "thorough"; module rows do **not** carry the single-shot caveat (per-dimension methodology); a module whose call fails shows as **failed**, the rest still produce an aggregate |
| 13.7g | Start **Thorough audit**, then kill the run mid-flight (close the reader tab at ~4/8, or evict the SW via `chrome://serviceworker-internals`) → reopen the reader on the same capture | ✅ the audit panel shows the draft note ("a thorough audit draft holds N/8 completed modules"); clicking **Thorough audit** offers **Resume** and re-runs only the missing modules — completed modules are never re-billed |
| 13.7h | **Quick audit** on a long article (a slow ~1–2 min call) with the reader left idle | ✅ the run completes and renders (the 20s keepalive ping holds the SW); if no response ever arrives, the button restores by itself at ~5.5 min with a service-worker-restart error toast — it can never stick on "⏳ Auditing…" |

**Display rules (PHILOSOPHY — check, don't skip)**

| # | Test | Pass criteria |
|---|---|---|
| 13.8 | Any score chip, reader or portal | ✅ **no naked numbers**: score always renders beside its confidence; aggregate confidence < 0.6 renders as "needs human review" with **no** number and no band color |
| 13.9 | Two runs on one article (rerun the scorer, import both) | ✅ side-by-side, **never averaged**; each keeps its auditor + run time |
| 13.10 | Edit the article body in the reader after import | ✅ the hash line flips to "edited, recomputed at publish" and the audit panel header changes to "for the CAPTURED text — the body has been edited"; after publish, the panel marks the run as anchored to the prior text — scores never transfer across edits |

**Prediction ledger + atomization (RQ6)**

| # | Test | Pass criteria |
|---|---|---|
| 13.11 | Audit panel → prediction rows | ✅ each shows text, hedge, horizon, criteria; **Atomize as claim** is an offered action, never automatic |
| 13.12 | Atomize one prediction → claims bar | ✅ a 30040 claim appears carrying the prediction's text; the ledger row shows the promotion link |

**Publish batch (flag-gated — slice 13.8)**

| # | Test | Pass criteria |
|---|---|---|
| 13.13 | With the flag **off** (default), publish the article | ✅ no audit events in the summary; no events of kinds 30056–30061 reach relays (verify in the portal raw corpus). Exception by design: a claim atomized from a prediction still carries its `a` lineage tag pointing at the future 30058 coordinate — addressable references tolerate the referent arriving when the flag turns on |
| 13.14 | Options ▸ Advanced → enable **Publish audit events to relays** | ✅ the disclosure states the per-article scope and public visibility; toggle persists across reloads |
| 13.15 | Publish the article again | ✅ summary line gains `N/M audit events`; the portal corpus holds the 30056s, the 30057 (its `a` contributions resolve to the 30056 coordinates), and the 30058s; the atomized prediction's 30058 carries the `a` back-reference to its claim at the claim's **published** address |
| 13.16 | Publish a second time without changes | ✅ everything audit-shaped reports as skipped (`already published`) — resume never duplicates |
| 13.17 | Disable every write relay → publish → re-enable → publish | ✅ first attempt counts failures honestly (warning toast); second attempt publishes exactly the events that failed — per-event marks, no duplicates |
| 13.18 | Check any published 30056/30057/30058/30059 raw JSON | ✅ carries `x` (article hash) + auditor tags; **never** `stance`, `rating-value`, `L`, or `l` — the audit/assessment firewall |

**Portal surfaces + resolutions**

| # | Test | Pass criteria |
|---|---|---|
| 13.19 | Portal → the audited article's card | ✅ audit chip (score + confidence) joined **by hash**; a pre-hash (URL-joined) event would wear an explicit "URL match — text unverified" marker |
| 13.20 | Article row → inspector | ✅ audit section lists every run (published and local-only marked), module rows, dispute lineage when present |
| 13.21 | An entity with audited articles → entity view | ✅ **Audit dossier** block: shrunk mean with k/factor/population stated in line; per-hedge calibration rate table; calibration-v1 marked informational; sub-0.6 runs counted as "pending review", excluded from the rollup |
| 13.22 | Timeline → predictions-due strip → **Resolve…** | ✅ evidence-bound form (refuses without evidence); filing updates the strip immediately; the resolution publishes with the **next publish of that article** (13.8 batch) as a 30059 referencing the prediction's coordinate |
| 13.23 | Reconciliation line after publishing audits | ✅ audit events count toward "ledger says N / relays confirm M"; removing the relay and resyncing moves them to **missing**, like every other ledgered kind |

**Firefox**

| # | Test | Pass criteria |
|---|---|---|
| 13.24 | Repeat 13.4, 13.7, 13.15, 13.19 on Firefox ≥128 | ✅ identical behavior |

---

## Phase 14 — Forensic findings (behavioral-pattern layer)

The criminology layer (`docs/CRIMINOLOGY_DESIGN.md`): name the
*maneuvers* a subject performs around the truth, evidence-anchored, with
**no verdict on intent**. Local-first; publishing stays off until the
`forensicPublishing` flag is enabled (14.4 portal surfaces not yet
built). The bar lives in the reader **under the claims bar and the
Epistemic-audit bar** — three separate, firewalled blocks.

**Capture + name a finding (reader)**

| # | Test | Pass criteria |
|---|---|---|
| 14.1 | Capture a page with named people making arguments (a debate/op-ed). Below the claims bar, find the **"Forensic findings"** section | ✅ empty-state prompt: "…name a maneuver and bind it to evidence. No verdicts — structure only, with a required counter-read." |
| 14.2 | Select a person's name in the article → entity tagger → create/tag them as an entity (this becomes a selectable subject) | ✅ entity mark renders |
| 14.3 | Select an offending span → in the tagger popover click **🔎 Mark finding** (or scroll to the Forensic findings section → **+ Finding**) | ✅ modal "Name a maneuver" opens; the selected span is pre-filled as **Evidence step 1** |
| 14.4 | In the modal: pick the **Subject** (your tagged entity) + a **Role** (apologist/critic/…); pick a **Maneuver** from the grouped picker | ✅ the guide block shows the maneuver's **definition + source citation + "Would make it NOT this:"** counter-indicators |
| 14.5 | Confirm there is **no stance / score / confidence control** anywhere in the modal | ✅ none exists (the whole point) |
| 14.6 | **+ evidence step** → 📍 → modal minimizes → select a second span → Done | ✅ a Step 2 row appears with the marked span; the badge later shows `·2` |
| 14.7 | Fill **Basis** (`quoted`/…), an optional **Note**, leave **Counter-note blank**, Save | ✅ **blocked**: "A counter-note is required — give the alternative / exonerating reading." |
| 14.8 | Clear the maneuver, Save | ✅ blocked: "Pick a maneuver." |
| 14.9 | Clear all evidence quotes, Save | ✅ blocked: "Add at least one evidence step with a quote." |
| 14.10 | Fill the counter-note → Save | ✅ a finding row appears: subject label + **maneuver/role/basis badges** + the lead quote |
| 14.11 | **Set baseline…** → pick the subject → descriptive register note → Save | ✅ toast "Baseline saved" (no score field anywhere) |
| 14.12 | ✎ edit the finding → change note/basis/role → Save; then 🗑 delete | ✅ edits persist; delete confirms and removes the row |
| 14.13 | Reload the reader tab on the same URL | ✅ the finding reappears (matched to the article by its evidence-anchor source URL) |
| 14.14 | DevTools console: `chrome.storage.local.get(['behavioral_findings','forensic_baselines'], console.log)` | ✅ records carry `subject_ref`, `role`, `maneuver`, ordered `anchors[]`, `counter_note`, `basis`, `suggested_by` — and **no** `stance`/`intent`/`confidence`/`lying` field |

**Publish (flag-gated)**

| # | Test | Pass criteria |
|---|---|---|
| 14.15 | Settings → Advanced → Experimental: confirm **"Publish forensic findings"** is **unchecked** by default (`xray:flags` → `forensicPublishing` absent/false) | ✅ off by default |
| 14.16 | With the flag **off**, Publish the article | ✅ summary names article/claims/etc. but **no `30062` / forensic-mirror / revision events** |
| 14.17 | A finding whose subject is **only a label/handle** (not a tagged keyed entity) | ✅ does **not** publish even with the flag on — it waits for entity linking (the subject has no pubkey) |
| 14.18 | Enable **`forensicPublishing`** → Publish on an article whose finding's subject **is** a tagged entity | ✅ a forensic sub-batch toast; summary lists `N findings` (+ `finding mirrors`) (+ `revision edges` if any); the finding row gains a **🌐** badge |
| 14.19 | Re-publish with no changes | ✅ findings are **not** re-emitted (only fresh/edited; staleness gate) |
| 14.20 | Inspect the published **kind-30062** on a relay explorer | ✅ carries `p`=subject (slot-4 `subject`), `l`=maneuver under **`xray/forensic`**, `role`, ordered `maneuver-step` tags, `basis`, and content = note + `### Counter-read`. **The firewall:** no `stance`, no `rating-value`, no `xray/assessment` label |
| 14.21 | The finding's **kind-1985 mirror** | ✅ present once; `L`/`l` `xray/forensic` + `p`=subject + `r`; no `score`, no intent |
| 14.22 | (If you created a `revision/*` edge between two published claims) inspect the **kind-30055** | ✅ `relationship` = `narrative-patch`/`recharacterizes`/`walks-back`, directional (source = earlier statement) |

**Portal (14.4)**

| # | Test | Pass criteria |
|---|---|---|
| 14.23 | Open the portal → **Library** → the **Findings** facet | ✅ published findings list with subject + maneuver; click one → inspector shows the maneuver, the evidence chain, and the **counter-read** (no score) |
| 14.24 | Open the subject's **entity view** (the person you tagged) | ✅ a **Forensic findings** block beside the audit dossier, with a lens selector |
| 14.25 | Toggle the four lenses — **Evidentiary / Executive / Survivor / Editor** | ✅ same findings, different renders: full evidence + counter-reads / a maneuver tally + one-liners / plain-language with the fair counter-read / a prose draft. **Never a score, never averaged** |
| 14.26 | Reconciliation line after publishing a finding | ✅ the `30062` counts toward "ledger says N / relays confirm M"; removing the relay + resyncing moves it to **missing** |

**Firefox**

| # | Test | Pass criteria |
|---|---|---|
| 14.27 | Repeat 14.3, 14.7, 14.18, 14.25 on Firefox ≥128 | ✅ identical behavior |

---

## Phase 14.5 — LLM assist (in-extension suggestions)

A user-invoked pass that asks Anthropic's Claude to **propose** capture
artifacts for review. Which artifact types it proposes is configurable
(Options → Advanced → LLM assist), defaulting to **Entities + Claims**;
relationships, assessments, and forensic findings are opt-in. Two consent
gates: the `llmAssist` flag (off by default) **and** a user-supplied API
key. Every item is a draft — nothing saves without Accept, nothing
publishes. Requires a real Anthropic API key
(`docs/PHASE_14_5_LLM_ASSIST_KICKOFF.md`).

**Gating (no key / no flag = no calls)**

| # | Test | Pass criteria |
|---|---|---|
| 14.5.1 | Fresh profile, flag off. Open a captured article in the reader | ✅ **no "✨ Suggest…" button** in the chrome; with DevTools Network open, no request to `api.anthropic.com` is possible |
| 14.5.2 | Settings → Advanced → **LLM assist**: confirm the toggle is **unchecked** and "No key saved yet." | ✅ default off, no key |
| 14.5.3 | Check **Enable LLM-assisted suggestions**, leave the key blank, Save → reopen the reader | ✅ the **✨ Suggest…** button is present but **disabled**, tooltip points to the key field; still zero network |
| 14.5.4 | Paste an Anthropic key + pick a **Model**, Save. Confirm the key field clears and status reads "A key is saved." | ✅ key stored; reader's Suggest button now **enabled** |
| 14.5.4b | In **Suggest these artifact types**, confirm the options | ✅ ONLY **Entities + Claims** rows exist (both checked by default) — the judgment kinds (relationships / assessments / findings / entity facts) are retired from Suggest, and the hint says where each moved (2026-07-20: Suggest IS the extraction pass) |

**Run a pass + review**

| # | Test | Pass criteria |
|---|---|---|
| 14.5.5 | On an op-ed / debate with named people, click **✨ Suggest…** (defaults) | ✅ button shows "✨ Reading…" (the ONE article-pass map call — DevTools Network shows a single `api.anthropic.com` request, or none when the extract is already cached), then a **Suggestions** modal opens with **only Entities + Claims** sections — judgment kinds can never appear here (they live at corpus level); a model badge shows the model id; claim rows' ⭐ is display-only (`load_bearing`) and the claim editor has NO "Key claim" checkbox |
| 14.5.5b | With entities already in the case registry, re-run Suggest on an article that re-mentions one under a variant name | ✅ the entity row shows the **resolution ladder**'s "≈ may already exist" chip with ranked "Use existing:" options — an exact/alias (identity) match arrives PRE-selected, a lone token-overlap match pre-selects as before, an initial+surname match is offered but NOT pre-selected — and accepting links the existing entity instead of minting a near-duplicate |
| 14.5.6 | Inspect a **Claim** proposal | ✅ summary shows the claim text + the about-entities it links, the **quote it is drawn from**, and a **⚓ grounding chip** (verbatim / typography normalized / close match %); Accept / Edit / Reject buttons |
| 14.5.6b | Inspect an **Entity** proposal | ✅ shows name · type, the **verbatim mention** with its ⚓ chip; if a same-type entity with a token-matching name already exists, a **"≈ may already exist"** select offers *Use existing* (defaulted when there is exactly one candidate) |
| 14.5.6c | Accept an entity, then `chrome.storage.local` + the article: | ✅ *Use existing* links (no duplicate id minted, row notes "Linked to existing"); either way the article gains the entity ref with the **grounded mention as context** (the mention span highlights in the body) |
| 14.5.8 | **Accept** an entity, then its claim (or click **Accept all valid**) | ✅ rows flip to "✓ accepted"; the **claims bar** gains the claims (findings are proposed by the case dashboard's forensic pass now, not here) |
| 14.5.8b | Scroll down the suggestions list, Accept a row mid-list | ✅ the list **stays where you were** — no jump back to the top |
| 14.5.8c | Click a section header's **"Accept all entities (N)"** button | ✅ only that section's valid rows accept (claims untouched); the count reflects what a click can actually do; dependency-blocked rows in an accepted section show why |
| 14.5.8d | After accepting entities, check above the claims bar | ✅ an **Entities bar** lists each tagged entity as a chip (icon + name + type, mention in the tooltip); clicking a chip scrolls to the mention in the body (mark pulses, or the mention text is selected); manual tagger tags appear there too |
| 14.5.9 | DevTools: `chrome.storage.local.get(['article_claims','behavioral_findings','entities'], console.log)` | ✅ accepted records carry `suggested_by: "llm:<model>"`; accepted claims carry a first-class `quote` (the article's own text) and, when the body wasn't edited, an `article_hash`; the finding has `counter_note`, `anchors[].quote`, and **no** `stance`/`intent`/`score` field |
| 14.5.10 | Click a claim's tagged passage / a finding's evidence in the article body | ✅ the LLM's verbatim quote resolved to a real anchor (the span highlights / jumps) |
| 14.5.10b | In the **claims bar**, each accepted claim shows its **verbatim quote** (italic block under the claim text; PDF captures add a `p. N` pill). Click the quote or the claim text | ✅ the article scrolls to the passage — the rehydrated mark pulses, or the quote text gets selected; a claim whose passage no longer exists shows a clear "could not locate" toast |

**The firewall + Edit/Reject**

| # | Test | Pass criteria |
|---|---|---|
| 14.5.11 | If the model returned a finding with a missing/empty counter-note (or no quoted anchor), find its row | ✅ shows **"✗ …counter-note / anchor"** rejected-with-reason, Accept **disabled** — it can never save in that state |
| 14.5.12 | **Edit** a finding row → clear the **Counter-read** → Apply | ✅ the row re-validates to ✗ rejected (Accept disabled) |
| 14.5.13 | **Edit** a claim's text → Apply | ✅ the row gains a **"✎ edited (you)"** badge; on Accept the stored claim is `suggested_by: "user"` (honest provenance) |
| 14.5.13b | **Edit** a claim's **quote** to text that is NOT in the article → Apply | ✅ the row re-validates to **"✗ Quote not found in the article…"**, its chip reads **⚓ not found**, and Accept is disabled (Accept-all skips it) |
| 14.5.13c | Fix that quote back to real article text (or paste a curly-quote/em-dash variant of it) → Apply | ✅ chip returns to **⚓ verbatim** (or *typography normalized*), the message "Quote re-checked against the article." shows, provenance **stays** `llm:<model>` (quote-only edits don't flip it); on Accept the stored anchor's `exact` is the **article's own text**, and a repaired claim carries `anchor_provenance` with the proposed quote it was located from |
| 14.5.14 | **Reject** a proposal | ✅ row dims to "✕ rejected"; nothing is stored for it |
| 14.5.15 | Publishing is unaffected: with `assessmentPublishing` / `forensicPublishing` **off**, Publish | ✅ accepted LLM artifacts are **not** published (suggestion never publishes) |

**Secret hygiene + errors**

| # | Test | Pass criteria |
|---|---|---|
| 14.5.16 | Export entities / a case bundle (Options → Keypair registry / case export) | ✅ the export JSON contains **no** `xray:llm:key` and no key value |
| 14.5.17 | With debug logging on, run a pass | ✅ console logs counts/model only — **never** the API key |
| 14.5.18 | Temporarily set a bad key, run a pass | ✅ a clear toast ("the key was rejected (401/403)…"), no crash |
| 14.5.19 | Options → Advanced → **Clear key**, then **Erase all** | ✅ "Key cleared."; after erase-all, `chrome.storage.local.get('xray:llm:key', console.log)` is empty and the flag is reset |

**Firefox**

| # | Test | Pass criteria |
|---|---|---|
| 14.5.20 | Repeat 14.5.4, 14.5.5, 14.5.8, 14.5.11 on Firefox ≥128 | ✅ identical behavior (the fetch runs in the SW; `anthropic-dangerous-direct-browser-access` header is sent) |

---

## Phase 17 — Entity corpus tail (E2 audit, E4 mention notes, E5 corpus view)

**LLM entity audit (E2 — needs `llmAssist` + a key; costs real API money)**

| # | Test | Pass criteria |
|---|---|---|
| 17.1 | Sidepanel → Health → "🤖 Audit with LLM…" with LLM assist OFF | ✅ an immediate error names the Options toggle — no disclosure shown, nothing sent |
| 17.2 | Same with assist on: read the disclosure, then run on a registry with a known name-variant pair | ✅ the disclosure names exactly what leaves the device (names, types, descriptions, stored mention snippets); proposals render with evidence quotes; the firewall's rejected list shows reasons |
| 17.3 | Accept a merge proposal | ✅ it lands as an alias link (Recent merges shows it with Unlink); nothing is deleted |
| 17.4 | Accept a retype proposal | ✅ the row warned about id derivation first; the entity's id is unchanged after the retype |

**Mention notes (E4 — needs `entityCorpusPublishing` on)**

| # | Test | Pass criteria |
|---|---|---|
| 17.5 | Publish an article tagging 2–3 keyed entities | ✅ the publish summary counts the mention notes in the corpus line; each note is signed by the ENTITY's key (inspect kind 1: `p` publisher marker, `a` mention ref, `x` hash, verbatim `quote`) |
| 17.6 | Follow one entity's npub in another NOSTR client | ✅ the "Mentioned in…" note renders as a normal text note with the quote and the article link |
| 17.7 | Re-publish the SAME article | ✅ no duplicate notes (the ledger keys on entity+url+hash); edit the article so its hash changes and re-publish → a NEW note appears (edition provenance) |
| 17.8 | Check the workspace's bound CASE entity | ✅ it emitted NO kind-1 note — the custody rule holds |

**Entity corpus view (E5)**

| # | Test | Pass criteria |
|---|---|---|
| 17.9 | Portal → an entity → "Entity corpus" | ✅ the wire kind-0 card (name/about/`i` tags), per-kind counts, and the merged timeline (entity-signed rows labeled); everything renders without the local registry |
| 17.10 | Open the corpus of a pubkey with nothing on relays | ✅ the honest empty states ("No kind-0 profile found…", "Nothing on these relays yet") — never invented content |

## Phase 18 — Complex content (tables, math, PDFs)

**Tables & math (C1)**

| # | Test | Pass criteria |
|---|---|---|
| 18.1 | Capture a page with a complex table (rowspan/colspan or a caption — e.g. a Wikipedia comparison table) | ✅ the reader renders the table as a real table (not mangled pipes); the markdown pane shows it fenced in `<!--xr:island:table-->` with sanitized HTML |
| 18.2 | Capture a page with a simple 2×2 grid table | ✅ it stays a GFM pipe table (no island) |
| 18.3 | Capture a page with KaTeX or MathJax math (e.g. a technical blog) | ✅ markdown carries `$…$` / `$$…$$` TeX (KaTeX/MathJax-v2) or a `math` island (MathJax-v3/MathML) — never rendered glyph soup |
| 18.4 | Publish 18.1's article, then reconstruct it from the relay (portal) | ✅ the island renders identically; hand-editing the fenced markdown to contain `<script>` renders as ESCAPED text, never as markup |

**PDF capture (C3/C4)**

| # | Test | Pass criteria |
|---|---|---|
| 18.5 | Open a text PDF (e.g. an arXiv paper PDF) in a tab, click the X-Ray toolbar icon | ✅ the reader opens on the `?pdf=` path and shows extracted markdown — headings, paragraphs, two-column papers in correct reading order (left column before right) |
| 18.6 | DevTools on the reader: inspect `state.article.extraction` | ✅ `{ method: "pdfjs-…", source_hash: <64-hex>, page_count, archived: true }`; the `source_documents` IndexedDB store holds the original bytes under that hash |
| 18.6b | Capture a PDF with SOME scanned pages (or a form-heavy/glyph-shredded one) | ✅ a **⚠️ Extraction quality** banner above the article names the affected pages ("little or no text layer… content is missing" / "short fragments… verify quotes"), cites the `source_hash`, and dismisses; a clean text PDF shows no banner (and `extraction.warnings` is absent) |
| 18.7 | Select a sentence in the PDF capture → Add as claim → Accept, then inspect the claim's `anchor` | ✅ the selector array includes `{"type":"FragmentSelector","value":"page=N"}` with the right page |
| 18.8 | Click the toolbar icon on a scanned (image-only) PDF | ✅ a clear error explains there is no text layer (LLM transcription is designed, not built) — no junk capture is created |
| 18.9 | Load a PDF behind a login where refetch fails (or use `?pdf=import`) | ✅ the Import-file picker appears; picking the saved PDF captures it (URL provenance retained when known) |
| 18.10 | Repeat 18.5 on Firefox ≥128 | ✅ identical behavior (routing normalizes Firefox's viewer URL; extraction runs in the reader page) |
| 18.12 | Capture a figure-bearing PDF (e.g. a paper with charts/photos) | ✅ figures appear in the article inline, roughly where they sit on the page, with a caption or `Figure (page N)` alt; `state.article.extraction.figures` is the count; the `source_documents` store holds each figure as a PNG keyed by its sha256, and the markdown carries `![alt](xray-figure:<sha256>)` refs |
| 18.13 | Capture a PDF whose image-only page has NO text layer | ✅ the page's image is captured and shown, and that page is **not** listed in the `sparse-pages` warning (its content was captured); a page with neither text nor figure still is |
| 18.14 | With Signing = **Local**, publish a PDF capture (article + a claim) | ✅ publish succeeds end-to-end (no "Session record missing"); with Signing = NIP-07 the error says to switch to Local/NSecBunker for PDF captures |
| 18.15 | Right-click a PDF tab → **Capture this page with X-Ray** | ✅ the PDF reader opens (same as the toolbar icon) — not the Settings page |
| 18.16 | Open a local `file:///…/doc.pdf` tab → toolbar icon | ✅ the reader opens on the Import-file picker (`?pdf=import`); picking the file captures it and the archive row's URL is `file:///imported/<hash16>/…` (two different files named alike don't collide) |
| 18.17 | Open `https://…/real.pdf?file=<url-encoded other PDF>` → toolbar icon | ✅ the capture is of **real.pdf** (check `state.article.url`), never the `file=` target |
| 18.18 | Capture a two-column LaTeX/IEEE paper (10–18pt gutter) with a figure in the right column | ✅ reading order is left column then right; the figure appears within the right column's text, not at the top of the page |
| 18.19 | Capture a PDF containing a `/Rotate 90` (landscape) page with text | ✅ the rotated page's text reads as real lines in visual order — not jammed/interleaved fragments; a claim quoted from that page grounds and carries the right page anchor |
| 18.20 | On **Chrome**, capture a PDF whose figures are JPEG photographs (most scanned-photo reports) | ✅ the photos are captured as figures (pre-fix: Chrome's ImageDecoder hands back a `VideoFrame` and every JPEG figure was dropped); `extraction.figures` ≥ 1 |
| 18.21 | On **Firefox ESR 128–133**, capture any PDF | ✅ capture works at all (pdf.js calls `Promise.try` in its worker RPC; without the shim the first `getDocument` throws and nothing loads) |
| 18.22 | Toolbar-capture a PDF link carrying a fragment (`…/paper.pdf#page=3`) and separately the bare URL | ✅ both open the same capture identity — `state.article.url` has no `#page=…`, one archive row, one d-tag |
| 18.23 | Capture a figure-bearing PDF, tag one entity in the body, switch to Markdown view and back to Reader | ✅ figures still render (pre-fix: the view round-trip revoked their blob URLs and they broke permanently) |
| 18.24 | Capture a PDF whose paragraphs are numbered (a filing: "14. …", "15. …"), publish WITHOUT editing | ✅ the published 30023 body carries the original numbers and matches `state.article.markdown` byte-for-byte (no "1." renumbering, no escape backslashes); the reader body shows the real numbers |
| 18.25 | Publish a PDF capture, close the tab, re-open the same `?pdf=` URL and click "Load archive" | ✅ the body renders as an article (not raw markdown text); figures render; claims still get page anchors |
| 18.26 | Capture a CJK (Japanese/Chinese) PDF | ✅ text extracts (pre-fix: zero text and a false "likely a scan" refusal — predefined CMaps now ship in `dist/cmaps/`) |
| 18.27 | Capture a PDF with JBIG2/JPEG2000 images (archival scan with a text layer) | ✅ such figures decode and archive (wasm decoders now ship in `dist/wasm/`) |
| 18.28 | Capture `https://arxiv.org/pdf/<id>` directly (no .pdf suffix) | ✅ the capture carries `state.article.scholar.arxiv_id` and the published 30023 gains the `arxiv`/`i` tags — identity no longer depends on capturing the abs page |
| 18.29 | On **Edge**, open any PDF tab → toolbar icon | ✅ the PDF reader opens (Edge's viewer hosts content scripts, so the sendMessage-failure fallback never fires there — pre-fix the toast said "Could not extract an article from this page") |
| 18.30 | Open a PDF in **Google Drive's preview** (`drive.google.com/file/d/…/view`) → toolbar icon | ✅ the PDF reader opens on the DOCUMENT (real title, all pages, pageMap) — not an HTML scrape of the viewer titled "Page N of M" with line-per-paragraph text; a Drive preview of a non-PDF file still captures as a normal page |
| 18.31 | Capture a PDF with an evidence/results **table** (3+ columns) | ✅ each row reads left-to-right on one line (`label · value · value`) with row↔value links intact — not every label in one paragraph followed by a scrambled column of numbers; prose around the table still flows |

**LLM extraction assist (C5 — needs the `llmAssist` flag + an API key; each pass costs real API money)**

| # | Test | Pass criteria |
|---|---|---|
| 18.32 | Capture a SCANNED PDF (no text layer) | ✅ instead of the old dead-end refusal, a consent modal offers "Transcribe with LLM" and states plainly the document leaves the device (size + page count shown); Cancel aborts the capture with a clear message |
| 18.33 | Consent to 18.32's transcription | ✅ the article renders with a 🤖 "Machine-transcribed from a scanned document" banner naming the model; `extraction.method` is `llm:<model>`; the original bytes are archived (source_hash in the banner) |
| 18.34 | Publish 18.33's capture, then Load archive from a fresh tab | ✅ the 30023 carries `extraction-method` + `source-hash` tags; the reloaded article STILL shows the transcription banner (the marker survives the relay round trip) |
| 18.35 | Capture a PDF that triggers extraction-quality warnings, click "Reconstruct with LLM…" | ✅ consent modal first (gates checked BEFORE it — with LLM assist off the button errors immediately, no consent asked); after the pass, a toast reports "N of M spans could not be verified and were discarded" (or all-verified); the body text is byte-identical to substrate text wherever it survived |
| 18.36 | With LLM assist configured, capture a CLEAN PDF (no warnings) | ✅ no "Reconstruct with LLM…" button appears — the assist is offered only where deterministic extraction says it struggled |
| 18.37 | After 18.35, make a claim quoting the reconstructed body | ✅ quote grounding works and page anchors resolve (the reconstructed pageMap feeds them) |

**Scholarly metadata (C2)**

| # | Test | Pass criteria |
|---|---|---|
| 18.11 | Capture a journal-article page (or arXiv abs page) and publish | ✅ `state.article.scholar` carries `doi`/`arxiv_id`/authors; the 30023 gains `['doi', …]`, `['i','doi:…']`, and/or `['arxiv', …]` tags; a plain blog capture gains none |

## Phase 15 — Truth adjudication (15.1–15.10)

Rows 15.1–15.13 are the **model console walk** (slices 15.1–15.3 have no
UI of their own); rows 15.14–15.20 are the **reader click-through**
(slice 15.8 + the publish path); rows 15.21+ cover the integrity/entity
layers (integrity authoring got its 🤝 modal in 15.10; the console walk
remains the canonical row set). Dynamic `import()` is banned in the service
worker — use the **options page** (right-click toolbar icon → Options →
F12). On Firefox: `about:debugging` → X-Ray → **Inspect**, with the
options page open.

Paste each numbered block as a unit. Every `create` is idempotent, so
re-running after a page reload converges on the same records.

**15.A — setup (paste once per page load):**

```js
const { TruthAdjudicationModel, VerdictModel, verdictVariance } =
    await import('/src/shared/truth-adjudication-model.js');
const { attestProposition, convergenceForProposition } =
    await import('/src/shared/truth-attestation.js');
const { ClaimModel } = await import('/src/shared/claim-model.js');
const { EvidenceLinker } = await import('/src/shared/evidence-linker.js');

const claim = await ClaimModel.create({
    text: 'The senator voted against the bill on March 3.',
    source_url: 'https://example.com/article' });
const prop = await TruthAdjudicationModel.create({
    claim_id: claim.id, proposition_class: 'event-fact',
    resolution_criteria: { criteria: 'The official roll-call record.' },
    subject_role: 'enacted' });
```

| # | Test | Pass criteria |
|---|---|---|
| 15.1 | 15.A, then `prop` | ✅ record has `proposition_class`, `resolution_criteria.horizon: 'already-determinable'`, `subject_role: 'enacted'`; no verdict/score field |
| 15.2 | `await TruthAdjudicationModel.create({ claim_id: 'claim_doesnotexist00', proposition_class: 'event-fact', resolution_criteria: { criteria: 'x' } })` | ❌ throws `Claim not found` — the atomization gate |
| 15.3 | `await TruthAdjudicationModel.create({ claim_id: claim.id, proposition_class: 'prediction', resolution_criteria: { criteria: 'x' } })` | ❌ throws `requires a resolution horizon` |
| 15.4 | `await TruthAdjudicationModel.create({ claim_id: claim.id, proposition_class: 'state-fact', resolution_criteria: { criteria: 'x' }, occurred_at: 1614729600 })` | ❌ throws `no false precision` (occurred_at demands occurred_precision) |
| 15.5 | Attest 3 sources: `rollCall` (tier-1, `origin_key: 'congress-roll-call-71'`), then two claims both on `origin_key: 'ap-wire'` — first with an `independence_note`, second with casing `'AP-Wire'` — plus one `'anon-blog'` claim with **no** note; then `await convergenceForProposition(prop.id)` | ✅ `total_attestations: 4, origin_count: 3, independent_count: 2, undemonstrated: ['anon-blog']`; `origin_groups` lists every link id + note (the derivation) |
| 15.6 | `await EvidenceLinker.create({ source_claim_id: <any>, target_claim_id: claim.id, relationship: 'contradicts', attestation: { tier: 'tier-1', origin_key: 'x' } })` | ❌ throws `only valid on a supports link` |
| 15.7 | `const verdict = await VerdictModel.create({ proposition_id: prop.id, verdict: 'established-true', evidence_for: [{ quote: 'Roll-call 71: Nay.', tier: 'tier-1' }], caveats: ['Could not verify a later motion.'] })` | ✅ `standard_of_proof: 'preponderance'` (defaulted per class AND declared); no score/confidence field |
| 15.8 | Create a `stated-value` proposition on `claim`, then rule on it | ❌ `VerdictModel.create` throws `not adjudicable as true/false` — the §3.1 firewall; the *proposition* create succeeds (recording is legal, ruling is not) |
| 15.9 | `await VerdictModel.create({ proposition_id: prop.id, verdict: 'established-true', evidence_for: [{ quote: 'x' }], caveats: [] })` | ❌ throws — caveats are mandatory |
| 15.10 | `await VerdictModel.create({ proposition_id: prop.id, verdict: 'contested', evidence_for: [{ quote: 'x' }], caveats: ['y'] })` | ❌ throws `BOTH ways` — contested needs both sides |
| 15.11 | Supersede: `const v2 = await VerdictModel.create({ proposition_id: prop.id, supersedes: verdict.id, verdict: 'contested', evidence_for: [{ quote: 'Roll-call 71: Nay.' }], evidence_against: [{ quote: 'Amended record shows a revote.' }], caveats: ['Conflicting records.'] })`, then `await VerdictModel.get(verdict.id)` | ✅ old record: `superseded_by: v2.id` and **nothing else changed**; `getActiveForProposition(prop.id)` returns `v2` |
| 15.12 | `typeof VerdictModel.update` | ✅ `'undefined'` — append-only by construction |
| 15.13 | `verdictVariance([{ verdict: 'established-true' }, { verdict: 'contested' }])` | ✅ per-state counts, `unanimous: false`; **no** consensus/score/mean field exists on the result |

**Reader UI (15.8) — no console needed.** Capture any article, add a
claim via the normal claim flow, then:

| # | Test | Pass criteria |
|---|---|---|
| 15.14 | Claims bar → the claim row shows a **🏛** action | ✅ button present beside ⚖; tooltip "Adjudicate this claim" |
| 15.15 | 🏛 → pick **Event fact**, criteria "the official record", role **Enacted**, ruling **Insufficient evidence**, caveats one line → Save | ✅ toast "Ruled: insufficient-evidence"; the row gains a `📋 Event fact · ∅ Insufficient evidence` badge; 🏛 becomes 🏛✓ |
| 15.16 | 🏛 again, same class | ✅ fields load the existing proposition; the banner shows the **active ruling** and Save reads "Save superseding ruling" |
| 15.17 | Save a new ruling (e.g. **Established true** with one cited evidence-for claim + a caveat) | ✅ toast "…(supersedes prior ruling)"; badge updates; re-open shows the new active ruling |
| 15.17a | Evidence for → **+ cite** → the picker lists every captured claim/quote across ALL articles (📋 local / ⚖ assessed-foreign; search filters by text, quote, speaker, url — the list VISIBLY narrows as you type and restores on clear); pick a local claim from ANOTHER article, then + cite again and pick an assessed-foreign one | ✅ each picked row renders origin icon + speaker-first label ("W.H.O. — “…”" when the claim has a speaker) + host + tier select + a why-note input; there is NO quote box and NO URL field — evidence that isn't captured yet can't be typed in (the empty picker says to capture it as a claim/quote first) |
| 15.17b | Publish (flag on), then inspect the raw 30063 in the portal | ✅ each `evidence-for` tag carries the linked claim's verbatim quote, the tier, the claim's source url, and — if the cited local claim is published — its 30040 coordinate in the coord slot (otherwise empty until next publish); the inspector renders the url as a link and the coordinate as a copyable chip |
| 15.18 | Pick **Stated value** or **Interpretation** as the class | ✅ the ruling section is replaced by the 🔥 firewall explainer; Save reads "Save proposition"; the badge reads "not truth-adjudicable" |
| 15.19 | Ruling with **no caveats**, or **Contested** with one-sided evidence, or a **Prediction** with no horizon | ❌ the modal surfaces the model's error inline; nothing saves |
| 15.20 | Options → Advanced → **Truth adjudication** → check "Publish adjudicated verdicts…" → Save → reader **Publish** | ✅ after the claim publishes, "Also publishing adjudications…" toast; summary gains `n/n verdict` + mirror segments; second publish re-emits nothing (staleness gate); unchecking the toggle removes the adjudication segment entirely |

**Integrity + entity record (15.4/15.5) — console walk** (the 🤝
integrity modal shipped in 15.10; these console rows remain the
canonical model-level checks). In the options-page console, after 15.A:

| # | Test | Pass criteria |
|---|---|---|
| 15.21 | Create a word (stated-commitment, role `stated`) and a deed (event-fact, role `enacted`) whose claims share an `about` entity, then `IntegrityModel.create({word_proposition_id, deed_proposition_ids, match: 'broken', evidence_for: [{quote: '…'}], caveats: ['…']})` (import from `/src/shared/integrity-model.js`) | ✅ record with `standard_of_proof: 'clear-and-convincing'` (defaulted), `entity_ids` = the shared entity; no intent/score field |
| 15.22 | Same create with `match: 'contradicted'` on the commitment word, or with an `ascribed` word | ❌ throws (per-word-class vocabulary; by-construction exclusion) |
| 15.23 | `gap: { cause: 'lie', note: '' }` | ❌ throws "must be documented" — intent is never inferred |
| 15.24 | `await IntegrityModel.timelineForEntity('<entity id>')` | ✅ chain heads ordered on the deeds' occurred_at, undated last |
| 15.25 | `const { entityIntegrityRecord, declaredCoverage, optionalRollup } = await import('/src/shared/truth-entity-record.js')`; `optionalRollup(await entityIntegrityRecord('<entity id>'))` | ✅ `null` — no aggregate without declared coverage |
| 15.26 | Re-run with `{ coverage: declaredCoverage({assessed_count: 1, universe_estimate: 10, method: 'smoke fixture'}) }` | ✅ rollup counts + a sentence carrying "high-standard", the 1/10 coverage, and the method |
| 15.27 | 30064 publish leg: with the flag on and the word/deed claims + a keyed entity published, Publish | ✅ summary shows `n/n integrity finding`; second publish re-emits nothing |

**Read-back (15.9)** — needs published adjudications (rows 15.20/15.27):

| # | Test | Pass criteria |
|---|---|---|
| 15.28 | My Archive → fetch → Library | ✅ **Verdicts** / **Integrity** facets appear; published rulings list as `Verdict — <state>` / `Integrity — <match>`; clicking opens the inspector with evidence, standard, caveats, disclosure, and any precedent citations on the face |
| 15.29 | My Archive → Reconcile | ✅ published verdicts/findings reconcile (in ledger & on relays); an unpublished chain head shows in the local-only counts; a superseded ruling never does |
| 15.30 | Portal → entity view for the finding's subject | ✅ the **Integrity record** block renders: dimension counts beside their lists, the timeline ordered on deed event-time, calibration/corrections lines; declaring coverage (assessed/universe/method) unlocks the rollup sentence; without it the rollup line stays "no aggregate" |
| 15.31 | Reader → 🏛 on the published claim → **Others' rulings** | ✅ fetches foreign 30063s for the selected class; shows each ruling + the spread ("disagreement is data"), never a consensus number; malformed rulings (the read-side adequacy nulls) simply don't appear |

**Authoring UI (15.10)** — replaces the 15.21-series console steps
when preferred:

| # | Test | Pass criteria |
|---|---|---|
| 15.32 | Claims bar → **🤝 Integrity…** | ✅ modal lists only word-eligible propositions (stated commitments/values); picking one filters deeds to enacted facts sharing its entity; match chips match the word class |
| 15.33 | Rule a `broken` match with a caveat; reopen with the same word+deeds | ✅ saved via toast; reopening shows the active match and "Save superseding finding" |
| 15.34 | Gap: cause `constraint` with no pick, or any cause with no note | ❌ inline error (documented-only; constraint needs its corroborated action-fact) |
| 15.35 | 🔗 link flow → relationship **supports** | ✅ the attestation fields appear (tier / origin key / independence note); filling an origin key saves attestation metadata; the adjudicate modal for the target's proposition then shows the convergence line ("N demonstrated-independent origin(s) of M …") |

**Operator disciplines (v1)** — §2 defenses that ship as practice, not
mechanism; follow them until tooling lands: seek **kept** commitments as
hard as broken ones (balance-sheet symmetry — an entity record that only
ever accretes `broken` is a selection-bias smell, not a finding); fill
the ruling's **Disclosure** field whenever you have a relevant interest
(adjudicator exposure); **bootstrap on high-knowability propositions**
(court records, official rolls) before reputationally heavy ones; and if
your verdicts never discomfort your own camp, treat your calibration as
broken and audit your selection.

**15.B — cleanup:**

```js
chrome.storage.local.remove(['adjudicable_propositions', 'adjudicated_verdicts', 'integrity_findings']);
await EvidenceLinker.deleteForClaim(claim.id);
// then ClaimModel.delete(...) for each test claim created above.
// Only blanket-remove 'article_claims'/'evidence_links' on a disposable
// profile — real captures share those keys.
```

---

## Phase 16 — Moral lens (lens-readings, 16.1–16.4)

> Historical developer checks only. The feature is parked and its
> Settings control was removed. Skip this section on a normal build.

Rows 16.1–16.9 are **keyless** (registry authoring + gating negatives +
the code-enforced pre-flight refusals — no network is reachable from any
of them); rows 16.10+ need a **real Anthropic API key** and spend real
tokens — run them on a **short op-ed with a cheap model** (Options →
Advanced → LLM assist → Model). Dynamic `import()` is banned in the
service worker — use the **options page** console (right-click toolbar
icon → Options → F12). On Firefox: `about:debugging` → X-Ray →
**Inspect**, with the options page open.

Paste each numbered block as a unit. Jurisdiction `create` throws on an
id collision — re-running after a page reload is a no-op error, not
divergence (delete via 16.B first if re-seeding).

**16.A — setup (paste once per page load):**

```js
const { JurisdictionModel, treatAsLiving, admissibleAuthorities } =
    await import('/src/shared/jurisdiction-model.js');
const { lensPreflightRefusal } = await import('/src/shared/lens-engine.js');
const { ClaimModel } = await import('/src/shared/claim-model.js');

// A worldview lens with pluralism encoded (Appendix A.2 template).
const christianity = await JurisdictionModel.create({
    jurisdiction_type: 'worldview',
    display_name: 'Christianity (multi-tradition)',
    internal_divisions: ['Catholic social teaching', 'Reformed'],
    corpus_provenance: { curated_by: 'me', selection_basis: 'texts the target essay itself invokes' },
    corpus: [{
        citation: { work: 'Bible (NRSV)', edition: 'NRSV Updated Edition, 2021',
                    locator: 'Matthew 20:25-28', tradition: 'shared', language: 'en' },
        excerpt: 'whoever wishes to be first among you must be your slave',
        admissibility: 'published-scripture' }] });

// A living persona with ONLY a social capture loaded — the guardrail bait.
const living = await JurisdictionModel.create({
    jurisdiction_type: 'persona', display_name: 'Living Author',
    is_living_person: true,
    corpus: [{ citation: { work: 'x.com post', locator: 'status/123' },
               excerpt: 'a tweet', admissibility: 'social-capture' }] });

// A persona whose living bit was never set — must be TREATED as living.
const unknownBit = await JurisdictionModel.create({
    jurisdiction_type: 'persona', display_name: 'Unknown Author' });
```

**Registry + guardrails (16.1 — all console, all keyless):**

| # | Test | Pass criteria |
|---|---|---|
| 16.1 | `await JurisdictionModel.list()` | ✅ three records; `christianity.id === 'christianity-multi-tradition'` (slug ids); codified/worldview rows have `is_living_person: null` and NO entity/keypair anywhere |
| 16.2 | `await JurisdictionModel.create({ jurisdiction_type: 'worldview', display_name: 'X', entity_id: 'entity_abc' })` | ❌ throws `entity_id is persona-only` |
| 16.3 | `await JurisdictionModel.addAuthority(christianity.id, { citation: { work: 'W', locator: 'L' }, excerpt: 'a'.repeat(501), admissibility: 'published-book' })` | ❌ throws `exceeds 500 characters … never silently truncated` |
| 16.4 | `treatAsLiving(unknownBit)` / `treatAsLiving(christianity)` | ✅ `true` (absent bit fails closed) / `false` (never applies to a worldview) |
| 16.5 | `admissibleAuthorities(living)` | ✅ `[]` — the social capture is inadmissible for a living persona |
| 16.6 | `lensPreflightRefusal(living)` / `lensPreflightRefusal(unknownBit)` | ✅ `{ code: 'living-person-ungrounded', … }` both — refused in code, before any network call |
| 16.7 | `chrome.storage.local.get('lens_jurisdictions', console.log)` | ✅ the registry map, id→record — a plain local registry; no kind-0, no relay traffic |

**Gating negatives (reader + options — keyless):**

| # | Test | Pass criteria |
|---|---|---|
| 16.8 | `moralLens` flag OFF (default): capture any page → reader | ✅ **no lens UI anywhere** (the whole "Lens readings" section is absent); Options → Advanced shows the Moral lens block with its consent copy stating the article text **plus jurisdiction definitions and authority excerpts** are sent |
| 16.8b | Enable Moral lens in Options (no API key saved) → re-open reader | ✅ section appears; **Run lens reading…** disabled with the "Set an Anthropic API key" hint — flag-on/keyless means no call is reachable |
| 16.8c | Key saved but `llmAssist` OFF | ✅ lens control fully live — the two flags are independent gates; Suggest/audit buttons stay hidden |
| 16.9 | With flag+key on: Run → pick ONLY `Living Author` + any claim → Run reading | ✅ cost confirm states **1 API call**; the card renders **refused pre-flight** with the living-person message; devtools Network shows **zero** api.anthropic.com requests |

**Keyed rows (real key, short op-ed, cheap model):**

| # | Test | Pass criteria |
|---|---|---|
| 16.10 | Capture a short op-ed; capture 2–3 claims incl. one factual (e.g. a dated vote); Run lens → pick `christianity` + all claims; type the factual claim as **Factual** | ✅ confirm names the call count; per-jurisdiction card renders with readings — **structure asserted, never specific dispositions** (the pass is nondeterministic) |
| 16.11 | Every confidence chip | ✅ carries "fidelity, not truth" + the full §5.1 note on hover — on EVERY chip |
| 16.12 | The factual claim's row | ✅ "deferred to truth layer" badge + a corpus-stance descriptor (asserts/denies/silent) — **never** a disposition; 🏛 opens the adjudicate modal on that claim |
| 16.13 | A claim the corpus can't address | ✅ reads `silent` (never a guess) with recommended sources in the grounding report |
| 16.14 | Panel composition block | ✅ empaneled list + selection basis (or "not stated"); running ONLY a hostile lens produces the ⚠ one-sided-panel symmetry flag |
| 16.15 | Grounding report | ✅ grounded/inference-only counts; single-work multi-vocal corpus shows the §5.3 thin-representation flag |
| 16.16 | Derived-only guarantees, after a successful run | ✅ `chrome.storage.local.get(null, o => console.log(Object.keys(o)))` shows **no new keys** vs before the run; publish summary has **no lens segment**; `chrome.storage.session.get(null, console.log)` shows the `xray:lensread:<id>` cache |
| 16.17 | Close the reader tab mid-run → re-capture the page → reader | ✅ dropped results are gone (the confirm warned about this); re-opening the SAME capture id within the session re-renders the cached panel with **no** new API call |
| 16.18 | Bad key (edit the saved key to garbage) → Run | ✅ per-jurisdiction card fails with the 401/403 message pointing at Options; the rest of the panel still completes |
| 16.19 | Oversized target (a very long capture, >120k chars) → Run | ✅ the grounding report carries the truncation flag — never silent |
| 16.20 | Long panel (4+ jurisdictions) with the SW devtools open | ✅ each per-jurisdiction call arrives as its own message (SW log); the worker survives the whole run; partial failures render failed-with-reason while the rest complete |
| 16.21 | Repeat 16.8, 16.9, 16.12 on Firefox ≥128 | ✅ identical behavior (the background page is an event page there, not a service worker) |

**16.B — cleanup:**

```js
chrome.storage.local.remove(['lens_jurisdictions']);
// The session cache (xray:lensread:*) dies with the browser session on
// its own. Then ClaimModel.delete(...) for any test claims created.
```

---

## Identity & workspace (profiles and archive reset)

Use disposable data. Make a full backup before testing either reset.
Settings → Signing controls the identity. Advanced → Archive data controls
the shared archive.

| # | Test | Pass criteria |
|---|---|---|
| IW.1 | Signing ▸ Identity → **New identity…** → label "Epistack" → Generate & switch | ✅ Active line shows **Epistack** + a fresh npub; profile row appears marked ACTIVE; "Active method" line shows the new npub |
| IW.2 | With a pre-existing unlabeled key active, **Save current as profile…** → "Personal" | ✅ row appears; Active line switches from "unsaved identity" to **Personal**; the save button disappears |
| IW.3 | **Use** on the other profile | ✅ the active identity changes and existing records keep their attribution |
| IW.4 | **Remove** on the ACTIVE profile's row | ✅ no Remove button is offered on the active row at all |
| IW.5 | **Import nsec…** with a known nsec + label | ✅ imports, saves, switches; same npub as the key's origin |
| IW.6 | Advanced ▸ **Download backup (JSON)** | ✅ file downloads; contains `identity_profiles` and content stores; does **not** contain `xray:llm:key` |
| IW.7 | Advanced → **Reset archive data…** → type `RESET` | ✅ the storage snapshot downloads first. It contains keys and omits IndexedDB. After reopening tabs the archive and entity keys are cleared, settings and saved identities remain. |
| IW.8 | Capture a new source after reset and publish to a test relay | ✅ the new event has the active signer. Prior public events remain on the relay. |
| IW.9 | Open My Archive and switch between local and external views | ✅ the view changes without changing the active signing profile |

---

## Phase 6 — Entity sync

Run on **Device A** (your normal profile) and **Device B** (a
fresh browser profile). Both must have the X-Ray extension loaded
and at least one entity tagged on Device A.

| # | Test | Pass criteria |
|---|---|---|
| 6.1 | Choose the same disposable Local identity under Signing on A and B | ✅ verify the public identifier on both devices |
| 6.2 | Push subject records from A to a test relay | ✅ new encrypted records use the `xray-subject-v2:` prefix |
| 6.3 | Pull again on A | ✅ no duplicated subjects |
| 6.4 | Pull on B | ✅ shared subject references match, without importing an entity secret |
| 6.5 | Edit a subject on B, push and pull on A | ✅ verify the updated record and earlier aliases |
| 6.6 | Check a legacy encrypted record alongside a new one | ✅ earlier signatures and archived key material remain intact |

---

## Phase 7 — Archive reader

### Cache + archive banner

| # | Test | Pass criteria |
|---|---|---|
| 7.1 | Open any article via the toolbar icon → reader opens, capture is cached | ✅ |
| 7.2 | Close the reader, navigate away, then re-capture the original URL | ✅ the reader's archive banner offers the cached copy |
| 7.3 | DevTools → Application → IndexedDB → `xray-archive` → `articles` | ✅ entry exists for the URL hash |
| 7.3a | On an open capture with claims, click the 🗑 header button (S4) | ✅ the confirm names the article, counts prior versions, and states what is KEPT (claims/audits by count, published relay events, source bytes) — never a bare "are you sure" |
| 7.3b | Confirm 7.3a's delete, then re-run 7.3 and re-capture the URL | ✅ the IndexedDB row is gone; claims still list in the reader for the URL; the fresh re-capture starts a NEW row with no prior versions |
| 7.3c | Settings → Advanced → **Clear signing key and settings…** | ✅ confirm mentions the local signing key. The active key and preferences clear. Saved profiles and research remain. |

### Paywall fallback

URL: any article behind a paywall you've previously published from
inside (so a relay copy exists).

| # | Test | Pass criteria |
|---|---|---|
| 7.4 | Visit the paywalled URL fresh → toolbar-icon capture → reader | ✅ banner above the body offers either "📦 Your archive (date)" OR "🌐 Relay archive by npub…" |
| 7.5 | Click "Load archive" | ✅ body swaps to the longer cached/relay copy; toast confirms |
| 7.6 | Click "Keep capture" instead | ✅ banner dismisses; current capture stays |

### Archive integrity (the 2026-07-17 stack — MUST be walked by hand)

Everything above checks that the body *swaps*. None of it checks that it
swapped to the **right** body, or that the hash survived. All four bugs
below shipped undetected past a green suite, and every fix was verified by
**simulating** the reader (`tests/archive-reload-hash.test.mjs` replays the
state machine) — nothing here has been driven in a real browser. Walk it
after any change to `archive-draft.js`, `loadArchivedArticle`,
`adoptArticle`, or the publish body assembly.

Prereq: an article you have **published**, whose body contains characters
turndown escapes — `5 * 3`, `that_is_it`, `[1]`, a line starting `14.`.
Plain prose round-trips cleanly and will pass against the bug.

| # | Test | Pass criteria |
|---|---|---|
| 7.7 | Re-capture the published URL. Note the "content hash" line under the body. Click **Load archive**, then **Publish** again with no edits. Compare the hash line before and after | ✅ **identical**. A changed hash means the reload→republish drift is back; it forks every audit anchored to this article, and the new event REPLACES the old at the same NIP-33 coordinate |
| 7.8 | Repeat 7.7 three more times on the same article | ✅ the hash never moves. Drift is exponential (escape backslashes n → 2n+1), so a second cycle makes it obvious |
| 7.9 | Load archive → tag **one entity** → Publish | ✅ hash unchanged. Tagging is text-neutral; the span never reaches the wire |
| 7.10 | Load archive → fix a typo in the **title** (not the body) → Publish | ✅ **body** hash unchanged |
| 7.11 | Load archive → open the **Markdown** tab, look, switch back → Publish | ✅ hash unchanged, and the Markdown tab shows **markdown** (not HTML) |
| 7.12 | Load archive → **Media** button → attach a transcript → Publish | ✅ the published body is **NOT empty** and contains both the transcript and the original text. ⚠️ This is the one that nearly shipped an empty kind-30023 (`x` = `e3b0c442…` = sha256 of "") **over the real article** — check the event body, not just the reader, which paints correctly either way |
| 7.13 | Load archive → genuinely **edit the body** → Publish | ✅ the hash **does** change. The fix must not suppress real edits — that is a different article |
| 7.14 | Capture article **A** that links to article **B**, publish A. Then visit **B** (never captured) and capture it | ✅ the banner does **NOT** offer A's body under B's URL. Publishing an article co-emits indexed `r` tags for its first 25 outbound links, so B's archive probe matches A; with no published capture of B, A is the only candidate and wins silently (`altCount: 0`, no "N versions" tell) |
| 7.15 | Re-capture any published, unedited article | ✅ the archive banner does **not** appear. It used to fire ~100% falsely on every published article, every visit — it compared raw HTML across two substrates that can never match |
| 7.16 | Options → Advanced → Archive banner → `always` (the default), then repeat 7.15 | ✅ still silent. `always` must mean "when it actually differs", not "always" |

---

## Cross-cutting polish

### Signing methods + active-method line

| # | Test | Pass criteria |
|---|---|---|
| S.1 | Fresh install → Setup opens with Read & Verify selected → Signing tab | ✅ first-run banner asks the user to pick a method |
| S.2 | Pick **Local** → **New identity…** → enter a label → **Generate & switch** → **Save** | ✅ npub appears in the Active method line at the top of the tab |
| S.3 | Switch to **NIP-07** (with nos2x or Alby installed) → Save | ✅ Active method line shows "NIP-07"; on a tabbed reload the init log says `NIP-07 extension detected` |
| S.4 | Switch to **NSecBunker** with a running bunker URL → click **Test connection** | ✅ "Connected." status; Active method line shows "Bunker" |
| S.5 | With **Local** active, capture and publish an article | ✅ no signer-extension prompt; published event's `pubkey` matches the local npub |
| S.6 | Local panel → **Show nsec…** → **Copy** | ✅ nsec lands in clipboard; warning text is visible |

### Options page

| # | Test | Pass criteria |
|---|---|---|
| O.1 | Right-click toolbar icon → **Settings…** → Relays tab | ✅ per-relay rows render with read / write / enabled checkboxes |
| O.2 | Add a relay URL → Save → reload the Options page → relay still listed | ✅ persists across reloads |
| O.3 | Disable a relay's **write** flag → publish from a captured article → that relay's URL is absent from the per-relay rollup toast and from the X-Ray toolbar icon's relay picker | ✅ |
| O.4 | Advanced → set **Article cache budget (MB)** to e.g. 10 → reload the extension → DevTools → Application → IndexedDB → archive store stays under 10 MB after captures | ✅ override applied at content-script init via `applyConfigOverrides()` |
| O.5 | Header quick-action **Capture Page** with a normal page in the background | ✅ that tab is captured and a reader tab opens |
| O.6 | Header quick-action **Entity Browser** | ✅ side panel opens (or new tab on Firefox) |

### Context menus

| # | Test | Pass criteria |
|---|---|---|
| C.1 | Right-click the toolbar icon | ✅ four X-Ray items: Toggle Capture, Entity Browser, Settings…, Capture tips |
| C.2 | Click each one — they should each dispatch without console error | ✅ |

---

## Firefox-specific

The MAIN-world `nip07-bridge.js` content script and the
`strict_min_version=128` declaration are the highest-risk
Firefox-only points.

| # | Test | Pass criteria |
|---|---|---|
| F.1 | After "Load Temporary Add-on", `about:debugging` shows the extension with no manifest warnings | ✅ |
| F.2 | With Signing method = NIP-07 and a NIP-07 provider installed, the X-Ray toolbar icon header signing badge shows "NIP-07" | ✅ if it fails, the MAIN-world bridge isn't reaching the isolated world — file as a separate bug |
| F.3 | Run the full Phase 2 + Phase 3a (Substack) checklist | ✅ same outcomes as Chrome |

If you have ESR 128 handy, repeat F.1–F.3.

---

## Knowledge sharing (KS.1–KS.4)

KS.1/KS.4 are keyless-runnable (console fixtures, the Phase 15
convention); KS.2/KS.3 want two identity profiles (or two browser
profiles) to simulate two users.

| # | Test | Pass criteria |
|---|---|---|
| KS.1 | From any extension page console: `chrome.runtime.sendMessage({type:'xray:relay:query', relays:['wss://relay.damus.io'], filter:{kinds:[1],limit:5}}, console.log)` | ✅ response carries `events` **and** `invalid`; SW console logs a drop count only when nonzero |
| KS.2 | Options ▸ Advanced ▸ Identity sharing → enable → capture + publish a YouTube video whose channel account is linked to a person entity | ✅ publish toast counts "N platform account(s)"; relay query `{kinds:[32126],"#d":["youtube:<channelId>"]}` returns the record with `p …account` AND `p …linked-entity` tags; portal reconcile classes it `no-ledger` |
| KS.3 | Side panel → entity detail → **Network activity** → Load from relays → "🔑 Unknown entity keys referenced" → **Adopt…** (choose separate) | ✅ new entity appears with the 🔑 foreign badge; keypair block shows npub, no nsec reveal; publish status says its kind-0 is authored by its owner; sync **⬆ Push** counts it skipped |
| KS.3b | Adopt the same key again, choosing alias of the viewed entity | ✅ no duplicate record (same entity id); it becomes an alias; the feed re-runs wider |
| KS.4 | Entity with a linked platform account → **Network activity** → Load from relays | ✅ loading line says "across K keys" (K > 1); claims keep the ⚖ Assess flow; extra kinds render as collapsed groups; loading writes nothing to local models |
| KS.4b | With all flags at defaults, publish any capture | ✅ event count identical to a pre-KS build (no 32126 arm); single-user flows unchanged |

---

## Case dossier (CD.1–CD.3)

Needs a local **case** entity with claims, at least one proposition +
verdict, an audit run, and an archived source or two — then open it in
the portal ("My Archive" → a case row → **☰ Dashboard**). CD.1 is
pure and covered by `tests/case-dossier.test.mjs`; these rows verify
the CD.2/CD.3 render surfaces match the pure numbers. (Full §Case
dossier detail is CD.5's deliverable.)

| # | Test | Pass criteria |
|---|---|---|
| CD.2a | Open a case dashboard with adjudicated propositions | ✅ **Shape of knowledge** block shows a verdict-state *distribution* (one chip per state + "unadjudicated"), a coverage line (claims / with-propositions / propositions as counts), standards-of-proof chips, and an open/resolved prediction tally — **no single fused score anywhere** |
| CD.2b | Same case, **Evidence** block | ✅ one row per source with capture chips (archived / screenshot / relayed), verbatim claim quotes, an origin count, and — where an audit ran — the shared audit band chip (or "audit: review" under 0.6 confidence, never a naked number); a convergence line; an "Unprocessed sources" list for tagged-but-unprocessed sources |
| CD.3a | Same case, **Four-axis timeline** | ✅ an SVG with world / published / captured / judged lanes on one shared time scale; a year-precision world event renders as a *wide band*, an exact event as a thin mark; hovering shows date+precision+kind; an "N undated" note appears when some events lack a date (never placed on a fake date) |
| CD.3b | A case with a source published before its event, a late capture, or a superseded ruling | ✅ **Gap callouts** list the anomaly with a danger (published-before-occurred) or warning (late-capture / story-changed) dot and a human-readable lag |
| CD.3c | A bare case (no propositions/sources) | ✅ the shape, evidence, and timeline blocks each render nothing (self-remove) — the existing case view is unchanged |

---

## Phase 19 — Entity dossiers (17A + 19.1–19.8)

**2026-07-20: the fact layer (typed fields, Add-fact, fact conflicts,
the kind-30067 fact sheet) is RETIRED — the old fact walks are gone.**
What remains testable: the dossier (claims/identity/judgments), entity
health, case scope, subject records and the optional feed note.

| # | Test | Pass criteria |
|---|---|---|
| 19.c | Side panel → a person entity → **Dossier** block | ✅ the block shows coverage ("N claims · M articles captured"); **Open full dossier** opens the portal dossier view via `#dossier=` deep-link |
| 19.d | Portal dossier | ✅ identity (family/aliases/accounts), captured content rows, judgment distributions (never a score), and co-tagged relationships render; every judgment count routes to its own surface |
| 19.f | Side panel footer → **Health** | ✅ the duplicate report lists suspect pairs with evidence; **Merge…** offers a keep-which choice and links the alias (dossiers re-unify — re-open the dossier and both families' claims aggregate); **Not duplicates** persists across rescans; **Unlink** undoes a merge |
| 19.g | Case entity detail → **Case scope** | ✅ scope question / status / opened / closed save and re-render; the case export (JSON + Markdown) carries a "Case scope (author's framing)" block; the portal case view header shows the framing; each member chip has a **dossier →** link |
| 19.i | Publish a tagged source with Entity corpus off | ✅ subject descriptions use kind 30071 and the selected signer |
| 19.j | Enable Entity corpus. Inspect the release sheet | ✅ check the enhanced subject descriptions and the unchecked feed-note option |
| 19.k | Opt into the article note and confirm the article | ✅ check the author, source and subject reference. No legacy profile is written. |

---

## Phase 20 — Case-first (20.1–20.4)

Needs a **case** entity tagged on several captured articles (a couple
disagreeing on the case question is ideal — the Rootclaim corpus). Open
the case in the portal ("My Archive" → the case row).

| # | Test | Pass criteria |
|---|---|---|
| 20.a | Tag a case on ~3 captured articles (no claims yet) → open it in the portal | ✅ the header shows **"Local corpus: N sources · 0 with claims · …"** (not "0 sources"); the Evidence block lists all N as rows, each with a **"no claims yet"** chip + an **Extract claims →** button |
| 20.b | Click **Extract claims →** on a claimless row | ✅ the archived article opens in the reader (writable); marking a claim about the case and returning → the row flips to *processed* (no "no claims yet" chip) on the next case open |
| 20.c | Case view → **Sources ▾ → Manage sources…** | ✅ an inline picker lists archived articles NOT in the case; filter + check a few + **Add** tags them (canonical case id); an already-published one shows the **"won't carry the case until re-published"** hint; the case re-renders with the new rows |
| 20.d | A tag-member row → **✕ remove**; a row that is also claim-referenced | ✅ remove detaches the tag and the row drops; a claim-referenced row shows **"tagged + claimed"** (no remove — its claims keep it a member) |
| 20.e | Side panel → the case entity → **Add archived articles** | ✅ the same picker in the side panel adds sources; the count updates |
| 20.f | Case view **Case graph** block | ✅ an SVG with the case at center, member-article nodes, tagged/claimed entity nodes, dashed co-tag links between entities, and ⚠ contradiction edges where claims contradict; clicking an entity opens its dossier, an article opens the reader |
| 20.g | Entity spokes graph on a tag-only case (nothing published) | ✅ instead of a dead-end, an **"Open case dashboard"** button (the local graph lives there) |
| 20.h | Options → Advanced → **Case synthesis** OFF (default): open a case | ✅ **no "Analyze corpus" surface** appears |
| 20.i | Case synthesis ON + API key → **Analyze corpus…** | ✅ a confirm states "sends N articles to Anthropic"; on run, a grounded **brief** renders — summary, positions, **cruxes of disagreement side by side**, claims the brief turns on, coverage gaps — with a provenance line (model · prompt version · quotes checked/dropped · members). **No score or verdict anywhere.** |
| 20.j | The brief's **Proposals** → **Accept** one | ✅ a relationship proposal creates a local 30055 link (stamped `llm:<model>`); an is_key flags the claim; a new-claim proposal creates a local claim about the case; rejected proposals show a reason and no Accept |
| 20.k | Add another source, re-open the case | ✅ a **"stale — corpus changed"** chip on the stored brief; **Analyze corpus** regenerates it |
| 20.l | Side panel → case → **Export Markdown** after a brief exists | ✅ the export carries a **"## Case brief (LLM-drafted)"** section clearly flagged as an assist, with the cruxes; JSON export carries a `brief` object |
| 20.m | **Interrupted synthesis (jobs, 2026-09-05)** — Analyze corpus… on a case whose extracts are all cached; while the status reads "Synthesizing N extracts… Ns — running in the background", **reload the portal tab** and reopen the case | ✅ the block's status says **"A synthesis for this corpus is still running in the background — Analyze corpus… attaches to it"** (or, if it finished during the reload, **"A finished synthesis from an interrupted run is waiting"**); clicking Analyze corpus… shows a confirm ending **"(no new synthesis call)"**, and the brief renders without a second reduce request in the Anthropic console. `chrome.storage.local` shows an `xray:llm-job:default:corpus-reduce:…` key (the segment after the prefix is the workspace — `default` for the default workspace) while the brief is pending and none after the brief renders (the ack) |
| 20.n | The same, but kill the worker mid-call: while "Synthesizing…" shows, `chrome://serviceworker-internals` → Stop the X-Ray worker | ✅ the status reads **"Synthesis failed: the service worker restarted during the call… Retry re-runs only the synthesis stage — the per-article extracts are cached and free — but that synthesis call is billed again."** — never the old "the cached extracts make the retry cheap"; a second Analyze corpus… re-runs ONLY the reduce (the map plan reports every member cached) |

---

## Phase 21 — Podcast transcript import (21.1–21.3)

Choose **Import transcript…** under **My Archive → Add ▾** or a case's
**Sources ▾** menu. Use a short transcript with `Speaker:` lines.

| # | Test | Pass criteria |
|---|---|---|
| 21.a | Paste a WebVTT transcript with `<v Name>` voices | ✅ the live preview reads **"Detected: WebVTT · N turns · M speakers — …"**; parser warnings (if any) show below |
| 21.b | My Archive → Add ▾ → Import transcript…, Title only (no Episode URL) → **Import** | ✅ the reader opens with a speaker-labeled body (**bold Speaker:** paragraphs); the URL field shows a `file:///imported/…` id and is editable; a hash line is present |
| 21.c | Case-view import (paste `Speaker:` lines, Title, Import) | ✅ the case **re-renders with the new source immediately** (before you touch the reader tab) — it counts in the local corpus and appears in the graph |
| 21.d | In the opened transcript, select a sentence inside a turn → **Add as claim** | ✅ "Who said it" is prefilled with **that turn's speaker** (resolve-or-create the person entity), not the host/byline |
| 21.e | Fill the **Podcast IDs** (feed GUID, iTunes id) + Episode URL → **Publish** | ✅ the raw kind-30023 event carries `podcast_guid` + `i` `podcast:guid:…` (lowercased), `podcast_episode_guid` + `i` `podcast:item:guid:…` (case-preserved), `itunes_id` (string), `feed_url` as a second `r`, and `transcript_meta` `srt:N:M` |
| 21.f | Portal inspector on the published event → **Open in reader** | ✅ the transcript body renders; `article.podcast` + `transcript_meta` round-trip; speaker prefill still works (regex path, no local speaker list) |

---

## Companion status panel (Options → Advanced → Transcription)

Needs the companion service (`companion/transcriber/`). Walked
2026-08-08 — all rows passed. Rows C.1–C.4 are the live-transition
check the panel exists for; C.5 is the misconfiguration that a
`/health`-only check would report as healthy.

| # | Test | Pass criteria |
|---|---|---|
| C.1 | Service running → open Options → Advanced → Transcription | ✅ green dot, **Running**, and a detail line naming version, device, and the engine that will actually run (matching the picker below) |
| C.2 | Stop the service (`Ctrl+C`, or kill the process on 8756) and **watch the panel without touching the page** | ✅ within ~5s it turns red, **Not running**, with numbered steps and a copyable start command — **no page reload, no button click**. This is the regression the old one-shot check shipped |
| C.3 | Start the service again, still without reloading | ✅ returns to green on its own |
| C.4 | Switch to another Options tab while the service is down, then back | ✅ no stacked pollers — the panel repaints once and stays correct (poll stops on tab/visibility change) |
| C.5 | Set `TRANSCRIBER_TOKEN=whatever` on the service, leave the extension's auth-token field blank, restart the service | ✅ **Running, but rejecting this extension** — *not* a green "Running". `/health` is exempt from the token middleware, so a naive probe would report healthy while every transcribe call 401s |
| C.6 | Paste the matching token into **Companion auth token** → **Recheck now** | ✅ returns to green |
| C.7 | With the local engine selected and `HF_TOKEN` unset, restart the service | ✅ amber, **Running, but local jobs will fail**, stating no transcript is produced at all (not "no speaker labels"), and offering the cloud engines as the way out |

---

## Local transcription — Transcribe Anywhere (flag `localTranscription`)

Needs the companion running: from `companion/transcriber/`,
`uv run xray-transcriber`. **Not yet walked** — every row below is
unobserved (see the "Not yet walked" note near the top of this
file). Rows LT.7–LT.10 (`src/reader/media-modal.js`) and LT.11–LT.13
(`src/portal/import-media.js`) cover surfaces with **zero automated
test coverage** — this repo has no jsdom/DOM-stub harness, so these
were reviewed by hand-trace during implementation, not by a test
run; a human (or a Chrome-driven agent) must click through them.

| # | Test | Pass criteria |
|---|---|---|
| LT.1 | Flag off ⇒ no surface | With `localTranscription` off: no "Capture & transcribe" right-click item on any https page, no 🎙 Transcribe button in the reader on a YouTube capture, no "Transcribe a URL" button in the portal, **and** — open 🎙 Media & source on any capture — no "🎙 Transcribe from source" footer button either (only Cancel and Save) — **hidden**, not merely disabled |
| LT.2 | Companion absent ⇒ named fix | Flag on, service stopped. Click Transcribe: the banner says the service is not reachable and **names `uv run xray-transcriber`**. Nothing hangs |
| LT.3 | YouTube — the unchanged path | Capture a short YouTube video, press 🎙 Transcribe. Result: diarized body with `**Speaker 1:**` labels, `&t=Ns` links, a `## Description — YouTube` heading, and a transcript chip in the header |
| LT.4 | Engine picker | The ▾ shows three engines with time/cost estimates; a cloud engine with no saved key routes to Settings |
| LT.5 | Speakers modal | On a diarized capture, 🎙 Speakers binds a voice to a person entity and the label decorates in the body |
| LT.6 | Transcribe Anywhere — the wave's acceptance walk | Capture a **Mormon Stories episode page**, confirm the 🎙 Transcribe button appears (media hints found the embedded player), run it, and confirm: a diarized transcript adopts as the body, timestamps deep-link as `<url>#t=<s>`, **no** `## Description — YouTube` heading was invented, and the capture publishes without a `transcript_lang` tag |
| LT.7 | Media modal escape hatch — happy path | On a capture with no media hints, open 🎙 Media & source: the footer's "🎙 Transcribe from source" button appears between Cancel and Save, styled like the plain secondary buttons (not the blue primary Save). Leave the transcript textarea empty on a capture whose `article.url` is `https://…`, click it: the modal closes, a save toast fires, and immediately after the Transcribe banner appears and a job starts — same as the main 🎙 Transcribe button |
| LT.8 | Media modal escape hatch — exclusivity guard | Paste any text into the transcript textarea, then click "Transcribe from source": the error "Attach a pasted transcript OR transcribe from source — not both in one save." appears and the modal stays open (no save, no job) |
| LT.9 | Media modal escape hatch — non-https capture | On a capture whose `article.url` is not `https://` (an `http://` page, or a synthetic `file:///imported/...` transcript-import URL), click "Transcribe from source": the error "This capture has no https:// URL to fetch media from…" appears and no job starts |
| LT.10 | Media modal — stale-intent regressions | Open the modal, leave the transcript empty, type an **invalid** Feed URL, click "Transcribe from source" (delegates to Save's own validation: the Feed-URL error appears, modal stays open). Fix the Feed URL and click the **plain Save** button (not Transcribe from source again): metadata saves and **no companion job starts**. Repeat, but instead of fixing the Feed URL alone, also paste a transcript before the plain Save: **no job starts**, and the pasted transcript **is** attached (not later overwritten by an unrequested job) — the intent flag is single-use, consumed at Save entry, so a validation bail can't leave it armed for an unrelated later Save |
| LT.11 | Portal panel — flag gating | With `localTranscription` off, **Transcribe a URL…** is absent under **My Archive → Add ▾**. Enable the flag and reload to see it. |
| LT.12 | Portal panel — run | Choose **Transcribe a URL…**. The panel opens below the header. A non-https or malformed URL keeps Transcribe disabled; a well-formed `https://` URL enables it. With the companion **not** running, click Transcribe: a clear failure message appears in the status line — no silent hang, no uncaught console exception. With the companion running against a real podcast-episode (or off-platform video) URL: the status line updates through the companion's progress stages, then reads "Transcribed via <provider>/locally · N turns · M speaker(s) · opened in the reader.", and a new reader tab opens with the diarized transcript. In a case context, the record is added to the case. Inspect the result: `article.platform === 'media'` and the header reads `**Media**: [<title>](<url>)`, not `**Podcast**:` |
| LT.13 | Portal panel — close mid-job | Start a job, then click **Close** before it finishes. The panel unmounts immediately. When the job later completes: the transcript is still **saved** (and added to the case, if one was active) — but **no surprise reader tab opens** and the closed panel shows no further status updates. Re-open the panel (or switch to a sibling importer) afterward: no orphaned second instance, no duplicate job |
| LT.14 | Old-companion refusal | With a pre-wave companion running (its `/health` carries no `generic_urls`), attempt a non-YouTube URL: refused **client-side**, naming `git pull` + `uv sync`, and **no POST** is made to the companion |

---

## Book import (EPUB — Model B)

Import an `.epub` via **My Archive → Add ▾ → Import book…**. Any
small EPUB with a handful of chapters works.

| # | Test | Pass criteria |
|---|---|---|
| EP.a | My Archive → Add ▾ → **Import book…** → pick a small `.epub` | ✅ progress shows; on completion the portal gains **one record per chapter**, all tagged with a single **book entity** (a `thing`); each chapter has a synthetic `file:///imported/epub/…` URL |
| EP.b | Open a chapter in the reader | ✅ markdown body renders; **byline = author**, **publisher = book title**, **published_at = release date**; a hash line is present; inline images resolve from the archived figures |
| EP.c | Open the book entity in the side panel | ✅ its description carries author · date · `ISBN …` (whichever the EPUB provided); the chapters group under it |
| EP.d | Open a case's **Sources ▾ → Manage sources…** picker (or side-panel **Add to case**) and select some book chapters | ✅ chapters appear as **individual article rows** (there is no book-level "add all"); selecting them tags each with the case (per-article membership) and the case re-renders. The picker caps display at 200 rows |
| EP.e | (If available) import an EPUB with a very large spine | ✅ the import is capped at **500 chapters** and the importer **discloses the truncation** rather than write-storming |

---

## Phase 22 — URL-first media metadata + reader transcript attach (22.1–22.2)

Capture a podcast episode's PAGE first (a Substack podcast post or any
episode page works), then use the reader's **🎙 Media…** toolbar button.

| # | Test | Pass criteria |
|---|---|---|
| 22.a | Capture an episode page → **🎙 Media…** → "a podcast episode" + Show + Episode GUID → **Save** (no transcript) | ✅ toast "Media metadata saved"; the **hash line is unchanged** (metadata is tag-side); reload the reader from the archive — the fields are still set in the modal |
| 22.b | **🎙 Media…** again → paste a `Speaker:` transcript → preview reads "Detected: speaker-labeled · …" → **Save** | ✅ the body gains a `## Transcript` section with **bold Speaker:** paragraphs and clickable stamps linking into the episode URL (`#t=…`); the **hash line changes**; a toast reports turns + speakers |
| 22.c | Select a sentence inside an attached turn → **Add as claim** | ✅ "Who said it" prefilled with that turn's speaker — on an ORDINARY article capture (contentType stays `article`), not just an imported transcript |
| 22.d | **🎙 Media…** a third time → paste a corrected transcript → Save | ✅ the modal warned it will REPLACE; the body has **one** `## Transcript` section (the new one); any YouTube `## Transcript — <lang>` section on a YouTube capture is untouched |
| 22.e | **Publish** → inspect the raw event | ✅ carries `media` `podcast`, `content_format` `article` (provenance unchanged), the podcast GUID tags + `i` forms, and `transcript_meta`; the `x` tag matches the post-attach hash line |
| 22.f | Read-only open (portal inspector → Open in reader) | ✅ the **🎙 Media…** button is absent |
| 22.g | On a transcript (imported or attached), run **✨ Suggest…** → accept a claim whose quote sits inside a turn (single accept AND Accept all) | ✅ the claim's source is **that turn's speaker** — the person entity if one exists, else the name as free text — NOT the host/byline; on a non-transcript article, accepted claims still default to the byline entity. Audit panel → **Atomize as claim…** on a predicate quoted from a turn → "Who said it" prefilled with that speaker |

---

## Phase 23 — Publish the corpus + evidence provenance (23.1+)

| # | Test | Pass criteria |
|---|---|---|
| 23.a | Capture a scientific paper (with a DOI) → reader **🎙 Media & source** | ✅ the Source-type dropdown **suggests "Primary research"**; the hint names it |
| 23.b | Set source type → Save → **Publish** → portal inspect the raw event | ✅ the kind-30023 event carries `['source-type','primary-research']`; the **hash line is unchanged** (tag-side) |
| 23.c | Portal library row for a primary-source capture | ✅ a **★ Primary research** badge shows on the row; the inspector drawer names the source type |
| 23.d | Capture a news write-up / op-ed | ✅ the suggestion is **Reporting / Analysis** respectively (from schema.org type) — confirm or change; a `reference`/undeclared capture shows no primary badge |
| 23.e | Capture an article that links to a paper → **🎙 Media & source** → **Outbound links** → set the paper's role to **Disputes** (and another to **Cited as evidence**) → Save → Publish | ✅ the raw kind-30023 event's `link` tag for that URL carries the 4th positional `disputes` (and `evidence`); the **hash line is unchanged** (tag-side) |
| 23.f | Portal inspect that event | ✅ a **Cited sources** list shows each roled link with its role badge; an undeclared-role link is not listed |
| 23.g | Open a case dashboard with a stored corpus brief → **Publish brief…** (Local signing) | ✅ status reads "Published — the article is readable in any NOSTR client"; no errors in console |
| 23.h | Portal library → **Briefs** tab | ✅ two new rows for the case: a **Case brief** (kind 30068, "N positions · M cruxes · K sources") and the readable article (kind 30023, routed here by the `xray-case-brief` marker, not to Articles) |
| 23.i | Inspect the 30068 brief | ✅ the drawer shows the summary + counts + a "grounded: N verified, M pruned … a map, not a ruling" note; the raw event's content has NO score/verdict field and NO `proposals` |
| 23.j | Open the published 30023 article URL in a **non-X-Ray** NOSTR long-form client (e.g. Habla) | ✅ it reads as a coherent brief — summary, positions, cruxes, load-bearing claims, gaps — with every quote linked to its source |

---

## Phase 24 — Subject references and signing in 0.9.0

Use synthetic records and a disposable test relay. Review [signing and
archive recovery](USER_GUIDE.md#22-signing-identity) first.

| # | Test | Pass criteria |
|---|---|---|
| 24.a | Create a subject before selecting a signer | ✅ tagging and drafting work |
| 24.b | Open **Review public references** under Local signing | ✅ preview counts before applying any changes |
| 24.c | Publish a newly tagged article | ✅ the selected identity signs the subject record and article |
| 24.d | Inspect the relay log | ✅ no new entity-signed kind 0 or OwnedKeys manifest |
| 24.e | Switch identities and review public references | ✅ earlier signed history and aliases remain intact |
| 24.f | Repeat a completed reference repair | ✅ no additional change to already repaired records |

---

## Phase 25 — Network client (25.1+)

Best walked with **two identity profiles** (or two browser profiles):
publisher P and follower F, sharing at least one relay. Sections grow
as slices land.

| # | Test | Pass criteria |
|---|---|---|
| 25.a | Flag gate: F with `networkPage` OFF — right-click toolbar icon; open `src/network/index.html` directly | ✅ no "Open Network" menu item; the page shows the enable hint and no controls |
| 25.b | Options → Advanced → "Enable the Network page" → check the toolbar right-click menu (no extension reload) | ✅ "Open Network" appears; the Network quick-access button appears in Options; sidepanel shows a Network button |
| 25.c | Network → Follows → paste P's **npub** (+ a label) | ✅ entry renders with label + npub side by side; garbage input errors without adding |
| 25.d | As P: publish an article + a claim + a verdict. As F: Feed → ↻ Refresh | ✅ P's group shows the article/claim/verdict rows newest-first, npub beside the label; the verdict arrives WITHOUT any second query (authors axis) |
| 25.e | F: Unfollow P → Refresh | ✅ feed empties (or P's group gone); nothing else about the workspace changed |
| 25.f | Settings ▸ Advanced ▸ Reset archive data… (after full backup) | ✅ the follow list is cleared with the workspace (`follow_sets` is workspace content) |
| 25.g | F: Refresh → close the tab → reopen the Network page | ✅ the feed renders from cache immediately (no query); Refresh still pulls fresh |
| 25.h | As P: publish something new. As F: Refresh | ✅ an "✨ N new since…" strip appears above the feed; a second Refresh with nothing new shows no strip |
| 25.i | F: follow P WITHOUT a label → Refresh; then feed group header + Follows tab | ✅ P's kind-0 profile name shows with a "profile name"/"profile:" badge (their claim, not verified); npub still beside it |
| 25.j | As P: publish a claim tagging an entity F doesn't know. As F: Refresh → "Entities referenced" → Adopt… | ✅ the adopt prompt proposes the kind-0 name/type; adopting creates a read-only foreign entity (sidepanel shows it badged) |
| 25.k | F: "Clear cache" → confirm | ✅ feed empties; follows intact; next Refresh rebuilds |
| 25.l | F: Refresh → **Queue** tab | ✅ P's claims/links/assessments/verdicts appear as proposals grouped under P; articles do NOT |
| 25.m | Accept a claim proposal → sidepanel/reader claim views | ✅ the claim exists locally with a `nostr:…` provenance badge; capture P's source URL and publish — the incorporated claim is NOT in the publish batch |
| 25.n | Decline a proposal → Refresh → Queue | ✅ it does not re-surface (dismissals persist) |
| 25.o | Accept an assessment proposal | ✅ it is NOT in your assessments (no judgment-model entry); it lives in the read-only incorporated store |
| 25.p | Flip `reviewCoordination` ON as P → portal → inspect an own published artifact → **Request review** | ✅ a 1985 lands on relays with `L xray/review`, `l review-requested`, an `a` coordinate, and **no `p` tag** |
| 25.q | As F (follows P): Refresh → Queue | ✅ "Open review requests" lists P's coordinate; the awareness strip counts it |
| 25.r | As F: assess one of P's published claims. As P: Refresh → Queue | ✅ "Inbound review" lists F's assessment against P's coordinate |
| 25.s | As F with `reviewCoordination` ON: **Re-broadcast follows** | ✅ confirm dialog shows the count; events re-publish verbatim (authors' signatures, no re-signing); flag OFF hides the button |
| 25.t | Options ▸ Advanced ▸ "Allow publishing your follow list" | ✅ a consent dialog enumerates the disclosure (public, irrevocable-in-practice, global-only, merge-not-clobber) BEFORE the flag flips; Cancel leaves it off |
| 25.u | Network ▸ Follows ▸ **Mirror follow list…** (petnames unticked) | ✅ the confirm shows local count + preserved-remote count; the published kind 3 has `['p', pk, hint]` tags, empty content, NO petnames for local labels; portal Refresh shows a "Follows — N keys" row |
| 25.v | Publish a kind 3 from ANOTHER client (different follows) → Mirror again from X-Ray | ✅ the other client's entries survive (union), their petnames intact in the re-published event |
| 25.w | F follows P; P's kind 3 follows Q; F's feed references Q (collapsed or candidate) → Refresh | ✅ Q's row shows "followed by 1 of your follows"; the chip is a count, nothing reorders |
| 25.x | Tick "trusted provenance only" | ✅ builds-on-unfollowed items and the unsolicited strip disappear with an honest hidden-count note; unticking restores; order never changes; the toggle resets OFF on reload |

---

## Corpus brief — download + provenance (Phase 26 prep)

Requires `caseSynthesis` + `llmAssist` + an API key, and a case with a
stored brief (run "Analyze corpus…" once).

| # | Test | Pass criteria |
|---|---|---|
| P26.a | Case dashboard ▸ Corpus synthesis ▸ **Download .md** | ✅ a `case-brief-<slug>.md` downloads; opens as the readable brief with each quote linked to its source URL |
| P26.b | **Download .json** | ✅ a `case-brief-<slug>.json` downloads; contains `brief`, `grounding`, `model`, `members`, `inputHash` |
| P26.c | Inspect the rendered brief on the dashboard | ✅ each **crux** shows its grounded evidence quotes with a source link; each **load-bearing** claim shows a "Source:" link (and a "Claim:" text when `claim_ref` resolves); each **position** shows "Held by:" source links |
| P26.d | Click a source link | ✅ opens the captured source's original URL in a new tab; nothing publishes |
| P26.e | A case with a `supports`/`updates`/`duplicates` link between two claims → case dashboard ▸ Claims | ✅ the claim rows show a "→ supports: <other claim>" / "← updated by: <other>" badge naming the linked claim; contradiction still shows its ⚠ badge separately |
| P26.f | Read the Evidence and Case-graph section headers | ✅ each has a one-line explainer; the source's link line reads "cites N outbound URLs (M also in this case) · cited by K case sources" |

---

## Phase 26 — Hypothesis map + structural counterfactual (H.1–H.4, CF.1–CF.2)

Needs a case with claims; the LLM steps (P26.n–q) additionally need
`caseSynthesis` + `llmAssist` flags on and an API key.

| # | Step | Expected |
|---|---|---|
| P26.g | Case dashboard on a case WITH claims but no hypotheses | ✅ a "Hypotheses — competing answers, not a ranking" block renders with the explainer and an **Add hypothesis…** button; a claimless case shows no block at all |
| P26.h | **Add hypothesis…** → label + statement → Add | ✅ the card appears after reload; re-adding the same label (any casing/spacing) lands on the SAME record, never a duplicate |
| P26.i | **Attach claim…** on a card → pick claim + Supports → Attach; repeat with Undermines on another card | ✅ the claim appears under "Supporting evidence (N)" / "Undermining evidence (N)"; the SAME claim under two hypotheses gets a **crux** badge in both places |
| P26.j | Run corpus synthesis first (Phase 20.4), then reopen the case | ✅ the brief's positions appear as seeded cards ("from brief" badge, holders as source links); attaching a claim to a seed PROMOTES it (survives brief regeneration) |
| P26.k | A claim with a truth verdict (Phase 15) attached as an edge | ✅ a verdict chip ("Event fact: Contested" etc.) renders beside the claim with the tooltip "…does not weight the edge"; no chip for unruled propositions |
| P26.l | Read the whole block with 2+ hypotheses of very different edge counts | ✅ NO cross-hypothesis comparison anywhere — no "leading", no totals compared, no bars/meters; section counts appear only inside each hypothesis's own sections |
| P26.m | **✕ detach** an edge; **✕ delete hypothesis** on a persisted card | ✅ detach removes just the edge; delete confirms with the attachment count and removes the card + its edges |
| P26.n | **Suggest edges (LLM)…** (flags + key on) | ✅ spend-confirm names the claim + hypothesis counts and "one call"; without the key the button is disabled with an Options hint; with `caseSynthesis` off the button is absent |
| P26.o | Run the suggestion | ✅ a disclosure line reports "N quotes checked · M ungrounded (dropped) · K rejected · J proposals"; each proposal shows role, hypothesis ← claim, quote, rationale, **Accept** / **Dismiss** |
| P26.p | Accept one proposal, then **Refresh map** | ✅ the edge lands with an `llm:<model>` badge; nothing applied without the click |
| P26.q | Read the unopposed disclosure (when present) | ✅ hypotheses with zero undermining scrutiny are named: "…treat their support as unexamined, not established" |
| P26.r | Evidence block ▸ any claim row ▸ **Trace dependencies** | ✅ expands to "If removed / If negated" with plain count lines, each carrying its derivation (link/edge/proposition ids); the explainer ends "Not a probability of anything." |
| P26.s | Trace a claim inside a contradiction knot | ✅ remove mode reports the knot dissolving/splitting/shrinking with the removed edge ids; negate mode says the edges "flip to concordance" and reports zero entity/timeline change |
| P26.t | Trace a claim nothing depends on | ✅ "No structural dependencies found — nothing else in the case graph rests on this claim." |

---

## Claim dependencies (D.1–D.3)

The `depends-on` edge (`docs/CLAIM_DEPENDENCY_DESIGN.md`): source
depends on target — the source claim cannot be true unless the target
claim is true. Needs a case with three or more claims across two
articles. No LLM, no relay. JOURNAL 2026-11-06.

| # | Step | Expected |
|---|---|---|
| P-D.a | Reader ▸ 🔗 on a claim ▸ pick a target ▸ click **Depends on** | ✅ an italic line appears under the picker: "Could the source still be true if the target turned out to be false? If yes, the link is `supports`, not `depends-on`."; picking **Supports** hides it; **Save link** stores the link and the claim card shows "⤵ Depends on →" |
| P-D.b | Case dashboard ▸ Evidence ▸ the row of the claim that was DEPENDED ON | ✅ a muted chip reads "Load-bearing (1 dependent)"; its tooltip starts "Claims that cannot be true unless this one is:" and names the dependent by text with its chain |
| P-D.c | That row ▸ **Trace dependencies** ▸ If negated | ✅ a line "If this claim were false, 1 claim would lose a necessary premise" with the chain in its derivation, then the fixed line "The truth of a premise establishes nothing about its dependents; only falsity propagates."; If removed reads "Removing this claim leaves 1 claim without a necessary premise" |
| P-D.d | Attach two claims that both depend on a third as **Supports** on one hypothesis card | ✅ under the card's sections: "Two arguments that rest on one premise are not independent. Named, never weighed." and "Shared premise (2 supporting attachments rest on it): “<premise text>”"; no count is compared across cards |
| P-D.e | Case graph section | ✅ an arrow runs from the dependent claim's article to the premise's article (arrowhead on the premise), in the accent color, distinct from the dashed red contradiction edge; the counts line ends "· 1 dependency arrow"; hovering reads "depends on … (the arrow points at the premise)" |
| P-D.f | Case dashboard ▸ Published claims list (after the links publish) | ✅ the dependent's row shows "→ depends on: <premise>", the premise's row "← depended on by: <dependent>" |
| P-D.g | Draw A depends on B and B depends on A (two links) | ✅ both rows show a "circular premise" warn chip naming both claims; Trace dependencies on either reads "Circular premise: 2 claims depend on each other"; nothing refuses the link |
| P-D.h | Reader ▸ ✨ Suggest… ▸ hover a ⭐; then Case dashboard ▸ Corpus synthesis | ✅ the tooltip begins "Argument-critical (the model's reading of this article):"; the brief's list heading reads "Claims the brief turns on (N)". In the reader and on the case dashboard the words "load-bearing" appear only on the measured chip of P-D.b. (Two other vocabularies keep the word on purpose: the PUBLISHED brief's `## Load-bearing claims` heading, which is wire content, and the epistemic audit's `load-bearing ×N` term flag on the cross-coverage block.) |
| P-D.i | Adjudicate the PREMISE claim's proposition **established-false** (standard Beyond reasonable doubt; the adjudicate modal has no adjudicator field, so the record carries none) → Case dashboard ▸ Evidence ▸ the DEPENDENT's row | ✅ a warn chip reads "premise adjudicated false by this X-Ray's record (no adjudicator named) under Beyond reasonable doubt"; its tooltip starts "Premise: “<text>” (via …)", lists every state in view with its authors and standards ("Established false ×1 — this X-Ray's record (no adjudicator named) (Beyond reasonable doubt)"), and ends "One adjudicator's verdict, shown beside the others. No verdict on this claim is recomputed."; the same chip sits on the dependent's edge row of any hypothesis card it is attached to |
| P-D.j | Adjudicate the DEPENDENT's own proposition **established-true** | ✅ the row gains a muted chip "verdict: Established true — by this X-Ray's record (no adjudicator named) under <standard>" beside the premise chip, and a warn chip "claim adjudicated true by … ; premise adjudicated false by … — an inconsistency, not a correction" (the same record on both sides). Nothing about the dependent's own verdict changes |
| P-D.k | Supersede the premise's verdict with **established-true** | ✅ every D.4 chip disappears (the dependent's own-verdict chip included — it shows only beside a premise marker); the Load-bearing chip, the trace expander and everything else on the row are unchanged. (A relay-fetched verdict on the premise would list beside yours by its author's pubkey prefix and standard, and a false one from another author would read "two adjudicators disagree; neither corrects the other" — the case dashboard does not pull relay verdicts yet, so this row has no relay half.) |
| P-D.l | Case dashboard ▸ Corpus synthesis ▸ **Analyze corpus…** on a case with ≥ 2 articles whose claims rest on one another | ✅ the Proposals section opens with a line "N dependency proposals to review · M dropped (<reasons>)" when the model proposed any; each `depends-on` row reads "Link: “<source>” depends-on “<target>” — Could the source still be true if the target turned out to be false? If yes, the link is `supports`, not `depends-on`."; `supports` rows carry no such line; nothing is applied until Accept |
| P-D.m | Case dashboard ▸ Cross-article links ▸ **Suggest links…** | ✅ the proposals list opens with the line "N dependency proposals to review · M dropped (…)" when any were proposed (the status line above it reports the plain totals only); each `depends-on` row shows the authoring test; rejected rows list their reasons (an unknown id, a self-link, a same-article dependency, an already-existing pair in the SAME direction) |
| P-D.n | Accept one `depends-on` proposal, then open the source claim's row | ✅ a `depends-on` link stamped `llm:<model>` exists (claim card: "⤵ Depends on →"); the target's row shows "Load-bearing (1 dependent)"; Trace dependencies on the target lists the source under "would lose a necessary premise" |
| P-D.o | Re-run Analyze corpus after dismissing a `supports` proposal, where the new brief proposes the SAME pair REVERSED | ✅ the reversed proposal is OPEN (a different claim about the world); a dismissed `contradicts` proposal re-proposed reversed stays dismissed (JOURNAL 2026-11-06, the key change) |

## Phase 28 — Corpus intake automation (28.1)

Network required (real fetches). Use 2–3 easy-tier URLs from
`docs/EPISTACK_EGGS_CORPUS.md` (PubMed/PMC pages are the happy path).

| # | Step | Expected |
|---|---|---|
| P28.a | Case view ▸ Sources ▾ ▸ **Import URLs…** ▸ paste 2–3 URLs (mix a plain list with a markdown line) | ✅ "N URLs detected" previews the parsed count; markdown link syntax is parsed out |
| P28.b | **Import** | ✅ one row per URL updates live: "✓ imported" with the page title replacing the URL; the summary line reports counts and "added to case"; the case reloads with the new sources as member rows |
| P28.c | Re-run the same list | ✅ every row reads "✓ already archived" (no re-fetch); still tagged into the case (idempotent) |
| P28.d | Include a paywalled journal landing page | ✅ imports with "✓ imported (thin — possible paywall/abstract)" — flagged, never silently dropped |
| P28.e | Include a direct PDF URL | ✅ "↷ PDF — open via the reader" — skipped, not archived, batch continues |
| P28.f | Include a dead URL (404) | ✅ "✗ failed HTTP 404" on that row; every other row imports; the batch never aborts |
| P28.g | Open an imported row in the reader | ✅ renders like a normal capture (title/byline/body); Load archive banner logic behaves; the record publishes with the standard 30023 path |
| P28.h | My Archive ▸ Add ▾ ▸ **Import URLs…** (library mount, no case) | ✅ same flow without the case tagging; summary omits "added to case" |
| P28.i | Import URLs panel with `llmAssist` OFF / on-but-keyless / on+key | ✅ the suggest checkbox is absent / disabled with an Options hint / enabled |
| P28.j | Check the analyze box ▸ Import 2 NEW URLs | ✅ a spend-confirm names the call count and says already-archived rows are skipped; rows gain "✨ analyzed — Suggest in the reader is instant"; the summary reports "N pages analyzed" |
| P28.k | Open an analyzed page in the reader ▸ **✨ Suggest…** | ✅ the modal opens with NO new Anthropic call (DevTools Network quiet — the import's cached extract serves it); Accept routes through the normal model firewalls with `llm:<model>` provenance |
| P28.l | (Legacy only) a profile with a pre-UA.3 PARKED batch still shows "✨ Review N suggestions" beside Suggest; closing the modal clears the parked record. Fresh imports never park — UA.3 replaced parking with the cached extract |
| P28.m | Case dashboard with `caseSynthesis`+`llmAssist`+key on | ✅ a "Cross-article links — suggested relationships, not a ruling" block renders with its explainer ABOVE the corpus-synthesis block; flag off ⇒ absent; keyless ⇒ button disabled with hint |
| P28.n | **Suggest links…** on a case with 2+ claims from different sources | ✅ spend-confirm states the claim count and "text only — no article bodies, one call"; result renders through the standard Proposals UI (Accept / Dismiss) with a provenance line (model · claim-links-v1 · N claims indexed) |
| P28.o | Accept a proposed link, then Refresh | ✅ the relationship lands in the claims list / case graph exactly like a synthesis-accepted link (`llm:<model>` provenance); the next Analyze-corpus digest includes it |
| P28.p | Re-run Suggest links after accepting | ✅ the accepted pair comes back REJECTED with "this relationship already exists" (never silently dropped); prior Accept/Dismiss triage survives the re-run and the page reload |
| P28.q | A case with >150 claims | ✅ the provenance line discloses "(N beyond the cap not sent)" |

---

## Post-28 — Pre-analyze, corpus passes, entity pages (2026-07-20)

Needs a case in the unified archive with a few captured members, `caseSynthesis`
+ `llmAssist` + a key. These walks exercise the workflow wave: the map
cache, the corpus-level analyses, and the entity page.

| # | Test | Pass criteria |
|---|---|---|
| P28.a | Case dashboard → Analysis → **Pre-analyze…** | ✅ the confirm discloses the member count; a re-run immediately after reports everything cached (no second spend) |
| P28.b | Options → Case synthesis → check **Pre-analyze each capture** (read the disclosure) → capture an article into the bound case | ✅ a "Pre-analyzed into '<case>'" toast appears once; the dashboard's Analyze plan then shows that member as cached |
| P28.c | Extract claims on a pre-analyzed member, then **Analyze corpus…** | ✅ the member is STILL cached (corpus-v4: claim extraction never orphans the map cache); the brief's assertions still link to the new claims |
| P28.d | Analysis → the **corpus audit** block → Run all pending | ✅ per-member audits run bounded; the epistemics block shows per-dimension DISTRIBUTIONS and ranges — no fused corpus number anywhere |
| P28.e | Analysis → the **forensic pass** for a subject with multiple members | ✅ findings arrive counter-read-first in review; accepting files ordinary findings; nothing asserts intent |
| P28.f | Case dashboard chrome | ✅ sections are collapsible (Evidence + Analysis open by default; state remembered per case); the head shows **Sources ▾** instead of three separate buttons |
| P28.g | Open a person's full dossier (portal) → **Generate page…** | ✅ the confirm shows the cached/misses split (inside an analyzed case: mostly "already analyzed (free)"); the page renders lead / cited sections / key-facts checkboxes / disputes / gaps; an uncited section is badged |
| P28.h | Edit one section (✎), remove another (✕), uncheck a key fact | ✅ all three persist across reopen; the provenance line gains an **edited** badge |
| P28.i | Capture one more article mentioning the subject → reopen the dossier | ✅ a **stale** chip appears; **Regenerate page…** pays only for the new member |
| P28.j | With `entityCorpusPublishing` on → **Publish page** | ✅ ONE kind-30023 signed by YOUR identity (`t: xray-entity-page`, `p` the subject, `a` refs only for key claims that are themselves published); republish overwrites the same `d` |

---

## LLM jobs — the remaining single-call passes (2026-09-25)

Suggest links, Suggest edges, the forensic Analyze subject, the side
panel's Audit with LLM…, and the reader's Quick audit ride the job
runner since 2026-09-25 (JOURNAL 2026-09-05, its 2026-09-25 addendum),
like the corpus reduce in 20.m/20.n. Needs `llmAssist` + a key (Suggest
links and Suggest edges also `caseSynthesis`); every row costs real API
calls.
Unit tests drive each consumer through the real runner; what they
cannot stage is a REAL browser dropping a real worker.

| # | Test | Pass criteria |
|---|---|---|
| LJ.a | Reader → a long capture → **Quick audit**; while the button reads "⏳ Auditing… Ns", **reload the reader tab**, then click Quick audit again on the same text | ✅ the button's counter resumes near where it was (never back to 0s); the audit imports ("Audit complete…" toast); the Anthropic console shows ONE audit request in total; `chrome.storage.local` holds an `xray:llm-job:default:audit-run:…` key while it is pending and none after the import |
| LJ.b | Any one of the five while it runs (Quick audit is the cheapest): `chrome://serviceworker-internals` → Stop the X-Ray worker | ✅ the failure reads **"…the service worker restarted during the call, so its result was never produced. <control> makes a new call, billed again."**, naming the control you used (Quick audit / Suggest links… / Suggest edges (LLM)… / Analyze subject… / Audit with LLM…), and it stays readable after any toast is gone (the reader keeps it on the audit status line); nothing retries on its own |
| LJ.c | Portal case → **Suggest links…** (or **Suggest edges (LLM)…**, or the forensic **Analyze subject…**) → confirm → **reload the portal tab** while it runs; reopen the case after the call would have finished and click the same control with nothing changed | ✅ the proposals render with **no new call** (one request in total); the `xray:llm-job:default:corpus-links:…` (resp. `hypothesis-edges` / `forensic-corpus`) key is gone once they are on screen. (Suggest edges / Analyze subject behave the same if you navigate to another portal view instead of reloading; Suggest links saves its run as it lands, so after navigating back its proposals are simply there) |
| LJ.d | Side panel → **Health** → **🤖 Audit with LLM…**; while "Auditing the registry… Ns" shows, switch to another side-panel view; come back to Health and run it again | ✅ the review renders with no new call (if the call was still running when you came back, the counter reappears and the review lands without a click); a FAILED run leaves its reason under the button, not a 3-second toast |
| LJ.e | Whenever one of the five runs past ~5 minutes for real (a large case's claims index, a big registry) with **no DevTools attached** | ✅ the result arrives. A "message channel closed" error means Chrome still tore the worker down under a job — the limit the 2026-09-24 walk could not observe |

---

## AI vision — Describe images (2026-07-29)

Gating walk mirrors 14.5.1–14.5.4 but for the **`aiVision`** flag —
which is independent of LLM assist (16.8c's flag-independence rule).
Best exercised on a capture with a photo, a figure with a caption, and
(the headline case) a scanned page image.

| # | Test | Pass criteria |
|---|---|---|
| AV.a | Fresh profile, flag off. Open a captured article | ✅ **no "🖼 Describe images…" button**; with DevTools Network open, no request to `api.anthropic.com` is possible |
| AV.b | Options → Advanced → **AI vision**: check the toggle, leave the key blank | ✅ button present but **disabled**, tooltip points at the key field; still zero network |
| AV.c | Save an API key with **LLM assist still OFF** | ✅ the Describe-images button is **live** — the vision consent is its own flag, not a rider on `llmAssist` |
| AV.d | Open an archived capture read-only from the portal | ✅ the button is **hidden** (the merge mutates the body) |
| AV.e | Click **🖼 Describe images…** | ✅ selection modal lists the body's images with thumbnails (archived figures render from the byte archive even on the Markdown tab); the disclosure names the model AND that the article title/URL + alt/caption go along; the send button carries the count ("Send N images to Anthropic"); Escape declines |
| AV.f | Uncheck all but one image, send | ✅ exactly one API call; the row shows kind + caption (+ transcription with its own checkbox when the image has text); per-part checkboxes decide what merges |
| AV.g | Accept a caption on a photo | ✅ the body gains `*Image description (AI — <model>): …*` directly under that image; the hash line updates (honest versioning); the toast counts the merge |
| AV.h | On a scanned page image, accept the transcription | ✅ a `**Text in image (AI transcription — <model>):**` blockquote reconstructs the page text under the scan; a partial read is labeled "may be incomplete" |
| AV.i | Re-run on the same image and accept a different caption | ✅ the note is **replaced, never stacked** — and an article blockquote right after the note (a pull quote / tweet embed) survives untouched |
| AV.j | Publish, then view the event content | ✅ the notes ride the kind-30023 body as plain markdown with the model named inline — a consumer can tell exactly which text is model-authored |

---

## Phase 29 — Store-first publish (29.1)

The flag-off leg needs no rows of its own — the default is off, so
every other section already exercises it. These rows walk the
flag-ON leg; set `storeFirstPublish` in the `xray:flags` storage key
from the SW console (no Options toggle yet — the flusher and its
surfaces arrive in 29.2).

| # | Test | Pass criteria |
|---|---|---|
| SF.a | Flag on, publish a capture with working relays | ✅ publish succeeds exactly as before; every signed event has a journal row with a per-relay snapshot (confirmed relays listed) |
| SF.b | Flag on, replace the relay list with one dead `wss://` URL, publish | ✅ the publish reports failure BUT the signed events survive as `pending` journal rows — no signature lost, no NIP-07 re-prompt needed to keep them |
| SF.c | Restore real relays, re-publish the same capture | ✅ ledger marks land on CONFIRMED OKs only, same as flag-off (the 2026-07-10 rule is flag-independent) |
| SF.d | Flag off, repeat SF.b | ✅ today's behavior byte-for-byte: the zero-success publish journals nothing (the known pre-29.1 window — proving the flag really gates the change) |

---

## R5 — Opinion module family (docs/OPINION_MODULES_KICKOFF.md)

Needs `llmAssist` + an API key (audit execution's own consent gates).
Use one obvious op-ed (or any capture re-typed as analysis in the
media modal) and one ordinary news article.

| # | Test | Pass criteria |
|---|---|---|
| OP.a | Capture an op-ed; open the media modal | ✅ source type suggests `analysis` (schema.org OpinionPiece) or can be set to it |
| OP.b | Click **Quick audit** on the opinion artifact | ✅ steer confirm ("news-only in v1 — run the Thorough opinion audit instead?"); OK runs Thorough, Cancel runs nothing |
| OP.c | Run **Thorough audit** on it | ✅ progress counts /9; the panel renders the opinion modules (premise accuracy, logical validity, steel-manning, fact/interpretation, disclosure, originality + asymmetric language, definitional precision, prediction extraction); NO source_quality row |
| OP.d | Inspect the aggregate badge | ✅ ceiling context reads from premise-verifiability when it binds; provenance line shows `ceiling source: heuristic:premise-accuracy/1.0`; no standing opinion caveat anywhere in the module caveats |
| OP.e | Re-type the artifact to `reporting` in the media modal; run Thorough | ✅ the OQ.4 confirm appears (opinion signal, news methodology); the run uses the eight news modules and every module carries the standing opinion caveat |
| OP.f | Run Thorough on the ordinary news article | ✅ unchanged from Phase 13/14.5 behavior: eight modules, sourcing-pattern ceiling, no opinion caveat, no steer |
| OP.g | Case dashboard → Audit corpus… over a mixed corpus | ✅ the spend confirm counts calls per family and names how many members run the opinion family; completed opinion members import and appear in the epistemics distributions beside news members (never averaged with them) |
| OP.h | Check a published opinion 30056/30057 raw JSON | ✅ `t` carries the opinion module name; the 30057 carries `ceiling-source: heuristic:premise-accuracy/1.0`; the §3.1 firewall tags rule (no `stance`/`rating-value`/`L`/`l`) holds — red line 2 on the wire |

---

## Reporting

For each defect found:

1. **Open a separate issue** — one defect per issue. Don't let
   smoke-test failures pile up in #1.
2. Title in the form `<area>: <one-sentence symptom>`.
3. Body must include:
   - Browser + version + OS.
   - URL where you reproduced (where applicable).
   - Console output.
   - Expected behaviour.
4. Tag with `bug` + the relevant `area/*` label.
5. If the bug is non-obvious or shapes future design, also add a
   `docs/JOURNAL.md` entry once the fix lands.

When the smoke test passes end-to-end, post a comment on issue #1
with the date + git SHA + browser / OS / version triple. That's
the closest thing X-Ray currently has to a release-blocker
checklist.

## Agent walk — the capture marker (AW)

**Who runs this: the agent**, via the claude-in-chrome connector, per
`.claude/skills/xray-capture/SKILL.md` § Agent smoke walk. These are
the rows a machine can observe without a human, because they satisfy
the only two conditions under which that is true: the **Do** is an
ordinary-page navigation and the **Expect** is readable on that same
ordinary page (`document.documentElement.dataset.xrayCaptured`,
`document.title`, `document.body.innerText.length`, the console). The
reader, Options, the portal and every other extension page are
unreachable to the connector (it cannot navigate `chrome-extension://`
or attach there) — a row that needs one of them is NOT agent-verifiable
no matter how mechanical it looks. Publishing is out of scope for any
agent walk.

Preconditions: the extension card reloaded on the build under test
(state the `dist/` stamp — `version · branch · commit` — in the ledger
row); **Options → Advanced → Capture automation** ON for AW-2 onward
(the human flips it; the agent cannot reach Options), and back OFF
when the walk ends. Every capture opens a reader tab the connector
cannot close — tell the human how many to expect.

| # | Step | Expect | Class |
|---|---|---|---|
| AW-1 | Capture automation **OFF** (the default): navigate a plain article URL with `#xray:capture` appended; after ~3s read the stamp | `xrayCaptured === "flag-off"` — the marker is inert by default and says so; no reader tab opens | agent-verifiable |
| AW-2 | Flag **ON**: navigate a plain Readability-clean article (BBC / Vox / a blog post) with `#xray:capture`; wait ~5s; read `{stamp, title, len}` in ONE probe | `stamp === "ok"`, `title` is the real headline (not a hostname, not "Just a moment…"), `len` > 2000; console filtered `X-Ray` shows no error. A reader tab opened outside the group | agent-verifiable |
| AW-3 | Flag ON: a **Substack** post URL with `#xray:capture` (wait ~5s) | `stamp === "ok"`; title is the post title — the platform handler path fires through the same marker | agent-verifiable |
| AW-4 | Flag ON: a **YouTube** watch URL with `#xray:capture` (wait ~8s — the SPA settles late) | `stamp === "ok"`; title is the video title with the " - YouTube" suffix. (The transcript fetch happens in the reader and is NOT observable here — that is DC-9 / 2.x territory, human.) | agent-verifiable |
| AW-5 | Flag ON: **re-capture** AW-2's URL by a FULL navigation (go to `https://example.com` first, then back to `<url>#xray:capture`) | `stamp === "ok"` a second time — re-capture is safe, the archive keys by URL and keeps the prior version. A same-document `<url>` → `<url>#xray:capture` hop is covered by the `hashchange` listener but the full navigation is the reliable path | agent-verifiable |
| AW-6 | Flag ON: a direct **PDF** link (Chrome's PDF viewer), `#xray:capture` appended | `stamp === "ok"` — the content script DOES run inside Chrome's PDF viewer document and the marker hands off through the Phase 18 PDF route (`ui.js`: "a document served as application/pdf IS the PDF: hand off" → `xray:pdf:open`); a reader tab opens on the `?pdf=` path (the reader half is human — the agent sees only the stamp). **Corrected 2026-08-23 on the first run:** the row had expected `undefined`, copied from a stale line in the skill's failure table. | agent-verifiable |
| AW-7 | Flag ON: a page where Chrome forbids ALL extension content scripts — the **Chrome Web Store** (`chromewebstore.google.com/detail/…#xray:capture`) | The stamp is UNREADABLE (the connector cannot script the gallery either — "The extensions gallery cannot be scripted"), so the observable is the tab URL: after the settle time it STILL carries `#xray:capture` — every capturable page strips the marker on firing. Uncapturable, reported as such, never worked around | agent-verifiable |

Ledger rows for this walk are labelled **(agent)** — never to be
mistaken for human eyes. An agent FAIL stops the walk at that row.

---

## Direct cloud transcription (DC.1)

Transcription with **nothing installed**: the service worker submits the
media URL straight to AssemblyAI, who fetch the audio themselves.
`docs/DIRECT_CLOUD_TRANSCRIBE_KICKOFF.md`.

Everything mechanical — request shape, missing-key refusal, URL
admission, flag gating, normalizer output, error mapping, host pinning —
is covered by `tests/direct-transcribe.test.mjs`,
`tests/provider-host-pin.test.mjs`, `tests/engine-vocabulary.test.mjs`
and `tests/provider-normalize.test.mjs`, and must NOT consume the
human's twenty minutes. These six rows are what no automated layer can
observe.

**Setup:** Options → Advanced → enable **Direct cloud transcription**;
save an AssemblyAI key under Settings → Advanced → Transcription.
**Then STOP the companion service** — that is the whole point of the
walk, and leaving it running invalidates DC-2 silently.

**On §5's "a machine where the companion has never been installed":
do NOT uninstall anything — use a fresh browser profile.** Uninstalling
is neither necessary nor sufficient, and it costs you the A/B that DC-4
wants.

*Not necessary:* the extension cannot tell a stopped service from an
absent one. It probes `127.0.0.1:<port>/health` and gets connection
refused either way — there is no filesystem check anywhere. Stopping
the service is therefore indistinguishable, from the extension's side,
from never having installed it.

*Not sufficient:* the direct path never touches `uv`, Python, the GPU,
or `HF_TOKEN`, so removing them changes nothing it depends on. What
actually differs on a newcomer's machine is the EXTENSION's own
configuration, which no uninstall clears: `xray:flags`
(`localTranscription` still on), `xray:transcriber:engine` (a stored
companion engine), `xray:transcriber:port`, `xray:transcriber:token`.
That distinction is not theoretical — both DC.1 defects found on
2026-08-15 (a leftover engine preference dead-ending the button; the
button gate requiring the companion flag) manifest ONLY in the
direct-only configuration. A box with the companion uninstalled but
`localTranscription` still ticked sails past both and proves nothing.

So: new Chrome profile → `chrome://extensions` → Developer mode → Load
unpacked → the repo root. Storage is per-profile, so everything starts
empty. Leave "Enable Transcribe for media captures" OFF, tick "Enable
AssemblyAI (direct)", paste an AssemblyAI key. That is the newcomer
state for everything this feature touches, on whatever machine you
already have.

| # | Step | Expect | Class |
|---|---|---|---|
| DC-1 | With `directCloudTranscription` OFF (and `localTranscription` ON), open a podcast capture and press ▾ | "AssemblyAI (direct)" is **absent** from the picker — hidden, not greyed. With BOTH flags off the Transcribe button itself is absent. | **unit** — `tests/picker-visibility.test.mjs` (hidden-not-greyed, both-off ⇒ empty, and the render SEAM) + `tests/engine-vocabulary.test.mjs` ("Transcribe button reachable with companion flag OFF"). Retagged 2026-08-23: it had been `agent-verifiable`, but the picker is in the reader — an extension page no connector can attach to — so no agent could ever run it; the rule was lifted out of the render loop and is now machine-run on every `npm test`. Off every human list. |
| DC-2 | **Companion STOPPED.** Capture a PowerPress/Blubrry episode page, press ▾ → AssemblyAI (direct), approve the URL dialog | The job runs and the transcript is adopted into the reader — diarized, speaker-labelled. No error mentions a companion, `uv run`, or "not reachable". | needs-human-eyes |
| DC-3 | During DC-2, leave the reader tab idle past the MV3 idle window (or close and reopen the reader) before the job finishes | Polling RESUMES the same provider job rather than submitting a second one. **No automated layer can observe this** — the whole reason the SW handler returns after one request instead of looping. | needs-human-eyes |
| DC-4 | Point a capture at a hotlink-protected file (a CDN that rejects non-browser agents) and run the direct engine | AssemblyAI's own failure text surfaces **verbatim** ("Download error, the hostname could not be resolved" or similar). Nothing silently falls back to the companion. **This row is the instrument for kill criterion 2** — if providers cannot fetch a majority of real episode URLs, the premise fails on contact. | needs-human-eyes |
| DC-5 | Read the "AssemblyAI (direct)" sub-line in the picker before clicking | It does NOT say "the episode audio leaves this machine" (false here). It says the audio never touches this machine AND that AssemblyAI learns the address. Both halves. | needs-human-eyes |
| DC-6 | Publish the adopted transcript; inspect the event | `extraction-method` is `assemblyai-<model>` — the SAME token a companion-routed AssemblyAI run publishes, with no `direct` in it. The banner and toast say "via AssemblyAI", never "locally". | **unit** for the wire half — `tests/direct-transcribe.test.mjs` ("a direct run publishes the SAME extraction-method … as a companion run", pinned to `assemblyai-assemblyai-stt-3-7`); **needs-human-eyes** for the banner/toast wording. Retagged 2026-08-23: it had been `agent-verifiable`, which was wrong twice over — it requires a PUBLISH, which the agent walk forbids, and the reader is unreachable to the connector anyway. |
| DC-7 | **Direct-only config** (`directCloudTranscription` ON, `localTranscription` OFF): open Options → Advanced → Transcription | The companion panel reads **"Not installed"** in amber, says the direct route works without it, and says what installing it would ADD (local/private; the signed-URL platforms). NOT a red "Not running" opening with terminal commands. | needs-human-eyes |
| DC-8 | In that same config, walk every transcription surface: Options, the reader picker, a failed job | Nothing instructs you to install or start a companion. No `uv run xray-transcriber`, no "once the service is back", no "transcribing stays unavailable". | needs-human-eyes |
| DC-9 | Open a **YouTube** capture and press ▾ | "AssemblyAI (direct)" is present but marked unavailable with its reason ("YouTube media URLs are signed and expire…"), and clicking it explains rather than starting a job — saying the captions are already captured and that transcribing would only add speaker labels. | needs-human-eyes |
| DC-10 | **Deepgram happy path.** Open a podcast capture with a discoverable media file, press ▾ → **Deepgram (direct)**, approve the URL dialog | A transcript arrives in well under a minute (measured 12.9s for a 48-minute episode) and adopts into the reader, diarized. The picker row says the route cannot resume if interrupted. | needs-human-eyes |
| DC-11 | **The inverse of DC-3 — Deepgram cannot resume.** Start a Deepgram (direct) run and tear the service worker down mid-request (close the reader immediately; it is a short window, so this may take a few attempts) | The next Transcribe press says a previous submission may have been charged and could not be retrieved, and does NOT silently re-submit. Contrast with DC-3, where AssemblyAI resumes the same job. **No automated layer can observe this.** | needs-human-eyes |

**If DC-2 fails on the URL rather than the transport** (the provider
cannot fetch it), that is DC-4's finding, not a DC-2 failure — record
which, because they falsify different things: DC-2 tests whether the
companion is really unnecessary, DC-4 whether real episode URLs are
really fetchable by a third party.
