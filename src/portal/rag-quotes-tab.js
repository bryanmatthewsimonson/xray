// Portal "💬 Quotes" sub-tab inside Ask / Retrieve — standalone
// chain-of-custody Attributed Quotes (`kind 30073`).
//
// Features:
//   - Browse, search, and filter captured quotes by attribution chain
//     and rhetorical/evidentiary function.
//   - Two-stage Jev (`xray:rag:detect` mode='quotes') + grounded LLM
//     (`quote-extract` job via `xray:llm:job:*`) extraction on any
//     archived article or transcript, with human-gated review before save.
//   - Manual quick-add quote form preserving speaker vs. cited_by.
//   - One-click promotion of any quote (especially commitments/admissions)
//     to a `kind 30040` Claim ready for Words-vs-Deeds (`30064`).

import { el, clear, isShown } from './dom.js';
import { getArticle } from '../shared/archive-cache.js';
import { Utils } from '../shared/utils.js';
import { createReviewedClaim } from '../reader/claim-lookup.js';
import {
    QuoteModel,
    QUOTE_ATTRIBUTION_CHAINS,
    QUOTE_ATTRIBUTION_LABELS,
    QUOTE_FUNCTIONS,
    QUOTE_FUNCTION_LABELS,
    QUOTE_PRIMARY_STATUS_LABELS
} from '../shared/quote-model.js';
import {
    QUOTE_EXTRACT_PROMPT_VERSION,
    extractQuoteCandidates,
    validateAndGroundExtractedQuotes
} from '../shared/rag/quote-extract.js';
import {
    runLlmJob, ackLlmJob, llmJobScopeKey, llmJobRequestHash,
    jobElapsedSeconds, jobFailureNote
} from '../shared/llm-jobs.js';
import { openArchivedInReader } from './open-archived.js';
import { formatTimestampSec } from '../shared/rag/retrieval.js';

function sendMessage(msg) {
    return new Promise((resolve) => {
        try {
            chrome.runtime.sendMessage(msg, (resp) => {
                const err = chrome.runtime.lastError;
                if (err) { resolve({ ok: false, error: err.message, swLost: true }); return; }
                resolve(resp);
            });
        } catch (err) {
            resolve({ ok: false, error: (err && err.message) || String(err), swLost: true });
        }
    });
}

function startSecOf(anchor) {
    const selectors = (anchor && Array.isArray(anchor.selector))
        ? anchor.selector
        : (anchor && anchor.selector ? [anchor.selector] : []);
    for (const sel of selectors) {
        if (sel && sel.type === 'FragmentSelector' && typeof sel.value === 'string') {
            const m = /^t=(\d+(?:\.\d+)?)/.exec(sel.value.trim());
            if (m) return Number(m[1]);
        }
    }
    return null;
}

/**
 * Mount the Quotes browser + Jev/LLM extractor inside `host`.
 */
