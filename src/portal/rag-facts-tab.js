// Portal "📊 Facts & Defs" sub-tab inside Ask / Retrieve (Phase 4).
//
// Extracts verbatim-grounded quantitative data points (metric, value,
// unit, time_period, denominator_scope, source_dataset) and contested
// term definitions via `runLlmJob({ pass: 'facts-definitions', ... })`,
// caches them in derived IndexedDB `xray-rag-index` (`enrichments`),
// and surfaces them immediately in hybrid RAG search & grounded synthesis.

import { el, clear, isShown } from './dom.js';
import { getArticle } from '../shared/archive-cache.js';
import { Utils } from '../shared/utils.js';
import {
    FACTS_DEFS_PROMPT_VERSION,
    validateAndGroundFactsDefinitions
} from '../shared/rag/facts-definitions.js';
import {
    saveRagEnrichment,
    listRagEnrichments,
    deleteRagEnrichment
} from '../shared/rag/index-store.js';
import {
    runLlmJob, ackLlmJob, llmJobScopeKey, llmJobRequestHash,
    jobElapsedSeconds, jobFailureNote
} from '../shared/llm-jobs.js';
import { openArchivedInReader } from './open-archived.js';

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

export async function renderRagFactsTab(host, {
    articles = [],
    config = null,
    onEnrichmentsChanged = null,
    onSearchInRag = null
} = {}) {
    clear(host);
    const root = el('div', 'xr-rag-sub');
    host.appendChild(root);

    const state = {
        enrichments: [],
        filterText: '',
        inFlight: false
    };

    const sortedArts = [...(articles || [])]
        .filter((r) => r && r.article && r.url)
        .sort((a, b) => (b.cachedAt || 0) - (a.cachedAt || 0));

    // ---- Top extraction toolbar ----
    const box = el('section', 'xr-rag__actions');
    const head = el('div', 'xr-rag__sel-row');
    head.appendChild(el('strong', null, 'Extract Quantitative Data Points & Contested Definitions'));
    box.appendChild(head);

    const row = el('div', 'xr-rag__primary-row');
    const sourceSelect = el('select', 'xr-rag__select');
    sourceSelect.style.flex = '1 1 240px';
    sourceSelect.appendChild(new Option(sortedArts.length ? 'Choose archived article or transcript…' : 'No archived sources yet', ''));
    for (const rec of sortedArts) {
        sourceSelect.appendChild(new Option(rec.article.title || rec.url, rec.url));
    }
    const runBtn = el('button', 'xr-portal__btn', '⚡ Extract Data Points & Definitions');
    runBtn.type = 'button';
    const llmReady = !!(config && config.llmReady);
    runBtn.disabled = !llmReady || sortedArts.length === 0;
    if (!llmReady) {
        runBtn.title = 'Enable LLM assist + save an API key in Settings → Advanced';
    }
    row.appendChild(sourceSelect);
    row.appendChild(runBtn);
    box.appendChild(row);

    const statusEl = el('div', 'xr-rag__status');
    statusEl.hidden = true;
    box.appendChild(statusEl);
    root.appendChild(box);

    // ---- Filter input ----
    const filterRow = el('div', 'xr-rag__controls');
    const filterInput = el('input', 'xr-rag__input');
    filterInput.type = 'search';
    filterInput.placeholder = 'Filter data points by metric, period, dataset, or definitions by term…';
    filterRow.appendChild(filterInput);
    root.appendChild(filterRow);

    const listHost = el('ol', 'xr-rag__results');
    root.appendChild(listHost);

    function setStatus(text, isErr = false) {
        if (!text) { statusEl.hidden = true; statusEl.textContent = ''; return; }
        statusEl.hidden = false;
        statusEl.className = isErr ? 'xr-rag__status xr-rag__status--err' : 'xr-rag__status';
        statusEl.textContent = text;
    }

    function renderList() {
        clear(listHost);
        const q = state.filterText.trim().toLowerCase();
        const items = [];
        for (const enr of state.enrichments) {
            for (const dp of enr.dataPoints || []) {
                const hay = [dp.metric, dp.value, dp.unit, dp.time_period, dp.denominator_scope, dp.source_dataset, dp.verbatim_quote, enr.title].join(' ').toLowerCase();
                if (!q || hay.includes(q)) items.push({ kind: 'datapoint', item: dp, enr });
            }
            for (const df of enr.definitions || []) {
                const hay = [df.term, df.definition_summary, df.speaker, df.verbatim_quote, enr.title].join(' ').toLowerCase();
                if (!q || hay.includes(q)) items.push({ kind: 'definition', item: df, enr });
            }
        }

        if (items.length === 0) {
            listHost.appendChild(el('li', 'xr-rag__empty', state.enrichments.length === 0
                ? 'No structured data points or definitions extracted yet. Select a capture above to extract them for precision RAG synthesis.'
                : 'No entries match your filter.'));
            return;
        }

        for (const { kind, item, enr } of items) {
            const li = el('li', 'xr-rag__card');
            const h = el('div', 'xr-rag__card-head');
            if (kind === 'datapoint') {
                h.appendChild(el('span', 'xr-rag__kind xr-rag__kind--datapoint', 'Data point'));
                const valTxt = [item.value, item.unit].filter(Boolean).join(' ');
                h.appendChild(el('span', 'xr-rag__card-title', `${item.metric}: ${valTxt}`));
                if (item.time_period) h.appendChild(el('span', 'xr-rag__sig', item.time_period));
            } else {
                h.appendChild(el('span', 'xr-rag__kind xr-rag__kind--definition', 'Definition'));
                h.appendChild(el('span', 'xr-rag__card-title', `“${item.term}”`));
                if (item.speaker) h.appendChild(el('span', 'xr-rag__sig', item.speaker));
            }
            const readerBtn = el('button', 'xr-portal__btn xr-portal__btn--ghost xr-rag__open-btn', 'Reader');
            readerBtn.type = 'button';
            readerBtn.addEventListener('click', () => { openArchivedInReader(enr.url); });
            h.appendChild(readerBtn);
            if (onSearchInRag) {
                const askBtn = el('button', 'xr-portal__btn xr-portal__btn--ghost xr-rag__open-btn', 'Ask RAG');
                askBtn.type = 'button';
                askBtn.addEventListener('click', () => onSearchInRag(kind === 'datapoint' ? item.metric : item.term));
                h.appendChild(askBtn);
            }
            const delBtn = el('button', 'xr-portal__btn xr-portal__btn--ghost xr-rag__open-btn', 'Clear source');
            delBtn.type = 'button';
            delBtn.addEventListener('click', async () => {
                await deleteRagEnrichment(enr.url);
                await refresh();
                if (onEnrichmentsChanged) await onEnrichmentsChanged();
            });
            h.appendChild(delBtn);
            li.appendChild(h);

            if (kind === 'datapoint') {
                const meta = [
                    item.denominator_scope ? `Scope: ${item.denominator_scope}` : '',
                    item.source_dataset ? `Dataset: ${item.source_dataset}` : '',
                    item.speaker ? `Speaker: ${item.speaker}` : '',
                    enr.title
                ].filter(Boolean);
                if (meta.length) li.appendChild(el('div', 'xr-rag__card-meta', meta.join(' · ')));
            } else {
                li.appendChild(el('p', 'xr-rag__excerpt', item.definition_summary));
                li.appendChild(el('div', 'xr-rag__card-meta', enr.title));
            }
            if (item.verbatim_quote) {
                li.appendChild(el('blockquote', 'xr-rag__quote', `“${item.verbatim_quote}”`));
            }
            listHost.appendChild(li);
        }
    }

    async function refresh() {
        state.enrichments = await listRagEnrichments().catch(() => []);
        renderList();
    }

    async function runExtraction() {
        const url = sourceSelect.value;
        const summaryRec = sortedArts.find((r) => r.url === url);
        if (!summaryRec || !summaryRec.article) {
            setStatus('Select an archived article or transcript first.', true);
            return;
        }
        const rec = (summaryRec.article.markdown || summaryRec.article.content || summaryRec.article.textContent)
            ? summaryRec
            : ((await getArticle(summaryRec.url).catch(() => null)) || summaryRec);
        const bodyText = String((rec.article && (rec.article.markdown || rec.article.textContent || rec.article.content)) || '').trim();
        if (!bodyText) {
            setStatus('Selected capture has no text body.', true);
            return;
        }

        state.inFlight = true;
        runBtn.disabled = true;
        setStatus('Extracting grounded quantitative data points & definitions…');
        try {
            const request = {
                title: rec.article.title || rec.url,
                author: rec.article.author || rec.article.byline || '',
                url: rec.url,
                bodyText
            };
            const startedAt = Date.now();
            const jobOut = await runLlmJob({
                sendMessage,
                pass: 'facts-definitions',
                request,
                scopeKey: llmJobScopeKey('facts-defs', FACTS_DEFS_PROMPT_VERSION, await llmJobRequestHash(request)),
                onStatus: (st) => {
                    const sec = jobElapsedSeconds(st, startedAt);
                    setStatus(`Extracting data points & definitions (${sec}s)…`);
                }
            });
            if (!jobOut || !jobOut.ok) {
                setStatus(jobFailureNote(jobOut, 'Facts & definitions extraction', 'Re-running makes a new model call, billed again.'), true);
                return;
            }
            const rawResult = jobOut.result || {};
            if (!rawResult.ok) {
                if (jobOut.jobId) await ackLlmJob(sendMessage, jobOut.jobId);
                setStatus(rawResult.error || 'Extraction failed.', true);
                return;
            }
            const grounded = validateAndGroundFactsDefinitions(rawResult.factsInput, bodyText, {
                article: rec.article,
                model: rawResult.model || ''
            });
            if (isShown(root) && jobOut.jobId) {
                await ackLlmJob(sendMessage, jobOut.jobId);
            }
            if (!grounded.ok) {
                setStatus(grounded.error || 'No valid facts/definitions returned.', true);
                return;
            }
            await saveRagEnrichment({
                url: rec.url,
                articleHash: rec.articleHash || '',
                title: rec.article.title || rec.url,
                dataPoints: grounded.dataPoints,
                definitions: grounded.definitions,
                model: rawResult.model || ''
            });
            await refresh();
            setStatus(
                `Saved ${grounded.dataPoints.length} data point(s) and ${grounded.definitions.length} definition(s)`
                + (grounded.dropped ? ` (${grounded.dropped} ungrounded dropped)` : '') + ' into RAG index.'
            );
            if (onEnrichmentsChanged) await onEnrichmentsChanged();
        } catch (err) {
            Utils.error('Facts & definitions extraction failed', err);
            setStatus(`Extraction failed: ${(err && err.message) || err}`, true);
        } finally {
            state.inFlight = false;
            runBtn.disabled = !llmReady;
        }
    }

    runBtn.addEventListener('click', () => { runExtraction(); });
    filterInput.addEventListener('input', () => { state.filterText = filterInput.value; renderList(); });

    await refresh();
}
