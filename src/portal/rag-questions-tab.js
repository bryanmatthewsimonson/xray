// Portal "❓ Questions / FAQ (30072)" sub-tab inside Ask / Retrieve.
//
// Features:
//   - Toggle between **FAQ Clusters** (auto-grouped via cached RAG dense
//     vectors or lexical Jaccard fallback) and **All Questions**.
//   - Two-stage Jev (`xray:rag:detect` mode='questions') + grounded LLM
//     (`question-extract` job via `xray:llm:job:*`) across articles,
//     diarized transcripts, AND captured YouTube/Substack comments!
//   - Manual quick-add question form preserving verbatim + generalized
//     canonical FAQ form, asker role, and answer status.
//   - One-click "Ask RAG" on any FAQ cluster or question to synthesize a
//     grounded answer from your entire archive.

import { el, clear, isShown } from './dom.js';
import { Utils } from '../shared/utils.js';
import {
    QuestionModel,
    QUESTION_TYPES,
    QUESTION_TYPE_LABELS,
    QUESTION_ASKER_ROLES,
    QUESTION_ASKER_ROLE_LABELS,
    QUESTION_ANSWER_STATUSES,
    QUESTION_ANSWER_STATUS_LABELS
} from '../shared/question-model.js';
import {
    QUESTION_EXTRACT_PROMPT_VERSION,
    extractQuestionCandidates,
    validateAndGroundExtractedQuestions,
    clusterCanonicalQuestions
} from '../shared/rag/question-extract.js';
import { loadVectorsForPrefix } from '../shared/rag/index-store.js';
import { getArticle } from '../shared/archive-cache.js';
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

function formatArticleCommentsText(article) {
    const tree = (article && article.youtube && article.youtube.comments && article.youtube.comments.tree)
        || (article && article.comments && (article.comments.tree || article.comments))
        || null;
    if (!Array.isArray(tree) || tree.length === 0) return '';
    const lines = [];
    const walk = (nodes) => {
        for (const n of nodes || []) {
            if (lines.length >= 60) break;
            if (!n || typeof n !== 'object') continue;
            const txt = String(n.text || n.body || n.content || '').replace(/\s+/g, ' ').trim();
            if (txt.length >= 18) {
                const author = String(n.author || n.authorName || n.handle || 'Commenter').trim();
                lines.push(`${author}: ${txt}`);
            }
            if (Array.isArray(n.replies) && n.replies.length) walk(n.replies);
        }
    };
    walk(tree);
    return lines.join('\n');
}