export async function renderRagQuotesTab(host, {
    articles = [],
    config = null,
    onQuotesChanged = null,
    onSearchInRag = null
} = {}) {
    clear(host);
    const root = el('div', 'xr-rag-sub');
    host.appendChild(root);

    const state = {
        quotes: [],
        filterText: '',
        filterChain: '',
        filterFn: '',
        proposals: [],
        proposalArticle: null,
        extractInFlight: false
    };

    // ---- Top extraction & manual-capture toolbar ----
    const extractBox = el('section', 'xr-rag__actions');
    const extractHead = el('div', 'xr-rag__sel-row');
    extractHead.appendChild(el('strong', null, 'Extract Attributed Quotes (kind 30073)'));
    const toggleManualBtn = el('button', 'xr-portal__btn xr-portal__btn--ghost', '+ Manual quote');
    toggleManualBtn.type = 'button';
    extractHead.appendChild(toggleManualBtn);
    extractBox.appendChild(extractHead);

    const extractRow = el('div', 'xr-rag__primary-row');
    const sourceSelect = el('select', 'xr-rag__select');
    sourceSelect.style.flex = '1 1 240px';
    sourceSelect.appendChild(new Option(articles.length ? 'Choose archived article or transcript…' : 'No archived sources yet', ''));
    const sortedArts = [...(articles || [])]
        .filter((r) => r && r.article && r.url)
        .sort((a, b) => (b.cachedAt || 0) - (a.cachedAt || 0));
    for (const rec of sortedArts) {
        sourceSelect.appendChild(new Option(rec.article.title || rec.url, rec.url));
    }
    const runExtractBtn = el('button', 'xr-portal__btn', '⚡ Extract with Jev + LLM');
    runExtractBtn.type = 'button';
    const llmReady = !!(config && config.llmReady);
    runExtractBtn.disabled = !llmReady || sortedArts.length === 0;
    if (!llmReady) {
        runExtractBtn.title = 'Enable LLM assist + save an API key in Settings → Advanced to run grounded quote extraction';
    }
    extractRow.appendChild(sourceSelect);
    extractRow.appendChild(runExtractBtn);
    extractBox.appendChild(extractRow);

    const extractStatus = el('div', 'xr-rag__status');
    extractStatus.hidden = true;
    extractBox.appendChild(extractStatus);
    root.appendChild(extractBox);

    // ---- Manual quick-add form (hidden until toggled) ----
    const manualForm = el('form', 'xr-rag__actions xr-rag__manual-form');
    manualForm.hidden = true;
    const mVerb = el('textarea', 'xr-rag__textarea');
    mVerb.rows = 3;
    mVerb.placeholder = 'Exact verbatim quote…';
    mVerb.required = true;
    const mRow1 = el('div', 'xr-rag__controls');
    const mSpeaker = el('input', 'xr-rag__case-input');
    mSpeaker.placeholder = 'Speaker (originator)';
    const mCitedBy = el('input', 'xr-rag__case-input');
    mCitedBy.placeholder = 'Cited by (if secondary)';
    const mChain = el('select', 'xr-rag__select');
    for (const c of QUOTE_ATTRIBUTION_CHAINS) mChain.appendChild(new Option(QUOTE_ATTRIBUTION_LABELS[c], c));
    const mFn = el('select', 'xr-rag__select');
    for (const f of QUOTE_FUNCTIONS) mFn.appendChild(new Option(QUOTE_FUNCTION_LABELS[f], f));
    mRow1.appendChild(mSpeaker);
    mRow1.appendChild(mCitedBy);
    mRow1.appendChild(mChain);
    mRow1.appendChild(mFn);

    const mRow2 = el('div', 'xr-rag__controls');
    const mUrl = el('input', 'xr-rag__input');
    mUrl.type = 'url';
    mUrl.placeholder = 'Source URL (https://…)';
    mUrl.required = true;
    const mCtx = el('input', 'xr-rag__input');
    mCtx.type = 'text';
    mCtx.placeholder = 'Context note (optional — what prompted this quote?)';
    const mSaveBtn = el('button', 'xr-portal__btn', 'Save quote');
    mSaveBtn.type = 'submit';
    mRow2.appendChild(mUrl);
    mRow2.appendChild(mCtx);
    mRow2.appendChild(mSaveBtn);

    manualForm.appendChild(mVerb);
    manualForm.appendChild(mRow1);
    manualForm.appendChild(mRow2);
    root.appendChild(manualForm);

    // ---- Proposal review drawer ----
    const proposalsHost = el('section', 'xr-rag__answer');
    proposalsHost.hidden = true;
    root.appendChild(proposalsHost);

    // ---- Filter row ----
    const filterRow = el('div', 'xr-rag__controls');
    const searchInput = el('input', 'xr-rag__input');
    searchInput.type = 'search';
    searchInput.placeholder = 'Filter saved quotes by text, speaker, or context…';
    const chainFilter = el('select', 'xr-rag__select');
    chainFilter.appendChild(new Option('All attribution chains', ''));
    for (const c of QUOTE_ATTRIBUTION_CHAINS) chainFilter.appendChild(new Option(QUOTE_ATTRIBUTION_LABELS[c], c));
    const fnFilter = el('select', 'xr-rag__select');
    fnFilter.appendChild(new Option('All quote functions', ''));
    for (const f of QUOTE_FUNCTIONS) fnFilter.appendChild(new Option(QUOTE_FUNCTION_LABELS[f], f));
    filterRow.appendChild(searchInput);
    filterRow.appendChild(chainFilter);
    filterRow.appendChild(fnFilter);
    root.appendChild(filterRow);

    const listHost = el('ol', 'xr-rag__results');
    root.appendChild(listHost);

    function setExtractStatus(text, isErr = false) {
        if (!text) { extractStatus.hidden = true; extractStatus.textContent = ''; return; }
        extractStatus.hidden = false;
        extractStatus.className = isErr ? 'xr-rag__status xr-rag__status--err' : 'xr-rag__status';
        extractStatus.textContent = text;
    }

    function renderProposals() {
        clear(proposalsHost);
        if (!state.proposals.length) {
            proposalsHost.hidden = true;
            return;
        }
        proposalsHost.hidden = false;
        const head = el('div', 'xr-rag__ans-head');
        head.appendChild(el('h3', 'xr-rag__ans-title', `Review ${state.proposals.length} Grounded Quote Proposals`));
        const saveSelBtn = el('button', 'xr-portal__btn', 'Accept selected quotes');
        saveSelBtn.type = 'button';
        const dismissBtn = el('button', 'xr-portal__btn xr-portal__btn--ghost', 'Dismiss');
        dismissBtn.type = 'button';
        head.appendChild(saveSelBtn);
        head.appendChild(dismissBtn);
        proposalsHost.appendChild(head);

        const selectedIdx = new Set(state.proposals.map((_, i) => i));
        const ol = el('ol', 'xr-rag__results');
        state.proposals.forEach((p, idx) => {
            const li = el('li', 'xr-rag__card xr-rag__card--selected');
            const row = el('div', 'xr-rag__card-head');
            const cb = el('input');
            cb.type = 'checkbox';
            cb.checked = true;
            cb.addEventListener('change', () => {
                if (cb.checked) selectedIdx.add(idx); else selectedIdx.delete(idx);
                li.classList.toggle('xr-rag__card--selected', cb.checked);
            });
            row.appendChild(cb);
            row.appendChild(el('span', 'xr-rag__kind xr-rag__kind--quote', QUOTE_FUNCTION_LABELS[p.quote_function] || p.quote_function));
            row.appendChild(el('span', 'xr-rag__sig', QUOTE_ATTRIBUTION_LABELS[p.attribution_chain] || p.attribution_chain));
            if (p.speaker) row.appendChild(el('span', 'xr-rag__card-title', p.speaker));
            if (p.cited_by) row.appendChild(el('span', 'xr-rag__sig', `via ${p.cited_by}`));
            if (p.requires_context) row.appendChild(el('span', 'xr-rag__sig xr-rag__sig--graph', '⚠ Needs context'));
            li.appendChild(row);
            li.appendChild(el('blockquote', 'xr-rag__quote', `“${p.verbatim}”`));
            if (p.context_note) li.appendChild(el('div', 'xr-rag__card-meta', `Context: ${p.context_note}`));
            if (p.normalized_summary) li.appendChild(el('div', 'xr-rag__card-meta', `Summary: ${p.normalized_summary}`));
            ol.appendChild(li);
        });
        proposalsHost.appendChild(ol);

        dismissBtn.addEventListener('click', () => {
            state.proposals = [];
            renderProposals();
        });
        saveSelBtn.addEventListener('click', async () => {
            const rec = state.proposalArticle;
            if (!rec || !rec.url) return;
            saveSelBtn.disabled = true;
            let savedCount = 0;
            for (const idx of selectedIdx) {
                const p = state.proposals[idx];
                if (!p) continue;
                try {
                    await QuoteModel.create({
                        ...p,
                        source_url: rec.url,
                        source_title: (rec.article && rec.article.title) || rec.url,
                        article_hash: rec.articleHash || ''
                    });
                    savedCount += 1;
                } catch (err) {
                    Utils.error('Quote save failed', err);
                }
            }
            state.proposals = [];
            renderProposals();
            await refreshQuotes();
            setExtractStatus(`Saved ${savedCount} grounded attributed quote${savedCount === 1 ? '' : 's'} (kind 30073).`);
            if (onQuotesChanged) await onQuotesChanged();
        });
    }

    function renderQuotesList() {
        clear(listHost);
        const q = state.filterText.trim().toLowerCase();
        const filtered = state.quotes.filter((item) => {
            if (state.filterChain && item.attribution_chain !== state.filterChain) return false;
            if (state.filterFn && item.quote_function !== state.filterFn) return false;
            if (q) {
                const hay = [item.verbatim, item.speaker, item.cited_by, item.context_note, item.normalized_summary, item.source_title]
                    .join(' ').toLowerCase();
                if (!hay.includes(q)) return false;
            }
            return true;
        });

        if (filtered.length === 0) {
            listHost.appendChild(el('li', 'xr-rag__empty', state.quotes.length === 0
                ? 'No attributed quotes saved yet. Select a source above to extract with Jev + LLM, or click "+ Manual quote".'
                : 'No saved quotes match the current filters.'));
            return;
        }

        for (const item of filtered) {
            const li = el('li', 'xr-rag__card');
            const head = el('div', 'xr-rag__card-head');
            head.appendChild(el('span', 'xr-rag__kind xr-rag__kind--quote', QUOTE_FUNCTION_LABELS[item.quote_function] || item.quote_function));
            head.appendChild(el('span', 'xr-rag__sig', QUOTE_ATTRIBUTION_LABELS[item.attribution_chain] || item.attribution_chain));
            head.appendChild(el('span', 'xr-rag__sig xr-rag__sig--src', QUOTE_PRIMARY_STATUS_LABELS[item.verified_against_primary] || item.verified_against_primary));
            if (item.requires_context) {
                head.appendChild(el('span', 'xr-rag__sig xr-rag__sig--graph', '⚠ Context required'));
            }
            const ts = startSecOf(item.anchor);
            if (Number.isFinite(ts)) {
                head.appendChild(el('span', 'xr-rag__ts', `▶ ${formatTimestampSec(ts)}`));
            }
            const titleEl = el('span', 'xr-rag__card-title', item.speaker ? `— ${item.speaker}` : (item.source_title || item.source_url));
            head.appendChild(titleEl);

            if (item.source_url) {
                const openBtn = el('button', 'xr-portal__btn xr-portal__btn--ghost xr-rag__open-btn', 'Reader');
                openBtn.type = 'button';
                openBtn.addEventListener('click', () => { openArchivedInReader(item.source_url); });
                head.appendChild(openBtn);
            }
            const promoteBtn = el('button', 'xr-portal__btn xr-portal__btn--ghost xr-rag__open-btn', '→ Claim');
            promoteBtn.type = 'button';
            promoteBtn.title = 'Promote to a kind 30040 Claim (ready for Words-vs-Deeds 30064 or Verdict 30063)';
            promoteBtn.addEventListener('click', async () => {
                promoteBtn.disabled = true;
                try {
                    await createReviewedClaim({
                        text: item.normalized_summary || item.verbatim,
                        quote: item.verbatim,
                        source: item.speaker_entity_id || item.speaker || null,
                        source_url: item.source_url,
                        article_hash: item.article_hash || null,
                        anchor: item.anchor || null,
                        about: item.about || [],
                        context: item.context_note || '',
                        suggested_by: item.suggested_by || 'user'
                    });
                    promoteBtn.textContent = 'Claim saved ✓';
                    if (onQuotesChanged) await onQuotesChanged();
                } catch (err) {
                    promoteBtn.disabled = false;
                    setExtractStatus(`Could not promote to claim: ${(err && err.message) || err}`, true);
                }
            });
            head.appendChild(promoteBtn);

            if (onSearchInRag) {
                const askBtn = el('button', 'xr-portal__btn xr-portal__btn--ghost xr-rag__open-btn', 'Ask RAG');
                askBtn.type = 'button';
                askBtn.addEventListener('click', () => onSearchInRag(item.normalized_summary || item.verbatim.slice(0, 140)));
                head.appendChild(askBtn);
            }

            const delBtn = el('button', 'xr-portal__btn xr-portal__btn--ghost xr-rag__open-btn', '×');
            delBtn.type = 'button';
            delBtn.title = 'Delete local quote';
            delBtn.addEventListener('click', async () => {
                await QuoteModel.delete(item.id);
                await refreshQuotes();
                if (onQuotesChanged) await onQuotesChanged();
            });
            head.appendChild(delBtn);
            li.appendChild(head);

            li.appendChild(el('blockquote', 'xr-rag__quote', `“${item.verbatim}”`));

            const metaBits = [
                item.speaker ? `Speaker: ${item.speaker}` : '',
                item.cited_by ? `Cited by: ${item.cited_by}` : '',
                item.spoken_at ? `Spoken: ${item.spoken_at}` : '',
                item.source_title || item.source_url
            ].filter(Boolean);
            if (metaBits.length) li.appendChild(el('div', 'xr-rag__card-meta', metaBits.join(' · ')));
            if (item.context_note) li.appendChild(el('div', 'xr-rag__card-meta', `Context: ${item.context_note}`));
            if (item.normalized_summary) li.appendChild(el('div', 'xr-rag__card-meta', `Search gloss: ${item.normalized_summary}`));
            listHost.appendChild(li);
        }
    }

    async function refreshQuotes() {
        state.quotes = await QuoteModel.list().catch(() => []);
        renderQuotesList();
    }

    async function runExtraction() {
        const url = sourceSelect.value;
        const summaryRec = sortedArts.find((r) => r.url === url);
        if (!summaryRec || !summaryRec.article) {
            setExtractStatus('Select an archived article or transcript first.', true);
            return;
        }
        const rec = (summaryRec.article.markdown || summaryRec.article.content || summaryRec.article.textContent)
            ? summaryRec
            : ((await getArticle(summaryRec.url).catch(() => null)) || summaryRec);
        const bodyText = String((rec.article && (rec.article.markdown || rec.article.textContent || rec.article.content)) || '').trim();
        if (!bodyText) {
            setExtractStatus('Selected capture has no text body.', true);
            return;
        }

        state.extractInFlight = true;
        runExtractBtn.disabled = true;
        let jevCandidates = [];

        try {
            const cands = extractQuoteCandidates(rec.article, bodyText);
            if (config && config.jevReady && cands.length > 0) {
                setExtractStatus(`Stage 1: Screening ${cands.length} quote spans with TypeSafe Jev…`);
                const det = await sendMessage({
                    type: 'xray:rag:detect',
                    mode: 'quotes',
                    article: { title: rec.article.title || '', author: rec.article.author || rec.article.byline || '' },
                    candidates: cands
                });
                if (det && det.ok && Array.isArray(det.detected)) {
                    jevCandidates = det.detected;
                }
            }

            setExtractStatus(`Stage 2: Extracting grounded attributed quotes via LLM (${jevCandidates.length} Jev-screened hints)…`);
            const request = {
                title: rec.article.title || rec.url,
                author: rec.article.author || rec.article.byline || '',
                url: rec.url,
                bodyText,
                jevCandidates
            };
            const startedAt = Date.now();
            const jobOut = await runLlmJob({
                sendMessage,
                pass: 'quote-extract',
                request,
                scopeKey: llmJobScopeKey('quote-extract', QUOTE_EXTRACT_PROMPT_VERSION, await llmJobRequestHash(request)),
                onStatus: (st) => {
                    const sec = jobElapsedSeconds(st, startedAt);
                    setExtractStatus(`Stage 2: Extracting grounded quotes (${sec}s)…`);
                }
            });
            if (!jobOut || !jobOut.ok) {
                setExtractStatus(jobFailureNote(jobOut, 'Quote extraction', 'Re-running makes a new model call, billed again.'), true);
                return;
            }
            const rawResult = jobOut.result || {};
            if (!rawResult.ok) {
                if (jobOut.jobId) await ackLlmJob(sendMessage, jobOut.jobId);
                setExtractStatus(rawResult.error || 'Quote extraction failed.', true);
                return;
            }
            const grounded = validateAndGroundExtractedQuotes(rawResult.quotesInput, bodyText, {
                article: rec.article,
                model: rawResult.model || ''
            });
            if (isShown(root) && jobOut.jobId) {
                await ackLlmJob(sendMessage, jobOut.jobId);
            }
            if (!grounded.ok) {
                setExtractStatus(grounded.error || 'No valid quotes returned.', true);
                return;
            }
            state.proposals = grounded.quotes;
            state.proposalArticle = rec;
            renderProposals();
            setExtractStatus(
                `Found ${grounded.quotes.length} verbatim-grounded quote${grounded.quotes.length === 1 ? '' : 's'}`
                + (grounded.dropped ? ` (${grounded.dropped} ungrounded dropped)` : '') + '. Review and accept below.'
            );
        } catch (err) {
            Utils.error('Quote extraction failed', err);
            setExtractStatus(`Extraction failed: ${(err && err.message) || err}`, true);
        } finally {
            state.extractInFlight = false;
            runExtractBtn.disabled = !llmReady;
        }
    }

    toggleManualBtn.addEventListener('click', () => {
        manualForm.hidden = !manualForm.hidden;
        if (!manualForm.hidden && sourceSelect.value && !mUrl.value) mUrl.value = sourceSelect.value;
    });
    runExtractBtn.addEventListener('click', () => { runExtraction(); });
    manualForm.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        try {
            const matchedArt = sortedArts.find((r) => Utils.normalizeUrl(r.url) === Utils.normalizeUrl(mUrl.value));
            await QuoteModel.create({
                verbatim: mVerb.value.trim(),
                speaker: mSpeaker.value.trim(),
                cited_by: mCitedBy.value.trim(),
                attribution_chain: mChain.value,
                quote_function: mFn.value,
                context_note: mCtx.value.trim(),
                source_url: mUrl.value.trim(),
                source_title: (matchedArt && matchedArt.article && matchedArt.article.title) || mUrl.value.trim(),
                article_hash: (matchedArt && matchedArt.articleHash) || ''
            });
            mVerb.value = '';
            mCtx.value = '';
            manualForm.hidden = true;
            await refreshQuotes();
            setExtractStatus('Saved attributed quote (kind 30073).');
            if (onQuotesChanged) await onQuotesChanged();
        } catch (err) {
            setExtractStatus(`Could not save quote: ${(err && err.message) || err}`, true);
        }
    });
    searchInput.addEventListener('input', () => { state.filterText = searchInput.value; renderQuotesList(); });
    chainFilter.addEventListener('change', () => { state.filterChain = chainFilter.value; renderQuotesList(); });
    fnFilter.addEventListener('change', () => { state.filterFn = fnFilter.value; renderQuotesList(); });

    await refreshQuotes();
}
