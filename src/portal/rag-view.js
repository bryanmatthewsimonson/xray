// Unified Portal "Ask / Retrieve" view — Hybrid Local RAG over the
// entire unified archive (articles, diarized transcripts, claims,
// extracted assertions, and personal notes).
//
// Workflows in one surface:
//   1. Fast local BM25 + entity/alias retrieval (works offline, zero keys).
//   2. Optional dense vector hybrid fusion (OpenAI / Gemini / LM Studio)
//      cached per embedModel in derived IndexedDB `xray-rag-index`.
//   3. Optional TypeSafe Jev semantic reranking (Slice J.7) when `jevAssist`
//      + key are configured.
//   4. Human-inspectable passage selection → either:
//      (a) Synthesize a grounded, cited answer (`rag-answer` LLM job over
//          Anthropic / OpenAI / Gemini), OR
//      (b) Add selected sources into an existing Case or create a new Case
//          directly from the retrieved evidence.

import { el, clear, isShown } from './dom.js';
import { Utils } from '../shared/utils.js';
import { listArticleSummaries, listArticleKeys, getArticleByHash } from '../shared/archive-cache.js';
import { inactive, readCaseStates } from '../shared/case-status.js';
import {
    listArticleExtractions,
    listCaseBriefs,
    listEntityPages
} from '../shared/audit/audit-cache.js';
import { ClaimModel } from '../shared/claim-model.js';
import { QuoteModel } from '../shared/quote-model.js';
import { QuestionModel } from '../shared/question-model.js';
import { EntityModel } from '../shared/entity-model.js';
import { PageNotes } from '../shared/page-notes.js';
import { TruthAdjudicationModel, VerdictModel } from '../shared/truth-adjudication-model.js';
import { IntegrityModel } from '../shared/integrity-model.js';
import { ForensicModel } from '../shared/forensic-model.js';
import { EvidenceLinker } from '../shared/evidence-linker.js';
import { SOURCE_TYPES, SOURCE_TYPE_LABELS } from '../shared/truth-taxonomy.js';
import { BEATS } from '../shared/audit/beats.js';
import { addArticlesToCase } from '../shared/case-membership.js';
import { openArchivedInReader } from './open-archived.js';
import { renderRagQuotesTab } from './rag-quotes-tab.js';
import { renderRagQuestionsTab } from './rag-questions-tab.js';
import { renderRagFactsTab } from './rag-facts-tab.js';
import { CONTEXT_ENRICH_MAX_CHUNKS } from '../shared/rag/context-enrich.js';
import {
    runLlmJob, ackLlmJob, llmJobScopeKey, llmJobRequestHash,
    jobElapsedSeconds, jobFailureNote
} from '../shared/llm-jobs.js';
import { cleanChunkForEmbedding } from '../shared/rag/chunker.js';
import {
    expandQueryWithEntities,
    rankByBm25,
    fuseHybridResults,
    selectDiverseHits,
    expandHitsWithGraph,
    formatTimestampSec,
    buildHighlightSegments
} from '../shared/rag/retrieval.js';
import { applyJevRerank, JEV_RERANK_MAX_CANDIDATES } from '../shared/rag/jev-rerank.js';
import { EMBED_BATCH_LIMIT } from '../shared/rag/embeddings.js';
import {
    RAG_PROMPT_VERSION,
    MAX_RAG_PASSAGES,
    validateAndGroundRagAnswer
} from '../shared/rag/prompts.js';
import {
    syncRagIndex,
    listAllRagChunks,
    loadVectorFingerprintsForModel,
    rankVectorsFromStore,
    putRagVectors,
    getRagIndexStats,
    updateChunkContextHeaders
} from '../shared/rag/index-store.js';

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

function hostOf(url) {
    try { return new URL(url).hostname.replace(/^www\./, ''); } catch (_) { return ''; }
}

const KIND_LABELS = Object.freeze({
    article: 'Article',
    transcript: 'Transcript',
    claim: 'Claim',
    quote: 'Quote',
    question: 'Question',
    datapoint: 'Data Point',
    definition: 'Definition',
    verdict: 'Verdict',
    integrity: 'Integrity',
    forensic: 'Forensic',
    brief: 'Case Brief',
    entity: 'Entity',
    extraction: 'Extraction',
    comment: 'Comment',
    note: 'Note'
});

const JEV_BADGE_LABELS = Object.freeze({
    direct: 'Jev: Direct',
    supporting: 'Jev: Supporting',
    tangential: 'Jev: Tangential',
    unrelated: 'Jev: Unrelated'
});

function renderInlineCitations(container, text, onJumpToCite) {
    const parts = String(text || '').split(/(\[\d+\])/g);
    for (const part of parts) {
        const m = /^\[(\d+)\]$/.exec(part);
        if (m) {
            const num = Number(m[1]);
            const btn = el('button', 'xr-rag__cite-btn', `[${num}]`);
            btn.type = 'button';
            btn.title = `Jump to retrieved passage [${num}]`;
            btn.addEventListener('click', () => onJumpToCite(num));
            container.appendChild(btn);
        } else if (part) {
            container.appendChild(document.createTextNode(part));
        }
    }
}

function renderMarkdownAnswer(container, markdown, onJumpToCite) {
    const blocks = String(markdown || '').split(/\n{2,}/);
    for (const block of blocks) {
        const trimmed = block.trim();
        if (!trimmed) continue;
        const hMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
        if (hMatch && !trimmed.includes('\n')) {
            const h = el('h4', 'xr-rag__ans-h', '');
            renderInlineCitations(h, hMatch[2].trim(), onJumpToCite);
            container.appendChild(h);
            continue;
        }
        const lines = trimmed.split('\n');
        if (lines.every((l) => /^\s*[-*•]\s+/.test(l))) {
            const ul = el('ul', 'xr-rag__ans-list');
            for (const l of lines) {
                const li = el('li', null, '');
                renderInlineCitations(li, l.replace(/^\s*[-*•]\s+/, ''), onJumpToCite);
                ul.appendChild(li);
            }
            container.appendChild(ul);
            continue;
        }
        const p = el('p', 'xr-rag__ans-p', '');
        renderInlineCitations(p, trimmed.replace(/\n/g, ' '), onJumpToCite);
        container.appendChild(p);
    }
}

function answerToMarkdownExport(query, answer, passages) {
    const lines = [`# RAG Research Note: ${query}`, '', answer.answer_markdown, ''];
    if (answer.key_findings && answer.key_findings.length > 0) {
        lines.push('## Key Findings', '');
        for (const f of answer.key_findings) {
            const cites = f.citations.map((n) => `[${n}]`).join('');
            lines.push(`- ${f.statement}${cites ? ' ' + cites : ''}`);
            if (f.quote) lines.push(`  > "${f.quote}"`);
        }
        lines.push('');
    }
    if (answer.contradictions_or_tensions && answer.contradictions_or_tensions.length > 0) {
        lines.push('## Contradictions & Tensions', '');
        for (const c of answer.contradictions_or_tensions) {
            const a = c.side_a_citations.map((n) => `[${n}]`).join('');
            const b = c.side_b_citations.map((n) => `[${n}]`).join('');
            lines.push(`- ${c.summary} (${a || '—'} vs ${b || '—'})`);
        }
        lines.push('');
    }
    if (answer.gaps_and_followups && answer.gaps_and_followups.length > 0) {
        lines.push('## Gaps & Follow-ups', '');
        for (const g of answer.gaps_and_followups) lines.push(`- ${g}`);
        lines.push('');
    }
    lines.push('## Retrieved Passages', '');
    passages.forEach((p, idx) => {
        const ts = Number.isFinite(p.startSec) ? ` (${formatTimestampSec(p.startSec)})` : '';
        lines.push(`${idx + 1}. **${p.title || p.url}**${ts} — ${p.url || '(local)'}`);
    });
    return lines.join('\n');
}