export async function renderRagQuestionsTab(host, {
    articles = [],
    config = null,
    embedModel = '',
    onQuestionsChanged = null,
    onSearchInRag = null
} = {}) {
    clear(host);
    const root = el('div', 'xr-rag-sub');
    host.appendChild(root);

    const state = {
        questions: [],
        vectorsByChunkId: null,
        viewMode: 'faq', // 'faq' | 'list'
        filterText: '',
        filterType: '',
        filterStatus: '',
        proposals: [],
        proposalArticle: null,
        extractInFlight: false
    };

    // ---- Top extraction & manual-capture toolbar ----
    const extractBox = el('section', 'xr-rag__actions');
    const extractHead = el('div', 'xr-rag__sel-row');
    extractHead.appendChild(el('strong', null, 'Extract Captured Questions & FAQ Forms (kind 30072)'));
    const toggleManualBtn = el('button', 'xr-portal__btn xr-portal__btn--ghost', '+ Manual question');
    toggleManualBtn.type = 'button';
    extractHead.appendChild(toggleManualBtn);
    extractBox.appendChild(extractHead);

    const extractRow = el('div', 'xr-rag__primary-row');
    const sourceSelect = el('select', 'xr-rag__select');
    sourceSelect.style.flex = '1 1 240px';
    sourceSelect.appendChild(new Option(articles.length ? 'Choose archived article, transcript, or video (includes comments)…' : 'No archived sources yet', ''));
    const sortedArts = [...(articles || [])]
        .filter((r) => r && r.article && r.url)
        .sort((a, b) => (b.cachedAt || 0) - (a.cachedAt || 0));
    for (const rec of sortedArts) {
        sourceSelect.appendChild(new Option(rec.article.title || rec.url, rec.url));
    }
    const runExtractBtn = el('button', 'xr-portal__btn', '⚡ Extract & Generalize (Jev + LLM)');
    runExtractBtn.type = 'button';
    const llmReady = !!(config && config.llmReady);
    runExtractBtn.disabled = !llmReady || sortedArts.length === 0;
    if (!llmReady) {
        runExtractBtn.title = 'Enable LLM assist + save an API key in Settings → Advanced to generalize questions';
    }
    extractRow.appendChild(sourceSelect);
    extractRow.appendChild(runExtractBtn);
    extractBox.appendChild(extractRow);

    const extractStatus = el('div', 'xr-rag__status');
    extractStatus.hidden = true;
    extractBox.appendChild(extractStatus);
    root.appendChild(extractBox);

    // ---- Manual quick-add form ----
    const manualForm = el('form', 'xr-rag__actions xr-rag__manual-form');
    manualForm.hidden = true;
    const mVerb = el('textarea', 'xr-rag__textarea');
    mVerb.rows = 2;
    mVerb.placeholder = 'Exact verbatim question…';
    mVerb.required = true;
    const mCanon = el('input', 'xr-rag__input');
    mCanon.type = 'text';
    mCanon.placeholder = 'Generalized canonical FAQ phrasing (optional — defaults to verbatim)';
    const mRow1 = el('div', 'xr-rag__controls');
    const mAskedBy = el('input', 'xr-rag__case-input');
    mAskedBy.placeholder = 'Asked by (host/commenter)';
    const mDirTo = el('input', 'xr-rag__case-input');
    mDirTo.placeholder = 'Directed to (optional)';
    const mType = el('select', 'xr-rag__select');
    for (const t of QUESTION_TYPES) mType.appendChild(new Option(QUESTION_TYPE_LABELS[t], t));
    const mRole = el('select', 'xr-rag__select');
    for (const r of QUESTION_ASKER_ROLES) mRole.appendChild(new Option(QUESTION_ASKER_ROLE_LABELS[r], r));
    const mStatus = el('select', 'xr-rag__select');
    for (const s of QUESTION_ANSWER_STATUSES) mStatus.appendChild(new Option(QUESTION_ANSWER_STATUS_LABELS[s], s));
    mRow1.appendChild(mAskedBy);
    mRow1.appendChild(mDirTo);
    mRow1.appendChild(mType);
    mRow1.appendChild(mRole);
    mRow1.appendChild(mStatus);

    const mRow2 = el('div', 'xr-rag__controls');
    const mUrl = el('input', 'xr-rag__input');
    mUrl.type = 'url';
    mUrl.placeholder = 'Source URL (https://…)';
    mUrl.required = true;
    const mSaveBtn = el('button', 'xr-portal__btn', 'Save question');
    mSaveBtn.type = 'submit';
    mRow2.appendChild(mUrl);
    mRow2.appendChild(mSaveBtn);

    manualForm.appendChild(mVerb);
    manualForm.appendChild(mCanon);
    manualForm.appendChild(mRow1);
    manualForm.appendChild(mRow2);
    root.appendChild(manualForm);

    // ---- Proposals review host ----
    const proposalsHost = el('section', 'xr-rag__answer');
    proposalsHost.hidden = true;
    root.appendChild(proposalsHost);

    // ---- View toggle + Filter row ----
    const filterRow = el('div', 'xr-rag__controls');
    const modeFaqBtn = el('button', 'xr-rag__tab xr-rag__tab--active', '📚 FAQ Clusters');
    modeFaqBtn.type = 'button';
    const modeListBtn = el('button', 'xr-rag__tab', '📋 All Questions');
    modeListBtn.type = 'button';
    const searchInput = el('input', 'xr-rag__input');
    searchInput.type = 'search';
    searchInput.placeholder = 'Filter canonical or verbatim questions…';
    const typeFilter = el('select', 'xr-rag__select');
    typeFilter.appendChild(new Option('All question types', ''));
    for (const t of QUESTION_TYPES) typeFilter.appendChild(new Option(QUESTION_TYPE_LABELS[t], t));
    const statusFilter = el('select', 'xr-rag__select');
    statusFilter.appendChild(new Option('All answer states', ''));
    for (const s of QUESTION_ANSWER_STATUSES) statusFilter.appendChild(new Option(QUESTION_ANSWER_STATUS_LABELS[s], s));
    filterRow.appendChild(modeFaqBtn);
    filterRow.appendChild(modeListBtn);
    filterRow.appendChild(searchInput);
    filterRow.appendChild(typeFilter);
    filterRow.appendChild(statusFilter);
    root.appendChild(filterRow);

    const listHost = el('ol', 'xr-rag__results');
    root.appendChild(listHost);

    function setExtractStatus(text, isErr = false) {
        if (!text) { extractStatus.hidden = true; extractStatus.textContent = ''; return; }
        extractStatus.hidden = false;
        extractStatus.className = isErr ? 'xr-rag__status xr-rag__status--err' : 'xr-rag__status';
        extractStatus.textContent = text;
    }

    function filteredQuestions() {
        const q = state.filterText.trim().toLowerCase();
        return state.questions.filter((item) => {
            if (state.filterType && item.question_type !== state.filterType) return false;
            if (state.filterStatus && item.answer_status !== state.filterStatus) return false;
            if (q) {
                const hay = [item.canonical_question, item.verbatim, item.asked_by, item.directed_to, item.in_source_answer, item.source_title]
                    .join(' ').toLowerCase();
                if (!hay.includes(q)) return false;
            }
            return true;
        });
    }

    function renderProposals() {
        clear(proposalsHost);
        if (!state.proposals.length) { proposalsHost.hidden = true; return; }
        proposalsHost.hidden = false;

        const head = el('div', 'xr-rag__ans-head');
        head.appendChild(el('h3', 'xr-rag__ans-title', `Review ${state.proposals.length} Grounded Question Proposals`));
        const saveSelBtn = el('button', 'xr-portal__btn', 'Accept selected questions');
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
            row.appendChild(el('span', 'xr-rag__kind xr-rag__kind--question', QUESTION_TYPE_LABELS[p.question_type] || p.question_type));
            row.appendChild(el('span', 'xr-rag__sig', QUESTION_ASKER_ROLE_LABELS[p.asker_role] || p.asker_role));
            row.appendChild(el('span', 'xr-rag__sig xr-rag__sig--src', QUESTION_ANSWER_STATUS_LABELS[p.answer_status] || p.answer_status));
            row.appendChild(el('span', 'xr-rag__card-title', p.canonical_question));
            li.appendChild(row);
            li.appendChild(el('blockquote', 'xr-rag__quote', `Verbatim: “${p.verbatim}”`));
            if (p.in_source_answer) {
                li.appendChild(el('div', 'xr-rag__card-meta', `In-source answer: “${p.in_source_answer}”`));
            }
            ol.appendChild(li);
        });
        proposalsHost.appendChild(ol);

        dismissBtn.addEventListener('click', () => { state.proposals = []; renderProposals(); });
        saveSelBtn.addEventListener('click', async () => {
            const rec = state.proposalArticle;
            if (!rec || !rec.url) return;
            saveSelBtn.disabled = true;
            let savedCount = 0;
            for (const idx of selectedIdx) {
                const p = state.proposals[idx];
                if (!p) continue;
                try {
                    await QuestionModel.create({
                        ...p,
                        source_url: rec.url,
                        source_title: (rec.article && rec.article.title) || rec.url,
                        article_hash: rec.articleHash || ''
                    });
                    savedCount += 1;
                } catch (err) {
                    Utils.error('Question save failed', err);
                }
            }
            state.proposals = [];
            renderProposals();
            await refreshQuestions();
            setExtractStatus(`Saved ${savedCount} captured question${savedCount === 1 ? '' : 's'} (kind 30072).`);
            if (onQuestionsChanged) await onQuestionsChanged();
        });
    }

    function renderList() {
        clear(listHost);
        const filtered = filteredQuestions();
        if (filtered.length === 0) {
            listHost.appendChild(el('li', 'xr-rag__empty', state.questions.length === 0
                ? 'No captured questions yet. Select an archived article or video above to extract + generalize with Jev + LLM, or click "+ Manual question".'
                : 'No questions match the current filters.'));
            return;
        }

        if (state.viewMode === 'faq') {
            const clusters = clusterCanonicalQuestions(filtered, { vectorsByChunkId: state.vectorsByChunkId });
            for (const cl of clusters) {
                const li = el('li', 'xr-rag__card');
                const head = el('div', 'xr-rag__card-head');
                head.appendChild(el('span', 'xr-rag__kind xr-rag__kind--question', `${cl.occurrences.length}× asked`));
                head.appendChild(el('span', 'xr-rag__sig', QUESTION_TYPE_LABELS[cl.questionType] || cl.questionType));
                if (cl.answeredCount > 0) head.appendChild(el('span', 'xr-rag__sig xr-rag__sig--primary', `${cl.answeredCount} answered`));
                if (cl.disputedCount > 0) head.appendChild(el('span', 'xr-rag__sig xr-rag__sig--graph', `${cl.disputedCount} disputed`));
                if (cl.openCount > 0) head.appendChild(el('span', 'xr-rag__sig', `${cl.openCount} open`));
                head.appendChild(el('span', 'xr-rag__card-title', cl.canonicalQuestion));
                if (onSearchInRag) {
                    const askBtn = el('button', 'xr-portal__btn xr-portal__btn--ghost xr-rag__open-btn', 'Ask RAG');
                    askBtn.type = 'button';
                    askBtn.addEventListener('click', () => onSearchInRag(cl.canonicalQuestion));
                    head.appendChild(askBtn);
                }
                li.appendChild(head);

                const occList = el('ul', 'xr-rag__findings');
                for (const occ of cl.occurrences) {
                    const item = el('li');
                    const ts = startSecOf(occ.anchor);
                    const bits = [
                        occ.asked_by ? `${occ.asked_by} (${QUESTION_ASKER_ROLE_LABELS[occ.asker_role] || occ.asker_role})` : (QUESTION_ASKER_ROLE_LABELS[occ.asker_role] || occ.asker_role),
                        occ.directed_to ? `→ ${occ.directed_to}` : '',
                        Number.isFinite(ts) ? `▶ ${formatTimestampSec(ts)}` : '',
                        occ.source_title || occ.source_url
                    ].filter(Boolean);
                    item.appendChild(el('span', null, `“${occ.verbatim}” — ${bits.join(' · ')} `));
                    if (occ.source_url) {
                        const rBtn = el('button', 'xr-rag__cite-btn', 'Reader');
                        rBtn.type = 'button';
                        rBtn.addEventListener('click', () => { openArchivedInReader(occ.source_url); });
                        item.appendChild(rBtn);
                    }
                    if (occ.in_source_answer) {
                        item.appendChild(el('blockquote', 'xr-rag__quote', `Source answer: “${occ.in_source_answer}”`));
                    }
                    occList.appendChild(item);
                }
                li.appendChild(occList);
                listHost.appendChild(li);
            }
            return;
        }

        // Flat list mode
        for (const item of filtered) {
            const li = el('li', 'xr-rag__card');
            const head = el('div', 'xr-rag__card-head');
            head.appendChild(el('span', 'xr-rag__kind xr-rag__kind--question', QUESTION_TYPE_LABELS[item.question_type] || item.question_type));
            head.appendChild(el('span', 'xr-rag__sig', QUESTION_ASKER_ROLE_LABELS[item.asker_role] || item.asker_role));
            head.appendChild(el('span', 'xr-rag__sig xr-rag__sig--src', QUESTION_ANSWER_STATUS_LABELS[item.answer_status] || item.answer_status));
            const ts = startSecOf(item.anchor);
            if (Number.isFinite(ts)) head.appendChild(el('span', 'xr-rag__ts', `▶ ${formatTimestampSec(ts)}`));
            head.appendChild(el('span', 'xr-rag__card-title', item.canonical_question));
            if (item.source_url) {
                const openBtn = el('button', 'xr-portal__btn xr-portal__btn--ghost xr-rag__open-btn', 'Reader');
                openBtn.type = 'button';
                openBtn.addEventListener('click', () => { openArchivedInReader(item.source_url); });
                head.appendChild(openBtn);
            }
            if (onSearchInRag) {
                const askBtn = el('button', 'xr-portal__btn xr-portal__btn--ghost xr-rag__open-btn', 'Ask RAG');
                askBtn.type = 'button';
                askBtn.addEventListener('click', () => onSearchInRag(item.canonical_question || item.verbatim));
                head.appendChild(askBtn);
            }
            const delBtn = el('button', 'xr-portal__btn xr-portal__btn--ghost xr-rag__open-btn', '×');
            delBtn.type = 'button';
            delBtn.title = 'Delete local question';
            delBtn.addEventListener('click', async () => {
                await QuestionModel.delete(item.id);
                await refreshQuestions();
                if (onQuestionsChanged) await onQuestionsChanged();
            });
            head.appendChild(delBtn);
            li.appendChild(head);

            if (item.verbatim && item.verbatim.toLowerCase() !== item.canonical_question.toLowerCase()) {
                li.appendChild(el('blockquote', 'xr-rag__quote', `Verbatim: “${item.verbatim}”`));
            }
            const metaBits = [
                item.asked_by ? `Asked by: ${item.asked_by}` : '',
                item.directed_to ? `Directed to: ${item.directed_to}` : '',
                item.source_title || item.source_url
            ].filter(Boolean);
            if (metaBits.length) li.appendChild(el('div', 'xr-rag__card-meta', metaBits.join(' · ')));
            if (item.in_source_answer) {
                li.appendChild(el('div', 'xr-rag__card-meta', `In-source answer: “${item.in_source_answer}”`));
            }
            listHost.appendChild(li);
        }
    }

    async function refreshQuestions() {
        state.questions = await QuestionModel.list().catch(() => []);
        if (embedModel) {
            state.vectorsByChunkId = await loadVectorsForPrefix(embedModel, 'question').catch(() => null);
        }
        renderList();
    }

    async function runExtraction() {
        const url = sourceSelect.value;
        const summaryRec = sortedArts.find((r) => r.url === url);
        if (!summaryRec || !summaryRec.article) {
            setExtractStatus('Select an archived capture first.', true);
            return;
        }
        const rec = (summaryRec.article.markdown || summaryRec.article.content || summaryRec.article.textContent)
            ? summaryRec
            : ((await getArticle(summaryRec.url).catch(() => null)) || summaryRec);
        const bodyText = String((rec.article && (rec.article.markdown || rec.article.textContent || rec.article.content)) || '').trim();
        const commentsText = formatArticleCommentsText(rec.article);
        if (!bodyText && !commentsText) {
            setExtractStatus('Selected capture has no text or comments.', true);
            return;
        }

        state.extractInFlight = true;
        runExtractBtn.disabled = true;
        let jevCandidates = [];

        try {
            const cands = extractQuestionCandidates(rec.article, bodyText);
            if (config && config.jevReady && cands.length > 0) {
                setExtractStatus(`Stage 1: Filtering ${cands.length} candidate questions with TypeSafe Jev…`);
                const det = await sendMessage({
                    type: 'xray:rag:detect',
                    mode: 'questions',
                    article: { title: rec.article.title || '', author: rec.article.author || rec.article.byline || '' },
                    candidates: cands
                });
                if (det && det.ok && Array.isArray(det.detected)) {
                    jevCandidates = det.detected;
                }
            }

            setExtractStatus(`Stage 2: Extracting & generalizing FAQ questions via LLM (${jevCandidates.length} Jev-screened)…`);
            const request = {
                title: rec.article.title || rec.url,
                author: rec.article.author || rec.article.byline || '',
                url: rec.url,
                bodyText,
                commentsText,
                jevCandidates
            };
            const startedAt = Date.now();
            const jobOut = await runLlmJob({
                sendMessage,
                pass: 'question-extract',
                request,
                scopeKey: llmJobScopeKey('question-extract', QUESTION_EXTRACT_PROMPT_VERSION, await llmJobRequestHash(request)),
                onStatus: (st) => {
                    const sec = jobElapsedSeconds(st, startedAt);
                    setExtractStatus(`Stage 2: Generalizing grounded questions (${sec}s)…`);
                }
            });
            if (!jobOut || !jobOut.ok) {
                setExtractStatus(jobFailureNote(jobOut, 'Question extraction', 'Re-running makes a new model call, billed again.'), true);
                return;
            }
            const rawResult = jobOut.result || {};
            if (!rawResult.ok) {
                if (jobOut.jobId) await ackLlmJob(sendMessage, jobOut.jobId);
                setExtractStatus(rawResult.error || 'Question extraction failed.', true);
                return;
            }
            const grounded = validateAndGroundExtractedQuestions(rawResult.questionsInput, bodyText, {
                article: rec.article,
                commentsText,
                model: rawResult.model || ''
            });
            if (isShown(root) && jobOut.jobId) {
                await ackLlmJob(sendMessage, jobOut.jobId);
            }
            if (!grounded.ok) {
                setExtractStatus(grounded.error || 'No valid questions returned.', true);
                return;
            }
            state.proposals = grounded.questions;
            state.proposalArticle = rec;
            renderProposals();
            setExtractStatus(
                `Found ${grounded.questions.length} verbatim-grounded question${grounded.questions.length === 1 ? '' : 's'}`
                + (grounded.dropped ? ` (${grounded.dropped} ungrounded dropped)` : '') + '. Review and accept below.'
            );
        } catch (err) {
            Utils.error('Question extraction failed', err);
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
            await QuestionModel.create({
                verbatim: mVerb.value.trim(),
                canonical_question: mCanon.value.trim() || mVerb.value.trim(),
                asked_by: mAskedBy.value.trim(),
                directed_to: mDirTo.value.trim(),
                question_type: mType.value,
                asker_role: mRole.value,
                answer_status: mStatus.value,
                source_url: mUrl.value.trim(),
                source_title: (matchedArt && matchedArt.article && matchedArt.article.title) || mUrl.value.trim(),
                article_hash: (matchedArt && matchedArt.articleHash) || ''
            });
            mVerb.value = '';
            mCanon.value = '';
            manualForm.hidden = true;
            await refreshQuestions();
            setExtractStatus('Saved captured question (kind 30072).');
            if (onQuestionsChanged) await onQuestionsChanged();
        } catch (err) {
            setExtractStatus(`Could not save question: ${(err && err.message) || err}`, true);
        }
    });
    modeFaqBtn.addEventListener('click', () => {
        state.viewMode = 'faq';
        modeFaqBtn.classList.add('xr-rag__tab--active');
        modeListBtn.classList.remove('xr-rag__tab--active');
        renderList();
    });
    modeListBtn.addEventListener('click', () => {
        state.viewMode = 'list';
        modeListBtn.classList.add('xr-rag__tab--active');
        modeFaqBtn.classList.remove('xr-rag__tab--active');
        renderList();
    });
    searchInput.addEventListener('input', () => { state.filterText = searchInput.value; renderList(); });
    typeFilter.addEventListener('change', () => { state.filterType = typeFilter.value; renderList(); });
    statusFilter.addEventListener('change', () => { state.filterStatus = statusFilter.value; renderList(); });

    await refreshQuestions();
}