/**
 * Render the unified "Ask / Retrieve" RAG workspace into `host`.
 *
 * @param {HTMLElement} host
 * @param {object} opts
 * @param {string} [opts.initialQuery]
 * @param {string} [opts.targetCaseId]   optional pre-selected case entity id
 * @param {string} [opts.targetCaseName]
 * @param {object} [opts.callbacks]      portal viewCallbacks
 */
export async function renderRagView(host, {
    initialQuery = '',
    targetCaseId = '',
    targetCaseName = '',
    callbacks = {}
} = {}) {
    clear(host);
    const root = el('div', 'xr-rag');
    host.appendChild(root);

    // State scoped to this view instance
    const vstate = {
        config: null,
        embedProvider: '',
        useVectors: true,
        useJevRerank: false,
        expandGraph: true,
        kindFilter: 'all',
        sourceTypeFilter: '',
        beatFilter: '',
        entityFilter: '',
        yearFrom: '',
        yearTo: '',
        limit: 20,
        activeTab: 'retrieve',
        articles: [],
        chunks: [],
        articlesByUrl: new Map(),
        evidenceLinks: [],
        entitiesById: {},
        cases: [],
        results: [],
        selectedIds: new Set(),
        lastQuery: initialQuery || '',
        embeddingInFlight: false,
        cancelEmbed: false,
        synthInFlight: false,
        cardElsByNum: new Map()
    };

    // ---- Top navigation bar ----
    const topBar = el('div', 'xr-rag__top');
    const backBtn = el('button', 'xr-portal__btn xr-portal__btn--ghost', '← Back');
    backBtn.type = 'button';
    backBtn.addEventListener('click', () => {
        vstate.cancelEmbed = true;
        // Release large chunk/article references immediately on view exit.
        vstate.articles = [];
        vstate.chunks = [];
        vstate.articlesByUrl.clear();
        vstate.evidenceLinks = [];
        vstate.results = [];
        vstate.cardElsByNum.clear();
        if (callbacks.onBack) callbacks.onBack();
    });
    topBar.appendChild(backBtn);

    const heading = el('h2', 'xr-rag__title', 'Ask / Retrieve');
    topBar.appendChild(heading);

    const tabsNav = el('div', 'xr-rag__tabs');
    const tabRetrieveBtn = el('button', 'xr-rag__tab xr-rag__tab--active', '🔍 Retrieve');
    tabRetrieveBtn.type = 'button';
    const tabQuotesBtn = el('button', 'xr-rag__tab', '💬 Quotes (30073)');
    tabQuotesBtn.type = 'button';
    const tabQuestionsBtn = el('button', 'xr-rag__tab', '❓ Questions / FAQ (30072)');
    tabQuestionsBtn.type = 'button';
    const tabFactsBtn = el('button', 'xr-rag__tab', '📊 Facts & Defs');
    tabFactsBtn.type = 'button';
    tabsNav.appendChild(tabRetrieveBtn);
    tabsNav.appendChild(tabQuotesBtn);
    tabsNav.appendChild(tabQuestionsBtn);
    tabsNav.appendChild(tabFactsBtn);
    topBar.appendChild(tabsNav);

    if (targetCaseName) {
        topBar.appendChild(el('span', 'xr-rag__target-chip', `Target case: ${targetCaseName}`));
    }
    root.appendChild(topBar);

    const retrievePane = el('div', 'xr-rag__pane');
    const quotesPane = el('div', 'xr-rag__pane');
    quotesPane.hidden = true;
    const questionsPane = el('div', 'xr-rag__pane');
    questionsPane.hidden = true;
    const factsPane = el('div', 'xr-rag__pane');
    factsPane.hidden = true;
    root.appendChild(retrievePane);
    root.appendChild(quotesPane);
    root.appendChild(questionsPane);
    root.appendChild(factsPane);

    // ---- Index & engine status strip ----
    const indexBar = el('div', 'xr-rag__index-bar');
    const statsText = el('span', 'xr-rag__stats', 'Loading local archive index…');
    const indexActions = el('div', 'xr-rag__index-actions');
    const syncBtn = el('button', 'xr-portal__btn xr-portal__btn--ghost', '↻ Sync index');
    syncBtn.type = 'button';
    const embedBtn = el('button', 'xr-portal__btn xr-portal__btn--ghost', '⚡ Embed missing');
    embedBtn.type = 'button';
    embedBtn.hidden = true;
    const stopEmbedBtn = el('button', 'xr-portal__btn xr-portal__btn--ghost', 'Stop');
    stopEmbedBtn.type = 'button';
    stopEmbedBtn.hidden = true;
    const enrichCtxBtn = el('button', 'xr-portal__btn xr-portal__btn--ghost', '🧠 Context headers (LM Studio)');
    enrichCtxBtn.type = 'button';
    enrichCtxBtn.hidden = true;
    enrichCtxBtn.title = 'Generate local 1-sentence coreference context headers via loopback LM Studio to resolve pronouns & dates in chunks';
    indexActions.appendChild(syncBtn);
    indexActions.appendChild(embedBtn);
    indexActions.appendChild(stopEmbedBtn);
    indexActions.appendChild(enrichCtxBtn);
    indexBar.appendChild(statsText);
    indexBar.appendChild(indexActions);
    retrievePane.appendChild(indexBar);

    const progressLine = el('div', 'xr-rag__progress');
    progressLine.hidden = true;
    retrievePane.appendChild(progressLine);

    // ---- Search / Query form ----
    const searchForm = el('form', 'xr-rag__form');
    const queryInput = el('input', 'xr-rag__input');
    queryInput.type = 'search';
    queryInput.placeholder = 'Ask your archive a question, or search across articles, transcripts, claims, quotes, and notes…';
    queryInput.value = initialQuery || '';
    queryInput.autocomplete = 'off';
    const searchBtn = el('button', 'xr-portal__btn', 'Retrieve');
    searchBtn.type = 'submit';
    searchForm.appendChild(queryInput);
    searchForm.appendChild(searchBtn);
    retrievePane.appendChild(searchForm);

    // ---- Controls row (Hybrid provider, Jev J.7, kind filter, limit) ----
    const controls = el('div', 'xr-rag__controls');

    const embedLabel = el('label', 'xr-rag__ctrl');
    const useVecCb = el('input');
    useVecCb.type = 'checkbox';
    useVecCb.checked = true;
    embedLabel.appendChild(useVecCb);
    embedLabel.appendChild(el('span', null, 'Hybrid vectors'));
    const providerSelect = el('select', 'xr-rag__select');
    providerSelect.title = 'Vector embedding provider (uses your saved OpenAI, Gemini, or LM Studio credentials)';
    embedLabel.appendChild(providerSelect);
    controls.appendChild(embedLabel);

    const jevLabel = el('label', 'xr-rag__ctrl');
    const useJevCb = el('input');
    useJevCb.type = 'checkbox';
    jevLabel.appendChild(useJevCb);
    const jevLabelText = el('span', null, 'Jev semantic rerank (J.7)');
    jevLabel.appendChild(jevLabelText);
    controls.appendChild(jevLabel);

    const graphLabel = el('label', 'xr-rag__ctrl');
    const graphExpandCb = el('input');
    graphExpandCb.type = 'checkbox';
    graphExpandCb.checked = true;
    graphLabel.appendChild(graphExpandCb);
    graphLabel.appendChild(el('span', null, '⚡ Expand contradictions & primary sources'));
    graphLabel.title = '1-hop graph expansion via 30055 claim links and locally archived primary sources';
    controls.appendChild(graphLabel);

    const limitSelect = el('select', 'xr-rag__select');
    limitSelect.title = 'Maximum passages to retrieve';
    for (const n of [12, 20, 30]) {
        const opt = new Option(`Top ${n}`, String(n));
        if (n === 20) opt.selected = true;
        limitSelect.appendChild(opt);
    }
    controls.appendChild(limitSelect);

    retrievePane.appendChild(controls);

    // ---- Metadata Filter row (kind, source type, topic beat, entity, years) ----
    const filtersRow = el('div', 'xr-rag__controls xr-rag__filters');

    const kindSelect = el('select', 'xr-rag__select');
    kindSelect.title = 'Filter retrieved passage types';
    for (const [val, txt] of [
        ['all', 'All record kinds'],
        ['article', 'Articles'],
        ['transcript', 'Transcripts'],
        ['claim', 'Claims'],
        ['quote', 'Quotes (30073)'],
        ['question', 'Questions / FAQ (30072)'],
        ['datapoint', 'Data Points'],
        ['definition', 'Definitions'],
        ['verdict', 'Verdicts (30063)'],
        ['integrity', 'Integrity (30064)'],
        ['forensic', 'Forensic (30062)'],
        ['brief', 'Case Briefs (30068)'],
        ['entity', 'Entities & Pages'],
        ['extraction', 'Extractions (30070)'],
        ['comment', 'Comments'],
        ['note', 'Notes']
    ]) {
        kindSelect.appendChild(new Option(txt, val));
    }
    filtersRow.appendChild(kindSelect);

    const sourceTypeSelect = el('select', 'xr-rag__select');
    sourceTypeSelect.title = 'Filter by Jev / declared source type';
    sourceTypeSelect.appendChild(new Option('All source types', ''));
    for (const st of SOURCE_TYPES) {
        sourceTypeSelect.appendChild(new Option(SOURCE_TYPE_LABELS[st] || st, st));
    }
    filtersRow.appendChild(sourceTypeSelect);

    const beatSelect = el('select', 'xr-rag__select');
    beatSelect.title = 'Filter by canonical topic beat (beats-v1)';
    beatSelect.appendChild(new Option('All topics', ''));
    for (const b of BEATS) {
        beatSelect.appendChild(new Option(b.replace(/-/g, ' '), b));
    }
    filtersRow.appendChild(beatSelect);

    const entitySelect = el('select', 'xr-rag__select');
    entitySelect.title = 'Filter passages linked to a specific entity';
    entitySelect.appendChild(new Option('All entities', ''));
    filtersRow.appendChild(entitySelect);

    const yearFromInput = el('input', 'xr-rag__year-input');
    yearFromInput.type = 'number';
    yearFromInput.min = '1900';
    yearFromInput.max = '2100';
    yearFromInput.placeholder = 'From yr';
    yearFromInput.title = 'Filter by publish year (from)';
    const yearToInput = el('input', 'xr-rag__year-input');
    yearToInput.type = 'number';
    yearToInput.min = '1900';
    yearToInput.max = '2100';
    yearToInput.placeholder = 'To yr';
    yearToInput.title = 'Filter by publish year (to)';
    filtersRow.appendChild(yearFromInput);
    filtersRow.appendChild(yearToInput);

    retrievePane.appendChild(filtersRow);

    const statusMsg = el('div', 'xr-rag__status');
    statusMsg.hidden = true;
    retrievePane.appendChild(statusMsg);

    // ---- Action bar (Synthesize Answer + Case Assembly) ----
    const actionBar = el('div', 'xr-rag__actions');
    actionBar.hidden = true;

    const selRow = el('div', 'xr-rag__sel-row');
    const selInfo = el('span', 'xr-rag__sel-info');
    const selAllBtn = el('button', 'xr-portal__btn xr-portal__btn--ghost', 'Select all');
    selAllBtn.type = 'button';
    const selNoneBtn = el('button', 'xr-portal__btn xr-portal__btn--ghost', 'None');
    selNoneBtn.type = 'button';
    selRow.appendChild(selInfo);
    selRow.appendChild(selAllBtn);
    selRow.appendChild(selNoneBtn);
    actionBar.appendChild(selRow);

    const primaryRow = el('div', 'xr-rag__primary-row');

    // (a) Grounded synthesis button
    const synthBtn = el('button', 'xr-portal__btn', '✨ Synthesize grounded answer');
    synthBtn.type = 'button';
    primaryRow.appendChild(synthBtn);

    // (b) Retrieve into existing or new Case
    const caseGroup = el('div', 'xr-rag__case-group');
    const caseSelect = el('select', 'xr-rag__select');
    caseSelect.title = 'Choose an existing case to add retrieved sources into';
    const addCaseBtn = el('button', 'xr-portal__btn xr-portal__btn--ghost', 'Add sources to case');
    addCaseBtn.type = 'button';
    const newCaseInput = el('input', 'xr-rag__case-input');
    newCaseInput.type = 'text';
    newCaseInput.placeholder = 'New case name…';
    const createCaseBtn = el('button', 'xr-portal__btn xr-portal__btn--ghost', '+ New case');
    createCaseBtn.type = 'button';
    caseGroup.appendChild(caseSelect);
    caseGroup.appendChild(addCaseBtn);
    caseGroup.appendChild(newCaseInput);
    caseGroup.appendChild(createCaseBtn);
    primaryRow.appendChild(caseGroup);

    actionBar.appendChild(primaryRow);
    retrievePane.appendChild(actionBar);

    const caseFeedback = el('div', 'xr-rag__case-feedback');
    caseFeedback.hidden = true;
    retrievePane.appendChild(caseFeedback);

    // ---- Grounded Synthesis Answer Host ----
    const answerHost = el('section', 'xr-rag__answer');
    answerHost.hidden = true;
    retrievePane.appendChild(answerHost);

    // ---- Retrieved Passages Host ----
    const resultsHost = el('ol', 'xr-rag__results');
    retrievePane.appendChild(resultsHost);

    // ---- Helpers ----
    function setStatus(text, isError = false) {
        if (!text) { statusMsg.hidden = true; statusMsg.textContent = ''; return; }
        statusMsg.hidden = false;
        statusMsg.className = isError ? 'xr-rag__status xr-rag__status--err' : 'xr-rag__status';
        statusMsg.textContent = text;
    }

    function activeEmbedProviderObj() {
        const list = (vstate.config && vstate.config.embeddingProviders) || [];
        return list.find((p) => p.id === vstate.embedProvider) || null;
    }

    function selectedHits() {
        return vstate.results.filter((r) => r && r.chunk && vstate.selectedIds.has(r.chunk.chunkId));
    }

    function uniqueSelectedUrls() {
        const urls = [];
        const seen = new Set();
        for (const r of selectedHits()) {
            const u = r.chunk.url;
            if (!u || seen.has(u)) continue;
            seen.add(u);
            urls.push(u);
        }
        return urls;
    }

    function refreshSelectionUi() {
        const hits = selectedHits();
        const urls = uniqueSelectedUrls();
        selInfo.textContent = `${hits.length} of ${vstate.results.length} passages selected · ${urls.length} unique source${urls.length === 1 ? '' : 's'}`;
        const llmReady = !!(vstate.config && vstate.config.llmReady);
        synthBtn.disabled = vstate.synthInFlight || hits.length === 0 || !llmReady;
        synthBtn.title = !llmReady
            ? 'Enable LLM assist and save an Anthropic, OpenAI, or Gemini API key in Settings → Advanced'
            : `Synthesize grounded answer from ${Math.min(hits.length, MAX_RAG_PASSAGES)} selected passages (${vstate.config.llmModel || 'configured model'})`;
        addCaseBtn.disabled = urls.length === 0 || !caseSelect.value;
        addCaseBtn.textContent = urls.length ? `Add ${urls.length} source${urls.length === 1 ? '' : 's'} to case` : 'Add sources to case';
        createCaseBtn.disabled = urls.length === 0 || !newCaseInput.value.trim();
    }

    function populateCaseSelect() {
        const prev = caseSelect.value || targetCaseId;
        clear(caseSelect);
        caseSelect.appendChild(new Option(vstate.cases.length ? 'Select case…' : 'No cases yet', ''));
        for (const c of vstate.cases) {
            const opt = new Option(c.name || c.id, c.id);
            if (c.id === prev) opt.selected = true;
            caseSelect.appendChild(opt);
        }
        refreshSelectionUi();
    }

    function populateEntityFilter() {
        const prev = entitySelect.value;
        clear(entitySelect);
        entitySelect.appendChild(new Option('All entities', ''));
        const ents = Object.values(vstate.entitiesById || {})
            .filter((e) => e && e.id && e.name && (!e.canonical_id || e.canonical_id === e.id))
            .sort((a, b) => String(a.name).localeCompare(String(b.name)));
        for (const e of ents) {
            const opt = new Option(`${e.name} (${e.type || 'entity'})`, e.id);
            if (e.id === prev) opt.selected = true;
            entitySelect.appendChild(opt);
        }
    }

    async function refreshStats() {
        const prov = activeEmbedProviderObj();
        const modelKey = prov ? prov.embedModel : '';
        const stats = await getRagIndexStats(modelKey);
        const bk = stats.byKind || {};
        const pieces = [
            `${(bk.article || 0) + (bk.transcript || 0)} sources`,
            `${bk.claim || 0} claims`
        ];
        if ((bk.quote || 0) > 0) pieces.push(`${bk.quote} quotes`);
        if ((bk.question || 0) > 0) pieces.push(`${bk.question} questions`);
        if ((bk.datapoint || 0) > 0) pieces.push(`${bk.datapoint} data-pt sets`);
        if ((bk.definition || 0) > 0) pieces.push(`${bk.definition} def sets`);
        const judgments = (bk.verdict || 0) + (bk.integrity || 0) + (bk.forensic || 0);
        if (judgments > 0) pieces.push(`${judgments} judgments`);
        if ((bk.entity || 0) > 0) pieces.push(`${bk.entity} entities`);
        if ((bk.brief || 0) > 0) pieces.push(`${bk.brief} briefs`);
        if ((bk.comment || 0) > 0) pieces.push(`${bk.comment} comment threads`);
        if ((bk.note || 0) > 0) pieces.push(`${bk.note} notes`);
        pieces.push(`${stats.chunkCount} chunks`);
        if (prov && prov.available) {
            pieces.push(`Vectors (${prov.id}): ${stats.vectorCount}/${stats.chunkCount}`);
            const missing = Math.max(0, stats.chunkCount - stats.vectorCount);
            embedBtn.hidden = missing === 0;
            embedBtn.textContent = `⚡ Embed ${missing} missing`;
            embedBtn.disabled = vstate.embeddingInFlight;
        } else {
            pieces.push('Vectors: off (BM25 lexical mode)');
            embedBtn.hidden = true;
        }
        statsText.textContent = `Index: ${pieces.join(' · ')}`;
        return stats;
    }

    async function loadSourcesAndSync() {
        syncBtn.disabled = true;
        try {
            const [
                articleSummaries, articleKeys, claims, quotes, questions, extractions, notes, entities,
                entityPages, propositions, verdicts, integrityFindings,
                forensicFindings, caseBriefs, evidenceLinks
            ] = await Promise.all([
                listArticleSummaries().catch(() => []),
                listArticleKeys().catch(() => []),
                ClaimModel.getAll().catch(() => ({})),
                QuoteModel.getAll().catch(() => ({})),
                QuestionModel.getAll().catch(() => ({})),
                listArticleExtractions().catch(() => []),
                PageNotes.list().catch(() => []),
                EntityModel.getAll().catch(() => ({})),
                listEntityPages().catch(() => []),
                TruthAdjudicationModel.list().catch(() => []),
                VerdictModel.list().catch(() => []),
                IntegrityModel.list().catch(() => []),
                ForensicModel.getAll().catch(() => ({})),
                listCaseBriefs().catch(() => []),
                EvidenceLinker.getAll().catch(() => ({}))
            ]);
            vstate.articles = articleSummaries || [];
            vstate.entitiesById = entities || {};
            vstate.evidenceLinks = Object.values(evidenceLinks || {});
            vstate.articlesByUrl = new Map();
            for (const rec of vstate.articles) {
                if (rec && rec.url) vstate.articlesByUrl.set(Utils.normalizeUrl(rec.url), rec);
            }
            const states = await readCaseStates();
            vstate.cases = Object.values(vstate.entitiesById)
                .filter((e) => e && e.type === 'case' && !e.canonical_id && !inactive(states, e.id))
                .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
            populateCaseSelect();
            populateEntityFilter();

            const syncRes = await syncRagIndex({
                articleSummaries: vstate.articles,
                articleKeys,
                getArticleByKey: getArticleByHash,
                claims,
                quotes,
                questions,
                extractions,
                notes,
                entitiesById: vstate.entitiesById,
                entityPages,
                propositions,
                verdicts,
                integrityFindings,
                forensicFindings,
                caseBriefs
            });
            vstate.chunks = await listAllRagChunks();
            await refreshStats();
            return syncRes;
        } catch (err) {
            Utils.error('RAG index sync failed', err);
            setStatus(`Index sync failed: ${(err && err.message) || err}`, true);
            return null;
        } finally {
            syncBtn.disabled = false;
        }
    }

    async function embedMissingChunks() {
        const prov = activeEmbedProviderObj();
        if (!prov || !prov.available) {
            setStatus('No embedding provider configured. Add an OpenAI, Gemini, or LM Studio key/URL in Settings → Advanced.', true);
            return;
        }
        vstate.embeddingInFlight = true;
        vstate.cancelEmbed = false;
        embedBtn.disabled = true;
        stopEmbedBtn.hidden = false;
        progressLine.hidden = false;

        try {
            if (vstate.chunks.length === 0) vstate.chunks = await listAllRagChunks();
            const fingerprints = await loadVectorFingerprintsForModel(prov.embedModel);
            const missing = vstate.chunks.filter((c) => fingerprints.get(c.chunkId) !== c.fingerprint);
            if (missing.length === 0) {
                progressLine.textContent = `All ${vstate.chunks.length} chunks already have up-to-date ${prov.id} vectors.`;
                await refreshStats();
                return;
            }
            const batchSize = Math.min(EMBED_BATCH_LIMIT, prov.batchSize || 32);
            let done = 0;
            for (let i = 0; i < missing.length; i += batchSize) {
                if (vstate.cancelEmbed || !isShown(root)) break;
                const batch = missing.slice(i, i + batchSize);
                progressLine.textContent = `Embedding ${done}/${missing.length} chunks via ${prov.label}…`;
                const texts = batch.map((c) => {
                    const ms = c.publishedAt ? (c.publishedAt < 1e12 ? c.publishedAt * 1000 : c.publishedAt) : 0;
                    const yr = ms ? new Date(ms).getUTCFullYear() : 0;
                    return cleanChunkForEmbedding(c.text, {
                        title: c.title,
                        heading: c.heading,
                        speaker: c.speaker,
                        sourceType: c.sourceType,
                        beats: c.beats,
                        publishedYear: (yr >= 1900 && yr <= 2100) ? String(yr) : '',
                        entityNames: c.entityNames,
                        contextHeader: c.contextHeader
                    });
                });
                const resp = await sendMessage({
                    type: 'xray:rag:embed',
                    provider: prov.id,
                    task: 'document',
                    texts
                });
                if (!resp || !resp.ok || !Array.isArray(resp.vectors)) {
                    setStatus((resp && resp.error) || `Embedding batch failed (${prov.id}).`, true);
                    break;
                }
                const rows = batch.map((c, idx) => ({
                    chunkId: c.chunkId,
                    docId: c.docId,
                    embedModel: resp.embedModel || prov.embedModel,
                    provider: prov.id,
                    dims: resp.dims || resp.vectors[idx].length,
                    vector: new Float32Array(resp.vectors[idx]),
                    fingerprint: c.fingerprint
                }));
                await putRagVectors(rows);
                done += batch.length;
                progressLine.textContent = `Embedded ${done}/${missing.length} chunks via ${prov.label}.`;
                await refreshStats();
            }
            if (vstate.cancelEmbed) {
                progressLine.textContent = `Embedding paused at ${done}/${missing.length} chunks (progress saved locally).`;
            }
        } catch (err) {
            Utils.error('RAG embedding failed', err);
            setStatus(`Embedding error: ${(err && err.message) || err}`, true);
        } finally {
            vstate.embeddingInFlight = false;
            stopEmbedBtn.hidden = true;
            await refreshStats();
        }
    }

    function jumpToCitation(num) {
        const card = vstate.cardElsByNum.get(num);
        if (!card) return;
        card.scrollIntoView({ behavior: 'smooth', block: 'center' });
        card.classList.add('xr-rag__card--flash');
        setTimeout(() => card.classList.remove('xr-rag__card--flash'), 1600);
    }

    function renderResultsList() {
        clear(resultsHost);
        vstate.cardElsByNum.clear();
        if (vstate.results.length === 0) {
            actionBar.hidden = true;
            if (vstate.lastQuery) {
                resultsHost.appendChild(el('li', 'xr-rag__empty', 'No matching passages found in your local archive.'));
            }
            return;
        }
        actionBar.hidden = false;
        refreshSelectionUi();

        vstate.results.forEach((hit, idx) => {
            const c = hit.chunk;
            const num = idx + 1;
            const li = el('li', 'xr-rag__card');
            if (vstate.selectedIds.has(c.chunkId)) li.classList.add('xr-rag__card--selected');
            vstate.cardElsByNum.set(num, li);

            const head = el('div', 'xr-rag__card-head');
            const cb = el('input', 'xr-rag__card-cb');
            cb.type = 'checkbox';
            cb.checked = vstate.selectedIds.has(c.chunkId);
            cb.addEventListener('change', () => {
                if (cb.checked) vstate.selectedIds.add(c.chunkId);
                else vstate.selectedIds.delete(c.chunkId);
                li.classList.toggle('xr-rag__card--selected', cb.checked);
                refreshSelectionUi();
            });
            head.appendChild(cb);
            head.appendChild(el('span', 'xr-rag__num', `[${num}]`));
            head.appendChild(el('span', `xr-rag__kind xr-rag__kind--${c.kind}`, KIND_LABELS[c.kind] || c.kind));

            const titleEl = el('span', 'xr-rag__card-title', c.title || c.url || '(untitled)');
            titleEl.title = c.url || '';
            head.appendChild(titleEl);

            if (Number.isFinite(c.startSec)) {
                const startTxt = formatTimestampSec(c.startSec);
                const endTxt = Number.isFinite(c.endSec) && c.endSec > c.startSec
                    ? `–${formatTimestampSec(c.endSec)}` : '';
                const tsBadge = el('span', 'xr-rag__ts', `▶ ${startTxt}${endTxt}`);
                tsBadge.title = c.hasMedia ? 'Video/audio timestamp (Blossom archive available)' : 'Transcript timestamp';
                head.appendChild(tsBadge);
            }
            if (c.hasMedia) {
                head.appendChild(el('span', 'xr-rag__blossom-chip', '📦 media'));
            }

            if (c.url) {
                const openBtn = el('button', 'xr-portal__btn xr-portal__btn--ghost xr-rag__open-btn', 'Open in Reader');
                openBtn.type = 'button';
                openBtn.addEventListener('click', async () => {
                    openBtn.disabled = true;
                    const res = await openArchivedInReader(c.url);
                    openBtn.disabled = false;
                    if (!res.ok) setStatus(res.error || 'Could not open archived copy in Reader.', true);
                });
                head.appendChild(openBtn);
            }
            li.appendChild(head);

            // Meta + transparent retrieval provenance chips
            const metaRow = el('div', 'xr-rag__card-meta');
            const sourceBits = [c.author, c.publication || hostOf(c.url), c.heading, c.speaker ? `Speaker: ${c.speaker}` : ''].filter(Boolean);
            if (sourceBits.length) metaRow.appendChild(el('span', 'xr-rag__meta-src', sourceBits.join(' · ')));

            const signals = el('span', 'xr-rag__signals');
            if (c.sourceType) {
                signals.appendChild(el('span', 'xr-rag__sig xr-rag__sig--src', SOURCE_TYPE_LABELS[c.sourceType] || c.sourceType));
            }
            if (hit.graphCompanion) {
                const reasonLabel = hit.graphReason === 'primary-source'
                    ? `📎 Primary source cited by ${hit.graphSourceTitle || 'hit'}`
                    : `⚡ Graph (${hit.graphReason}) of ${hit.graphSourceTitle || 'claim'}`;
                signals.appendChild(el('span', 'xr-rag__sig xr-rag__sig--graph', reasonLabel));
            }
            if (hit.bm25Rank) signals.appendChild(el('span', 'xr-rag__sig', `BM25 #${hit.bm25Rank}`));
            if (hit.vectorRank) {
                signals.appendChild(el('span', 'xr-rag__sig xr-rag__sig--vec', `Vec ${hit.vectorScore.toFixed(2)} (#${hit.vectorRank})`));
            }
            if (hit.jevRelevance) {
                signals.appendChild(el('span', `xr-rag__sig xr-rag__sig--jev-${hit.jevRelevance}`,
                    JEV_BADGE_LABELS[hit.jevRelevance] || `Jev: ${hit.jevRelevance}`));
            }
            if (hit.matchedEntities && hit.matchedEntities.length) {
                signals.appendChild(el('span', 'xr-rag__sig xr-rag__sig--ent', `Entity: ${hit.matchedEntities.slice(0, 2).join(', ')}`));
            }
            if (Array.isArray(hit.graphRelations) && hit.graphRelations.length > 0 && !hit.graphCompanion) {
                const rels = [...new Set(hit.graphRelations.map((r) => r.relationship))].slice(0, 2).join(', ');
                signals.appendChild(el('span', 'xr-rag__sig xr-rag__sig--graph', `⚡ 30055: ${rels}`));
            }
            if (Array.isArray(hit.primarySources) && hit.primarySources.length > 0) {
                signals.appendChild(el('span', 'xr-rag__sig xr-rag__sig--primary',
                    `📎 ${hit.primarySources.length} primary source${hit.primarySources.length === 1 ? '' : 's'} archived`));
            }
            metaRow.appendChild(signals);
            li.appendChild(metaRow);

            // Highlighted excerpt (safe text nodes + <mark>, zero innerHTML)
            const body = el('p', 'xr-rag__excerpt');
            const segs = buildHighlightSegments(c.text, hit.matchedTerms || [], 460);
            for (const s of segs) {
                if (s.hit) body.appendChild(el('mark', 'xr-rag__mark', s.text));
                else body.appendChild(document.createTextNode(s.text));
            }
            li.appendChild(body);
            resultsHost.appendChild(li);
        });
    }

    async function runRetrieve() {
        const query = queryInput.value.trim();
        if (!query) {
            setStatus('Enter a query or topic to search your archive.');
            return;
        }
        vstate.lastQuery = query;
        answerHost.hidden = true;
        caseFeedback.hidden = true;
        searchBtn.disabled = true;
        setStatus('Searching local archive…');

        try {
            if (vstate.chunks.length === 0) {
                await loadSourcesAndSync();
            }
            if (vstate.chunks.length === 0) {
                vstate.results = [];
                renderResultsList();
                setStatus('Your local archive has no indexed articles, transcripts, or claims yet.');
                return;
            }

            const exp = expandQueryWithEntities(query, vstate.entitiesById);
            const bm25Hits = rankByBm25(query, vstate.chunks, {
                entityBoostIds: exp.matchedEntityIds,
                extraTerms: exp.extraTerms
            });

            let vectorHits = [];
            let vectorNote = '';
            const prov = activeEmbedProviderObj();
            if (vstate.useVectors && prov && prov.available) {
                const stats = await getRagIndexStats(prov.embedModel);
                if (stats.vectorCount > 0) {
                    setStatus(`Embedding query via ${prov.id}…`);
                    const qResp = await sendMessage({
                        type: 'xray:rag:embed',
                        provider: prov.id,
                        task: 'query',
                        texts: [query]
                    });
                    if (qResp && qResp.ok && Array.isArray(qResp.vectors) && qResp.vectors[0]) {
                        const chunksById = new Map(vstate.chunks.map((c) => [c.chunkId, c]));
                        const ranked = await rankVectorsFromStore(
                            qResp.vectors[0],
                            prov.embedModel,
                            chunksById,
                            { limit: Math.max(200, vstate.limit * 4) }
                        );
                        vectorHits = ranked.hits;
                        vectorNote = ` + ${prov.id} vectors (${ranked.vectorCount}/${vstate.chunks.length} chunks)`;
                    } else {
                        vectorNote = ` (vector fallback: ${(qResp && qResp.error) || 'unavailable'})`;
                    }
                } else {
                    vectorNote = ' (no vectors embedded yet — click "Embed missing" for semantic recall)';
                }
            }

            let fused = fuseHybridResults({ bm25Hits, vectorHits });
            const kinds = vstate.kindFilter === 'all' ? null : new Set([vstate.kindFilter]);
            const fromYr = Number(vstate.yearFrom);
            const toYr = Number(vstate.yearTo);
            const dateFrom = (Number.isInteger(fromYr) && fromYr >= 1900 && fromYr <= 2100) ? Date.UTC(fromYr, 0, 1) : null;
            const dateTo = (Number.isInteger(toYr) && toYr >= 1900 && toYr <= 2100) ? Date.UTC(toYr, 11, 31, 23, 59, 59) : null;
            let selected = selectDiverseHits(fused, {
                limit: Math.max(vstate.limit, JEV_RERANK_MAX_CANDIDATES),
                maxPerDoc: 4,
                kinds,
                entityId: vstate.entityFilter || null,
                sourceType: vstate.sourceTypeFilter || null,
                beat: vstate.beatFilter || null,
                dateFrom,
                dateTo
            });

            let jevNote = '';
            if (vstate.useJevRerank && vstate.config && vstate.config.jevReady && selected.length > 0) {
                setStatus(`Reranking top ${Math.min(selected.length, JEV_RERANK_MAX_CANDIDATES)} hits with TypeSafe Jev (J.7)…`);
                const rerankResp = await sendMessage({
                    type: 'xray:rag:rerank',
                    query,
                    candidates: selected.slice(0, JEV_RERANK_MAX_CANDIDATES).map((h) => ({
                        chunkId: h.chunk.chunkId,
                        kind: h.chunk.kind,
                        title: h.chunk.title,
                        heading: h.chunk.heading,
                        speaker: h.chunk.speaker,
                        text: h.chunk.text
                    }))
                });
                if (rerankResp && rerankResp.ok && rerankResp.judgments) {
                    selected = applyJevRerank(selected, rerankResp.judgments);
                    jevNote = ` + Jev rerank (${rerankResp.model || 'jev'})`;
                } else {
                    jevNote = ` (Jev rerank skipped: ${(rerankResp && rerankResp.error) || 'error'})`;
                }
            }

            let trimmed = selected.slice(0, vstate.limit);
            let graphNote = '';
            if (vstate.expandGraph && trimmed.length > 0) {
                const beforeCount = trimmed.length;
                trimmed = expandHitsWithGraph(trimmed, {
                    allChunks: vstate.chunks,
                    evidenceLinks: vstate.evidenceLinks,
                    articlesByUrl: vstate.articlesByUrl,
                    maxCompanions: 6
                });
                const addedCompanions = trimmed.length - beforeCount;
                if (addedCompanions > 0) {
                    graphNote = ` + ${addedCompanions} graph companion${addedCompanions === 1 ? '' : 's'}`;
                }
            }

            vstate.results = trimmed;
            vstate.selectedIds = new Set(
                vstate.results
                    .filter((r) => r.jevRelevance !== 'unrelated')
                    .slice(0, Math.min(18, vstate.results.length))
                    .map((r) => r.chunk.chunkId)
            );
            renderResultsList();
            setStatus(`Found ${vstate.results.length} passage${vstate.results.length === 1 ? '' : 's'} via BM25${vectorNote}${jevNote}${graphNote}.`);
        } catch (err) {
            Utils.error('RAG retrieval failed', err);
            setStatus(`Retrieval failed: ${(err && err.message) || err}`, true);
        } finally {
            searchBtn.disabled = false;
        }
    }

    async function runGroundedSynthesis() {
        const hits = selectedHits().slice(0, MAX_RAG_PASSAGES);
        if (hits.length === 0) return;

        vstate.synthInFlight = true;
        refreshSelectionUi();
        answerHost.hidden = false;
        clear(answerHost);
        const runStatus = el('div', 'xr-rag__synth-status', `Synthesizing grounded answer from ${hits.length} passages…`);
        answerHost.appendChild(runStatus);

        const passages = hits.map((h) => ({
            chunkId: h.chunk.chunkId,
            kind: h.chunk.kind,
            sourceType: h.chunk.sourceType || '',
            publishedAt: h.chunk.publishedAt || 0,
            title: h.chunk.title,
            author: h.chunk.author,
            publication: h.chunk.publication,
            heading: h.chunk.heading,
            speaker: h.chunk.speaker,
            startSec: h.chunk.startSec,
            endSec: h.chunk.endSec,
            url: h.chunk.url,
            graphReason: h.graphReason || '',
            graphRelations: h.graphRelations || [],
            text: h.chunk.text
        }));
        const request = { query: vstate.lastQuery, passages };

        const startedAt = Date.now();
        try {
            const jobOut = await runLlmJob({
                sendMessage,
                pass: 'rag-answer',
                request,
                scopeKey: llmJobScopeKey('rag', RAG_PROMPT_VERSION, await llmJobRequestHash(request)),
                onStatus: (st) => {
                    const sec = jobElapsedSeconds(st, startedAt);
                    runStatus.textContent = `Synthesizing grounded answer (${hits.length} passages · ${sec}s)…`;
                }
            });

            if (!jobOut || !jobOut.ok) {
                const msg = jobFailureNote(jobOut, 'RAG synthesis', 'Synthesize grounded answer makes a new model call, billed again.');
                clear(answerHost);
                answerHost.appendChild(el('div', 'xr-rag__status xr-rag__status--err', msg));
                return;
            }

            const rawResult = jobOut.result || {};
            if (!rawResult.ok) {
                if (jobOut.jobId) await ackLlmJob(sendMessage, jobOut.jobId);
                clear(answerHost);
                answerHost.appendChild(el('div', 'xr-rag__status xr-rag__status--err', rawResult.error || 'Synthesis failed.'));
                return;
            }

            const grounded = validateAndGroundRagAnswer(rawResult.answerInput, passages);
            if (isShown(root) && jobOut.jobId) {
                await ackLlmJob(sendMessage, jobOut.jobId);
            }
            if (!grounded.ok) {
                clear(answerHost);
                answerHost.appendChild(el('div', 'xr-rag__status xr-rag__status--err', grounded.error));
                return;
            }

            // Build lookup from selected passage index (1..K) to display card number
            const numByChunkId = new Map();
            vstate.results.forEach((r, i) => numByChunkId.set(r.chunk.chunkId, i + 1));
            const jumpFromAnswerCite = (ansNum) => {
                const p = passages[ansNum - 1];
                if (!p) return;
                const displayNum = numByChunkId.get(p.chunkId) || ansNum;
                jumpToCitation(displayNum);
            };

            const ans = grounded.answer;
            clear(answerHost);

            const ansHead = el('div', 'xr-rag__ans-head');
            ansHead.appendChild(el('h3', 'xr-rag__ans-title', 'Grounded Synthesis'));
            const modelPill = el('span', 'xr-rag__sig', `${rawResult.model || 'LLM'} · ${passages.length} passages`);
            ansHead.appendChild(modelPill);
            const copyBtn = el('button', 'xr-portal__btn xr-portal__btn--ghost', 'Copy Markdown');
            copyBtn.type = 'button';
            copyBtn.addEventListener('click', async () => {
                try {
                    await navigator.clipboard.writeText(answerToMarkdownExport(vstate.lastQuery, ans, passages));
                    copyBtn.textContent = 'Copied!';
                    setTimeout(() => { copyBtn.textContent = 'Copy Markdown'; }, 1500);
                } catch (_) {
                    copyBtn.textContent = 'Copy failed';
                }
            });
            ansHead.appendChild(copyBtn);
            answerHost.appendChild(ansHead);

            if (grounded.stats.ungroundedQuotesDropped > 0 || grounded.stats.invalidCitationsDropped > 0) {
                const notes = [];
                if (grounded.stats.ungroundedQuotesDropped) {
                    notes.push(`${grounded.stats.ungroundedQuotesDropped} ungrounded quote(s) removed`);
                }
                if (grounded.stats.invalidCitationsDropped) {
                    notes.push(`${grounded.stats.invalidCitationsDropped} out-of-range citation(s) removed`);
                }
                answerHost.appendChild(el('div', 'xr-rag__grounding-note', `Grounding check: ${notes.join(' · ')}.`));
            }

            const bodyWrap = el('div', 'xr-rag__ans-body');
            renderMarkdownAnswer(bodyWrap, ans.answer_markdown, jumpFromAnswerCite);
            answerHost.appendChild(bodyWrap);

            if (ans.key_findings.length > 0) {
                answerHost.appendChild(el('h4', 'xr-rag__subhead', `Key Findings (${ans.key_findings.length})`));
                const ul = el('ul', 'xr-rag__findings');
                for (const f of ans.key_findings) {
                    const li = el('li', 'xr-rag__finding');
                    li.appendChild(el('span', null, f.statement + ' '));
                    for (const n of f.citations) {
                        const btn = el('button', 'xr-rag__cite-btn', `[${n}]`);
                        btn.type = 'button';
                        btn.addEventListener('click', () => jumpFromAnswerCite(n));
                        li.appendChild(btn);
                    }
                    if (f.quote) {
                        li.appendChild(el('blockquote', 'xr-rag__quote', `"${f.quote}"`));
                    }
                    ul.appendChild(li);
                }
                answerHost.appendChild(ul);
            }

            if (ans.contradictions_or_tensions.length > 0) {
                answerHost.appendChild(el('h4', 'xr-rag__subhead', `Contradictions & Tensions (${ans.contradictions_or_tensions.length})`));
                const ul = el('ul', 'xr-rag__tensions');
                for (const t of ans.contradictions_or_tensions) {
                    const li = el('li', 'xr-rag__tension');
                    li.appendChild(el('span', null, t.summary + ' '));
                    for (const n of t.side_a_citations) {
                        const b = el('button', 'xr-rag__cite-btn', `[${n}]`);
                        b.type = 'button';
                        b.addEventListener('click', () => jumpFromAnswerCite(n));
                        li.appendChild(b);
                    }
                    if (t.side_a_citations.length && t.side_b_citations.length) {
                        li.appendChild(el('span', 'xr-rag__vs', ' vs '));
                    }
                    for (const n of t.side_b_citations) {
                        const b = el('button', 'xr-rag__cite-btn', `[${n}]`);
                        b.type = 'button';
                        b.addEventListener('click', () => jumpFromAnswerCite(n));
                        li.appendChild(b);
                    }
                    ul.appendChild(li);
                }
                answerHost.appendChild(ul);
            }

            if (ans.gaps_and_followups.length > 0) {
                answerHost.appendChild(el('h4', 'xr-rag__subhead', 'Gaps & Follow-ups'));
                const ul = el('ul', 'xr-rag__gaps');
                for (const g of ans.gaps_and_followups) {
                    ul.appendChild(el('li', null, g));
                }
                answerHost.appendChild(ul);
            }
        } catch (err) {
            Utils.error('RAG synthesis failed', err);
            clear(answerHost);
            answerHost.appendChild(el('div', 'xr-rag__status xr-rag__status--err',
                `Synthesis failed: ${(err && err.message) || err}`));
        } finally {
            vstate.synthInFlight = false;
            refreshSelectionUi();
        }
    }

    function showCaseResult(message, casePubkey) {
        clear(caseFeedback);
        caseFeedback.hidden = false;
        caseFeedback.appendChild(el('span', null, message));
        if (casePubkey && callbacks.onOpenCase) {
            const openBtn = el('button', 'xr-portal__btn xr-portal__btn--ghost', 'Open case →');
            openBtn.type = 'button';
            openBtn.addEventListener('click', () => callbacks.onOpenCase(casePubkey));
            caseFeedback.appendChild(openBtn);
        }
    }

    // ---- Wire interactive events ----
    syncBtn.addEventListener('click', async () => {
        const res = await loadSourcesAndSync();
        if (res) {
            setStatus(`Index synced: ${res.totalDocs} docs (${res.updatedDocs} updated, ${res.skippedDocs} unchanged, ${res.removedDocs} pruned).`);
        }
    });
    embedBtn.addEventListener('click', () => { embedMissingChunks(); });
    stopEmbedBtn.addEventListener('click', () => { vstate.cancelEmbed = true; });
    searchForm.addEventListener('submit', (e) => { e.preventDefault(); runRetrieve(); });

    useVecCb.addEventListener('change', () => { vstate.useVectors = useVecCb.checked; });
    providerSelect.addEventListener('change', async () => {
        vstate.embedProvider = providerSelect.value;
        await refreshStats();
    });
    useJevCb.addEventListener('change', () => { vstate.useJevRerank = useJevCb.checked; });
    kindSelect.addEventListener('change', () => {
        vstate.kindFilter = kindSelect.value;
        if (vstate.lastQuery) runRetrieve();
    });
    limitSelect.addEventListener('change', () => {
        vstate.limit = Number(limitSelect.value) || 20;
        if (vstate.lastQuery) runRetrieve();
    });
    graphExpandCb.addEventListener('change', () => {
        vstate.expandGraph = graphExpandCb.checked;
        if (vstate.lastQuery) runRetrieve();
    });
    sourceTypeSelect.addEventListener('change', () => {
        vstate.sourceTypeFilter = sourceTypeSelect.value;
        if (vstate.lastQuery) runRetrieve();
    });
    beatSelect.addEventListener('change', () => {
        vstate.beatFilter = beatSelect.value;
        if (vstate.lastQuery) runRetrieve();
    });
    entitySelect.addEventListener('change', () => {
        vstate.entityFilter = entitySelect.value;
        if (vstate.lastQuery) runRetrieve();
    });
    yearFromInput.addEventListener('change', () => {
        vstate.yearFrom = yearFromInput.value.trim();
        if (vstate.lastQuery) runRetrieve();
    });
    yearToInput.addEventListener('change', () => {
        vstate.yearTo = yearToInput.value.trim();
        if (vstate.lastQuery) runRetrieve();
    });

    selAllBtn.addEventListener('click', () => {
        vstate.selectedIds = new Set(vstate.results.map((r) => r.chunk.chunkId));
        renderResultsList();
    });
    selNoneBtn.addEventListener('click', () => {
        vstate.selectedIds.clear();
        renderResultsList();
    });

    synthBtn.addEventListener('click', () => { runGroundedSynthesis(); });
    caseSelect.addEventListener('change', () => { refreshSelectionUi(); });
    newCaseInput.addEventListener('input', () => { refreshSelectionUi(); });

    addCaseBtn.addEventListener('click', async () => {
        const caseId = caseSelect.value;
        const urls = uniqueSelectedUrls();
        if (!caseId || urls.length === 0) return;
        addCaseBtn.disabled = true;
        try {
            const res = await addArticlesToCase(caseId, urls);
            const cEnt = vstate.entitiesById[caseId];
            showCaseResult(
                `Added ${res.added.length} source(s) to "${(cEnt && cEnt.name) || caseId}"`
                + (res.skipped.length ? ` (${res.skipped.length} already in case)` : '') + '.',
                cEnt && cEnt.pubkey
            );
            if (callbacks.onReloadCase) callbacks.onReloadCase();
        } catch (err) {
            setStatus(`Add to case failed: ${(err && err.message) || err}`, true);
        } finally {
            refreshSelectionUi();
        }
    });

    createCaseBtn.addEventListener('click', async () => {
        const name = newCaseInput.value.trim();
        const urls = uniqueSelectedUrls();
        if (!name || urls.length === 0) return;
        createCaseBtn.disabled = true;
        try {
            const created = await EntityModel.create({
                name,
                type: 'case',
                description: vstate.lastQuery ? `Assembled via Ask / Retrieve: "${vstate.lastQuery}"` : ''
            });
            const res = await addArticlesToCase(created.id, urls);
            newCaseInput.value = '';
            vstate.entitiesById[created.id] = created;
            vstate.cases.push(created);
            vstate.cases.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
            populateCaseSelect();
            caseSelect.value = created.id;
            showCaseResult(`Created case "${created.name}" with ${res.added.length} source(s).`, created.pubkey);
            if (callbacks.onSyncComplete) callbacks.onSyncComplete();
        } catch (err) {
            setStatus(`Create case failed: ${(err && err.message) || err}`, true);
        } finally {
            refreshSelectionUi();
        }
    });

    // ---- Initial boot: load SW config + sync local index ----
    const cfg = await sendMessage({ type: 'xray:rag:config' });
    vstate.config = (cfg && cfg.ok) ? cfg : {
        embeddingProviders: [],
        defaultEmbeddingProvider: null,
        jevReady: false,
        llmReady: false
    };

    clear(providerSelect);
    const providers = vstate.config.embeddingProviders || [];
    const readyProviders = providers.filter((p) => p.available);
    if (readyProviders.length === 0) {
        providerSelect.appendChild(new Option('None configured (BM25 only)', ''));
        providerSelect.disabled = true;
        useVecCb.checked = false;
        useVecCb.disabled = true;
        vstate.useVectors = false;
        vstate.embedProvider = '';
    } else {
        for (const p of providers) {
            const opt = new Option(p.available ? p.label : `${p.label} (no key)`, p.id);
            opt.disabled = !p.available;
            providerSelect.appendChild(opt);
        }
        vstate.embedProvider = vstate.config.defaultEmbeddingProvider || readyProviders[0].id;
        providerSelect.value = vstate.embedProvider;
        useVecCb.checked = true;
        vstate.useVectors = true;
    }

    useJevCb.disabled = !vstate.config.jevReady;
    useJevCb.checked = !!vstate.config.jevReady;
    vstate.useJevRerank = !!vstate.config.jevReady;
    jevLabel.title = vstate.config.jevReady
        ? `Rerank top retrieved hits via TypeSafe Jev (${vstate.config.jevModel})`
        : 'Enable TypeSafe Jev and add your API key in Settings → Advanced to unlock semantic reranking';

    async function enrichChunksWithLmStudio() {
        const lmProv = ((vstate.config && vstate.config.embeddingProviders) || []).find((p) => p.id === 'lmstudio');
        if (!lmProv || !lmProv.available) {
            setStatus('Configure a loopback LM Studio URL in Settings → Advanced first.', true);
            return;
        }
        const targets = vstate.chunks.filter((c) => (c.kind === 'article' || c.kind === 'transcript') && !c.contextHeader);
        if (targets.length === 0) {
            setStatus('All article/transcript chunks already have contextual headers.');
            return;
        }
        enrichCtxBtn.disabled = true;
        progressLine.hidden = false;
        let enrichedTotal = 0;
        try {
            const byDoc = new Map();
            for (const c of targets) {
                if (!byDoc.has(c.docId)) byDoc.set(c.docId, []);
                byDoc.get(c.docId).push(c);
            }
            for (const [, docChunks] of byDoc) {
                if (!isShown(root)) break;
                const docSummary = docChunks[0].text.slice(0, 700);
                for (let i = 0; i < docChunks.length; i += CONTEXT_ENRICH_MAX_CHUNKS) {
                    const batch = docChunks.slice(i, i + CONTEXT_ENRICH_MAX_CHUNKS);
                    progressLine.textContent = `Contextualizing ${enrichedTotal}/${targets.length} chunks via LM Studio…`;
                    const resp = await sendMessage({
                        type: 'xray:rag:detect',
                        mode: 'context-enrich',
                        docTitle: docChunks[0].title || '',
                        docSummary,
                        chunks: batch.map((c) => ({ chunkId: c.chunkId, heading: c.heading, speaker: c.speaker, text: c.text }))
                    });
                    if (!resp || !resp.ok) {
                        setStatus((resp && resp.error) || 'LM Studio contextual enrichment failed.', true);
                        return;
                    }
                    const n = await updateChunkContextHeaders(resp.headers || {});
                    enrichedTotal += n;
                }
            }
            vstate.chunks = await listAllRagChunks();
            progressLine.textContent = `Contextualized ${enrichedTotal} chunk(s) via local LM Studio. Re-embed if using vectors.`;
            await refreshStats();
        } finally {
            enrichCtxBtn.disabled = false;
        }
    }

    enrichCtxBtn.addEventListener('click', () => { enrichChunksWithLmStudio(); });

    async function switchTab(tab) {
        vstate.activeTab = tab;
        retrievePane.hidden = tab !== 'retrieve';
        quotesPane.hidden = tab !== 'quotes';
        questionsPane.hidden = tab !== 'questions';
        factsPane.hidden = tab !== 'facts';
        tabRetrieveBtn.classList.toggle('xr-rag__tab--active', tab === 'retrieve');
        tabQuotesBtn.classList.toggle('xr-rag__tab--active', tab === 'quotes');
        tabQuestionsBtn.classList.toggle('xr-rag__tab--active', tab === 'questions');
        tabFactsBtn.classList.toggle('xr-rag__tab--active', tab === 'facts');
        const jumpSearch = (q) => {
            queryInput.value = q;
            switchTab('retrieve');
            runRetrieve();
        };
        if (tab === 'quotes') {
            await renderRagQuotesTab(quotesPane, {
                articles: vstate.articles,
                config: vstate.config,
                onQuotesChanged: () => loadSourcesAndSync(),
                onSearchInRag: jumpSearch
            });
        } else if (tab === 'questions') {
            const prov = activeEmbedProviderObj();
            await renderRagQuestionsTab(questionsPane, {
                articles: vstate.articles,
                config: vstate.config,
                embedModel: prov ? prov.embedModel : '',
                onQuestionsChanged: () => loadSourcesAndSync(),
                onSearchInRag: jumpSearch
            });
        } else if (tab === 'facts') {
            await renderRagFactsTab(factsPane, {
                articles: vstate.articles,
                config: vstate.config,
                onEnrichmentsChanged: () => loadSourcesAndSync(),
                onSearchInRag: jumpSearch
            });
        }
    }

    tabRetrieveBtn.addEventListener('click', () => { switchTab('retrieve'); });
    tabQuotesBtn.addEventListener('click', () => { switchTab('quotes'); });
    tabQuestionsBtn.addEventListener('click', () => { switchTab('questions'); });
    tabFactsBtn.addEventListener('click', () => { switchTab('facts'); });

    const lmReady = providers.some((p) => p.id === 'lmstudio' && p.available);
    enrichCtxBtn.hidden = !lmReady;

    await loadSourcesAndSync();
    if (initialQuery) {
        await runRetrieve();
    }
}
